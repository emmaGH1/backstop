"""Auto-discovery for Fly Sprites connector gateway URLs (zero raw secrets)."""
from __future__ import annotations

import os
from typing import Any

from .http_client import request_json

_GATEWAY_LIST_URLS = (
    "https://api.sprites.dev/v1/gateway/list",
    "http://sprite.internal/v1/gateway/list",
)


def discover_connectors() -> dict[str, dict[str, Any]]:
    """Return connected providers keyed by lowercase provider slug."""
    found: dict[str, dict[str, Any]] = {}
    for list_url in _GATEWAY_LIST_URLS:
        try:
            _, data = request_json("GET", list_url, timeout=15)
        except Exception:
            continue
        connections = data.get("connections") if isinstance(data, dict) else None
        if not isinstance(connections, list):
            continue
        for conn in connections:
            if not isinstance(conn, dict):
                continue
            provider = str(conn.get("provider") or "").strip().lower()
            base_url = str(conn.get("gateway_base_url") or "").strip().rstrip("/")
            if provider and base_url and provider not in found:
                found[provider] = {
                    "id": str(conn.get("id") or ""),
                    "provider": provider,
                    "display_name": str(conn.get("display_name") or provider),
                    "gateway_base_url": base_url,
                    "access_policy": conn.get("access_policy") or {},
                    "source": list_url,
                }
        if found:
            break

    overrides = (
        ("box", "BACKSTOP_BOX_URL"),
        ("pinecone", "BACKSTOP_PINECONE_URL"),
        ("meta", "BACKSTOP_LLM_URL"),
    )
    for provider, env_name in overrides:
        val = os.environ.get(env_name, "").strip().rstrip("/")
        if val:
            found[provider] = {
                "id": f"env-{provider}",
                "provider": provider,
                "display_name": provider,
                "gateway_base_url": val,
                "access_policy": {},
                "source": f"env:{env_name}",
            }
    return found
