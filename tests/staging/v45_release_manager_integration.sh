#!/bin/sh
# Runs inside a disposable Docker CLI container with only the Docker socket and
# this repository mounted. It executes the production apply script verbatim in
# its guarded simulation mode; every Compose project and volume is unique.
set -eu
if command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl openssl coreutils procps tzdata util-linux dcron >/dev/null
    crond
elif command -v apt-get >/dev/null 2>&1; then
    if ! command -v curl >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1 ||
       ! command -v flock >/dev/null 2>&1 || ! command -v crontab >/dev/null 2>&1; then
        apt-get update -qq
        DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl openssl coreutils procps tzdata util-linux cron >/dev/null
    fi
    service cron start 2>/dev/null || true
else
    echo 'rehearsal_runner_package_manager_unsupported' >&2
    exit 2
fi
DOCKER_BIN=$(command -v docker)
[ -n "$DOCKER_BIN" ] || { echo 'rehearsal_docker_cli_missing' >&2; exit 2; }
ln -sf "$DOCKER_BIN" /usr/bin/docker
python3 -c 'import sys; assert sys.version_info[:2] == (3, 8), sys.version'
docker compose version | grep -q 'v2\.20\.1' || { echo 'rehearsal_compose_version_mismatch' >&2; exit 2; }
echo "rehearsal_runtime=python_$(python3 -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])') compose_$(docker compose version --short)"

sh /repo/tests/staging/v45_package_integrity_paths.sh /repo

SIM_ROOT=/tmp/gch-v45-release-rehearsal
RUN_TOKEN=${GCH_REHEARSAL_RUN_TOKEN:-$(date -u +%H%M%S)-$$}
RUNNER_NAME=gch-v45-release-e2e-$RUN_TOKEN
mkdir -p "$SIM_ROOT"
chmod 0700 "$SIM_ROOT"
REPO=/repo
REST_IMAGE=public.ecr.aws/supabase/postgrest:v16.6
DB_IMAGE=postgres:17.6
AUTH_IMAGE=supabase/gotrue:v2.199.0
OLD_WEB_DOCKERFILE=$SIM_ROOT/web-old.Dockerfile
CANDIDATE_WEB_DOCKERFILE=$SIM_ROOT/web-candidate.Dockerfile
WRITER_DOCKERFILE=$SIM_ROOT/writer.Dockerfile
GATEWAY_DOCKERFILE=$SIM_ROOT/gateway.Dockerfile
WEB_CONTEXT=$SIM_ROOT/web-context
WRITER_CONTEXT=$SIM_ROOT/writer-context
GATEWAY_CONTEXT=$SIM_ROOT/gateway-context
mkdir -p "$WEB_CONTEXT" "$WRITER_CONTEXT" "$GATEWAY_CONTEXT"
docker pull "$DB_IMAGE" >/dev/null
docker pull "$REST_IMAGE" >/dev/null
docker pull "$AUTH_IMAGE" >/dev/null

cat >"$WEB_CONTEXT/nginx.conf" <<'EOF'
server {
 listen 8080;
 root /usr/share/nginx/html;
 location ~ ^/auth/v1/(token|logout|user|health)$ { proxy_pass http://api-gw:8000; }
 location ^~ /rest/v1/rpc/ { proxy_pass http://api-gw:8000; }
 location ~ ^/(auth|rest|storage|realtime|functions)/ { return 404; }
 location / { try_files $uri $uri/ /index.html; }
}
EOF
cat >"$OLD_WEB_DOCKERFILE" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY old.html /usr/share/nginx/html/index.html
EOF
cat >"$CANDIDATE_WEB_DOCKERFILE" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY candidate.html /usr/share/nginx/html/index.html
EOF
cp "$WEB_CONTEXT/nginx.conf" "$WEB_CONTEXT/default.conf"
cat >"$WEB_CONTEXT/old.html" <<'EOF'
<!doctype html><title>V4.5 baseline</title><h1>V4.5 baseline</h1>
EOF
cat >"$WEB_CONTEXT/candidate.html" <<'EOF'
<!doctype html><title>V4.5 consolidated</title><h1>V4.5 consolidated</h1>
EOF
cat >"$GATEWAY_CONTEXT/Dockerfile" <<'EOF'
FROM nginx:1.28.0-alpine
COPY gateway.conf /etc/nginx/conf.d/default.conf
EOF
cat >"$GATEWAY_CONTEXT/gateway.conf" <<'EOF'
server {
 listen 8000;
 location /auth/v1/ {
  if ($http_apikey != "synthetic-gch-anon-health-key") { return 401; }
  proxy_pass http://auth:9999/;
  proxy_set_header apikey $http_apikey;
  proxy_set_header Authorization $http_authorization;
}
 location /rest/v1/ {
  proxy_pass http://rest:3000/;
  proxy_set_header apikey $http_apikey;
  proxy_set_header Authorization $http_authorization;
 }
 location / { return 404; }
}
EOF
cat >"$WRITER_CONTEXT/Dockerfile" <<'EOF'
FROM python:3.12.10-slim
RUN pip install --no-cache-dir 'psycopg[binary]==3.2.6' 'requests==2.32.3' && mkdir -p /etc/gch-ca
COPY garmin_coverage.py /app/garmin_coverage.py
COPY sync_garmin.py /app/sync_garmin.py
COPY garmin-stub.crt /etc/ssl/certs/gch-garmin-stub.crt
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
RUN cat /etc/ssl/certs/gch-garmin-stub.crt >> /etc/ssl/certs/ca-certificates.crt
WORKDIR /app
EOF
cat >"$WRITER_CONTEXT/sync_garmin.py" <<'EOF'
import json, os, ssl, urllib.request
import psycopg
from garmin_coverage import connect_verified
url=os.environ["GCH_TEST_GARMIN_PROVIDER"]
ctx=ssl.create_default_context(cafile="/etc/ssl/certs/gch-garmin-stub.crt")
with urllib.request.urlopen(url, context=ctx, timeout=8) as response:
    payload=json.load(response)
with connect_verified(os.environ["SUPABASE_DATABASE_URL"], connect_timeout=8) as conn:
    day=payload["day"]
    conn.execute("INSERT INTO coaching.garmin_activities(activity_id,activity_date,payload) VALUES (%s,%s,%s::jsonb) ON CONFLICT(activity_id) DO UPDATE SET activity_date=excluded.activity_date,payload=excluded.payload", (payload["activity_id"], day, json.dumps(payload["activity"])))
    conn.execute("INSERT INTO coaching.garmin_daily_metrics(day,payload) VALUES (%s,%s::jsonb) ON CONFLICT(day) DO UPDATE SET payload=excluded.payload", (day, json.dumps(payload["metrics"])))
    for source in ("activities", "daily_summary"):
        conn.execute("INSERT INTO coaching.import_coverage(day,source,attempted_at) VALUES (%s,%s,clock_timestamp()) ON CONFLICT(day,source) DO UPDATE SET attempted_at=excluded.attempted_at", (day, source))
print(json.dumps({"exit_code":0,"activities":1,"metrics":1,"coverage_sources":2,"provider":"https_stub"}))
EOF
cp "$REPO/garmin_coverage.py" "$WRITER_CONTEXT/garmin_coverage.py"

openssl req -x509 -newkey rsa:2048 -nodes -days 4 -subj /CN=db \
  -addext 'subjectAltName=DNS:db' -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$SIM_ROOT/db.key" -out "$SIM_ROOT/db.crt" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 4 -subj /CN=garmin-stub \
  -addext 'subjectAltName=DNS:garmin-stub' -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$SIM_ROOT/garmin.key" -out "$SIM_ROOT/garmin.crt" >/dev/null 2>&1
cp "$SIM_ROOT/garmin.crt" "$WRITER_CONTEXT/garmin-stub.crt"

docker build -q -t gch-v45-release-web-old:test -f "$OLD_WEB_DOCKERFILE" \
  --build-context default="$WEB_CONTEXT" "$WEB_CONTEXT" >/dev/null 2>&1 || {
    cat >"$WEB_CONTEXT/Dockerfile" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY old.html /usr/share/nginx/html/index.html
EOF
    docker build -q -t gch-v45-release-web-old:test "$WEB_CONTEXT" >/dev/null
}
cat >"$WEB_CONTEXT/Dockerfile.candidate" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY candidate.html /usr/share/nginx/html/index.html
EOF
docker build -q -t gch-v45-release-web-candidate:build -f "$WEB_CONTEXT/Dockerfile.candidate" "$WEB_CONTEXT" >/dev/null
docker build -q -t gch-v45-release-writer:build "$WRITER_CONTEXT" >/dev/null

make_compose() {
    id=$1 project=$2 old_web=$3 writer_base=$4 tls_volume=$5 gateway_image=$6
    sim_base="$SIM_ROOT/$id"
    base="$sim_base/target"
    stack="$base/stack"
    mkdir -p "$stack/source/deploy/self-hosted" "$base/backups" "$base/rollback" "$base/job-logs" "$sim_base/home/.gch-v43-deploy/$id" "$sim_base/cron"
    chmod 0700 "$sim_base/home" "$sim_base/home/.gch-v43-deploy" "$sim_base/home/.gch-v43-deploy/$id"
    touch "$base/job.lock"
    cat >"$sim_base/cron/garmin-coaching-hub" <<EOF
30 2 * * * root $stack/source/deploy/self-hosted/nas-jobs.sh sync
30 5 * * * root $stack/source/deploy/self-hosted/nas-jobs.sh backup
EOF
    printf '%s\n' 'ANON_KEY=synthetic-gch-anon-health-key' >"$stack/.env"
    chmod 0600 "$stack/.env"
    sha256sum "$sim_base/cron/garmin-coaching-hub" | awk '{print $1}' >"$sim_base/cron.sha256"
    cp "$REPO/deploy/self-hosted/nas-v45-data-consolidation-apply.sh" "$stack/nas-v45-data-consolidation-apply.sh"
    cp "$REPO/deploy/self-hosted/run-writer.sh" "$stack/source/deploy/self-hosted/run-writer.sh"
    cp "$REPO/deploy/self-hosted/compose-job.py" "$stack/source/deploy/self-hosted/compose-job.py"
    cp "$REPO/deploy/self-hosted/backup.sh" "$stack/source/deploy/self-hosted/backup.sh"
    cp "$REPO/deploy/self-hosted/release-marker.py" "$stack/source/deploy/self-hosted/release-marker.py"
    cp "$REPO/deploy/self-hosted/external-health.py" "$stack/source/deploy/self-hosted/external-health.py"
    cp "$SIM_ROOT/db.crt" "$sim_base/db.crt"
    cp "$SIM_ROOT/db.key" "$sim_base/db.key"
    mkdir -p "$sim_base/garmin"
    cp "$SIM_ROOT/garmin.crt" "$sim_base/garmin/server.crt"
    cp "$SIM_ROOT/garmin.key" "$sim_base/garmin/server.key"
    cat >"$sim_base/garmin/server.py" <<'EOF'
from http.server import BaseHTTPRequestHandler,HTTPServer
import json,ssl
class H(BaseHTTPRequestHandler):
 def do_GET(self):
  body=json.dumps({"activity_id":990000001,"day":__import__("datetime").date.today().isoformat(),"activity":{"type":"running","distance_m":5000},"metrics":{"sleep":None,"synthetic":True}}).encode()
  self.send_response(200);self.send_header("Content-Type","application/json");self.send_header("Content-Length",str(len(body)));self.end_headers();self.wfile.write(body)
 def log_message(self,*_): pass
s=HTTPServer(("0.0.0.0",8443),H);c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);c.load_cert_chain("/cert/server.crt","/cert/server.key");s.socket=c.wrap_socket(s.socket,server_side=True);s.serve_forever()
EOF
    cat >"$sim_base/garmin/Dockerfile" <<'EOF'
FROM python:3.12-alpine
COPY server.py /server.py
COPY server.crt /cert/server.crt
COPY server.key /cert/server.key
CMD ["python","/server.py"]
EOF
    docker build -q -t "gch-v45-$RUN_TOKEN-$id-garmin-stub" "$sim_base/garmin" >/dev/null
    cat >"$stack/compose.yaml" <<EOF
name: $project
services:
  db:
    image: postgres:17.6
    environment:
      POSTGRES_USER: supabase_admin
      POSTGRES_PASSWORD: synthetic-only
      POSTGRES_DB: postgres
    command: ["postgres","-c","ssl=on","-c","ssl_cert_file=/tls/server.crt","-c","ssl_key_file=/tls/server.key"]
    volumes:
      - db-data:/var/lib/postgresql/data
      - db-tls:/tls:ro
    healthcheck:
      test: ["CMD-SHELL","pg_isready -U supabase_admin -d postgres"]
      interval: 1s
      timeout: 1s
      retries: 40
  auth:
    image: $AUTH_IMAGE
    environment:
      GOTRUE_API_HOST: 0.0.0.0
      GOTRUE_API_PORT: "9999"
      GOTRUE_DB_DRIVER: postgres
      GOTRUE_DB_DATABASE_URL: postgres://supabase_auth_admin:synthetic-only@db:5432/postgres?sslmode=require
      GOTRUE_DB_NAMESPACE: auth
      GOTRUE_DB_AUTO_MIGRATE: "true"
      GOTRUE_SITE_URL: http://web:8080
      API_EXTERNAL_URL: http://api-gw:8000
      GOTRUE_JWT_SECRET: synthetic-rehearsal-secret-with-more-than-thirty-two-bytes
      GOTRUE_JWT_EXP: "3600"
      GOTRUE_DISABLE_SIGNUP: "true"
      GOTRUE_EXTERNAL_EMAIL_ENABLED: "false"
      GOTRUE_MAILER_AUTOCONFIRM: "true"
      GOTRUE_LOG_LEVEL: error
    depends_on:
      db: {condition: service_healthy}
  rest:
    image: $REST_IMAGE
    environment:
      PGRST_DB_URI: postgresql://supabase_admin:synthetic-only@db:5432/postgres?sslmode=require
      PGRST_DB_SCHEMAS: public
      PGRST_DB_ANON_ROLE: anon
      PGRST_JWT_SECRET: synthetic-rehearsal-secret-with-more-than-thirty-two-bytes
      PGRST_SERVER_PORT: "3000"
    depends_on:
      db: {condition: service_healthy}
  api-gw:
    image: $gateway_image
    depends_on: [auth, rest]
  web:
    image: $old_web
    ports:
      - target: 8080
        published: "18782"
        host_ip: 127.0.0.1
  writer:
    image: $writer_base
    profiles: [jobs]
    environment:
      SUPABASE_DATABASE_URL: postgresql://supabase_admin:synthetic-only@db:5432/postgres?sslmode=require
      GARMIN_PERSONAL_API_KEY: GCDC_SYNTHETIC_TEST_ONLY
      GCH_TEST_GARMIN_PROVIDER: https://garmin-stub:8443/sync
      SYNC_DAYS: "1"
    depends_on:
      db: {condition: service_healthy}
  garmin-stub:
    image: gch-v45-$RUN_TOKEN-$id-garmin-stub
  scoutanalyzer:
    image: alpine:3.21
    command: ["sh","-c","sleep 3600"]
    healthcheck:
      test: ["CMD","true"]
      interval: 1s
      timeout: 1s
      retries: 10
  homeassistant:
    image: alpine:3.21
    command: ["sh","-c","sleep 3600"]
networks:
  default:
    internal: true
volumes:
  db-data:
  db-tls:
    name: $tls_volume
    external: true
EOF
    docker volume create "$tls_volume" >/dev/null
    tar -C "$sim_base" -cf - db.crt db.key | docker run --rm -i --entrypoint sh -v "$tls_volume:/tls" "$DB_IMAGE" -c 'tar -xf - -C /tls && mv /tls/db.crt /tls/server.crt && mv /tls/db.key /tls/server.key && chown 999:999 /tls/server.key /tls/server.crt && chmod 600 /tls/server.key && chmod 644 /tls/server.crt' >/dev/null
    docker compose --project-name "$project" --project-directory "$stack" --file "$stack/compose.yaml" up -d db >/dev/null
    i=0
    until [ "$(docker inspect --format '{{.State.Health.Status}}' "${project}-db-1" 2>/dev/null || true)" = healthy ]; do
        i=$((i+1)); [ "$i" -lt 60 ] || { echo "db_start_failed project=$project"; return 1; }; sleep 1
    done
    seed_db "$project" "$stack"
    docker build -q -t "$gateway_image" "$GATEWAY_CONTEXT" >/dev/null
    docker compose --project-name "$project" --project-directory "$stack" --file "$stack/compose.yaml" up -d --no-deps auth rest api-gw web garmin-stub scoutanalyzer homeassistant >/dev/null
    i=0
    until [ "$(docker inspect --format '{{.State.Health.Status}}' "${project}-scoutanalyzer-1" 2>/dev/null || true)" = healthy ]; do
        i=$((i+1)); [ "$i" -lt 30 ] || { echo "external_health_start_failed project=$project"; return 1; }; sleep 1
    done
    docker network connect "${project}_default" "$RUNNER_NAME"
    # Persist the actual service IDs for before/after identity assertions.
    docker inspect --format '{{.Id}}' "${project}-scoutanalyzer-1" >"$sim_base/scout.id"
    docker inspect --format '{{.Id}}' "${project}-homeassistant-1" >"$sim_base/homeassistant.id"
}

seed_db() {
    project=$1
    stack=$2
    docker compose --project-name "$project" --project-directory "$stack" \
        --file "$stack/compose.yaml" exec -T db psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE supabase_auth_admin LOGIN PASSWORD 'synthetic-only' SUPERUSER;
CREATE SCHEMA auth AUTHORIZATION supabase_auth_admin;
GRANT ALL ON SCHEMA auth TO supabase_auth_admin;
CREATE ROLE postgres SUPERUSER LOGIN;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA coaching;
CREATE TABLE coaching.garmin_activities(activity_id bigint PRIMARY KEY, activity_date date NOT NULL, payload jsonb NOT NULL);
CREATE TABLE coaching.garmin_daily_metrics(day date PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE coaching.import_coverage(day date NOT NULL, source text NOT NULL, attempted_at timestamptz NOT NULL, PRIMARY KEY(day,source));
INSERT INTO coaching.garmin_activities VALUES (1, CURRENT_DATE - 1, '{"origin":"synthetic_baseline"}');
INSERT INTO coaching.garmin_daily_metrics VALUES (CURRENT_DATE - 1, '{"baseline":true}');
CREATE FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
REVOKE ALL ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) TO authenticated, service_role;
SQL
}

prepare_release_package() {
    id=$1 project=$2 stage=$3 old_web=$4 web_artifact=$5 writer_artifact=$6 ca_volume=$7
    mkdir -p "$stage"
    cp "$REPO/deploy/self-hosted/nas-v45-data-consolidation-apply.sh" "$stage/apply.sh"
    cp "$REPO/deploy/self-hosted/run-writer.sh" "$stage/run-writer.sh"
    cp "$REPO/deploy/self-hosted/compose-job.py" "$stage/compose-job.py"
    cp "$REPO/deploy/self-hosted/release-marker.py" "$stage/release-marker.py"
    cp "$REPO/deploy/self-hosted/external-health.py" "$stage/external-health.py"
    cat >"$stage/compose-v45-writer-ca.yaml" <<EOF
services:
  writer:
    volumes:
      - type: volume
        source: db-ca
        target: /etc/gch-ca
        read_only: true
volumes:
  db-ca:
    name: $ca_volume
    external: true
EOF
    docker save "$web_artifact" "$writer_artifact" -o "$stage/images.tar"
    (cd "$stage" && sha256sum images.tar >images.sha256)
    tar -cf "$stage/v45-data-consolidation-payload.tar" -C "$stage" images.tar run-writer.sh compose-job.py release-marker.py compose-v45-writer-ca.yaml external-health.py
    package_sha=$(sha256sum "$stage/v45-data-consolidation-payload.tar" | awk '{print $1}')
    images_sha=$(sha256sum "$stage/images.tar" | awk '{print $1}')
    overlay_sha=$(sha256sum "$stage/compose-v45-writer-ca.yaml" | awk '{print $1}')
    apply_sha=$(sha256sum "$stage/apply.sh" | awk '{print $1}')
    cat >"$stage/RELEASE-MANIFEST.txt" <<EOF
release=v4.5-data-consolidation
payload_sha256=$package_sha
images_sha256=$images_sha
writer_ca_overlay_sha256=$overlay_sha
admin_script_sha256=$apply_sha
EOF
    (cd "$stage" && sha256sum v45-data-consolidation-payload.tar apply.sh RELEASE-MANIFEST.txt >SHA256SUMS)
    export GCH_RELEASE_SIMULATION=1 GCH_SIMULATION_ID="$id" GCH_SIMULATION_PROJECT="$project"
    export GCH_SIM_WEB_ARTIFACT="$web_artifact" GCH_SIM_WRITER_ARTIFACT="$writer_artifact"
    export GCH_SIM_PACKAGE_SHA256="$package_sha" GCH_SIM_IMAGES_SHA256="$images_sha" GCH_SIM_OVERLAY_SHA256="$overlay_sha"
    export GCH_SIM_BASE_WEB_IMAGE="$old_web" GCH_SIM_CA_VOLUME="$ca_volume"
    export GCH_SIM_WEB_PUBLISHED_HOST=127.0.0.1 GCH_SIM_WEB_PUBLISHED_PORT=18782
    export GCH_SIM_WEB_HOST=web GCH_SIM_WEB_PORT=8080
}

run_apply() {
    stage=$1 failpoint=$2
    export GCH_SIM_FAIL_POINT="$failpoint"
    set +e
    output=$(sh "$stage/apply.sh" apply 2>&1)
    result=$?
    set -e
    printf '%s\n' "$output"
    printf '%s\n' "$output" >"$stage/last-apply-output.txt"
    return "$result"
}

assert_clean_external() {
    project=$1
    id=${project#gch-v45-}
    [ "$(docker inspect --format '{{.Id}}' "${project}-scoutanalyzer-1")" = "$(cat "$SIM_ROOT/$id/scout.id")" ]
    [ "$(docker inspect --format '{{.Id}}' "${project}-homeassistant-1")" = "$(cat "$SIM_ROOT/$id/homeassistant.id")" ]
    [ "$(docker inspect --format '{{.State.Status}}' "${project}-homeassistant-1")" = running ]
    [ "$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${project}-homeassistant-1")" = none ]
}

assert_database_written() {
    project=$1
    id=${project#gch-v45-}
    query="SELECT (SELECT count(*) FROM coaching.garmin_activities)||'|'||(SELECT count(*) FROM coaching.garmin_daily_metrics)||'|'||(SELECT count(*) FROM coaching.import_coverage)||'|'||(SELECT count(*) FROM coaching.garmin_activities WHERE activity_id=990000001);"
    value=$(docker compose --project-name "$project" --project-directory "$SIM_ROOT/$id/target/stack" --file "$SIM_ROOT/$id/target/stack/compose.yaml" exec -T db psql -X -U supabase_admin -d postgres -Atc "$query")
    [ "$value" = '2|2|2|1' ] || { echo "synthetic_inventory_mismatch=$value"; return 1; }
}

run_scenario() {
    scenario=$1 failpoint=$2 stale_marker=$3
    id=$scenario-$RUN_TOKEN
    project=gch-v45-$id
    base=$SIM_ROOT/$id/target
    stage=$SIM_ROOT/$id/home/.gch-v43-deploy/$id
    old_web=gch-v45-web-old:$RUN_TOKEN-$id
    web_artifact=gch-v45-web:$RUN_TOKEN-$id
    writer_artifact=gch-v45-writer:$RUN_TOKEN-$id
    writer_base=gch-v45-writer-nas:$RUN_TOKEN-$id
    gateway_image=gch-v45-gateway:$RUN_TOKEN-$id
    ca_volume=${project}_db-ca-v45-consolidation
    tls_volume=${project}_db-tls
    mkdir -p "$SIM_ROOT/$id"
    docker build -q -t "$old_web" -f "$OLD_WEB_DOCKERFILE" "$WEB_CONTEXT" >/dev/null
    docker build -q -t "$web_artifact" -f "$WEB_CONTEXT/Dockerfile.candidate" "$WEB_CONTEXT" >/dev/null
    docker build -q -t "$writer_artifact" "$WRITER_CONTEXT" >/dev/null
    docker tag "$DB_IMAGE" "$writer_base"
    make_compose "$id" "$project" "$old_web" "$writer_base" "$tls_volume" "$gateway_image"
    # Attach the V4.5 database TLS materials to the throwaway named volume.
    prepare_release_package "$id" "$project" "$stage" "$old_web" "$web_artifact" "$writer_artifact" "$ca_volume"
    printf '#!/bin/sh\necho baseline_writer_runner\nexit 89\n' >"$base/stack/source/deploy/self-hosted/run-writer.sh"
    chmod 0755 "$base/stack/source/deploy/self-hosted/run-writer.sh"
    baseline_runner_sha=$(sha256sum "$base/stack/source/deploy/self-hosted/run-writer.sh" | awk '{print $1}')
    cp "$stage/compose-job.py" "$base/stack/source/deploy/self-hosted/compose-job.py"
    cp "$stage/release-marker.py" "$base/stack/source/deploy/self-hosted/release-marker.py"
    cp "$stage/external-health.py" "$base/stack/source/deploy/self-hosted/external-health.py"
    if [ "$stale_marker" = 1 ]; then : >"$base/blocked"; touch -d '5 minutes ago' "$base/blocked"; fi
    expected_old_id=$(docker image inspect --format '{{.Id}}' "$old_web")
    expected_old_writer_id=$(docker image inspect --format '{{.Id}}' "$writer_base")
    docker run --rm --entrypoint sh -v "$tls_volume:/tls" "$DB_IMAGE" -c 'test -s /tls/server.crt && test -s /tls/server.key' >/dev/null 2>&1 || {
        # make_compose has already seeded the volume before starting PostgreSQL
        echo 'database_tls_volume_missing'; return 1;
    }
    # The base Compose is now live and the runner joins its isolated network.
    docker compose --project-name "$project" --project-directory "$base/stack" --file "$base/stack/compose.yaml" up -d >/dev/null
    # Compose may replace api-gw after the first web start. Nginx resolves its
    # static upstream at process startup, so recreate only the disposable web
    # fixture after the gateway identity is stable (the production app image
    # is independently smoke-tested on the same isolated network).
    docker compose --project-name "$project" --project-directory "$base/stack" --file "$base/stack/compose.yaml" \
        up -d --no-deps --force-recreate web >/dev/null
    curl -fsS --max-time 10 http://rest:3000/ >/dev/null || { echo 'postgrest_api_stub_unavailable'; return 1; }
    auth_ready=0
    i=0
    while [ "$i" -lt 30 ]; do
        if curl -fsS --max-time 2 -H 'apikey: synthetic-gch-anon-health-key' http://web:8080/auth/v1/health >/dev/null 2>&1; then auth_ready=1; break; fi
        i=$((i + 1)); sleep 1
    done
    if [ "$auth_ready" -ne 1 ]; then
        echo 'auth_gateway_stub_unavailable; sanitized disposable service logs follow'
        docker inspect --format '{{.State.Status}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${project}-auth-1" 2>&1 || :
        for endpoint in http://auth:9999/health http://api-gw:8000/auth/v1/health http://web:8080/auth/v1/health; do
            code=$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$endpoint" 2>/dev/null) || code=000
            echo "auth_probe_endpoint=${endpoint##*/} status=$code"
        done
        docker logs --tail 30 "${project}-auth-1" 2>&1 || :
        docker logs --tail 30 "${project}-api-gw-1" 2>&1 || :
        return 1
    fi
    curl -fsS --max-time 10 http://web:8080/ >/dev/null || { echo 'baseline_dashboard_unavailable'; return 1; }
    assert_clean_external "$project"
    cp "$base/stack/nas-v45-data-consolidation-apply.sh" "$stage/apply.sh"
    package_sha=$(sha256sum "$stage/v45-data-consolidation-payload.tar" | awk '{print $1}')
    images_sha=$(sha256sum "$stage/images.tar" | awk '{print $1}')
    overlay_sha=$(sha256sum "$stage/compose-v45-writer-ca.yaml" | awk '{print $1}')
    export GCH_RELEASE_SIMULATION=1 GCH_SIMULATION_ID="$id" GCH_SIMULATION_PROJECT="$project"
    export GCH_SIM_WEB_ARTIFACT="$web_artifact" GCH_SIM_WRITER_ARTIFACT="$writer_artifact"
    export GCH_SIM_PACKAGE_SHA256="$package_sha" GCH_SIM_IMAGES_SHA256="$images_sha" GCH_SIM_OVERLAY_SHA256="$overlay_sha"
    export GCH_SIM_BASE_WEB_IMAGE="$old_web" GCH_SIM_CA_VOLUME="$ca_volume"
    export GCH_SIM_WEB_PUBLISHED_HOST=127.0.0.1 GCH_SIM_WEB_PUBLISHED_PORT=18782
    export GCH_SIM_WEB_HOST=web GCH_SIM_WEB_PORT=8080 GCH_SIM_FAIL_POINT="$failpoint"
    if [ "$failpoint" = none ]; then
        run_apply "$stage" none
        assert_database_written "$project"
        [ ! -e "$base/blocked" ]
        [ -s "$base/stack/compose.v45-writer-ca.yaml" ]
        grep -q 'writer_ca_overlay=installed_for_persistent_scheduled_jobs' "$stage/last-apply-output.txt"
        grep -q 'release=completed' "$stage/last-apply-output.txt"
        grep -q 'blocked_marker_recovery=classified action=stale_marker' "$stage/last-apply-output.txt"
        grep -q 'external_container_identity=unchanged count=2' "$stage/last-apply-output.txt"
        grep -q 'dashboard_http=200 auth_gateway_health=passed' "$stage/last-apply-output.txt"
        grep -q 'tls_probe=passed verify_full=connect_verified host=db pg_stat_ssl=true public_ca_only=yes' "$stage/last-apply-output.txt"
        grep -q 'writer_sync=passed exit=0' "$stage/last-apply-output.txt"
        grep -q 'inventory_before=1|1|1|0|0' "$stage/last-apply-output.txt"
        grep -Fq 'inventory_after=2|2|2|2|' "$stage/last-apply-output.txt"
        [ "$(sha256sum "$base/stack/source/deploy/self-hosted/run-writer.sh" | awk '{print $1}')" = "$(sha256sum "$stage/run-writer.sh" | awk '{print $1}')" ]
        [ "$(sha256sum "$base/stack/compose.v45-writer-ca.yaml" | awk '{print $1}')" = "$overlay_sha" ]
        [ "$(sha256sum "$sim_base/cron/garmin-coaching-hub" | awk '{print $1}')" = "$(cat "$sim_base/cron.sha256")" ]
        curl -fsS --max-time 10 http://web:8080/ | grep -q 'V4.5 consolidated'
        assert_clean_external "$project"
        echo "scenario=$id result=full_apply_passed marker=closed writer_runner=candidate writer_overlay=persisted cron=unchanged database_inventory=2|2|2|1"
    else
        if run_apply "$stage" "$failpoint"; then echo "scenario=$id unexpected_apply_success"; return 1; else rc=$?; fi
        [ "$rc" -ne 0 ]
        case "$failpoint" in
            after_promotion) grep -q 'reason=simulation_injected_after_frontend_promotion' "$stage/last-apply-output.txt" ;;
            frontend_unavailable) grep -q 'reason=frontend_container_missing_after_promotion' "$stage/last-apply-output.txt" ;;
            before_promotion) grep -q 'reason=simulation_injected_before_frontend_promotion' "$stage/last-apply-output.txt" ;;
        esac
        grep -q 'recovery=application_rollback_passed_database_not_restored' "$stage/last-apply-output.txt"
        grep -q 'script_exit=1 report=' "$stage/last-apply-output.txt"
        grep -q 'writer_block_marker=removed_after_aborted_release' "$stage/last-apply-output.txt"
        [ ! -e "$base/blocked" ]
        [ ! -e "$base/stack/compose.v45-writer-ca.yaml" ]
        [ "$(sha256sum "$base/stack/source/deploy/self-hosted/run-writer.sh" | awk '{print $1}')" = "$baseline_runner_sha" ]
        [ "$(sha256sum "$sim_base/cron/garmin-coaching-hub" | awk '{print $1}')" = "$(cat "$sim_base/cron.sha256")" ]
        [ "$(docker image inspect --format '{{.Id}}' "$writer_base")" = "$expected_old_writer_id" ]
        restored_id=$(docker inspect --format '{{.Image}}' "${project}-web-1")
        [ "$restored_id" = "$expected_old_id" ]
        curl -fsS --max-time 10 http://web:8080/ | grep -q 'V4.5 baseline'
        assert_database_written "$project"
        assert_clean_external "$project"
        echo "scenario=$id result=rollback_passed failpoint=$failpoint frontend=baseline writer_runner=restored overlay=absent database_inventory=2|2|2|1"
    fi
    if [ "$failpoint" != none ]; then
        sleep 1
        run_apply "$stage" none
        grep -q 'release=completed' "$stage/last-apply-output.txt"
        [ ! -e "$base/blocked" ]
        [ "$(sha256sum "$base/stack/source/deploy/self-hosted/run-writer.sh" | awk '{print $1}')" = "$(sha256sum "$stage/run-writer.sh" | awk '{print $1}')" ]
        [ "$(sha256sum "$base/stack/compose.v45-writer-ca.yaml" | awk '{print $1}')" = "$overlay_sha" ]
        [ "$(sha256sum "$sim_base/cron/garmin-coaching-hub" | awk '{print $1}')" = "$(cat "$sim_base/cron.sha256")" ]
        curl -fsS --max-time 10 http://web:8080/ | grep -q 'V4.5 consolidated'
        echo "scenario=$id retry_after_rollback=passed writer_runner=candidate overlay=persisted cron=unchanged"
    fi
    docker network disconnect "${project}_default" "$RUNNER_NAME" 2>/dev/null || true
    docker compose --project-name "$project" --project-directory "$base/stack" --file "$base/stack/compose.yaml" down --volumes --remove-orphans >/dev/null
    docker volume rm "$ca_volume" "$tls_volume" >/dev/null 2>&1 || true
    docker image rm "$old_web" "$web_artifact" "$writer_artifact" "$writer_base" "gch-v45-$RUN_TOKEN-$id-garmin-stub" "$gateway_image" >/dev/null 2>&1 || true
}

# Build a synthetic Garmin HTTPS service image and old/candidate frontend contexts.
cat >"$WEB_CONTEXT/Dockerfile" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY old.html /usr/share/nginx/html/index.html
EOF
cat >"$WEB_CONTEXT/Dockerfile.candidate" <<'EOF'
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY candidate.html /usr/share/nginx/html/index.html
EOF

cleanup_rehearsal() {
    rc=$?
    trap - EXIT HUP INT TERM
    for scenario in success rollback-after-promotion frontend-unavailable pre-promotion-failure; do
        id=$scenario-$RUN_TOKEN
        project=gch-v45-$id
        stack=$SIM_ROOT/$id/target/stack
        docker network disconnect "${project}_default" "$RUNNER_NAME" >/dev/null 2>&1 || :
        if [ -s "$stack/compose.yaml" ]; then
            docker compose --project-name "$project" --project-directory "$stack" --file "$stack/compose.yaml" down --volumes --remove-orphans >/dev/null 2>&1 || :
        fi
        docker volume rm "${project}_db-data" "${project}_db-tls" "${project}_db-ca-v45-consolidation" >/dev/null 2>&1 || :
        docker network rm "${project}_default" >/dev/null 2>&1 || :
        for state_file in "$SIM_ROOT/$id"/target/rollback/v45-data-consolidation-*/rollback-state.txt; do
            [ -s "$state_file" ] || continue
            for image_tag in $(awk -F= '$1=="web_rollback_tag" || $1=="writer_rollback_tag" {print $2}' "$state_file"); do
                docker image rm "$image_tag" >/dev/null 2>&1 || :
            done
        done
        docker image rm "gch-v45-web-old:$RUN_TOKEN-$id" "gch-v45-web:$RUN_TOKEN-$id" \
            "gch-v45-writer:$RUN_TOKEN-$id" "gch-v45-writer-nas:$RUN_TOKEN-$id" \
            "gch-v45-$RUN_TOKEN-$id-garmin-stub" "gch-v45-gateway:$RUN_TOKEN-$id" >/dev/null 2>&1 || :
    done
    exit "$rc"
}
trap cleanup_rehearsal EXIT

# Run each isolated project. No command in this test addresses NAS/cloud/Garmin.
if [ -n "${GCH_REHEARSAL_ONLY:-}" ]; then
    case "$GCH_REHEARSAL_ONLY" in
        success) run_scenario success none 1 ;;
        rollback) run_scenario rollback-after-promotion after_promotion 0 ;;
        frontend) run_scenario frontend-unavailable frontend_unavailable 0 ;;
        prepromotion) run_scenario pre-promotion-failure before_promotion 0 ;;
        *) echo 'rehearsal_scenario_invalid' >&2; exit 2 ;;
    esac
else
    run_scenario success none 1
    run_scenario rollback-after-promotion after_promotion 0
    run_scenario frontend-unavailable frontend_unavailable 0
    run_scenario pre-promotion-failure before_promotion 0
fi
if [ -n "${GCH_REHEARSAL_ONLY:-}" ]; then
    echo "release_manager_integration_scenario=${GCH_REHEARSAL_ONLY} completed real_garmin=no production=no"
else
    echo 'release_manager_integration=passed success=1 post_promotion_rollback=2 pre_promotion_failure=1 retry=passed real_garmin=no production=no'
fi
