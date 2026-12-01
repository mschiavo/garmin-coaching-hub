"""Generate the V4.3 legacy upgrade SQL. This command never opens a database connection."""
from pathlib import Path
import sys

MIGRATIONS = (
    "0034_data_intelligence.sql",
    "0035_staging_reliability.sql",
    "0036_v41_planning.sql",
    "0037_v41_planning_rpc.sql",
    "0038_v42_coach_persistence.sql",
)

PREFLIGHT = """SET LOCAL lock_timeout = '5s';
SET LOCAL gch.release_transaction = 'v43';
DO $gch_release$
BEGIN
  IF current_setting('gch.release_transaction', true) IS DISTINCT FROM 'v43' THEN
    RAISE EXCEPTION 'Use psql with --single-transaction and ON_ERROR_STOP';
  END IF;
  IF current_database() NOT IN ('postgres', 'restored')
     OR to_regclass('coaching.garmin_activities') IS NULL
     OR to_regclass('coaching.garmin_daily_metrics') IS NULL
     OR to_regclass('dashboard_private.allowed_users') IS NULL
     OR to_regprocedure('public.dashboard_data()') IS NULL
     OR to_regclass('coaching.intelligence_state') IS NOT NULL
     OR to_regclass('coaching.import_coverage') IS NOT NULL
     OR to_regprocedure('public.dashboard_metadata_v2(text,text)') IS NOT NULL
     OR to_regnamespace('planning_private') IS NOT NULL THEN
    RAISE EXCEPTION 'V4.3 upgrade requires the inventoried legacy database';
  END IF;
END
$gch_release$;
"""


def main():
    root = Path(__file__).resolve().parents[1]
    parts = [PREFLIGHT]
    for name in MIGRATIONS:
        body = (root / "supabase" / "migrations" / name).read_text(encoding="utf-8").strip()
        if not body.startswith("BEGIN;\n") or not body.endswith("\nCOMMIT;"):
            sys.exit(f"Unexpected transaction boundaries: {name}")
        parts.append(f"-- {name}\n" + body.removeprefix("BEGIN;\n").removesuffix("\nCOMMIT;"))
    sys.stdout.buffer.write(("\n\n".join(parts) + "\n").encode())


if __name__ == "__main__":
    main()
