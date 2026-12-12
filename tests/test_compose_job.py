import importlib.util
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import subprocess
import sys
from threading import Thread
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "deploy/self-hosted/compose-job.py"
SPEC = importlib.util.spec_from_file_location("compose_job", MODULE_PATH)
compose_job = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(compose_job)


class AuthGatewayHealthTests(unittest.TestCase):
    def setUp(self):
        self.anon_key = "synthetic-anon-key-for-health-tests"
        self.status_without_key = 401
        self.status_with_invalid_key = 401

        test_case = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                supplied = self.headers.get("apikey", "")
                if supplied == test_case.anon_key:
                    status = 200
                elif supplied:
                    status = test_case.status_with_invalid_key
                else:
                    status = test_case.status_without_key
                self.send_response(status)
                self.end_headers()

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = "http://127.0.0.1:%d/auth/v1/health" % self.server.server_port
        self.temporary = tempfile.TemporaryDirectory()
        self.env_file = Path(self.temporary.name) / ".env"
        self.env_file.write_text("ANON_KEY=" + self.anon_key + "\n", encoding="utf-8")

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def test_gateway_requires_key_and_valid_key_passes_without_logging_it(self):
        code, result = compose_job.auth_gateway_health(self.url, self.env_file)
        self.assertEqual(code, 0)
        self.assertEqual(result, "auth_gateway_health=passed anonymous=401 invalid_apikey=401 authorized=200")
        self.assertNotIn(self.anon_key, result)
        cli = subprocess.run(
            [sys.executable, str(MODULE_PATH), "auth-health", self.url, str(self.env_file)],
            text=True, capture_output=True, check=True,
        )
        self.assertIn("anonymous=401 invalid_apikey=401 authorized=200", cli.stdout)
        self.assertNotIn(self.anon_key, cli.stdout + cli.stderr)

    def test_unprotected_health_route_is_not_accepted_as_gateway_auth_check(self):
        self.status_without_key = 200
        code, result = compose_job.auth_gateway_health(self.url, self.env_file)
        self.assertEqual(code, 1)
        self.assertIn("anonymous_request_not_rejected", result)

    def test_invalid_key_response_must_be_401(self):
        self.status_with_invalid_key = 403
        code, result = compose_job.auth_gateway_health(self.url, self.env_file)
        self.assertEqual(code, 1)
        self.assertIn("invalid_apikey_not_rejected", result)

    def test_configured_but_invalid_key_fails_authorized_probe(self):
        self.env_file.write_text("ANON_KEY=stale-or-invalid-key\n", encoding="utf-8")
        code, result = compose_job.auth_gateway_health(self.url, self.env_file)
        self.assertEqual(code, 1)
        self.assertIn("authorized_health_request_failed", result)

    def test_gateway_unreachable_fails_closed(self):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        code, result = compose_job.auth_gateway_health(
            "http://127.0.0.1:%d/auth/v1/health" % port, self.env_file,
        )
        self.assertEqual(code, 1)
        self.assertIn("gateway_unreachable", result)

    def test_missing_ambiguous_or_malformed_anon_key_fails_closed(self):
        for contents in ("", "ANON_KEY=one\nANON_KEY=two\n", "ANON_KEY=bad key\n"):
            with self.subTest(contents=contents):
                self.env_file.write_text(contents, encoding="utf-8")
                code, result = compose_job.auth_gateway_health(self.url, self.env_file)
                self.assertEqual(code, 1)
                self.assertIn("anon_key_unavailable_or_invalid", result)


class ComposeJobTests(unittest.TestCase):
    @staticmethod
    def release_compose(volumes=None):
        return {
            "name": "garmin-v43",
            "services": {
                "db": {}, "auth": {}, "rest": {"image": "postgrest/postgrest:v16.6"},
                "api-gw": {},
                "web": {"ports": [{"target": 8080, "published": "8782", "host_ip": "192.168.0.27"}]},
                "writer": {
                    "profiles": ["jobs"],
                    "environment": {"SUPABASE_DATABASE_URL":
                                    "postgresql://writer:synthetic@db:5432/postgres?sslmode=verify-full&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt"},
                    "volumes": volumes if volumes is not None else [{
                        "type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True,
                    }],
                },
            },
            "volumes": {"db-ca": {
                "external": True,
                "name": "garmin-v43_db-ca-v45-consolidation",
            }},
        }

    def test_v45_baseline_without_ca_is_accepted_but_not_as_release_candidate(self):
        old = self.release_compose([])
        code, result = compose_job.validate_release_baseline(old)
        self.assertEqual((code, result), (0, "production_baseline_identity_valid"))
        code, reason = compose_job.validate_release_compose(old, ROOT)
        self.assertEqual(code, 7)
        self.assertIn("volume_count=0", reason)
        self.assertIn("db_ca_readonly_mount_count=0", reason)

    def test_ca_overlay_candidate_passes_contract(self):
        candidate = self.release_compose([{
            "type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True,
        }])
        code, result = compose_job.validate_release_compose(candidate, ROOT)
        self.assertEqual(code, 0)
        self.assertEqual(result["WRITER_CA_VOLUME"], "garmin-v43_db-ca-v45-consolidation")
        self.assertEqual(result["WRITER_CA_PATH"], "/etc/gch-ca/server.crt")
        self.assertEqual(result["WRITER_TIMEZONE"], "Europe/Rome")

    def test_writer_civil_timezone_defaults_or_comes_from_private_env_file(self):
        config = self.release_compose()
        code, result = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual(code, 0)
        self.assertEqual(result["WRITER_TIMEZONE"], "Europe/Rome")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "garmin.env"
            path.write_text(
                "GARMIN_TIMEZONE=Europe/Rome\n"
                "SUPABASE_DATABASE_URL=postgresql://writer:synthetic@db:5432/postgres?sslmode=verify-full\n"
            )
            service = config["services"]["writer"]
            service.pop("environment")
            service["env_file"] = [str(path)]
            code, result = compose_job.validate_release_compose(config, Path(temporary))
            self.assertEqual(code, 0)
            self.assertEqual(result["WRITER_TIMEZONE"], "Europe/Rome")

    def test_writer_civil_timezone_rejects_explicit_mismatch(self):
        config = self.release_compose()
        config["services"]["writer"]["environment"]["GARMIN_TIMEZONE"] = "UTC"
        code, reason = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual((code, reason), (13, "writer_application_timezone_mismatch"))

    def test_ca_contract_rejects_missing_duplicate_writable_and_wrong_target_mounts(self):
        cases = {
            "missing": [],
            "duplicate": [
                {"type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True},
                {"type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True},
            ],
            "writable": [{"type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": False}],
            "wrong_target": [{"type": "volume", "source": "db-ca", "target": "/etc/ssl/certs", "read_only": True}],
        }
        for case, volumes in cases.items():
            with self.subTest(case=case):
                code, reason = compose_job.validate_release_compose(self.release_compose(volumes), ROOT)
                self.assertEqual(code, 7)
                self.assertIn("writer_volume_contract_failed", reason)

    def test_candidate_reports_effective_verify_full_for_default_and_upgraded_dsn_modes(self):
        cases = {
            "dsn_tls_parameters_absent": "postgresql://writer:synthetic@db:5432/postgres",
            "dsn_mode_absent": "postgresql://writer:synthetic@db:5432/postgres?sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt",
            "libpq_require_upgraded": "postgresql://writer:synthetic@db:5432/postgres?sslmode=require",
            "libpq_verify_ca_upgraded": "postgresql://writer:synthetic@db:5432/postgres?sslmode=verify-ca&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt",
            "explicit_verify_full": "postgresql://writer:synthetic@db:5432/postgres?sslmode=verify-full&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt",
        }
        for case, dsn in cases.items():
            with self.subTest(case=case):
                config = self.release_compose()
                config["services"]["writer"]["environment"]["SUPABASE_DATABASE_URL"] = dsn
                code, result = compose_job.validate_release_compose(config, ROOT)
                self.assertEqual(code, 0)
                self.assertEqual(result["WRITER_SSLMODE"], "verify-full")
                self.assertEqual(result["WRITER_TLS_ENFORCEMENT"], "connect_verified")
                self.assertEqual(result["WRITER_CA_PATH"], "/etc/gch-ca/server.crt")

    def test_candidate_rejects_weak_duplicated_or_unhandled_tls_parameters(self):
        cases = {
            "disable": ("sslmode=disable", 11),
            "allow": ("sslmode=allow", 11),
            "prefer": ("sslmode=prefer", 11),
            "unknown": ("sslmode=unexpected", 11),
            "duplicate_modes": ("sslmode=require&sslmode=verify-full", 11),
            "duplicate_ca": ("sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt&sslrootcert=%2Fetc%2Fgch-ca%2Fserver.crt", 12),
            "wrong_ca": ("sslmode=require&sslrootcert=%2Ftmp%2Fca.crt", 12),
        }
        for case, (query, expected_code) in cases.items():
            with self.subTest(case=case):
                config = self.release_compose()
                config["services"]["writer"]["environment"]["SUPABASE_DATABASE_URL"] = (
                    "postgresql://writer:synthetic@db:5432/postgres?" + query
                )
                code, reason = compose_job.validate_release_compose(config, ROOT)
                self.assertEqual(code, expected_code)
                self.assertIn("writer_", reason)

    def test_candidate_requires_named_external_ca_volume(self):
        config = self.release_compose()
        config["volumes"]["db-ca"]["name"] = "unexpected-volume"
        code, reason = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual((code, reason), (10, "candidate_ca_volume_identity_mismatch"))

    def test_release_compose_contract_accepts_ephemeral_jobs_writer_and_ca_only_mount(self):
        code, result = compose_job.validate_release_compose(self.release_compose(), ROOT)
        self.assertEqual(code, 0)
        self.assertEqual(result["WRITER_HOST"], "db")
        self.assertEqual(result["WRITER_SSLMODE"], "verify-full")
        self.assertEqual(result["WRITER_CA_MOUNT"], "readonly")

    def test_effective_tls_contract_is_backed_by_the_writer_connection_helper(self):
        source = (ROOT / "garmin_coverage.py").read_text(encoding="utf-8")
        self.assertIn('sslmode="verify-full"', source)
        self.assertIn("sslrootcert=rootcert", source)
        self.assertIn("psycopg.connect(database_url", source)

    def test_exit_7_is_reproduced_and_pinpoints_extra_volume_without_source_path(self):
        config = self.release_compose([
            {"type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True},
            {"type": "bind", "source": "/private/secret/location", "target": "/var/lib/job", "read_only": True},
        ])
        code, reason = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual(code, 7)
        self.assertIn("volume_count=2", reason)
        self.assertIn("db_ca_readonly_mount_count=1", reason)
        self.assertIn("mount_1=type:bind,target:/var/lib/job,read_only:true,db_ca_source:false", reason)
        self.assertNotIn("/private/secret/location", reason)

    def test_exit_7_diagnoses_mismatched_ca_mount_properties(self):
        config = self.release_compose([
            {"type": "volume", "source": "garmin-v43_db-ca", "target": "/etc/gch-ca", "read_only": False},
        ])
        code, reason = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual(code, 7)
        self.assertIn("volume_count=1", reason)
        self.assertIn("db_ca_readonly_mount_count=0", reason)
        self.assertIn("db_ca_source:false", reason)

    def test_release_compose_contract_rejects_private_key_mount(self):
        config = self.release_compose([
            {"type": "bind", "source": "/private/server.key", "target": "/etc/gch-ca/server.key"},
        ])
        code, reason = compose_job.validate_release_compose(config, ROOT)
        self.assertEqual(code, 6)
        self.assertEqual(reason, "writer_private_key_mount_forbidden")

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

    def test_contract_cli_reports_only_sanitized_exit_7_details(self):
        config = self.release_compose([
            {"type": "volume", "source": "db-ca", "target": "/etc/gch-ca", "read_only": True},
            {"type": "bind", "source": "/private/should-not-print", "target": "/data/job", "read_only": True},
        ])
        result = subprocess.run(
            [sys.executable, str(MODULE_PATH), "contract", str(ROOT)],
            input=json.dumps(config), text=True, capture_output=True,
        )
        self.assertEqual(result.returncode, 7)
        self.assertIn("compose_contract_error=writer_volume_contract_failed", result.stderr)
        self.assertIn("volume_count=2", result.stderr)
        self.assertNotIn("should-not-print", result.stderr)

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
        compose_helper = (ROOT / "deploy/self-hosted/compose-job.py").read_text()
        self.assertIn('"${1:-}" = apply', source)
        self.assertNotIn("REPLACE_", source)
        for key in ("EXPECTED_PACKAGE_SHA", "EXPECTED_IMAGES_SHA"):
            digest = next(
                value for line in source.splitlines()
                if line.strip().startswith(key + "=")
                for value in (line.split("=", 1)[1],)
                if len(value) == 64
            )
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
        self.assertIn("verify_full=connect_verified", source)
        self.assertIn("tls_enforcement=$WRITER_TLS_ENFORCEMENT", source)
        self.assertIn("WRITER_CA_MOUNT", compose_helper)
        self.assertIn("WRITER_PRIVATE_KEY_MOUNT", compose_helper)
        self.assertIn('compose-job.py" contract "$STACK"', source)
        self.assertIn('compose-job.py" baseline <"$TMP/compose.json"', source)
        self.assertIn("compose_contract_detail=", source)
        self.assertIn("compose_candidate --profile jobs config --format json", source)
        self.assertIn("compose-v45-writer-ca.yaml", source)
        self.assertIn("prepare_public_ca_volume", source)
        self.assertIn("compose_overlay_previous_sha256", source)
        self.assertIn("compose.v45-writer-ca.yaml", (ROOT / "deploy/self-hosted/run-writer.sh").read_text())
        self.assertIn("ca_volume_contains_unexpected_or_private_material", source)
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
        self.assertNotIn("nas_timezone_not_europe_rome", source)
        self.assertNotIn("ZoneInfo.from_file", source)
        self.assertIn("host_python3_8_or_newer_required_for_release_helpers", source)
        self.assertIn("writer_application_timezone_contract_mismatch", source)
        self.assertIn("verify_writer_timezone", source)
        self.assertIn("cron_schedule=DSM_local_time writer_civil_timezone=$WRITER_TIMEZONE", source)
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
        self.assertIn("EXPECTED_BASE_WEB_IMAGE=${GCH_SIM_BASE_WEB_IMAGE:-garmin-v45-web:nas}", source)
        self.assertIn("--active-job \"$ACTIVE_JOB\"", source)
        self.assertIn("writer_block_marker=removed_after_verified_completion", source)

        order = [
            source.index("compose_v45_baseline=identity_verified"),
            source.index("compose_candidate=validated"),
            source.index("backup=verified"),
            source.index("prepare_public_ca_volume\n", source.index("backup=verified")),
            source.index('"$DOCKER" load -i'),
            source.index('"$DOCKER" tag "$WEB_ARTIFACT" "$WEB_IMAGE"'),
            source.index("\nverify_writer_tls\n", source.index("STAGE_NAME=load_release_images")),
            source.index('run_writer_guarded "$RAW"'),
            source.index("STAGE_NAME=frontend_promotion"),
        ]
        self.assertEqual(order, sorted(order))


if __name__ == "__main__":
    unittest.main()
