"""SQLite ledger for Backstop audit runs and seen Box files."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, Optional

DEFAULT_DB_PATH = Path("data/backstop.db")


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=15.0)
    conn.row_factory = sqlite3.Row
    return conn


def init_db(db_path: Path = DEFAULT_DB_PATH) -> None:
    conn = _connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS runs (
                run_id TEXT PRIMARY KEY,
                checked_at_utc TEXT NOT NULL,
                mode TEXT NOT NULL,
                backup_series TEXT NOT NULL,
                archive_name TEXT NOT NULL,
                archive_sha256 TEXT NOT NULL,
                verdict TEXT NOT NULL,
                box_source_file_id TEXT,
                box_proof_json_id TEXT,
                box_proof_md_id TEXT,
                pinecone_baseline_id TEXT,
                baseline_updated INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS seen_box_files (
                box_file_id TEXT PRIMARY KEY,
                archive_name TEXT NOT NULL,
                sha1 TEXT,
                last_run_id TEXT NOT NULL,
                seen_at_utc TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_runs_checked ON runs (checked_at_utc DESC);
            CREATE INDEX IF NOT EXISTS idx_runs_series ON runs (backup_series, verdict, checked_at_utc DESC);
            """
        )
        conn.commit()
    finally:
        conn.close()


def save_run(run: dict[str, Any], db_path: Path = DEFAULT_DB_PATH) -> None:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        conn.execute(
            """
            INSERT OR REPLACE INTO runs (
                run_id, checked_at_utc, mode, backup_series, archive_name, archive_sha256,
                verdict, box_source_file_id, box_proof_json_id, box_proof_md_id,
                pinecone_baseline_id, baseline_updated, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(run["run_id"]),
                str(run["checked_at_utc"]),
                str(run.get("mode") or "box_sync"),
                str(run.get("backup_series") or ""),
                str(run.get("archive_name") or ""),
                str(run.get("archive_sha256") or ""),
                str(run.get("verdict") or ""),
                run.get("box_source_file_id"),
                run.get("box_proof_json_id"),
                run.get("box_proof_md_id"),
                run.get("pinecone_baseline_id"),
                1 if run.get("baseline_updated") else 0,
                json.dumps(run),
            ),
        )
        conn.commit()
    finally:
        conn.close()


def list_runs(limit: int = 50, mode: Optional[str] = None, db_path: Path = DEFAULT_DB_PATH) -> list[dict[str, Any]]:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        if mode:
            rows = conn.execute(
                "SELECT payload_json FROM runs WHERE mode = ? ORDER BY checked_at_utc DESC LIMIT ?",
                (mode, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT payload_json FROM runs ORDER BY checked_at_utc DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [json.loads(str(r["payload_json"])) for r in rows]
    finally:
        conn.close()


def get_run(run_id: str, db_path: Path = DEFAULT_DB_PATH) -> Optional[dict[str, Any]]:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        row = conn.execute("SELECT payload_json FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        return json.loads(str(row["payload_json"])) if row else None
    finally:
        conn.close()


def get_latest_verified_baseline(backup_series: str, db_path: Path = DEFAULT_DB_PATH) -> Optional[dict[str, Any]]:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        row = conn.execute(
            """
            SELECT payload_json FROM runs
            WHERE backup_series = ? AND verdict = 'VERIFIED' AND baseline_updated = 1
            ORDER BY checked_at_utc DESC LIMIT 1
            """,
            (backup_series,),
        ).fetchone()
        if not row:
            return None
        payload = json.loads(str(row["payload_json"]))
        snap = payload.get("snapshot")
        return dict(snap) if isinstance(snap, dict) else None
    finally:
        conn.close()


def is_box_file_seen(box_file_id: str, db_path: Path = DEFAULT_DB_PATH) -> bool:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        row = conn.execute("SELECT 1 FROM seen_box_files WHERE box_file_id = ?", (box_file_id,)).fetchone()
        return row is not None
    finally:
        conn.close()


def mark_box_file_seen(
    box_file_id: str,
    archive_name: str,
    sha1: Optional[str],
    run_id: str,
    seen_at_utc: str,
    db_path: Path = DEFAULT_DB_PATH,
) -> None:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        conn.execute(
            """
            INSERT OR REPLACE INTO seen_box_files (box_file_id, archive_name, sha1, last_run_id, seen_at_utc)
            VALUES (?, ?, ?, ?, ?)
            """,
            (box_file_id, archive_name, sha1, run_id, seen_at_utc),
        )
        conn.commit()
    finally:
        conn.close()


def set_meta(key: str, value: Any, updated_at_utc: str, db_path: Path = DEFAULT_DB_PATH) -> None:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value_json, updated_at_utc) VALUES (?, ?, ?)",
            (key, json.dumps(value), updated_at_utc),
        )
        conn.commit()
    finally:
        conn.close()


def get_meta(key: str, db_path: Path = DEFAULT_DB_PATH) -> Optional[dict[str, Any]]:
    init_db(db_path)
    conn = _connect(db_path)
    try:
        row = conn.execute("SELECT value_json, updated_at_utc FROM meta WHERE key = ?", (key,)).fetchone()
        if not row:
            return None
        return {"value": json.loads(str(row["value_json"])), "updated_at_utc": str(row["updated_at_utc"])}
    finally:
        conn.close()
