"""Run the current Garmin writer through an ephemeral HTTPS stub and self-hosted API stack."""
from __future__ import annotations

import os
import argparse
import hashlib
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

import requests
import yaml

ROOT = Path(__file__).resolve().parents[2]


def run(command, *, cwd=None, env=None, capture=False, timeout=900):
    result = subprocess.run(command, cwd=cwd, env=env, check=False, timeout=timeout,
                            text=True, capture_output=capture)
    if result.returncode:
        raise RuntimeError(f"stage command failed (exit={result.returncode})")
    if capture:
        return result.stdout
    return ""


WRITER = r'''import json, os, ssl, threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from zoneinfo import ZoneInfo
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def reply(self,value):
  body=json.dumps(value).encode(); self.send_response(200); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(body))); self.end_headers(); self.wfile.write(body)
 def do_POST(self):
  if self.path!="/personalapitoken-service/personal-api/personal-api-key/token" or self.headers.get("Authorization")!="ApiKey synthetic-key": self.send_error(401); return
  self.send_response(200); self.end_headers(); self.wfile.write(b"eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDAwMDAwMDB9.signature")
 def do_GET(self):
  if not self.headers.get("Authorization","").startswith("Bearer "): self.send_error(401); return
  from urllib.parse import urlparse
  path=urlparse(self.path).path; day=datetime.now(ZoneInfo("Europe/Rome")).date().isoformat()
  if path=="/activitylist-service/activities/search/activities": self.reply([{"activityId":990000000000000001,"startTimeLocal":day+"T07:30:00","activityType":{"typeKey":"running"},"distance":5000.0,"duration":1800.0,"averageHR":140,"activityName":"Synthetic run"}])
  elif path=="/activity-service/activity/990000000000000001": self.reply({"activityId":990000000000000001,"elevationGain":12})
  elif path=="/sleep-service/sleep/dailySleep": self.reply({"sleepTimeSeconds":25200})
  elif path.startswith("/hrv-service/hrv/"): self.reply({"hrvSummary":{"lastNightAvg":55}})
  elif path=="/wellness-service/wellness/bodyBattery/reports/daily": self.reply([{"charged":70,"drained":30}])
  elif path.startswith("/usersummary-service/stats/stress/daily/"): self.reply([{"values":{"overallStressLevel":30}}])
  elif path=="/usersummary-service/v2/dailysummaries": self.reply({"data":[{"heartRate":{"restingValue":55},"movement":{"steps":{"value":9000}}}]})
  else: self.send_error(404)
server=HTTPServer(("127.0.0.1",38443),Handler); tls=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); tls.load_cert_chain("/tmp/garm/garmin.crt","/tmp/garm/garmin.key"); server.socket=tls.wrap_socket(server.socket,server_side=True); threading.Thread(target=server.serve_forever,daemon=True).start()
os.environ.update(GARMIN_PERSONAL_API_BASE_URL="https://localhost:38443",REQUESTS_CA_BUNDLE="/tmp/garm/ca.crt",GARMIN_PERSONAL_API_KEY="synthetic-key",SYNC_DAYS="3")
from sync_garmin import main,run_job
from garmin_coverage import writer
assert run_job(main)==0
with writer(os.environ["SUPABASE_DATABASE_URL"]) as (conn,_):
 assert conn.execute("select count(*) from coaching.garmin_activities").fetchone()[0]==1
 assert conn.execute("select count(*) from coaching.garmin_daily_metrics").fetchone()[0]==3
 assert conn.execute("select count(*) from coaching.import_coverage").fetchone()[0]==18
 print("writer_https_stub_to_verified_postgres=1_activity|3_days|18_coverage_rows")
assert run_job(main)==0
with writer(os.environ["SUPABASE_DATABASE_URL"]) as (conn,_):
 assert conn.execute("select count(*) from coaching.garmin_activities").fetchone()[0]==1
 print("writer_repeat_sync_idempotence=passed")
server.shutdown()
'''


def env_file(path: Path) -> dict[str, str]:
    return dict(line.split("=", 1) for line in path.read_text().splitlines()
                if line and not line.startswith("#") and "=" in line)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release-candidate-images", action="store_true",
                        help="use the pinned V4.5 release frontend and writer images")
    args = parser.parse_args()
    use_release_images = args.release_candidate_images
    candidate_web_image = "gch-v45-web:dc5994b"
    candidate_writer_image = "gch-v45-writer:dc5994b"
    expected_image_ids = {
        candidate_web_image: "sha256:2ce1cf56e191aee1ff1945bc7b6092c37253276c54d7c5465a7b7fc63c686769",
        candidate_writer_image: "sha256:cb117230ec9e1e90bd0d5deb88428795a174394a96ae6640f1355442ef55a208",
    }
    temp = Path(tempfile.gettempdir()) / ("gch-data-chain-" + secrets.token_hex(8))
    project = "gch-data-chain-" + secrets.token_hex(6)
    candidate_web_container = project + "-candidate-web-smoke"
    compose = temp / "compose.yaml"
    envpath = temp / ".env"
    ports = (54321, 54323)
    for port in ports:
        with __import__("socket").socket() as probe:
            probe.bind(("127.0.0.1", port))
    try:
        run([sys.executable, str(ROOT / "deploy/self-hosted/prepare.py"), str(temp),
             "--public-url", "http://127.0.0.1:54321", "--bind", "127.0.0.1:54323"], cwd=ROOT)
        # Exercise the NAS-compatible fallback: the self-signed public CA is
        # mounted read-only at /etc/gch-ca/server.crt, even if the DSN omits it.
        writer_env = temp / "writer.env"
        writer_settings = writer_env.read_text(encoding="utf-8")
        ca_option = "&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt"
        if ca_option not in writer_settings:
            raise RuntimeError("prepared writer DSN did not contain the expected CA option")
        writer_env.write_text(writer_settings.replace(ca_option, ""), encoding="utf-8")
        os.environ["COMPOSE_PROJECT_NAME"] = project
        parsed = yaml.safe_load(compose.read_text(encoding="utf-8"))
        if use_release_images:
            for image, expected_id in expected_image_ids.items():
                observed = run(["docker", "--context", "desktop-linux", "image", "inspect",
                                "--format", "{{.Id}}", image], capture=True).strip()
                if observed != expected_id:
                    raise RuntimeError("release image missing or digest mismatch")
            image_hash = run(["docker", "--context", "desktop-linux", "run", "--rm", "--entrypoint", "sha256sum",
                              candidate_writer_image, "/app/sync_garmin.py", "/app/garmin_coverage.py"], capture=True)
            source_hashes = {line.split()[-1]: line.split()[0].lower() for line in image_hash.splitlines()}
            expected_source_hashes = {
                "/app/sync_garmin.py": hashlib.sha256((ROOT / "sync_garmin.py").read_bytes()).hexdigest(),
                "/app/garmin_coverage.py": hashlib.sha256((ROOT / "garmin_coverage.py").read_bytes()).hexdigest(),
            }
            if source_hashes != expected_source_hashes:
                raise RuntimeError("release writer image source differs from tested worktree")
            writer_service = parsed["services"]["writer"]
            writer_service["image"] = candidate_writer_image
            writer_service.pop("build", None)
        parsed["services"]["api-gw"]["ports"] = ["127.0.0.1:54321:8000"]
        cert_dir = temp / "certs"
        cert_dir.mkdir()
        parsed["services"]["writer"]["volumes"] += [
            f"{cert_dir.as_posix()}:/tmp/garm:ro", f"{(temp / 'writer-e2e.py').as_posix()}:/tmp/writer-e2e.py:ro"]
        compose.write_text(yaml.safe_dump(parsed, sort_keys=False), encoding="utf-8")
        (temp / "writer-e2e.py").write_text(WRITER, encoding="utf-8")
        run(["docker", "--context", "desktop-linux", "run", "--rm", "-v", f"{cert_dir}:/certs",
             "alpine:3.22", "sh", "-ec", "apk add --no-cache openssl >/dev/null; cd /certs; "
             "openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=gch-ca "
             "-addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt 2>/dev/null; "
             "openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost -keyout garmin.key -out garmin.csr 2>/dev/null; "
             "printf 'subjectAltName=DNS:localhost\\nbasicConstraints=critical,CA:FALSE\\nkeyUsage=critical,digitalSignature,keyEncipherment\\nextendedKeyUsage=serverAuth\\n' > san; "
             "openssl x509 -req -in garmin.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile san -out garmin.crt 2>/dev/null; rm ca.key garmin.csr san ca.srl"])
        cli = ["docker", "--context", "desktop-linux", "compose", "-p", project, "-f", str(compose), "--env-file", str(envpath)]
        build_services = ["db", "auth", "rest", "api-gw", "web"]
        if not use_release_images:
            build_services.append("writer")
        run(cli + ["build", *build_services], timeout=1200)
        run(cli + ["up", "-d", "db", "auth", "rest", "api-gw", "web"], timeout=300)
        time.sleep(8)
        run(cli + ["--profile", "setup", "run", "--rm", "bootstrap"], timeout=180)
        (temp / "garmin.env").write_text("GARMIN_PERSONAL_API_KEY=synthetic-key\n", encoding="utf-8")
        run(cli + ["run", "--rm", "--no-deps", "-e", "PYTHONPATH=/app",
                   "writer", "python", "/tmp/writer-e2e.py"], timeout=180)
        if use_release_images:
            run(["docker", "--context", "desktop-linux", "run", "-d", "--rm", "--name",
                 candidate_web_container, "--network", project + "_default", candidate_web_image], timeout=60)
            html = ""
            auth_health = False
            probe_env = env_file(envpath)
            for _ in range(30):
                probe = subprocess.run(["docker", "--context", "desktop-linux", "exec", candidate_web_container,
                                        "wget", "-qO-", "http://127.0.0.1:8080/"], check=False,
                                       text=True, capture_output=True, timeout=10)
                if probe.returncode == 0:
                    html = probe.stdout
                    auth_probe = subprocess.run(["docker", "--context", "desktop-linux", "exec", "-e",
                                                 "GCH_TEST_ANON_KEY=" + probe_env["ANON_KEY"], candidate_web_container,
                                                 "sh", "-c", 'wget -qO- --header="apikey: $GCH_TEST_ANON_KEY" '
                                                 'http://127.0.0.1:8080/auth/v1/health'], check=False,
                                                text=True, capture_output=True, timeout=10)
                    auth_health = auth_probe.returncode == 0
                    if auth_health:
                        break
                time.sleep(1)
            if not html or ("<html" not in html.lower() and "<!doctype html" not in html.lower()):
                state = subprocess.run(["docker", "--context", "desktop-linux", "inspect", "--format", "{{.State.Status}}",
                                        candidate_web_container], check=False, text=True, capture_output=True)
                logs = subprocess.run(["docker", "--context", "desktop-linux", "logs", "--tail", "20",
                                       candidate_web_container], check=False, text=True, capture_output=True)
                print("candidate_web_state=" + (state.stdout.strip() or "unavailable"))
                print("candidate_web_log=" + (logs.stderr + logs.stdout).strip().replace("\n", " | ")[:1000])
                raise RuntimeError("release frontend application document probe failed")
            if not auth_health:
                logs = subprocess.run(["docker", "--context", "desktop-linux", "logs", "--tail", "20",
                                       candidate_web_container], check=False, text=True, capture_output=True)
                print("candidate_web_log=" + (logs.stderr + logs.stdout).strip().replace("\n", " | ")[:1000])
                raise RuntimeError("release frontend Auth gateway probe failed")
            print("release_candidate_frontend_image=started http=200 auth_gateway=200; browser_not_pointed_at_production=yes")
            print("release_candidate_writer_image=exact_id source_hashes_match; sync_garmin_real_code=passed")
        env = env_file(envpath)
        owner = env_file(temp / "owner-login.env")
        base = "http://127.0.0.1:54321"
        headers = {"apikey": env["ANON_KEY"], "Content-Type": "application/json"}
        token = requests.post(base + "/auth/v1/token?grant_type=password", headers=headers,
                              json={"email": owner["GCH_OWNER_EMAIL"], "password": owner["GCH_OWNER_PASSWORD"]}, timeout=20)
        assert token.status_code == 200
        response = requests.post(base + "/rest/v1/rpc/dashboard_data",
                                 headers=headers | {"Authorization": "Bearer " + token.json()["access_token"]},
                                 json={}, timeout=20)
        assert response.status_code == 200
        data = response.json()
        assert len(data["activities"]) == 1 and len(data["daily"]) == 3
        anonymous = requests.post(base + "/rest/v1/rpc/dashboard_data", headers=headers, json={}, timeout=20)
        assert anonymous.status_code in (401, 403)
        print("auth_postgrest_writer_archive=1_activity|3_days; anonymous_rpc=denied")
        assert requests.get("http://127.0.0.1:54323/", timeout=10).status_code == 200
        print("dashboard_frontend_http=200")
        denied_email = "denied-" + secrets.token_hex(6) + "@example.invalid"
        denied_password = secrets.token_urlsafe(24)
        admin_headers = {"apikey": env["SERVICE_ROLE_KEY"],
                         "Authorization": "Bearer " + env["SERVICE_ROLE_KEY"],
                         "Content-Type": "application/json"}
        created = requests.post(base + "/auth/v1/admin/users", headers=admin_headers,
                                json={"email": denied_email, "password": denied_password,
                                      "email_confirm": True}, timeout=20)
        assert created.status_code in (200, 201)
        browser_env = os.environ.copy()
        browser_env.update({
            "VITE_SUPABASE_URL": base,
            "VITE_SUPABASE_PUBLISHABLE_KEY": env["VITE_SUPABASE_PUBLISHABLE_KEY"],
            "GCH_E2E_ALLOWED_EMAIL": owner["GCH_OWNER_EMAIL"],
            "GCH_E2E_ALLOWED_PASSWORD": owner["GCH_OWNER_PASSWORD"],
            "GCH_E2E_DENIED_EMAIL": denied_email,
            "GCH_E2E_DENIED_PASSWORD": denied_password,
        })
        run(["npm", "run", "build"], cwd=ROOT / "dashboard", env=browser_env, timeout=300)
        run(["npm", "run", "test:integration"], cwd=ROOT / "dashboard", env=browser_env, timeout=240)
        print("playwright_auth_postgrest_desktop_integration=passed")
        print("ephemeral_chain=writer_https_stub_to_postgres_to_auth_postgrest_to_dashboard_data")
    finally:
        subprocess.run(["docker", "--context", "desktop-linux", "rm", "-f", candidate_web_container],
                       check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            run(["docker", "--context", "desktop-linux", "compose", "-p", project, "-f", str(compose), "--env-file", str(envpath),
                 "down", "--volumes", "--remove-orphans"], timeout=180)
        except Exception:
            print("ephemeral_compose_cleanup=manual_check_required", file=sys.stderr)
        shutil.rmtree(temp, ignore_errors=True)
        os.environ.pop("COMPOSE_PROJECT_NAME", None)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"ephemeral_data_chain_failed={type(error).__name__}", file=sys.stderr)
        raise SystemExit(1)
