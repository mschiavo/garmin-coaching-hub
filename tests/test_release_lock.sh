#!/bin/sh
set -eu
lock=$(mktemp)
trap 'rm -f "$lock"' EXIT HUP INT TERM
flock -n "$lock" sh -c 'sleep 2' &
first=$!
sleep 0.1
if flock -n "$lock" true; then
    echo 'shared_lock_test=failed_concurrent_owner_not_blocked'
    kill "$first" 2>/dev/null || true
    wait "$first" 2>/dev/null || true
    exit 1
fi
wait "$first"
flock -n "$lock" true
echo 'shared_lock_test=passed_busy_then_reacquired'