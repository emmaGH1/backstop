#!/usr/bin/env python3
"""Hour-0 Reality Probe for Backstop (zero external dependencies, Python 3.9+).

Verifies Fly.io Sprites connector gateway access for:
  1. Zero raw provider secrets present in os.environ
  2. Box connector (list root, find/create BackstopProbe folder, upload, download, verify DELETE denied)
  3. Pinecone connector (ensure multilingual-e5-large index, upsert, semantic search)
  4. LLM connector (OpenAI-compatible chat completions probe returning PROBE_OK)

Run inside backstop-ctrl Sprite once connectors are attached:
  python3 scripts/hour0_probe.py --llm openserv --model gpt-5.4-mini
Or test incrementally:
  python3 scripts/hour0_probe.py --only box
  python3 scripts/hour0_probe.py --only pinecone
  python3 scripts/hour0_probe.py --only llm --llm meta --model auto
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

FORBIDDEN_SECRET_ENVS = (
    "BOX_TOKEN",
    "BOX_ACCESS_TOKEN",
    "BOX_CLIENT_SECRET",
    "PINECONE_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "META_API_KEY",
    "GEMINI_API_KEY",
)

PINECONE_HEADERS = {"X-Pinecone-API-Version": "2025-04"}
PINECONE_PROBE_INDEX = "backstop-probe"
PINECONE_PROBE_NAMESPACE = "probe"


class ProbeHTTPError(Exception):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}: {body[:300]!r}")
        self.status = status
        self.body = body


def http_req(method, url, body=None, headers=None, timeout=60, raw=False):
    hdrs = dict(headers or {})
    if isinstance(body, (dict, list)):
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    else:
        data = body
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = resp.read()
            status = resp.status
    except urllib.error.HTTPError as exc:
        raise ProbeHTTPError(exc.code, exc.read().decode("utf-8", "replace")) from None
    if raw:
        return status, payload
    parsed = json.loads(payload.decode("utf-8")) if payload else {}
    return status, parsed


def _find_from_list(provider):
    try:
        proc = subprocess.run(
            ["sprite-env", "connectors", "list"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except FileNotFoundError:
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        parsed = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    items = parsed if isinstance(parsed, list) else (
        parsed.get("connectors") or parsed.get("data") or parsed.get("items") or []
    )
    needle = provider.lower()
    for item in items:
        if not isinstance(item, dict):
            continue
        haystack = " ".join(
            str(item.get(k, "") or "")
            for k in ("name", "provider", "slug", "display_name", "gateway_base_url")
        ).lower()
        if needle in haystack:
            base = (item.get("gateway_base_url") or "").rstrip("/")
            if base:
                return base
    return None


def _find_from_gateway_list(provider):
    needle = provider.lower()
    for list_url in (
        "https://api.sprites.dev/v1/gateway/list",
        "http://sprite.internal/v1/gateway/list",
    ):
        try:
            _, data = http_req("GET", list_url, timeout=10)
        except Exception:
            continue
        conns = data.get("connections") if isinstance(data, dict) else None
        if not isinstance(conns, list):
            continue
        for conn in conns:
            if not isinstance(conn, dict):
                continue
            haystack = " ".join(
                str(conn.get(k, "") or "")
                for k in ("provider", "display_name", "provider_account_name", "gateway_base_url")
            ).lower()
            if needle in haystack:
                base = (conn.get("gateway_base_url") or "").rstrip("/")
                if base:
                    return base, f"gateway:list({list_url})"
    return None, None


def discover_gateway(provider, env_override):
    val = os.environ.get(env_override, "").strip()
    if val:
        return val.rstrip("/"), f"env:{env_override}"

    gw_base, gw_source = _find_from_gateway_list(provider)
    if gw_base:
        return gw_base, gw_source

    try:
        proc = subprocess.run(
            ["sprite-env", "connectors", "find", provider],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except FileNotFoundError:
        return None, f"gateway:list had no match for {provider!r}, sprite-env not found, and {env_override} not set"
    if proc.returncode == 0:
        try:
            data = json.loads(proc.stdout)
            if data.get("match") == "connected":
                base = (data.get("connector") or {}).get("gateway_base_url", "").rstrip("/")
                if base:
                    return base, "sprite-env"
            detail = data.get("next_step") or (data.get("connector") or {}).get("access_reason") or data.get("match")
            find_err = f"connector match={data.get('match')!r}: {str(detail)[:240]}"
        except json.JSONDecodeError:
            find_err = f"non-JSON sprite-env output: {proc.stdout.strip()[:200]}"
    else:
        find_err = f"sprite-env exited {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:200]}"

    fallback_base = _find_from_list(provider)
    if fallback_base:
        return fallback_base, "sprite-env:list"
    return None, find_err


def check_no_secrets():
    leaked = [name for name in FORBIDDEN_SECRET_ENVS if os.environ.get(name)]
    return {
        "ok": len(leaked) == 0,
        "leaked_env_vars": leaked,
        "checked_vars": list(FORBIDDEN_SECRET_ENVS),
    }


def probe_box(base):
    t0 = time.monotonic()
    _, root = http_req("GET", f"{base}/2.0/folders/0/items?fields=name,type&limit=5")
    entries = root.get("entries", [])
    folder_id = None
    for entry in entries:
        if entry.get("type") == "folder" and entry.get("name") == "BackstopProbe":
            folder_id = entry.get("id")
            break
    if not folder_id:
        _, all_root = http_req("GET", f"{base}/2.0/folders/0/items?fields=name,type&limit=100")
        for entry in all_root.get("entries", []):
            if entry.get("type") == "folder" and entry.get("name") == "BackstopProbe":
                folder_id = entry.get("id")
                break
    if not folder_id:
        try:
            _, created = http_req(
                "POST",
                f"{base}/2.0/folders",
                {"name": "BackstopProbe", "parent": {"id": "0"}},
            )
            folder_id = created["id"]
        except ProbeHTTPError as exc:
            if exc.status != 409:
                raise
            conflicts = json.loads(exc.body).get("context_info", {}).get("conflicts", [])
            folder_id = conflicts[0]["id"]

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    fname = f"probe-{stamp}.txt"
    payload = f"backstop-hour0-probe {stamp}\n".encode("utf-8")
    boundary = uuid.uuid4().hex
    attrs = json.dumps({"name": fname, "parent": {"id": folder_id}})
    # Box requires multipart "attributes" part BEFORE "file" part.
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="attributes"\r\n\r\n{attrs}\r\n'
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{fname}"\r\n'
        f"Content-Type: text/plain\r\n\r\n"
    ).encode("utf-8") + payload + f"\r\n--{boundary}--\r\n".encode("utf-8")

    _, uploaded = http_req(
        "POST",
        f"{base}/upload/files/content",
        body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        timeout=90,
    )
    file_id = uploaded["entries"][0]["id"]
    _, downloaded = http_req("GET", f"{base}/2.0/files/{file_id}/content", raw=True, timeout=90)
    if downloaded != payload:
        raise RuntimeError(f"Box round-trip mismatch: sent {len(payload)}B, got {len(downloaded)}B")

    delete_status = None
    delete_denied = False
    try:
        delete_status, _ = http_req("DELETE", f"{base}/2.0/files/{file_id}")
        delete_denied = False
    except ProbeHTTPError as exc:
        delete_status = exc.status
        delete_denied = exc.status in (403, 405)

    return {
        "ok": True,
        "latency_ms": round((time.monotonic() - t0) * 1000),
        "root_item_count_sample": len(entries),
        "probe_folder_id": folder_id,
        "uploaded_file_id": file_id,
        "uploaded_file_name": fname,
        "roundtrip_bytes": len(downloaded),
        "delete_status": delete_status,
        "delete_denied_by_gateway": delete_denied,
    }


def probe_pinecone(base):
    t0 = time.monotonic()
    created_now = False
    try:
        _, idx_info = http_req("GET", f"{base}/indexes/{PINECONE_PROBE_INDEX}", headers=PINECONE_HEADERS)
    except ProbeHTTPError as exc:
        if exc.status != 404:
            raise
        created_now = True
        _, idx_info = http_req(
            "POST",
            f"{base}/indexes/create-for-model",
            {
                "name": PINECONE_PROBE_INDEX,
                "cloud": "aws",
                "region": "us-east-1",
                "embed": {"model": "multilingual-e5-large", "field_map": {"text": "text"}},
            },
            headers=PINECONE_HEADERS,
        )

    # Wait briefly for a freshly created serverless index to become ready.
    ready = bool((idx_info.get("status") or {}).get("ready"))
    if not ready:
        for _ in range(12):
            time.sleep(3)
            _, idx_info = http_req("GET", f"{base}/indexes/{PINECONE_PROBE_INDEX}", headers=PINECONE_HEADERS)
            if (idx_info.get("status") or {}).get("ready"):
                ready = True
                break

    ns_url = f"{base}/indexes/{PINECONE_PROBE_INDEX}/records/namespaces/{PINECONE_PROBE_NAMESPACE}"
    stamp = datetime.now(timezone.utc).isoformat()
    rec_id = f"hour0-{uuid.uuid4().hex[:8]}"
    record = {
        "_id": rec_id,
        "text": "life-ledger sqlite backup expenses 510 rows receipts folder verified ok",
        "kind": "hour0_probe",
        "when": stamp,
    }
    http_req(
        "POST",
        f"{ns_url}/upsert",
        json.dumps(record).encode("utf-8"),
        headers={**PINECONE_HEADERS, "Content-Type": "application/x-ndjson"},
    )

    hits = []
    for _ in range(6):
        _, res = http_req(
            "POST",
            f"{ns_url}/search",
            {
                "query": {"inputs": {"text": "life-ledger expenses rows"}, "top_k": 3},
                "fields": ["text", "kind", "when"],
            },
            headers=PINECONE_HEADERS,
        )
        hits = (res.get("result") or {}).get("hits") or []
        if any(h.get("_id") == rec_id for h in hits):
            break
        time.sleep(2)

    top_hit = hits[0] if hits else None
    return {
        "ok": bool(top_hit),
        "latency_ms": round((time.monotonic() - t0) * 1000),
        "index": PINECONE_PROBE_INDEX,
        "created_now": created_now,
        "index_ready": ready,
        "upserted_id": rec_id,
        "hit_count": len(hits),
        "top_hit_id": top_hit.get("_id") if top_hit else None,
        "top_hit_score": round(top_hit.get("_score", 0.0), 4) if top_hit else None,
    }


def _list_llm_models(base):
    endpoints = [f"{base}/models"] if base.endswith("/v1") else [f"{base}/v1/models", f"{base}/models"]
    for ep in endpoints:
        try:
            _, res = http_req("GET", ep, timeout=30)
            data = None
            if isinstance(res, dict):
                data = res.get("data") if isinstance(res.get("data"), list) else res.get("items")
            elif isinstance(res, list):
                data = res
            if isinstance(data, list):
                ids = [m.get("id") for m in data if isinstance(m, dict) and m.get("id")]
                return ep, ids
        except Exception:
            continue
    return None, []


def probe_llm(base, model):
    t0 = time.monotonic()
    discovered_models = []
    chosen_model = model
    if chosen_model == "auto":
        _, discovered_models = _list_llm_models(base)
        if not discovered_models:
            raise RuntimeError("model='auto' requested but GET /models returned no model IDs")
        chosen_model = discovered_models[0]

    payload = {
        "model": chosen_model,
        "messages": [
            {"role": "system", "content": "You are a concise verification probe."},
            {"role": "user", "content": "Reply with only: PROBE_OK"},
        ],
        "max_tokens": 256,
        "temperature": 0,
    }
    endpoints = [f"{base}/chat/completions"] if base.endswith("/v1") else [
        f"{base}/v1/chat/completions",
        f"{base}/chat/completions",
    ]
    last_err = None
    for ep in endpoints:
        try:
            status, res = http_req("POST", ep, payload, timeout=60)
            choices = res.get("choices") or []
            reply = ""
            if choices:
                reply = ((choices[0].get("message") or {}).get("content") or "").strip()
            out = {
                "ok": bool(reply),
                "latency_ms": round((time.monotonic() - t0) * 1000),
                "endpoint": ep,
                "status": status,
                "model": res.get("model", chosen_model),
                "reply": reply[:120],
            }
            if discovered_models:
                out["available_models_sample"] = discovered_models[:10]
            return out
        except ProbeHTTPError as exc:
            last_err = f"{ep} -> {exc}"
            if exc.status in (400, 404, 422) and "model" in exc.body.lower():
                models_ep, ids = _list_llm_models(base)
                detail = f"{last_err} | models({models_ep})={ids[:15]}" if ids else last_err
                raise RuntimeError(detail) from None
            if exc.status not in (404, 405):
                raise
    raise RuntimeError(last_err or "LLM probe failed on all candidate endpoints")


def main():
    parser = argparse.ArgumentParser(description="Run Backstop Hour-0 Reality Probe against Fly Sprites connectors.")
    parser.add_argument(
        "--only",
        default="env,box,pinecone,llm",
        help="Comma-separated checks to run: env,box,pinecone,llm (default: all)",
    )
    parser.add_argument(
        "--llm",
        default=os.environ.get("BACKSTOP_LLM_PROVIDER", "openserv"),
        help="Sprites connector slug or name for the LLM provider (default: openserv)",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("BACKSTOP_LLM_MODEL", "gpt-5.4-mini"),
        help="Model ID to test against the LLM connector (or 'auto' to pick from GET /models)",
    )
    args = parser.parse_args()
    selected = {item.strip().lower() for item in args.only.split(",") if item.strip()}

    report = {
        "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        "selected": sorted(selected),
        "checks": {},
    }
    overall_ok = True

    if "env" in selected:
        res = check_no_secrets()
        report["checks"]["env_zero_secrets"] = res
        overall_ok = overall_ok and res["ok"]

    targets = [
        ("box", "box", "BACKSTOP_BOX_URL", probe_box),
        ("pinecone", "pinecone", "BACKSTOP_PINECONE_URL", probe_pinecone),
        ("llm", args.llm, "BACKSTOP_LLM_URL", lambda base: probe_llm(base, args.model)),
    ]
    for key, provider, env_name, fn in targets:
        if key not in selected:
            continue
        base, source = discover_gateway(provider, env_name)
        if not base:
            report["checks"][key] = {"ok": False, "provider": provider, "error": source}
            overall_ok = False
            continue
        try:
            res = fn(base)
            res["provider"] = provider
            res["gateway_source"] = source
            res["gateway_base_url"] = base
            report["checks"][key] = res
            overall_ok = overall_ok and res["ok"]
        except Exception as exc:
            report["checks"][key] = {
                "ok": False,
                "provider": provider,
                "gateway_source": source,
                "gateway_base_url": base,
                "error": str(exc),
            }
            overall_ok = False

    report["overall_ok"] = overall_ok
    print(json.dumps(report, indent=2))
    return 0 if overall_ok else 1


if __name__ == "__main__":
    sys.exit(main())
