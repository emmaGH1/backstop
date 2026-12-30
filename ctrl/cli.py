"""CLI for seeding Box Inbox, running live Box/Pinecone/Meta syncs, and inspecting runs."""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from samples.make_samples import generate_samples

from .box_client import BoxClient
from .connectors import discover_connectors
from .db import DEFAULT_DB_PATH, is_box_file_seen, list_runs, set_meta
from .drill_client import DrillClient
from .llm_client import MetaLLMClient
from .pinecone_client import PineconeClient
from .pipeline import run_audit_pipeline


def _load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        k, v = stripped.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


def _sort_key_baselines_first(entry: dict) -> tuple[int, str]:
    name = str(entry.get("name") or "").lower()
    if "-w1." in name:
        return (0, name)
    if "-w2-" in name or "silent" in name:
        return (1, name)
    if "corrupt" in name:
        return (2, name)
    return (3, name)


def _init_clients() -> tuple[BoxClient, PineconeClient, MetaLLMClient, DrillClient, str]:
    conns = discover_connectors()
    for required in ("box", "pinecone", "meta"):
        if required not in conns:
            raise SystemExit(f"Missing connected Fly Sprites connector: {required!r} (found: {sorted(conns.keys())})")
    box = BoxClient(conns["box"]["gateway_base_url"])
    pinecone = PineconeClient(
        conns["pinecone"]["gateway_base_url"],
        index_name=os.environ.get("BACKSTOP_PINECONE_INDEX", "backstop-baselines"),
    )
    llm = MetaLLMClient(
        conns["meta"]["gateway_base_url"],
        model=os.environ.get("BACKSTOP_LLM_MODEL", "muse-ember-1.1"),
    )
    drill_url = os.environ.get("BACKSTOP_DRILL_URL", "").strip()
    drill_key = os.environ.get("BACKSTOP_DRILL_KEY", "").strip()
    if not drill_url or not drill_key:
        raise SystemExit("BACKSTOP_DRILL_URL and BACKSTOP_DRILL_KEY must be set in ctrl.env")
    drill = DrillClient(drill_url, drill_key)
    checkpoint_id = os.environ.get("BACKSTOP_DRILL_CHECKPOINT", "").strip()
    return box, pinecone, llm, drill, checkpoint_id


def cmd_seed_box(args: argparse.Namespace) -> int:
    conns = discover_connectors()
    if "box" not in conns:
        raise SystemExit("Box connector not found")
    box = BoxClient(conns["box"]["gateway_base_url"])
    layout = box.ensure_layout(os.environ.get("BACKSTOP_BOX_ROOT", "Backstop"))
    out_dir = Path(args.out_dir)
    samples = generate_samples(out_dir)
    uploaded = []
    for name, path in samples.items():
        res = box.upload_file(layout["inbox"], name, path.read_bytes(), reuse_if_exists=True)
        uploaded.append({"name": name, "bytes": path.stat().st_size, **res})
    append_only = box.check_append_only(uploaded[0]["id"]) if uploaded else {}
    if append_only:
        checked_at = datetime.now(timezone.utc).isoformat()
        set_meta("box_append_only_probe", {**append_only, "file_id": uploaded[0]["id"]}, checked_at, db_path=Path(args.db))
    print(json.dumps({"layout": layout, "uploaded": uploaded, "append_only_check": append_only}, indent=2))
    return 0


def cmd_sync_box(args: argparse.Namespace) -> int:
    box, pinecone, llm, drill, checkpoint_id = _init_clients()
    layout = box.ensure_layout(os.environ.get("BACKSTOP_BOX_ROOT", "Backstop"))
    pinecone.ensure_index()
    entries = [e for e in box.list_items(layout["inbox"]) if e.get("type") == "file"]
    entries.sort(key=_sort_key_baselines_first)

    results = []
    for entry in entries:
        fid = str(entry["id"])
        name = str(entry["name"])
        if not args.force and is_box_file_seen(fid, db_path=Path(args.db)):
            continue
        use_cp = (not args.no_checkpoint) and bool(checkpoint_id)
        sys.stderr.write(f"[sync] auditing {name} (box_id={fid})...\n")
        run = run_audit_pipeline(
            archive_name=name,
            archive_bytes=None,
            drill_client=drill,
            box_client=box,
            pinecone_client=pinecone,
            llm_client=llm,
            box_source_file_id=fid,
            box_source_sha1=entry.get("sha1"),
            box_proofs_folder_id=layout["proofs"],
            mode="box_sync",
            use_checkpoint=use_cp,
            checkpoint_id=checkpoint_id,
            persist_db=True,
            db_path=Path(args.db),
        )
        results.append(
            {
                "run_id": run["run_id"],
                "archive_name": run["archive_name"],
                "verdict": run["verdict"],
                "box_source_file_id": run["box_source_file_id"],
                "box_proof_json_id": run["box_proof_json_id"],
                "box_proof_md_id": run["box_proof_md_id"],
                "pinecone_baseline_id": run["pinecone_baseline_id"],
                "pinecone_incident_id": run["pinecone_incident_id"],
                "baseline_updated": run["baseline_updated"],
                "agent_source": run["agent_source"],
                "agent_model": run["agent_model"],
                "agent_usage": run["agent_usage"],
                "agent_latency_ms": run["agent_latency_ms"],
                "reasons": run["reasons"],
                "drill_reset": run["drill_reset"],
                "proof_error": run.get("proof_error"),
            }
        )
        # Allow serverless Pinecone index to reflect newly written -w1 baseline before -w2 queries it.
        if run["baseline_updated"]:
            time.sleep(8.0)

    print(json.dumps({"synced": len(results), "results": results}, indent=2))
    return 0


def cmd_list_runs(args: argparse.Namespace) -> int:
    rows = list_runs(limit=args.limit, db_path=Path(args.db))
    for r in rows:
        print(
            f"{r['checked_at_utc'][:19]}  {r['verdict']:11s}  {r['archive_name']:32s}  "
            f"box_proof={r.get('box_proof_json_id') or '-':14s}  "
            f"pc={r.get('pinecone_baseline_id') or '-':22s}  "
            f"agent={r.get('agent_source') or '-'}"
        )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Backstop control CLI.")
    parser.add_argument("--env-file", default=os.environ.get("BACKSTOP_ENV_FILE", "/home/sprite/backstop/ctrl.env"))
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH))
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_seed = sub.add_parser("seed-box", help="Upload deterministic sample backups to Backstop/Inbox on Box.")
    p_seed.add_argument("--out-dir", default="samples/out")
    p_seed.set_defaults(func=cmd_seed_box)

    p_sync = sub.add_parser("sync-box", help="Audit backups in Backstop/Inbox via drill Sprite + Pinecone + Meta Muse.")
    p_sync.add_argument("--force", action="store_true", help="Re-audit files even if already seen in SQLite.")
    p_sync.add_argument("--no-checkpoint", action="store_true", help="Use scratch wipe instead of Sprite checkpoint restore.")
    p_sync.set_defaults(func=cmd_sync_box)

    p_list = sub.add_parser("list-runs", help="List recorded runs from SQLite.")
    p_list.add_argument("--limit", type=int, default=20)
    p_list.set_defaults(func=cmd_list_runs)

    args = parser.parse_args()
    if args.env_file:
        _load_env_file(Path(args.env_file))
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
