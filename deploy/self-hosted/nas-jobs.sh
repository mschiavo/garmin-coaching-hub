#!/bin/sh
# Root-only NAS task entry point. Jobs share one host lock and never overlap.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
stack=${1:?Private stack directory required}
mode=${2:?Job mode required}
backup_dir=$stack/backups
status=$stack/job-status.log
lock=$stack/job.lock
log_dir=$stack/job-logs
mkdir -p "$log_dir"
chmod 0700 "$log_dir"
test "$(id -u)" -eq 0
test -d "$stack/stack"
test ! -e "$stack/blocked"
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
test "$available" -ge 307200
for service in db auth rest api-gw web; do
    id=$(docker compose --project-directory "$stack/stack" ps -q "$service")
    test -n "$id"
    state=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id")
    case "$state" in 'true false healthy'|'true false none') ;; *) exit 1 ;; esac
done

case "$mode" in
    sync)
        task="sh '$stack/stack/source/deploy/self-hosted/run-writer.sh' '$stack/stack' sync"
        ;;
    backup)
        task="sh '$stack/stack/source/deploy/self-hosted/backup.sh' '$stack/stack' '$backup_dir'"
        ;;
    *) exit 2 ;;
esac

raw=$(mktemp "$log_dir/.job.XXXXXXXX")
final="$log_dir/$mode-$(date -u +%Y%m%dT%H%M%SZ).log"
if flock -n "$lock" sh -c "$task" >"$raw" 2>&1; then
    rc=0
else
    rc=$?
fi
python3 - "$raw" "$final" "$mode" "$rc" <<'PY'
import re,sys
src,dst=sys.argv[1:]
useful=re.compile(r"(?i)error|fatal|fail|denied|invalid|tls|ssl|dns|timeout|refused|unauthorized|authentication|processed|inserted|updated|committed|sync complete|no new|coverage")
patterns=[(re.compile(r"(?i)\b(?:postgres(?:ql)?|https?)://[^\s'\"]+"),"[URL REDACTED]"),
          (re.compile(r"\bGCDC_[A-Za-z0-9_-]+"),"[GARMIN KEY REDACTED]"),
          (re.compile(r"(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+"),r"\1\2[REDACTED]")]
with open(src,encoding="utf-8",errors="replace") as inp, open(dst,"w",encoding="utf-8") as out:
    for line in inp:
        if not useful.search(line): continue
        for pattern,replacement in patterns: line=pattern.sub(replacement,line)
        if re.search(r"(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)",line):
            line="[SENSITIVE LINE SUPPRESSED]\n"
        out.write(line[:500])
    out.write(f"{sys.argv[3]} exit={sys.argv[4]}\n")
PY
chmod 0600 "$final"
rm -f "$raw"
if [ "$rc" -eq 0 ]; then
    if [ "$mode" = backup ]; then
        # A successful new backup is required before pruning older copies.
        newest=$(ls -1d "$backup_dir"/gch-* 2>/dev/null | sort -r | head -1)
        test -n "$newest"
        (cd "$newest" && sha256sum -c SHA256SUMS >/dev/null)
        ls -1d "$backup_dir"/gch-* | sort -r | tail -n +8 | while IFS= read -r old; do
            case "$old" in "$backup_dir"/gch-*) test -f "$old/SHA256SUMS" && rm -r -- "$old" ;; esac
        done
    fi
    printf '%s %s OK\n' "$(date -u +%FT%TZ)" "$mode" >> "$status"
    chown root:root "$status"
else
    printf '%s %s FAILED exit=%s log=%s\n' "$(date -u +%FT%TZ)" "$mode" "$rc" "$final" >> "$status"
    chown root:root "$status"
    exit "$rc"
fi
