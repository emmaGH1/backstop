"""Verification script generator (Meta Muse proposes Python checks, drill Sprite executes)."""
from __future__ import annotations

import json
import re
from typing import Any, Optional

_FENCE_RE = re.compile(r"```(?:python|py)?\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)

_SYSTEM_PROMPT = (
    "You write concise, read-only Python 3 standard-library verification scripts for restored personal backups.\n"
    "Rules:\n"
    "- Output ONLY executable Python code (no markdown prose).\n"
    "- Current working directory (.) is the extracted backup root.\n"
    "- Use ONLY Python standard library modules (os, json, csv, sqlite3, pathlib, hashlib).\n"
    "- Do NOT modify or delete files, do NOT import subprocess/socket/urllib/http, do NOT read outside '.'.\n"
    "- Check domain integrity (SQLite PRAGMA integrity_check, key table row counts, non-empty files, CSV/JSON/Markdown readability).\n"
    "- If a baseline is supplied, check for missing folders, missing tables, or >=20% row/file count drops.\n"
    "- End by printing ONE line prefixed with BACKSTOP_JSON: followed by a JSON object with keys: "
    '{"passed": bool, "checks": [{"name": str, "ok": bool, "detail": str}], "summary": str}.\n'
    "- Keep the script under 70 lines."
)


def extract_python_code(text: str) -> str:
    """Strip optional markdown code fences and return raw Python source."""
    raw = (text or "").strip()
    match = _FENCE_RE.search(raw)
    if match:
        return match.group(1).strip()
    return raw


def build_deterministic_fallback_script(
    unpack_report: dict[str, Any],
    baseline_snapshot: Optional[dict[str, Any]] = None,
) -> str:
    """Stdlib verification script used for zero-burn Fire Drills or LLM syntax fallback."""
    expected_tables: dict[str, int] = dict((baseline_snapshot or {}).get("tables") or {})
    expected_folders: list[str] = list((baseline_snapshot or {}).get("folders") or [])
    expected_files: int = int((baseline_snapshot or {}).get("file_count") or 0)
    sqlite_paths: list[str] = [str(r.get("path")) for r in (unpack_report.get("sqlite_reports") or []) if r.get("path")]

    lines = [
        "import json, os, sqlite3",
        "from pathlib import Path",
        "",
        f"EXPECTED_TABLES = {json.dumps(expected_tables)}",
        f"EXPECTED_FOLDERS = {json.dumps(expected_folders)}",
        f"EXPECTED_FILES = {expected_files}",
        f"SQLITE_PATHS = {json.dumps(sqlite_paths)}",
        "",
        "checks = []",
        "passed = True",
        "files = [p for p in Path('.').rglob('*') if p.is_file()]",
        "folders = sorted({p.parent.as_posix() for p in files if p.parent.as_posix() != '.'})",
        "for rel in sorted(list({p.parent.as_posix() for p in files})):",
        "    if rel != '.' and '/' in rel:",
        "        parts = rel.split('/')",
        "        for i in range(1, len(parts)):",
        "            d = '/'.join(parts[:i])",
        "            if d not in folders:",
        "                folders.append(d)",
        "",
        "non_empty_ok = all(p.stat().st_size > 0 for p in files) and len(files) > 0",
        "checks.append({'name': 'files_non_empty', 'ok': non_empty_ok, 'detail': f'{len(files)} files'})",
        "if not non_empty_ok:",
        "    passed = False",
        "",
        "if EXPECTED_FILES > 0:",
        "    file_ok = (len(files) >= EXPECTED_FILES * 0.8)",
        "    checks.append({'name': 'baseline_file_count', 'ok': file_ok, 'detail': f'{len(files)} vs baseline {EXPECTED_FILES}'})",
        "    if not file_ok:",
        "        passed = False",
        "",
        "for folder in EXPECTED_FOLDERS:",
        "    ok = folder in folders",
        "    checks.append({'name': f'folder:{folder}', 'ok': ok, 'detail': 'present' if ok else 'missing'})",
        "    if not ok:",
        "        passed = False",
        "",
        "actual_tables = {}",
        "for sp in SQLITE_PATHS:",
        "    p = Path(sp)",
        "    if not p.exists():",
        "        checks.append({'name': f'sqlite:{sp}', 'ok': False, 'detail': 'missing'})",
        "        passed = False",
        "        continue",
        "    conn = sqlite3.connect(f'file:{p.resolve()}?mode=ro', uri=True)",
        "    integ = conn.execute('PRAGMA integrity_check').fetchone()[0]",
        "    ok = (integ == 'ok')",
        "    checks.append({'name': f'sqlite_integrity:{sp}', 'ok': ok, 'detail': str(integ)})",
        "    if not ok:",
        "        passed = False",
        "    for (tname,) in conn.execute(\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'\"):",
        "        safe_t = tname.replace('\"', '\"\"')",
        "        cnt = int(conn.execute(f'SELECT COUNT(*) FROM \"{safe_t}\"').fetchone()[0])",
        "        actual_tables[f'{sp}:{tname}'] = cnt",
        "    conn.close()",
        "",
        "for key, base_cnt in sorted(EXPECTED_TABLES.items()):",
        "    cur_cnt = actual_tables.get(key)",
        "    if cur_cnt is None:",
        "        checks.append({'name': f'table:{key}', 'ok': False, 'detail': f'missing (baseline {base_cnt})'})",
        "        passed = False",
        "    else:",
        "        ok = cur_cnt >= base_cnt * 0.8",
        "        pct = ((cur_cnt - base_cnt) / base_cnt * 100.0) if base_cnt else 0.0",
        "        checks.append({'name': f'table:{key}', 'ok': ok, 'detail': f'{cur_cnt} vs {base_cnt} ({pct:+.1f}%)'})",
        "        if not ok:",
        "            passed = False",
        "",
        "summary = 'all checks passed' if passed else ', '.join(c['name'] + '=' + c['detail'] for c in checks if not c['ok'])",
        "print('BACKSTOP_JSON: ' + json.dumps({'passed': passed, 'checks': checks, 'summary': summary}))",
    ]
    return "\n".join(lines) + "\n"


def generate_verification_script(
    unpack_report: dict[str, Any],
    baseline_snapshot: Optional[dict[str, Any]],
    llm_client: Optional[Any],
) -> dict[str, Any]:
    """Generate a tailored Python verification script via Meta Muse, with syntax validation."""
    if llm_client is None:
        return {
            "script": build_deterministic_fallback_script(unpack_report, baseline_snapshot),
            "source": "deterministic_probe",
            "model": None,
            "usage": {},
            "latency_ms": 0,
            "error": None,
        }

    manifest = {
        "archive_name": unpack_report.get("archive_name"),
        "folders": (unpack_report.get("folders") or [])[:40],
        "files": [
            {"path": f.get("path"), "size": f.get("size"), "kind": f.get("kind")}
            for f in (unpack_report.get("files") or [])[:40]
        ],
        "sqlite_reports": unpack_report.get("sqlite_reports") or [],
        "text_previews": {
            k: v[:250] for k, v in list((unpack_report.get("text_previews") or {}).items())[:4]
        },
        "pinecone_baseline": (
            {
                "archive_name": baseline_snapshot.get("archive_name"),
                "file_count": baseline_snapshot.get("file_count"),
                "folders": baseline_snapshot.get("folders"),
                "tables": baseline_snapshot.get("tables"),
            }
            if baseline_snapshot
            else None
        ),
    }
    user_prompt = (
        "Write a verification script for this restored personal backup manifest:\n"
        + json.dumps(manifest, indent=2)
    )
    try:
        resp = llm_client.chat(_SYSTEM_PROMPT, user_prompt, max_tokens=3072)
        code = extract_python_code(str(resp.get("content") or ""))
        if not code:
            raise ValueError("LLM returned empty script")
        compile(code, "<agent_check>", "exec")
        return {
            "script": code,
            "source": "meta_muse",
            "model": resp.get("model"),
            "usage": resp.get("usage") or {},
            "latency_ms": int(resp.get("latency_ms") or 0),
            "error": None,
        }
    except Exception as exc:
        return {
            "script": build_deterministic_fallback_script(unpack_report, baseline_snapshot),
            "source": "deterministic_fallback",
            "model": None,
            "usage": {},
            "latency_ms": 0,
            "error": str(exc),
        }
