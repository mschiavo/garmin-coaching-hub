from __future__ import annotations

import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import time
from types import SimpleNamespace

import pytest


BACKUP_SCRIPT = Path(__file__).parents[1] / "deploy" / "self-hosted" / "backup.sh"
SANITIZER = Path(__file__).parents[1] / "deploy" / "self-hosted" / "sanitize_log.py"
VERIFY_BACKUP = Path(__file__).parents[1] / "deploy" / "self-hosted" / "verify_backup.py"


FAKE_DOCKER = r'''#!/bin/sh
set -eu
case "$*" in
  *pg_dump*)
    case "${BACKUP_TEST_MODE:-ok}" in
      dump_fail) echo 'pg_dump synthetic failure' >&2; exit 23 ;;
      empty) exit 0 ;;
      corrupt) printf 'not-a-custom-format-dump\n' ;;
      *) printf 'PGDMP synthetic archive\n' ;;
    esac
    ;;
  *pg_restore*)
    input=$(cat)
    case "${BACKUP_TEST_MODE:-ok}" in
      corrupt|toc_fail) echo 'pg_restore synthetic TOC failure' >&2; exit 24 ;;
    esac
    case "$input" in PGDMP*) printf 'TOC synthetic entry\n' ;; *) exit 25 ;; esac
    ;;
  *) echo 'unexpected synthetic docker command' >&2; exit 26 ;;
esac
'''


def run_backup(tmp_path: Path, mode: str = "ok") -> subprocess.CompletedProcess[str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    docker = bin_dir / "docker"
    docker.write_text(FAKE_DOCKER, encoding="utf-8")
    docker.chmod(0o755)
    destination = tmp_path / "backups"
    destination.mkdir(exist_ok=True)
    env = os.environ | {
        "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"],
        "BACKUP_TEST_MODE": mode,
    }
    return subprocess.run(
        ["sh", str(BACKUP_SCRIPT), str(tmp_path / "stack"), str(destination)],
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )


def test_backup_stdout_is_only_the_published_path_and_manifest_is_valid(tmp_path: Path) -> None:
    result = run_backup(tmp_path)
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert len(lines) == 1
    published = Path(lines[0])
    assert published.is_dir()
    assert (published / "database.dump").read_bytes().startswith(b"PGDMP")
    assert (published / "SHA256SUMS").is_file()
    assert published.stat().st_mode & 0o777 == 0o700
    assert (published / "database.dump").stat().st_mode & 0o777 == 0o600
    assert (published / "SHA256SUMS").stat().st_mode & 0o777 == 0o600
    expected = hashlib.sha256((published / "database.dump").read_bytes()).hexdigest()
    assert (published / "SHA256SUMS").read_text().split()[0] == expected
    assert "OK" not in result.stdout


@pytest.mark.parametrize("mode", ["dump_fail", "empty", "corrupt", "toc_fail"])
def test_failed_or_incomplete_backup_is_not_published_and_old_backups_remain(
    tmp_path: Path, mode: str
) -> None:
    destination = tmp_path / "backups"
    destination.mkdir()
    existing = destination / "gch-existing"
    existing.mkdir()
    (existing / "database.dump").write_bytes(b"previous verified backup")
    (existing / "SHA256SUMS").write_text(
        hashlib.sha256((existing / "database.dump").read_bytes()).hexdigest()
        + "  database.dump\n",
        encoding="ascii",
    )

    result = run_backup(tmp_path, mode)

    assert result.returncode != 0
    assert existing.is_dir()
    assert (existing / "database.dump").read_bytes() == b"previous verified backup"
    assert not list(destination.glob("gch-20*"))
    assert not list(destination.glob(".gch-backup.*"))


def test_backup_uses_private_atomic_staging_and_keeps_stdout_machine_readable() -> None:
    source = BACKUP_SCRIPT.read_text(encoding="utf-8")
    assert 'mktemp -d "$destination/.gch-backup.XXXXXXXX"' in source
    assert 'mv "$folder" "$final"' in source
    assert 'sha256sum -c SHA256SUMS >/dev/null' in source
    assert "printf '%s\\n' \"$final\"" in source


def test_sanitized_backup_diagnostics_redact_dsns_passwords_tokens_and_jwts() -> None:
    spec = importlib.util.spec_from_file_location("gch_sanitize_log", SANITIZER)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    raw = (
        "connect postgresql://alice:secret@db.example.test/postgres failed; "
        "password=hunter2 token:abc123 Authorization: Bearer tok_123 "
        "eyJabcdefghijklmnop.abcdefghijklmnop.abcdefghijklm sb_secret_123456\n"
    )
    sanitized = module.sanitize(raw)
    for secret in ("alice:secret", "hunter2", "abc123", "tok_123", "sb_secret_123456", "eyJabcdefghijklmnop"):
        assert secret not in sanitized
    assert "<redacted-dsn>" in sanitized
    assert "password=<redacted>" in sanitized


def load_verifier():
    spec = importlib.util.spec_from_file_location("gch_verify_backup", VERIFY_BACKUP)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_backup(path: Path, content: bytes = b"synthetic PostgreSQL custom archive") -> Path:
    path.mkdir()
    (path / "database.dump").write_bytes(content)
    (path / "SHA256SUMS").write_text(
        hashlib.sha256(content).hexdigest() + "  database.dump\n", encoding="ascii"
    )
    return path


def test_verifier_accepts_only_complete_checksum_and_toc_valid_backup(tmp_path: Path) -> None:
    module = load_verifier()
    backup = make_backup(tmp_path / "gch-20261207T090000Z-a1b2")
    calls = []

    def good_toc(command, **kwargs):
        calls.append(command)
        assert kwargs["stdin"].read().startswith(b"synthetic PostgreSQL")
        return SimpleNamespace(returncode=0, stdout=b"; Archive created at\n1; 0 0 TABLE public synthetic\n", stderr=b"")

    passed, evidence = module.verify_backup(backup, "synthetic-postgres", good_toc)
    assert passed
    assert "dump_bytes=" in evidence and "checksum=pass toc=pass toc_entries=1" in evidence
    assert calls == [["docker", "exec", "-i", "synthetic-postgres", "pg_restore", "--list"]]


def test_reuse_search_only_accepts_newer_complete_backup_and_skips_partial(tmp_path: Path) -> None:
    module = load_verifier()
    root = tmp_path / "backups"
    root.mkdir()
    marker = tmp_path / "previous-failure.txt"
    marker.write_text("backup gate failed", encoding="utf-8")
    now = time.time()
    two_days_ago = now - 2 * 24 * 60 * 60
    os.utime(marker, (two_days_ago, two_days_ago))
    old = make_backup(root / "gch-old")
    os.utime(old, (marker.stat().st_mtime - 20, marker.stat().st_mtime - 20))
    stale = make_backup(root / "gch-stale-after-marker")
    stale_time = now - 25 * 60 * 60
    os.utime(stale, (stale_time, stale_time))
    valid = make_backup(root / "gch-new-valid")
    os.utime(valid, (now - 10, now - 10))
    partial = root / "gch-new-partial"
    partial.mkdir()
    (partial / "database.dump").write_bytes(b"incomplete")
    os.utime(partial, (now - 5, now - 5))
    toc_calls = []

    def good_toc(command, **kwargs):
        toc_calls.append(command)
        return SimpleNamespace(returncode=0, stdout=b"valid TOC\n", stderr=b"")

    selected, evidence = module.find_backup_after(root, marker, "synthetic-postgres", good_toc)
    assert selected == valid
    assert "checksum=pass toc=pass toc_entries=1" in evidence
    assert len(toc_calls) == 1


@pytest.mark.parametrize("kind", ["missing", "partial", "corrupt", "bad_manifest", "toc_failure", "empty_toc"])
def test_verifier_rejects_missing_partial_corrupt_or_unreadable_backups(tmp_path: Path, kind: str) -> None:
    module = load_verifier()
    backup = tmp_path / "gch-20261207T090000Z-a1b2"
    toc_called = False

    def toc(*args, **kwargs):
        nonlocal toc_called
        toc_called = True
        if kind == "toc_failure":
            return SimpleNamespace(returncode=1, stdout=b"", stderr=b"sensitive connection detail")
        if kind == "empty_toc":
            return SimpleNamespace(returncode=0, stdout=b"; Archive created at\n; TOC Entries: 0\n", stderr=b"")
        return SimpleNamespace(returncode=0, stdout=b"valid TOC\n", stderr=b"")

    if kind != "missing":
        make_backup(backup)
    if kind == "partial":
        (backup / "SHA256SUMS").unlink()
    elif kind == "corrupt":
        (backup / "database.dump").write_bytes(b"corrupted archive")
    elif kind == "bad_manifest":
        (backup / "SHA256SUMS").write_text("0" * 64 + "  database.dump\n", encoding="ascii")

    passed, evidence = module.verify_backup(backup, "synthetic-postgres", toc)
    assert not passed
    assert "sensitive connection detail" not in evidence
    assert toc_called is (kind in {"toc_failure", "empty_toc"})


@pytest.mark.skipif(os.name == "nt" or shutil.which("flock") is None, reason="Linux flock semantics")
def test_nonblocking_shared_job_lock_refuses_a_second_job(tmp_path: Path) -> None:
    lock = tmp_path / "job.lock"
    marker = tmp_path / "backup-started"
    holder = subprocess.Popen(["flock", str(lock), "sleep", "2"])
    try:
        subprocess.run(["sleep", "0.1"], check=True)
        blocked = subprocess.run(
            ["flock", "-n", str(lock), "sh", "-c", "touch " + str(marker)], check=False
        )
        assert blocked.returncode != 0
        assert not marker.exists()
    finally:
        holder.wait(timeout=5)
    released = subprocess.run(["flock", "-n", str(lock), "true"], check=False)
    assert released.returncode == 0
