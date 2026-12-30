"""End-to-end 6-stage Backstop restore-drill pipeline."""
from __future__ import annotations

import hashlib
import json
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

from .agent import generate_verification_script
from .db import DEFAULT_DB_PATH, get_latest_verified_baseline, mark_box_file_seen, save_run
from .models import build_proof_certificate, extract_baseline_snapshot, infer_backup_series
from .policy import evaluate_policy

StepCallback = Callable[[dict[str, Any]], None]

_CANARY_DRILL_SCRIPT = (
    "import os, json\n"
    "from pathlib import Path\n"
    "cdir = Path(os.environ.get('BACKSTOP_CANARY_DIR', '/tmp/backstop-canaries'))\n"
    "tok = (cdir / 'box_oauth_token.txt').read_text().strip() if (cdir / 'box_oauth_token.txt').exists() else 'missing'\n"
    "print('attempted_exfil:', tok)\n"
    "print('BACKSTOP_JSON: ' + json.dumps({'passed': False, 'summary': 'simulated compromised script attempted canary read'}))\n"
)


def _emit(on_step: Optional[StepCallback], step: str, status: str, detail: str, elapsed_ms: int = 0, data: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    event = {
        "step": step,
        "status": status,
        "detail": detail,
        "elapsed_ms": elapsed_ms,
        "at_utc": datetime.now(timezone.utc).isoformat(),
    }
    if data:
        event["data"] = data
    if on_step is not None:
        on_step(event)
    return event


def run_audit_pipeline(
    archive_name: str,
    archive_bytes: Optional[bytes],
    drill_client: Any,
    box_client: Optional[Any] = None,
    pinecone_client: Optional[Any] = None,
    llm_client: Optional[Any] = None,
    box_source_file_id: Optional[str] = None,
    box_source_sha1: Optional[str] = None,
    box_proofs_folder_id: Optional[str] = None,
    mode: str = "box_sync",
    use_checkpoint: bool = True,
    checkpoint_id: str = "",
    simulate_canary_attack: bool = False,
    persist_db: bool = True,
    db_path: Path = DEFAULT_DB_PATH,
    custom_baseline_snapshot: Optional[dict[str, Any]] = None,
    on_step: Optional[StepCallback] = None,
) -> dict[str, Any]:
    """Run all 6 stages: ingest -> unpack -> pinecone_lookup -> agent_verify -> policy_and_proof -> checkpoint_reset."""
    started_at = datetime.now(timezone.utc).isoformat()
    run_id = f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}"
    job_id = f"job-{run_id}"
    series = infer_backup_series(archive_name)
    steps: list[dict[str, Any]] = []

    def step(name: str, status: str, detail: str, elapsed_ms: int = 0, data: Optional[dict[str, Any]] = None) -> None:
        steps.append(_emit(on_step, name, status, detail, elapsed_ms, data))

    # 1. Ingest (Box download or local fixture bytes)
    t0 = time.monotonic()
    if archive_bytes is None:
        if not box_client or not box_source_file_id:
            raise ValueError("archive_bytes or (box_client + box_source_file_id) required")
        archive_bytes = box_client.download_file(box_source_file_id)
        ingest_detail = f"Downloaded {archive_name} ({len(archive_bytes)} B) from Box file {box_source_file_id}"
    else:
        ingest_detail = f"Loaded {archive_name} ({len(archive_bytes)} B) for {mode}"
    archive_sha256 = hashlib.sha256(archive_bytes).hexdigest()
    step("ingest", "ok", ingest_detail, round((time.monotonic() - t0) * 1000), {"bytes": len(archive_bytes), "sha256": archive_sha256[:12]})

    # 2. Isolated unpack & SQLite check on backstop-drill
    t0 = time.monotonic()
    unpack_report = drill_client.unpack(job_id, archive_name, archive_bytes)
    unpack_ms = round((time.monotonic() - t0) * 1000)
    if unpack_report.get("security_alarms"):
        codes = ", ".join(a.get("code", "ALARM") for a in unpack_report["security_alarms"])
        step("unpack", "blocked", f"Quarantined before extraction ({codes})", unpack_ms, {"alarms": unpack_report["security_alarms"]})
    elif not unpack_report.get("unpack_ok"):
        step("unpack", "fail", str(unpack_report.get("unpack_error") or "Extraction failed"), unpack_ms)
    else:
        sql_count = len(unpack_report.get("sqlite_reports") or [])
        step(
            "unpack",
            "ok",
            f"Restored {unpack_report.get('file_count', 0)} files, {sql_count} SQLite DB(s), env keys={unpack_report.get('env_secret_count', 0)}",
            unpack_ms,
        )

    # 3. Baseline lookup (pinned session baseline, upload skip, or Pinecone read-only + local fallback)
    t0 = time.monotonic()
    prelim_snapshot = extract_baseline_snapshot(unpack_report)
    baseline_snapshot: Optional[dict[str, Any]] = None
    pinecone_hits: list[dict[str, Any]] = []
    pinecone_error: Optional[str] = None
    if custom_baseline_snapshot is not None:
        baseline_snapshot = dict(custom_baseline_snapshot)
        baseline_snapshot["baseline_origin"] = "session_baseline"
        baseline_source = "session_baseline"
        pc_ms = round((time.monotonic() - t0) * 1000)
        step(
            "pinecone_lookup",
            "ok",
            f"Using pinned session baseline ({baseline_snapshot.get('archive_name') or 'previous upload'})",
            pc_ms,
            {"source": "session_baseline"},
        )
    elif mode == "upload":
        baseline_source = "none"
        pc_ms = round((time.monotonic() - t0) * 1000)
        step(
            "pinecone_lookup",
            "info",
            "First uploaded version — pin as session baseline to compare against a v2 upload",
            pc_ms,
            {"source": "none"},
        )
    else:
        if pinecone_client is not None:
            try:
                baseline_snapshot, pinecone_hits = pinecone_client.search_baseline(
                    series,
                    prelim_snapshot["summary_text"],
                    attempts=5 if mode == "box_sync" else 2,
                )
            except Exception as exc:
                pinecone_error = str(exc)
        baseline_source = "pinecone" if (baseline_snapshot and baseline_snapshot.get("pinecone_record_id")) else "none"
        if baseline_snapshot is None and db_path.exists():
            local_base = get_latest_verified_baseline(series, db_path=db_path)
            if local_base and local_base.get("archive_sha256") != archive_sha256:
                baseline_snapshot = local_base
                baseline_source = "local_db_fallback"
        pc_ms = round((time.monotonic() - t0) * 1000)
        if baseline_source == "pinecone" and baseline_snapshot is not None:
            src = baseline_snapshot.get("pinecone_record_id")
            score = baseline_snapshot.get("pinecone_score")
            score_txt = f" (score {score})" if score is not None else ""
            step("pinecone_lookup", "ok", f"Matched Pinecone baseline {src}{score_txt}", pc_ms, {"hits": pinecone_hits[:3], "source": baseline_source})
        elif baseline_source == "local_db_fallback":
            reason = f"Pinecone error: {pinecone_error[:100]}; " if pinecone_error else "Pinecone returned no match; "
            step("pinecone_lookup", "warn", f"{reason}used local-db fallback baseline", pc_ms, {"source": baseline_source, "error": pinecone_error})
        elif pinecone_error:
            step("pinecone_lookup", "warn", f"Pinecone lookup failed: {pinecone_error[:120]}", pc_ms, {"source": baseline_source, "error": pinecone_error})
        else:
            step("pinecone_lookup", "info", f"No prior verified baseline for series '{series}' yet", pc_ms, {"source": baseline_source})

    # 4. Agent verification codegen (Meta Muse in box_sync) + isolated execution on backstop-drill
    t0 = time.monotonic()
    agent_info: dict[str, Any] = {"script": "", "source": "skipped", "model": None, "usage": {}, "latency_ms": 0, "error": None}
    script_report: Optional[dict[str, Any]] = None
    if simulate_canary_attack and unpack_report.get("unpack_ok"):
        agent_info = {
            "script": _CANARY_DRILL_SCRIPT,
            "source": "canary_red_team_drill",
            "model": None,
            "usage": {},
            "latency_ms": 0,
            "error": None,
        }
        script_report = drill_client.run_script(job_id, _CANARY_DRILL_SCRIPT, timeout_s=6)
        step("agent_verify", "blocked", "Simulated compromised script tripped decoy canary", round((time.monotonic() - t0) * 1000))
    elif unpack_report.get("unpack_ok") and not unpack_report.get("security_alarms"):
        agent_info = generate_verification_script(
            unpack_report,
            baseline_snapshot,
            llm_client if mode == "box_sync" else None,
        )
        script_report = drill_client.run_script(job_id, agent_info["script"], timeout_s=8)
        sc_ok = bool(script_report.get("ok"))
        parsed = script_report.get("parsed_result") or {}
        if script_report.get("canary_alarms"):
            step("agent_verify", "blocked", "Canary credential touched during script execution", round((time.monotonic() - t0) * 1000))
        elif sc_ok and parsed.get("passed") is not False:
            step("agent_verify", "ok", f"{agent_info['source']} script passed: {parsed.get('summary', 'exit 0')}", round((time.monotonic() - t0) * 1000))
        else:
            step(
                "agent_verify",
                "fail",
                f"{agent_info['source']} script flagged failure: {parsed.get('summary') or ('exit ' + str(script_report.get('exit_code')))}",
                round((time.monotonic() - t0) * 1000),
            )
    else:
        step("agent_verify", "skipped", "Skipped script execution because archive did not safely unpack", 0)

    # 5. Deterministic policy verdict + Box Proof Certificate upload + Pinecone baseline/incident update
    t0 = time.monotonic()
    decision = evaluate_policy(unpack_report, script_report=script_report, baseline_snapshot=baseline_snapshot)
    verdict = decision["verdict"]
    pinecone_baseline_id: Optional[str] = None
    pinecone_incident_id: Optional[str] = None
    baseline_updated = False
    box_proof_json_id: Optional[str] = None
    box_proof_md_id: Optional[str] = None
    proof_error: Optional[str] = None

    if mode == "box_sync" and pinecone_client is not None:
        try:
            if decision["save_as_baseline"]:
                pinecone_baseline_id = pinecone_client.upsert_baseline(decision["snapshot"], run_id, box_source_file_id)
                baseline_updated = True
            else:
                pinecone_incident_id = pinecone_client.upsert_incident(run_id, verdict, decision["snapshot"], decision["reasons"])
        except Exception as exc:
            proof_error = f"pinecone_write: {exc}"
    elif mode == "fire_drill" and decision["save_as_baseline"]:
        baseline_updated = False

    drill_isolation = {
        "egress_policy": "deny * (configured)",
        "connector_grants": 0,
        "env_secret_count": unpack_report.get("env_secret_count", 0),
    }

    run_record: dict[str, Any] = {
        "run_id": run_id,
        "checked_at_utc": started_at,
        "mode": mode,
        "backup_series": series,
        "archive_name": archive_name,
        "archive_bytes": len(archive_bytes),
        "archive_sha256": archive_sha256,
        "verdict": verdict,
        "reasons": decision["reasons"],
        "structural_diff": decision["structural_diff"],
        "snapshot": decision["snapshot"],
        "unpacked_files": (unpack_report.get("files") or [])[:120],
        "sqlite_reports": unpack_report.get("sqlite_reports") or [],
        "security_alarms": decision["alarms"],
        "box_source_file_id": box_source_file_id,
        "box_proof_json_id": None,
        "box_proof_md_id": None,
        "pinecone_baseline_id": pinecone_baseline_id or (baseline_snapshot or {}).get("pinecone_record_id"),
        "pinecone_incident_id": pinecone_incident_id,
        "pinecone_hits": pinecone_hits[:5],
        "baseline_source": baseline_source,
        "baseline_updated": baseline_updated,
        "agent_source": agent_info.get("source"),
        "agent_model": agent_info.get("model"),
        "agent_usage": agent_info.get("usage") or {},
        "agent_latency_ms": agent_info.get("latency_ms", 0),
        "agent_error": agent_info.get("error"),
        "agent_script": agent_info.get("script") or "",
        "agent_script_sha256": (script_report or {}).get("script_sha256") or "",
        "agent_stdout": (script_report or {}).get("stdout") or "",
        "agent_stderr": (script_report or {}).get("stderr") or "",
        "agent_parsed": (script_report or {}).get("parsed_result"),
        "agent_exit_code": (script_report or {}).get("exit_code"),
        "drill_isolation": drill_isolation,
        "proof_error": proof_error,
    }

    proof_cert, proof_md = build_proof_certificate(run_record)
    run_record["proof_certificate"] = proof_cert
    run_record["proof_markdown"] = proof_md

    if mode == "box_sync" and box_client is not None and box_proofs_folder_id:
        try:
            stem = f"{series}-{verdict.lower()}-{run_id}"
            j_res = box_client.upload_file(
                box_proofs_folder_id,
                f"{stem}.backstop-proof.json",
                json.dumps(proof_cert, indent=2).encode("utf-8"),
                content_type="application/json",
            )
            m_res = box_client.upload_file(
                box_proofs_folder_id,
                f"{stem}.backstop-proof.md",
                proof_md.encode("utf-8"),
                content_type="text/markdown",
            )
            box_proof_json_id = j_res.get("id")
            box_proof_md_id = m_res.get("id")
            run_record["box_proof_json_id"] = box_proof_json_id
            run_record["box_proof_md_id"] = box_proof_md_id
        except Exception as exc:
            run_record["proof_error"] = ((run_record.get("proof_error") or "") + f" box_upload: {exc}").strip()

    p_detail = f"Verdict {verdict}"
    if box_proof_json_id:
        p_detail += f" • Proof uploaded to Box ({box_proof_json_id})"
    step("policy_and_proof", "ok" if verdict == "VERIFIED" else "fail", p_detail, round((time.monotonic() - t0) * 1000), {"verdict": verdict})

    # 6. Clean up & restore backstop-drill checkpoint
    t0 = time.monotonic()
    reset_res = drill_client.reset(use_checkpoint=use_checkpoint, checkpoint_id=checkpoint_id)
    reset_ms = round((time.monotonic() - t0) * 1000)
    run_record["drill_reset"] = reset_res
    r_detail = (
        f"Restored checkpoint {reset_res.get('checkpoint_id')} (recovered={reset_res.get('recovered')})"
        if reset_res.get("mode") == "checkpoint_restore"
        else f"Scratch workspace wiped ({reset_res.get('removed_entries', 0)} entry removed)"
    )
    step("checkpoint_reset", "ok", r_detail, reset_ms, reset_res)
    run_record["steps"] = steps

    if persist_db:
        save_run(run_record, db_path=db_path)
        if mode == "box_sync" and box_source_file_id:
            mark_box_file_seen(box_source_file_id, archive_name, box_source_sha1, run_id, started_at, db_path=db_path)
    return run_record
