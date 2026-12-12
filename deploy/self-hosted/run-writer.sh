#!/bin/sh
set -eu
umask 077
stack=${1:?Compose project directory required}
mode=${2:-sync}
project=garmin-v43
if [ "${GCH_RELEASE_SIMULATION:-0}" = 1 ]; then
    project=${GCH_SIMULATION_PROJECT:-}
    printf '%s\n' "$project" | grep -Eq '^gch-v45-[a-z0-9][a-z0-9-]{0,39}$' || {
        echo 'writer_start=simulation_project_invalid'
        exit 2
    }
fi
compose() {
    if [ -s "$stack/compose.v45-writer-ca.yaml" ]; then
        docker compose --project-name "$project" --project-directory "$stack" --file "$stack/compose.yaml" \
            --file "$stack/compose.v45-writer-ca.yaml" "$@"
    else
        docker compose --project-name "$project" --project-directory "$stack" --file "$stack/compose.yaml" "$@"
    fi
}

# Resolve the profile service's effective image without persisting Compose's
# rendered configuration (which contains the interpolated environment). A
# scheduled job must never trigger an implicit pull/build or report that as a
# Garmin/TLS failure.
helper=$(dirname "$0")/compose-job.py
config_tmp=$(mktemp)
error_tmp=$(mktemp)
cleanup() { rm -f "$config_tmp" "$error_tmp"; }
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if ! compose --profile jobs config --format json >"$config_tmp" 2>"$error_tmp"; then
    category=$(python3 "$helper" classify - <"$error_tmp" 2>/dev/null || echo compose_startup_unclassified)
    rm -f "$config_tmp" "$error_tmp"
    echo "writer_start=compose_config_failed category=$category"
    exit 16
fi
if ! writer_image=$(python3 "$helper" image writer <"$config_tmp" 2>/dev/null); then
    rm -f "$config_tmp" "$error_tmp"
    echo 'writer_start=compose_config_invalid category=compose_config_parse_failed'
    exit 16
fi
rm -f "$config_tmp" "$error_tmp"
if [ -z "$writer_image" ] || ! docker image inspect "$writer_image" >/dev/null 2>&1; then
    echo 'writer_start=writer_image_missing error=required_local_image_unavailable'
    exit 16
fi
case "$mode" in
    sync)
        compose run --rm --no-deps -T writer python sync_garmin.py
        ;;
    history)
        month=${3:?History requires YYYY-MM}
        case "$month" in ????-??) ;; *) exit 2 ;; esac
        compose run --rm --no-deps -T -e "IMPORT_MONTH=$month" writer python import_garmin_history.py
        ;;
    *)
        exit 2
        ;;
esac
