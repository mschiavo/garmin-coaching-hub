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
test "$(id -u)" -eq 0
test -d "$stack/stack"
test ! -e "$stack/blocked"

case "$mode" in
    sync)
        task="sh '$stack/stack/source/deploy/self-hosted/run-writer.sh' '$stack/stack' sync"
        ;;
    backup)
        task="sh '$stack/stack/source/deploy/self-hosted/backup.sh' '$stack/stack' '$backup_dir'"
        ;;
    *) exit 2 ;;
esac

if flock -n "$lock" sh -c "$task" >/dev/null 2>&1; then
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
else
    code=$?
    printf '%s %s FAILED exit=%s\n' "$(date -u +%FT%TZ)" "$mode" "$code" >> "$status"
    exit "$code"
fi
