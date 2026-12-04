#!/bin/sh
# Finish a verified restored personal NAS database without restoring it again.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through sudo}
operator_home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$operator_home" && test -d "$operator_home"
operator_group=$(id -gn "$operator")
staging=$operator_home/.gch-v43-deploy
target=/volume1/docker/garmin-coaching-hub
report=$staging/finish-report.txt
compose() { docker compose --project-directory "$target/stack" "$@"; }
record() {
    printf '%s | %s\n' "$(date -u +%FT%TZ)" "$1" >> "$report"
    chown "$operator:$operator_group" "$report"
}
abort() {
    code=$?
    trap - EXIT
    record "STOP stage=$stage exit=$code"
    : > "$target/blocked"
    rm -f /etc/cron.d/garmin-coaching-hub
    compose down >/dev/null 2>&1 || true
    record 'Own Garmin stack stopped; restored DB volume and PC fallback preserved'
    exit "$code"
}
health_gate() {
    for container in $baseline_ids $(compose ps -q); do
        state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
        case "$state" in 'true false healthy'|'true false none') ;; *) return 1 ;; esac
    done
}
wait_services() {
    attempt=1
    while [ "$attempt" -le 36 ]; do
        running=$(compose ps -q | wc -l)
        if [ "$running" -eq 5 ] && health_gate; then return 0; fi
        sleep 5
        attempt=$((attempt+1))
    done
    return 1
}
measure_job() {
    mode=$1
    samples=$target/resource-$mode.log
    : > "$samples"
    before_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
    sh "$target/stack/source/deploy/self-hosted/nas-jobs.sh" "$target" "$mode" &
    job=$!
    while kill -0 "$job" 2>/dev/null; do
        printf '%s available_kib=%s swapout_pages=%s\n' "$(date -u +%FT%TZ)" \
            "$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)" \
            "$(awk '$1=="pswpout" {print $2}' /proc/vmstat)" >> "$samples"
        docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' >> "$samples" 2>/dev/null || true
        available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
        if [ "$available" -lt 153600 ]; then
            record "Memory pressure during $mode"
            compose down >/dev/null 2>&1 || true
            kill "$job" 2>/dev/null || true
            wait "$job" 2>/dev/null || true
            return 1
        fi
        sleep 5
    done
    wait "$job"
    after_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
    test "$((after_swap-before_swap))" -le 16384
    health_gate
}

test "$(id -u)" -eq 0
test -f "$target/blocked" && test ! -e /etc/cron.d/garmin-coaching-hub
expected=$(cat "$target/backup/expected-inventory.txt")
expected_tail="$(printf '%s' "$expected" | cut -d '|' -f 3,4)|$(printf '%s' "$expected" | cut -d '|' -f 2)"
grep -Fqx "garmin_and_allowlist=$expected_tail" "$staging/restore-state.txt"
(cd "$target/backup" && sha256sum -c SHA256SUMS >/dev/null)
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
test "$available" -ge 409600
baseline_ids=$(docker ps -q)
for container in $baseline_ids; do
    state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")
    case "$state" in 'true false healthy'|'true false none') ;; *) exit 1 ;; esac
done
: > "$report"
stage=restored_database
trap abort EXIT
record 'Verified previous restore inventory and backup checksum; starting existing DB'
compose up -d --no-build db >/dev/null 2>&1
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
actual=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')
test "$actual" = "$expected"
security=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "SELECT NOT has_schema_privilege('anon','coaching','USAGE'),NOT has_schema_privilege('authenticated','coaching','USAGE'),NOT has_table_privilege('anon','coaching.garmin_activities','SELECT'),NOT has_table_privilege('authenticated','coaching.garmin_activities','SELECT'),NOT has_table_privilege('anon','coaching.garmin_daily_metrics','SELECT'),NOT has_table_privilege('authenticated','coaching.garmin_daily_metrics','SELECT'),NOT has_schema_privilege('gch_writer','planning_private','USAGE'),to_regprocedure('public.dashboard_data()') IS NOT NULL;")
test "$security" = 't|t|t|t|t|t|t|t'
record "Restored inventory $actual; direct Garmin ACL and Planning isolation passed"

stage=application
compose up -d --no-build >/dev/null 2>&1
wait_services
python3 "$target/stack/source/deploy/self-hosted/smoke.py" "$target/stack" >/dev/null 2>&1
record 'Frontend, Auth, anonymous denial and RPC smoke passed'

stage=resources
start_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
sample=1
while [ "$sample" -le 10 ]; do
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    test "$available" -ge 153600
    health_gate
    sleep 30
    sample=$((sample+1))
done
end_swap=$(awk '$1=="pswpout" {print $2}' /proc/vmstat)
test "$((end_swap-start_swap))" -le 16384
record "Five-minute resource gate passed; available_kib=$available swapout_pages=$((end_swap-start_swap))"

stage=sync
mkdir -p -m 0700 "$target/backups"
rm -f "$target/blocked"
measure_job sync
after=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')
record "Controlled Garmin sync passed; inventory $after"

stage=backup
measure_job backup
record 'First NAS backup, TOC and checksum verified'

stage=restart
compose restart >/dev/null 2>&1
wait_services
python3 "$target/stack/source/deploy/self-hosted/smoke.py" "$target/stack" >/dev/null 2>&1
test "$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "$query" | tr -d '\r')" = "$after"
record 'Controlled restart, authentication, RPC and data persistence passed'

stage=schedule
cat > /etc/cron.d/garmin-coaching-hub <<EOF
MAILTO=""
PATH=/var/packages/ContainerManager/target/usr/bin:/usr/syno/bin:/usr/bin:/bin
30 2 * * * root sh $target/stack/source/deploy/self-hosted/nas-jobs.sh $target sync
30 5 * * * root sh $target/stack/source/deploy/self-hosted/nas-jobs.sh $target backup
EOF
chmod 0644 /etc/cron.d/garmin-coaching-hub
ps -ef | grep -q '[c]rond -n'
cp "$target/resource-sync.log" "$staging/resource-sync.log"
cp "$target/resource-backup.log" "$staging/resource-backup.log"
chown "$operator:$operator_group" "$staging/resource-sync.log" "$staging/resource-backup.log"
trap - EXIT
record 'NAS personal V4.3 installed; PC fallback remains available'
printf '%s\n' 'NAS completion report is in ~/.gch-v43-deploy/finish-report.txt'
