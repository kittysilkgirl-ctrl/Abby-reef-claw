#!/usr/bin/env python3
"""Deterministic secret redactor for Abby Reef configuration snapshots (D-057).

Converts live .env files, systemd Environment= drop-ins, Caddyfiles, and
openclaw.json into safe repository templates with zero secret values.
"""
from __future__ import annotations

import json
import re
from typing import Any

SENSITIVE_KEY_RE = re.compile(
    r"(TOKEN|KEY|PASS|PASSWORD|SECRET|AUTH|CREDENTIAL|BEARER|COOKIE|PRIVATE)",
    re.IGNORECASE,
)

INLINE_SECRET_PATTERNS = [
    re.compile(r"AIza[0-9A-Za-z_-]{25,}"),
    re.compile(r"xai-[0-9A-Za-z_-]{16,}"),
    re.compile(r"sk-[0-9A-Za-z_-]{16,}"),
    re.compile(r"tskey-[0-9A-Za-z_-]{12,}"),
    re.compile(r"gh[pousr]_[0-9A-Za-z]{20,}"),
]

PLACEHOLDER = "<REDACTED_SET_ON_VM>"


def redact_inline_tokens(text: str) -> str:
    out = text
    for pat in INLINE_SECRET_PATTERNS:
        out = pat.sub(PLACEHOLDER, out)
    return out


def redact_env_text(raw_text: str) -> str:
    """Keep variable names and non-secret ports/URLs; scrub every secret value."""
    lines_out: list[str] = []
    env_re = re.compile(r"^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$")
    for raw_line in raw_text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            lines_out.append(redact_inline_tokens(raw_line))
            continue
        m = env_re.match(raw_line)
        if not m:
            lines_out.append(redact_inline_tokens(raw_line))
            continue
        prefix, key, eq, val = m.groups()
        if SENSITIVE_KEY_RE.search(key):
            lines_out.append(f"{prefix}{key}{eq}{PLACEHOLDER}")
        else:
            clean_val = redact_inline_tokens(val)
            # Redact URL user:pass@host credentials if present
            clean_val = re.sub(r"(https?://[^/\s:@]+:)([^@\s]+)(@)", rf"\1{PLACEHOLDER}\3", clean_val)
            lines_out.append(f"{prefix}{key}{eq}{clean_val}")
    return "\n".join(lines_out) + ("\n" if raw_text.endswith("\n") or lines_out else "")


def redact_systemd_text(raw_text: str) -> str:
    """Redact Environment=\"KEY=VAL\" lines inside systemd unit/drop-in files."""
    lines_out: list[str] = []
    sysd_env_re = re.compile(r'^(\s*Environment\s*=\s*"?)([A-Za-z_][A-Za-z0-9_]*)(=)([^"]*)("?\s*)$')
    for raw_line in raw_text.splitlines():
        m = sysd_env_re.match(raw_line)
        if m:
            p1, key, eq, val, p5 = m.groups()
            if SENSITIVE_KEY_RE.search(key):
                lines_out.append(f"{p1}{key}{eq}{PLACEHOLDER}{p5}")
            else:
                lines_out.append(f"{p1}{key}{eq}{redact_inline_tokens(val)}{p5}")
        else:
            lines_out.append(redact_inline_tokens(raw_line))
    return "\n".join(lines_out) + "\n"


def _redact_json_node(node: Any, parent_key: str = "") -> Any:
    if isinstance(node, dict):
        return {k: _redact_json_node(v, str(k)) for k, v in node.items()}
    if isinstance(node, list):
        return [_redact_json_node(item, parent_key) for item in node]
    if isinstance(node, str):
        if parent_key and SENSITIVE_KEY_RE.search(parent_key):
            return PLACEHOLDER if node else ""
        red = redact_inline_tokens(node)
        red = re.sub(r"(https?://[^/\s:@]+:)([^@\s]+)(@)", rf"\1{PLACEHOLDER}\3", red)
        return red
    return node


def redact_json_text(raw_text: str) -> str:
    data = json.loads(raw_text)
    sanitized = _redact_json_node(data)
    return json.dumps(sanitized, indent=2, sort_keys=True) + "\n"
