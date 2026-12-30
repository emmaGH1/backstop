"""Slice 3 tests: Daylight Audit UI tokens, anti-slop ban, API routes, SSE drills, auth gate."""
from __future__ import annotations

import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from ctrl.db import save_run
from ctrl.drill_client import DrillClient
from ctrl.web import BackstopWebServer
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

    def test_static_tokens_and_anti_slop_ban(self) -> None:
        with urllib.request.urlopen(f"{self.base}/", timeout=5) as r:
            self.assertEqual(r.status, 200)
            html = r.read().decode("utf-8")
        with urllib.request.urlopen(f"{self.base}/static/app.css", timeout=5) as r:
            self.assertEqual(r.status, 200)
            css = r.read().decode("utf-8")
        with urllib.request.urlopen(f"{self.base}/static/app.js", timeout=5) as r:
            self.assertEqual(r.status, 200)
            js = r.read().decode("utf-8")

        self.assertIn("#F7F7F5", css)
        self.assertIn("#1D4ED8", css)
        self.assertIn("tabular-nums", css)
        combined = (html + "\n" + css + "\n" + js).lower()
        for word in BANNED_HYPE:
            self.assertNotIn(word, combined, f"Banned hype word found: {word}")

    def test_status_runs_and_proof_endpoints(self) -> None:
        with urllib.request.urlopen(f"{self.base}/api/status", timeout=5) as r:
            self.assertEqual(r.status, 200)
            st = json.loads(r.read().decode("utf-8"))
        self.assertEqual(st["ctrl_env_secrets"], 0)
        self.assertTrue(st["drill"]["ok"])
        self.assertEqual(st["counts"]["total_runs"], 1)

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
        self.assertTrue(any(ev == "done" for ev, _ in events))

        with urllib.request.urlopen(f"{self.base}/api/fire-drill/stream?scenario=canary", timeout=20) as r:
            canary_events = _parse_sse(r.read().decode("utf-8"))
        c_res = [d for ev, d in canary_events if ev == "result"][0]
        self.assertEqual(c_res["verdict"], "QUARANTINED")
        self.assertIn("CANARY_TOUCHED", [a["code"] for a in c_res["security_alarms"]])

    def test_head_and_favicon_and_dynamic_append_only_probe(self) -> None:
        head_req = urllib.request.Request(f"{self.base}/", method="HEAD")
        with urllib.request.urlopen(head_req, timeout=5) as r:
            self.assertEqual(r.status, 200)
        with urllib.request.urlopen(f"{self.base}/favicon.ico", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("image/svg+xml", r.headers.get("Content-Type", ""))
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
