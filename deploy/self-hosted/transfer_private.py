"""Transfer a private release archive over host-key-verified SSH without logging it."""

import argparse
import hashlib
from pathlib import Path
import re
import subprocess


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("host", help="SSH destination with an established host key")
    parser.add_argument("--remote-name", default="payload.tar.gz")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9.-]*", args.remote_name):
        raise SystemExit("Invalid private remote filename")
    remote_path = "~/.gch-v43-deploy/" + args.remote_name
    archive = args.archive.resolve(strict=True)
    expected = sha256(archive)
    base = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", args.host]
    command = "umask 077; mkdir -p ~/.gch-v43-deploy && chmod 700 ~/.gch-v43-deploy && cat > " + remote_path
    process = subprocess.Popen(base + [command], stdin=subprocess.PIPE,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            process.stdin.write(chunk)
    process.stdin.close()
    error = process.stderr.read()
    if process.wait() != 0:
        raise SystemExit("SSH transfer failed: " + error.decode("utf-8", "replace").strip())
    remote = subprocess.run(base + ["sha256sum " + remote_path], capture_output=True,
                            text=True, check=True).stdout.split()[0]
    if remote != expected:
        raise SystemExit("Remote archive checksum mismatch")
    print("Private SSH transfer and remote SHA-256 verified")


if __name__ == "__main__":
    main()
