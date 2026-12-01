"""V4.3 contract for the dedicated synthetic TLS cluster prepared by run-v43.sh."""
from datetime import date
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch

import psycopg

from garmin_coverage import ImportJob, SOURCES
from sync_garmin import sync_window
from tools.staging_fixture import StagingTargetError, staging_connection
from tools.staging_garmin import sync_staging
from tools.staging_operations import OperationError, install, planning_state


class StagingContract(unittest.TestCase):
    def test_upgrade_fresh_writer_and_restore(self):
        env = dict(os.environ)
        ref, admin = staging_connection(env)
        actor = "00000000-0000-0000-0000-000000000001"
        with psycopg.connect(**admin, autocommit=True) as conn, TemporaryDirectory() as folder:
            install(conn, ref, "Fresh")
            conn.execute("INSERT INTO coaching.garmin_activities VALUES (1, '2026-01-01', 'running', '{}')")
            read_sql = Path.read_text
            with patch.object(Path, "read_text", lambda path, **kwargs: (
                "BEGIN; SELECT 1/0; COMMIT;" if path.name.startswith("0038_") else read_sql(path, **kwargs)
            )), self.assertRaises(psycopg.errors.DivisionByZero):
                install(conn, ref, "Upgrade341")
            self.assertEqual(planning_state(conn), (False, False, False))
            install(conn, ref, "Upgrade341")
            with self.assertRaises(OperationError):
                install(conn, ref, "Upgrade341")
            self.assertEqual(conn.execute("SELECT activity_id FROM coaching.garmin_activities").fetchall(), [(1,)])

            conn.execute("""
                CREATE DATABASE gch_stage_fresh
            """)
            with psycopg.connect(**(admin | {"dbname": "gch_stage_fresh"}), autocommit=True) as fresh:
                fresh.execute(Path("tests/sql/auth_stub.sql").read_text())
                fresh.execute("CREATE SCHEMA dashboard_private; CREATE TABLE dashboard_private.staging_identity (project_ref text)")
                fresh.execute("INSERT INTO dashboard_private.staging_identity VALUES (%s)", (ref,))
                install(fresh, ref, "Fresh43")
                self.assertEqual(planning_state(fresh), (True, True, True))

            conn.execute("""
                CREATE ROLE gch_staging_writer LOGIN PASSWORD 'synthetic-writer';
                CREATE ROLE service_role NOLOGIN;
                GRANT EXECUTE ON FUNCTION public.dashboard_data() TO service_role;
                GRANT USAGE ON SCHEMA coaching, dashboard_private TO gch_staging_writer;
                GRANT SELECT ON dashboard_private.staging_identity, coaching.intelligence_state TO gch_staging_writer;
                GRANT SELECT, INSERT, UPDATE ON coaching.garmin_activities, coaching.garmin_daily_metrics,
                    coaching.import_coverage TO gch_staging_writer;
            """)
            writer = env | {
                "GCH_STAGING_DATABASE_URL": psycopg.conninfo.make_conninfo(**(
                    admin | {"user": "gch_staging_writer", "password": "synthetic-writer"}
                )).replace(" gssencmode=disable", ""),
                "GCH_STAGING_GARMIN_API_KEY": "synthetic-key",
            }
            today = date(2026, 1, 3)
            target = date(2026, 1, 2)

            def observed_import(job, session, version, start, end, actual_today, key):
                self.assertEqual((version, start, end, actual_today, key), (34, target, target, today, "synthetic-key"))
                self.assertEqual(session.execute("SELECT current_user").fetchone(), ("gch_staging_writer",))
                self.assertEqual(session.execute("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()").fetchone(), (True,))
                with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    session.execute("UPDATE dashboard_private.staging_identity SET project_ref = 'wrong'")
                with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    session.execute("SELECT * FROM planning_private.coach_decisions")
                sync_window(job, session, version, start, end, actual_today, key)

            garmin_client = MagicMock()
            garmin = garmin_client.return_value.__enter__.return_value
            garmin.search_activities.return_value = [{
                "activityId": 2, "startTimeLocal": "2026-01-02T10:00:00", "activityType": "running",
                "distance": 6000, "duration": 1800, "averageHR": 140,
            }]
            garmin.get_activity.return_value = {"activityId": 2}
            for method, *_ in SOURCES.values():
                getattr(garmin, method).return_value = None
            with patch("tools.staging_garmin.sync_window", side_effect=observed_import) as ingest, \
                    patch("sync_garmin.authenticate_garmin", return_value="synthetic") as authenticate, \
                    patch("sync_garmin.GarminPersonalApiClient", garmin_client):
                with self.assertRaises(StagingTargetError):
                    sync_staging(None, writer, "b" * 20, target, target, today)
                with self.assertRaises(StagingTargetError):
                    sync_staging(None, writer, ref, today, today, today)
                conn.execute("UPDATE dashboard_private.staging_identity SET project_ref = %s", ("b" * 20,))
                with self.assertRaises(StagingTargetError):
                    sync_staging(None, writer, ref, target, target, today)
                conn.execute("UPDATE dashboard_private.staging_identity SET project_ref = %s", (ref,))
                bad_ca = str(Path(env["GCH_STAGING_DB_CA_FILE"]).with_name("wrong.crt"))
                wrong = writer | {
                    "GCH_STAGING_DB_CA_FILE": bad_ca,
                    "GCH_STAGING_DATABASE_URL": writer["GCH_STAGING_DATABASE_URL"].replace(env["GCH_STAGING_DB_CA_FILE"], bad_ca),
                }
                with self.assertRaises(psycopg.OperationalError):
                    sync_staging(None, wrong, ref, target, target, today)
                other = "c" * 20
                wrong_hostname = writer | {
                    "GCH_STAGING_PROJECT_REF": other,
                    "GCH_STAGING_SUPABASE_URL": f"https://{other}.supabase.co",
                    "GCH_STAGING_DATABASE_URL": writer["GCH_STAGING_DATABASE_URL"].replace(f"db.{ref}.", f"db.{other}."),
                }
                with self.assertRaisesRegex(psycopg.OperationalError, "does not match host name"):
                    sync_staging(None, wrong_hostname, other, target, target, today)
                ingest.assert_not_called()
                authenticate.assert_not_called()
                self.assertEqual(conn.execute("SELECT count(*) FROM coaching.garmin_activities").fetchone(), (1,))
                job = ImportJob()
                sync_staging(job, writer, ref, target, target, today)
                ingest.assert_called_once()
                authenticate.assert_called_once_with("synthetic-key")
                self.assertEqual(job.counts["failed"], 0)
                self.assertEqual(conn.execute("SELECT reconciliation FROM coaching.import_coverage WHERE day=%s AND source='activities'",
                                              (target,)).fetchone(), ("verified",))

            conn.execute("INSERT INTO dashboard_private.allowed_users(user_id) VALUES (%s)", (actor,))
            cycle = conn.execute("""
                INSERT INTO planning_private.plan_cycles(name,start_date,end_date,timezone,status,revision)
                VALUES ('Synthetic','2026-01-01','2026-02-01','UTC','active',7) RETURNING id
            """).fetchone()[0]
            conn.execute("UPDATE planning_private.api_state SET revision=9")
            conn.execute("""
                INSERT INTO planning_private.coach_decisions(
                  actor_id, proposal_id, cycle_id, decision, algorithm_version, reference_date, valid_until,
                  archive_revision, expected_api_revision, expected_cycle_revision)
                VALUES (%s,'synthetic',%s,'rejected','gch-coach-rules/0.1.0','2026-01-02','2026-01-09',5,9,7)
            """, (actor, cycle))

            dump = Path(folder) / "archive.dump"
            conn.execute("CREATE TABLE public.outside_scope (id integer)")
            subprocess.run([sys.executable, "-m", "tools.staging_operations", "Backup",
                            "--approved-project-ref", ref, "--pg-dump", "pg_dump", "--output", dump],
                           env=env, check=True)
            conn.execute("CREATE DATABASE gch_stage_restore")
            with psycopg.connect(**(admin | {"dbname": "gch_stage_restore"}), autocommit=True) as restored:
                restored.execute(Path("tests/sql/auth_stub.sql").read_text())
                pg_env = {key: value for key, value in env.items() if not key.startswith("GCH_")}
                pg_env.update({"PG" + key.upper(): value for key, value in admin.items()})

                def client(program, database, *args):
                    return subprocess.check_output([program, "-w", "-d", database, *args], env=pg_env)

                toc = subprocess.check_output(["pg_restore", "--list", dump])
                self.assertIn(b"TABLE DATA planning_private coach_decisions", toc)
                self.assertNotIn(b"TABLE DATA dashboard_private allowed_users", toc)
                self.assertNotIn(b"TABLE DATA dashboard_private staging_identity", toc)
                self.assertNotIn(b"outside_scope", toc)
                reviewed = Path(folder) / "archive.toc"
                reviewed.write_bytes(re.sub(rb"^(\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public )", rb";\1", toc, flags=re.MULTILINE))
                client("pg_restore", "gch_stage_restore", "--use-list", reviewed, "--no-owner",
                       "--exit-on-error", "--single-transaction", dump)
                args = ("-X", "-At", "-v", "ON_ERROR_STOP=1", "-f", "tools/staging_planning_snapshot.sql")
                self.assertEqual(client("psql", "postgres", *args).splitlines(),
                                 client("psql", "gch_stage_restore", *args).splitlines())
                self.assertEqual(restored.execute("SELECT count(*) FROM dashboard_private.allowed_users").fetchone(), (0,))
                self.assertEqual(restored.execute("SELECT count(*) FROM dashboard_private.staging_identity").fetchone(), (0,))
                self.assertEqual(restored.execute("SELECT decision FROM planning_private.coach_decisions").fetchone(), ("rejected",))
                self.assertEqual(restored.execute("SELECT revision FROM planning_private.api_state").fetchone(), (9,))
                self.assertEqual(restored.execute("""
                    SELECT has_function_privilege('service_role', 'public.dashboard_data()', 'EXECUTE')
                """).fetchone(), (True,))
                with self.assertRaises(psycopg.Error):
                    restored.execute("DELETE FROM planning_private.coach_decisions")


if __name__ == "__main__":
    unittest.main()
