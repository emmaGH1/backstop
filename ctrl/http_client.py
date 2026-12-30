"""Minimal stdlib HTTP client for Sprites connector gateways and drill worker."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any, Mapping, Optional


class HTTPError(Exception):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"HTTP {status}: {body[:400]!r}")
        self.status = status
        self.body = body


def request_bytes(
    method: str,
    url: str,
    body: Optional[Any] = None,
    headers: Optional[Mapping[str, str]] = None,
    timeout: int = 90,
) -> tuple[int, bytes]:
    hdrs = dict(headers or {})
    data: Optional[bytes]
    if isinstance(body, (dict, list)):
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif isinstance(body, str):
        data = body.encode("utf-8")
    else:
        data = body
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise HTTPError(exc.code, err_body) from None


def request_json(
    method: str,
    url: str,
    body: Optional[Any] = None,
    headers: Optional[Mapping[str, str]] = None,
    timeout: int = 90,
) -> tuple[int, Any]:
    status, payload = request_bytes(method, url, body=body, headers=headers, timeout=timeout)
    if not payload:
        return status, {}
    return status, json.loads(payload.decode("utf-8"))
