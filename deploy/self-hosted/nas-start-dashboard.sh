#!/bin/sh
# Start only the V4.3 dashboard stack over the existing restored database.
# No writer, restore, bootstrap, cron changes, or volume recreation.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through an existing sudo session}
operator_home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$operator_home" && test -d "$operator_home"
operator_group=$(id -gn "$operator")
staging=$operator_home/.gch-v43-deploy
target=/volume1/docker/garmin-coaching-hub
stack=$target/stack
report=$staging/dashboard-start-report.txt
compose() { docker compose --project-directory "$stack" "$@"; }
record() {
    printf '%s | %s\n' "$(date -u +%FT%TZ)" "$1" >> "$report"
    chown "$operator:$operator_group" "$report"
}
abort() {
    code=$?
    trap - EXIT
    record "STOP stage=$stage exit=$code"
    exit "$code"
}
wait_services() {
    attempt=1
    while [ "$attempt" -le 36 ]; do
        running=$(compose ps -q | wc -l)
        if [ "$running" -eq 5 ]; then
            healthy=1
            for container in $(compose ps -q); do
                state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
                case "$state" in 'true false healthy'|'true false none') ;; *) healthy=0 ;; esac
            done
            [ "$healthy" -eq 1 ] && return 0
        fi
        sleep 5
        attempt=$((attempt+1))
    done
    return 1
}

test "$(id -u)" -eq 0
test -d "$stack" && test -f "$stack/compose.yaml" && test -f "$target/blocked"
test ! -e /etc/cron.d/garmin-coaching-hub
test "$(docker volume ls -q --filter label=com.docker.compose.project=garmin-v43 | sort | tr '\n' ' ')" = 'garmin-v43_db-config garmin-v43_db-data '
test -f "$target/backup/database.dump"
(cd "$target/backup" && sha256sum -c SHA256SUMS >/dev/null)
compose config --quiet >/dev/null 2>&1
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
test "$available" -ge 409600
baseline_ids=$(docker ps -q)
for container in $baseline_ids; do
    state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
    case "$state" in 'true false healthy'|'true false none') ;; *) exit 1 ;; esac
done

db_state=$(compose ps -q db)
if [ -z "$db_state" ]; then
    compose up -d --no-build db >/dev/null 2>&1
fi
attempt=1
while [ "$attempt" -le 36 ]; do
    db_id=$(compose ps -q db)
    if [ -n "$db_id" ]; then
        state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{.State.Health.Status}}' "$db_id")
        if [ "$state" = 'true false healthy' ]; then break; fi
        case "$state" in 'false '*|'true true '*) exit 1 ;; esac
    fi
    sleep 5
    attempt=$((attempt+1))
done
test "$attempt" -le 36
query="SELECT (SELECT count(*) FROM auth.users),(SELECT count(*) FROM dashboard_private.allowed_users),(SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics);"
inventory=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')
expected=$(cat "$target/backup/expected-inventory.txt")
test "$inventory" = "$expected"
test "$(printf '%s' "$inventory" | cut -d '|' -f 3)" -ge 122
test "$(printf '%s' "$inventory" | cut -d '|' -f 4)" -ge 338
security=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "SELECT NOT has_schema_privilege('anon','coaching','USAGE'),NOT has_schema_privilege('authenticated','coaching','USAGE'),NOT has_table_privilege('anon','coaching.garmin_activities','SELECT'),NOT has_table_privilege('authenticated','coaching.garmin_activities','SELECT'),NOT has_table_privilege('anon','coaching.garmin_daily_metrics','SELECT'),NOT has_table_privilege('authenticated','coaching.garmin_daily_metrics','SELECT'),to_regprocedure('public.dashboard_data()') IS NOT NULL;")
test "$security" = 't|t|t|t|t|t|t'

stage=application_start
: > "$report"
trap abort EXIT
record "Existing DB healthy; inventory $inventory and dashboard ACL verified"
compose up -d --no-build db auth rest api-gw web >/dev/null 2>&1
wait_services
stage=auth_rpc
python3 "$stack/source/deploy/self-hosted/smoke.py" "$stack" >/dev/null 2>&1
record 'Auth, anonymous denial and dashboard RPC smoke passed'

stage=resources
start_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
sample=1
while [ "$sample" -le 10 ]; do
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    test "$available" -ge 153600
    for container in $baseline_ids $(compose ps -q); do
        state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
        case "$state" in 'true false healthy'|'true false none') ;; *) exit 1 ;; esac
    done
    sleep 30
    sample=$((sample+1))
done
end_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
test "$((end_swap-start_swap))" -le 16384

stage=complete
record "Dashboard stack healthy; inventory $inventory; available_kib=$available; swapout_pages=$((end_swap-start_swap))"
record 'Writer deliberately stopped; no cron configured'
trap - EXIT
printf '%s\n' 'Dashboard stack started; report: ~/.gch-v43-deploy/dashboard-start-report.txt'
