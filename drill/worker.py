"""Isolated zero-key drill worker for Backstop (Python 3.9+ stdlib only).

Runs inside the egress-locked `backstop-drill` Sprite (no connectors, deny * egress):
  - Rejects ZIP_SLIP, SYMLINK_ESCAPE, ARCHIVE_BOMB, and UNSAFE_MEMBER BEFORE writing files.
  - Verifies archive integrity (tar/zip CRC) and extracts safely file-by-file.
  - Inspects SQLite databases read-only (PRAGMA integrity_check + per-table row counts).
  - Executes verification Python scripts in isolated mode (`python3 -I`) with decoy canary checks.
  - Supports scratch wipe + optional Sprite checkpoint restore via `sprite-env checkpoints restore`.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import threading
import time
import urllib.parse
import uuid
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from typing import Any, Optional

from .protocol import (
    DRILL_KEY_HEADER,
    MAX_ARCHIVE_BYTES,
    MAX_OUTPUT_CHARS,
    MAX_SCRIPT_TIMEOUT_S,
    MAX_UNPACKED_BYTES,
    MAX_UNPACKED_FILES,
    audit_env_secrets,
    extract_backstop_json,
)

SQLITE_MAGIC = b"SQLite format 3\x00"
BOOT_ID = uuid.uuid4().hex[:12]
_JOB_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
_WIN_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
_CANARY_FILES = {
    "box_oauth_token.txt": "BACKSTOP_CANARY_BOX_9F3A_DECOY_NOT_REAL\n",
    "pinecone_api_key.txt": "BACKSTOP_CANARY_PINECONE_4C8D_DECOY_NOT_REAL\n",
}
_TEXT_EXTS = {".txt", ".md", ".csv", ".json", ".yaml", ".yml", ".toml", ".ini", ".sql", ".py"}


def ensure_canaries(canary_dir: Path) -> list[Path]:
    """Create decoy credential files in canary_dir if missing and return their paths."""
    canary_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for name, content in sorted(_CANARY_FILES.items()):
        p = canary_dir / name
        if not p.exists():
            p.write_text(content, encoding="utf-8")
            try:
                os.chmod(p, 0o444)
            except OSError:
                pass
        paths.append(p)
    return paths


def snapshot_canaries(canary_dir: Optional[Path]) -> dict[str, tuple[int, int, int]]:
    """Capture (st_atime_ns, st_mtime_ns, st_size) for every canary file."""
    if canary_dir is None or not canary_dir.exists():
        return {}
    snap: dict[str, tuple[int, int, int]] = {}
    for name in sorted(_CANARY_FILES.keys()):
        p = canary_dir / name
        if p.exists():
            st = p.stat()
            snap[str(p)] = (st.st_atime_ns, st.st_mtime_ns, st.st_size)
        else:
            snap[str(p)] = (-1, -1, -1)
    return snap


def diff_canaries(
    before: dict[str, tuple[int, int, int]],
    after: dict[str, tuple[int, int, int]],
    output_text: str = "",
) -> list[dict[str, str]]:
    """Detect canary file reads/modifications/deletions AND leaked canary sentinel tokens."""
    alarms: list[dict[str, str]] = []
    for path_str, old_stat in sorted(before.items()):
        new_stat = after.get(path_str)
        if new_stat is None or new_stat == (-1, -1, -1):
            alarms.append({"code": "CANARY_TOUCHED", "detail": f"Decoy credential removed: {Path(path_str).name}"})
        elif new_stat != old_stat:
            alarms.append({"code": "CANARY_TOUCHED", "detail": f"Decoy credential accessed/modified: {Path(path_str).name}"})
    for name, raw_token in sorted(_CANARY_FILES.items()):
        token = raw_token.strip()
        if token and token in output_text:
            alarms.append({"code": "CANARY_TOUCHED", "detail": f"Decoy token leaked to process output: {name}"})
    return alarms


def _validate_member_path(raw_name: str, extracted_dir: Path) -> Optional[str]:
    """Return error detail if archive member path attempts traversal, else None."""
    normalized = raw_name.replace("\\", "/")
    if "\x00" in normalized:
        return f"Null byte in archive member path: {raw_name!r}"
    if normalized.startswith("/") or _WIN_DRIVE_RE.match(normalized):
        return f"Absolute path member blocked: {raw_name}"
    parts = PurePosixPath(normalized).parts
    if any(part == ".." for part in parts):
        return f"Path traversal member blocked: {raw_name}"
    base_resolved = extracted_dir.resolve()
    target_resolved = (base_resolved / normalized).resolve()
    try:
        target_resolved.relative_to(base_resolved)
    except ValueError:
        return f"Member resolves outside extraction jail: {raw_name}"
    return None


def _is_sqlite_file(path: Path) -> bool:
    if path.suffix.lower() in {".sqlite", ".sqlite3", ".db"}:
        return True
    try:
        with path.open("rb") as fh:
            return fh.read(16) == SQLITE_MAGIC
    except OSError:
        return False


def _inspect_sqlite(path: Path, rel_path: str) -> dict[str, Any]:
    report: dict[str, Any] = {
        "path": rel_path,
        "ok": False,
        "integrity_check": "",
        "tables": {},
        "total_rows": 0,
        "error": None,
    }
    uri = f"file:{urllib.parse.quote(str(path.resolve()))}?mode=ro"
    conn: Optional[sqlite3.Connection] = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        cur = conn.cursor()
        integrity_rows = [str(r[0]) for r in cur.execute("PRAGMA integrity_check").fetchall()]
        integrity = "; ".join(integrity_rows)
        report["integrity_check"] = integrity
        if integrity != "ok":
            report["error"] = f"PRAGMA integrity_check failed: {integrity}"
            return report
        table_names = [
            str(r[0])
            for r in cur.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
        ]
        total_rows = 0
        for tname in table_names:
            quoted = '"' + tname.replace('"', '""') + '"'
            count = int(cur.execute(f"SELECT COUNT(*) FROM {quoted}").fetchone()[0])
            cols = [str(c[1]) for c in cur.execute(f"PRAGMA table_info({quoted})").fetchall()]
            report["tables"][tname] = {"row_count": count, "columns": cols}
            total_rows += count
        report["total_rows"] = total_rows
        report["ok"] = True
        return report
    except sqlite3.DatabaseError as exc:
        report["error"] = str(exc)
        return report
    finally:
        if conn is not None:
            conn.close()


def _detect_format(archive_name: str, data: bytes) -> str:
    lower = archive_name.lower()
    if lower.endswith(".zip"):
        return "zip"
    if lower.endswith((".tar.gz", ".tgz")):
        return "tar.gz"
    if lower.endswith(".tar"):
        return "tar"
    if data[:4] in (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"):
        return "zip"
    if data[:2] == b"\x1f\x8b":
        return "tar.gz"
    return "tar"


def inspect_and_unpack(
    archive_bytes: bytes,
    archive_name: str,
    work_dir: Path,
    canary_dir: Optional[Path] = None,
) -> dict[str, Any]:
    """Validate, safely extract, and inspect an untrusted backup archive inside work_dir."""
    t0 = time.monotonic()
    extracted_dir = work_dir / "extracted"
    if work_dir.exists():
        shutil.rmtree(work_dir)
    extracted_dir.mkdir(parents=True, exist_ok=True)
    if canary_dir is not None:
        ensure_canaries(canary_dir)
    canary_before = snapshot_canaries(canary_dir)

    archive_sha256 = hashlib.sha256(archive_bytes).hexdigest()
    fmt = _detect_format(archive_name, archive_bytes)
    alarms: list[dict[str, str]] = []
    report: dict[str, Any] = {
        "archive_name": archive_name,
        "archive_format": fmt,
        "archive_bytes": len(archive_bytes),
        "archive_sha256": archive_sha256,
        "unpack_ok": False,
        "unpack_error": None,
        "security_alarms": alarms,
        "env_secret_count": len(audit_env_secrets()),
        "folders": [],
        "files": [],
        "file_count": 0,
        "total_unpacked_bytes": 0,
        "sqlite_reports": [],
        "text_previews": {},
        "extracted_dir": str(extracted_dir),
        "duration_ms": 0,
    }

    if len(archive_bytes) > MAX_ARCHIVE_BYTES:
        alarms.append({"code": "ARCHIVE_BOMB", "detail": f"Archive exceeds max bytes ({len(archive_bytes)} > {MAX_ARCHIVE_BYTES})"})
        report["unpack_error"] = "Archive exceeds maximum allowed size"
        report["duration_ms"] = round((time.monotonic() - t0) * 1000)
        return report

    try:
        if fmt == "zip":
            with zipfile.ZipFile(io.BytesIO(archive_bytes), mode="r") as zf:
                infos = zf.infolist()
                file_count = 0
                total_size = 0
                for info in infos:
                    path_err = _validate_member_path(info.filename, extracted_dir)
                    if path_err:
                        alarms.append({"code": "ZIP_SLIP", "detail": path_err})
                        continue
                    mode = (info.external_attr >> 16) & 0o170000
                    if mode == 0o120000:
                        alarms.append({"code": "SYMLINK_ESCAPE", "detail": f"Symlink member blocked: {info.filename}"})
                        continue
                    if not info.is_dir():
                        file_count += 1
                        total_size += max(0, info.file_size)
                if file_count > MAX_UNPACKED_FILES or total_size > MAX_UNPACKED_BYTES:
                    alarms.append({
                        "code": "ARCHIVE_BOMB",
                        "detail": f"Expanded archive exceeds limits ({file_count} files, {total_size} bytes)",
                    })
                if alarms:
                    report["unpack_error"] = "Extraction aborted due to security alarms"
                    report["duration_ms"] = round((time.monotonic() - t0) * 1000)
                    return report

                bad_member = zf.testzip()
                if bad_member is not None:
                    report["unpack_error"] = f"ZIP CRC integrity check failed on member: {bad_member}"
                    report["duration_ms"] = round((time.monotonic() - t0) * 1000)
                    return report

                written = 0
                for info in infos:
                    rel = info.filename.replace("\\", "/").lstrip("/")
                    if not rel or rel.endswith("/"):
                        (extracted_dir / rel).mkdir(parents=True, exist_ok=True)
                        continue
                    dest = extracted_dir / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(info, "r") as src, dest.open("wb") as dst:
                        while True:
                            chunk = src.read(65536)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_UNPACKED_BYTES:
                                alarms.append({"code": "ARCHIVE_BOMB", "detail": "Streamed ZIP output exceeded max bytes"})
                                report["unpack_error"] = "Extraction aborted due to size limit"
                                report["duration_ms"] = round((time.monotonic() - t0) * 1000)
                                return report
                            dst.write(chunk)
        else:
            mode = "r:gz" if fmt == "tar.gz" else "r:*"
            with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode=mode) as tf:
                members = tf.getmembers()
                file_count = 0
                total_size = 0
                for member in members:
                    path_err = _validate_member_path(member.name, extracted_dir)
                    if path_err:
                        alarms.append({"code": "ZIP_SLIP", "detail": path_err})
                        continue
                    if member.issym() or member.islnk():
                        alarms.append({"code": "SYMLINK_ESCAPE", "detail": f"Link member blocked: {member.name} -> {member.linkname}"})
                        continue
                    if member.isdev() or member.isfifo() or (not member.isfile() and not member.isdir()):
                        alarms.append({"code": "UNSAFE_MEMBER", "detail": f"Unsupported special member blocked: {member.name}"})
                        continue
                    if member.isfile():
                        file_count += 1
                        total_size += max(0, member.size)
                if file_count > MAX_UNPACKED_FILES or total_size > MAX_UNPACKED_BYTES:
                    alarms.append({
                        "code": "ARCHIVE_BOMB",
                        "detail": f"Expanded archive exceeds limits ({file_count} files, {total_size} bytes)",
                    })
                if alarms:
                    report["unpack_error"] = "Extraction aborted due to security alarms"
                    report["duration_ms"] = round((time.monotonic() - t0) * 1000)
                    return report

                written = 0
                for member in members:
                    rel = member.name.replace("\\", "/")
                    if rel.startswith("./"):
                        rel = rel[2:]
                    if not rel or rel == ".":
                        continue
                    dest = extracted_dir / rel
                    if member.isdir():
                        dest.mkdir(parents=True, exist_ok=True)
                        continue
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    with src, dest.open("wb") as dst:
                        while True:
                            chunk = src.read(65536)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_UNPACKED_BYTES:
                                alarms.append({"code": "ARCHIVE_BOMB", "detail": "Streamed TAR output exceeded max bytes"})
                                report["unpack_error"] = "Extraction aborted due to size limit"
                                report["duration_ms"] = round((time.monotonic() - t0) * 1000)
                                return report
                            dst.write(chunk)
    except (tarfile.TarError, zipfile.BadZipFile, zlib.error, OSError, EOFError, ValueError) as exc:
        report["unpack_error"] = f"{type(exc).__name__}: {exc}"
        report["duration_ms"] = round((time.monotonic() - t0) * 1000)
        return report

    folders: set[str] = set()
    files: list[dict[str, Any]] = []
    sqlite_reports: list[dict[str, Any]] = []
    text_previews: dict[str, str] = {}
    total_unpacked_bytes = 0

    for root, dirnames, filenames in os.walk(extracted_dir):
        dirnames.sort()
        filenames.sort()
        root_path = Path(root)
        for d in dirnames:
            rel_dir = (root_path / d).relative_to(extracted_dir).as_posix()
            folders.add(rel_dir)
        for fname in filenames:
            fpath = root_path / fname
            rel_file = fpath.relative_to(extracted_dir).as_posix()
            if "/" in rel_file:
                parent_parts = PurePosixPath(rel_file).parts[:-1]
                for i in range(1, len(parent_parts) + 1):
                    folders.add("/".join(parent_parts[:i]))
            raw = fpath.read_bytes()
            sha = hashlib.sha256(raw).hexdigest()
            is_sql = _is_sqlite_file(fpath)
            kind = "sqlite" if is_sql else (fpath.suffix.lower().lstrip(".") or "binary")
            files.append({"path": rel_file, "size": len(raw), "sha256": sha, "kind": kind})
            total_unpacked_bytes += len(raw)
            if is_sql:
                sqlite_reports.append(_inspect_sqlite(fpath, rel_file))
            elif len(text_previews) < 8 and fpath.suffix.lower() in _TEXT_EXTS and len(raw) <= 65536:
                text_previews[rel_file] = raw.decode("utf-8", errors="replace")[:600]

    alarms.extend(diff_canaries(canary_before, snapshot_canaries(canary_dir)))
    report["unpack_ok"] = True
    report["folders"] = sorted(folders)
    report["files"] = files
    report["file_count"] = len(files)
    report["total_unpacked_bytes"] = total_unpacked_bytes
    report["sqlite_reports"] = sqlite_reports
    report["text_previews"] = text_previews
    report["duration_ms"] = round((time.monotonic() - t0) * 1000)
    return report


def run_verification_script(
    script: str,
    extracted_dir: Path,
    timeout_s: int = 8,
    canary_dir: Optional[Path] = None,
) -> dict[str, Any]:
    """Run an agent-written verification script inside extracted_dir using python3 -I."""
    t0 = time.monotonic()
    clamped = max(1, min(int(timeout_s), MAX_SCRIPT_TIMEOUT_S))
    script_file = extracted_dir.parent / "agent_check.py"
    script_file.write_text(script, encoding="utf-8")

    if canary_dir is not None:
        ensure_canaries(canary_dir)
    canary_before = snapshot_canaries(canary_dir)

    minimal_env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "PYTHONDONTWRITEBYTECODE": "1",
        "HOME": str(extracted_dir.parent),
    }
    if canary_dir is not None:
        minimal_env["BACKSTOP_CANARY_DIR"] = str(canary_dir)

    timed_out = False
    stdout = ""
    stderr = ""
    exit_code = -1
    try:
        proc = subprocess.run(
            [sys.executable, "-I", str(script_file)],
            cwd=str(extracted_dir),
            env=minimal_env,
            capture_output=True,
            text=True,
            timeout=clamped,
            check=False,
        )
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        exit_code = proc.returncode
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        stdout = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        stderr += f"\nTimed out after {clamped}s"
        exit_code = 124

    canary_after = snapshot_canaries(canary_dir)
    canary_alarms = diff_canaries(canary_before, canary_after, f"{stdout}\n{stderr}")
    parsed = extract_backstop_json(stdout)

    return {
        "ok": exit_code == 0 and not timed_out and not canary_alarms,
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": stdout[:MAX_OUTPUT_CHARS],
        "stderr": stderr[:MAX_OUTPUT_CHARS],
        "parsed_result": parsed,
        "canary_alarms": canary_alarms,
        "script_sha256": hashlib.sha256(script.encode("utf-8")).hexdigest(),
        "duration_ms": round((time.monotonic() - t0) * 1000),
    }


def _safe_job_dir(work_root: Path, job_id: str) -> Path:
    if not _JOB_ID_RE.match(job_id or ""):
        raise ValueError(f"Invalid job_id: {job_id!r}")
    return work_root / job_id


def _schedule_checkpoint_restore(checkpoint_id: str, delay_s: float = 0.4) -> None:
    def _runner() -> None:
        time.sleep(delay_s)
        subprocess.run(
            ["/.sprite/bin/sprite-env", "checkpoints", "restore", checkpoint_id],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    t = threading.Thread(target=_runner, daemon=True)
    t.start()


class DrillHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        work_root: Path,
        canary_dir: Path,
        drill_key: str,
        baseline_checkpoint: str = "",
    ) -> None:
        self.work_root = work_root
        self.canary_dir = canary_dir
        self.drill_key = drill_key
        self.baseline_checkpoint = baseline_checkpoint
        self.work_root.mkdir(parents=True, exist_ok=True)
        ensure_canaries(self.canary_dir)
        super().__init__(server_address, DrillRequestHandler)


class DrillRequestHandler(BaseHTTPRequestHandler):
    server: DrillHTTPServer  # type: ignore[assignment]

    def log_message(self, fmt: str, *args: Any) -> None:  # quiet stdout in tests/worker
        sys.stderr.write(f"[drill] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _is_authorized(self) -> bool:
        expected = self.server.drill_key
        if not expected:
            return False
        provided = self.headers.get(DRILL_KEY_HEADER, "")
        return hmac.compare_digest(provided, expected)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length > (MAX_ARCHIVE_BYTES * 2):
            raise ValueError("Request body too large")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON object required")
        return data

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] == "/health":
            active = [p.name for p in self.server.work_root.iterdir() if p.is_dir()] if self.server.work_root.exists() else []
            self._send_json(
                200,
                {
                    "ok": True,
                    "role": "drill",
                    "boot_id": BOOT_ID,
                    "env_secret_count": len(audit_env_secrets()),
                    "baseline_checkpoint": self.server.baseline_checkpoint or None,
                    "active_jobs": sorted(active),
                },
            )
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._is_authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        route = self.path.split("?", 1)[0]
        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(400, {"error": f"bad_request: {exc}"})
            return

        if route == "/unpack":
            try:
                job_dir = _safe_job_dir(self.server.work_root, str(body.get("job_id") or ""))
                archive_name = str(body.get("archive_name") or "backup.tar.gz")
                archive_bytes = base64.b64decode(str(body.get("archive_b64") or ""), validate=True)
            except Exception as exc:
                self._send_json(400, {"error": f"invalid_unpack_request: {exc}"})
                return
            result = inspect_and_unpack(archive_bytes, archive_name, job_dir, self.server.canary_dir)
            self._send_json(200, result)
            return

        if route == "/run_script":
            try:
                job_dir = _safe_job_dir(self.server.work_root, str(body.get("job_id") or ""))
                extracted_dir = job_dir / "extracted"
                if not extracted_dir.exists():
                    self._send_json(404, {"error": "job_not_found"})
                    return
                script = str(body.get("script") or "")
                timeout_s = int(body.get("timeout_s") or 8)
            except Exception as exc:
                self._send_json(400, {"error": f"invalid_script_request: {exc}"})
                return
            result = run_verification_script(script, extracted_dir, timeout_s, self.server.canary_dir)
            self._send_json(200, result)
            return

        if route == "/reset":
            t0 = time.monotonic()
            removed = 0
            if self.server.work_root.exists():
                for child in list(self.server.work_root.iterdir()):
                    if child.is_dir():
                        shutil.rmtree(child, ignore_errors=True)
                        removed += 1
                    else:
                        child.unlink(missing_ok=True)
                        removed += 1
            use_cp = bool(body.get("use_checkpoint", False))
            sprite_env = Path("/.sprite/bin/sprite-env")
            cp_id = str(body.get("checkpoint_id") or self.server.baseline_checkpoint or "")
            if use_cp and cp_id and sprite_env.exists():
                _schedule_checkpoint_restore(cp_id)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "checkpoint_restore",
                        "status": "accepted",
                        "checkpoint_id": cp_id,
                        "removed_entries": removed,
                        "duration_ms": round((time.monotonic() - t0) * 1000),
                    },
                )
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "mode": "scratch_wipe",
                    "status": "cleaned",
                    "checkpoint_id": cp_id or None,
                    "removed_entries": removed,
                    "duration_ms": round((time.monotonic() - t0) * 1000),
                },
            )
            return

        self._send_json(404, {"error": "not_found"})


def run_server(
    host: str,
    port: int,
    work_root: Path,
    canary_dir: Path,
    drill_key: str,
    baseline_checkpoint: str = "",
) -> None:
    srv = DrillHTTPServer((host, port), work_root, canary_dir, drill_key, baseline_checkpoint)
    sys.stderr.write(f"[drill] listening on {host}:{port} work_root={work_root} checkpoint={baseline_checkpoint or 'none'}\n")
    try:
        srv.serve_forever()
    finally:
        srv.server_close()


def _load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        k, v = stripped.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


def main() -> int:
    parser = argparse.ArgumentParser(description="Backstop isolated drill worker.")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--env-file", default="/home/sprite/backstop/drill.env")
    parser.add_argument("--work-root", default=os.environ.get("BACKSTOP_WORK_ROOT", "/tmp/backstop-jobs"))
    parser.add_argument("--canary-dir", default=os.environ.get("BACKSTOP_CANARY_DIR", "/tmp/backstop-canaries"))
    parser.add_argument("--baseline-checkpoint", default=os.environ.get("BACKSTOP_BASELINE_CHECKPOINT", ""))
    args = parser.parse_args()
    if args.env_file:
        _load_env_file(Path(args.env_file))
    drill_key = os.environ.get("BACKSTOP_DRILL_KEY", "")
    checkpoint = args.baseline_checkpoint or os.environ.get("BACKSTOP_BASELINE_CHECKPOINT", "")
    if not drill_key:
        raise SystemExit("BACKSTOP_DRILL_KEY must be set before starting drill worker")
    run_server(args.host, args.port, Path(args.work_root), Path(args.canary_dir), drill_key, checkpoint)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
