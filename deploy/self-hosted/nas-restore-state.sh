#!/bin/sh
# Inspect the preserved database after an interrupted restore, without retrying it.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through sudo}
home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$home" && test -d "$home/.gch-v43-deploy"
stack=/volume1/docker/garmin-coaching-hub/stack
report=$home/.gch-v43-deploy/restore-state.txt
compose() { docker compose --project-directory "$stack" "$@"; }
test -f /volume1/docker/garmin-coaching-hub/blocked
grep -q 'STOP stage=restore exit=1' "$home/.gch-v43-deploy/resume-report.txt"
: > "$report"
chown "$operator:$(id -gn "$operator")" "$report"
printf 'mode=read-only-inventory\n' >> "$report"
compose up -d --no-build db >/dev/null 2>&1
trap 'compose down >/dev/null 2>&1 || true' EXIT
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
query="SELECT (SELECT count(*) FROM pg_roles WHERE rolname='gch_writer'),to_regnamespace('coaching') IS NOT NULL,to_regclass('coaching.garmin_activities') IS NOT NULL,(SELECT count(*) FROM auth.users);"
compose exec -T db psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -At -c 'BEGIN READ ONLY' -c "$query" -c 'COMMIT' | grep -E '^[0-9]+\|[tf]\|[tf]\|[0-9]+$' | sed 's/^/role_schema_table_auth=/' >> "$report"
table_exists=$(compose exec -T db psql -X -U supabase_admin -d postgres -Atc "SELECT to_regclass('coaching.garmin_activities') IS NOT NULL;" | tr -d '\r')
if [ "$table_exists" = t ]; then
    compose exec -T db psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -At -c 'BEGIN READ ONLY' -c "SELECT (SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics),(SELECT count(*) FROM dashboard_private.allowed_users);" -c 'COMMIT' | grep -E '^[0-9]+\|[0-9]+\|[0-9]+$' | sed 's/^/garmin_and_allowlist=/' >> "$report"
fi
if compose run --rm --no-deps bootstrap python -c 'import os,psycopg; c=psycopg.connect(host="db",dbname="postgres",user="postgres",password=os.environ["GCH_DB_PASSWORD"]); c.execute("SELECT 1"); c.close()' >/dev/null 2>&1; then
    printf 'bootstrap_db_auth=ok\n' >> "$report"
else
    printf 'bootstrap_db_auth=failed\n' >> "$report"
fi
if compose exec -T db pg_restore --list < /volume1/docker/garmin-coaching-hub/backup/database.dump >/dev/null 2>&1; then
    printf 'dump_toc=ok\n' >> "$report"
else
    printf 'dump_toc=failed\n' >> "$report"
fi
printf 'available_kib=%s\n' "$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)" >> "$report"
compose down >/dev/null 2>&1
trap - EXIT
printf 'own_stack=stopped_after_diagnosis\n' >> "$report"
chown "$operator:$(id -gn "$operator")" "$report"
printf '%s\n' 'Read-only restore-state report saved in private SSH home'
