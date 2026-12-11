"""Prepare a private V4.3 deployment directory from the official Supabase Compose."""
import argparse
import base64
import hashlib
import hmac
import json
import secrets
from pathlib import Path
import shutil
import urllib.request

import yaml

REVISION = "d65dacdb74d173f73839c98c09d74ddcc88a6502"
REPO = Path(__file__).resolve().parents[2]
UPSTREAM = f"https://raw.githubusercontent.com/supabase/supabase/{REVISION}/docker/"
SERVICES = ("db", "auth", "rest", "api-gw")


def fetch(path):
    with urllib.request.urlopen(UPSTREAM + path, timeout=30) as response:
        return response.read()


def token(secret, role):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")
    body = encode(b'{"alg":"HS256","typ":"JWT"}') + b"." + encode(
        json.dumps({"role": role, "iss": "supabase"}).encode()
    )
    return (body + b"." + encode(hmac.digest(secret.encode(), body, hashlib.sha256))).decode()


def write_env(path, fields):
    path.touch(mode=0o600, exist_ok=False)
    path.write_text("".join(f"{key}={value}\n" for key, value in fields.items()), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--public-url", default="http://127.0.0.1:8782")
    parser.add_argument("--bind", default="127.0.0.1:8782")
    args = parser.parse_args()
    root = args.directory
    root.mkdir(mode=0o700)
    compose = yaml.safe_load(fetch("docker-compose.yml"))
    services = {name: compose["services"][name] for name in SERVICES}
    # Match the specialist GitHub gate: PostgREST 16.6 maps SQLSTATE class 40 to RPC errors.
    services["rest"]["image"] = "public.ecr.aws/supabase/postgrest:v16.6"
    for service in services.values():
        service.pop("container_name", None)
        service.pop("ports", None)
        if set(service.get("depends_on", {})) - set(SERVICES):
            raise SystemExit("Unexpected upstream dependency")
        for mount in service.get("volumes", []):
            source = mount.split(":", 1)[0]
            if source.startswith("./") and source != "./volumes/db/data":
                path = root / source
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(fetch(source[2:]))
    services["db"]["volumes"] = [mount if not mount.startswith("./volumes/db/data:")
                                 else "db-data:/var/lib/postgresql/data"
                                 for mount in services["db"]["volumes"]]
    services["db"]["volumes"].append("db-ca:/etc/gch-ca")
    services["db"]["build"] = {"context": "./source", "dockerfile": "deploy/self-hosted/db.Dockerfile",
                               "args": {"BASE_IMAGE": services["db"].pop("image")}}
    services["api-gw"]["command"] = ["--concurrency", "2"]

    password = secrets.token_hex(32)
    jwt = secrets.token_hex(32)
    writer_password = secrets.token_hex(32)
    owner_password = secrets.token_urlsafe(27)
    anon, service = token(jwt, "anon"), token(jwt, "service_role")
    env = dict(line.split("=", 1) for line in fetch(".env.example").decode().splitlines()
               if line and not line.startswith(("#", " ")) and "=" in line)
    env.update(POSTGRES_PASSWORD=password, JWT_SECRET=jwt, ANON_KEY=anon, SERVICE_ROLE_KEY=service,
               DASHBOARD_PASSWORD=secrets.token_hex(24), SUPABASE_PUBLIC_URL=args.public_url,
               API_EXTERNAL_URL=args.public_url + "/auth/v1", SITE_URL=args.public_url,
               DISABLE_SIGNUP="true", ENABLE_EMAIL_SIGNUP="true", ENABLE_ANONYMOUS_USERS="false",
               ENABLE_PHONE_SIGNUP="false", VITE_SUPABASE_URL=args.public_url,
               VITE_SUPABASE_PUBLISHABLE_KEY=anon, GCH_WEB_BIND=args.bind)
    referenced = set()
    import re
    for name in re.findall(r"\$\{([A-Z][A-Z_0-9]+)", json.dumps(services)):
        referenced.add(name)
    fields = referenced | {"VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY", "GCH_WEB_BIND"}
    write_env(root / ".env", {k: env[k] for k in sorted(fields) if k in env})
    write_env(root / "writer.env", {
        "SUPABASE_DATABASE_URL": "postgresql://gch_writer:" + writer_password +
            "@db:5432/postgres?sslmode=verify-full&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt",
        "GARMIN_TIMEZONE": "Europe/Rome",
    })
    write_env(root / "bootstrap.env", {"GCH_OWNER_EMAIL": "owner@example.com",
                                       "GCH_OWNER_PASSWORD": owner_password, "GCH_SERVICE_ROLE_KEY": service,
                                       "GCH_WRITER_PASSWORD": writer_password, "GCH_DB_PASSWORD": password})
    write_env(root / "owner-login.env", {"GCH_OWNER_EMAIL": "owner@example.com",
                                         "GCH_OWNER_PASSWORD": owner_password})

    services["web"] = {"build": {"context": "./source", "dockerfile": "deploy/self-hosted/web.Dockerfile",
                                "args": {"VITE_SUPABASE_URL": "${VITE_SUPABASE_URL}",
                                         "VITE_SUPABASE_PUBLISHABLE_KEY": "${VITE_SUPABASE_PUBLISHABLE_KEY}"}},
                       "ports": ["${GCH_WEB_BIND}:8080"], "restart": "unless-stopped",
                       "depends_on": ["api-gw"]}
    image = {"context": "./source", "dockerfile": "deploy/self-hosted/writer.Dockerfile"}
    services["writer"] = {"build": image, "env_file": ["writer.env", "garmin.env"],
                          "volumes": ["db-ca:/etc/gch-ca:ro"], "profiles": ["jobs"],
                          "depends_on": ["db"], "command": ["python", "sync_garmin.py"], "init": True}
    services["bootstrap"] = {"build": image, "env_file": ["bootstrap.env"],
                              "volumes": ["db-ca:/etc/gch-ca:ro"], "profiles": ["setup"],
                              "environment": {"PYTHONPATH": "/app"},
                             "depends_on": ["db", "auth"], "command": ["python", "deploy/self-hosted/bootstrap.py"]}
    (root / "compose.yaml").write_text(yaml.safe_dump({"name": "garmin-v43", "services": services,
                                                   "volumes": {"db-config": {}, "db-data": {}, "db-ca": {}}}, sort_keys=False), encoding="utf-8")
    (root / "garmin.env").touch(mode=0o600)
    shutil.copy2(REPO / "deploy/self-hosted/Configure-GarminKey.ps1", root)
    source = root / "source"
    source.mkdir()
    for name in ("dashboard", "deploy", "supabase"):
        shutil.copytree(REPO / name, source / name, ignore=shutil.ignore_patterns(
            "node_modules", "dist", "test-results", ".env*", "__pycache__"))
    for name in ("requirements.txt", "sync_garmin.py", "import_garmin_history.py", "garmin_coverage.py"):
        shutil.copy2(REPO / name, source / name)


if __name__ == "__main__":
    main()
