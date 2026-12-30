"""Slice 2 unit tests: DB persistence, agent codegen hygiene, and full 6-stage pipeline."""
from __future__ import annotations

import json
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Optional

from ctrl.agent import extract_python_code, generate_verification_script
from ctrl.db import get_latest_verified_baseline, get_run, is_box_file_seen, list_runs
from ctrl.drill_client import DrillClient
from ctrl.models import VERDICT_CORRUPT, VERDICT_QUARANTINED, VERDICT_SILENT_ROT, VERDICT_VERIFIED
from ctrl.pipeline import run_audit_pipeline
from drill.worker import DrillHTTPServer
from samples.make_samples import generate_samples


class _FakeBox:
    def __init__(self) -> None:
        self.uploads: list[tuple[str, str, bytes]] = []

    def upload_file(self, folder_id: str, name: str, data: bytes, content_type: str = "application/octet-stream", reuse_if_exists: bool = False) -> dict[str, Any]:
        self.uploads.append((folder_id, name, data))
        return {"id": f"box-proof-{len(self.uploads)}", "name": name, "reused": False}


class _FakePinecone:
    def __init__(self) -> None:
        self.baselines: dict[str, dict[str, Any]] = {}
        self.incidents: list[tuple[str, str, str]] = []

    def upsert_baseline(self, snapshot: dict[str, Any], run_id: str, box_source_file_id: Optional[str] = None) -> str:
        rec_id = f"base-{snapshot['backup_series']}-{run_id}"
        copy = dict(snapshot)
        copy["pinecone_record_id"] = rec_id
        copy["pinecone_score"] = 0.9123
        self.baselines[snapshot["backup_series"]] = copy
        return rec_id

    def search_baseline(self, backup_series: str, query_text: str, top_k: int = 8, attempts: int = 2) -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
        found = self.baselines.get(backup_series)
        if not found:
            return None, []
        return dict(found), [{"id": found["pinecone_record_id"], "score": 0.9123, "backup_series": backup_series}]

    def upsert_incident(self, run_id: str, verdict: str, snapshot: dict[str, Any], reasons: list[str]) -> str:
        inc_id = f"inc-{snapshot['backup_series']}-{run_id}"
        self.incidents.append((inc_id, verdict, snapshot["archive_name"]))
        return inc_id


class _FakeLLM:
    def __init__(self, content: str) -> None:
        self.content = content

    def chat(self, system_prompt: str, user_prompt: str, max_tokens: int = 1536, model: Optional[str] = None) -> dict[str, Any]:
        return {"content": self.content, "model": "fake-muse", "usage": {"total_tokens": 120}, "latency_ms": 42}


class BackstopSlice2Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls._tmp.name)
        cls.samples = generate_samples(cls.root / "samples")
        cls.drill_key = "slice2-test-key"
        cls.srv = DrillHTTPServer(
            ("127.0.0.1", 0),
            work_root=cls.root / "jobs",
            canary_dir=cls.root / "canaries",
            drill_key=cls.drill_key,
        )
        cls.port = cls.srv.server_address[1]
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()
        cls.drill = DrillClient(f"http://127.0.0.1:{cls.port}", cls.drill_key)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.srv.shutdown()
        cls.srv.server_close()
        cls._tmp.cleanup()

    def test_agent_fence_strip_and_syntax_fallback(self) -> None:
        fenced = "```python\nimport json\nprint('BACKSTOP_JSON: {\"passed\": true, \"summary\": \"ok\"}')\n```"
        self.assertIn("BACKSTOP_JSON", extract_python_code(fenced))
        ok_gen = generate_verification_script({"archive_name": "a.tar.gz", "sqlite_reports": []}, None, _FakeLLM(fenced))
        self.assertEqual(ok_gen["source"], "meta_muse")

        bad_gen = generate_verification_script({"archive_name": "a.tar.gz", "sqlite_reports": []}, None, _FakeLLM("def broken(:"))
        self.assertEqual(bad_gen["source"], "deterministic_fallback")
        self.assertTrue(bad_gen["error"])

    def test_full_pipeline_lifecycle_and_non_poisoning(self) -> None:
        db_path = self.root / "slice2.db"
        box = _FakeBox()
        pc = _FakePinecone()
        good_llm = _FakeLLM(
            "```python\nimport json\nprint('BACKSTOP_JSON: {\"passed\": true, \"checks\": [], \"summary\": \"custom check ok\"}')\n```"
        )
        events: list[str] = []

        # 1. Healthy baseline w1 -> VERIFIED, saved to Pinecone baselines & Box Proofs
        r1 = run_audit_pipeline(
            archive_name="life-ledger-w1.tar.gz",
            archive_bytes=self.samples["life-ledger-w1.tar.gz"].read_bytes(),
            drill_client=self.drill,
            box_client=box,
            pinecone_client=pc,
            llm_client=good_llm,
            box_source_file_id="src-w1",
            box_proofs_folder_id="proofs-folder",
            mode="box_sync",
            use_checkpoint=False,
            db_path=db_path,
            on_step=lambda e: events.append(e["step"]),
        )
        self.assertEqual(r1["verdict"], VERDICT_VERIFIED)
        self.assertTrue(r1["baseline_updated"])
        self.assertEqual(r1["agent_source"], "meta_muse")
        self.assertIsNotNone(r1["box_proof_json_id"])
        self.assertIsNotNone(r1["box_proof_md_id"])
        self.assertEqual(
            events,
            ["ingest", "unpack", "pinecone_lookup", "agent_verify", "policy_and_proof", "checkpoint_reset"],
        )
        self.assertTrue(is_box_file_seen("src-w1", db_path=db_path))
        self.assertIsNotNone(get_latest_verified_baseline("life-ledger", db_path=db_path))

        # 2. Silent rot w2 -> SILENT_ROT, must NOT overwrite Pinecone baseline
        r2 = run_audit_pipeline(
            archive_name="life-ledger-w2-silent-rot.tar.gz",
            archive_bytes=self.samples["life-ledger-w2-silent-rot.tar.gz"].read_bytes(),
            drill_client=self.drill,
            box_client=box,
            pinecone_client=pc,
            llm_client=good_llm,
            box_source_file_id="src-w2",
            box_proofs_folder_id="proofs-folder",
            mode="box_sync",
            use_checkpoint=False,
            db_path=db_path,
        )
        self.assertEqual(r2["verdict"], VERDICT_SILENT_ROT)
        self.assertFalse(r2["baseline_updated"])
        self.assertEqual(pc.baselines["life-ledger"]["archive_name"], "life-ledger-w1.tar.gz")
        self.assertEqual(len(pc.incidents), 1)

        # 3. Corrupt zip -> CORRUPT
        r3 = run_audit_pipeline(
            archive_name="notes-vault-corrupt.zip",
            archive_bytes=self.samples["notes-vault-corrupt.zip"].read_bytes(),
            drill_client=self.drill,
            box_client=box,
            pinecone_client=pc,
            llm_client=good_llm,
            box_source_file_id="src-corrupt",
            box_proofs_folder_id="proofs-folder",
            mode="box_sync",
            use_checkpoint=False,
            db_path=db_path,
        )
        self.assertEqual(r3["verdict"], VERDICT_CORRUPT)

        # 4. Zip-slip -> QUARANTINED
        r4 = run_audit_pipeline(
            archive_name="plugin-backup-zipslip.tar.gz",
            archive_bytes=self.samples["plugin-backup-zipslip.tar.gz"].read_bytes(),
            drill_client=self.drill,
            box_client=box,
            pinecone_client=pc,
            llm_client=good_llm,
            box_source_file_id="src-zipslip",
            box_proofs_folder_id="proofs-folder",
            mode="box_sync",
            use_checkpoint=False,
            db_path=db_path,
        )
        self.assertEqual(r4["verdict"], VERDICT_QUARANTINED)
        self.assertEqual(len(list_runs(db_path=db_path)), 4)
        self.assertEqual(get_run(r2["run_id"], db_path=db_path)["verdict"], VERDICT_SILENT_ROT)
        self.assertEqual(len(box.uploads), 8)  # 4 runs x (JSON + MD proof)

    def test_pinecone_failure_surfaces_warn_never_disguised_as_ok(self) -> None:
        class _BrokenPinecone:
            def search_baseline(self, *args, **kwargs):
                raise TimeoutError("simulated pinecone timeout")

        db_path = self.root / "fallback.db"
        # Seed local baseline first.
        r1 = run_audit_pipeline(
            archive_name="life-ledger-w1.tar.gz",
            archive_bytes=self.samples["life-ledger-w1.tar.gz"].read_bytes(),
            drill_client=self.drill,
            mode="box_sync",
            use_checkpoint=False,
            persist_db=True,
            db_path=db_path,
        )
        self.assertEqual(r1["verdict"], VERDICT_VERIFIED)
        from ctrl.db import save_run
        r1["baseline_updated"] = True
        save_run(r1, db_path=db_path)
        r2 = run_audit_pipeline(
            archive_name="life-ledger-w2-silent-rot.tar.gz",
            archive_bytes=self.samples["life-ledger-w2-silent-rot.tar.gz"].read_bytes(),
            drill_client=self.drill,
            pinecone_client=_BrokenPinecone(),
            mode="fire_drill",
            use_checkpoint=False,
            persist_db=False,
            db_path=db_path,
        )
        pc_step = [s for s in r2["steps"] if s["step"] == "pinecone_lookup"][0]
        self.assertEqual(pc_step["status"], "warn")
        self.assertIn("simulated pinecone timeout", pc_step["detail"])
        self.assertIn("local-db fallback", pc_step["detail"])
        self.assertEqual(r2["baseline_source"], "local_db_fallback")
        self.assertEqual(r2["verdict"], VERDICT_SILENT_ROT)


if __name__ == "__main__":
    unittest.main()
