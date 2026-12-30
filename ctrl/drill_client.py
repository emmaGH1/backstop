"""HTTP client for the isolated, egress-locked `backstop-drill` Sprite worker."""
from __future__ import annotations

import base64
import time
from typing import Any

from drill.protocol import DRILL_KEY_HEADER

from .http_client import request_json


class DrillClient:
    def __init__(self, base_url: str, drill_key: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.drill_key = drill_key

    def _headers(self) -> dict[str, str]:
        return {DRILL_KEY_HEADER: self.drill_key}

    def health(self, timeout: int = 15) -> dict[str, Any]:
        _, res = request_json("GET", f"{self.base_url}/health", timeout=timeout)
        return dict(res)

    def unpack(self, job_id: str, archive_name: str, archive_bytes: bytes) -> dict[str, Any]:
        _, res = request_json(
            "POST",
            f"{self.base_url}/unpack",
            {
                "job_id": job_id,
                "archive_name": archive_name,
                "archive_b64": base64.b64encode(archive_bytes).decode("ascii"),
            },
            headers=self._headers(),
            timeout=120,
        )
        return dict(res)

    def run_script(self, job_id: str, script: str, timeout_s: int = 8) -> dict[str, Any]:
        _, res = request_json(
            "POST",
            f"{self.base_url}/run_script",
            {"job_id": job_id, "script": script, "timeout_s": timeout_s},
            headers=self._headers(),
            timeout=max(20, timeout_s + 15),
        )
        return dict(res)

    def reset(
        self,
        use_checkpoint: bool = False,
        checkpoint_id: str = "",
        wait_ready_s: int = 45,
    ) -> dict[str, Any]:
        t0 = time.monotonic()
        pre_boot_id = None
        if use_checkpoint:
            try:
                pre_boot_id = self.health(timeout=8).get("boot_id")
            except Exception:
                pre_boot_id = None
        _, res = request_json(
            "POST",
            f"{self.base_url}/reset",
            {"use_checkpoint": use_checkpoint, "checkpoint_id": checkpoint_id},
            headers=self._headers(),
            timeout=30,
        )
        result = dict(res)
        if result.get("mode") == "checkpoint_restore":
            time.sleep(4.0)
            deadline = time.monotonic() + wait_ready_s
            recovered = False
            saw_reboot = False
            while time.monotonic() < deadline:
                try:
                    h = self.health(timeout=6)
                    if h.get("ok"):
                        new_boot_id = h.get("boot_id")
                        if pre_boot_id and new_boot_id and new_boot_id == pre_boot_id:
                            # Pre-restart worker answered before async restore restarted the Sprite.
                            time.sleep(1.5)
                            continue
                        saw_reboot = bool(pre_boot_id and new_boot_id and new_boot_id != pre_boot_id)
                        recovered = True
                        result["boot_id_after"] = new_boot_id
                        break
                except Exception:
                    pass
                time.sleep(1.5)
            result["boot_id_before"] = pre_boot_id
            result["saw_reboot"] = saw_reboot
            result["recovered"] = recovered
            result["restore_wait_ms"] = round((time.monotonic() - t0) * 1000)
        return result
