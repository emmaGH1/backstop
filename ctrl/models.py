"""Shared domain models, series naming, baselines, and proof certificate builders."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any, Optional

VERDICT_VERIFIED = "VERIFIED"
VERDICT_SILENT_ROT = "SILENT_ROT"
VERDICT_CORRUPT = "CORRUPT"
VERDICT_QUARANTINED = "QUARANTINED"

ROW_DROP_FAIL_RATIO = 0.20
FILE_DROP_FAIL_RATIO = 0.20

_ARCHIVE_EXT_RE = re.compile(r"\.(tar\.gz|tgz|tar|zip)$", re.IGNORECASE)
_VERSION_SUFFIX_RE = re.compile(
    r"(?:[-_](?:"
    r"w\d+|v\d+|r\d+|\d{4}-\d{2}-\d{2}|\d{8}|"
    r"silent[-_]rot|corrupt(?:ed)?|zipslip|tampered|healthy|clean|broken|bad|good|baseline|latest|backup"
    r"))+$",
    re.IGNORECASE,
)


def infer_backup_series(archive_name: str) -> str:
    """Normalize versioned/scenario archive filenames to a stable backup series slug."""
    base = (archive_name or "").rsplit("/", 1)[-1].rsplit("\\", 1)[-1].strip()
    stem = _ARCHIVE_EXT_RE.sub("", base)
    # Strip trailing marker segments repeatedly (e.g., life-ledger-w2-silent-rot -> life-ledger).
    prev = None
    while prev != stem:
        prev = stem
        stem = _VERSION_SUFFIX_RE.sub("", stem)
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", stem).strip("-_.").lower()
    return slug or "unnamed-backup"


def extract_baseline_snapshot(unpack_report: dict[str, Any]) -> dict[str, Any]:
    """Build a canonical structural fingerprint from a drill unpack report."""
    archive_name = str(unpack_report.get("archive_name") or "")
    series = infer_backup_series(archive_name)
    tables: dict[str, int] = {}
    sqlite_reports = unpack_report.get("sqlite_reports") or []
    sqlite_ok = True
    for report in sqlite_reports:
        rel_path = str(report.get("path") or "db.sqlite")
        if not report.get("ok"):
            sqlite_ok = False
        for tbl, info in sorted((report.get("tables") or {}).items()):
            row_count = int(info.get("row_count", 0)) if isinstance(info, dict) else int(info)
            tables[f"{rel_path}:{tbl}"] = row_count

    folders = sorted(str(f) for f in (unpack_report.get("folders") or []))
    files = unpack_report.get("files") or []
    file_count = int(unpack_report.get("file_count", len(files)))
    total_bytes = int(unpack_report.get("total_unpacked_bytes", 0))
    total_rows = sum(tables.values())

    table_summary = ", ".join(f"{k}={v}" for k, v in sorted(tables.items())) or "none"
    folder_summary = ", ".join(folders) or "root"
    summary_text = (
        f"backup_series={series} archive={archive_name} files={file_count} "
        f"bytes={total_bytes} folders=[{folder_summary}] "
        f"sqlite_ok={sqlite_ok} total_rows={total_rows} tables=[{table_summary}]"
    )

    return {
        "backup_series": series,
        "archive_name": archive_name,
        "archive_sha256": str(unpack_report.get("archive_sha256") or ""),
        "archive_bytes": int(unpack_report.get("archive_bytes", 0)),
        "file_count": file_count,
        "total_unpacked_bytes": total_bytes,
        "folders": folders,
        "tables": tables,
        "total_rows": total_rows,
        "sqlite_ok": sqlite_ok,
        "summary_text": summary_text,
    }


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_proof_certificate(run: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """Produce deterministic JSON dict + Markdown Restore Proof Certificate for Box upload."""
    checked_at = str(run.get("checked_at_utc") or datetime.now(timezone.utc).isoformat())
    script = run.get("agent_script")
    script_sha = str(run.get("agent_script_sha256") or (_sha256_text(script) if script else ""))

    diff = run.get("structural_diff") or {}
    reasons = [str(r) for r in (run.get("reasons") or [])]
    alarms = run.get("security_alarms") or []

    cert: dict[str, Any] = {
        "proof_version": "1.0",
        "run_id": str(run.get("run_id") or ""),
        "checked_at_utc": checked_at,
        "verdict": str(run.get("verdict") or VERDICT_CORRUPT),
        "backup_series": str(run.get("backup_series") or infer_backup_series(str(run.get("archive_name") or ""))),
        "archive_name": str(run.get("archive_name") or ""),
        "archive_sha256": str(run.get("archive_sha256") or ""),
        "box_source_file_id": run.get("box_source_file_id"),
        "reasons": reasons,
        "structural_diff": diff,
        "sqlite_reports": run.get("sqlite_reports") or [],
        "security_alarms": alarms,
        "agent_script_sha256": script_sha,
        "drill_isolation": run.get("drill_isolation") or {},
        "pinecone_baseline_id": run.get("pinecone_baseline_id"),
        "baseline_updated": bool(run.get("baseline_updated", False)),
    }

    lines = [
        f"# Backstop Restore Proof — {cert['archive_name']}",
        "",
        f"- **Run ID:** `{cert['run_id']}`",
        f"- **Checked (UTC):** `{cert['checked_at_utc']}`",
        f"- **Verdict:** **{cert['verdict']}**",
        f"- **Backup Series:** `{cert['backup_series']}`",
        f"- **Archive SHA-256:** `{cert['archive_sha256']}`",
        f"- **Box Source File ID:** `{cert['box_source_file_id'] or 'local-sample'}`",
        f"- **Pinecone Baseline ID:** `{cert['pinecone_baseline_id'] or 'none'}`",
        f"- **Baseline Updated:** `{cert['baseline_updated']}`",
        f"- **Agent Script SHA-256:** `{cert['agent_script_sha256'] or 'none'}`",
        "",
        "## Decision Reasons",
    ]
    if reasons:
        for reason in reasons:
            lines.append(f"- {reason}")
    else:
        lines.append("- Archive extracted, integrity verified, and no regressions detected.")

    if diff.get("has_baseline"):
        lines.extend(["", "## Structural Diff vs. Pinecone Baseline"])
        table_diffs = diff.get("table_diffs") or {}
        if table_diffs:
            lines.append("| Table | Baseline | Current | Delta | % Change | Status |")
            lines.append("|---|---:|---:|---:|---:|---|")
            for tbl, td in sorted(table_diffs.items()):
                lines.append(
                    f"| `{tbl}` | {td['baseline']} | {td['current']} | {td['delta']:+d} "
                    f"| {td['pct_change']:+.2f}% | {td['status']} |"
                )
        if diff.get("missing_folders"):
            lines.append(f"- **Missing Folders:** {', '.join(f'`{f}`' for f in diff['missing_folders'])}")
        if diff.get("file_count_baseline") is not None:
            lines.append(
                f"- **File Count:** {diff['file_count_baseline']} → {diff['file_count_current']} "
                f"({diff['file_count_pct_change']:+.2f}%)"
            )

    if alarms:
        lines.extend(["", "## Security Alarms"])
        for alarm in alarms:
            code = alarm.get("code", "ALARM")
            detail = alarm.get("detail", "")
            lines.append(f"- **{code}:** {detail}")

    lines.extend([
        "",
        "## Proof JSON Digest",
        f"`{hashlib.sha256(json.dumps(cert, sort_keys=True).encode('utf-8')).hexdigest()}`",
        "",
    ])
    return cert, "\n".join(lines)
