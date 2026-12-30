"""Box REST v2.0 client routed through the Fly Sprites gateway (append-only proofs)."""
from __future__ import annotations

import json
import uuid
from typing import Any, Optional

from .http_client import HTTPError, request_bytes, request_json


class BoxClient:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self._folder_cache: dict[tuple[str, str], str] = {}

    def list_items(self, folder_id: str = "0") -> list[dict[str, Any]]:
        _, data = request_json(
            "GET",
            f"{self.base_url}/2.0/folders/{folder_id}/items?fields=name,type,size,sha1,modified_at&limit=1000",
        )
        return list(data.get("entries") or [])

    def ensure_folder(self, name: str, parent_id: str = "0") -> str:
        key = (parent_id, name)
        if key in self._folder_cache:
            return self._folder_cache[key]
        for entry in self.list_items(parent_id):
            if entry.get("type") == "folder" and entry.get("name") == name:
                fid = str(entry["id"])
                self._folder_cache[key] = fid
                return fid
        try:
            _, created = request_json(
                "POST",
                f"{self.base_url}/2.0/folders",
                {"name": name, "parent": {"id": parent_id}},
            )
            fid = str(created["id"])
        except HTTPError as exc:
            if exc.status != 409:
                raise
            conflicts = json.loads(exc.body).get("context_info", {}).get("conflicts", [])
            fid = str(conflicts[0]["id"])
        self._folder_cache[key] = fid
        return fid

    def ensure_layout(self, root_name: str = "Backstop") -> dict[str, str]:
        root_id = self.ensure_folder(root_name, "0")
        return {
            "root": root_id,
            "inbox": self.ensure_folder("Inbox", root_id),
            "proofs": self.ensure_folder("Proofs", root_id),
        }

    def download_file(self, file_id: str) -> bytes:
        _, payload = request_bytes("GET", f"{self.base_url}/2.0/files/{file_id}/content", timeout=180)
        return payload

    def upload_file(
        self,
        folder_id: str,
        name: str,
        data: bytes,
        content_type: str = "application/octet-stream",
        reuse_if_exists: bool = False,
    ) -> dict[str, Any]:
        boundary = uuid.uuid4().hex
        safe_name = name.replace("\\", "_").replace('"', "_").replace("\r", "").replace("\n", "")
        attrs = json.dumps({"name": name, "parent": {"id": folder_id}})
        # Box requires the multipart "attributes" part BEFORE the "file" part.
        body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="attributes"\r\n\r\n{attrs}\r\n'
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{safe_name}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8") + data + f"\r\n--{boundary}--\r\n".encode("utf-8")
        try:
            _, res = request_json(
                "POST",
                f"{self.base_url}/upload/files/content",
                body=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                timeout=180,
            )
            entry = (res.get("entries") or [{}])[0]
            return {"id": str(entry.get("id") or ""), "name": str(entry.get("name") or name), "reused": False}
        except HTTPError as exc:
            if exc.status != 409:
                raise
            if reuse_if_exists:
                conflicts = json.loads(exc.body).get("context_info", {}).get("conflicts", {})
                if isinstance(conflicts, list):
                    existing = conflicts[0]
                else:
                    existing = conflicts
                return {"id": str(existing.get("id") or ""), "name": str(existing.get("name") or name), "reused": True}
            stem, dot, ext = name.rpartition(".")
            unique_name = (
                f"{stem}-{uuid.uuid4().hex[:6]}{dot}{ext}"
                if stem
                else f"{name}-{uuid.uuid4().hex[:6]}"
            )
            return self.upload_file(folder_id, unique_name, data, content_type=content_type, reuse_if_exists=False)

    def check_append_only(self, file_id: str) -> dict[str, Any]:
        """Confirm gateway rejects DELETE so Box backups and proofs stay immutable."""
        try:
            status, _ = request_json("DELETE", f"{self.base_url}/2.0/files/{file_id}", timeout=30)
            return {"delete_status": status, "append_only_enforced": False}
        except HTTPError as exc:
            return {"delete_status": exc.status, "append_only_enforced": exc.status in (403, 405)}
