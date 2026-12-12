#!/bin/sh
set -eu

REPO=${1:?repository path required}
ROOT=$(mktemp -d /tmp/gch-v45-package-paths.XXXXXXXX)
TEST_ID=v45-data-consolidation-20261212-final
SIM_TEST_ROOT=/tmp/gch-v45-release-rehearsal/$TEST_ID
trap 'rm -rf "$ROOT" "$SIM_TEST_ROOT"' EXIT HUP INT TERM
SOURCE=$REPO/deploy/self-hosted/nas-v45-data-consolidation-apply.sh
OUTSIDE=$ROOT/unrelated-working-directory
mkdir -p "$OUTSIDE"
[ "$(grep -c 'v45-data-consolidation-5994b' "$SOURCE")" -eq 1 ]
grep -q '^LEGACY_REPORT_DIR=.*v45-data-consolidation-5994b$' "$SOURCE"
grep -q '^    STAGE=\$RELEASE_DIR$' "$SOURCE"

prepare() {
    id=$1
    stage=/tmp/gch-v45-release-rehearsal/$id/home/.gch-v43-deploy/$id
    target=/tmp/gch-v45-release-rehearsal/$id/target
    mkdir -p "$stage" "$target" "$stage/payload-source"
    cp "$SOURCE" "$stage/apply.sh"
    printf 'synthetic image archive %s\n' "$id" >"$stage/payload-source/images.tar"
    cp "$REPO/deploy/self-hosted/run-writer.sh" "$stage/payload-source/run-writer.sh"
    cp "$REPO/deploy/self-hosted/compose-job.py" "$stage/payload-source/compose-job.py"
    cp "$REPO/deploy/self-hosted/release-marker.py" "$stage/payload-source/release-marker.py"
    cp "$REPO/deploy/self-hosted/external-health.py" "$stage/payload-source/external-health.py"
    cat >"$stage/payload-source/compose-v45-writer-ca.yaml" <<'EOF'
services:
  writer:
    volumes:
      - type: volume
        source: db-ca
        target: /etc/gch-ca
        read_only: true
EOF
    images_sha=$(sha256sum "$stage/payload-source/images.tar" | awk '{print $1}')
    overlay_sha=$(sha256sum "$stage/payload-source/compose-v45-writer-ca.yaml" | awk '{print $1}')
    (cd "$stage/payload-source" && tar -cf "$stage/v45-data-consolidation-payload.tar" images.tar run-writer.sh compose-job.py release-marker.py compose-v45-writer-ca.yaml external-health.py)
    package_sha=$(sha256sum "$stage/v45-data-consolidation-payload.tar" | awk '{print $1}')
    sed -i "s/^    EXPECTED_PACKAGE_SHA=.*/    EXPECTED_PACKAGE_SHA=$package_sha/; s/^    EXPECTED_IMAGES_SHA=.*/    EXPECTED_IMAGES_SHA=$images_sha/; s/^    EXPECTED_OVERLAY_SHA=.*/    EXPECTED_OVERLAY_SHA=$overlay_sha/" "$stage/apply.sh"
    script_sha=$(sha256sum "$stage/apply.sh" | awk '{print $1}')
    cat >"$stage/RELEASE-MANIFEST.txt" <<EOF
release=v4.5-data-consolidation
payload_sha256=$package_sha
images_sha256=$images_sha
writer_ca_overlay_sha256=$overlay_sha
admin_script_sha256=$script_sha
EOF
    (cd "$stage" && sha256sum v45-data-consolidation-payload.tar apply.sh RELEASE-MANIFEST.txt >SHA256SUMS)
    export GCH_RELEASE_SIMULATION=1 GCH_SIMULATION_ID=$id GCH_SIMULATION_PROJECT=gch-v45-$id
    export GCH_SIM_WEB_ARTIFACT=web:test GCH_SIM_WRITER_ARTIFACT=writer:test
    export GCH_SIM_PACKAGE_SHA256=$package_sha GCH_SIM_IMAGES_SHA256=$images_sha GCH_SIM_OVERLAY_SHA256=$overlay_sha
    printf '%s\n' "$stage"
}

run_verify() {
    stage=$1
    id=$(basename "$stage")
    package=$stage/v45-data-consolidation-payload.tar
    package_sha=$(sha256sum "$package" | awk '{print $1}')
    images_sha=$(tar -xOf "$package" images.tar | sha256sum | awk '{print $1}')
    overlay_sha=$(tar -xOf "$package" compose-v45-writer-ca.yaml | sha256sum | awk '{print $1}')
    export GCH_RELEASE_SIMULATION=1 GCH_SIMULATION_ID=$id GCH_SIMULATION_PROJECT=gch-v45-$id
    export GCH_SIM_WEB_ARTIFACT=web:test GCH_SIM_WRITER_ARTIFACT=writer:test
    export GCH_SIM_PACKAGE_SHA256=$package_sha GCH_SIM_IMAGES_SHA256=$images_sha GCH_SIM_OVERLAY_SHA256=$overlay_sha
    (cd "$OUTSIDE" && sh "$stage/apply.sh" verify-package)
}

GOOD_STAGE=$(prepare "$TEST_ID")
# A stale directory with the historical name deliberately contains a different
# release. The invoked script must use its own directory, irrespective of CWD.
LEGACY=$SIM_TEST_ROOT/home/.gch-v43-deploy/5994b
mkdir -p "$LEGACY"
printf 'stale package must not be read\n' >"$LEGACY/v45-data-consolidation-payload.tar"
good_output=$(run_verify "$GOOD_STAGE")
printf '%s\n' "$good_output" | grep -F "package_integrity=passed release_dir=$GOOD_STAGE" >/dev/null
printf '%s\n' 'package_path_case=valid_differing_names_external_cwd_stale_stage result=passed'

cp "$GOOD_STAGE/v45-data-consolidation-payload.tar" "$ROOT/payload.valid"
printf X | dd of="$GOOD_STAGE/v45-data-consolidation-payload.tar" bs=1 seek=16 conv=notrunc 2>/dev/null
if run_verify "$GOOD_STAGE" >"$ROOT/corrupt.out" 2>&1; then echo 'package_corruption_unexpectedly_passed'; exit 1; fi
grep -q 'reason=package_sha256_mismatch' "$ROOT/corrupt.out"
cp "$ROOT/payload.valid" "$GOOD_STAGE/v45-data-consolidation-payload.tar"
printf '%s\n' 'package_path_case=corrupted_payload result=rejected'

sed -i 's/^release=v4.5-data-consolidation$/release=wrong-release/' "$GOOD_STAGE/RELEASE-MANIFEST.txt"
(cd "$GOOD_STAGE" && sha256sum v45-data-consolidation-payload.tar apply.sh RELEASE-MANIFEST.txt >SHA256SUMS)
if run_verify "$GOOD_STAGE" >"$ROOT/manifest.out" 2>&1; then echo 'package_manifest_mismatch_unexpectedly_passed'; exit 1; fi
grep -q 'reason=release_manifest_release_mismatch' "$ROOT/manifest.out"
printf '%s\n' 'package_path_case=manifest_mismatch result=rejected'

echo 'package_path_regressions=passed'
