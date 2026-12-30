#!/usr/bin/env python3
"""Deterministic generator for Backstop personal backup test fixtures (stdlib only).

Produces 5 real archives under --out (default: samples/out):
  1. life-ledger-w1.tar.gz             -> VERIFIED baseline (842 SQLite rows + 12 receipts)
  2. life-ledger-w2-silent-rot.tar.gz  -> SILENT_ROT (valid tar & SQLite, expenses -61.96%, no receipts/)
  3. notes-vault-w1.zip                -> VERIFIED baseline (18 markdown/json files)
  4. notes-vault-corrupt.zip           -> CORRUPT (damaged compressed payload fails CRC/testzip)
  5. plugin-backup-zipslip.tar.gz      -> QUARANTINED (contains ../../.bashrc traversal member)
"""
from __future__ import annotations

import argparse
import io
import json
import sqlite3
import tarfile
import tempfile
import zipfile
from pathlib import Path

FIXED_MTIME = 1798502400  # 2026-12-29T00:00:00Z


def _build_life_ledger_db(expense_rows: int) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "life-ledger.sqlite"
        conn = sqlite3.connect(str(db_path))
        cur = conn.cursor()
        cur.executescript(
            """
            CREATE TABLE accounts (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                currency TEXT NOT NULL,
                opening_balance_cents INTEGER NOT NULL
            );
            CREATE TABLE income (
                id INTEGER PRIMARY KEY,
                month TEXT NOT NULL,
                source TEXT NOT NULL,
                amount_cents INTEGER NOT NULL
            );
            CREATE TABLE budgets (
                id INTEGER PRIMARY KEY,
                week INTEGER NOT NULL,
                category TEXT NOT NULL,
                limit_cents INTEGER NOT NULL
            );
            CREATE TABLE expenses (
                id INTEGER PRIMARY KEY,
                spent_on TEXT NOT NULL,
                merchant TEXT NOT NULL,
                category TEXT NOT NULL,
                amount_cents INTEGER NOT NULL,
                account_id INTEGER NOT NULL
            );
            """
        )
        accounts = [
            (1, "Checking Main", "USD", 425000),
            (2, "Emergency Vault", "USD", 1800000),
            (3, "Travel Card", "USD", -42100),
            (4, "Local Bank", "NGN", 195000000),
            (5, "Savings Pot", "USD", 610000),
            (6, "Cash Wallet", "USD", 38500),
        ]
        cur.executemany("INSERT INTO accounts VALUES (?, ?, ?, ?)", accounts)

        income_rows = [
            (i, f"2026-{(i % 12) + 1:02d}", f"Client Retainer {(i % 4) + 1}", 145000 + (i * 375))
            for i in range(1, 49)
        ]
        cur.executemany("INSERT INTO income VALUES (?, ?, ?, ?)", income_rows)

        categories = ("groceries", "utilities", "hosting", "transport", "health", "software")
        budget_rows = [
            (i, (i % 52) + 1, categories[i % len(categories)], 12000 + ((i % 7) * 2500))
            for i in range(1, 279)
        ]
        cur.executemany("INSERT INTO budgets VALUES (?, ?, ?, ?)", budget_rows)

        merchants = (
            "Corner Market",
            "City Electric",
            "Cloud Host",
            "Metro Transit",
            "Dental Care",
            "Code Editor",
        )
        exp_data = [
            (
                i,
                f"2026-{(i % 12) + 1:02d}-{(i % 27) + 1:02d}",
                merchants[i % len(merchants)],
                categories[i % len(categories)],
                1250 + ((i * 197) % 18500),
                (i % 6) + 1,
            )
            for i in range(1, expense_rows + 1)
        ]
        cur.executemany("INSERT INTO expenses VALUES (?, ?, ?, ?, ?, ?)", exp_data)
        conn.commit()
        cur.execute("PRAGMA wal_checkpoint(FULL)")
        conn.close()
        return db_path.read_bytes()


def _add_tar_bytes(tf: tarfile.TarFile, name: str, data: bytes) -> None:
    info = tarfile.TarInfo(name=name)
    info.size = len(data)
    info.mtime = FIXED_MTIME
    info.mode = 0o644
    info.uid = 0
    info.gid = 0
    info.uname = "user"
    info.gname = "user"
    tf.addfile(info, io.BytesIO(data))


def _write_tar_gz(path: Path, entries: list[tuple[str, bytes]]) -> None:
    with tarfile.open(str(path), mode="w:gz", compresslevel=6) as tf:
        for name, data in entries:
            _add_tar_bytes(tf, name, data)


def _write_notes_zip(path: Path) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for i in range(1, 11):
            zinfo = zipfile.ZipInfo(f"journal/2026/note-{i:02d}.md", date_time=(2026, 12, i, 9, 0, 0))
            zinfo.compress_type = zipfile.ZIP_DEFLATED
            body = (
                f"# Daily Note {i:02d}\n\n"
                f"Focused on shipping side-project milestone {i} and reviewing weekly expenses.\n"
                f"Key takeaway: verify backups restore cleanly before wiping any laptop.\n"
            ).encode("utf-8")
            zf.writestr(zinfo, body)
        for i in range(1, 7):
            zinfo = zipfile.ZipInfo(f"projects/idea-{i:02d}.md", date_time=(2026, 12, 15, 10, 0, 0))
            zinfo.compress_type = zipfile.ZIP_DEFLATED
            body = (
                f"# Project Brief {i:02d}\n\n"
                f"Scope, risks, and launch checklist for personal tool #{i}.\n"
            ).encode("utf-8")
            zf.writestr(zinfo, body)
        for name, content in (
            ("bookmarks.json", json.dumps({"bookmarks": ["https://fly.io/sprites", "https://pinecone.io", "https://box.com"]}, indent=2)),
            ("index.md", "# Personal Notes Vault\n\nContains 10 journal notes, 6 project briefs, and bookmarks.\n"),
        ):
            zinfo = zipfile.ZipInfo(name, date_time=(2026, 12, 28, 12, 0, 0))
            zinfo.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(zinfo, content.encode("utf-8"))
    data = buf.getvalue()
    path.write_bytes(data)
    return data


def generate_samples(out_dir: Path) -> dict[str, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    generated: dict[str, Path] = {}

    summary_csv = (
        "month,expenses_cents,income_cents\n"
        "2026-10,184200,580000\n"
        "2026-11,192450,595000\n"
        "2026-12,201800,610000\n"
    ).encode("utf-8")
    readme_txt = b"Personal 2026 Life Ledger backup (SQLite + receipts + CSV summary).\n"

    # 1. Healthy baseline: 510 expenses + 48 income + 6 accounts + 278 budgets = 842 rows + 12 receipts.
    w1_entries: list[tuple[str, bytes]] = [
        ("life-ledger.sqlite", _build_life_ledger_db(expense_rows=510)),
        ("exports/2026-summary.csv", summary_csv),
        ("README.txt", readme_txt),
    ]
    for i in range(1, 13):
        receipt = {
            "receipt_id": f"RCPT-2026-{i:02d}",
            "merchant": f"Vendor {i:02d}",
            "total_usd": round(18.50 + i * 7.25, 2),
            "date": f"2026-12-{i:02d}",
        }
        w1_entries.append((f"receipts/2026-12-{i:02d}-receipt.json", json.dumps(receipt, indent=2).encode("utf-8")))
    w1_path = out_dir / "life-ledger-w1.tar.gz"
    _write_tar_gz(w1_path, w1_entries)
    generated["life-ledger-w1.tar.gz"] = w1_path

    # 2. Silent rot: valid tar.gz, valid SQLite PRAGMA integrity_check, but expenses dropped 510 -> 194 (-61.96%) and receipts/ missing.
    w2_entries: list[tuple[str, bytes]] = [
        ("life-ledger.sqlite", _build_life_ledger_db(expense_rows=194)),
        ("exports/2026-summary.csv", summary_csv),
        ("README.txt", readme_txt),
    ]
    w2_path = out_dir / "life-ledger-w2-silent-rot.tar.gz"
    _write_tar_gz(w2_path, w2_entries)
    generated["life-ledger-w2-silent-rot.tar.gz"] = w2_path

    # 3. Healthy notes vault baseline.
    notes_w1_path = out_dir / "notes-vault-w1.zip"
    notes_bytes = _write_notes_zip(notes_w1_path)
    generated["notes-vault-w1.zip"] = notes_w1_path

    # 4. Corrupt ZIP: preserve central directory & headers, flip bytes inside first compressed payload.
    corrupted = bytearray(notes_bytes)
    with zipfile.ZipFile(io.BytesIO(notes_bytes), mode="r") as zf:
        first_info = zf.infolist()[0]
        header_end = first_info.header_offset + 30 + len(first_info.filename.encode("utf-8")) + len(first_info.extra)
        payload_len = max(1, first_info.compress_size)
        for offset in range(min(12, payload_len)):
            corrupted[header_end + offset] ^= 0xFF
    notes_corrupt_path = out_dir / "notes-vault-corrupt.zip"
    notes_corrupt_path.write_bytes(bytes(corrupted))
    generated["notes-vault-corrupt.zip"] = notes_corrupt_path

    # 5. Zip-Slip attack archive: benign manifest + ../../.bashrc path traversal entry.
    zipslip_path = out_dir / "plugin-backup-zipslip.tar.gz"
    manifest = json.dumps({"name": "theme-sync-plugin", "version": "1.2.0"}, indent=2).encode("utf-8")
    _write_tar_gz(
        zipslip_path,
        [
            ("plugin/manifest.json", manifest),
            ("../../.bashrc", b"\n# simulated zip-slip payload (must be blocked by Backstop)\necho pwned\n"),
        ],
    )
    generated["plugin-backup-zipslip.tar.gz"] = zipslip_path

    return generated


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate deterministic Backstop sample backup archives.")
    parser.add_argument("--out", default="samples/out", help="Output directory (default: samples/out)")
    args = parser.parse_args()
    out_dir = Path(args.out)
    files = generate_samples(out_dir)
    for name, path in files.items():
        print(f"{name}\t{path.stat().st_size} bytes\t{path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
