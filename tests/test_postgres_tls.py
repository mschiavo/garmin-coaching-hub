"""Writer PostgreSQL connections always verify CA and hostname."""
from unittest import TestCase
from unittest.mock import patch

from garmin_coverage import connect_verified


class VerifiedPostgresConnection(TestCase):
    @patch("garmin_coverage.psycopg.connect")
    def test_forces_hostname_verification_and_uses_requests_trust_bundle(self, connect):
        connect_verified("postgresql://writer:synthetic@db.example.invalid/postgres")
        kwargs = connect.call_args.kwargs
        self.assertEqual(kwargs["sslmode"], "verify-full")
        self.assertTrue(kwargs["sslrootcert"].endswith(("cacert.pem", "ca-certificates.crt")))

    @patch("garmin_coverage.psycopg.connect")
    def test_preserves_an_explicit_trusted_ca_and_upgrades_require(self, connect):
        connect_verified("host=db.example.invalid dbname=postgres sslmode=require sslrootcert=/private/ca.pem")
        self.assertEqual(connect.call_args.kwargs["sslmode"], "verify-full")
        self.assertEqual(connect.call_args.kwargs["sslrootcert"], "/private/ca.pem")

    @patch("garmin_coverage.psycopg.connect")
    def test_accepts_system_trust_without_disabling_hostname_checks(self, connect):
        connect_verified("host=db.example.invalid dbname=postgres sslrootcert=system")
        self.assertEqual(connect.call_args.kwargs["sslmode"], "verify-full")
        self.assertEqual(connect.call_args.kwargs["sslrootcert"], "system")

    @patch("garmin_coverage.psycopg.connect")
    @patch("garmin_coverage.os.path.isfile", return_value=True)
    def test_prefers_the_read_only_self_hosted_ca_mount_when_dsn_has_no_ca(self, _is_file, connect):
        connect_verified("postgresql://writer:synthetic@db/postgres")
        self.assertEqual(connect.call_args.kwargs["sslmode"], "verify-full")
        self.assertEqual(connect.call_args.kwargs["sslrootcert"], "/etc/gch-ca/server.crt")

    def test_rejects_modes_that_allow_unverified_transport(self):
        for mode in ("disable", "allow", "prefer"):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "must not permit"):
                connect_verified(f"host=db.example.invalid dbname=postgres sslmode={mode}")

    @patch("garmin_coverage.psycopg.connect")
    def test_dsn_password_is_not_added_to_connection_error(self, connect):
        connect.side_effect = RuntimeError("connection rejected")
        dsn = "postgresql://writer:synthetic-secret@db.example.invalid/postgres"
        with self.assertRaisesRegex(RuntimeError, "connection rejected") as raised:
            connect_verified(dsn)
        self.assertNotIn("synthetic-secret", str(raised.exception))
