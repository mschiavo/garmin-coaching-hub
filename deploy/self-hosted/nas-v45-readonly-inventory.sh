#!/bin/sh
# Read-only NAS inventory for the V4.5 consolidation release gate.
set -eu
umask 077

docker_bin="$(command -v docker 2>/dev/null || true)"
if [ -z "$docker_bin" ]; then
  for candidate in /var/packages/ContainerManager/target/usr/bin/docker /usr/local/bin/docker; do
    if [ -x "$candidate" ]; then docker_bin="$candidate"; break; fi
  done
fi
if [ -z "$docker_bin" ]; then
  printf '%s\n' 'BLOCKER docker_cli=not_found'; exit 2
fi

printf 'timestamp_utc=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
printf 'host=%s\n' "$(hostname)"
printf 'docker_cli=%s\n' "$docker_bin"
"$docker_bin" version --format 'docker_server={{.Server.Version}} api={{.Server.APIVersion}}' 2>/dev/null || printf '%s\n' 'docker_server=unavailable'
printf '%s\n' 'containers_all=name|image|status|health|oom|exit|project|service|working_dir|config_files|image_id|revision'

project=''
workdir=''
config_files=''
web_id="$("$docker_bin" ps -q --filter publish=8782 2>/dev/null | sed -n '1p')"
if [ -n "$web_id" ]; then
  project="$("$docker_bin" inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$web_id" 2>/dev/null || true)"
  workdir="$("$docker_bin" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$web_id" 2>/dev/null || true)"
  config_files="$("$docker_bin" inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$web_id" 2>/dev/null || true)"
fi
case "$project:$workdir:$config_files" in *'<no value>'*|::*|*::*) project=''; workdir=''; config_files='' ;; esac

ids="$("$docker_bin" ps -aq 2>/dev/null || true)"
for id in $ids; do
  "${docker_bin}" inspect --format '{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.OOMKilled}}|{{.State.ExitCode}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}|{{.Image}}|{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id" 2>/dev/null || printf 'container_inspect_failed=id:%s\n' "$id"
done

printf 'dashboard_published_container=%s\n' "${web_id:-missing}"
printf 'compose_project=%s\ncompose_working_dir=%s\ncompose_config_files=%s\n' "${project:-unavailable}" "${workdir:-unavailable}" "${config_files:-unavailable}"
printf '%s\n' 'compose_safe_summary=service|image|ports|mounts|environment_names|writer_tls_endpoint'

if [ -n "$project" ] && [ -n "$workdir" ] && [ -n "$config_files" ] && command -v python3 >/dev/null 2>&1; then
  first_config="$(printf '%s' "$config_files" | cut -d, -f1)"
  case "$first_config" in /*) compose_file="$first_config" ;; *) compose_file="$workdir/$first_config" ;; esac
  if [ -r "$compose_file" ]; then
    python3 - "$docker_bin" "$project" "$workdir" "$compose_file" <<'PY'
import json
import re
import subprocess
import sys
from urllib.parse import parse_qs, urlsplit

docker, project, workdir, compose_file = sys.argv[1:]
command = [docker, "compose", "--profile", "*", "--project-name", project, "--project-directory", workdir,
           "--file", compose_file, "config", "--format", "json"]
try:
    result = subprocess.run(command, check=True, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, timeout=30)
    config = json.loads(result.stdout)
except Exception as error:
    print(f"compose_render=failed:{type(error).__name__}")
    raise SystemExit(0)

def safe_connection(value):
    if not isinstance(value, str):
        return "writer_dsn=unavailable"
    parsed = urlsplit(value) if "://" in value else None
    if parsed and parsed.scheme.startswith("postgres"):
        query = parse_qs(parsed.query)
        return " ".join((f"writer_db_host={parsed.hostname or 'unset'}",
                         f"writer_db_port={parsed.port or 5432}",
                         f"writer_db_name={parsed.path.lstrip('/') or 'unset'}",
                         f"writer_sslmode={query.get('sslmode', ['default'])[0]}",
                         f"writer_sslrootcert={query.get('sslrootcert', ['unset'])[0]}"))
    fields = {key.lower(): val for key, val in re.findall(r"(?:^|\s)(host|port|dbname|sslmode|sslrootcert)=('(?:[^']|'')*'|\S+)", value)}
    fields = {key: val.strip("'") for key, val in fields.items()}
    return " ".join((f"writer_db_host={fields.get('host', 'unset')}",
                     f"writer_db_port={fields.get('port', '5432')}",
                     f"writer_db_name={fields.get('dbname', 'unset')}",
                     f"writer_sslmode={fields.get('sslmode', 'default')}",
                     f"writer_sslrootcert={fields.get('sslrootcert', 'unset')}"))

for name, service in sorted(config.get("services", {}).items()):
    image = service.get("image", "build-only")
    ports = []
    for port in service.get("ports", []) or []:
        ports.append(f"{port.get('published','')}->{port.get('target','')}@{port.get('host_ip','0.0.0.0')}")
    mounts = []
    for mount in service.get("volumes", []) or []:
        source = mount.get("source", "")
        target = mount.get("target", "")
        readonly = ":ro" if mount.get("read_only") else ""
        mounts.append(f"{source}->{target}{readonly}")
    environment = service.get("environment", {}) or {}
    names = sorted(environment.keys()) if isinstance(environment, dict) else []
    profiles = ",".join(service.get("profiles", []) or []) or "default"
    print("service=" + "|".join((name, str(image), profiles, ",".join(ports) or "none",
                                ",".join(mounts) or "none", ",".join(names) or "none")))
    if "SUPABASE_DATABASE_URL" in environment:
        print(safe_connection(environment["SUPABASE_DATABASE_URL"]))
    env_files = service.get("env_file", []) or []
    if isinstance(env_files, str):
        env_files = [env_files]
    for env_file in env_files:
        path = env_file.get("path") if isinstance(env_file, dict) else env_file
        if not path:
            continue
        if not path.startswith("/"):
            path = workdir + "/" + path
        try:
            with open(path, encoding="utf-8") as handle:
                values = {}
                for line in handle:
                    match = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.rstrip("\r\n"))
                    if match:
                        values[match.group(1)] = match.group(2).strip().strip("\"'")
                print(f"service_env_file={name}|{path}|keys={','.join(sorted(values)) or 'none'}")
                if "SUPABASE_DATABASE_URL" in values:
                    print(safe_connection(values["SUPABASE_DATABASE_URL"]))
        except OSError:
            print(f"service_env_file={name}|{path}|readable=no")
PY
    else
    printf 'compose_file_readable=no path=%s\n' "$compose_file"
  fi
else
  printf '%s\n' 'compose_safe_summary=not_available'
fi

printf '%s\n' 'host_resources:'
awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print}' /proc/meminfo 2>/dev/null || true
awk '/^oom_kill / {print "vm_oom_kill=" $2}' /proc/vmstat 2>/dev/null || true
if [ -n "$workdir" ] && [ -d "$workdir" ]; then df -Pk "$workdir" | sed -n '1,2p'; fi
printf '%s\n' 'docker_stats=name|cpu|memory'
"$docker_bin" stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' 2>/dev/null || true

printf '%s\n' 'garmin_writer_containers:'
found_writer=0
if [ -n "$project" ]; then
  for id in $("$docker_bin" ps -aq --filter "label=com.docker.compose.project=$project" 2>/dev/null || true); do
    service="$("$docker_bin" inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$id" 2>/dev/null || true)"
    case "$service" in *writer*|*garmin*|*sync*|*history*)
      found_writer=1
      "$docker_bin" inspect --format 'writer_container={{.Name}} image={{.Config.Image}} state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' "$id" 2>/dev/null || true
      ;;
    esac
  done
fi
[ "$found_writer" -eq 1 ] || printf '%s\n' 'writer_container=not_present_as_persistent_service (check schedule metadata below)'

printf '%s\n' 'other_services=name|image|status|health|oom'
for id in $("$docker_bin" ps -aq 2>/dev/null || true); do
  info="$("$docker_bin" inspect --format '{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.OOMKilled}}' "$id" 2>/dev/null || true)"
  case "$info" in *[Ss]cout*|*[Hh]omeassistant*|*home-assistant*|*"|ha|"*) printf '%s\n' "$info" ;; esac
done

printf '%s\n' 'cron_schedules=source|schedule|kind'
operator="${SUDO_USER:-slave}"
print_cron_file() {
  cron_file=$1
  if [ -r "$cron_file" ]; then
    awk -v source="$cron_file" 'NF >= 7 && $1 !~ /^#/ && tolower($0) ~ /(gch|garmin)/ {kind=tolower($0); if (kind ~ /backup/) kind="backup"; else if (kind ~ /history/) kind="history-import"; else if (kind ~ /sync|writer/) kind="writer"; else kind="gch-job"; printf "%s|%s %s %s %s %s|%s\n", source,$1,$2,$3,$4,$5,kind}' "$cron_file"
  fi
}
for cron_file in /etc/crontab /var/spool/cron/crontabs/root /var/spool/cron/crontabs/"$operator"; do
  print_cron_file "$cron_file"
done
if [ -d /etc/cron.d ]; then
  for cron_file in /etc/cron.d/*; do
    [ -f "$cron_file" ] && print_cron_file "$cron_file"
  done
fi
if command -v crontab >/dev/null 2>&1; then
  crontab -l -u "$operator" 2>/dev/null | awk 'NF >= 6 && $1 !~ /^#/ && tolower($0) ~ /(gch|garmin)/ {kind=tolower($0); if (kind ~ /backup/) kind="backup"; else if (kind ~ /history/) kind="history-import"; else if (kind ~ /sync|writer/) kind="writer"; else kind="gch-job"; printf "user-crontab|%s %s %s %s %s|%s\n",$1,$2,$3,$4,$5,kind}' || true
fi

printf '%s\n' 'cron_daemon_status:'
cron_pid=''
for pid_file in /var/run/crond.pid /run/crond.pid /var/run/cron.pid /run/cron.pid; do
  if [ -r "$pid_file" ]; then
    candidate=$(cat "$pid_file" 2>/dev/null || true)
    case "$candidate" in ''|*[!0-9]*) ;; *) if kill -0 "$candidate" 2>/dev/null; then cron_pid=$candidate; break; fi ;; esac
  fi
done
if [ -n "$cron_pid" ]; then
  printf 'cron_daemon=running pid=%s\n' "$cron_pid"
elif command -v pidof >/dev/null 2>&1 && { cron_pid=$(pidof crond 2>/dev/null || pidof cron 2>/dev/null || true); } && [ -n "$cron_pid" ]; then
  printf 'cron_daemon=running pid=%s\n' "$cron_pid"
else
  printf '%s\n' 'cron_daemon=not_verified'
fi

printf '%s\n' 'last_job_status=job|timestamp_utc|result|exit_code'
status_file=${workdir:+$(dirname "$workdir")/job-status.log}
if [ -n "$status_file" ] && [ -r "$status_file" ]; then
  awk '
    $2 == "sync" || $2 == "backup" {
      result = $3 == "OK" ? "success" : ($3 == "FAILED" ? "failed" : "unknown")
      exit_code = "not_recorded"
      for (i=1; i<=NF; i++) if ($i ~ /^exit=/) { split($i, pair, "="); exit_code=pair[2] }
      latest[$2] = $1 "|" result "|" exit_code
    }
    END { for (job in latest) print job "|" latest[job] }
  ' "$status_file" | sort
else
  printf '%s\n' 'job_status=unreadable_or_absent'
fi

printf '%s\n' 'lock_checks=path|status'
if [ -n "$workdir" ]; then
  for base in "$workdir" "$(dirname "$workdir")" "$(dirname "$(dirname "$workdir")")"; do
    for lock in "$base/job.lock" "$base/.job.lock"; do
      if [ -e "$lock" ]; then
        if command -v flock >/dev/null 2>&1 && flock -n "$lock" true; then status=free; else status=held_or_flock_unavailable; fi
        printf '%s|%s\n' "$lock" "$status"
      fi
    done
  done
fi

db_id=''
if [ -n "$project" ]; then
  db_id="$("$docker_bin" ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=db 2>/dev/null | sed -n '1p')"
fi
if [ -n "$db_id" ]; then
  printf '%s\n' 'postgres_runtime_tls:'
  "$docker_bin" exec "$db_id" psql -X -U postgres -d postgres -At -c "SELECT 'server_version='||current_setting('server_version')||' ssl='||current_setting('ssl')||' cert_file='||current_setting('ssl_cert_file')||' key_file='||current_setting('ssl_key_file')" 2>/dev/null || printf '%s\n' 'postgres_settings=unavailable'
  data_dir="$("$docker_bin" exec "$db_id" psql -X -U postgres -d postgres -At -c 'SHOW data_directory' 2>/dev/null || true)"
  cert_path="$("$docker_bin" exec "$db_id" psql -X -U postgres -d postgres -At -c 'SHOW ssl_cert_file' 2>/dev/null || true)"
  key_path="$("$docker_bin" exec "$db_id" psql -X -U postgres -d postgres -At -c 'SHOW ssl_key_file' 2>/dev/null || true)"
  case "$cert_path" in /*) ;; *) cert_path="$data_dir/$cert_path" ;; esac
  case "$key_path" in /*) ;; *) key_path="$data_dir/$key_path" ;; esac
  "$docker_bin" exec "$db_id" openssl x509 -in "$cert_path" -noout -subject -issuer -dates -fingerprint -sha256 -ext subjectAltName 2>/dev/null || printf '%s\n' 'server_certificate=unavailable'
  "$docker_bin" exec "$db_id" stat -c 'server_key_mode=%a owner=%u:%g' "$key_path" 2>/dev/null || printf '%s\n' 'server_key_metadata=unavailable'
  printf '%s\n' 'database_readonly_inventory:'
  "$docker_bin" exec "$db_id" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -At <<'SQL' 2>/dev/null || printf '%s\n' 'database_inventory=unavailable'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'database='||current_database()||' version='||current_setting('server_version');
SELECT 'activities='||CASE WHEN to_regclass('coaching.garmin_activities') IS NULL THEN 'missing' ELSE (SELECT count(*)::text FROM coaching.garmin_activities) END
  ||' metric_days='||CASE WHEN to_regclass('coaching.garmin_daily_metrics') IS NULL THEN 'missing' ELSE (SELECT count(*)::text FROM coaching.garmin_daily_metrics) END;
SELECT 'migration_0038_objects='||((to_regprocedure('public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)') IS NOT NULL)::text)
  ||' coach_tables='||(SELECT count(*)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='planning_private' AND c.relkind='r')
  ||' coach_rls_forced='||(SELECT count(*)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='planning_private' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)
  ||' anon_decision_execute='||coalesce(has_function_privilege('anon','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text,'n/a')
  ||' authenticated_decision_execute='||coalesce(has_function_privilege('authenticated','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text,'n/a');
SELECT 'allowlist_rows='||CASE WHEN to_regclass('dashboard_private.allowed_users') IS NULL THEN 'missing' ELSE (SELECT count(*)::text FROM dashboard_private.allowed_users) END;
COMMIT;
SQL
else
  printf '%s\n' 'postgres_runtime_tls=database_container_not_running'
fi
printf '%s\n' 'read_only=true writes=none containers_started=none secrets_emitted=none'
