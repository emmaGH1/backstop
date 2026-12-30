"""Pinecone Records API client (integrated multilingual-e5-large) via Fly Sprites gateway."""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from typing import Any, Optional

from .http_client import HTTPError, request_json


class PineconeClient:
    def __init__(
        self,
        base_url: str,
        index_name: str = "backstop-baselines",
        api_version: str = "2025-04",
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.index_name = index_name
        self.headers = {"X-Pinecone-API-Version": api_version}
        self._index_ready = False

    def _ns_url(self, namespace: str) -> str:
        return f"{self.base_url}/indexes/{self.index_name}/records/namespaces/{namespace}"

    def ensure_index(self, wait_seconds: int = 45) -> dict[str, Any]:
        try:
            _, info = request_json("GET", f"{self.base_url}/indexes/{self.index_name}", headers=self.headers, timeout=8)
        except HTTPError as exc:
            if exc.status != 404:
                raise
            _, info = request_json(
                "POST",
                f"{self.base_url}/indexes/create-for-model",
                {
                    "name": self.index_name,
                    "cloud": "aws",
                    "region": "us-east-1",
                    "embed": {"model": "multilingual-e5-large", "field_map": {"text": "text"}},
                },
                headers=self.headers,
                timeout=15,
            )

        ready = bool((info.get("status") or {}).get("ready"))
        deadline = time.monotonic() + wait_seconds
        while not ready and time.monotonic() < deadline:
            time.sleep(3)
            _, info = request_json("GET", f"{self.base_url}/indexes/{self.index_name}", headers=self.headers, timeout=8)
            ready = bool((info.get("status") or {}).get("ready"))
        self._index_ready = ready
        return info

    def upsert_baseline(
        self,
        snapshot: dict[str, Any],
        run_id: str,
        box_source_file_id: Optional[str] = None,
    ) -> str:
        if not self._index_ready:
            self.ensure_index()
        series = str(snapshot.get("backup_series") or "unnamed-backup")
        record_id = f"base-{series}-{run_id}"
        rec = {
            "_id": record_id,
            "text": str(snapshot.get("summary_text") or "")[:2000],
            "backup_series": series,
            "archive_name": str(snapshot.get("archive_name") or ""),
            "archive_sha256": str(snapshot.get("archive_sha256") or ""),
            "box_source_file_id": str(box_source_file_id or ""),
            "checked_at_utc": datetime.now(timezone.utc).isoformat(),
            "snapshot_json": json.dumps(snapshot)[:3800],
        }
        request_json(
            "POST",
            f"{self._ns_url('baselines')}/upsert",
            body=json.dumps(rec).encode("utf-8"),
            headers={**self.headers, "Content-Type": "application/x-ndjson"},
        )
        return record_id

    def search_baseline(
        self,
        backup_series: str,
        query_text: str,
        top_k: int = 8,
        attempts: int = 2,
    ) -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
        if not self._index_ready:
            self.ensure_index()
        hits: list[dict[str, Any]] = []
        matched: list[dict[str, Any]] = []
        query = query_text.strip() or f"backup_series={backup_series}"
        for idx in range(max(1, attempts)):
            query_obj: dict[str, Any] = {
                "inputs": {"text": query},
                "top_k": top_k,
                "filter": {"backup_series": {"$eq": backup_series}},
            }
            payload = {
                "query": query_obj,
                "fields": [
                    "text",
                    "backup_series",
                    "archive_name",
                    "archive_sha256",
                    "checked_at_utc",
                    "snapshot_json",
                ],
            }
            try:
                _, res = request_json(
                    "POST",
                    f"{self._ns_url('baselines')}/search",
                    payload,
                    headers=self.headers,
                    timeout=6,
                )
            except HTTPError as exc:
                if exc.status == 404:
                    return None, []
                if exc.status == 400 and "filter" in query_obj:
                    query_obj.pop("filter", None)
                    _, res = request_json(
                        "POST",
                        f"{self._ns_url('baselines')}/search",
                        payload,
                        headers=self.headers,
                        timeout=6,
                    )
                else:
                    raise
            raw_hits = (res.get("result") or {}).get("hits") or []
            hits = []
            matched = []
            for h in raw_hits:
                fields = h.get("fields") or {}
                item = {
                    "id": str(h.get("_id") or ""),
                    "score": round(float(h.get("_score") or 0.0), 4),
                    "backup_series": str(fields.get("backup_series") or ""),
                    "archive_name": str(fields.get("archive_name") or ""),
                    "checked_at_utc": str(fields.get("checked_at_utc") or ""),
                }
                hits.append(item)
                if item["backup_series"] == backup_series and fields.get("snapshot_json"):
                    try:
                        snap = json.loads(str(fields["snapshot_json"]))
                        snap["pinecone_record_id"] = item["id"]
                        snap["pinecone_score"] = item["score"]
                        snap["pinecone_checked_at"] = item["checked_at_utc"]
                        matched.append(snap)
                    except json.JSONDecodeError:
                        continue
            if matched or idx + 1 >= attempts:
                break
            time.sleep(2)

        if not matched:
            return None, hits
        matched.sort(key=lambda s: (s.get("pinecone_checked_at", ""), s.get("pinecone_score", 0.0)), reverse=True)
        return matched[0], hits

    def upsert_incident(
        self,
        run_id: str,
        verdict: str,
        snapshot: dict[str, Any],
        reasons: list[str],
    ) -> str:
        """Store non-verified incident summaries separately so baselines are never poisoned."""
        if not self._index_ready:
            self.ensure_index()
        series = str(snapshot.get("backup_series") or "unnamed-backup")
        record_id = f"inc-{series}-{run_id}"
        rec = {
            "_id": record_id,
            "text": f"verdict={verdict} {snapshot.get('summary_text', '')} reasons={'; '.join(reasons)}"[:2000],
            "backup_series": series,
            "verdict": verdict,
            "archive_name": str(snapshot.get("archive_name") or ""),
            "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        }
        request_json(
            "POST",
            f"{self._ns_url('incidents')}/upsert",
            body=json.dumps(rec).encode("utf-8"),
            headers={**self.headers, "Content-Type": "application/x-ndjson"},
        )
        return record_id
