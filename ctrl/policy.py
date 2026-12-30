"""Deterministic verdict policy for Backstop (AI proposes checks, code decides verdict)."""
from __future__ import annotations

from typing import Any, Optional

from .models import (
    FILE_DROP_FAIL_RATIO,
    ROW_DROP_FAIL_RATIO,
    VERDICT_CORRUPT,
    VERDICT_QUARANTINED,
    VERDICT_SILENT_ROT,
    VERDICT_VERIFIED,
    extract_baseline_snapshot,
)


def compute_structural_diff(
    current_snapshot: dict[str, Any],
    baseline_snapshot: Optional[dict[str, Any]],
) -> dict[str, Any]:
    """Compare current archive structural fingerprint against prior Pinecone baseline."""
    if not baseline_snapshot:
        return {
            "has_baseline": False,
            "table_diffs": {},
            "missing_tables": [],
            "missing_folders": [],
            "added_folders": [],
            "file_count_baseline": None,
            "file_count_current": current_snapshot.get("file_count", 0),
            "file_count_pct_change": 0.0,
            "critical_regressions": [],
        }

    base_tables: dict[str, int] = dict(baseline_snapshot.get("tables") or {})
    curr_tables: dict[str, int] = dict(current_snapshot.get("tables") or {})
    table_diffs: dict[str, dict[str, Any]] = {}
    missing_tables: list[str] = []
    critical_regressions: list[str] = []

    for tbl in sorted(set(base_tables.keys()) | set(curr_tables.keys())):
        b_val = int(base_tables.get(tbl, 0))
        c_val = int(curr_tables.get(tbl, 0))
        delta = c_val - b_val
        if tbl in base_tables and tbl not in curr_tables:
            missing_tables.append(tbl)
            pct = -100.0 if b_val > 0 else 0.0
            table_diffs[tbl] = {"baseline": b_val, "current": 0, "delta": delta, "pct_change": pct, "status": "MISSING"}
            critical_regressions.append(f"Table missing vs. baseline: {tbl} (had {b_val} rows)")
            continue
        if tbl not in base_tables:
            table_diffs[tbl] = {"baseline": 0, "current": c_val, "delta": delta, "pct_change": 0.0, "status": "ADDED"}
            continue
        pct = ((c_val - b_val) / b_val * 100.0) if b_val > 0 else 0.0
        drop_ratio = ((b_val - c_val) / b_val) if b_val > 0 else 0.0
        if drop_ratio >= ROW_DROP_FAIL_RATIO:
            status = "DROP"
            critical_regressions.append(f"Row drop >= {int(ROW_DROP_FAIL_RATIO * 100)}% in {tbl}: {b_val} -> {c_val} ({pct:.2f}%)")
        elif delta < 0:
            status = "MINOR_DROP"
        else:
            status = "OK"
        table_diffs[tbl] = {
            "baseline": b_val,
            "current": c_val,
            "delta": delta,
            "pct_change": round(pct, 2),
            "status": status,
        }

    base_folders = set(str(f) for f in (baseline_snapshot.get("folders") or []))
    curr_folders = set(str(f) for f in (current_snapshot.get("folders") or []))
    missing_folders = sorted(base_folders - curr_folders)
    added_folders = sorted(curr_folders - base_folders)
    for folder in missing_folders:
        critical_regressions.append(f"Folder missing vs. baseline: {folder}/")

    f_base = int(baseline_snapshot.get("file_count", 0))
    f_curr = int(current_snapshot.get("file_count", 0))
    f_pct = ((f_curr - f_base) / f_base * 100.0) if f_base > 0 else 0.0
    f_drop_ratio = ((f_base - f_curr) / f_base) if f_base > 0 else 0.0
    if f_drop_ratio >= FILE_DROP_FAIL_RATIO:
        critical_regressions.append(
            f"File count dropped >= {int(FILE_DROP_FAIL_RATIO * 100)}%: {f_base} -> {f_curr} ({f_pct:.2f}%)"
        )

    return {
        "has_baseline": True,
        "table_diffs": table_diffs,
        "missing_tables": missing_tables,
        "missing_folders": missing_folders,
        "added_folders": added_folders,
        "file_count_baseline": f_base,
        "file_count_current": f_curr,
        "file_count_pct_change": round(f_pct, 2),
        "critical_regressions": critical_regressions,
    }


def evaluate_policy(
    unpack_report: dict[str, Any],
    script_report: Optional[dict[str, Any]] = None,
    baseline_snapshot: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Deterministically assign QUARANTINED / CORRUPT / SILENT_ROT / VERIFIED."""
    snapshot = extract_baseline_snapshot(unpack_report)
    alarms: list[dict[str, str]] = list(unpack_report.get("security_alarms") or [])
    if script_report:
        alarms.extend(script_report.get("canary_alarms") or [])

    structural_diff = compute_structural_diff(snapshot, baseline_snapshot)
    reasons: list[str] = []

    if alarms:
        for alarm in alarms:
            reasons.append(f"{alarm.get('code', 'ALARM')}: {alarm.get('detail', '')}")
        return {
            "verdict": VERDICT_QUARANTINED,
            "reasons": reasons,
            "structural_diff": structural_diff,
            "snapshot": snapshot,
            "save_as_baseline": False,
            "alarms": alarms,
        }

    corrupt_reasons: list[str] = []
    if not unpack_report.get("unpack_ok"):
        corrupt_reasons.append(str(unpack_report.get("unpack_error") or "Archive extraction failed"))
    for sql_rep in unpack_report.get("sqlite_reports") or []:
        if not sql_rep.get("ok"):
            corrupt_reasons.append(f"SQLite integrity error in {sql_rep.get('path')}: {sql_rep.get('error')}")
    if corrupt_reasons:
        return {
            "verdict": VERDICT_CORRUPT,
            "reasons": corrupt_reasons,
            "structural_diff": structural_diff,
            "snapshot": snapshot,
            "save_as_baseline": False,
            "alarms": alarms,
        }

    rot_reasons: list[str] = list(structural_diff.get("critical_regressions") or [])
    if script_report is not None:
        if script_report.get("timed_out"):
            rot_reasons.append("Verification script timed out inside drill Sprite")
        elif int(script_report.get("exit_code", 0)) != 0:
            rot_reasons.append(f"Verification script exited {script_report.get('exit_code')}")
        parsed = script_report.get("parsed_result")
        if isinstance(parsed, dict) and parsed.get("passed") is False:
            summary = str(parsed.get("summary") or "Verification script reported failure")
            rot_reasons.append(f"Agent verification failed: {summary}")
    if rot_reasons:
        return {
            "verdict": VERDICT_SILENT_ROT,
            "reasons": rot_reasons,
            "structural_diff": structural_diff,
            "snapshot": snapshot,
            "save_as_baseline": False,
            "alarms": alarms,
        }

    reasons.append(
        f"Archive restored cleanly ({snapshot['file_count']} files, {snapshot['total_rows']} SQLite rows)"
    )
    if baseline_snapshot:
        if baseline_snapshot.get("pinecone_record_id"):
            reasons.append("No structural or row-count regressions vs. Pinecone baseline")
        elif baseline_snapshot.get("baseline_origin") == "session_baseline":
            reasons.append("No structural or row-count regressions vs. pinned session baseline")
        else:
            reasons.append("No structural or row-count regressions vs. local verified baseline")
    return {
        "verdict": VERDICT_VERIFIED,
        "reasons": reasons,
        "structural_diff": structural_diff,
        "snapshot": snapshot,
        "save_as_baseline": True,
        "alarms": alarms,
    }
