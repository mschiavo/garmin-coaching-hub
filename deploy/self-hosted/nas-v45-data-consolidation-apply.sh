#!/bin/sh
# One authorized, rollback-capable V4.5 consolidation release and one Garmin sync.
set -eu
umask 077
SCRIPT_ARG=$0
SCRIPT_NAME=$(basename "$SCRIPT_ARG")
RELEASE_DIR=$(CDPATH= cd -P "$(dirname "$SCRIPT_ARG")" 2>/dev/null && pwd) || { echo 'blocked=release_script_directory_unavailable'; exit 2; }
SIMULATION=${GCH_RELEASE_SIMULATION:-0}
if [ "$SIMULATION" = 1 ]; then
    SIM_ID=${GCH_SIMULATION_ID:-}
    SIM_PROJECT=${GCH_SIMULATION_PROJECT:-}
    SIM_ROOT=/tmp/gch-v45-release-rehearsal
    printf '%s\n' "$SIM_ID" | grep -Eq '^[a-z0-9][a-z0-9-]{0,39}$' || { echo 'blocked=simulation_id_invalid'; exit 2; }
    [ "$SIM_PROJECT" = "gch-v45-$SIM_ID" ] || { echo 'blocked=simulation_project_invalid'; exit 2; }
    SIM_BASE=$SIM_ROOT/$SIM_ID
    TARGET=$SIM_BASE/target
    OPHOME=$SIM_BASE/home
    STAGE=$OPHOME/.gch-v43-deploy/$SIM_ID
    OPERATOR=root
    DOCKER=/usr/local/bin/docker
    PROJECT=$SIM_PROJECT
    WEB_ARTIFACT=${GCH_SIM_WEB_ARTIFACT:-}
    WRITER_ARTIFACT=${GCH_SIM_WRITER_ARTIFACT:-}
    EXPECTED_PACKAGE_SHA=${GCH_SIM_PACKAGE_SHA256:-}
    EXPECTED_IMAGES_SHA=${GCH_SIM_IMAGES_SHA256:-}
    EXPECTED_OVERLAY_SHA=${GCH_SIM_OVERLAY_SHA256:-}
    CRON=$SIM_BASE/cron/garmin-coaching-hub
    FAIL_POINT=${GCH_SIM_FAIL_POINT:-none}
    case "$FAIL_POINT" in none|before_promotion|after_promotion|frontend_unavailable) ;; *) echo 'blocked=simulation_fail_point_invalid'; exit 2 ;; esac
    for digest in "$EXPECTED_PACKAGE_SHA" "$EXPECTED_IMAGES_SHA" "$EXPECTED_OVERLAY_SHA"; do
        printf '%s\n' "$digest" | grep -Eq '^[0-9a-f]{64}$' || { echo 'blocked=simulation_artifact_digest_invalid'; exit 2; }
    done
    case "$WEB_ARTIFACT$WRITER_ARTIFACT" in *[!A-Za-z0-9._:/-]*|'') echo 'blocked=simulation_image_reference_invalid'; exit 2 ;; esac
    [ -d "$TARGET" ] && [ ! -L "$TARGET" ] && [ -d "$STAGE" ] && [ ! -L "$STAGE" ] || { echo 'blocked=simulation_root_missing_or_symlink'; exit 2; }
    export PATH=/usr/local/bin:/usr/bin:/bin
else
    [ "$SIMULATION" = 0 ] || { echo 'blocked=simulation_mode_invalid'; exit 2; }
    TARGET=/volume1/docker/garmin-coaching-hub
    DOCKER=/var/packages/ContainerManager/target/usr/bin/docker
    PROJECT=garmin-v43
    WEB_ARTIFACT=gch-v45-web:dc5994b
    WRITER_ARTIFACT=gch-v45-writer:dc5994b
    EXPECTED_PACKAGE_SHA=5be2929f6bfbed89b4fd79227b2373a9787e455f186a877009148c1fb32e3626
    EXPECTED_IMAGES_SHA=61f20094b7637f0312b07ec2afc484f64d7680a66da6f232ad15bdf1ceadf4f3
    EXPECTED_OVERLAY_SHA=d8349d83770ee0558d3ca9db9267240b48ca0470da83a1486082bddee738eec9
    OPERATOR=${SUDO_USER:-slave}
    export PATH=/var/packages/ContainerManager/target/usr/bin:/usr/syno/bin:/usr/bin:/bin
fi

if [ "$SIMULATION" = 1 ]; then
    STAGE_REAL=$(CDPATH= cd -P "$STAGE" 2>/dev/null && pwd) || { echo 'blocked=simulation_stage_unavailable'; exit 2; }
    [ "$STAGE_REAL" = "$RELEASE_DIR" ] || { echo 'blocked=simulation_script_stage_mismatch'; exit 2; }
else
    STAGE=$RELEASE_DIR
fi

STACK=$TARGET/stack
COMPOSE=$STACK/compose.yaml
BACKUPS=$TARGET/backups
LOCK=$TARGET/job.lock
BLOCKED=$TARGET/blocked
PACKAGE_NAME=v45-data-consolidation-payload.tar
MIN_AVAILABLE_KIB=307200
STOP_AVAILABLE_KIB=153600
STAGE_NAME=initialization
CHANGED=0
PROMOTED=0
BLOCKED_CREATED=0
SUCCESS=0
ROLLBACK_FAILED=0
WEB_TAGGED=0
WRITER_TAGGED=0
RUNNER_SAVED=0
OLD_WRITER_PRESENT=0
HELPER_EXISTED=0
BLOCKED_EXISTED=0
OLD_MARKER_ARCHIVED=0
SKIP_RELEASE=0
RECOVERY_DIR=''
ORIGIN_ROLLBACK=''
ORIGIN_REPORT=''
RECOVERY_ACTION=''
EXPECTED_BASE_WEB_IMAGE=${GCH_SIM_BASE_WEB_IMAGE:-garmin-v45-web:nas}
OVERLAY=$STACK/compose.v45-writer-ca.yaml
CANDIDATE_OVERLAY=''
OVERLAY_EXISTED=0
OVERLAY_SAVED=0
OVERLAY_INSTALLED=0
CA_VOLUME_CREATED=0

if [ "$SIMULATION" != 1 ]; then OPHOME=$(awk -F: -v u="$OPERATOR" '$1==u {print $6}' /etc/passwd); fi
LEGACY_REPORT_DIR=$OPHOME/.gch-v43-deploy/v45-data-consolidation-5994b
PACKAGE=$STAGE/$PACKAGE_NAME
SCRIPT_DIR=$STACK/source/deploy/self-hosted
STAMP=$(date -u +%Y%m%dT%H%M%SZ)-$$
REPORT=$STAGE/v45-consolidation-$STAMP.txt
ROLLBACK=$TARGET/rollback/v45-data-consolidation-$STAMP

compose() {
    "$DOCKER" compose --project-name "$PROJECT" --project-directory "$STACK" --file "$COMPOSE" "$@"
}

compose_candidate() {
    "$DOCKER" compose --project-name "$PROJECT" --project-directory "$STACK" --file "$COMPOSE" --file "$CANDIDATE_OVERLAY" "$@"
}

external_health_snapshot() {
    python3 "$EXTERNAL_HEALTH_HELPER" snapshot "$DOCKER"
}

external_health_valid() {
    python3 "$EXTERNAL_HEALTH_HELPER" validate "$1"
}

external_health_ids_unchanged() {
    python3 "$EXTERNAL_HEALTH_HELPER" compare "$1" "$2"
}

auth_gateway_health_check() {
    auth_health_url=$1
    if python3 "$TMP/payload/compose-job.py" auth-health "$auth_health_url" "$STACK/.env" \
        >"$TMP/auth-health.out" 2>"$TMP/auth-health.err"; then
        while IFS= read -r auth_health_line; do [ -z "$auth_health_line" ] || emit "$auth_health_line"; done <"$TMP/auth-health.out"
        return 0
    fi
    while IFS= read -r auth_health_line; do [ -z "$auth_health_line" ] || emit "$auth_health_line"; done <"$TMP/auth-health.err"
    return 1
}

run_writer_guarded() {
    raw_log=$1
    writer_resource_samples=$2
    sh "$SCRIPT_DIR/run-writer.sh" "$STACK" sync >"$raw_log" 2>&1 &
    writer_shell_pid=$!
    pressure_stop=0
    no_container_samples=0
    while kill -0 "$writer_shell_pid" 2>/dev/null; do
        sample_kib=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
        printf '%s|%s\n' "$(date -u +%FT%TZ)" "$sample_kib" >>"$writer_resource_samples"
        if [ "$sample_kib" -lt "$STOP_AVAILABLE_KIB" ]; then
            writer_container=$("$DOCKER" ps -q --filter label=com.docker.compose.project="$PROJECT" --filter label=com.docker.compose.service=writer 2>/dev/null | sed -n '1p')
            if [ -n "$writer_container" ]; then
                emit 'resource_guard=mem_available_below_150MiB; stopping_only_temporary_writer_container'
                "$DOCKER" stop --time 10 "$writer_container" >/dev/null 2>&1 || true
                pressure_stop=1
                break
            fi
            no_container_samples=$((no_container_samples + 1))
            if [ "$no_container_samples" -eq 5 ]; then
                emit 'resource_guard=memory_floor_crossed_before_writer_container_visible; waiting_for_compose_exit'
            fi
        fi
        sleep 2
    done
    if wait "$writer_shell_pid"; then writer_exit=0; else writer_exit=$?; fi
    if [ "$pressure_stop" -eq 1 ]; then return 75; fi
    return "$writer_exit"
}

emit() { printf '%s | %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { emit "STOP stage=$STAGE_NAME reason=$*"; exit 1; }

verify_package_integrity() {
    [ -d "$STAGE" ] && [ ! -L "$STAGE" ] || fail 'release_package_staging_missing_or_symlink'
    [ -f "$PACKAGE" ] && [ ! -L "$PACKAGE" ] && [ -s "$PACKAGE" ] || fail 'release_package_missing_or_invalid'
    [ -f "$STAGE/RELEASE-MANIFEST.txt" ] && [ ! -L "$STAGE/RELEASE-MANIFEST.txt" ] || fail 'release_manifest_missing_or_invalid'
    [ -f "$STAGE/SHA256SUMS" ] && [ ! -L "$STAGE/SHA256SUMS" ] || fail 'release_checksum_manifest_missing_or_invalid'
    PACKAGE_ACTUAL_SHA=$(sha256sum "$PACKAGE" | awk '{print $1}') || fail 'package_sha256_unavailable'
    [ "$PACKAGE_ACTUAL_SHA" = "$EXPECTED_PACKAGE_SHA" ] || fail 'package_sha256_mismatch'
    (cd "$STAGE" && sha256sum -c SHA256SUMS >/dev/null) || fail 'release_manifest_checksum_failed'
    SCRIPT_FILE=$RELEASE_DIR/$SCRIPT_NAME
    [ -f "$SCRIPT_FILE" ] && [ ! -L "$SCRIPT_FILE" ] || fail 'release_script_missing_or_symlink'
    actual_script_sha=$(sha256sum "$SCRIPT_FILE" | awk '{print $1}') || fail 'release_script_sha256_unavailable'
    grep -Fx "release=v4.5-data-consolidation" "$STAGE/RELEASE-MANIFEST.txt" >/dev/null || fail 'release_manifest_release_mismatch'
    grep -Fx "payload_sha256=$EXPECTED_PACKAGE_SHA" "$STAGE/RELEASE-MANIFEST.txt" >/dev/null || fail 'release_manifest_payload_mismatch'
    grep -Fx "images_sha256=$EXPECTED_IMAGES_SHA" "$STAGE/RELEASE-MANIFEST.txt" >/dev/null || fail 'release_manifest_images_mismatch'
    grep -Fx "writer_ca_overlay_sha256=$EXPECTED_OVERLAY_SHA" "$STAGE/RELEASE-MANIFEST.txt" >/dev/null || fail 'release_manifest_overlay_mismatch'
    grep -Fx "admin_script_sha256=$actual_script_sha" "$STAGE/RELEASE-MANIFEST.txt" >/dev/null || fail 'release_manifest_script_mismatch'
    tar -tf "$PACKAGE" >"$TMP/package-files.txt" || fail 'package_archive_invalid'
    grep -qx 'images.tar' "$TMP/package-files.txt" || fail 'package_missing_images'
    grep -qx 'run-writer.sh' "$TMP/package-files.txt" || fail 'package_missing_runner'
    grep -qx 'compose-job.py' "$TMP/package-files.txt" || fail 'package_missing_compose_helper'
    grep -qx 'release-marker.py' "$TMP/package-files.txt" || fail 'package_missing_release_marker_helper'
    grep -qx 'compose-v45-writer-ca.yaml' "$TMP/package-files.txt" || fail 'package_missing_writer_ca_overlay'
    grep -qx 'external-health.py' "$TMP/package-files.txt" || fail 'package_missing_external_health_helper'
    [ "$(wc -l <"$TMP/package-files.txt" | tr -d ' ')" = 6 ] || fail 'package_contains_unexpected_files'
    mkdir "$TMP/payload"
    tar -xf "$PACKAGE" -C "$TMP/payload" || fail 'image_archive_extract_failed'
    IMAGES_ACTUAL_SHA=$(sha256sum "$TMP/payload/images.tar" | awk '{print $1}') || fail 'images_sha256_unavailable'
    [ "$IMAGES_ACTUAL_SHA" = "$EXPECTED_IMAGES_SHA" ] || fail 'images_sha256_mismatch'
    for helper in release-marker.py compose-job.py external-health.py; do
        python3 - "$TMP/payload/$helper" <<'PY' || fail "${helper}_invalid"
import pathlib,sys
compile(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'),sys.argv[1],'exec')
PY
    done
    CANDIDATE_OVERLAY=$TMP/payload/compose-v45-writer-ca.yaml
    EXTERNAL_HEALTH_HELPER=$TMP/payload/external-health.py
    OVERLAY_ACTUAL_SHA=$(sha256sum "$CANDIDATE_OVERLAY" | awk '{print $1}') || fail 'writer_ca_overlay_sha256_unavailable'
    [ "$OVERLAY_ACTUAL_SHA" = "$EXPECTED_OVERLAY_SHA" ] || fail 'writer_ca_overlay_sha256_mismatch'
    emit "package_integrity=passed release_dir=$STAGE payload_sha256=$PACKAGE_ACTUAL_SHA"
}

if [ "${1:-}" = verify-package ]; then
    [ "$#" -eq 1 ] || { echo 'blocked=verify_package_arguments_invalid'; exit 2; }
    STAGE_NAME=package_integrity
    TMP=$(mktemp -d "${TMPDIR:-/tmp}/gch-v45-package-check.XXXXXXXX") || { echo 'blocked=temporary_directory_unavailable'; exit 2; }
    chmod 0700 "$TMP"
    PYTHON_VERSION=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || { rm -rf "$TMP"; echo 'blocked=host_python3_runtime_unavailable'; exit 2; }
    PYTHON_MAJOR=$(printf '%s' "$PYTHON_VERSION" | cut -d. -f1)
    PYTHON_MINOR=$(printf '%s' "$PYTHON_VERSION" | cut -d. -f2)
    case "$PYTHON_MAJOR:$PYTHON_MINOR" in *[!0-9:]*) rm -rf "$TMP"; echo 'blocked=host_python3_version_unparseable'; exit 2 ;; esac
    [ "$PYTHON_MAJOR" -gt 3 ] || { [ "$PYTHON_MAJOR" -eq 3 ] && [ "$PYTHON_MINOR" -ge 8 ]; } || { rm -rf "$TMP"; echo 'blocked=host_python3_8_or_newer_required_for_release_helpers'; exit 2; }
    verify_package_integrity
    rm -rf "$TMP"
    exit 0
fi

[ "${1:-}" = apply ] || { echo 'blocked=explicit_apply_argument_required'; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo 'blocked=requires_sudo'; exit 2; }
[ -n "$OPHOME" ] && [ -d "$OPHOME/.gch-v43-deploy" ] || { echo 'blocked=operator_staging_missing'; exit 2; }
[ -s "$COMPOSE" ] && [ -x "$DOCKER" ] || { echo 'blocked=compose_or_docker_missing'; exit 2; }
[ -d "$STAGE" ] || { echo 'blocked=release_package_staging_missing'; exit 2; }
[ -s "$PACKAGE" ] || { echo 'blocked=release_package_missing'; exit 2; }
LOGDIR=$TARGET/job-logs
mkdir -p "$LOGDIR" "$TARGET/rollback"
chmod 0700 "$LOGDIR" "$TARGET/rollback"
TMP=$(mktemp -d "$TARGET/.v45-consolidation-$STAMP.XXXXXXXX")
chmod 0700 "$TMP"
exec 3>&1
exec >"$REPORT" 2>&1
chmod 0600 "$REPORT"
chown "$OPERATOR:$(id -gn "$OPERATOR")" "$REPORT"
record_sync_failure() {
    reason=$1
    printf '%s sync FAILED exit=%s log=%s\n' "$(date -u +%FT%TZ)" "$reason" "$(basename "$SAFE_LOG")" >>"$TARGET/job-status.log"
    chown root:root "$TARGET/job-status.log"
}

restore_files() {
    if [ "$RUNNER_SAVED" -eq 1 ]; then cp -p "$ROLLBACK/run-writer.sh" "$SCRIPT_DIR/run-writer.sh" || return 1; fi
    if [ "$HELPER_EXISTED" -eq 1 ]; then cp -p "$ROLLBACK/compose-job.py" "$SCRIPT_DIR/compose-job.py" || return 1
    else rm -f "$SCRIPT_DIR/compose-job.py" || return 1; fi
    if [ "$OVERLAY_SAVED" -eq 1 ]; then cp -p "$ROLLBACK/compose.v45-writer-ca.yaml" "$OVERLAY" || return 1
    elif [ "$OVERLAY_INSTALLED" -eq 1 ]; then rm -f "$OVERLAY" || return 1; fi
    return 0
}

rollback_images() {
    rollback_rc=0
    if [ "$WEB_TAGGED" -eq 1 ]; then
        "$DOCKER" tag "$OLD_WEB_ID" "$WEB_IMAGE" || rollback_rc=1
    fi
    if [ "$WRITER_TAGGED" -eq 1 ]; then
        if [ "$OLD_WRITER_PRESENT" -eq 1 ]; then "$DOCKER" tag "$OLD_WRITER_ID" "$WRITER_IMAGE" || rollback_rc=1
        elif "$DOCKER" image inspect "$WRITER_IMAGE" >/dev/null 2>&1; then "$DOCKER" image rm "$WRITER_IMAGE" >/dev/null 2>&1 || rollback_rc=1
        fi
    fi
    restore_files || rollback_rc=1
    if [ "$PROMOTED" -eq 1 ]; then
        compose up -d --no-deps --no-build web >/dev/null 2>&1 || rollback_rc=1
        web_id=$(compose ps -q web 2>/dev/null | sed -n '1p')
        [ -n "$web_id" ] || rollback_rc=1
        if [ -n "$web_id" ]; then
            state=$("$DOCKER" inspect --format '{{.State.Running}} {{.State.OOMKilled}}' "$web_id" 2>/dev/null || true)
            [ "$state" = 'true false' ] || rollback_rc=1
        fi
    fi
    return "$rollback_rc"
}

state_value() {
    awk -F= -v wanted="$1" '$1==wanted {print substr($0,index($0,"=")+1); found=1; exit} END{if(!found) exit 1}' "$2"
}

valid_sha256() {
    printf '%s\n' "$1" | grep -Eq '^[0-9a-f]{64}$'
}

validate_origin_snapshot() {
    ORIGIN_STATE=$ORIGIN_ROLLBACK/rollback-state.txt
    [ -s "$ORIGIN_STATE" ] || return 1
    ORIGIN_WEB_IMAGE=$(state_value web_service_image "$ORIGIN_STATE") || return 1
    ORIGIN_WEB_ID=$(state_value web_previous_image_id "$ORIGIN_STATE") || return 1
    ORIGIN_WEB_TAG=$(state_value web_rollback_tag "$ORIGIN_STATE") || return 1
    ORIGIN_WRITER_IMAGE=$(state_value writer_service_image "$ORIGIN_STATE") || return 1
    ORIGIN_WRITER_ID=$(state_value writer_previous_image_id "$ORIGIN_STATE") || return 1
    ORIGIN_WRITER_PRESENT=$(state_value writer_previous_tag_present "$ORIGIN_STATE") || return 1
    ORIGIN_WRITER_TAG=$(state_value writer_rollback_tag "$ORIGIN_STATE") || return 1
    ORIGIN_RUNNER_SHA=$(state_value run_writer_previous_sha256 "$ORIGIN_STATE") || return 1
    ORIGIN_HELPER_SHA=$(state_value compose_helper_previous_sha256 "$ORIGIN_STATE" 2>/dev/null || true)
    ORIGIN_OVERLAY_SHA=$(state_value compose_overlay_previous_sha256 "$ORIGIN_STATE" 2>/dev/null || true)
    [ -n "$ORIGIN_OVERLAY_SHA" ] || ORIGIN_OVERLAY_SHA=absent
    [ "$ORIGIN_WEB_IMAGE" = "$WEB_IMAGE" ] && [ "$ORIGIN_WRITER_IMAGE" = "$WRITER_IMAGE" ] || return 1
    [ "$ORIGIN_WEB_TAG" = "gch-v45-rollback-web:$ORIGIN_TOKEN" ] || return 1
    [ "$ORIGIN_WRITER_TAG" = "gch-v45-rollback-writer:$ORIGIN_TOKEN" ] || return 1
    printf '%s\n' "$ORIGIN_WEB_ID" | grep -Eq '^sha256:[0-9a-f]{64}$' || return 1
    "$DOCKER" image inspect "$ORIGIN_WEB_ID" >/dev/null 2>&1 || return 1
    valid_sha256 "$ORIGIN_RUNNER_SHA" || return 1
    [ -s "$ORIGIN_ROLLBACK/run-writer.sh" ] || return 1
    [ "$(sha256sum "$ORIGIN_ROLLBACK/run-writer.sh" | awk '{print $1}')" = "$ORIGIN_RUNNER_SHA" ] || return 1
    case "$ORIGIN_OVERLAY_SHA" in
        absent)
            [ ! -e "$OVERLAY" ] || return 1
            ;;
        *)
            valid_sha256 "$ORIGIN_OVERLAY_SHA" || return 1
            [ -s "$ORIGIN_ROLLBACK/compose.v45-writer-ca.yaml" ] || return 1
            [ "$(sha256sum "$ORIGIN_ROLLBACK/compose.v45-writer-ca.yaml" | awk '{print $1}')" = "$ORIGIN_OVERLAY_SHA" ] || return 1
            ;;
    esac
    case "$ORIGIN_WRITER_PRESENT" in
        1)
            printf '%s\n' "$ORIGIN_WRITER_ID" | grep -Eq '^sha256:[0-9a-f]{64}$' || return 1
            "$DOCKER" image inspect "$ORIGIN_WRITER_ID" >/dev/null 2>&1 || return 1
            valid_sha256 "$ORIGIN_HELPER_SHA" || return 1
            [ -s "$ORIGIN_ROLLBACK/compose-job.py" ] || return 1
            [ "$(sha256sum "$ORIGIN_ROLLBACK/compose-job.py" | awk '{print $1}')" = "$ORIGIN_HELPER_SHA" ] || return 1
            ;;
        0)
            [ "$ORIGIN_WRITER_ID" = none ] && [ "$ORIGIN_HELPER_SHA" = absent ] || return 1
            ;;
        *) return 1 ;;
    esac
    return 0
}

restore_origin_snapshot() {
    emit "marker_recovery=rolling_back_partial_release snapshot=$(basename "$ORIGIN_ROLLBACK")"
    "$DOCKER" tag "$ORIGIN_WEB_ID" "$WEB_IMAGE" || return 1
    if [ "$ORIGIN_WRITER_PRESENT" -eq 1 ]; then
        "$DOCKER" tag "$ORIGIN_WRITER_ID" "$WRITER_IMAGE" || return 1
        cp -p "$ORIGIN_ROLLBACK/compose-job.py" "$SCRIPT_DIR/compose-job.restore"
    elif "$DOCKER" image inspect "$WRITER_IMAGE" >/dev/null 2>&1; then
        "$DOCKER" image rm "$WRITER_IMAGE" >/dev/null 2>&1 || return 1
        rm -f "$SCRIPT_DIR/compose-job.restore"
    fi
    cp -p "$ORIGIN_ROLLBACK/run-writer.sh" "$SCRIPT_DIR/run-writer.restore"
    mv -f "$SCRIPT_DIR/run-writer.restore" "$SCRIPT_DIR/run-writer.sh" || return 1
    if [ "$ORIGIN_OVERLAY_SHA" = absent ]; then rm -f "$OVERLAY" || return 1
    else cp -p "$ORIGIN_ROLLBACK/compose.v45-writer-ca.yaml" "$OVERLAY" || return 1; fi
    if [ "$ORIGIN_WRITER_PRESENT" -eq 1 ]; then
        mv -f "$SCRIPT_DIR/compose-job.restore" "$SCRIPT_DIR/compose-job.py" || return 1
    else
        rm -f "$SCRIPT_DIR/compose-job.py" || return 1
    fi
    compose up -d --no-deps --no-build web >/dev/null 2>&1 || return 1
    restored_id=$(compose ps -q web 2>/dev/null | sed -n '1p')
    [ -n "$restored_id" ] || return 1
    restored=$("$DOCKER" inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{.Image}}' "$restored_id" 2>/dev/null) || return 1
    [ "$restored" = "true false $ORIGIN_WEB_ID" ] || return 1
    curl -fsS -o /dev/null --max-time 10 "http://$WEB_HOST:$WEB_PORT/" || return 1
    emit 'marker_recovery=rollback_passed database_untouched=yes'
}

baseline_kind() {
    BASELINE_KIND=unknown
    [ "$WEB_IMAGE" = "$EXPECTED_BASE_WEB_IMAGE" ] || return 0
    id=$(compose ps -q web 2>/dev/null | sed -n '1p')
    [ -n "$id" ] || return 0
    cfg_image=$("$DOCKER" inspect --format '{{.Config.Image}}' "$id" 2>/dev/null || true)
    running_id=$("$DOCKER" inspect --format '{{.Image}}' "$id" 2>/dev/null || true)
    tagged_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WEB_IMAGE" 2>/dev/null || true)
    state=$(python3 "$EXTERNAL_HEALTH_HELPER" inspect-state "$DOCKER" "$id" 2>/dev/null || true)
    [ "$cfg_image" = "$WEB_IMAGE" ] && [ -n "$running_id" ] && [ "$running_id" = "$tagged_id" ] || return 0
    case "$state" in 'true false healthy'|'true false none') ;; *) return 0 ;; esac
    if candidate_web_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WEB_ARTIFACT" 2>/dev/null) && [ "$candidate_web_id" = "$running_id" ]; then
        candidate_writer_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WRITER_ARTIFACT" 2>/dev/null || true)
        writer_tag_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WRITER_IMAGE" 2>/dev/null || true)
        runner_sha=$(sha256sum "$SCRIPT_DIR/run-writer.sh" 2>/dev/null | awk '{print $1}')
        helper_sha=$(sha256sum "$SCRIPT_DIR/compose-job.py" 2>/dev/null | awk '{print $1}')
        overlay_sha=$(sha256sum "$OVERLAY" 2>/dev/null | awk '{print $1}')
        payload_runner_sha=$(sha256sum "$TMP/payload/run-writer.sh" | awk '{print $1}')
        payload_helper_sha=$(sha256sum "$TMP/payload/compose-job.py" | awk '{print $1}')
        payload_overlay_sha=$(sha256sum "$TMP/payload/compose-v45-writer-ca.yaml" | awk '{print $1}')
        if [ -n "$candidate_writer_id" ] && [ "$writer_tag_id" = "$candidate_writer_id" ] &&
           [ "$runner_sha" = "$payload_runner_sha" ] && [ "$helper_sha" = "$payload_helper_sha" ] &&
           [ "$overlay_sha" = "$payload_overlay_sha" ]; then
            BASELINE_KIND=candidate
        fi
    elif writer_tag_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WRITER_IMAGE" 2>/dev/null) &&
         candidate_writer_id=$("$DOCKER" image inspect --format '{{.Id}}' "$WRITER_ARTIFACT" 2>/dev/null) &&
         [ "$writer_tag_id" = "$candidate_writer_id" ]; then
        BASELINE_KIND=unknown
    elif [ -e "$OVERLAY" ]; then
        BASELINE_KIND=unknown
    else
        BASELINE_KIND=verified
    fi
}

recover_existing_marker() {
    [ "$BLOCKED_EXISTED" -eq 1 ] || return 0
    active_writer=$($DOCKER ps -q --filter label=com.docker.compose.project="$PROJECT" --filter label=com.docker.compose.service=writer 2>/dev/null | sed -n '1p')
    ACTIVE_JOB=no
    [ -z "$active_writer" ] || ACTIVE_JOB=yes
    [ -d /proc ] || fail 'process_table_unavailable_during_marker_recovery'
    for process_cmdline in /proc/[0-9]*/cmdline; do
        [ -r "$process_cmdline" ] || continue
        process_args=$(tr '\000' ' ' <"$process_cmdline" 2>/dev/null || true)
        case "$process_args" in
            *nas-jobs.sh*sync*|*nas-jobs.sh*backup*|*backup.sh*) ACTIVE_JOB=yes ;;
        esac
    done
    ORIGIN_TOKEN=''
    marker_text=$(cat "$BLOCKED")
    case "$marker_text" in
        v45-release-*)
            token=${marker_text#v45-release-}
            if printf '%s\n' "$token" | grep -Eq '^[0-9]{8}T[0-9]{6}Z-[0-9]+$'; then ORIGIN_TOKEN=$token; fi
            ;;
    esac
    if [ -z "$ORIGIN_TOKEN" ] && [ -d "$TARGET/rollback" ]; then
        failed_snapshots=0
        for candidate_dir in "$TARGET"/rollback/v45-data-consolidation-*; do
            [ -d "$candidate_dir" ] || continue
            candidate_token=${candidate_dir##*/v45-data-consolidation-}
            candidate_report=$STAGE/v45-consolidation-$candidate_token.txt
            [ -f "$candidate_report" ] || candidate_report=$LEGACY_REPORT_DIR/v45-consolidation-$candidate_token.txt
            if [ -f "$candidate_report" ] && grep -q 'application_rollback_failed_manual_attention_required' "$candidate_report"; then
                failed_snapshots=$((failed_snapshots + 1))
                ORIGIN_TOKEN=$candidate_token
            fi
        done
        [ "$failed_snapshots" -le 1 ] || fail 'multiple_unresolved_release_rollbacks'
        if [ "$failed_snapshots" -eq 1 ]; then
            ORIGIN_REPORT=$STAGE/v45-consolidation-$ORIGIN_TOKEN.txt
            ORIGIN_ROLLBACK=$TARGET/rollback/v45-data-consolidation-$ORIGIN_TOKEN
        fi
    fi
    if [ -n "$ORIGIN_TOKEN" ]; then
        origin_pid=${ORIGIN_TOKEN##*-}
        if [ "$origin_pid" != "$$" ] && kill -0 "$origin_pid" 2>/dev/null; then
            [ -r "/proc/$origin_pid/cmdline" ] || fail 'marker_owner_process_status_unavailable'
            origin_args=$(tr '\000' ' ' <"/proc/$origin_pid/cmdline" 2>/dev/null) || fail 'marker_owner_process_status_unavailable'
            case "$origin_args" in *nas-v45-data-consolidation-apply.sh*) ACTIVE_JOB=yes ;; esac
        fi
    fi
    if [ -n "$ORIGIN_TOKEN" ]; then
        ORIGIN_REPORT=$STAGE/v45-consolidation-$ORIGIN_TOKEN.txt
        [ -f "$ORIGIN_REPORT" ] || ORIGIN_REPORT=$LEGACY_REPORT_DIR/v45-consolidation-$ORIGIN_TOKEN.txt
        ORIGIN_ROLLBACK=$TARGET/rollback/v45-data-consolidation-$ORIGIN_TOKEN
    else
        ORIGIN_REPORT=''
        ORIGIN_ROLLBACK=''
    fi
    REPORT_STATE=unknown
    if [ -n "$ORIGIN_REPORT" ] && [ -f "$ORIGIN_REPORT" ]; then
        if grep -q 'application_rollback_failed_manual_attention_required' "$ORIGIN_REPORT"; then REPORT_STATE=rollback_failed
        elif grep -q 'release=completed' "$ORIGIN_REPORT" && grep -q 'script_exit=0' "$ORIGIN_REPORT"; then REPORT_STATE=completed
        else REPORT_STATE=incomplete; fi
    fi
    ROLLBACK_STATE=missing
    if [ -n "$ORIGIN_ROLLBACK" ] && [ -e "$ORIGIN_ROLLBACK/rollback-state.txt" ]; then
        if validate_origin_snapshot; then ROLLBACK_STATE=valid; else ROLLBACK_STATE=invalid; fi
    fi
    marker_mtime=$(stat -c %Y "$BLOCKED" 2>/dev/null) || fail 'blocked_marker_mtime_unavailable'
    now_epoch=$(date +%s)
    MARKER_AGE=$((now_epoch - marker_mtime))
    [ "$MARKER_AGE" -ge 0 ] || MARKER_AGE=0
    baseline_kind
    RELEASE_MARKER_ACTION=$(python3 "$TMP/payload/release-marker.py" \
        --marker yes --lock owned --active-job "$ACTIVE_JOB" --age-seconds "$MARKER_AGE" \
        --baseline "$BASELINE_KIND" --rollback "$ROLLBACK_STATE" --report "$REPORT_STATE") ||
        fail "blocked_marker_recovery_denied action=$RELEASE_MARKER_ACTION"
    RECOVERY_ACTION=$RELEASE_MARKER_ACTION
    RECOVERY_DIR=$STAGE/marker-recovery-$STAMP
    mkdir -m 0700 "$RECOVERY_DIR"
    cp -p "$BLOCKED" "$RECOVERY_DIR/blocked.original"
    [ -z "$ORIGIN_REPORT" ] || [ ! -f "$ORIGIN_REPORT" ] || cp -p "$ORIGIN_REPORT" "$RECOVERY_DIR/origin-report.txt"
    [ -z "$ORIGIN_ROLLBACK" ] || [ ! -f "$ORIGIN_ROLLBACK/rollback-state.txt" ] || cp -p "$ORIGIN_ROLLBACK/rollback-state.txt" "$RECOVERY_DIR/origin-rollback-state.txt"
    {
        printf 'marker_sha256=%s\n' "$(sha256sum "$BLOCKED" | awk '{print $1}')"
        printf 'marker_stat=%s\n' "$(stat -c '%a:%u:%g:%Y' "$BLOCKED")"
        printf 'marker_bytes=%s\nmarker_age_seconds=%s\n' "$MARKER_BYTES" "$MARKER_AGE"
        printf 'lock=owned\nactive_writer=%s\nreport_state=%s\nrollback_state=%s\nbaseline=%s\naction=%s\n' \
            "$ACTIVE_JOB" "$REPORT_STATE" "$ROLLBACK_STATE" "$BASELINE_KIND" "$RECOVERY_ACTION"
        printf 'origin_token=%s\n' "${ORIGIN_TOKEN:-unknown}"
        printf 'origin_report=%s\norigin_rollback=%s\n' "${ORIGIN_REPORT:-unavailable}" "${ORIGIN_ROLLBACK:-unavailable}"
        printf 'created_utc=%s\n' "$(date -u +%FT%TZ)"
    } >"$RECOVERY_DIR/recovery-evidence.txt"
    chmod 0600 "$RECOVERY_DIR"/*
    chown "$OPERATOR:$(id -gn "$OPERATOR")" "$RECOVERY_DIR" "$RECOVERY_DIR"/*
    emit "blocked_marker_recovery=classified action=$RECOVERY_ACTION evidence=$(basename "$RECOVERY_DIR") baseline=$BASELINE_KIND report_state=$REPORT_STATE rollback_state=$ROLLBACK_STATE"
    case "$RECOVERY_ACTION" in
        stale_marker) : ;;
        rollback_required)
            [ "$ROLLBACK_STATE" = valid ] || fail 'rollback_snapshot_not_valid'
            restore_origin_snapshot || { ROLLBACK_FAILED=1; fail 'origin_application_rollback_failed'; }
            baseline_kind
            [ "$BASELINE_KIND" = verified ] || { ROLLBACK_FAILED=1; fail 'origin_rollback_did_not_restore_v45_baseline'; }
            ;;
        already_completed)
            SKIP_RELEASE=1
            ;;
        *) fail 'blocked_marker_state_not_recoverable' ;;
    esac
}

replace_recovered_marker() {
    [ "$BLOCKED_EXISTED" -eq 1 ] || return 0
    [ "$RECOVERY_ACTION" = stale_marker ] || [ "$RECOVERY_ACTION" = rollback_required ] || return 1
    printf '%s\n' "v45-release-$STAMP" >"$TMP/blocked.new"
    chmod 0600 "$TMP/blocked.new"
    mv -f "$TMP/blocked.new" "$BLOCKED"
    OLD_MARKER_ARCHIVED=1
    BLOCKED_CREATED=1
    emit "blocked_marker_recovery=archived_and_replaced action=$RECOVERY_ACTION archive=$(basename "$RECOVERY_DIR")"
}

verify_writer_tls() {
    STAGE_NAME=writer_tls_verify_full
    TLS_PROBE=$(cat <<'PY'
import os,sys
from psycopg.conninfo import conninfo_to_dict
from garmin_coverage import connect_verified
try:
 dsn=os.environ['SUPABASE_DATABASE_URL']; p=conninfo_to_dict(dsn)
 if p.get('host')!='db': print('tls_probe=blocked host_mismatch'); sys.exit(31)
 mode=p.get('sslmode') or ''
 if mode in {'disable','allow','prefer'}: print('tls_probe=blocked insecure_dsn_sslmode'); sys.exit(35)
 if mode not in {'','verify-full','require','verify-ca'}: print('tls_probe=blocked unsupported_dsn_sslmode'); sys.exit(35)
 ca=p.get('sslrootcert') or '/etc/gch-ca/server.crt'
 if ca!='/etc/gch-ca/server.crt': print('tls_probe=blocked ca_path_mismatch'); sys.exit(36)
 if not os.path.isfile(ca): print('tls_probe=blocked public_ca_missing'); sys.exit(32)
 # connect_verified overrides any accepted legacy/absent DSN mode by passing
 # sslmode=verify-full and this mounted public CA directly to psycopg.connect.
 with connect_verified(dsn,connect_timeout=8) as c:
  row=c.execute('SELECT ssl,version,current_database() FROM pg_stat_ssl JOIN pg_stat_activity USING(pid) WHERE pid=pg_backend_pid()').fetchone()
  if not row or row[0] is not True: print('tls_probe=failed pg_stat_ssl_false'); sys.exit(33)
  if row[2]!='postgres': print('tls_probe=failed database_identity_mismatch'); sys.exit(34)
 print('tls_probe=passed verify_full=connect_verified host=db pg_stat_ssl=true public_ca_only=yes')
except Exception as exc:
 print('tls_probe=failed category='+type(exc).__name__); sys.exit(1)
PY
)
    if compose_candidate --profile jobs run --rm --no-deps -T --entrypoint python writer -c "$TLS_PROBE" >"$TMP/tls.out" 2>"$TMP/tls.err"; then TLS_RC=0; else TLS_RC=$?; fi
    TLS_LINE=$(grep -m 1 '^tls_probe=' "$TMP/tls.out" 2>/dev/null || true)
    emit "${TLS_LINE:-tls_probe=failed category=$(python3 "$TMP/payload/compose-job.py" classify - <"$TMP/tls.err") exit=$TLS_RC}"
    [ "$TLS_RC" -eq 0 ] && [ "$TLS_LINE" = 'tls_probe=passed verify_full=connect_verified host=db pg_stat_ssl=true public_ca_only=yes' ] || fail 'writer_tls_probe_failed'
}

verify_writer_timezone() {
    STAGE_NAME=writer_timezone_rules
    if compose_candidate --profile jobs run --rm --no-deps -T --entrypoint python writer -c \
        'from datetime import datetime, timezone; from zoneinfo import ZoneInfo; z=ZoneInfo("Europe/Rome"); jan=datetime(2027,1,15,12,tzinfo=z).utcoffset().total_seconds(); jul=datetime(2027,7,15,12,tzinfo=z).utcoffset().total_seconds(); before=datetime(2027,3,28,0,59,tzinfo=timezone.utc).astimezone(z); after=datetime(2027,3,28,1,0,tzinfo=timezone.utc).astimezone(z); autumn_before=datetime(2027,10,31,0,59,tzinfo=timezone.utc).astimezone(z); autumn_after=datetime(2027,10,31,1,0,tzinfo=timezone.utc).astimezone(z); assert (jan,jul)==(3600,7200) and (before.hour,before.minute,before.utcoffset().total_seconds())==(1,59,3600) and (after.hour,after.minute,after.utcoffset().total_seconds())==(3,0,7200) and (autumn_before.hour,autumn_before.minute,autumn_before.utcoffset().total_seconds())==(2,59,7200) and (autumn_after.hour,autumn_after.minute,autumn_after.utcoffset().total_seconds())==(2,0,3600); print("writer_timezone=Europe/Rome winter_summer_and_dst_rules=verified")' \
        >"$TMP/timezone.out" 2>"$TMP/timezone.err"; then TZ_RC=0; else TZ_RC=$?; fi
    TZ_LINE=$(grep -m 1 '^writer_timezone=' "$TMP/timezone.out" 2>/dev/null || true)
    [ "$TZ_RC" -eq 0 ] && [ "$TZ_LINE" = 'writer_timezone=Europe/Rome winter_summer_and_dst_rules=verified' ] ||
        fail "writer_timezone_rules_unavailable_in_candidate_image_exit_$TZ_RC"
    emit "$TZ_LINE"
}

prepare_public_ca_volume() {
    STAGE_NAME=populate_public_ca_volume
    DB_ID=$(compose ps -q db | sed -n '1p')
    [ -n "$DB_ID" ] || fail 'database_container_missing_for_ca_capture'
    DB_DATA_DIR=$(compose exec -T db psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -Atc 'SHOW data_directory') || fail 'database_data_directory_query_failed'
    DB_CERT_PATH=$(compose exec -T db psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -Atc 'SHOW ssl_cert_file') || fail 'database_certificate_path_query_failed'
    case "$DB_CERT_PATH" in /*) ;; *) DB_CERT_PATH=$DB_DATA_DIR/$DB_CERT_PATH ;; esac
    "$DOCKER" exec "$DB_ID" openssl verify -purpose sslserver -verify_hostname db \
        -CAfile "$DB_CERT_PATH" "$DB_CERT_PATH" >"$TMP/database-cert-verify.out" 2>"$TMP/database-cert-verify.err" ||
        fail 'production_database_certificate_hostname_or_chain_invalid'
    "$DOCKER" exec "$DB_ID" sh -c 'cat "$1"' sh "$DB_CERT_PATH" \
        >"$TMP/server.crt" 2>"$TMP/database-cert-copy.err" ||
        fail 'production_database_public_certificate_copy_failed'
    [ -s "$TMP/server.crt" ] || fail 'production_database_public_certificate_empty'
    chmod 0644 "$TMP/server.crt"
    CA_CERT_SHA=$(sha256sum "$TMP/server.crt" | awk '{print $1}')
    DB_RUNTIME_IMAGE=$("$DOCKER" inspect --format '{{.Image}}' "$DB_ID")
    [ -n "$DB_RUNTIME_IMAGE" ] || fail 'database_runtime_image_unavailable_for_ca_copy'

    if "$DOCKER" volume inspect "$WRITER_CA_VOLUME" >/dev/null 2>&1; then
        volume_project=$("$DOCKER" volume inspect --format '{{ index .Labels "com.docker.compose.project" }}' "$WRITER_CA_VOLUME") || fail 'ca_volume_labels_unavailable'
        volume_key=$("$DOCKER" volume inspect --format '{{ index .Labels "com.docker.compose.volume" }}' "$WRITER_CA_VOLUME") || fail 'ca_volume_labels_unavailable'
        [ "$volume_project" = "$PROJECT" ] && [ "$volume_key" = db-ca ] || fail 'ca_volume_identity_conflict'
    else
        "$DOCKER" volume create --label "com.docker.compose.project=$PROJECT" \
            --label com.docker.compose.volume=db-ca "$WRITER_CA_VOLUME" >"$TMP/ca-volume-create.out" 2>"$TMP/ca-volume-create.err" ||
            fail 'ca_volume_create_failed'
        CA_VOLUME_CREATED=1
    fi

    "$DOCKER" run --rm --network none --read-only -v "$WRITER_CA_VOLUME:/etc/gch-ca:ro" \
        --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c \
        'set -eu; n=0; for f in /etc/gch-ca/*; do [ -e "$f" ] || continue; [ "${f##*/}" = server.crt ] && [ -f "$f" ] && [ ! -L "$f" ] || exit 41; n=$((n+1)); done; [ "$n" -le 1 ]' \
        >"$TMP/ca-volume-contents.out" 2>"$TMP/ca-volume-contents.err" || fail 'ca_volume_contains_unexpected_or_private_material'

    if "$DOCKER" run --rm --network none --read-only -v "$WRITER_CA_VOLUME:/etc/gch-ca:ro" \
        --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c \
        'test -s /etc/gch-ca/server.crt && sha256sum /etc/gch-ca/server.crt | awk "{print \$1}"' \
        >"$TMP/ca-volume-existing.sha" 2>"$TMP/ca-volume-read.err"; then
        EXISTING_CA_SHA=$(tr -d '\r\n' <"$TMP/ca-volume-existing.sha")
        [ "$EXISTING_CA_SHA" = "$CA_CERT_SHA" ] || fail 'ca_volume_certificate_differs_from_live_postgres'
    else
        "$DOCKER" run --rm --network none --read-only -v "$WRITER_CA_VOLUME:/etc/gch-ca:ro" \
            --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c \
            'for f in /etc/gch-ca/*; do [ -e "$f" ] || continue; printf "%s\n" "${f##*/}"; done' \
            >"$TMP/ca-volume-entries.txt" 2>"$TMP/ca-volume-read.err" || fail 'ca_volume_read_failed'
        [ ! -s "$TMP/ca-volume-entries.txt" ] || fail 'ca_volume_has_unexpected_contents'
        if cat "$TMP/server.crt" | "$DOCKER" run --rm --network none --read-only --user 0:0 -i \
            -v "$WRITER_CA_VOLUME:/etc/gch-ca:rw" --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c \
            'set -eu; test -z "$(find /etc/gch-ca -mindepth 1 -maxdepth 1 -print -quit)"; cat > /etc/gch-ca/server.crt; test -s /etc/gch-ca/server.crt; chmod 0444 /etc/gch-ca/server.crt' \
            >"$TMP/ca-volume-populate.out" 2>"$TMP/ca-volume-populate.err"; then :
        else
            CA_POPULATE_RC=$?
            emit "ca_volume_population=failed exit=$CA_POPULATE_RC"
            fail 'ca_volume_population_failed'
        fi
    fi
    VOLUME_CA_SHA=$("$DOCKER" run --rm --network none --read-only -v "$WRITER_CA_VOLUME:/etc/gch-ca:ro" \
        --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c \
        'test -s /etc/gch-ca/server.crt && sha256sum /etc/gch-ca/server.crt | awk "{print \$1}"' \
        2>"$TMP/ca-volume-final.err") || fail 'ca_volume_final_verification_failed'
    [ "$VOLUME_CA_SHA" = "$CA_CERT_SHA" ] || fail 'ca_volume_certificate_sha256_mismatch'
    CA_VOLUME_MODE=$("$DOCKER" run --rm --network none --read-only -v "$WRITER_CA_VOLUME:/etc/gch-ca:ro" \
        --entrypoint /bin/sh "$DB_RUNTIME_IMAGE" -c 'stat -c %a /etc/gch-ca/server.crt' \
        2>"$TMP/ca-volume-mode.err") || fail 'ca_volume_certificate_mode_unavailable'
    [ "$CA_VOLUME_MODE" = 444 ] || fail 'ca_volume_certificate_not_readonly'
    emit "writer_ca_volume=verified name=$WRITER_CA_VOLUME sha256=$CA_CERT_SHA mode=$CA_VOLUME_MODE public_certificate_only=yes source=live_postgres_certificate"
}

finish() {
    rc=$?
    trap - 0 HUP INT TERM
    if [ "$rc" -ne 0 ] && [ "$CHANGED" -eq 1 ]; then
        emit 'recovery=starting_app_images_and_writer_configuration_only'
        if rollback_images; then emit 'recovery=application_rollback_passed_database_not_restored'
        else ROLLBACK_FAILED=1; emit 'recovery=application_rollback_failed_manual_attention_required'; fi
    fi
    if [ "$SUCCESS" -eq 1 ]; then
        if [ -e "$BLOCKED" ]; then
            if rm -f "$BLOCKED"; then emit 'writer_block_marker=removed_after_verified_completion'
            else rc=1; emit 'writer_block_marker=remove_failed_manual_attention_required'; fi
        fi
    elif [ "$ROLLBACK_FAILED" -eq 1 ]; then
        emit "writer_block_marker=retained path=$BLOCKED; cron_jobs_remain_blocked_until_manual_recovery"
    elif [ "$OLD_MARKER_ARCHIVED" -eq 1 ]; then
        restore_tmp=$TARGET/.blocked-restore-$STAMP
        if cp -p "$RECOVERY_DIR/blocked.original" "$restore_tmp" && mv -f "$restore_tmp" "$BLOCKED"; then
            BLOCKED_CREATED=0
            emit 'writer_block_marker=original_restored_after_aborted_release'
        else
            rm -f "$restore_tmp" 2>/dev/null || true
            rc=1
            emit 'writer_block_marker=original_restore_failed_manual_attention_required'
        fi
    elif [ "$BLOCKED_CREATED" -eq 1 ]; then
        if rm -f "$BLOCKED"; then emit 'writer_block_marker=removed_after_aborted_release'
        else rc=1; emit 'writer_block_marker=remove_failed_manual_attention_required'; fi
    fi
    if [ "$CA_VOLUME_CREATED" -eq 1 ] && [ "$SUCCESS" -ne 1 ]; then
        emit 'writer_ca_volume=public_certificate_volume_created_by_aborted_release_retained_for_manual_review'
    fi
    if ! rm -rf "$TMP"; then rc=1; emit 'private_temp_cleanup=failed_manual_attention_required'; fi
    if [ "$rc" -eq 0 ] && [ "$SUCCESS" -eq 1 ]; then emit 'release=completed'; fi
    emit "script_exit=$rc report=$REPORT"
    exec 1>&3 3>&-
    cat "$REPORT"
    exit "$rc"
}
trap finish 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

emit "start project=$PROJECT scope=frontend_writer_only real_garmin_sync=$([ "$SIMULATION" = 1 ] && echo no || echo one)"
PYTHON_VERSION=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || fail 'host_python3_runtime_unavailable'
PYTHON_MAJOR=$(printf '%s' "$PYTHON_VERSION" | cut -d. -f1)
PYTHON_MINOR=$(printf '%s' "$PYTHON_VERSION" | cut -d. -f2)
case "$PYTHON_MAJOR:$PYTHON_MINOR" in *[!0-9:]*) fail 'host_python3_version_unparseable' ;; esac
[ "$PYTHON_MAJOR" -gt 3 ] || { [ "$PYTHON_MAJOR" -eq 3 ] && [ "$PYTHON_MINOR" -ge 8 ]; } ||
    fail 'host_python3_8_or_newer_required_for_release_helpers'
emit "host_python_runtime=compatible version=$PYTHON_VERSION helper_requirement=3.8_plus"
[ -e "$LOCK" ] || fail 'shared_job_lock_missing'
command -v flock >/dev/null 2>&1 || fail 'shared_job_lock_tool_missing'
exec 9>>"$LOCK"
flock -n 9 || fail 'shared_job_lock_busy'
emit 'shared_job_lock=acquired'
if [ -e "$BLOCKED" ] || [ -L "$BLOCKED" ]; then
    [ -f "$BLOCKED" ] && [ ! -L "$BLOCKED" ] || fail 'blocked_marker_not_regular_file'
    BLOCKED_EXISTED=1
    MARKER_BYTES=$(wc -c <"$BLOCKED" | tr -d ' ')
    [ "$MARKER_BYTES" -le 256 ] || fail 'blocked_marker_size_unexpected'
    emit "existing_blocked_marker=preserved bytes=$MARKER_BYTES"
else
    printf '%s\n' "v45-release-$STAMP" >"$TMP/blocked.new"
    chmod 0600 "$TMP/blocked.new"
    mv "$TMP/blocked.new" "$BLOCKED"
    BLOCKED_CREATED=1
    emit 'writer_block_marker=created'
fi

STAGE_NAME=package_integrity
verify_package_integrity

STAGE_NAME=compose_and_service_identity
compose --profile jobs config --format json >"$TMP/compose.json" 2>"$TMP/compose.err" || fail 'compose_config_failed'
chmod 0600 "$TMP/compose.json" "$TMP/compose.err"
if python3 "$TMP/payload/compose-job.py" baseline <"$TMP/compose.json" >"$TMP/baseline.out" 2>"$TMP/baseline.err"; then
    emit 'compose_v45_baseline=identity_verified;writer_ca_mount_not_required_on_old_file=yes'
else
    BASELINE_RC=$?
    chmod 0600 "$TMP/baseline.err"
    while IFS= read -r baseline_detail; do emit "compose_baseline_detail=$baseline_detail"; done <"$TMP/baseline.err"
    fail "compose_baseline_failed_exit_$BASELINE_RC"
fi
compose_candidate --profile jobs config --format json >"$TMP/compose-candidate.json" 2>"$TMP/compose-candidate.err" || fail 'candidate_compose_render_failed'
chmod 0600 "$TMP/compose-candidate.json" "$TMP/compose-candidate.err"
if python3 "$TMP/payload/compose-job.py" contract "$STACK" \
    <"$TMP/compose-candidate.json" >"$TMP/services.env" 2>"$TMP/contract.err"; then
    chmod 0600 "$TMP/services.env" "$TMP/contract.err"
else
    CONTRACT_RC=$?
    chmod 0600 "$TMP/services.env" "$TMP/contract.err"
    while IFS= read -r contract_detail; do emit "compose_contract_detail=$contract_detail"; done <"$TMP/contract.err"
    fail "compose_contract_failed_exit_$CONTRACT_RC"
fi
WEB_IMAGE=$(awk -F= '$1=="WEB_IMAGE" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
WRITER_IMAGE=$(awk -F= '$1=="WRITER_IMAGE" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
REST_IMAGE=$(awk -F= '$1=="REST_IMAGE" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
WEB_HOST=$(awk -F= '$1=="WEB_HOST" {print $2}' "$TMP/services.env")
WEB_PORT=$(awk -F= '$1=="WEB_PORT" {print $2}' "$TMP/services.env")
WRITER_HOST=$(awk -F= '$1=="WRITER_HOST" {print $2}' "$TMP/services.env")
WRITER_SSLMODE=$(awk -F= '$1=="WRITER_SSLMODE" {print $2}' "$TMP/services.env")
WRITER_TLS_ENFORCEMENT=$(awk -F= '$1=="WRITER_TLS_ENFORCEMENT" {print $2}' "$TMP/services.env")
WRITER_CA_PATH=$(awk -F= '$1=="WRITER_CA_PATH" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
WRITER_CA_VOLUME=$(awk -F= '$1=="WRITER_CA_VOLUME" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
WRITER_CA_MOUNT=$(awk -F= '$1=="WRITER_CA_MOUNT" {print $2}' "$TMP/services.env")
WRITER_PRIVATE_KEY_MOUNT=$(awk -F= '$1=="WRITER_PRIVATE_KEY_MOUNT" {print $2}' "$TMP/services.env")
WRITER_TIMEZONE=$(awk -F= '$1=="WRITER_TIMEZONE" {print substr($0,index($0,"=")+1)}' "$TMP/services.env")
    case "$WEB_IMAGE$WRITER_IMAGE$REST_IMAGE" in *[!A-Za-z0-9._/:@-]*|'') fail 'compose_image_reference_invalid' ;; esac
emit "compose_candidate=validated rest_image=$REST_IMAGE writer_service_profile=jobs writer_host=$WRITER_HOST writer_sslmode=$WRITER_SSLMODE tls_enforcement=$WRITER_TLS_ENFORCEMENT writer_ca_path=$WRITER_CA_PATH writer_ca_volume=$WRITER_CA_VOLUME writer_ca_mount=$WRITER_CA_MOUNT private_key_mount=$WRITER_PRIVATE_KEY_MOUNT dashboard_bind=$WEB_HOST:$WEB_PORT"
[ "$WRITER_SSLMODE" = verify-full ] && [ "$WRITER_TLS_ENFORCEMENT" = connect_verified ] &&
    [ "$WRITER_CA_PATH" = /etc/gch-ca/server.crt ] || fail 'writer_candidate_tls_contract_mismatch'
[ "$WRITER_TIMEZONE" = Europe/Rome ] || fail 'writer_application_timezone_contract_mismatch'
STAGE_NAME=auth_gateway_preflight
auth_gateway_health_check "http://$WEB_HOST:$WEB_PORT/auth/v1/health" || fail 'auth_gateway_health_preflight_failed'
if [ -e "$OVERLAY" ] || [ -L "$OVERLAY" ]; then
    [ -f "$OVERLAY" ] && [ ! -L "$OVERLAY" ] || fail 'installed_writer_overlay_not_regular_file'
    [ "$(sha256sum "$OVERLAY" | awk '{print $1}')" = "$EXPECTED_OVERLAY_SHA" ] || fail 'installed_writer_overlay_conflicts_with_release'
    OVERLAY_EXISTED=1
    emit 'installed_writer_overlay=matches_release_candidate'
else
    OVERLAY_EXISTED=0
    emit 'installed_writer_overlay=absent;baseline_writer_without_ca_is_expected=yes'
fi
recover_existing_marker
if [ -e "$OVERLAY" ] || [ -L "$OVERLAY" ]; then
    [ -f "$OVERLAY" ] && [ ! -L "$OVERLAY" ] || fail 'recovered_writer_overlay_not_regular_file'
    [ "$(sha256sum "$OVERLAY" | awk '{print $1}')" = "$EXPECTED_OVERLAY_SHA" ] || fail 'recovered_writer_overlay_conflicts_with_release'
    OVERLAY_EXISTED=1
else
    OVERLAY_EXISTED=0
fi
if ! external_health_snapshot >"$TMP/external-before.txt" 2>"$TMP/external-before-error.txt"; then
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-before-error.txt"
    fail 'external_container_snapshot_failed_before_release'
fi
chmod 0600 "$TMP/external-before.txt" "$TMP/external-before-error.txt"
if ! external_health_valid "$TMP/external-before.txt" >"$TMP/external-before-summary.txt" 2>"$TMP/external-before-validation-error.txt"; then
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-before-error.txt"
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-before-validation-error.txt"
    while IFS= read -r line; do [ -z "$line" ] || emit "external_container_state=$line"; done <"$TMP/external-before.txt"
    fail 'scout_or_home_assistant_health_not_verified'
fi
emit "$(cat "$TMP/external-before-summary.txt")"
"$DOCKER" stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' >"$TMP/docker-stats-before.txt" 2>/dev/null || fail 'container_resource_sample_unavailable'
emit 'external_services=verified_before_release'

STAGE_NAME=runtime_preflight
for service in db auth rest api-gw web; do
    id=$(compose ps -q "$service" 2>/dev/null | sed -n '1p')
    [ -n "$id" ] || fail "service_${service}_container_missing"
    state=$(python3 "$EXTERNAL_HEALTH_HELPER" inspect-state "$DOCKER" "$id")
    case "$state" in 'true false healthy'|'true false none') ;; *) fail "service_${service}_state=$state" ;; esac
done
compose up --help >"$TMP/compose-up-help.txt" 2>&1 || fail 'compose_up_help_unavailable'
grep -q -- '--no-build' "$TMP/compose-up-help.txt" || fail 'compose_no_build_flag_unavailable'
WEB_ID=$(compose ps -q web | sed -n '1p')
ACTIVE_WEB_IMAGE=$($DOCKER inspect --format '{{.Config.Image}}' "$WEB_ID")
[ "$ACTIVE_WEB_IMAGE" = "$WEB_IMAGE" ] || fail 'active_frontend_image_differs_from_compose'
REST_ID=$(compose ps -q rest | sed -n '1p')
ACTIVE_REST_IMAGE=$($DOCKER inspect --format '{{.Config.Image}}' "$REST_ID")
[ "$ACTIVE_REST_IMAGE" = "$REST_IMAGE" ] || fail 'active_postgrest_image_differs_from_compose'
case "$ACTIVE_REST_IMAGE" in *v16.6*) ;; *) fail 'active_postgrest_not_16_6' ;; esac
OLD_WEB_ID=$("$DOCKER" inspect --format '{{.Image}}' "$WEB_ID")
[ -n "$OLD_WEB_ID" ] || fail 'active_frontend_image_unavailable'
if "$DOCKER" image inspect "$WRITER_IMAGE" >/dev/null 2>&1; then
    OLD_WRITER_PRESENT=1
    OLD_WRITER_ID=$("$DOCKER" image inspect --format '{{.Id}}' "$WRITER_IMAGE")
else
    OLD_WRITER_PRESENT=0
    OLD_WRITER_ID=''
fi
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
[ "$available" -ge "$MIN_AVAILABLE_KIB" ] || fail 'memory_available_below_300MiB'
oom_before=$(awk '$1=="oom_kill" {print $2}' /proc/vmstat 2>/dev/null || echo 0)
swap_before=$(awk '$1=="SwapFree:" {print $2}' /proc/meminfo 2>/dev/null || echo 0)
if [ "$SIMULATION" != 1 ]; then CRON=/etc/cron.d/garmin-coaching-hub; fi
[ -r "$CRON" ] || fail 'cron_definition_unavailable'
CRON_SHA=$(sha256sum "$CRON" | awk '{print $1}')
grep -Eq '^[[:space:]]*30[[:space:]]+2[[:space:]].*nas-jobs\.sh.*sync' "$CRON" || fail 'writer_schedule_0230_not_found'
grep -Eq '^[[:space:]]*30[[:space:]]+5[[:space:]].*nas-jobs\.sh.*backup' "$CRON" || fail 'backup_schedule_0530_not_found'
HOST_TZ=$(date +%Z 2>/dev/null || echo unknown)
HOST_UTC_OFFSET=$(date +%z 2>/dev/null || echo unknown)
emit "host_clock_timezone=$HOST_TZ host_utc_offset=$HOST_UTC_OFFSET cron_schedule=DSM_local_time writer_civil_timezone=$WRITER_TIMEZONE"
if command -v pidof >/dev/null 2>&1; then
    pidof crond >/dev/null 2>&1 || pidof cron >/dev/null 2>&1 || fail 'cron_daemon_not_running'
else
    ps -ef 2>/dev/null | grep -Eq '[c]ron(d)?' || fail 'cron_daemon_not_running'
fi
emit 'cron_configuration=02:30_sync|05:30_backup; scheduler_file_read_only=yes'
LAST_STATUS=$(awk '$2=="sync" {v=$1" "$3; for(i=1;i<=NF;i++) if($i~/^exit=/)v=v" "$i} END{print v}' "$TARGET/job-status.log" 2>/dev/null || true)
emit "previous_sync_status=${LAST_STATUS:-unrecorded}"

STAGE_NAME=lock_and_backup
mkdir -m 0700 "$ROLLBACK"
compose exec -T db psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -Atc 'SHOW server_version' >"$TMP/db-version.txt" || fail 'database_readonly_probe_failed'
case "$(cat "$TMP/db-version.txt")" in 17.6*) ;; *) fail 'postgres_version_not_17_6' ;; esac
ACL=$(compose exec -T db psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -Atc "SELECT has_function_privilege('anon','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text||'|'||has_function_privilege('authenticated','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text||'|'||has_function_privilege('postgres','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text||'|'||has_function_privilege('service_role','public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)','EXECUTE')::text") || fail 'coach_rpc_acl_query_failed'
[ "$ACL" = 'false|true|true|true' ] || fail 'coach_rpc_acl_contract_changed'
emit 'coach_rpc_acl=anon_denied_authenticated_postgres_service_role_allowed'

# Snapshot host files and preserve old image IDs before changing image aliases.
if [ -f "$SCRIPT_DIR/run-writer.sh" ]; then cp -p "$SCRIPT_DIR/run-writer.sh" "$ROLLBACK/run-writer.sh"; RUNNER_SAVED=1; else fail 'installed_writer_runner_missing'; fi
if [ -f "$SCRIPT_DIR/compose-job.py" ]; then cp -p "$SCRIPT_DIR/compose-job.py" "$ROLLBACK/compose-job.py"; HELPER_EXISTED=1; fi
if [ "$OVERLAY_EXISTED" -eq 1 ]; then
    cp -p "$OVERLAY" "$ROLLBACK/compose.v45-writer-ca.yaml"
    OVERLAY_SAVED=1
fi

STAGE_NAME=verified_backup
BACKUP_RAW=$TMP/backup.raw
if sh "$SCRIPT_DIR/backup.sh" "$STACK" "$BACKUPS" >"$BACKUP_RAW" 2>&1; then BACKUP_RC=0; else BACKUP_RC=$?; fi
if [ "$BACKUP_RC" -ne 0 ]; then
    BACKUP_SAFE=$LOGDIR/v45-backup-$STAMP.log
    python3 - "$BACKUP_RAW" "$BACKUP_SAFE" "$BACKUP_RC" <<'PY'
import os,re,sys
src,dst,rc=sys.argv[1:]
patterns=[(re.compile(r'(?i)\b(?:postgres(?:ql)?|https?)://[^\s\'\"]+'),'[URL REDACTED]'),
          (re.compile(r'\bGCDC_[A-Za-z0-9_-]+'),'[GARMIN KEY REDACTED]'),
          (re.compile(r'(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+'),r'\1\2[REDACTED]'),
          (re.compile(r'(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b'),'[EMAIL REDACTED]')]
useful=re.compile(r'(?i)(error|failed|denied|invalid|not found|timeout|refused|space|dump|restore|sha256|exit)')
with open(dst,'w',encoding='utf-8') as out:
 out.write('backup_exit='+rc+'\n')
 for line in open(src,encoding='utf-8',errors='replace'):
  if not useful.search(line): continue
  if re.search(r'(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)',line):
   out.write('[SENSITIVE LINE SUPPRESSED]\n'); continue
  for p,repl in patterns: line=p.sub(repl,line)
  out.write(line[:400])
os.chmod(dst,0o600)
PY
    chown root:root "$BACKUP_SAFE"
    tail -n 8 "$BACKUP_SAFE" | while IFS= read -r line; do emit "backup_log=$line"; done
    fail "backup_script_exit_$BACKUP_RC log=$(basename "$BACKUP_SAFE")"
fi
BACKUP=$(tail -n 1 "$BACKUP_RAW")
case "$BACKUP" in "$BACKUPS"/gch-*) ;; *) fail 'backup_path_not_published' ;; esac
[ -s "$BACKUP/database.dump" ] && [ -s "$BACKUP/SHA256SUMS" ] || fail 'backup_artifact_incomplete'
(cd "$BACKUP" && sha256sum -c SHA256SUMS >/dev/null) || fail 'backup_checksum_failed'
compose exec -T db pg_restore --list <"$BACKUP/database.dump" >"$TMP/backup.toc" 2>"$TMP/backup.err" || fail 'backup_toc_failed'
[ -s "$TMP/backup.toc" ] || fail 'backup_toc_empty'
emit "backup=verified name=$(basename "$BACKUP") bytes=$(wc -c <"$BACKUP/database.dump" | tr -d ' ') sha256=$(sha256sum "$BACKUP/database.dump" | awk '{print $1}') toc=valid"

# The old production Compose is validated as a baseline above. Only after a
# complete verified backup do we populate the isolated public-CA volume used
# by the separately rendered release candidate.
prepare_public_ca_volume

inventory() {
    "$DOCKER" exec -i "$DB_ID" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -At <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT (SELECT count(*) FROM coaching.garmin_activities)||'|'||
       (SELECT count(DISTINCT activity_id) FROM coaching.garmin_activities)||'|'||
       (SELECT count(*) FROM coaching.garmin_daily_metrics)||'|'||
       (SELECT count(*) FROM coaching.import_coverage)||'|'||
       coalesce((SELECT extract(epoch FROM max(attempted_at)) FROM coaching.import_coverage),0);
COMMIT;
SQL
}
DB_ID=$(compose ps -q db | sed -n '1p')
BEFORE=$(inventory) || fail 'pre_sync_inventory_failed'
emit "inventory_before=$BEFORE"
replace_recovered_marker
if [ "$SKIP_RELEASE" -eq 1 ]; then
    STAGE_NAME=verify_previously_completed_release
    verify_writer_tls
    curl -fsS -o /dev/null --max-time 10 "http://$WEB_HOST:$WEB_PORT/" || fail 'completed_release_dashboard_check_failed'
    auth_gateway_health_check "http://$WEB_HOST:$WEB_PORT/auth/v1/health" || fail 'completed_release_auth_check_failed'
    AFTER=$(inventory) || fail 'completed_release_inventory_failed'
    [ "$AFTER" = "$BEFORE" ] || fail 'completed_release_inventory_changed_without_sync'
    [ "$(printf '%s' "$AFTER" | cut -d'|' -f1)" = "$(printf '%s' "$AFTER" | cut -d'|' -f2)" ] || fail 'completed_release_activity_ids_not_unique'
    [ "$(sha256sum "$CRON" | awk '{print $1}')" = "$CRON_SHA" ] || fail 'cron_definition_changed'
    if ! external_health_snapshot >"$TMP/external-after.txt" 2>"$TMP/external-after-error.txt"; then
        while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-after-error.txt"
        fail 'external_container_snapshot_failed_after_release'
    fi
    chmod 0600 "$TMP/external-after.txt" "$TMP/external-after-error.txt"
    if ! external_health_valid "$TMP/external-after.txt" >"$TMP/external-after-summary.txt" 2>"$TMP/external-after-validation-error.txt"; then
        while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-after-validation-error.txt"
        fail 'scout_or_home_assistant_unhealthy_after_release'
    fi
    external_health_ids_unchanged "$TMP/external-before.txt" "$TMP/external-after.txt" >"$TMP/external-identity-summary.txt" 2>"$TMP/external-identity-error.txt" || {
        while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-identity-error.txt"
        fail 'scout_or_home_assistant_container_recreated'
    }
    emit "$(cat "$TMP/external-identity-summary.txt")"
    "$DOCKER" stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' >"$TMP/docker-stats-after.txt" 2>/dev/null || fail 'post_release_resource_sample_unavailable'
    available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
    [ "$available" -ge "$STOP_AVAILABLE_KIB" ] || fail 'memory_available_below_150MiB_after_release'
    oom_after=$(awk '$1=="oom_kill" {print $2}' /proc/vmstat 2>/dev/null || echo 0)
    [ "$oom_after" = "$oom_before" ] || fail 'host_oom_counter_increased'
    swap_after=$(awk '$1=="SwapFree:" {print $2}' /proc/meminfo 2>/dev/null || echo 0)
    swap_growth=$((swap_before - swap_after))
    [ "$swap_growth" -le 65536 ] || fail 'swap_growth_above_64MiB'
    emit "release=already_completed_verified_no_garmin_replay inventory=$AFTER"
    SUCCESS=1
    exit 0
fi

STAGE_NAME=load_release_images
"$DOCKER" load -i "$TMP/payload/images.tar" >"$TMP/image-load.out" 2>"$TMP/image-load.err" || fail 'docker_image_load_failed'
for spec in "$WEB_ARTIFACT" "$WRITER_ARTIFACT"; do
    arch=$("$DOCKER" image inspect --format '{{.Os}}/{{.Architecture}}' "$spec" 2>/dev/null || true)
    [ "$arch" = 'linux/amd64' ] || fail 'release_image_architecture_mismatch'
done

# Preserve the currently running frontend image and the writer image tag, if present.
"$DOCKER" tag "$OLD_WEB_ID" "gch-v45-rollback-web:$STAMP"
if [ "$OLD_WRITER_PRESENT" -eq 1 ]; then "$DOCKER" tag "$OLD_WRITER_ID" "gch-v45-rollback-writer:$STAMP"; fi
{
    printf 'created_utc=%s\n' "$STAMP"
    printf 'project=%s\nweb_service_image=%s\nweb_previous_image_id=%s\nweb_rollback_tag=gch-v45-rollback-web:%s\n' "$PROJECT" "$WEB_IMAGE" "$OLD_WEB_ID" "$STAMP"
    printf 'writer_service_image=%s\nwriter_previous_image_id=%s\nwriter_previous_tag_present=%s\nwriter_rollback_tag=gch-v45-rollback-writer:%s\n' "$WRITER_IMAGE" "${OLD_WRITER_ID:-none}" "$OLD_WRITER_PRESENT" "$STAMP"
    printf 'backup=%s\ncron_sha256=%s\n' "$(basename "$BACKUP")" "$CRON_SHA"
    printf 'run_writer_previous_sha256=%s\n' "$(sha256sum "$ROLLBACK/run-writer.sh" | awk '{print $1}')"
    if [ "$HELPER_EXISTED" -eq 1 ]; then printf 'compose_helper_previous_sha256=%s\n' "$(sha256sum "$ROLLBACK/compose-job.py" | awk '{print $1}')"; else printf 'compose_helper_previous=absent\n'; fi
    if [ "$OVERLAY_SAVED" -eq 1 ]; then
        printf 'compose_overlay_previous_sha256=%s\n' "$(sha256sum "$ROLLBACK/compose.v45-writer-ca.yaml" | awk '{print $1}')"
    else
        printf 'compose_overlay_previous_sha256=absent\n'
    fi
} >"$ROLLBACK/rollback-state.txt"
chmod 0600 "$ROLLBACK/rollback-state.txt"
chown root:root "$ROLLBACK/rollback-state.txt"
CHANGED=1
WEB_TAGGED=1
"$DOCKER" tag "$WEB_ARTIFACT" "$WEB_IMAGE"
WRITER_TAGGED=1
"$DOCKER" tag "$WRITER_ARTIFACT" "$WRITER_IMAGE"
cp "$TMP/payload/run-writer.sh" "$TMP/run-writer.new"
cp "$TMP/payload/compose-job.py" "$TMP/compose-job.new"
chmod 0755 "$TMP/run-writer.new"
chmod 0644 "$TMP/compose-job.new"
mv "$TMP/run-writer.new" "$SCRIPT_DIR/run-writer.sh"
RUNNER_SAVED=1
mv "$TMP/compose-job.new" "$SCRIPT_DIR/compose-job.py"
cp "$CANDIDATE_OVERLAY" "$TMP/compose-overlay.new"
chmod 0644 "$TMP/compose-overlay.new"
OVERLAY_INSTALLED=1
mv "$TMP/compose-overlay.new" "$OVERLAY"
emit 'writer_ca_overlay=installed_for_persistent_scheduled_jobs'

verify_writer_tls
verify_writer_timezone

STAGE_NAME=single_controlled_garmin_sync
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
[ "$available" -ge "$MIN_AVAILABLE_KIB" ] || fail 'memory_available_below_300MiB_before_writer'
RAW=$TMP/writer.raw
if run_writer_guarded "$RAW" "$TMP/writer-resource-samples.txt"; then SYNC_RC=0; else SYNC_RC=$?; fi
SAFE_LOG=$LOGDIR/v45-sync-$STAMP.log
python3 - "$RAW" "$SAFE_LOG" "$SYNC_RC" <<'PY'
import os,re,sys
src,dst,rc=sys.argv[1:]
patterns=[(re.compile(r'(?i)\b(?:postgres(?:ql)?|https?)://[^\s\'\"]+'),'[URL REDACTED]'),
          (re.compile(r'\bGCDC_[A-Za-z0-9_-]+'),'[GARMIN KEY REDACTED]'),
          (re.compile(r'(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+'),r'\1\2[REDACTED]')]
useful=re.compile(r'(?i)(error|failed|denied|tls|ssl|dns|timeout|refused|unauthorized|authentication|writer_start|"exit_code"|"inserted"|"updated"|"saved"|"partial")')
with open(dst,'w',encoding='utf-8') as out:
 out.write('sync_exit='+rc+'\n')
 for line in open(src,encoding='utf-8',errors='replace'):
  if not useful.search(line): continue
  if re.search(r'(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)',line):
   out.write('[SENSITIVE LINE SUPPRESSED]\n'); continue
  for p,r in patterns: line=p.sub(r,line)
  out.write(line[:400])
os.chmod(dst,0o600)
PY
chown root:root "$SAFE_LOG"
if [ "$SYNC_RC" -ne 0 ]; then
    tail -n 12 "$SAFE_LOG" | sed -E 's#([[:alnum:]_./-]+@[[:alnum:].-]+)#[DB USER REDACTED]#g' | while IFS= read -r line; do emit "writer_log=$line"; done
    record_sync_failure "$SYNC_RC"
    fail "garmin_sync_exit_$SYNC_RC"
fi
if ! grep -Eq '"exit_code"[[:space:]]*:[[:space:]]*0' "$RAW"; then
    record_sync_failure summary_missing
    fail 'writer_success_summary_missing'
fi
if AFTER=$(inventory); then :; else record_sync_failure post_sync_inventory_failed; fail 'post_sync_inventory_failed'; fi
OLD_ACTIVITIES=$(printf '%s' "$BEFORE" | cut -d'|' -f1)
NEW_ACTIVITIES=$(printf '%s' "$AFTER" | cut -d'|' -f1)
NEW_DISTINCT=$(printf '%s' "$AFTER" | cut -d'|' -f2)
OLD_DAYS=$(printf '%s' "$BEFORE" | cut -d'|' -f3)
NEW_DAYS=$(printf '%s' "$AFTER" | cut -d'|' -f3)
OLD_COVERAGE=$(printf '%s' "$BEFORE" | cut -d'|' -f5)
NEW_COVERAGE=$(printf '%s' "$AFTER" | cut -d'|' -f5)
if [ "$NEW_ACTIVITIES" -lt "$OLD_ACTIVITIES" ] || [ "$NEW_DAYS" -lt "$OLD_DAYS" ]; then
    record_sync_failure inventory_decreased
    fail 'database_inventory_decreased'
fi
if [ "$NEW_ACTIVITIES" -ne "$NEW_DISTINCT" ]; then
    record_sync_failure duplicate_activity_ids
    fail 'duplicate_activity_ids_detected'
fi
if ! awk -v before="$OLD_COVERAGE" -v after="$NEW_COVERAGE" 'BEGIN {exit !(after > before)}'; then
    record_sync_failure coverage_not_recorded
    fail 'coverage_attempt_not_recorded'
fi
printf '%s sync OK\n' "$(date -u +%FT%TZ)" >>"$TARGET/job-status.log"
chown root:root "$TARGET/job-status.log"
emit "writer_sync=passed exit=0 inventory_after=$AFTER duplicate_activity_ids=none"
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
[ "$available" -ge "$STOP_AVAILABLE_KIB" ] || fail 'memory_available_below_150MiB_after_writer'
oom_after_writer=$(awk '$1=="oom_kill" {print $2}' /proc/vmstat 2>/dev/null || echo 0)
[ "$oom_after_writer" = "$oom_before" ] || fail 'host_oom_counter_increased_during_writer'
swap_after_writer=$(awk '$1=="SwapFree:" {print $2}' /proc/meminfo 2>/dev/null || echo 0)
swap_growth_writer=$((swap_before - swap_after_writer))
[ "$swap_growth_writer" -le 65536 ] || fail 'swap_growth_above_64MiB_during_writer'
emit "writer_resource_check=passed mem_available_kib=$available swap_growth_kib=$swap_growth_writer oom_delta=0"

STAGE_NAME=frontend_promotion
if [ "$SIMULATION" = 1 ] && [ "$FAIL_POINT" = before_promotion ]; then
    fail 'simulation_injected_before_frontend_promotion'
fi
PROMOTED=1
if compose up -d --no-deps --no-build web >"$TMP/web-up.out" 2>"$TMP/web-up.err"; then :
else
    WEB_UP_RC=$?
    WEB_UP_CATEGORY=$(python3 "$TMP/payload/compose-job.py" classify - <"$TMP/web-up.err")
    emit "frontend_compose_up=failed exit=$WEB_UP_RC category=$WEB_UP_CATEGORY"
    fail 'frontend_compose_up_failed'
fi
if [ "$SIMULATION" = 1 ] && [ "$FAIL_POINT" = after_promotion ]; then
    fail 'simulation_injected_after_frontend_promotion'
fi
if [ "$SIMULATION" = 1 ] && [ "$FAIL_POINT" = frontend_unavailable ]; then
    compose stop web >/dev/null 2>&1 || fail 'simulation_frontend_unavailable_injection_failed'
fi
WEB_ID=$(compose ps -q web | sed -n '1p')
[ -n "$WEB_ID" ] || fail 'frontend_container_missing_after_promotion'
state=$(python3 "$EXTERNAL_HEALTH_HELPER" inspect-state "$DOCKER" "$WEB_ID")
case "$state" in 'true false healthy'|'true false none') ;; *) fail 'frontend_health_failed_after_promotion' ;; esac
command -v curl >/dev/null 2>&1 || fail 'curl_unavailable_for_dashboard_check'
curl -fsS -o /dev/null --max-time 10 "http://$WEB_HOST:$WEB_PORT/" || fail 'dashboard_http_check_failed'
auth_gateway_health_check "http://$WEB_HOST:$WEB_PORT/auth/v1/health" || fail 'auth_gateway_health_failed'
emit 'dashboard_http=200 auth_gateway_health=passed'

STAGE_NAME=post_release_safety
CRON_SHA_AFTER=$(sha256sum "$CRON" | awk '{print $1}')
[ "$CRON_SHA_AFTER" = "$CRON_SHA" ] || fail 'cron_definition_changed'
if ! external_health_snapshot >"$TMP/external-after.txt" 2>"$TMP/external-after-error.txt"; then
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-after-error.txt"
    fail 'external_container_snapshot_failed_after_release'
fi
chmod 0600 "$TMP/external-after.txt" "$TMP/external-after-error.txt"
if ! external_health_valid "$TMP/external-after.txt" >"$TMP/external-after-summary.txt" 2>"$TMP/external-after-validation-error.txt"; then
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-after-validation-error.txt"
    while IFS= read -r line; do emit "external_container_state_after=$line"; done <"$TMP/external-after.txt"
    fail 'scout_or_home_assistant_unhealthy_after_release'
fi
external_health_ids_unchanged "$TMP/external-before.txt" "$TMP/external-after.txt" >"$TMP/external-identity-summary.txt" 2>"$TMP/external-identity-error.txt" || {
    while IFS= read -r line; do [ -z "$line" ] || emit "$line"; done <"$TMP/external-identity-error.txt"
    fail 'scout_or_home_assistant_container_recreated'
}
emit "$(cat "$TMP/external-identity-summary.txt")"
"$DOCKER" stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' >"$TMP/docker-stats-after.txt" 2>/dev/null || fail 'post_release_resource_sample_unavailable'
oom_after=$(awk '$1=="oom_kill" {print $2}' /proc/vmstat 2>/dev/null || echo 0)
[ "$oom_after" = "$oom_before" ] || fail 'host_oom_counter_increased'
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
[ "$available" -ge "$STOP_AVAILABLE_KIB" ] || fail 'memory_available_below_150MiB_after_release'
swap_after=$(awk '$1=="SwapFree:" {print $2}' /proc/meminfo 2>/dev/null || echo 0)
swap_growth=$((swap_before - swap_after))
[ "$swap_growth" -le 65536 ] || fail 'swap_growth_above_64MiB'
emit "resource_check=passed mem_available_kib=$available swap_free_before_kib=$swap_before swap_free_after_kib=$swap_after swap_growth_kib=$swap_growth oom_delta=0"
emit "container_cpu_memory_samples=before:$(wc -l <"$TMP/docker-stats-before.txt" | tr -d ' ') after:$(wc -l <"$TMP/docker-stats-after.txt" | tr -d ' ')"
emit "rollback_snapshot=$ROLLBACK backup=$(basename "$BACKUP") writer_log=$(basename "$SAFE_LOG")"
emit 'scope=web_frontend_and_temporary_writer_image_only database_schema_data_cron_compose_base_cloud_scout_homeassistant=unchanged'
SUCCESS=1
exit 0
