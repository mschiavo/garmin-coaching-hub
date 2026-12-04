"""Package an existing private PC stack and its verified dump for a private NAS.

The resulting archive contains credentials and Garmin data. Keep it outside Git.
"""

import argparse
import hashlib
import ipaddress
import io
from pathlib import Path
import tarfile
from urllib.parse import urlparse


REPO = Path(__file__).resolve().parents[2]
OPERATIONAL_SCRIPTS = ("smoke.py", "backup.sh", "run-writer.sh", "nas-jobs.sh")


URL_FIELDS = {
    "SUPABASE_PUBLIC_URL": lambda url: url,
    "API_EXTERNAL_URL": lambda url: url + "/auth/v1",
    "SITE_URL": lambda url: url,
    "VITE_SUPABASE_URL": lambda url: url,
}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack", type=Path, required=True)
    parser.add_argument("--backup", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--public-url", required=True)
    parser.add_argument("--bind", required=True)
    parser.add_argument("--inventory", required=True,
                        help="Pipe-separated Auth, allowlist, activity and metric counts")
    args = parser.parse_args()
    endpoint = urlparse(args.public_url)
    try:
        private_ip = ipaddress.ip_address(endpoint.hostname or "").is_private
    except ValueError:
        private_ip = False
    if endpoint.scheme != "http" or endpoint.port != 8782 or not private_ip or endpoint.path:
        raise SystemExit("Expected a private HTTP LAN IP on port 8782")
    if args.bind != endpoint.netloc:
        raise SystemExit("Bind must match the LAN IP and port")
    if len(args.inventory.split("|")) != 4 or not all(
        item.isdigit() for item in args.inventory.split("|")
    ):
        raise SystemExit("Invalid inventory")
    stack = args.stack.resolve(strict=True)
    backup = args.backup.resolve(strict=True)
    for name in ("compose.yaml", ".env", "bootstrap.env", "writer.env", "garmin.env",
                 "owner-login.env"):
        if not (stack / name).is_file():
            raise SystemExit(f"Missing stack file: {name}")
    dump = backup / "database.dump"
    manifest = backup / "SHA256SUMS"
    if not dump.is_file() or not manifest.is_file():
        raise SystemExit("Missing verified backup")
    if manifest.read_text(encoding="ascii").strip().split()[0].lower() != sha256(dump):
        raise SystemExit("Backup checksum mismatch")
    env_lines = []
    changed = set()
    for line in (stack / ".env").read_text(encoding="utf-8").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            if key in URL_FIELDS:
                value = URL_FIELDS[key](args.public_url)
                changed.add(key)
            elif key == "GCH_WEB_BIND":
                value = args.bind
                changed.add(key)
            line = f"{key}={value}"
        env_lines.append(line)
    if changed != set(URL_FIELDS) | {"GCH_WEB_BIND"}:
        raise SystemExit("Incomplete deployment URL configuration")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if args.output.exists() or Path(str(args.output) + ".sha256").exists():
        raise SystemExit("Refusing to overwrite transfer archive")

    with tarfile.open(args.output, "w:gz") as archive:
        for path in sorted(stack.rglob("*")):
            if path.is_symlink():
                raise SystemExit("Unexpected symlink in private stack")
            if not path.is_file():
                continue
            name = "stack/" + path.relative_to(stack).as_posix()
            if name == "stack/.env":
                data = ("\n".join(env_lines) + "\n").encode("utf-8")
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o600
                archive.addfile(entry, io.BytesIO(data))
            else:
                archive.add(path, arcname=name, recursive=False)
        for name in OPERATIONAL_SCRIPTS:
            archive.add(REPO / "deploy" / "self-hosted" / name,
                        arcname="stack/source/deploy/self-hosted/" + name,
                        recursive=False)
        archive.add(dump, arcname="backup/database.dump", recursive=False)
        archive.add(manifest, arcname="backup/SHA256SUMS", recursive=False)
        data = (args.inventory + "\n").encode("ascii")
        entry = tarfile.TarInfo("backup/expected-inventory.txt")
        entry.size = len(data)
        entry.mode = 0o600
        archive.addfile(entry, io.BytesIO(data))

    Path(str(args.output) + ".sha256").write_text(
        f"{sha256(args.output)}  {args.output.name}\n", encoding="ascii"
    )
    print("Private transfer archive and SHA-256 manifest prepared")


if __name__ == "__main__":
    main()
