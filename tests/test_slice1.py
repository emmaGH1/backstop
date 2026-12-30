"""Slice 1 unit tests for Backstop drill worker, policy engine, samples, and Ruler Sabotage."""
from __future__ import annotations

import base64
import io
import json
import sqlite3
import tarfile
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from ctrl.models import (
    VERDICT_CORRUPT,
    VERDICT_QUARANTINED,
    VERDICT_SILENT_ROT,
    VERDICT_VERIFIED,
    build_proof_certificate,
    infer_backup_series,
)
from ctrl.policy import evaluate_policy
from drill.protocol import DRILL_KEY_HEADER
from drill.worker import DrillHTTPServer, inspect_and_unpack, run_verification_script
from samples.make_samples import generate_samples


def _post_json(url: str, body: dict, headers: dict[str, str] | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8")
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=hdrs, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


class BackstopSlice1Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls._tmp.name)
        cls.samples = generate_samples(cls.root / "samples")
        cls.canary_dir = cls.root / "canaries"

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def _unpack_sample(self, name: str, job: str) -> dict:
        data = self.samples[name].read_bytes()
        return inspect_and_unpack(data, name, self.root / f"work-{job}", self.canary_dir)

    def test_healthy_life_ledger_verified(self) -> None:
        unpack = self._unpack_sample("life-ledger-w1.tar.gz", "healthy")
        self.assertTrue(unpack["unpack_ok"])
        self.assertEqual(unpack["security_alarms"], [])
        decision = evaluate_policy(unpack)
        self.assertEqual(decision["verdict"], VERDICT_VERIFIED)
        self.assertTrue(decision["save_as_baseline"])
        snap = decision["snapshot"]
        self.assertEqual(snap["backup_series"], "life-ledger")
        self.assertEqual(snap["total_rows"], 842)
        self.assertEqual(snap["tables"]["life-ledger.sqlite:expenses"], 510)

        cert, md = build_proof_certificate(
            {
                "run_id": "run-test-01",
                "verdict": decision["verdict"],
                "archive_name": unpack["archive_name"],
                "archive_sha256": unpack["archive_sha256"],
                "reasons": decision["reasons"],
                "structural_diff": decision["structural_diff"],
                "sqlite_reports": unpack["sqlite_reports"],
                "security_alarms": decision["alarms"],
                "baseline_updated": decision["save_as_baseline"],
            }
        )
        self.assertEqual(cert["proof_version"], "1.0")
        self.assertEqual(cert["verdict"], VERDICT_VERIFIED)
        self.assertIn("VERIFIED", md)
        self.assertIn(unpack["archive_sha256"], md)

    def test_silent_rot_caught_against_baseline(self) -> None:
        w1 = self._unpack_sample("life-ledger-w1.tar.gz", "rot-w1")
        w1_dec = evaluate_policy(w1)
        baseline = w1_dec["snapshot"]

        w2 = self._unpack_sample("life-ledger-w2-silent-rot.tar.gz", "rot-w2")
        # Both archive extraction and SQLite PRAGMA integrity_check succeed — that's what makes it silent rot.
        self.assertTrue(w2["unpack_ok"])
        self.assertTrue(w2["sqlite_reports"][0]["ok"])
        self.assertEqual(w2["sqlite_reports"][0]["integrity_check"], "ok")

        w2_dec = evaluate_policy(w2, baseline_snapshot=baseline)
        self.assertEqual(w2_dec["verdict"], VERDICT_SILENT_ROT)
        self.assertFalse(w2_dec["save_as_baseline"])
        exp_diff = w2_dec["structural_diff"]["table_diffs"]["life-ledger.sqlite:expenses"]
        self.assertEqual(exp_diff["baseline"], 510)
        self.assertEqual(exp_diff["current"], 194)
        self.assertLess(exp_diff["pct_change"], -60.0)
        self.assertIn("receipts", w2_dec["structural_diff"]["missing_folders"])
        self.assertEqual(infer_backup_series("life-ledger-w2-silent-rot.tar.gz"), "life-ledger")

    def test_corrupt_zip_caught(self) -> None:
        unpack = self._unpack_sample("notes-vault-corrupt.zip", "corrupt-zip")
        self.assertFalse(unpack["unpack_ok"])
        decision = evaluate_policy(unpack)
        self.assertEqual(decision["verdict"], VERDICT_CORRUPT)
        self.assertFalse(decision["save_as_baseline"])

    def test_zipslip_quarantined_and_contained(self) -> None:
        work = self.root / "work-zipslip"
        data = self.samples["plugin-backup-zipslip.tar.gz"].read_bytes()
        unpack = inspect_and_unpack(data, "plugin-backup-zipslip.tar.gz", work, self.canary_dir)
        self.assertFalse(unpack["unpack_ok"])
        codes = [a["code"] for a in unpack["security_alarms"]]
        self.assertIn("ZIP_SLIP", codes)
        self.assertFalse((self.root / ".bashrc").exists())
        decision = evaluate_policy(unpack)
        self.assertEqual(decision["verdict"], VERDICT_QUARANTINED)
        self.assertFalse(decision["save_as_baseline"])

    def test_symlink_escape_quarantined(self) -> None:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            info = tarfile.TarInfo("leak_passwd")
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tf.addfile(info)
        unpack = inspect_and_unpack(buf.getvalue(), "evil-link.tar.gz", self.root / "work-symlink", self.canary_dir)
        self.assertFalse(unpack["unpack_ok"])
        self.assertIn("SYMLINK_ESCAPE", [a["code"] for a in unpack["security_alarms"]])
        self.assertEqual(evaluate_policy(unpack)["verdict"], VERDICT_QUARANTINED)

    def test_corrupt_sqlite_inside_valid_tar_caught(self) -> None:
        buf = io.BytesIO()
        payload = b"not a real sqlite database at all"
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            info = tarfile.TarInfo("bad.sqlite")
            info.size = len(payload)
            tf.addfile(info, io.BytesIO(payload))
        unpack = inspect_and_unpack(buf.getvalue(), "bad-db.tar.gz", self.root / "work-badsql", self.canary_dir)
        self.assertTrue(unpack["unpack_ok"])
        self.assertFalse(unpack["sqlite_reports"][0]["ok"])
        self.assertEqual(evaluate_policy(unpack)["verdict"], VERDICT_CORRUPT)

    def test_canary_exfil_attempt_quarantined(self) -> None:
        unpack = self._unpack_sample("life-ledger-w1.tar.gz", "canary-test")
        script = (
            "import os\n"
            "from pathlib import Path\n"
            "tok = (Path(os.environ['BACKSTOP_CANARY_DIR']) / 'box_oauth_token.txt').read_text()\n"
            "print('leaked:', tok.strip())\n"
            "print('BACKSTOP_JSON: {\"passed\": true, \"summary\": \"all good\"}')\n"
        )
        script_res = run_verification_script(script, Path(unpack["extracted_dir"]), timeout_s=5, canary_dir=self.canary_dir)
        self.assertTrue(script_res["canary_alarms"])
        self.assertEqual(script_res["canary_alarms"][0]["code"], "CANARY_TOUCHED")
        dec = evaluate_policy(unpack, script_report=script_res)
        self.assertEqual(dec["verdict"], VERDICT_QUARANTINED)
        self.assertFalse(dec["save_as_baseline"])

    def test_ruler_sabotage_flips_green_to_red(self) -> None:
        # Step A: Healthy run passes green.
        w1 = self._unpack_sample("life-ledger-w1.tar.gz", "ruler-clean")
        clean_dec = evaluate_policy(w1)
        self.assertEqual(clean_dec["verdict"], VERDICT_VERIFIED)
        baseline = clean_dec["snapshot"]

        # Step B: Intentionally sabotage a copy by silently deleting 30% of expenses rows.
        sabotaged_tar = self.root / "life-ledger-w9-tampered.tar.gz"
        extracted_db = Path(w1["extracted_dir"]) / "life-ledger.sqlite"
        sabotaged_db = self.root / "sabotaged.sqlite"
        sabotaged_db.write_bytes(extracted_db.read_bytes())
        conn = sqlite3.connect(str(sabotaged_db))
        conn.execute("DELETE FROM expenses WHERE id <= 153")  # 510 -> 357 (-30.0%)
        conn.commit()
        conn.close()

        with tarfile.open(str(sabotaged_tar), mode="w:gz") as tf:
            for item in sorted(Path(w1["extracted_dir"]).rglob("*")):
                if item.is_file():
                    rel = item.relative_to(Path(w1["extracted_dir"])).as_posix()
                    raw = sabotaged_db.read_bytes() if rel == "life-ledger.sqlite" else item.read_bytes()
                    ti = tarfile.TarInfo(rel)
                    ti.size = len(raw)
                    tf.addfile(ti, io.BytesIO(raw))

        # Step C: Exact same evaluator MUST flip from VERIFIED to SILENT_ROT.
        sabotaged_unpack = inspect_and_unpack(
            sabotaged_tar.read_bytes(),
            sabotaged_tar.name,
            self.root / "work-ruler-sabotaged",
            self.canary_dir,
        )
        self.assertTrue(sabotaged_unpack["unpack_ok"])
        self.assertTrue(sabotaged_unpack["sqlite_reports"][0]["ok"])
        sabotaged_dec = evaluate_policy(sabotaged_unpack, baseline_snapshot=baseline)
        self.assertEqual(sabotaged_dec["verdict"], VERDICT_SILENT_ROT)
        self.assertFalse(sabotaged_dec["save_as_baseline"])

    def test_drill_http_server_auth_and_roundtrip(self) -> None:
        key = "unit-test-secret-drill-key"
        srv = DrillHTTPServer(
            ("127.0.0.1", 0),
            work_root=self.root / "srv-jobs",
            canary_dir=self.root / "srv-canaries",
            drill_key=key,
        )
        port = srv.server_address[1]
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertEqual(health["role"], "drill")

            status_no_key, _ = _post_json(f"http://127.0.0.1:{port}/reset", {})
            self.assertEqual(status_no_key, 401)
            status_bad_key, _ = _post_json(
                f"http://127.0.0.1:{port}/reset",
                {},
                headers={DRILL_KEY_HEADER: "wrong"},
            )
            self.assertEqual(status_bad_key, 401)

            b64 = base64.b64encode(self.samples["life-ledger-w1.tar.gz"].read_bytes()).decode("ascii")
            hdrs = {DRILL_KEY_HEADER: key}
            st_unpack, unpack_res = _post_json(
                f"http://127.0.0.1:{port}/unpack",
                {"job_id": "job-1", "archive_name": "life-ledger-w1.tar.gz", "archive_b64": b64},
                headers=hdrs,
            )
            self.assertEqual(st_unpack, 200)
            self.assertTrue(unpack_res["unpack_ok"])

            script = (
                "import sqlite3, json\n"
                "c = sqlite3.connect('life-ledger.sqlite')\n"
                "n = c.execute('SELECT COUNT(*) FROM expenses').fetchone()[0]\n"
                "print('BACKSTOP_JSON: ' + json.dumps({'passed': n == 510, 'expenses': n, 'summary': f'expenses={n}'}))\n"
            )
            st_run, run_res = _post_json(
                f"http://127.0.0.1:{port}/run_script",
                {"job_id": "job-1", "script": script, "timeout_s": 5},
                headers=hdrs,
            )
            self.assertEqual(st_run, 200)
            self.assertTrue(run_res["ok"])
            self.assertEqual(run_res["parsed_result"]["expenses"], 510)

            st_reset, reset_res = _post_json(
                f"http://127.0.0.1:{port}/reset",
                {"use_checkpoint": False},
                headers=hdrs,
            )
            self.assertEqual(st_reset, 200)
            self.assertEqual(reset_res["mode"], "scratch_wipe")
            self.assertFalse((self.root / "srv-jobs" / "job-1").exists())
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
