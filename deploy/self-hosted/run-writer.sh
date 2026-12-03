#!/bin/sh
set -eu
umask 077
stack=${1:?Compose project directory required}
mode=${2:-sync}
compose() { docker compose --project-directory "$stack" "$@"; }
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
