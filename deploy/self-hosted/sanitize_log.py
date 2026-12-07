"""Sanitize infrastructure command output before it is retained in a release log."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Sequence


_REDACTIONS = (
    (re.compile(r"(?i)\bpostgres(?:ql)?://[^\s\"'<>]+"), "<redacted-dsn>"),
    (
        re.compile(
            r"(?i)\b(password|passwd|token|secret|api[_-]?key)\b(\s*[=:]\s*)"
            r"(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)"
        ),
        r"\1\2<redacted>",
    ),
    (re.compile(r"(?i)\b(authorization\s*[:=]\s*bearer\s+)[^\s,;]+"), r"\1<redacted>"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b"), "<redacted-jwt>"),
    (re.compile(r"\bsb_secret_[A-Za-z0-9_-]+\b"), "<redacted-secret-key>"),
)


def sanitize(text: str) -> str:
    for pattern, replacement in _REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def main(argv: Sequence[str]) -> int:
    if len(argv) != 3:
        print("usage: sanitize_log.py INPUT OUTPUT", file=sys.stderr)
        return 2
    source, destination = map(Path, argv[1:])
    destination.write_text(sanitize(source.read_text(encoding="utf-8", errors="replace")), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
