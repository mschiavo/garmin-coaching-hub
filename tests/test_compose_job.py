import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "deploy/self-hosted/compose-job.py"
SPEC = importlib.util.spec_from_file_location("compose_job", MODULE_PATH)
compose_job = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(compose_job)


class ComposeJobTests(unittest.TestCase):
    def test_writer_image_uses_explicit_reference_or_compose_default(self):
        self.assertEqual(compose_job.writer_image(
            {"name": "garmin-v43", "services": {"writer": {"build": {}}}}, "writer"),
            "garmin-v43-writer")
        self.assertEqual(compose_job.writer_image(
            {"name": "garmin-v43", "services": {"writer": {"image": "private/writer:rc"}}}, "writer"),
            "private/writer:rc")
        self.assertEqual(compose_job.writer_image({"services": {}}, "writer"), "")
        self.assertEqual(compose_job.writer_image(
            {"services": {"writer": {"build": {}}}}, "writer"), "")

    def test_compose_startup_errors_are_not_classified_as_tls(self):
        cases = {
            "unknown flag: --pull": "compose_option_unsupported",
            "No such image: garmin-v43-writer": "writer_image_missing",
            "no such service: writer": "compose_service_missing",
            "service writer not found": "compose_service_missing",
            "required variable GARMIN_KEY is not set": "compose_variable_missing",
            "unable to prepare context: path not found": "writer_build_context_invalid",
            "Cannot connect to the Docker daemon": "docker_daemon_unavailable",
            "invalid mount config for type volume": "writer_mount_invalid",
            "network gch not found": "compose_network_unavailable",
            "no space left on device": "host_resource_exhausted",
            "other startup failure": "compose_startup_unclassified",
        }
        for error, category in cases.items():
            with self.subTest(error=error):
                self.assertEqual(compose_job.startup_category(error), category)

    def test_cli_prints_only_safe_classification_and_image(self):
        result = subprocess.run(
            [sys.executable, str(MODULE_PATH), "classify", "-"],
            input="password=never-print-this\nunknown flag --pull\n",
            text=True, capture_output=True, check=True,
        )
        self.assertEqual(result.stdout.strip(), "compose_option_unsupported")
        self.assertNotIn("never-print-this", result.stdout)
        image = subprocess.run(
            [sys.executable, str(MODULE_PATH), "image", "writer"],
            input=json.dumps({"name": "garmin-v43", "services": {"writer": {"build": {}}}}),
            text=True, capture_output=True, check=True,
        )
        self.assertEqual(image.stdout.strip(), "garmin-v43-writer")

    def test_probe_does_not_use_synology_incompatible_pull_never_option(self):
        probe = (ROOT / "deploy/self-hosted/nas-v45-ops-evidence.sh").read_text()
        self.assertNotIn("--pull never", probe)
        self.assertIn("--profile jobs run", probe)
        self.assertNotIn("run --rm --no-deps -T --no-build", probe)
        self.assertIn("category=compose_option_unsupported", probe)
        self.assertIn("category=compose_startup_unclassified", probe)


class NasReleaseScriptSafety(unittest.TestCase):
    def test_release_is_explicit_scoped_backup_first_and_rollback_capable(self):
        source = (ROOT / "deploy/self-hosted/nas-v45-data-consolidation-apply.sh").read_text()
        self.assertIn('"${1:-}" = apply', source)
        self.assertNotIn("REPLACE_", source)
        for key in ("EXPECTED_PACKAGE_SHA", "EXPECTED_IMAGES_SHA"):
            digest = next(line.split("=", 1)[1] for line in source.splitlines() if line.startswith(key + "="))
            self.assertEqual(len(digest), 64)
            self.assertEqual(digest, digest.lower())
        self.assertIn("shared_job_lock_busy", source)
        self.assertIn('exec 9>>"$LOCK"', source)
        self.assertIn("coach_rpc_acl_contract_changed", source)
        self.assertIn("has_function_privilege('anon'", source)
        self.assertIn("record_sync_failure coverage_not_recorded", source)
        self.assertIn("backup_checksum_failed", source)
        self.assertIn("backup_toc_failed", source)
        self.assertIn("connect_verified(dsn", source)
        self.assertIn("verify_full=on", source)
        self.assertIn("WRITER_CA_MOUNT=readonly", source)
        self.assertIn("WRITER_PRIVATE_KEY_MOUNT=no", source)
        self.assertIn("v.get('source')=='db-ca'", source)
        self.assertIn("len(volumes)!=1", source)
        self.assertIn("rollback_images", source)
        self.assertIn("writer_block_marker=retained", source)
        self.assertIn("application_rollback_failed_manual_attention_required", source)
        promotion_flag = source.index("PROMOTED=1", source.index("STAGE_NAME=frontend_promotion"))
        promotion_command = source.index("compose up -d --no-deps --no-build web", promotion_flag)
        self.assertLess(
            promotion_flag,
            promotion_command,
            "mark promotion attempted before Compose so a partial failed `up` is rolled back",
        )
        self.assertIn("cron_definition_changed", source)
        self.assertIn("nas_timezone_not_europe_rome", source)
        self.assertNotIn("supabase/migrations", source)
        self.assertNotIn("compose down", source)
        self.assertEqual(source.count('run-writer.sh" "$STACK" sync'), 1)
        self.assertEqual(source.count("compose up -d --no-deps --no-build web"), 3)
        self.assertIn("shared_job_lock=acquired", source)
        self.assertIn("package_missing_release_marker_helper", source)
        self.assertIn("blocked_marker_size_unexpected", source)
        self.assertIn("multiple_unresolved_release_rollbacks", source)
        self.assertIn('cp -p "$BLOCKED" "$RECOVERY_DIR/blocked.original"', source)
        self.assertIn("blocked_marker_recovery=classified", source)
        self.assertIn("original_restored_after_aborted_release", source)
        self.assertIn("restore_origin_snapshot", source)
        self.assertIn("database_untouched=yes", source)
        self.assertLess(source.index("flock -n 9"), source.index("\nrecover_existing_marker\n"))
        recovery_replace = source.index('replace_recovered_marker\nif [ "$SKIP_RELEASE"')
        self.assertLess(source.index("backup=verified"), recovery_replace)
        self.assertIn("EXPECTED_BASE_WEB_IMAGE=garmin-v45-web:nas", source)
        self.assertIn("--active-job \"$ACTIVE_JOB\"", source)
        self.assertIn("writer_block_marker=removed_after_verified_completion", source)

        order = [
            source.index("backup=verified"),
            source.index('"$DOCKER" load -i'),
            source.index('"$DOCKER" tag "$WEB_ARTIFACT" "$WEB_IMAGE"'),
            source.index("\nverify_writer_tls\n", source.index("STAGE_NAME=load_release_images")),
            source.index('run_writer_guarded "$RAW"'),
            source.index("STAGE_NAME=frontend_promotion"),
        ]
        self.assertEqual(order, sorted(order))


if __name__ == "__main__":
    unittest.main()
