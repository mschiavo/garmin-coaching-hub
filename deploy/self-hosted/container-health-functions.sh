# Shared POSIX health checks. `compose`, `staging`, and `docker` are supplied
# by the caller. Return values are numeric; status descriptions use stdout.
inspect_health() {
    container_name=$1
    container_id=$2
    inspect_format='{{.State.Running}}|{{.State.OOMKilled}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}'
    inspect_values=$(docker inspect --format "$inspect_format" "$container_id") || {
        printf 'container=%s reason=inspect-failed\n' "$container_name"
        return 1
    }
    set -- $(printf '%s' "$inspect_values" | tr '|' ' ')
    set +e
    inspect_detail=$("${HEALTH_PYTHON:-python3}" "$staging/container-health.py" "$container_name" "$1" "$2" "$3" "$4")
    inspect_rc=$?
    set -e
    printf '%s\n' "$inspect_detail"
    return "$inspect_rc"
}

health_status() {
    health_result=0
    for service_name in db auth rest api-gw web; do
        service_id=$(compose ps -q "$service_name") || {
            printf 'container=%s reason=compose-lookup-failed\n' "$service_name"
            return 1
        }
        [ -n "$service_id" ] || {
            printf 'container=%s reason=container-missing\n' "$service_name"
            return 1
        }
        if inspect_health "$service_name" "$service_id"; then
            :
        else
            inspect_rc=$?
            if [ "$inspect_rc" -eq 1 ]; then
                health_result=1
            elif [ "$inspect_rc" -eq 2 ] && [ "$health_result" -eq 0 ]; then
                health_result=2
            fi
        fi
    done
    for service_name in scoutanalyzer homeassistant; do
        if inspect_health "$service_name" "$service_name"; then
            :
        else
            inspect_rc=$?
            if [ "$inspect_rc" -eq 1 ]; then
                health_result=1
            elif [ "$inspect_rc" -eq 2 ] && [ "$health_result" -eq 0 ]; then
                health_result=2
            fi
        fi
    done
    return "$health_result"
}

wait_health() {
    health_attempt=1
    while [ "$health_attempt" -le 40 ]; do
        set +e
        health_details=$(health_status 2>&1)
        health_rc=$?
        set -e
        if [ "$health_rc" -eq 0 ]; then
            printf '%s\n' "$health_details"
            return 0
        fi
        if [ "$health_rc" -eq 1 ]; then
            printf '%s\n' "$health_details"
            return 1
        fi
        sleep 3
        health_attempt=$((health_attempt+1))
    done
    printf '%s\n' "$health_details"
    return 2
}
