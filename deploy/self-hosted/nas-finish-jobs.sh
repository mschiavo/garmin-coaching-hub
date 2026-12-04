#!/bin/sh
# Continue after the verified writer and backup; restore, observe, then schedule.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through the established sudo-capable account}
operator_home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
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
inspect_health() {
    name=$1
    id=$2
    format='{{.State.Running}}|{{.State.OOMKilled}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}'
    values=$(docker inspect --format "$format" "$id") || { echo "container=$name reason=inspect-failed"; return 1; }
    set -- $(printf '%s' "$values" | tr '|' ' ')
    set +e
    result=$(python3 "$staging/container-health.py" "$name" "$1" "$2" "$3" "$4")
    rc=$?
    set -e
    printf '%s\n' "$result"
    return "$rc"
}
health_status() {
    result=0
    for service in db auth rest api-gw web; do
        id=$(compose ps -q "$service") || { echo "container=$service reason=compose-lookup-failed"; return 1; }
        [ -n "$id" ] || { echo "container=$service reason=container-missing"; return 1; }
        if inspect_health "$service" "$id"; then :; else rc=$?; [ "$rc" -eq 2 ] && [ "$result" -eq 0 ] && result=2; [ "$rc" -eq 1 ] && result=1; fi
    done
    for name in scoutanalyzer homeassistant; do
        if inspect_health "$name" "$name"; then :; else rc=$?; [ "$rc" -eq 2 ] && [ "$result" -eq 0 ] && result=2; [ "$rc" -eq 1 ] && result=1; fi
    done
    return "$result"
}
wait_health() {
    attempt=1
    while [ "$attempt" -le 40 ]; do
        set +e
        result=$(health_status 2>&1)
        rc=$?
        set -e
        if [ "$rc" -eq 0 ]; then printf '%s\n' "$result"; return 0; fi
        if [ "$rc" -eq 1 ]; then printf '%s\n' "$result"; return 1; fi
        sleep 3
        attempt=$((attempt+1))
    done
    printf '%s\n' "$result"
    return 2
}
stop_at() {
    record "STOP stage=$1 reason=$2"
    printf 'Stopped at %s. Dashboard remains running; cron unchanged. Details: ~/.gch-v43-deploy/job-activation-report.txt\n' "$1"
    exit 1
}

test "$(id -u)" -eq 0
grep -q 'One writer test passed' "$report"
grep -q 'Backup created; SHA-256 and pg_restore TOC verified' "$report"
test ! -e /etc/cron.d/garmin-coaching-hub
test "$(compose ps -q | wc -l)" -eq 5
record 'Resume-only mode; writer and backup artifacts already verified'
health_log=$(health_status 2>&1) || stop_at preflight "$health_log"
record "Persistent container health passed: $health_log"

newest=$(ls -1dt "$backup_dir"/gch-* 2>/dev/null | head -1)
test -n "$newest" || stop_at backup 'no backup directory found'
(cd "$newest" && sha256sum -c SHA256SUMS >/dev/null) || stop_at backup 'latest backup checksum failed'
compose exec -T db pg_restore --list < "$newest/database.dump" >/dev/null || stop_at backup 'latest backup TOC failed'
query="SELECT (SELECT count(*) FROM auth.users),(SELECT count(*) FROM dashboard_private.allowed_users),(SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics),(SELECT count(DISTINCT activity_id) FROM coaching.garmin_activities);"
expected=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')
test "$expected" = '1|1|122|338|122' || stop_at source_inventory 'unexpected production inventory'

available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
test "$available" -ge 307200 || stop_at restore_preflight "available_kib=$available below 307200"
swap_start=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
restore_name=gch-offline-restore-$(date +%s)
restore_pass=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
set --
for pair in 'roles.sql:init-scripts/99-roles.sql' 'jwt.sql:init-scripts/99-jwt.sql' \
            'webhooks.sql:init-scripts/98-webhooks.sql' '_supabase.sql:migrations/97-_supabase.sql' \
            'logs.sql:migrations/99-logs.sql' 'pooler.sql:migrations/99-pooler.sql' \
            'realtime.sql:migrations/99-realtime.sql'; do
    file=${pair%%:*}; dest=${pair#*:}
    test -s "$stack/volumes/db/$file" || stop_at restore_init "missing $file"
    set -- "$@" --mount "type=bind,source=$stack/volumes/db/$file,target=/docker-entrypoint-initdb.d/$dest,readonly"
done
docker run --rm -d --network none --name "$restore_name" -e POSTGRES_PASSWORD="$restore_pass" -e JWT_EXP=3600 \
    "$@" --mount "type=bind,source=$newest,target=/backup,readonly" garmin-v43-db:latest \
    postgres -c config_file=/etc/postgresql/postgresql.conf >/dev/null || stop_at restore_start 'temporary container creation failed'
cleanup_restore() { docker stop "$restore_name" >/dev/null 2>&1 || true; }
trap 'cleanup_restore' EXIT HUP INT TERM
mounts=$(docker inspect --format '{{.HostConfig.NetworkMode}}|{{range .Mounts}}{{.Type}}:{{.Source}}:{{.Destination}}:{{.RW}};{{end}}' "$restore_name")
network=${mounts%%|*}
test "$network" = none || { cleanup_restore; stop_at restore_isolation 'temporary database is not network isolated'; }
case "$mounts" in *'garmin-v43_db-data'*|*'/var/lib/postgresql/data'*) cleanup_restore; stop_at restore_isolation 'production data volume attached' ;; esac
case "$mounts" in *'volume:'*) cleanup_restore; stop_at restore_isolation 'unexpected Docker volume attached' ;; esac
attempt=1
while [ "$attempt" -le 40 ]; do
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    [ "$available" -ge 153600 ] || { cleanup_restore; stop_at restore_memory "available_kib=$available"; }
    set +e
    health_log=$(health_status 2>&1)
    health_rc=$?
    set -e
    if [ "$health_rc" -eq 1 ]; then cleanup_restore; stop_at restore_service_health "$health_log"; fi
    if docker exec "$restore_name" pg_isready -h 127.0.0.1 -q; then break; fi
    sleep 3
    attempt=$((attempt+1))
done
test "$attempt" -le 40 || { cleanup_restore; stop_at restore_startup 'temporary PostgreSQL not ready after 120 seconds'; }
docker exec "$restore_name" psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE gch_writer NOLOGIN' >/dev/null || { cleanup_restore; stop_at restore_roles 'bootstrap roles unavailable'; }
set +e
docker exec -i "$restore_name" pg_restore -U supabase_admin -d postgres --clean --if-exists --single-transaction --exit-on-error < "$newest/database.dump" >/dev/null 2>&1
restore_rc=$?
set -e
[ "$restore_rc" -eq 0 ] || { cleanup_restore; stop_at restore_pg_restore "exit=$restore_rc"; }
restored=$(docker exec "$restore_name" psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')
cleanup_restore
trap - EXIT HUP INT TERM
[ "$restored" = "$expected" ] || stop_at restore_inventory "expected=$expected restored=$restored"
set +e
health_log=$(wait_health 2>&1)
health_rc=$?
set -e
[ "$health_rc" -eq 0 ] || stop_at post_restore_health "$health_log"
swap_end=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
[ "$((swap_end-swap_start))" -le 16384 ] || stop_at restore_swap "swapout_pages=$((swap_end-swap_start))"
record "Isolated restore passed; inventory=$restored; network=none; production_volume=not-mounted"

sample=1
stability_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
while [ "$sample" -le 10 ]; do
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    [ "$available" -ge 153600 ] || stop_at stability "available_kib=$available below 153600"
    health_log=$(health_status 2>&1) || stop_at stability_health "$health_log"
    sleep 30
    sample=$((sample+1))
done
stability_end=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
[ "$((stability_end-stability_swap))" -le 16384 ] || stop_at stability_swap "swapout_pages=$((stability_end-stability_swap))"

cat > /etc/cron.d/garmin-coaching-hub <<EOF
MAILTO=""
PATH=/var/packages/ContainerManager/target/usr/bin:/usr/syno/bin:/usr/bin:/bin
30 2 * * * root sh $staging/nas-jobs.sh $target sync
30 5 * * * root sh $staging/nas-jobs.sh $target backup
EOF
chmod 0644 /etc/cron.d/garmin-coaching-hub
grep -Fq "30 2 * * * root sh $staging/nas-jobs.sh $target sync" /etc/cron.d/garmin-coaching-hub || stop_at scheduling 'sync cron line missing'
grep -Fq "30 5 * * * root sh $staging/nas-jobs.sh $target backup" /etc/cron.d/garmin-coaching-hub || stop_at scheduling 'backup cron line missing'
ps -ef | grep -q '[c]rond -n' || stop_at scheduling 'DSM cron daemon not running'
curl -fsS --max-time 10 http://127.0.0.1:8782/ -o /dev/null || stop_at dashboard 'HTTP check failed after scheduling'
record "Cron activated after verified restore; RAM_kib=$available swapout_pages=$((stability_end-stability_swap))"
record 'Cron follows NAS timezone Europe/Amsterdam, whose current CET/CEST schedule matches Europe/Rome'
record "Persistent service health: $health_log"
printf '%s\n' 'Restore, health and resource gates passed; schedules active.'
