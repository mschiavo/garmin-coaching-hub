#!/bin/sh
# One-shot NAS operational gate: one writer test, backup, isolated restore,
# resource observation, then schedules. Dashboard/DB are never stopped here.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run via the existing sudo-capable SSH account}
operator_home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$operator_home" && test -d "$operator_home"
operator_group=$(id -gn "$operator")
staging=$operator_home/.gch-v43-deploy
target=/volume1/docker/garmin-coaching-hub
stack=$target/stack
backup_dir=$target/backups
report=$staging/job-activation-report.txt
compose() { docker compose --project-directory "$stack" "$@"; }
record() {
    printf '%s | %s\n' "$(date -u +%FT%TZ)" "$1" >> "$report"
    chown "$operator:$operator_group" "$report"
}
health() {
    for service in db auth rest api-gw web; do
        id=$(compose ps -q "$service") || return 1
        test -n "$id" || return 1
        state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id") || return 1
        case "$state" in 'true false healthy'|'true false none') ;; *) return 1 ;; esac
    done
    for name in scoutanalyzer homeassistant; do
        state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$name") || return 1
        case "$state" in 'true false healthy'|'true false none') ;; *) return 1 ;; esac
    done
}
sanitize() {
    python3 - "$1" "$2" <<'PY'
import re,sys
src,dst=sys.argv[1:]
useful=re.compile(r"(?i)^(?:.*\b(?:error|fatal|failed|denied|invalid|tls|ssl|dns|timeout|refused|unauthorized|authentication|committed|sync complete|no new records)\b.*|.*\b(?:activities|metric days)\s*[:=]\s*\d+\s*$)")
patterns=[(re.compile(r"(?i)\b(?:postgres(?:ql)?|https?)://[^\s'\"]+"),"[URL REDACTED]"),
          (re.compile(r"\bGCDC_[A-Za-z0-9_-]+"),"[GARMIN KEY REDACTED]"),
          (re.compile(r"(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+"),r"\1\2[REDACTED]")]
with open(src,encoding="utf-8",errors="replace") as inp, open(dst,"w",encoding="utf-8") as out:
    for line in inp:
        if not useful.search(line): continue
        for pattern,replacement in patterns: line=pattern.sub(replacement,line)
        if re.search(r"(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)",line):
            line="[SENSITIVE LINE SUPPRESSED]\n"
        line=re.sub(r"\b[A-Z][a-z]+\s+[A-Z][a-z]+\b", "[PERSON REDACTED]", line)
        out.write(line[:300])
PY
    chmod 0600 "$2"
    chown "$operator:$operator_group" "$2"
}
resources_begin() {
    start_available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    start_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
    test "$start_available" -ge 307200
    health
}
observe_job() {
    name=$1
    raw=$2
    pid=$3
    job_swap_start=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
    while kill -0 "$pid" 2>/dev/null; do
        available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
        printf '%s available_kib=%s swapout_pages=%s\n' "$(date -u +%FT%TZ)" "$available" "$(awk '$1=="pswpout" {print $2}' /proc/vmstat)" >> "$staging/resources-$name.log"
        docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' >> "$staging/resources-$name.log" 2>/dev/null || true
        if [ "$available" -lt 153600 ]; then
            record "$name reached low-memory stop threshold"
            for id in $(docker ps -q --filter label=com.docker.compose.project=garmin-v43 --filter label=com.docker.compose.service=writer); do
                docker stop --time 5 "$id" >/dev/null 2>&1 || true
            done
            kill "$pid" 2>/dev/null || true
            break
        fi
        health || { record "$name observed an unhealthy service"; break; }
        sleep 5
    done
    set +e
    wait "$pid"
    job_rc=$?
    set -e
    sanitize "$raw" "$staging/$name-sanitized.log"
    printf '%s exit=%s\n' "$name" "$job_rc" >> "$staging/$name-sanitized.log"
    job_swap_end=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
    printf 'swapout_pages=%s\n' "$((job_swap_end-job_swap_start))" >> "$staging/resources-$name.log"
    chown "$operator:$operator_group" "$staging/resources-$name.log"
    if [ "$((job_swap_end-job_swap_start))" -gt 16384 ]; then
        record "$name swap-out exceeded 64 MiB"
        return 1
    fi
    return 0
}
inventory() {
    compose exec -T db psql -X -U supabase_admin -d postgres -Atc \
      "SELECT (SELECT count(*) FROM auth.users),(SELECT count(*) FROM dashboard_private.allowed_users),(SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics),(SELECT count(DISTINCT activity_id) FROM coaching.garmin_activities);" | tr -d '\r'
}
stop_with_report() {
    record "STOP stage=$1 reason=$2"
    printf '%s\n' "Stopped at $1. Dashboard remains running; no schedules activated. Report: ~/.gch-v43-deploy/job-activation-report.txt"
    exit 1
}

if [ "$(id -u)" -ne 0 ] || [ ! -f "$target/blocked" ] || [ -e /etc/cron.d/garmin-coaching-hub ]; then
    echo 'Precondition failed' >&2; exit 2
fi
test "$(compose ps -q | wc -l)" -eq 5 || { echo 'Dashboard stack is not fully running' >&2; exit 2; }
test -d "$backup_dir" || mkdir -m 0700 "$backup_dir"
test "$(docker volume ls -q --filter label=com.docker.compose.project=garmin-v43 | sort | tr '\n' ' ')" = 'garmin-v43_db-config garmin-v43_db-data ' || exit 2
health || { echo 'Container health precondition failed' >&2; exit 2; }
before=$(inventory) || exit 2
test "$(printf '%s' "$before" | cut -d '|' -f 3)" -ge 122 || exit 2
test "$(printf '%s' "$before" | cut -d '|' -f 4)" -ge 338 || exit 2
test "$(printf '%s' "$before" | cut -d '|' -f 3)" = "$(printf '%s' "$before" | cut -d '|' -f 5)" || exit 2
: > "$report"
chmod 0600 "$report"
chown "$operator:$operator_group" "$report"
record "Preflight passed; inventory_auth_allowlist_activities_metrics=$before"

# One writer test with a common lock. Its raw output is root-only and removed after redaction.
stage=writer
resources_begin || stop_with_report "$stage" 'resource or service-health gate'
raw=$(mktemp "$staging/.writer.XXXXXXXX")
set +e
flock -n "$target/job.lock" sh "$stack/source/deploy/self-hosted/run-writer.sh" "$stack" sync >"$raw" 2>&1 &
pid=$!
observe_job writer "$raw" "$pid" || stop_with_report writer 'resource monitor failed'
set -e
rm -f "$raw"
writer_rc=$(tail -n 1 "$staging/writer-sanitized.log" | sed -n 's/.*exit=//p')
test "$writer_rc" = 0 || stop_with_report writer 'writer returned nonzero; dashboard kept active'
after=$(inventory) || stop_with_report writer 'inventory query failed'
test "$(printf '%s' "$after" | cut -d '|' -f 3)" = "$(printf '%s' "$after" | cut -d '|' -f 5)" || stop_with_report writer 'activity uniqueness check failed'
test "$(printf '%s' "$after" | cut -d '|' -f 3)" -ge "$(printf '%s' "$before" | cut -d '|' -f 3)" || stop_with_report writer 'activity count decreased'
test "$(printf '%s' "$after" | cut -d '|' -f 4)" -ge "$(printf '%s' "$before" | cut -d '|' -f 4)" || stop_with_report writer 'metric count decreased'
health || stop_with_report writer 'service-health check failed'
record "One writer test passed; inventory_before=$before inventory_after=$after"

# Backup runs only after the writer released the shared flock lock.
stage=backup
raw=$(mktemp "$staging/.backup.XXXXXXXX")
set +e
flock -n "$target/job.lock" sh "$stack/source/deploy/self-hosted/backup.sh" "$stack" "$backup_dir" >"$raw" 2>&1 &
pid=$!
observe_job backup "$raw" "$pid" || stop_with_report backup 'resource monitor failed'
set -e
rm -f "$raw"
backup_rc=$(tail -n 1 "$staging/backup-sanitized.log" | sed -n 's/.*exit=//p')
test "$backup_rc" = 0 || stop_with_report backup 'backup job failed'
newest=$(ls -1dt "$backup_dir"/gch-* 2>/dev/null | head -1)
test -n "$newest" && test -s "$newest/database.dump" && test -s "$newest/SHA256SUMS" || stop_with_report backup 'backup artifact missing'
(cd "$newest" && sha256sum -c SHA256SUMS >/dev/null) || stop_with_report backup 'backup checksum failed'
compose exec -T db pg_restore --list < "$newest/database.dump" >/dev/null || stop_with_report backup 'backup TOC invalid'
record 'Backup created; SHA-256 and pg_restore TOC verified'

# Isolated restore has no network and its container is always removed, never its source volumes.
stage=isolated_restore
resources_begin || stop_with_report "$stage" 'insufficient memory for isolated restore'
restore_name=gch-offline-restore-$(date +%s)
restore_pass=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
# The container data directory remains in its disposable writable layer. No
# production Docker volume is attached to the temporary database.
set --
for pair in 'roles.sql:init-scripts/99-roles.sql' 'jwt.sql:init-scripts/99-jwt.sql' \
            'webhooks.sql:init-scripts/98-webhooks.sql' '_supabase.sql:migrations/97-_supabase.sql' \
            'logs.sql:migrations/99-logs.sql' 'pooler.sql:migrations/99-pooler.sql' \
            'realtime.sql:migrations/99-realtime.sql'; do
    file=${pair%%:*}; dest=${pair#*:}
    set -- "$@" --mount "type=bind,source=$stack/volumes/db/$file,target=/docker-entrypoint-initdb.d/$dest,readonly"
done
set +e
docker run --rm -d --network none --name "$restore_name" -e POSTGRES_PASSWORD="$restore_pass" -e JWT_EXP=3600 \
  "$@" --mount "type=bind,source=$newest,target=/backup,readonly" garmin-v43-db:latest \
  postgres -c config_file=/etc/postgresql/postgresql.conf >/dev/null
launch_rc=$?
set -e
test "$launch_rc" -eq 0 || stop_with_report isolated_restore 'temporary database failed to start'
cleanup_restore() { docker stop "$restore_name" >/dev/null 2>&1 || true; }
restore_active=1
trap 'if [ "${restore_active:-0}" -eq 1 ]; then cleanup_restore; fi' EXIT HUP INT TERM
attempt=1
while [ "$attempt" -le 40 ]; do
    docker exec "$restore_name" pg_isready -h 127.0.0.1 -q && break
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    if [ "$available" -lt 153600 ]; then cleanup_restore; stop_with_report isolated_restore 'memory threshold reached' ; fi
    health || { cleanup_restore; stop_with_report isolated_restore 'existing service health changed'; }
    sleep 3
    attempt=$((attempt+1))
done
if [ "$attempt" -gt 40 ]; then cleanup_restore; stop_with_report isolated_restore 'temporary database readiness timeout'; fi
docker exec "$restore_name" psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE gch_writer NOLOGIN' >/dev/null || { cleanup_restore; stop_with_report isolated_restore 'role setup failed'; }
docker exec -i "$restore_name" pg_restore -U supabase_admin -d postgres --clean --if-exists --single-transaction --exit-on-error < "$newest/database.dump" >/dev/null 2>&1
restore_rc=$?
set -e
if [ "$restore_rc" -ne 0 ]; then cleanup_restore; stop_with_report isolated_restore "pg_restore exit=$restore_rc"; fi
restored=$(docker exec "$restore_name" psql -X -U supabase_admin -d postgres -Atc "SELECT (SELECT count(*) FROM auth.users),(SELECT count(*) FROM dashboard_private.allowed_users),(SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics),(SELECT count(DISTINCT activity_id) FROM coaching.garmin_activities);" | tr -d '\r')
cleanup_restore
restore_active=0
trap - EXIT HUP INT TERM
test "$restored" = "$after" || stop_with_report isolated_restore 'restored inventory differs'
health || stop_with_report isolated_restore 'existing service health changed'
record "Network-isolated restore passed; inventory=$restored"

# Retain seven newest backups only after new backup and isolated restore are verified.
ls -1dt "$backup_dir"/gch-* | tail -n +8 | while IFS= read -r old; do
    case "$old" in "$backup_dir"/gch-*) test -s "$old/SHA256SUMS" && rm -r -- "$old" ;; esac
done

# A five-minute idle observation catches resource pressure before automation.
stage=stability
start_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
sample=1
while [ "$sample" -le 10 ]; do
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    test "$available" -ge 153600 || stop_with_report stability 'available RAM below 150 MiB'
    health || stop_with_report stability 'service health changed'
    sleep 30
    sample=$((sample+1))
done
end_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
test "$((end_swap-start_swap))" -le 16384 || stop_with_report stability 'swap-out exceeded 64 MiB in five minutes'

# Schedule only after writer, backup, isolated restore and stability gates pass.
stage=scheduling
cat > /etc/cron.d/garmin-coaching-hub <<EOF
MAILTO=""
PATH=/var/packages/ContainerManager/target/usr/bin:/usr/syno/bin:/usr/bin:/bin
30 2 * * * root sh $staging/nas-jobs.sh $target sync
30 5 * * * root sh $staging/nas-jobs.sh $target backup
EOF
chmod 0644 /etc/cron.d/garmin-coaching-hub
record "Automation enabled after all gates; RAM available_kib=$available swapout_pages=$((end_swap-start_swap)); inventory=$after"
record 'Retention: seven latest verified backup directories'
printf '%s\n' 'Writer, backup, isolated restore and scheduling passed. Sanitized report in ~/.gch-v43-deploy/job-activation-report.txt'
