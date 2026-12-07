"""Verify a published PostgreSQL backup without restoring or modifying a database."""

from __future__ import annotations

import hashlib
from pathlib import Path
import stat
import subprocess
import sys
import time
from typing import Callable, List, Optional, Tuple


def verify_backup(
    directory: Path, container: str, run: Callable = subprocess.run
) -> Tuple[bool, str]:
    try:
        directory_mode = directory.lstat().st_mode
    except OSError:
        return False, "backup directory missing"
    if not directory.name.startswith("gch-") or not stat.S_ISDIR(directory_mode):
        return False, "backup directory missing or not published"
    dump = directory / "database.dump"
    manifest = directory / "SHA256SUMS"
    if not dump.is_file() or not manifest.is_file():
        return False, "backup dump or manifest missing"
    if not stat.S_ISREG(dump.lstat().st_mode) or not stat.S_ISREG(manifest.lstat().st_mode):
        return False, "backup dump or manifest is not a regular file"
    size = dump.stat().st_size
    if size <= 0:
        return False, "backup dump is empty"
    try:
        rows = manifest.read_text(encoding="ascii").splitlines()
    except (OSError, UnicodeError):
        return False, "backup manifest unreadable"
    if len(rows) != 1:
        return False, "backup manifest must contain exactly one entry"
    fields = rows[0].split()
    if len(fields) != 2 or fields[1] != "database.dump" or len(fields[0]) != 64:
        return False, "backup manifest entry invalid"
    try:
        int(fields[0], 16)
    except ValueError:
        return False, "backup manifest digest invalid"
    digest = hashlib.sha256()
    try:
        with dump.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
    except OSError:
        return False, "backup dump unreadable"
    if digest.hexdigest() != fields[0].lower():
        return False, "backup checksum mismatch"
    try:
        with dump.open("rb") as stream:
            result = run(
                ["docker", "exec", "-i", container, "pg_restore", "--list"],
                stdin=stream,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
    except OSError:
        return False, "Docker or pg_restore unavailable"
    toc_entries = sum(
        1 for line in result.stdout.splitlines()
        if line.strip() and not line.lstrip().startswith(b";")
    )
    if result.returncode != 0 or toc_entries == 0:
        return False, f"PostgreSQL TOC validation failed (exit={result.returncode})"
    return True, f"backup_path={directory} dump_bytes={size} checksum=pass toc=pass toc_entries={toc_entries}"


def find_backup_after(
    root: Path, marker: Path, container: str, run: Callable = subprocess.run
) -> Tuple[Optional[Path], str]:
    try:
        marker_time = marker.stat().st_mtime
    except OSError:
        return None, "previous backup-gate marker unavailable"
    candidates = sorted(
        (
            path
            for path in root.glob("gch-*")
            if path.is_dir()
            and path.stat().st_mtime > marker_time
            and path.stat().st_mtime >= time.time() - 24 * 60 * 60
        ),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    last_reason = "no complete backup newer than the previous backup gate"
    for candidate in candidates:
        passed, evidence = verify_backup(candidate, container, run)
        if passed:
            return candidate, evidence
        last_reason = f"newer backup candidate rejected: {evidence}"
    return None, last_reason


def main(argv: List[str]) -> int:
    if len(argv) == 5 and argv[1] == "find-after":
        directory, evidence = find_backup_after(Path(argv[2]), Path(argv[3]), argv[4])
        print(evidence)
        if directory is not None:
            print(f"backup_path={directory}")
            return 0
        return 1
    if len(argv) == 4 and argv[1] == "verify":
        passed, evidence = verify_backup(Path(argv[2]), argv[3])
        print(evidence)
        return 0 if passed else 1
    print("usage: verify_backup.py verify BACKUP_DIRECTORY POSTGRES_CONTAINER | find-after BACKUP_ROOT MARKER_FILE POSTGRES_CONTAINER", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
