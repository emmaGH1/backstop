"""Backstop Console HTTP + SSE server (Python 3.9+ stdlib only)."""
from __future__ import annotations

import argparse
import base64
import binascii
import hmac
import json
import os
import re
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional

from drill.protocol import audit_env_secrets
from samples.make_samples import generate_samples

from .box_client import BoxClient
from .connectors import discover_connectors
from .db import DEFAULT_DB_PATH, get_meta, get_run, is_box_file_seen, list_runs
from .drill_client import DrillClient
from .llm_client import MetaLLMClient
from .pinecone_client import PineconeClient
from .pipeline import run_audit_pipeline

STATIC_DIR = Path(__file__).parent / "static"
FAVICON_ICO_PATH = Path(__file__).parent.parent / "assets" / "favicon.ico"
FAVICON_PATH = Path(__file__).parent.parent / "assets" / "icon.svg"
_STATIC_MIME_BY_EXT = {
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
}


def _resolve_static_file(rel_path: str) -> Optional[tuple[Path, str]]:
    """Safely resolve a static asset path under STATIC_DIR, blocking traversal."""
    cleaned = urllib.parse.unquote(rel_path).lstrip("/")
    if not cleaned or "\x00" in cleaned:
        return None
    root = STATIC_DIR.resolve()
    target = (root / cleaned).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    if not target.is_file():
        return None
    mime = _STATIC_MIME_BY_EXT.get(target.suffix.lower())
    if not mime:
        return None
    return target, mime

MAX_UPLOAD_ARCHIVE_BYTES = 5 * 1024 * 1024
MAX_UPLOAD_REQUEST_BYTES = 8 * 1024 * 1024
UPLOAD_ALLOWED_EXTS = (".zip", ".tar.gz", ".tgz", ".tar")
MAX_QUEUED_DRILLS = 2
UPLOAD_RATE_WINDOW_S = 60.0
UPLOAD_RATE_MAX = 8
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")


def sanitize_upload_name(raw_name: Any) -> Optional[str]:
    """Return safe archive basename with an allowed extension, or None if invalid."""
    if not isinstance(raw_name, str):
        return None
    name = _CONTROL_CHARS_RE.sub("", raw_name).strip()
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    name = name.replace('"', "").replace("'", "").strip()
    if not name or len(name) > 120 or ".." in name or name.startswith("."):
        return None
    lower = name.lower()
    if not any(lower.endswith(ext) for ext in UPLOAD_ALLOWED_EXTS):
        return None
    return name


def sanitize_session_baseline(raw: Any) -> Optional[dict[str, Any]]:
    """Validate client-pinned session baseline snapshot before passing to policy diff."""
    if not isinstance(raw, dict):
        return None
    raw_tables = raw.get("tables")
    tables: dict[str, int] = {}
    if isinstance(raw_tables, dict):
        for idx, (k, v) in enumerate(raw_tables.items()):
            if idx >= 200:
                break
            key = _CONTROL_CHARS_RE.sub("", str(k)).strip()[:160]
            if not key:
                continue
            try:
                cnt = max(0, int(v))
            except (TypeError, ValueError):
                continue
            tables[key] = cnt
    raw_folders = raw.get("folders")
    folders: list[str] = []
    if isinstance(raw_folders, list):
        for item in raw_folders[:200]:
            f = _CONTROL_CHARS_RE.sub("", str(item)).strip()[:160]
            if f:
                folders.append(f)
    try:
        file_count = max(0, int(raw.get("file_count", 0)))
    except (TypeError, ValueError):
        file_count = 0
    archive_name = _CONTROL_CHARS_RE.sub("", str(raw.get("archive_name") or "previous-upload")).strip()[:120]
    backup_series = _CONTROL_CHARS_RE.sub("", str(raw.get("backup_series") or "uploaded")).strip()[:80]
    return {
        "archive_name": archive_name or "previous-upload",
        "backup_series": backup_series or "uploaded",
        "file_count": file_count,
        "folders": folders,
        "tables": tables,
        "total_rows": sum(tables.values()),
        "baseline_origin": "session_baseline",
    }

SCENARIOS: dict[str, dict[str, Any]] = {
    "healthy": {
        "file": "life-ledger-w1.tar.gz",
        "label": "life-ledger-w1.tar.gz",
        "tag": "Healthy",
        "simulate_canary_attack": False,
    },
    "silent_rot": {
        "file": "life-ledger-w2-silent-rot.tar.gz",
        "label": "life-ledger-w2-silent-rot.tar.gz",
        "tag": "Silent Rot",
        "simulate_canary_attack": False,
    },
    "corrupt": {
        "file": "notes-vault-corrupt.zip",
        "label": "notes-vault-corrupt.zip",
        "tag": "Corrupt ZIP",
        "simulate_canary_attack": False,
    },
    "zipslip": {
        "file": "plugin-backup-zipslip.tar.gz",
        "label": "plugin-backup-zipslip.tar.gz",
        "tag": "Zip-Slip",
        "simulate_canary_attack": False,
    },
    "canary": {
        "file": "life-ledger-w1.tar.gz",
        "label": "Canary Red-Team Drill",
        "tag": "Canary Trap",
        "simulate_canary_attack": True,
    },
}


def _load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        k, v = stripped.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


def _compact_run(run: dict[str, Any]) -> dict[str, Any]:
    return {
        "run_id": run.get("run_id"),
        "checked_at_utc": run.get("checked_at_utc"),
        "mode": run.get("mode"),
        "backup_series": run.get("backup_series"),
        "archive_name": run.get("archive_name"),
        "archive_bytes": run.get("archive_bytes"),
        "archive_sha256": run.get("archive_sha256"),
        "verdict": run.get("verdict"),
        "reasons": run.get("reasons") or [],
        "structural_diff": run.get("structural_diff") or {},
        "snapshot": run.get("snapshot") or {},
        "unpacked_files": (run.get("unpacked_files") or [])[:120],
        "sqlite_reports": run.get("sqlite_reports") or [],
        "security_alarms": run.get("security_alarms") or [],
        "box_source_file_id": run.get("box_source_file_id"),
        "box_proof_json_id": run.get("box_proof_json_id"),
        "box_proof_md_id": run.get("box_proof_md_id"),
        "pinecone_baseline_id": run.get("pinecone_baseline_id"),
        "pinecone_incident_id": run.get("pinecone_incident_id"),
        "pinecone_hits": run.get("pinecone_hits") or [],
        "baseline_source": run.get("baseline_source") or ("pinecone" if run.get("pinecone_baseline_id") else "none"),
        "baseline_updated": bool(run.get("baseline_updated", False)),
        "agent_source": run.get("agent_source"),
        "agent_model": run.get("agent_model"),
        "agent_usage": run.get("agent_usage") or {},
        "agent_latency_ms": run.get("agent_latency_ms", 0),
        "agent_error": run.get("agent_error"),
        "agent_script": run.get("agent_script") or "",
        "agent_script_sha256": run.get("agent_script_sha256") or "",
        "agent_stdout": run.get("agent_stdout") or "",
        "agent_stderr": run.get("agent_stderr") or "",
        "agent_parsed": run.get("agent_parsed"),
        "agent_exit_code": run.get("agent_exit_code"),
        "drill_isolation": run.get("drill_isolation") or {},
        "drill_reset": run.get("drill_reset") or {},
        "steps": run.get("steps") or [],
        "proof_certificate": run.get("proof_certificate") or {},
        "proof_markdown": run.get("proof_markdown") or "",
        "proof_error": run.get("proof_error"),
    }


class BackstopWebServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        db_path: Path,
        samples_dir: Path,
        drill_client: DrillClient,
        pinecone_client: Optional[PineconeClient] = None,
        box_client: Optional[BoxClient] = None,
        llm_client: Optional[MetaLLMClient] = None,
        checkpoint_id: str = "",
        owner_password: str = "",
        connectors_meta: Optional[list[dict[str, Any]]] = None,
        box_root_name: str = "Backstop",
    ) -> None:
        self.db_path = db_path
        self.samples_dir = samples_dir
        self.drill_client = drill_client
        self.pinecone_client = pinecone_client
        self.box_client = box_client
        self.llm_client = llm_client
        self.checkpoint_id = checkpoint_id
        self.owner_password = owner_password
        self.connectors_meta = connectors_meta if connectors_meta is not None else []
        self.box_root_name = box_root_name
        self.drill_lock = threading.Lock()
        self._queue_lock = threading.Lock()
        self._queue_depth = 0
        self._active_drill: Optional[dict[str, Any]] = None
        self._upload_hits: dict[str, list[float]] = {}
        self._health_cache: tuple[float, dict[str, Any]] = (0.0, {})
        self._health_lock = threading.Lock()
        self.samples = generate_samples(self.samples_dir)
        super().__init__(server_address, BackstopRequestHandler)

    def check_upload_rate(self, client_ip: str) -> bool:
        now = time.monotonic()
        with self._queue_lock:
            hits = [t for t in self._upload_hits.get(client_ip, []) if (now - t) < UPLOAD_RATE_WINDOW_S]
            if len(hits) >= UPLOAD_RATE_MAX:
                self._upload_hits[client_ip] = hits
                return False
            hits.append(now)
            self._upload_hits[client_ip] = hits
            return True

    def invalidate_drill_health(self) -> None:
        with self._health_lock:
            self._health_cache = (0.0, {})

    def cached_drill_health(self) -> dict[str, Any]:
        now = time.monotonic()
        with self._health_lock:
            ts, cached = self._health_cache
            if cached and (now - ts) < 8.0:
                return cached
        try:
            raw = self.drill_client.health(timeout=6)
            info = {
                "ok": bool(raw.get("ok")),
                "boot_id": raw.get("boot_id"),
                "env_secret_count": int(raw.get("env_secret_count", 0)),
                "egress_policy": os.environ.get("BACKSTOP_DRILL_EGRESS_POLICY", "deny * (configured)"),
                "checkpoint_id": self.checkpoint_id or raw.get("baseline_checkpoint") or None,
                "active_jobs": raw.get("active_jobs") or [],
            }
        except Exception as exc:
            info = {
                "ok": False,
                "error": str(exc)[:200],
                "egress_policy": os.environ.get("BACKSTOP_DRILL_EGRESS_POLICY", "deny * (configured)"),
                "checkpoint_id": self.checkpoint_id or None,
            }
        with self._health_lock:
            self._health_cache = (now, info)
        return info


class BackstopRequestHandler(BaseHTTPRequestHandler):
    server: BackstopWebServer  # type: ignore[assignment]

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write(f"[web] {self.address_string()} - {fmt % args}\n")

    def _send_bytes(self, status: int, content_type: str, data: bytes, extra_headers: Optional[dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, status: int, payload: Any) -> None:
        self._send_bytes(status, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))

    def _send_sse(self, event: str, data: Any) -> None:
        chunk = f"event: {event}\ndata: {json.dumps(data)}\n\n".encode("utf-8")
        self.wfile.write(chunk)
        self.wfile.flush()

    def _handle_status(self) -> None:
        runs = list_runs(limit=200, db_path=self.server.db_path)
        counts = {
            "total_runs": len(runs),
            "verified": sum(1 for r in runs if r.get("verdict") == "VERIFIED"),
            "silent_rot": sum(1 for r in runs if r.get("verdict") == "SILENT_ROT"),
            "corrupt": sum(1 for r in runs if r.get("verdict") == "CORRUPT"),
            "quarantined": sum(1 for r in runs if r.get("verdict") == "QUARANTINED"),
            "box_proofs_uploaded": sum(1 for r in runs if r.get("box_proof_json_id")) + sum(1 for r in runs if r.get("box_proof_md_id")),
            "meta_muse_runs": sum(1 for r in runs if r.get("agent_source") == "meta_muse"),
        }
        probe = get_meta("box_append_only_probe", db_path=self.server.db_path)
        probe_val = (probe or {}).get("value") or {}
        with self.server._queue_lock:
            active_drill = dict(self.server._active_drill) if self.server._active_drill else None
            queue_depth = self.server._queue_depth
        payload = {
            "ok": True,
            "ctrl_env_secrets": len(audit_env_secrets()),
            "connectors": self.server.connectors_meta,
            "drill": self.server.cached_drill_health(),
            "drill_busy": active_drill is not None,
            "drill_queue_depth": queue_depth,
            "drill_active_archive": (active_drill or {}).get("archive_name"),
            "upload_max_bytes": MAX_UPLOAD_ARCHIVE_BYTES,
            "downloadable_samples": sorted(self.server.samples.keys()),
            "counts": counts,
            "box_append_only_http": probe_val.get("delete_status"),
            "box_append_only_enforced": probe_val.get("append_only_enforced"),
            "box_append_only_checked_at": (probe or {}).get("updated_at_utc"),
            "scenarios": [
                {"key": key, "label": spec["label"], "tag": spec["tag"]}
                for key, spec in SCENARIOS.items()
            ],
        }
        self._send_json(200, payload)

    def _begin_sse_headers(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

    def _acquire_drill_slot_sse(self, archive_name: str, mode: str, no_wait: bool = False) -> bool:
        """Acquire drill lock immediately or queue cleanly over SSE."""
        if self.server.drill_lock.acquire(blocking=False):
            with self.server._queue_lock:
                self.server._active_drill = {"archive_name": archive_name, "mode": mode}
            self._begin_sse_headers()
            return True

        busy_response = None
        with self.server._queue_lock:
            active_name = (self.server._active_drill or {}).get("archive_name")
            if no_wait or self.server._queue_depth >= MAX_QUEUED_DRILLS:
                busy_response = {
                    "error": "Backstop drill Sprite is busy; retry in a few seconds.",
                    "busy": True,
                    "retry_after_s": 5,
                    "active_archive": active_name,
                }
            else:
                self.server._queue_depth += 1
                position = self.server._queue_depth

        if busy_response is not None:
            self._send_json(429, busy_response)
            return False

        self._begin_sse_headers()
        deadline = time.monotonic() + 55.0
        acquired = False
        try:
            self._send_sse(
                "queued",
                {
                    "position": position,
                    "active_archive": active_name,
                    "message": "Another restore drill is wiping backstop-drill — yours starts automatically next.",
                },
            )
            while time.monotonic() < deadline:
                if self.server.drill_lock.acquire(timeout=1.5):
                    acquired = True
                    break
                with self.server._queue_lock:
                    active_name = (self.server._active_drill or {}).get("archive_name")
                self._send_sse(
                    "queued",
                    {
                        "position": position,
                        "active_archive": active_name,
                        "message": "Waiting for backstop-drill checkpoint wipe to finish…",
                    },
                )
        except BrokenPipeError:
            if acquired:
                self.server.drill_lock.release()
                acquired = False
        finally:
            with self.server._queue_lock:
                self.server._queue_depth = max(0, self.server._queue_depth - 1)
                if acquired:
                    self.server._active_drill = {"archive_name": archive_name, "mode": mode}

        if not acquired:
            try:
                self._send_sse(
                    "error",
                    {"error": "Timed out waiting for backstop-drill to finish; please retry in a few seconds."},
                )
            except Exception:
                pass
            return False
        return True

    def _release_drill_slot(self) -> None:
        with self.server._queue_lock:
            self.server._active_drill = None
        self.server.invalidate_drill_health()
        self.server.drill_lock.release()

    def _handle_fire_drill(self, query: dict[str, list[str]]) -> None:
        scenario_key = (query.get("scenario") or ["silent_rot"])[0].strip().lower()
        spec = SCENARIOS.get(scenario_key)
        if not spec:
            self._send_json(400, {"error": f"Unknown scenario: {scenario_key}"})
            return
        no_wait = (query.get("no_wait") or ["0"])[0] == "1"
        archive_name = spec["file"]
        if not self._acquire_drill_slot_sse(archive_name, "fire_drill", no_wait=no_wait):
            return

        try:
            archive_path = self.server.samples[archive_name]
            archive_bytes = archive_path.read_bytes()

            def emit_step(evt: dict[str, Any]) -> None:
                self._send_sse("step", evt)

            run_record = run_audit_pipeline(
                archive_name=archive_name,
                archive_bytes=archive_bytes,
                drill_client=self.server.drill_client,
                box_client=None,
                pinecone_client=self.server.pinecone_client,
                llm_client=None,
                mode="fire_drill",
                use_checkpoint=bool(self.server.checkpoint_id),
                checkpoint_id=self.server.checkpoint_id,
                simulate_canary_attack=bool(spec["simulate_canary_attack"]),
                persist_db=False,
                db_path=self.server.db_path,
                on_step=emit_step,
            )
            self._send_sse("result", _compact_run(run_record))
            self._send_sse("done", {"ok": True})
        except BrokenPipeError:
            pass
        except Exception as exc:
            try:
                self._send_sse("error", {"error": str(exc)})
            except Exception:
                pass
        finally:
            self._release_drill_slot()

    def _handle_upload_drill(self) -> None:
        raw_len = self.headers.get("Content-Length", "").strip()
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(400, {"error": "Missing or invalid Content-Length header."})
            return
        if length <= 0:
            self._send_json(400, {"error": "Request body is empty."})
            return
        if length > MAX_UPLOAD_REQUEST_BYTES:
            self._send_json(413, {"error": f"Upload request exceeds {MAX_UPLOAD_ARCHIVE_BYTES // (1024 * 1024)} MiB archive limit."})
            return

        fly_ip = self.headers.get("Fly-Client-IP", "").strip()
        xff = self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
        client_ip = fly_ip or xff or (self.client_address[0] if self.client_address else "unknown")
        if not self.server.check_upload_rate(client_ip):
            self._send_json(429, {"error": "Upload rate limit reached; wait a minute before testing another archive."})
            return

        try:
            raw = self.rfile.read(length)
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(400, {"error": "Invalid JSON upload payload."})
            return

        if not isinstance(body, dict):
            self._send_json(400, {"error": "Upload payload must be a JSON object."})
            return

        archive_name = sanitize_upload_name(body.get("archive_name"))
        if not archive_name:
            self._send_json(400, {"error": "Unsupported filename or extension. Allowed: .zip, .tar.gz, .tgz, .tar"})
            return

        b64_payload = body.get("archive_base64")
        if not isinstance(b64_payload, str) or not b64_payload.strip():
            self._send_json(400, {"error": "Missing archive_base64 content."})
            return

        try:
            archive_bytes = base64.b64decode(b64_payload, validate=True)
        except (binascii.Error, ValueError):
            self._send_json(400, {"error": "archive_base64 is not valid base64."})
            return

        if not archive_bytes:
            self._send_json(400, {"error": "Uploaded archive is empty."})
            return
        if len(archive_bytes) > MAX_UPLOAD_ARCHIVE_BYTES:
            self._send_json(
                413,
                {"error": f"Uploaded archive ({len(archive_bytes)} B) exceeds {MAX_UPLOAD_ARCHIVE_BYTES // (1024 * 1024)} MiB cap."},
            )
            return

        baseline_snapshot = sanitize_session_baseline(body.get("baseline_snapshot"))
        no_wait = bool(body.get("no_wait", False))
        if not self._acquire_drill_slot_sse(archive_name, "upload", no_wait=no_wait):
            return

        try:
            def emit_step(evt: dict[str, Any]) -> None:
                self._send_sse("step", evt)

            run_record = run_audit_pipeline(
                archive_name=archive_name,
                archive_bytes=archive_bytes,
                drill_client=self.server.drill_client,
                box_client=None,
                pinecone_client=None,
                llm_client=None,
                mode="upload",
                use_checkpoint=bool(self.server.checkpoint_id),
                checkpoint_id=self.server.checkpoint_id,
                persist_db=False,
                db_path=self.server.db_path,
                custom_baseline_snapshot=baseline_snapshot,
                on_step=emit_step,
            )
            self._send_sse("result", _compact_run(run_record))
            self._send_sse("done", {"ok": True})
        except BrokenPipeError:
            pass
        except Exception as exc:
            try:
                self._send_sse("error", {"error": str(exc)})
            except Exception:
                pass
        finally:
            self._release_drill_slot()

    def do_HEAD(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html", "/console", "/desk"):
            size = (STATIC_DIR / "index.html").stat().st_size
            self._send_head(200, "text/html; charset=utf-8", size)
            return
        if path == "/favicon.ico":
            if FAVICON_ICO_PATH.exists():
                self._send_head(200, "image/x-icon", FAVICON_ICO_PATH.stat().st_size, extra_headers={"Cache-Control": "no-cache"})
                return
            if FAVICON_PATH.exists():
                self._send_head(200, "image/svg+xml", FAVICON_PATH.stat().st_size, extra_headers={"Cache-Control": "no-cache"})
                return
        if path.startswith("/static/"):
            resolved = _resolve_static_file(path[len("/static/") :])
            if resolved is not None:
                target, mime = resolved
                self._send_head(200, mime, target.stat().st_size)
                return
        if path == "/api/status":
            self._send_head(200, "application/json; charset=utf-8", 0)
            return
        self._send_head(404, "application/json; charset=utf-8", 0)

    def _send_head(self, status: int, content_type: str, content_length: int, extra_headers: Optional[dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        if content_length:
            self.send_header("Content-Length", str(content_length))
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/favicon.ico":
            if FAVICON_ICO_PATH.exists():
                self._send_bytes(200, "image/x-icon", FAVICON_ICO_PATH.read_bytes(), extra_headers={"Cache-Control": "no-cache"})
                return
            if FAVICON_PATH.exists():
                self._send_bytes(200, "image/svg+xml", FAVICON_PATH.read_bytes(), extra_headers={"Cache-Control": "no-cache"})
                return

        if path in ("/", "/index.html", "/console", "/desk"):
            index_file = STATIC_DIR / "index.html"
            self._send_bytes(200, "text/html; charset=utf-8", index_file.read_bytes())
            return

        if path.startswith("/api/samples/"):
            fname = urllib.parse.unquote(path[len("/api/samples/") :])
            if fname in self.server.samples:
                sample_path = self.server.samples[fname]
                if sample_path.exists():
                    self._send_bytes(
                        200,
                        "application/octet-stream",
                        sample_path.read_bytes(),
                        extra_headers={"Content-Disposition": f'attachment; filename="{fname}"'},
                    )
                    return
            self._send_json(404, {"error": "sample_not_found"})
            return

        if path.startswith("/static/"):
            resolved = _resolve_static_file(path[len("/static/") :])
            if resolved is not None:
                target, mime = resolved
                self._send_bytes(200, mime, target.read_bytes())
                return
            self._send_json(404, {"error": "not_found"})
            return

        if path == "/api/status":
            self._handle_status()
            return

        if path == "/api/runs":
            runs = list_runs(limit=50, db_path=self.server.db_path)
            self._send_json(200, {"runs": [_compact_run(r) for r in runs]})
            return

        if path.startswith("/api/runs/"):
            parts = path[len("/api/runs/") :].split("/")
            run_id = parts[0]
            run = get_run(run_id, db_path=self.server.db_path)
            if not run:
                self._send_json(404, {"error": "run_not_found"})
                return
            if len(parts) == 1:
                self._send_json(200, _compact_run(run))
                return
            if len(parts) == 2 and parts[1] == "proof.json":
                body = json.dumps(run.get("proof_certificate") or {}, indent=2).encode("utf-8")
                self._send_bytes(200, "application/json; charset=utf-8", body)
                return
            if len(parts) == 2 and parts[1] == "proof.md":
                body = str(run.get("proof_markdown") or "").encode("utf-8")
                self._send_bytes(200, "text/markdown; charset=utf-8", body)
                return
            self._send_json(404, {"error": "not_found"})
            return

        if path == "/api/fire-drill/stream":
            self._handle_fire_drill(query)
            return

        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/fire-drill/upload":
            self._handle_upload_drill()
            return
        if path != "/api/owner/sync":
            self._send_json(404, {"error": "not_found"})
            return

        expected = self.server.owner_password
        provided = self.headers.get("X-Owner-Passphrase", "")
        if not expected or not hmac.compare_digest(provided, expected):
            self._send_json(401, {"error": "unauthorized"})
            return

        if not self.server.box_client:
            self._send_json(503, {"error": "Box connector unavailable on this instance"})
            return

        if not self.server.drill_lock.acquire(blocking=False):
            self._send_json(429, {"error": "Drill Sprite busy; retry shortly."})
            return

        with self.server._queue_lock:
            self.server._active_drill = {"archive_name": "owner-sync", "mode": "box_sync"}

        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8")) if raw else {}
            force = bool(body.get("force", False))

            layout = self.server.box_client.ensure_layout(self.server.box_root_name)
            entries = [e for e in self.server.box_client.list_items(layout["inbox"]) if e.get("type") == "file"]
            synced = []
            for entry in entries:
                fid = str(entry["id"])
                name = str(entry["name"])
                if not force and is_box_file_seen(fid, db_path=self.server.db_path):
                    continue
                run = run_audit_pipeline(
                    archive_name=name,
                    archive_bytes=None,
                    drill_client=self.server.drill_client,
                    box_client=self.server.box_client,
                    pinecone_client=self.server.pinecone_client,
                    llm_client=self.server.llm_client,
                    box_source_file_id=fid,
                    box_source_sha1=entry.get("sha1"),
                    box_proofs_folder_id=layout["proofs"],
                    mode="box_sync",
                    use_checkpoint=bool(self.server.checkpoint_id),
                    checkpoint_id=self.server.checkpoint_id,
                    persist_db=True,
                    db_path=self.server.db_path,
                )
                synced.append({"run_id": run["run_id"], "archive_name": name, "verdict": run["verdict"]})
            self._send_json(200, {"ok": True, "synced": synced})
        except Exception as exc:
            self._send_json(500, {"error": str(exc)})
        finally:
            self._release_drill_slot()


def _build_live_server(args: argparse.Namespace) -> BackstopWebServer:
    if args.env_file:
        _load_env_file(Path(args.env_file))
    drill_url = os.environ.get("BACKSTOP_DRILL_URL", "").strip()
    drill_key = os.environ.get("BACKSTOP_DRILL_KEY", "").strip()
    if not drill_url or not drill_key:
        raise SystemExit("BACKSTOP_DRILL_URL and BACKSTOP_DRILL_KEY must be set")

    conns = discover_connectors()
    connectors_meta = [
        {
            "provider": info["provider"],
            "id": info["id"],
            "display_name": info["display_name"],
            "access_policy": info["access_policy"],
        }
        for _, info in sorted(conns.items())
    ]
    pinecone = (
        PineconeClient(
            conns["pinecone"]["gateway_base_url"],
            index_name=os.environ.get("BACKSTOP_PINECONE_INDEX", "backstop-baselines"),
        )
        if "pinecone" in conns
        else None
    )
    box = BoxClient(conns["box"]["gateway_base_url"]) if "box" in conns else None
    llm = (
        MetaLLMClient(
            conns["meta"]["gateway_base_url"],
            model=os.environ.get("BACKSTOP_LLM_MODEL", "muse-ember-1.1"),
        )
        if "meta" in conns
        else None
    )
    return BackstopWebServer(
        (args.host, args.port),
        db_path=Path(args.db),
        samples_dir=Path(args.samples_dir),
        drill_client=DrillClient(drill_url, drill_key),
        pinecone_client=pinecone,
        box_client=box,
        llm_client=llm,
        checkpoint_id=os.environ.get("BACKSTOP_DRILL_CHECKPOINT", "").strip(),
        owner_password=os.environ.get("BACKSTOP_OWNER_PASSWORD", "").strip(),
        connectors_meta=connectors_meta,
        box_root_name=os.environ.get("BACKSTOP_BOX_ROOT", "Backstop"),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Backstop Console web server.")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--env-file", default=os.environ.get("BACKSTOP_ENV_FILE", "/home/sprite/backstop/ctrl.env"))
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH))
    parser.add_argument("--samples-dir", default="samples/out")
    args = parser.parse_args()
    srv = _build_live_server(args)
    sys.stderr.write(f"[web] listening on {args.host}:{args.port} db={args.db} checkpoint={srv.checkpoint_id or 'none'}\n")
    try:
        srv.serve_forever()
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
