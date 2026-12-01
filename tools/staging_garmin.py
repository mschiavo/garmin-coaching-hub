"""Import one bounded Garmin window into a verified staging project."""
import argparse
from datetime import date, datetime
import os
import sys

import psycopg

from garmin_coverage import LOCK, reliability_available, schema_version
from sync_garmin import TIMEZONE, run_job, sync_window
from tools.staging_fixture import StagingTargetError, marker_query, staging_connection


def sync_staging(job, env, approved_ref, start, end, today):
    ref, options = staging_connection(env)
    if (ref != approved_ref or options["user"] != "gch_staging_writer"
            or options["sslrootcert"] == "system" or not 0 <= (end - start).days < 3 or end >= today
            or not env.get("GCH_STAGING_GARMIN_API_KEY")):
        raise StagingTargetError("Autorizzazione, CA, ruolo o finestra staging non validi")
    with psycopg.connect(**options, connect_timeout=15, autocommit=True) as conn:
        marker_query(conn, ref)
        version = schema_version(conn)
        if version != 34 or not reliability_available(conn):
            raise StagingTargetError("Schema archivio staging incompatibile")
        if not conn.execute("SELECT pg_try_advisory_lock(%s)", (LOCK,)).fetchone()[0]:
            raise StagingTargetError("Import staging già in corso")
        marker_query(conn, ref)
        sync_window(job, conn, version, start, end, today, env["GCH_STAGING_GARMIN_API_KEY"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approved-project-ref", required=True)
    parser.add_argument("start", type=date.fromisoformat)
    parser.add_argument("end", type=date.fromisoformat)
    args = parser.parse_args()
    return run_job(lambda job: sync_staging(job, os.environ, args.approved_project_ref,
                                            args.start, args.end, datetime.now(TIMEZONE).date()))


if __name__ == "__main__":
    sys.exit(main())
