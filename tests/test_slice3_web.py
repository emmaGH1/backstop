"""Slice 3 tests: Backstop Console UI tokens, anti-slop ban, /console & /desk routes, uploads, 2-version diff, samples, and queue."""
from __future__ import annotations

import base64
import io
import json
import sqlite3
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from ctrl.db import save_run
from ctrl.drill_client import DrillClient
from ctrl.web import MAX_UPLOAD_ARCHIVE_BYTES, BackstopWebServer
from drill.worker import DrillHTTPServer
from samples.make_samples import generate_samples

BANNED_HYPE = (
    "seamless",
    "robust",
    "revolutionary",
    "cutting-edge",
    "next-gen",
    "game-changing",
    "empower",
    "unleash",
    "supercharge",
    "reimagine",
)
BANNED_PURPLE_HEXES = ("#7c3aed", "#8b5cf6", "#6366f1")


def _parse_sse(raw: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in raw.strip().split("\n\n"):
        ev = "message"
        data_line = ""
        for line in block.splitlines():
            if line.startswith("event:"):
                ev = line[len("event:") :].strip()
            elif line.startswith("data:"):
                data_line = line[len("data:") :].strip()
        if data_line:
            events.append((ev, json.loads(data_line)))
    return events


def _make_sqlite_zip(row_count: int) -> bytes:
    with tempfile.TemporaryDirectory() as td:
        db_file = Path(td) / "ledger.db"
        conn = sqlite3.connect(str(db_file))
        try:
            conn.execute("CREATE TABLE entries (id INTEGER PRIMARY KEY, note TEXT)")
            conn.executemany(
                "INSERT INTO entries (note) VALUES (?)",
                [(f"item-{i}",) for i in range(row_count)],
            )
            conn.commit()
        finally:
            conn.close()
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.write(db_file, arcname="data/ledger.db")
            zf.writestr("notes/readme.txt", f"rows={row_count}\n")
        return buf.getvalue()


class BackstopSlice3WebTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls._tmp.name)
        cls.samples_dir = cls.root / "samples"
        cls.samples = generate_samples(cls.samples_dir)
        cls.db_path = cls.root / "web.db"

        cls.drill_srv = DrillHTTPServer(
            ("127.0.0.1", 0),
            work_root=cls.root / "jobs",
            canary_dir=cls.root / "canaries",
            drill_key="web-test-drill-key",
        )
        cls.drill_thread = threading.Thread(target=cls.drill_srv.serve_forever, daemon=True)
        cls.drill_thread.start()
        drill_client = DrillClient(f"http://127.0.0.1:{cls.drill_srv.server_address[1]}", "web-test-drill-key")

        # Seed 1 real healthy run in SQLite so silent_rot fire drill finds local baseline cleanly.
        from ctrl.pipeline import run_audit_pipeline

        cls.baseline_run = run_audit_pipeline(
            archive_name="life-ledger-w1.tar.gz",
            archive_bytes=cls.samples["life-ledger-w1.tar.gz"].read_bytes(),
            drill_client=drill_client,
            mode="fire_drill",
            use_checkpoint=False,
            persist_db=False,
            db_path=cls.db_path,
        )
        cls.baseline_run["mode"] = "box_sync"
        cls.baseline_run["baseline_updated"] = True
        cls.baseline_run["box_proof_json_id"] = "2687000000001"
        cls.baseline_run["box_proof_md_id"] = "2687000000002"
        save_run(cls.baseline_run, db_path=cls.db_path)

        cls.web_srv = BackstopWebServer(
            ("127.0.0.1", 0),
            db_path=cls.db_path,
            samples_dir=cls.samples_dir,
            drill_client=drill_client,
            owner_password="owner-test-password",
            connectors_meta=[{"provider": "box", "id": "b1", "display_name": "Box", "access_policy": {}}],
        )
        cls.web_thread = threading.Thread(target=cls.web_srv.serve_forever, daemon=True)
        cls.web_thread.start()
        cls.base = f"http://127.0.0.1:{cls.web_srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.web_srv.shutdown()
        cls.web_srv.server_close()
        cls.drill_srv.shutdown()
        cls.drill_srv.server_close()
        cls._tmp.cleanup()

    def _post_upload(self, payload: dict) -> tuple[int, str, str]:
        req = urllib.request.Request(
            f"{self.base}/api/fire-drill/upload",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, r.headers.get("Content-Type", ""), r.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers.get("Content-Type", ""), exc.read().decode("utf-8")

    def test_static_tokens_and_anti_slop_ban(self) -> None:
        with urllib.request.urlopen(f"{self.base}/", timeout=5) as r:
            self.assertEqual(r.status, 200)
            html = r.read().decode("utf-8")
        for route in ("/console", "/desk"):
            with urllib.request.urlopen(f"{self.base}{route}", timeout=5) as r:
                self.assertEqual(r.status, 200)
            head_req = urllib.request.Request(f"{self.base}{route}", method="HEAD")
            with urllib.request.urlopen(head_req, timeout=5) as r:
                self.assertEqual(r.status, 200)
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"{self.base}/static/..%2Fweb.py", timeout=5)
        self.assertEqual(ctx.exception.code, 404)
        with urllib.request.urlopen(f"{self.base}/static/app.css", timeout=5) as r:
            self.assertEqual(r.status, 200)
            css = r.read().decode("utf-8")
        with urllib.request.urlopen(f"{self.base}/static/app.js", timeout=5) as r:
            self.assertEqual(r.status, 200)
            js = r.read().decode("utf-8")

        self.assertIn("IBM Plex Serif", html + css)
        self.assertIn("IBM Plex Mono", html + css)
        self.assertIn("Inter", html + css)
        self.assertIn("tabular-nums", css)
        self.assertIn("MIT License", html + js)
        license_path = Path(__file__).parent.parent / "LICENSE"
        self.assertTrue(license_path.exists(), "LICENSE file missing at repo root")
        self.assertIn("MIT License", license_path.read_text(encoding="utf-8"))

        # Check all authored frontend sources + compiled HTML/CSS for banned hype words
        # (react-dom contains the HTML boolean attribute name "seamless" for <iframe>).
        repo_root = Path(__file__).parent.parent
        authored_parts = [html, css]
        src_dir = repo_root / "frontend" / "src"
        if src_dir.exists():
            for fp in sorted(src_dir.rglob("*")):
                if fp.is_file() and fp.suffix in (".ts", ".tsx", ".css", ".html"):
                    authored_parts.append(fp.read_text(encoding="utf-8"))
        authored_combined = "\n".join(authored_parts).lower()
        for word in BANNED_HYPE:
            self.assertNotIn(word, authored_combined, f"Banned hype word found: {word}")

        compiled_combined = (html + "\n" + css + "\n" + js).lower()
        for hex_code in BANNED_PURPLE_HEXES:
            self.assertNotIn(hex_code, compiled_combined, f"Banned purple hex found: {hex_code}")
        self.assertIn(".size??", js, "Expected compiled bundle to read unpacked file .size before .bytes")

    def test_status_runs_and_proof_endpoints(self) -> None:
        with urllib.request.urlopen(f"{self.base}/api/status", timeout=5) as r:
            self.assertEqual(r.status, 200)
            st = json.loads(r.read().decode("utf-8"))
        self.assertEqual(st["ctrl_env_secrets"], 0)
        self.assertTrue(st["drill"]["ok"])
        self.assertEqual(st["counts"]["total_runs"], 1)
        self.assertEqual(st["upload_max_bytes"], MAX_UPLOAD_ARCHIVE_BYTES)
        self.assertIn("life-ledger-w2-silent-rot.tar.gz", st["downloadable_samples"])

        with urllib.request.urlopen(f"{self.base}/api/runs", timeout=5) as r:
            runs = json.loads(r.read().decode("utf-8"))["runs"]
        self.assertEqual(len(runs), 1)
        rid = runs[0]["run_id"]

        with urllib.request.urlopen(f"{self.base}/api/runs/{rid}/proof.json", timeout=5) as r:
            self.assertEqual(r.status, 200)
            cert = json.loads(r.read().decode("utf-8"))
            self.assertEqual(cert["verdict"], "VERIFIED")
        with urllib.request.urlopen(f"{self.base}/api/runs/{rid}/proof.md", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("Backstop Restore Proof", r.read().decode("utf-8"))

    def test_sse_fire_drill_silent_rot_and_canary(self) -> None:
        with urllib.request.urlopen(f"{self.base}/api/fire-drill/stream?scenario=silent_rot", timeout=20) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("text/event-stream", r.headers.get("Content-Type", ""))
            raw = r.read().decode("utf-8")
        events = _parse_sse(raw)
        step_names = [d["step"] for ev, d in events if ev == "step"]
        self.assertEqual(
            step_names,
            ["ingest", "unpack", "pinecone_lookup", "agent_verify", "policy_and_proof", "checkpoint_reset"],
        )
        res = [d for ev, d in events if ev == "result"][0]
        self.assertEqual(res["verdict"], "SILENT_ROT")
        self.assertTrue(res["unpacked_files"])
        self.assertTrue(all(int(f.get("size", 0)) > 0 for f in res["unpacked_files"]))
        self.assertTrue(res["proof_markdown"])
        self.assertTrue(any(ev == "done" for ev, _ in events))

        with urllib.request.urlopen(f"{self.base}/api/fire-drill/stream?scenario=canary", timeout=20) as r:
            canary_events = _parse_sse(r.read().decode("utf-8"))
        c_res = [d for ev, d in canary_events if ev == "result"][0]
        self.assertEqual(c_res["verdict"], "QUARANTINED")
        self.assertIn("CANARY_TOUCHED", [a["code"] for a in c_res["security_alarms"]])

    def test_upload_valid_zip_and_two_version_session_diff(self) -> None:
        v1_zip = _make_sqlite_zip(50)
        status, ctype, raw = self._post_upload({
            "archive_name": "my-vault-v1.zip",
            "archive_base64": base64.b64encode(v1_zip).decode("ascii"),
        })
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", ctype)
        v1_events = _parse_sse(raw)
        v1_res = [d for ev, d in v1_events if ev == "result"][0]
        self.assertEqual(v1_res["verdict"], "VERIFIED")
        self.assertEqual(v1_res["mode"], "upload")
        self.assertEqual(v1_res["baseline_source"], "none")
        ledger_entry = next(f for f in v1_res["unpacked_files"] if f["path"] == "data/ledger.db")
        self.assertGreater(int(ledger_entry.get("size", 0)), 0)
        self.assertEqual(v1_res["sqlite_reports"][0]["tables"]["entries"]["row_count"], 50)
        self.assertIn("Backstop Restore Proof", v1_res["proof_markdown"])

        # Confirm uploads do not pollute persisted SQLite ledger.
        with urllib.request.urlopen(f"{self.base}/api/status", timeout=5) as r:
            self.assertEqual(json.loads(r.read().decode("utf-8"))["counts"]["total_runs"], 1)

        # Tampered v2 upload with 15 rows (-70%) compared against pinned v1 session baseline.
        v2_zip = _make_sqlite_zip(15)
        status2, _, raw2 = self._post_upload({
            "archive_name": "my-vault-v2.zip",
            "archive_base64": base64.b64encode(v2_zip).decode("ascii"),
            "baseline_snapshot": v1_res["snapshot"],
        })
        self.assertEqual(status2, 200)
        v2_res = [d for ev, d in _parse_sse(raw2) if ev == "result"][0]
        self.assertEqual(v2_res["verdict"], "SILENT_ROT")
        self.assertEqual(v2_res["baseline_source"], "session_baseline")
        entry_diff = v2_res["structural_diff"]["table_diffs"]["data/ledger.db:entries"]
        self.assertEqual(entry_diff["baseline"], 50)
        self.assertEqual(entry_diff["current"], 15)
        self.assertEqual(entry_diff["pct_change"], -70.0)
        self.assertEqual(entry_diff["status"], "DROP")

    def test_upload_validation_and_zipslip_quarantine(self) -> None:
        # Unsupported extension -> 400
        code_ext, _, _ = self._post_upload({
            "archive_name": "bad-payload.exe",
            "archive_base64": base64.b64encode(b"MZ").decode("ascii"),
        })
        self.assertEqual(code_ext, 400)

        # Oversized (> 5 MiB) -> 413
        oversized = b"x" * (MAX_UPLOAD_ARCHIVE_BYTES + 1)
        code_big, _, _ = self._post_upload({
            "archive_name": "huge.zip",
            "archive_base64": base64.b64encode(oversized).decode("ascii"),
        })
        self.assertEqual(code_big, 413)

        # Real zip-slip upload -> QUARANTINED
        slip_bytes = self.samples["plugin-backup-zipslip.tar.gz"].read_bytes()
        code_slip, _, raw_slip = self._post_upload({
            "archive_name": "judge-zipslip.tar.gz",
            "archive_base64": base64.b64encode(slip_bytes).decode("ascii"),
        })
        self.assertEqual(code_slip, 200)
        slip_res = [d for ev, d in _parse_sse(raw_slip) if ev == "result"][0]
        self.assertEqual(slip_res["verdict"], "QUARANTINED")
        self.assertIn("ZIP_SLIP", [a["code"] for a in slip_res["security_alarms"]])

    def test_sample_download_and_traversal_block(self) -> None:
        sample_name = "life-ledger-w2-silent-rot.tar.gz"
        expected = self.samples[sample_name].read_bytes()
        with urllib.request.urlopen(f"{self.base}/api/samples/{sample_name}", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("attachment", r.headers.get("Content-Disposition", ""))
            self.assertEqual(r.read(), expected)

        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"{self.base}/api/samples/..%2F..%2Fetc%2Fpasswd", timeout=5)
        self.assertEqual(ctx.exception.code, 404)

    def test_drill_busy_no_wait_and_queue(self) -> None:
        self.assertTrue(self.web_srv.drill_lock.acquire(blocking=False))
        with self.web_srv._queue_lock:
            self.web_srv._active_drill = {"archive_name": "held-drill.tar.gz", "mode": "fire_drill"}
        try:
            # Explicit no_wait=1 gets 429 busy JSON
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"{self.base}/api/fire-drill/stream?scenario=healthy&no_wait=1", timeout=5)
            self.assertEqual(ctx.exception.code, 429)
            body = json.loads(ctx.exception.read().decode("utf-8"))
            self.assertTrue(body["busy"])

            # Release lock after 0.6s while a queued SSE request waits cleanly
            def _release() -> None:
                time.sleep(0.6)
                with self.web_srv._queue_lock:
                    self.web_srv._active_drill = None
                self.web_srv.drill_lock.release()

            t = threading.Thread(target=_release, daemon=True)
            t.start()
            with urllib.request.urlopen(f"{self.base}/api/fire-drill/stream?scenario=healthy", timeout=20) as r:
                self.assertEqual(r.status, 200)
                queued_raw = r.read().decode("utf-8")
            t.join(timeout=5)
        finally:
            if self.web_srv.drill_lock.locked():
                with self.web_srv._queue_lock:
                    self.web_srv._active_drill = None
                self.web_srv.drill_lock.release()

        events = _parse_sse(queued_raw)
        self.assertTrue(any(ev == "queued" for ev, _ in events), "Expected queued SSE event while lock held")
        res = [d for ev, d in events if ev == "result"][0]
        self.assertEqual(res["verdict"], "VERIFIED")

    def test_head_and_favicon_and_dynamic_append_only_probe(self) -> None:
        head_req = urllib.request.Request(f"{self.base}/", method="HEAD")
        with urllib.request.urlopen(head_req, timeout=5) as r:
            self.assertEqual(r.status, 200)
        with urllib.request.urlopen(f"{self.base}/favicon.ico", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("image/x-icon", r.headers.get("Content-Type", ""))
            self.assertEqual(r.headers.get("Cache-Control"), "no-cache")
            ico_data = r.read()
            self.assertTrue(ico_data.startswith(b"\x00\x00\x01\x00"), "Expected binary ICO magic header")
        with urllib.request.urlopen(f"{self.base}/", timeout=5) as r:
            index_html = r.read().decode("utf-8")
        self.assertIn("/static/icon.svg?v=3", index_html)
        self.assertIn('property="og:image"', index_html)
        self.assertIn('name="twitter:card"', index_html)
        for asset_path, expected_mime in (
            ("/static/icon.svg", "image/svg+xml"),
            ("/static/favicon-32.png", "image/png"),
            ("/static/apple-touch-icon.png", "image/png"),
            ("/static/og-image.png", "image/png"),
            ("/static/site.webmanifest", "application/manifest+json"),
        ):
            with urllib.request.urlopen(f"{self.base}{asset_path}", timeout=5) as r:
                self.assertEqual(r.status, 200, asset_path)
                self.assertIn(expected_mime, r.headers.get("Content-Type", ""), asset_path)
        # Unprobed DB must report null rather than hardcoded 403.
        with urllib.request.urlopen(f"{self.base}/api/status", timeout=5) as r:
            st = json.loads(r.read().decode("utf-8"))
        self.assertIsNone(st["box_append_only_http"])
        from ctrl.db import set_meta
        set_meta("box_append_only_probe", {"delete_status": 403, "append_only_enforced": True}, "2026-12-30T08:00:00Z", db_path=self.db_path)
        with urllib.request.urlopen(f"{self.base}/api/status", timeout=5) as r:
            st2 = json.loads(r.read().decode("utf-8"))
        self.assertEqual(st2["box_append_only_http"], 403)
        self.assertTrue(st2["box_append_only_enforced"])

    def test_upload_rate_limiter_uses_fly_client_ip(self) -> None:
        # Exhaust bucket for IP A while confirming IP B is still allowed.
        for i in range(8):
            self.assertTrue(self.web_srv.check_upload_rate("203.0.113.10"), f"slot {i}")
        self.assertFalse(self.web_srv.check_upload_rate("203.0.113.10"))
        req_blocked = urllib.request.Request(
            f"{self.base}/api/fire-drill/upload",
            data=json.dumps({"archive_name": "a.zip", "archive_base64": "AA=="}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Fly-Client-IP": "203.0.113.10"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx_blocked:
            urllib.request.urlopen(req_blocked, timeout=5)
        self.assertEqual(ctx_blocked.exception.code, 429)

        # Different Fly-Client-IP is NOT blocked by IP A's bucket (reaches archive validation -> 400).
        req_other = urllib.request.Request(
            f"{self.base}/api/fire-drill/upload",
            data=json.dumps({"archive_name": "bad.exe", "archive_base64": "AA=="}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Fly-Client-IP": "203.0.113.99"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx_other:
            urllib.request.urlopen(req_other, timeout=5)
        self.assertEqual(ctx_other.exception.code, 400)

    def test_owner_sync_rejects_bad_passphrase(self) -> None:
        req = urllib.request.Request(
            f"{self.base}/api/owner/sync",
            data=b"{}",
            headers={"Content-Type": "application/json", "X-Owner-Passphrase": "wrong"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 401)


if __name__ == "__main__":
    unittest.main()
