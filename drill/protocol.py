"""Shared wire constants and helpers for the isolated Backstop drill worker."""
from __future__ import annotations

import json
import os
from typing import Mapping, Optional

DRILL_KEY_HEADER = "X-Backstop-Drill-Key"
MAX_ARCHIVE_BYTES = 25 * 1024 * 1024
MAX_UNPACKED_FILES = 500
MAX_UNPACKED_BYTES = 50 * 1024 * 1024
MAX_SCRIPT_TIMEOUT_S = 10
MAX_OUTPUT_CHARS = 8000

FORBIDDEN_ENV_KEYS = (
    "BOX_TOKEN",
    "BOX_ACCESS_TOKEN",
    "BOX_CLIENT_SECRET",
    "PINECONE_API_KEY",
    "META_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "FLY_API_TOKEN",
    "SPRITE_TOKEN",
)


def audit_env_secrets(env: Optional[Mapping[str, str]] = None) -> list[str]:
    """Return names of any forbidden provider/platform secrets present in env."""
    target = os.environ if env is None else env
    return [key for key in FORBIDDEN_ENV_KEYS if target.get(key)]


def extract_backstop_json(stdout: str) -> Optional[dict]:
    """Parse either whole-stdout JSON or the last line starting with BACKSTOP_JSON:."""
    text = (stdout or "").strip()
    if not text:
        return None
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if stripped.startswith("BACKSTOP_JSON:"):
            raw = stripped[len("BACKSTOP_JSON:") :].strip()
            try:
                parsed = json.loads(raw)
                return parsed if isinstance(parsed, dict) else None
            except json.JSONDecodeError:
                continue
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        return None
