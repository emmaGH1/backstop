"""Meta Muse OpenAI-compatible client via Fly Sprites gateway.

Note from Hour-0 Reality Probe (2026-12-30): Meta Muse models spend reasoning_tokens
out of max_tokens, so max_tokens < 256 can return empty content. Default to >= 1536.
"""
from __future__ import annotations

import time
from typing import Any, Optional

from .http_client import request_json


class MetaLLMClient:
    def __init__(
        self,
        base_url: str,
        model: str = "muse-ember-1.1",
        fallback_model: str = "muse-spark-1.3",
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.fallback_model = fallback_model

    def chat(
        self,
        system_prompt: str,
        user_prompt: str,
        max_tokens: int = 3072,
        model: Optional[str] = None,
    ) -> dict[str, Any]:
        chosen = model or self.model
        budget = max(2048, int(max_tokens))
        t0 = time.monotonic()

        def _call(token_limit: int, target_model: str) -> tuple[str, str, dict[str, Any], str]:
            _, res = request_json(
                "POST",
                f"{self.base_url}/v1/chat/completions",
                {
                    "model": target_model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    "max_tokens": token_limit,
                    "reasoning_effort": "low",
                    "temperature": 0,
                },
                timeout=90,
            )
            choice = (res.get("choices") or [{}])[0]
            msg = choice.get("message") or {}
            content = str(msg.get("content") or "").strip()
            finish = str(choice.get("finish_reason") or "")
            usage = dict(res.get("usage") or {})
            return content, finish, usage, str(res.get("model") or target_model)

        content, finish, usage, actual_model = _call(budget, chosen)
        if not content and finish == "length":
            content, finish, usage, actual_model = _call(max(budget, 4096), chosen)
        if not content and self.fallback_model and chosen != self.fallback_model:
            content, finish, usage, actual_model = _call(max(budget, 4096), self.fallback_model)

        return {
            "content": content,
            "model": actual_model,
            "finish_reason": finish,
            "usage": usage,
            "latency_ms": round((time.monotonic() - t0) * 1000),
        }
