#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
staging=$root
shim_dir=$(mktemp -d)
trap 'rm -rf "$shim_dir"' EXIT HUP INT TERM
cat > "$shim_dir/python3" <<'SH'
#!/bin/sh
shift
name=$1 running=$2 oom=$3 health=$4 exit_code=$5
message="container=$name running=$running health=$health oom=$oom exit=$exit_code"
if [ "$oom" = true ]; then echo "$message reason=oom-killed"; exit 1; fi
if [ "$running" = true ]; then
    case "$health" in
        healthy|none) echo "$message result=healthy"; exit 0 ;;
        starting) echo "$message reason=health-starting"; exit 2 ;;
        *) echo "$message reason=unhealthy-or-unknown-health"; exit 1 ;;
    esac
fi
if [ "$exit_code" = 0 ]; then echo "$message reason=exited-zero"; else echo "$message reason=exited-nonzero"; fi
exit 1
SH
chmod +x "$shim_dir/python3"
PATH=$shim_dir:$PATH
export PATH
. "$root/container-health-functions.sh"

STATE_RUNNING=true
STATE_OOM=false
STATE_HEALTH=healthy
STATE_EXIT=0

compose() {
    [ "$1" = ps ] && [ "$2" = -q ] || return 9
    case "$3" in db|auth|rest|api-gw|web) printf 'gch-%s\n' "$3" ;; *) return 1 ;; esac
}

docker() {
    [ "$1" = inspect ] || return 9
    printf '%s|%s|%s|%s\n' "$STATE_RUNNING" "$STATE_OOM" "$STATE_HEALTH" "$STATE_EXIT"
}

assert_state() {
    expected=$1
    set +e
    output=$(health_status 2>&1)
    actual=$?
    set -e
    if [ "$actual" -ne "$expected" ]; then
        printf 'expected exit %s, got %s\n%s\n' "$expected" "$actual" "$output" >&2
        exit 1
    fi
    case "$output" in *'numeric argument required'*) echo 'numeric argument regression' >&2; exit 1 ;; esac
    printf '%s\n' "$output" | grep -q 'container=homeassistant'
}

assert_state 0
STATE_HEALTH=starting
assert_state 2
STATE_HEALTH=none
assert_state 0
STATE_RUNNING=false
STATE_EXIT=0
assert_state 1
STATE_EXIT=1
assert_state 1
STATE_RUNNING=true
STATE_EXIT=0
STATE_HEALTH=unhealthy
assert_state 1
STATE_HEALTH=healthy
STATE_OOM=true
assert_state 1
printf '%s\n' 'health function states passed; no numeric argument error'
