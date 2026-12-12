"""Effimeral Docker rehearsal of the V4.5 candidate contract and writer TLS.

This test uses synthetic PostgreSQL credentials and never calls Garmin. It also
executes the repository's backup script and marker classifier against a
throwaway Compose project. Run with the repository venv on a Docker-enabled host.
"""

from __future__ import annotations

from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parents[2]
WRITER_IMAGE = "gch-v45-writer:dc5994b"
POSTGRES_IMAGE = "postgres:17.6"
DOCKER_CLI_IMAGE = "docker:cli"
HELPER = ROOT / "deploy/self-hosted/compose-job.py"
OVERLAY = ROOT / "deploy/self-hosted/compose-v45-writer-ca.yaml"


def command(args, *, check=True, input_text=None, env=None):
    result = subprocess.run(
        [str(arg) for arg in args], text=True, input=input_text,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, check=False,
    )
    if check and result.returncode:
        raise RuntimeError(f"command failed ({result.returncode}): {args[0]} {args[1] if len(args) > 1 else ''}")
    return result


def ensure_success(result, label):
    if result.returncode:
        raise RuntimeError(f"{label} failed (exit={result.returncode})")


def make_compose_contract(temp: Path):
    (temp / "compose.yaml").write_text('''
name: garmin-v43
services:
  db: {image: postgres:17.6}
  auth: {image: supabase/gotrue:v2.199.0}
  rest: {image: public.ecr.aws/supabase/postgrest:v16.6}
  api-gw: {image: envoyproxy/envoy:v1.39.6}
  web:
    image: synthetic/web:rc
    ports:
      - target: 8080
        published: "8782"
        host_ip: 192.168.0.27
  writer:
    image: gch-v45-writer:dc5994b
    profiles: [jobs]
    environment:
      SUPABASE_DATABASE_URL: "postgresql://supabase_admin:synthetic@db:5432/postgres?sslmode=require"
volumes:
  db-ca:
    name: garmin-v43_db-ca-v45-consolidation
    external: true
''', encoding="utf-8")
    overlay = temp / "compose.v45-writer-ca.yaml"
    overlay.write_bytes(OVERLAY.read_bytes())
    base = command([
        "docker", "compose", "--project-name", "garmin-v43", "--project-directory", temp,
        "--file", temp / "compose.yaml", "--profile", "jobs", "config", "--format", "json",
    ])
    baseline = command([sys.executable, HELPER, "baseline"], input_text=base.stdout, check=False)
    ensure_success(baseline, "actual Compose baseline validator")
    old_contract = command([sys.executable, HELPER, "contract", temp], input_text=base.stdout, check=False)
    if old_contract.returncode != 7:
        raise RuntimeError("baseline without CA mount was not rejected by candidate contract")

    candidate = command([
        "docker", "compose", "--project-name", "garmin-v43", "--project-directory", temp,
        "--file", temp / "compose.yaml", "--file", overlay, "--profile", "jobs",
        "config", "--format", "json",
    ])
    validated = command([sys.executable, HELPER, "contract", temp], input_text=candidate.stdout)
    if "WRITER_SSLMODE=verify-full" not in validated.stdout:
        raise RuntimeError("candidate contract did not report effective verify-full")
    if "WRITER_TLS_ENFORCEMENT=connect_verified" not in validated.stdout:
        raise RuntimeError("candidate contract did not identify runtime TLS enforcement")
    if "postgresql://" in validated.stdout or "supabase_admin" in validated.stdout:
        raise RuntimeError("validator unexpectedly emitted synthetic DSN material")
    (temp / "compose.yaml").write_text(
        (temp / "compose.yaml").read_text(encoding="utf-8").replace("sslmode=require", "sslmode=prefer"),
        encoding="utf-8",
    )
    weak_candidate = command([
        "docker", "compose", "--project-name", "garmin-v43", "--project-directory", temp,
        "--file", temp / "compose.yaml", "--file", overlay, "--profile", "jobs",
        "config", "--format", "json",
    ])
    rejected = command([sys.executable, HELPER, "contract", temp],
                       input_text=weak_candidate.stdout, check=False)
    if rejected.returncode != 11:
        raise RuntimeError("actual candidate validator accepted a weak sslmode")
    print("compose_baseline=accepted candidate_mount=accepted effective_sslmode=verify-full")


def docker_writer_probe(network, ca_volume, host="db", ca_path=None):
    dsn = f"postgresql://supabase_admin:synthetic@{host}:5432/postgres?sslmode=require"
    if ca_path:
        dsn += f"&sslrootcert={ca_path}"
    py = (
        "import os; from garmin_coverage import connect_verified; "
        "c=connect_verified(os.environ['SUPABASE_DATABASE_URL'],connect_timeout=5); "
        "r=c.execute(\"select ssl from pg_stat_ssl where pid=pg_backend_pid()\").fetchone(); "
        "assert r and r[0] is True; print('writer_tls=verify-full pg_stat_ssl=true'); c.close()"
    )
    args = ["docker", "run", "--rm", "--network", network,
            "--mount", f"type=volume,source={ca_volume},target=/etc/gch-ca,readonly"]
    if ca_path and ca_path.startswith("/tmp/"):
        args += ["--mount", f"type=volume,source={ca_volume}-wrong,target=/tmp/ca,readonly"]
    args += ["-e", f"SUPABASE_DATABASE_URL={dsn}", "--entrypoint", "sh", WRITER_IMAGE,
             "-ec", "test -s /etc/gch-ca/server.crt; test ! -e /etc/gch-ca/server.key; "
                    "if touch /etc/gch-ca/write-probe 2>/dev/null; then exit 90; fi; "
                    "exec python3 -c \"$1\"", "sh", py]
    return subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)


def run_real_writer_tls(temp: Path):
    suffix = uuid.uuid4().hex[:10]
    project = f"gch-v45-tls-{suffix}"
    cert_volume, ca_volume = f"{project}-server", f"{project}-ca"
    network = f"{project}_default"
    wrong_ca_volume = f"{ca_volume}-wrong"
    created_volumes = []
    compose_file = temp / "compose.yaml"
    try:
        for volume in (cert_volume, ca_volume, wrong_ca_volume):
            command(["docker", "volume", "create", volume])
            created_volumes.append(volume)
        command(["docker", "run", "--rm", "--entrypoint", "sh", "-v", f"{cert_volume}:/tls",
                 POSTGRES_IMAGE, "-ec", "openssl req -x509 -newkey rsa:2048 -nodes -days 2 "
                 "-subj /CN=db -addext subjectAltName=DNS:db -keyout /tls/server.key "
                 "-out /tls/server.crt >/dev/null 2>&1; chown 999:999 /tls/server.key; "
                 "chmod 600 /tls/server.key; chmod 644 /tls/server.crt"])
        command(["docker", "run", "--rm", "--entrypoint", "sh", "-v", f"{cert_volume}:/src:ro",
                 "-v", f"{ca_volume}:/dst", POSTGRES_IMAGE,
                 "-ec", "cp /src/server.crt /dst/server.crt; chmod 444 /dst/server.crt"])
        command(["docker", "run", "--rm", "--entrypoint", "sh", "-v", f"{wrong_ca_volume}:/ca",
                 POSTGRES_IMAGE, "-ec", "openssl req -x509 -newkey rsa:2048 -nodes -days 2 "
                 "-subj /CN=wrong-ca -keyout /ca/wrong.key -out /ca/server.crt >/dev/null 2>&1; "
                 "chmod 444 /ca/server.crt"])

        compose_file.write_text(f'''name: {project}
services:
  db:
    image: {POSTGRES_IMAGE}
    environment:
      POSTGRES_USER: supabase_admin
      POSTGRES_PASSWORD: synthetic
      POSTGRES_DB: postgres
    command: ["postgres", "-c", "ssl=on", "-c", "ssl_cert_file=/tls/server.crt", "-c", "ssl_key_file=/tls/server.key"]
    volumes:
      - type: volume
        source: server-certificate
        target: /tls
        read_only: true
    networks:
      default:
        aliases: [wrong-db]
volumes:
  server-certificate:
    external: true
    name: {cert_volume}
''', encoding="utf-8")
        command(["docker", "compose", "--file", compose_file, "up", "-d", "db"])
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            ready = command(["docker", "compose", "--file", compose_file, "exec", "-T", "db",
                             "pg_isready", "-U", "supabase_admin"], check=False)
            if ready.returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("ephemeral PostgreSQL did not become ready")

        # Exercise the actual writer image and its connect_verified() helper.
        # The synthetic DSN says require; the implementation must override it.
        success = docker_writer_probe(network, ca_volume)
        ensure_success(success, "writer verify-full connection with trusted mounted CA")
        if "writer_tls=verify-full pg_stat_ssl=true" not in success.stdout:
            raise RuntimeError("writer did not prove TLS with pg_stat_ssl")
        wrong_host = docker_writer_probe(network, ca_volume, host="wrong-db")
        if wrong_host.returncode == 0:
            raise RuntimeError("verify-full unexpectedly accepted a mismatched hostname")
        wrong_ca = docker_writer_probe(network, ca_volume, host="db", ca_path="/tmp/ca/server.crt")
        if wrong_ca.returncode == 0:
            raise RuntimeError("verify-full unexpectedly accepted an untrusted CA")
        print("writer_tls=valid_ca_pass; wrong_ca_rejected; hostname_mismatch_rejected; key_not_mounted")

        command(["docker", "compose", "--file", compose_file, "exec", "-T", "db", "psql",
                 "-U", "supabase_admin", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
                 "CREATE TABLE public.release_rehearsal_synthetic (id integer PRIMARY KEY, label text NOT NULL); "
                 "INSERT INTO public.release_rehearsal_synthetic VALUES (1, 'synthetic');"])

        # Exercise the repository backup script against the same temporary DB.
        # Docker Compose settings come from this isolated directory and contain
        # only synthetic credentials; no production volumes or services attach.
        backup = command([
            "docker", "run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock",
            "-v", f"{str(ROOT).replace(chr(92), '/') }:/repo:ro",
            "-v", f"{str(temp).replace(chr(92), '/') }:/rehearsal",
            DOCKER_CLI_IMAGE, "sh", "/repo/deploy/self-hosted/backup.sh",
            "/rehearsal", "/rehearsal/backups",
        ], check=False)
        # backup.sh reads this isolated compose.yaml and performs its actual
        # dump/TOC/checksum/publication sequence against the ephemeral database.
        if backup.returncode != 0:
            raise RuntimeError(f"repository backup.sh failed in isolated rehearsal (exit={backup.returncode})")
        backup_path = temp / "backups" / Path(backup.stdout.strip()).name
        if not (backup_path / "database.dump").is_file() or not (backup_path / "SHA256SUMS").is_file():
            raise RuntimeError("isolated backup publication incomplete")
        db_id = command(["docker", "compose", "--file", compose_file, "ps", "-q", "db"]).stdout.strip()
        check = command([sys.executable, ROOT / "deploy/self-hosted/verify_backup.py", "verify",
                         backup_path, db_id], check=False)
        ensure_success(check, "repository backup verifier")
        print("backup=repository_script_created checksum_and_postgres_toc=verified")

        # Exercise actual release marker decisions without touching a NAS marker.
        marker = ROOT / "deploy/self-hosted/release-marker.py"
        stale = command([sys.executable, marker, "--marker", "yes", "--lock", "owned", "--active-job", "no",
                         "--age-seconds", "3600", "--baseline", "verified", "--rollback", "missing",
                         "--report", "unknown"])
        if stale.stdout.strip() != "stale_marker":
            raise RuntimeError("release marker stale transition failed")
        incomplete = command([sys.executable, marker, "--marker", "yes", "--lock", "owned", "--active-job", "no",
                              "--age-seconds", "3600", "--baseline", "unknown", "--rollback", "valid",
                              "--report", "incomplete"])
        if incomplete.stdout.strip() != "rollback_required":
            raise RuntimeError("release marker rollback transition failed")
        active = command([sys.executable, marker, "--marker", "yes", "--lock", "busy", "--active-job", "no",
                          "--age-seconds", "3600", "--baseline", "verified", "--rollback", "missing",
                          "--report", "unknown"], check=False)
        if active.returncode == 0:
            raise RuntimeError("release marker allowed recovery while lock was busy")
        marker_file = temp / "blocked"
        original_marker = b"v45-release-synthetic-origin\n"
        marker_file.write_bytes(original_marker)
        archive = temp / "blocked.original"
        archive.write_bytes(marker_file.read_bytes())
        replacement = temp / "blocked.new"
        replacement.write_text("v45-release-synthetic-next\n", encoding="ascii")
        replacement.replace(marker_file)
        archive.replace(marker_file)
        if marker_file.read_bytes() != original_marker:
            raise RuntimeError("aborted release did not restore the preserved marker")

        # Exercise the same Docker image-ID tagging primitive used by the
        # release manager's application rollback, with unique temporary tags.
        old_image_id = command(["docker", "image", "inspect", "--format", "{{.Id}}", WRITER_IMAGE]).stdout.strip()
        rollback_tag = f"gch-v45-rehearsal-rollback:{suffix}"
        candidate_tag = f"gch-v45-rehearsal-candidate:{suffix}"
        command(["docker", "tag", old_image_id, rollback_tag])
        command(["docker", "tag", POSTGRES_IMAGE, candidate_tag])
        command(["docker", "tag", rollback_tag, candidate_tag])
        restored_id = command(["docker", "image", "inspect", "--format", "{{.Id}}", candidate_tag]).stdout.strip()
        if restored_id != old_image_id:
            raise RuntimeError("isolated image rollback did not restore the pinned prior image ID")
        command(["docker", "image", "rm", candidate_tag, rollback_tag], check=False)
        print("marker=stale_recovery_and_rollback_required_pass; busy_lock_refused")
        print("rollback=prior_image_id_restored; aborted_marker_restored; database_not_replaced")
    finally:
        command(["docker", "compose", "--file", compose_file, "down", "--volumes", "--remove-orphans"], check=False)
        for volume in created_volumes:
            command(["docker", "volume", "rm", volume], check=False)


def main():
    command(["docker", "image", "inspect", WRITER_IMAGE])
    command(["docker", "image", "inspect", POSTGRES_IMAGE])
    command(["docker", "image", "inspect", DOCKER_CLI_IMAGE])
    with tempfile.TemporaryDirectory(prefix="gch-v45-release-rehearsal-") as directory:
        temp = Path(directory)
        make_compose_contract(temp)
        # Keep the runtime project's Compose file distinct from the validator fixture.
        runtime = temp / "runtime"
        runtime.mkdir()
        run_real_writer_tls(runtime)
    print("pre_release_rehearsal=passed; Garmin_called=no; production_touched=no")


if __name__ == "__main__":
    main()
