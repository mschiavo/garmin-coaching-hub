"""Write a small sanitized job log and preserve its exact process exit code."""

import argparse
import os
from pathlib import Path
import re
import tempfile


USEFUL = re.compile(
    r"(?i)^(?:.*\b(?:error|fatal|failed|denied|invalid|tls|ssl|dns|timeout|"
    r"refused|unauthorized|authentication|committed|sync complete|no new records)\b.*|"
    r".*\b(?:activities|metric days)\s*[:=]\s*\d+\s*$)"
)
REDACTIONS = (
    (re.compile(r"(?i)\b(?:postgres(?:ql)?|https?)://[^\s'\"]+"), "[URL REDACTED]"),
    (re.compile(r"\bGCDC_[A-Za-z0-9_-]+"), "[GARMIN KEY REDACTED]"),
    (re.compile(r"(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+"), r"\1\2[REDACTED]"),
    (re.compile(r"\b[A-Z][a-z]+\s+[A-Z][a-z]+\b"), "[PERSON REDACTED]"),
)
SENSITIVE = re.compile(
    r"(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)"
)


def sanitize(source: Path, destination: Path, name: str, exit_code: int) -> None:
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".job-log-", dir=destination.parent, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            output.write(f"job={name} exit={exit_code}\n")
            try:
                lines = source.open(encoding="utf-8", errors="replace")
            except OSError:
                output.write("diagnostic=raw-log-unavailable\n")
            else:
                with lines:
                    for line in lines:
                        if not USEFUL.search(line):
                            continue
                        if SENSITIVE.search(line):
                            output.write("[SENSITIVE LINE SUPPRESSED]\n")
                            continue
                        for pattern, replacement in REDACTIONS:
                            line = pattern.sub(replacement, line)
                        output.write(line[:300])
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("name")
    parser.add_argument("exit_code", type=int)
    args = parser.parse_args()
    sanitize(args.source, args.destination, args.name, args.exit_code)


if __name__ == "__main__":
    main()
