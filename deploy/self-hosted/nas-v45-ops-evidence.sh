#!/bin/sh
# One-shot sanitized NAS diagnostics. No Garmin call or persistent service change.
set -u
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:/usr/syno/bin:/usr/bin:/bin
TARGET=/volume1/docker/garmin-coaching-hub
STACK=$TARGET/stack
COMPOSE=$STACK/compose.yaml
BACKUPS=$TARGET/backups
LOCK=$TARGET/job.lock
DOCKER=/var/packages/ContainerManager/target/usr/bin/docker
OPERATOR=${SUDO_USER:-slave}
RESULT=0
OPHOME=$(awk -F: -v u="$OPERATOR" '$1==u {print $6}' /etc/passwd)
[ "$(id -u)" -eq 0 ] || { echo 'blocked=requires_sudo'; exit 2; }
[ -n "$OPHOME" ] && [ -d "$OPHOME/.gch-v43-deploy" ] || { echo 'blocked=operator_staging_missing'; exit 2; }
[ -s "$COMPOSE" ] && [ -x "$DOCKER" ] || { echo 'blocked=compose_or_docker_missing'; exit 2; }
STAGE=$OPHOME/.gch-v43-deploy
TMP=$(mktemp -d "$STAGE/.v45-evidence-XXXXXXXX") || exit 2
chmod 0700 "$TMP"
REPORT=$STAGE/v45-evidence-$(date -u +%Y%m%dT%H%M%SZ).txt
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
exec 3>&1
exec >"$REPORT" 2>&1
chmod 0600 "$REPORT"
chown "$OPERATOR:$(id -gn "$OPERATOR")" "$REPORT"
compose() { "$DOCKER" compose --project-name garmin-v43 --project-directory "$STACK" --file "$COMPOSE" --profile '*' "$@"; }

echo "timestamp_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "compose=$COMPOSE project=garmin-v43 postgres=read_only"
echo 'persistent_changes=none garmin_api_calls=none cron_changes=none'

echo 'cron_configuration:'
CRON=/etc/cron.d/garmin-coaching-hub
if [ -r "$CRON" ]; then
  awk 'NF>=8 && $1 !~ /^#/ && tolower($0) ~ /(garmin|gch)/ {m=tolower($0); if(m~/backup/) k="backup"; else if(m~/sync|writer/) k="writer"; else k="other"; printf "schedule=%s %s %s %s %s kind=%s user=%s command=nas-jobs.sh\n",$1,$2,$3,$4,$5,k,$6}' "$CRON"
else echo 'schedule=missing_or_unreadable'; RESULT=1; fi
PID=''
for f in /run/crond.pid /var/run/crond.pid /run/cron.pid /var/run/cron.pid; do
  if [ -r "$f" ]; then p=$(cat "$f" 2>/dev/null || true); case "$p" in ''|*[!0-9]*) ;; *) if kill -0 "$p" 2>/dev/null; then PID=$p; break; fi ;; esac; fi
done
[ -n "$PID" ] && echo 'cron_daemon=running' || { echo 'cron_daemon=not_verified'; RESULT=1; }

echo 'job_status_latest:'
STATUS=$TARGET/job-status.log
if [ -r "$STATUS" ]; then
  awk '$2=="sync"||$2=="backup"{r=$3=="OK"?"success":($3=="FAILED"?"failed":"unknown");x="not_recorded";for(i=1;i<=NF;i++)if($i~/^exit=/){split($i,a,"=");x=a[2]}v[$2]=$1 "|" r "|" x}END{for(k in v)print k "|" v[k]}' "$STATUS" | sort
  awk '$2=="sync"&&$3=="OK"{last=$1}END{if(last)print "last_successful_sync_utc=" last;else print "last_successful_sync=not_recorded"}' "$STATUS"
  LAST_SYNC=$(awk '$2=="sync"{r=$3}END{print r}' "$STATUS")
  LAST_BACKUP=$(awk '$2=="backup"{r=$3}END{print r}' "$STATUS")
  [ "$LAST_SYNC" = OK ] || RESULT=1
  [ "$LAST_BACKUP" = OK ] || RESULT=1
else echo 'status_log=missing_or_unreadable'; RESULT=1; fi
for mode in sync backup; do
  LOG=$(ls -1t "$TARGET"/job-logs/"$mode"-*.log 2>/dev/null | sed -n '1p')
  if [ -n "$LOG" ] && [ -r "$LOG" ]; then
    echo "${mode}_sanitized_log=$(basename "$LOG")"
    # nas-jobs.sh already sanitizes these files; suppress URLs/tokens once more and bound output.
    tail -n 16 "$LOG" | sed -E 's#(postgres(ql)?|https?)://[^[:space:]\047\"]+#\1://[URL REDACTED]#g; s/GCDC_[A-Za-z0-9_-]+/[GARMIN KEY REDACTED]/g; s/(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)([[:space:]]*[:=][[:space:]]*)[^ ,;]+/\1\2[REDACTED]/Ig; s/[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}/[EMAIL REDACTED]/g' | cut -c1-300
  else echo "${mode}_sanitized_log=missing_or_unreadable"; [ "$mode" = sync ] && RESULT=1; fi
done

echo 'database_inventory_read_only:'
DB=$(compose ps -q db 2>/dev/null | sed -n '1p')
if [ -z "$DB" ]; then echo 'db_container=not_running'; RESULT=1; else
  "$DOCKER" exec "$DB" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -At <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'postgres='||current_setting('server_version')||' db='||current_database();
SELECT 'activities='||count(*)||' latest_activity_date='||coalesce(max(activity_date)::text,'none')||' latest_activity_sync_utc='||coalesce(to_char(max(synced_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'none') FROM coaching.garmin_activities;
SELECT 'metric_days='||count(*)||' latest_metric_date='||coalesce(max(metric_date)::text,'none')||' latest_metric_sync_utc='||coalesce(to_char(max(synced_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'none') FROM coaching.garmin_daily_metrics;
SELECT 'coverage_latest='||source||'|'||day||'|'||attempt_state||'|'||coalesce(error_code,'none')||'|attempt='||to_char(attempted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')||'|success='||coalesce(to_char(succeeded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'none') FROM (SELECT DISTINCT ON(source) source,day,attempt_state,error_code,attempted_at,succeeded_at FROM coaching.import_coverage ORDER BY source,attempted_at DESC) x ORDER BY source;
SELECT 'coverage_30d='||source||'|'||attempt_state||'|'||coalesce(error_code,'none')||'|n='||count(*)||'|last='||to_char(max(attempted_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') FROM coaching.import_coverage WHERE attempted_at>=now()-interval '30 days' GROUP BY source,attempt_state,error_code ORDER BY source,attempt_state,error_code;
COMMIT;
SQL
  SQL_RC=$?
  if [ "$SQL_RC" -ne 0 ]; then echo 'database_query=failed'; RESULT=1; fi
fi

echo 'latest_backup:'
B=$(ls -1dt "$BACKUPS"/gch-* 2>/dev/null | sed -n '1p')
if [ -n "$B" ] && [ -s "$B/database.dump" ] && [ -s "$B/SHA256SUMS" ]; then
  if (cd "$B" && sha256sum -c SHA256SUMS >/dev/null 2>&1) && compose exec -T db pg_restore --list < "$B/database.dump" >/dev/null 2>&1; then
    echo "backup=checksum_and_toc_verified name=$(basename "$B") bytes=$(wc -c < "$B/database.dump" | tr -d ' ') sha256=$(sha256sum "$B/database.dump" | awk '{print $1}')"
  else echo "backup=verification_failed name=$(basename "$B")"; RESULT=1; fi
else echo 'backup=missing_or_incomplete'; RESULT=1; fi

echo 'postgres_tls_certificate:'
if [ -n "$DB" ]; then
  DATA=$($DOCKER exec "$DB" psql -X -U postgres -d postgres -Atc 'SHOW data_directory' 2>/dev/null || true)
  CERT=$($DOCKER exec "$DB" psql -X -U postgres -d postgres -Atc 'SHOW ssl_cert_file' 2>/dev/null || true)
  KEY=$($DOCKER exec "$DB" psql -X -U postgres -d postgres -Atc 'SHOW ssl_key_file' 2>/dev/null || true)
  case "$CERT" in /*) ;; *) CERT=$DATA/$CERT ;; esac
  case "$KEY" in /*) ;; *) KEY=$DATA/$KEY ;; esac
  $DOCKER exec "$DB" psql -X -U postgres -d postgres -Atc "SELECT 'ssl='||current_setting('ssl')" 2>/dev/null || true
  if $DOCKER exec "$DB" openssl x509 -in "$CERT" -noout -subject -issuer -dates -fingerprint -sha256 -ext subjectAltName 2>/dev/null; then
    $DOCKER exec "$DB" stat -c 'server_key_mode=%a owner=%u:%g' "$KEY" 2>/dev/null || echo 'server_key_metadata=unavailable'
    if $DOCKER exec "$DB" openssl verify -purpose sslserver -verify_hostname db -CAfile "$CERT" "$CERT" >/dev/null 2>&1; then echo 'certificate_self_anchor_hostname_db=verified'; else echo 'certificate_self_anchor_hostname_db=not_verified'; fi
    if $DOCKER cp "$DB:$CERT" "$TMP/server.crt" >/dev/null 2>&1 && [ -s "$TMP/server.crt" ]; then
      chmod 0644 "$TMP/server.crt"
      SHA=$(sha256sum "$TMP/server.crt" | awk '{print $1}')
      CA=$STAGE/db-server-public-ca-$SHA.crt
      if [ ! -e "$CA" ]; then cp "$TMP/server.crt" "$CA" && chmod 0644 "$CA" && chown "$OPERATOR:$(id -gn "$OPERATOR")" "$CA"; fi
      if [ "$(sha256sum "$CA" | awk '{print $1}')" = "$SHA" ]; then echo "public_ca_artifact=$(basename "$CA") sha256=$SHA private_key_copied=no"; else echo 'public_ca_artifact=hash_conflict'; fi
      if compose config --format json > "$TMP/compose.json" 2>"$TMP/compose.err"; then
        chmod 0600 "$TMP/compose.json"
        python3 - "$TMP/compose.json" <<'PY'
import json,sys
from urllib.parse import urlsplit,parse_qs
cfg=json.load(open(sys.argv[1],encoding='utf-8')); w=cfg.get('services',{}).get('writer')
if not w: print('writer_service=missing'); raise SystemExit(0)
dsn=(w.get('environment') or {}).get('SUPABASE_DATABASE_URL','')
if not dsn:
 for f in w.get('env_file',[]) or []:
  path=f.get('path') if isinstance(f,dict) else f
  if not path: continue
  if path and not path.startswith('/'): path='/volume1/docker/garmin-coaching-hub/stack/'+path
  try:
   for line in open(path,encoding='utf-8'):
    if line.startswith('SUPABASE_DATABASE_URL='): dsn=line.split('=',1)[1].strip().strip('"\''); break
  except OSError: pass
  if dsn: break
try:
 u=urlsplit(dsn); q=parse_qs(u.query); host=u.hostname or 'unset'; mode=q.get('sslmode',['default'])[0]; ca=q.get('sslrootcert',['unset'])[0]
except Exception: host='unparsed'; mode='unknown'; ca='unknown'
vol=w.get('volumes') or []; priv=any('server.key' in str(v) for v in vol)
write=[v.get('target','?') for v in vol if isinstance(v,dict) and not v.get('read_only',False)]
ca_only=all(isinstance(v,dict) and v.get('read_only',False) and str(v.get('target','')).startswith('/etc/gch-ca') for v in vol)
print('writer_profile='+(','.join(w.get('profiles',[])) or 'default')+' image='+w.get('image','build-only')+' host='+host+' configured_sslmode='+mode+' configured_ca_path='+ca)
print('writer_private_key_mount='+('present' if priv else ('not_exposed_by_mounts' if ca_only else 'unverified_mount'))+' writable_mount_count='+str(len(write)))
for m in write: print('writer_writable_mount='+m)
PY
        SAFE=$(python3 - "$TMP/compose.json" <<'PY'
import json,sys
w=json.load(open(sys.argv[1],encoding='utf-8')).get('services',{}).get('writer') or {}; v=w.get('volumes') or []
print('missing' if not w else ('yes' if not any('server.key' in str(x) for x in v) and all(isinstance(x,dict) and x.get('read_only',False) and str(x.get('target','')).startswith('/etc/gch-ca') for x in v) else 'no'))
PY
)
        WRITER_IMAGE=$(python3 - "$TMP/compose.json" <<'PY'
import json,sys
c=json.load(open(sys.argv[1],encoding='utf-8')); w=c.get('services',{}).get('writer') or {}
print(w.get('image') or ((c.get('name') or '')+'-writer' if c.get('name') else ''))
PY
)
        if [ "$SAFE" = yes ] && [ -e "$LOCK" ] && command -v flock >/dev/null 2>&1; then
          TLS_CODE='import os,sys
from psycopg import connect
from psycopg.conninfo import conninfo_to_dict
try:
 p=conninfo_to_dict(os.environ["SUPABASE_DATABASE_URL"]); h=p.get("host","")
 if h != "db": print("writer_tls_probe=blocked host_mismatch"); sys.exit(23)
 configured=p.get("sslrootcert","")
 ca=configured if configured == "system" or os.path.isfile(configured) else "/tmp/gch-server.crt"
 p.update(sslmode="verify-full",sslrootcert=ca,connect_timeout=8)
 with connect(**p) as c:
  r=c.execute("SELECT current_database(), ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()").fetchone()
  if not r or r[1] is not True: print("writer_tls_probe=failed tls_not_active"); sys.exit(24)
  print("writer_tls_probe=passed host=db verify_full=on pg_stat_ssl=true ca_source="+("configured" if ca != "/tmp/gch-server.crt" else "server_certificate"))
except Exception as e:
 m=str(e).lower(); k="connection_error"
 for n,v in (("certificate verify failed","ca_or_certificate"),("could not read root certificate file","ca_missing"),("root certificate file","ca_missing"),("certificate has expired","certificate_expired"),("certificate is not yet valid","certificate_not_yet_valid"),("does not match","hostname_mismatch"),("password authentication failed","postgres_authentication"),("could not translate host name","dns"),("connection refused","connection_refused"),("timeout expired","timeout"),("no pg_hba.conf entry","pg_hba")):
  if n in m: k=v; break
 print("writer_tls_probe=failed category="+k+" exception="+type(e).__name__); sys.exit(1)'
          if [ -z "$WRITER_IMAGE" ] || ! "$DOCKER" image inspect "$WRITER_IMAGE" >/dev/null 2>&1; then
            echo 'writer_tls_probe=blocked writer_image_missing'
            RESULT=1
          elif ! flock -n "$LOCK" true; then
            echo 'writer_tls_probe=blocked shared_lock_busy'; RESULT=1
          else
            set +e
            flock -n "$LOCK" "$DOCKER" compose --project-name garmin-v43 --project-directory "$STACK" --file "$COMPOSE" --profile jobs run --rm --no-deps -T --volume "$TMP/server.crt:/tmp/gch-server.crt:ro" --entrypoint python writer -c "$TLS_CODE" >"$TMP/tls.out" 2>"$TMP/tls.err"
            RC=$?
            set -e
            TLS_LINE=$(grep -m 1 '^writer_tls_probe=' "$TMP/tls.out" 2>/dev/null || true)
            if [ -n "$TLS_LINE" ]; then echo "$TLS_LINE"
            elif grep -Eqi 'unknown flag|unknown shorthand flag|unknown option' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=compose_option_unsupported"
            elif grep -Eqi 'no such image|pull access denied|image not found' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=writer_image_missing"
            elif grep -Eqi 'no such service|service .* not found' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=compose_service_missing"
            elif grep -Eqi 'cannot connect to the docker daemon|permission denied' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=docker_daemon_unavailable"
            elif grep -Eqi 'invalid mount config|mounts denied' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=writer_mount_invalid"
            elif grep -Eqi 'no space left|not enough memory|out of memory' "$TMP/tls.err"; then echo "writer_tls_probe=blocked exit=$RC category=host_resource_exhausted"
            elif [ "$RC" -eq 0 ]; then echo 'writer_tls_probe=failed category=probe_output_missing'
            else echo "writer_tls_probe=failed exit=$RC category=compose_startup_unclassified"; fi
            echo "writer_tls_probe_exit=$RC"
            [ "$RC" -eq 0 ] || RESULT=1
          fi
        elif [ "$SAFE" = missing ]; then echo 'writer_tls_probe=blocked writer_service_missing'; RESULT=1
        elif [ ! -e "$LOCK" ]; then echo 'writer_tls_probe=blocked shared_lock_missing'; RESULT=1
        else echo 'writer_tls_probe=blocked unsafe_writer_mounts'; RESULT=1; fi
      else echo 'compose_render=failed_details_suppressed'; RESULT=1; fi
    else echo 'certificate_copy=failed'; RESULT=1; fi
  else echo 'server_certificate=unavailable'; RESULT=1; fi
fi

echo 'shared_lock:'
if [ -e "$LOCK" ] && command -v flock >/dev/null 2>&1; then if flock -n "$LOCK" true; then echo 'status=free'; else echo 'status=held'; RESULT=1; fi; else echo 'status=missing_or_flock_unavailable'; RESULT=1; fi
echo 'persistent_app_containers:'
for id in $($DOCKER ps -aq --filter label=com.docker.compose.project=garmin-v43 2>/dev/null); do $DOCKER inspect --format 'container={{.Name}} image={{.Config.Image}} state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' "$id" 2>/dev/null || true; done
echo 'evidence_collection=complete; no Garmin API call, no PostgreSQL writes, no cron change'
exec 1>&3 3>&-
cat "$REPORT"
printf 'evidence_report=%s\n' "$REPORT"
printf 'evidence_exit=%s (nonzero means one or more operational gates failed)\n' "$RESULT"
exit "$RESULT"
