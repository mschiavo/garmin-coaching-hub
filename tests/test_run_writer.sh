#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir -p "$tmp/bin" "$tmp/stack"
cp "$root/deploy/self-hosted/compose-job.py" "$tmp/compose-job.py"
cat >"$tmp/bin/docker" <<'MOCK'
#!/bin/sh
case "$*" in
  *'config --format json'*)
    if [ "${MOCK_CONFIG_ERROR:-0}" = 1 ]; then echo 'unknown flag --pull' >&2; exit 1; fi
    if [ "${MOCK_BAD_CONFIG:-0}" = 1 ]; then printf '{broken'; exit 0; fi
    printf '%s\n' '{"name":"garmin-v43","services":{"writer":{"build":{}}}}'
    ;;
  'image inspect garmin-v43-writer'*)
    [ "${MOCK_IMAGE_PRESENT:-1}" = 1 ]
    ;;
  *' run '*writer*)
    printf '%s\n' "$*" >"$MOCK_CALL_FILE"
    exit "${MOCK_WRITER_EXIT:-0}"
    ;;
  *) echo "unexpected docker call" >&2; exit 90 ;;
esac
MOCK
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH" MOCK_CALL_FILE="$tmp/call"

set +e
MOCK_CONFIG_ERROR=0 MOCK_BAD_CONFIG=0 MOCK_IMAGE_PRESENT=0 sh "$root/deploy/self-hosted/run-writer.sh" "$tmp/stack" sync >"$tmp/missing.out" 2>&1
rc=$?
set -e
[ "$rc" -eq 16 ]
grep -q 'writer_start=writer_image_missing' "$tmp/missing.out" || {
    cat "$tmp/missing.out"
    exit 1
}
[ ! -e "$tmp/call" ]

set +e
MOCK_CONFIG_ERROR=0 MOCK_BAD_CONFIG=1 sh "$root/deploy/self-hosted/run-writer.sh" "$tmp/stack" sync >"$tmp/config.out" 2>&1
rc=$?
set -e
[ "$rc" -eq 16 ]
grep -q 'writer_start=compose_config_invalid category=compose_config_parse_failed' "$tmp/config.out"

set +e
MOCK_CONFIG_ERROR=1 MOCK_BAD_CONFIG=0 sh "$root/deploy/self-hosted/run-writer.sh" "$tmp/stack" sync >"$tmp/option.out" 2>&1
rc=$?
set -e
[ "$rc" -eq 16 ]
grep -q 'writer_start=compose_config_failed category=compose_option_unsupported' "$tmp/option.out"

MOCK_CONFIG_ERROR=0 MOCK_BAD_CONFIG=0 MOCK_IMAGE_PRESENT=1 MOCK_WRITER_EXIT=7 sh "$root/deploy/self-hosted/run-writer.sh" "$tmp/stack" sync >"$tmp/writer.out" 2>&1 && rc=0 || rc=$?
[ "$rc" -eq 7 ]
grep -q -- ' run --rm --no-deps -T writer python sync_garmin.py' "$tmp/call"
set +e
env -i PATH="$tmp/bin:/usr/bin:/bin" MOCK_CALL_FILE="$tmp/call" sh "$root/deploy/self-hosted/run-writer.sh" "$tmp/stack" invalid >"$tmp/clean-env.out" 2>&1
rc=$?
set -e
[ "$rc" -eq 2 ]
printf '%s\n' 'run_writer_image_gate_and_exit_propagation=passed'
