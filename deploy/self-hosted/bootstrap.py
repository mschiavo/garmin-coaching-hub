"""Initialize a new personal V4.3 database on the private Compose network."""
import json
import os
from pathlib import Path
import sys
import urllib.request

from psycopg.conninfo import make_conninfo
from psycopg import sql

from garmin_coverage import connect_verified


def main():
    dsn = make_conninfo(host="db", dbname="postgres", user="postgres",
                        password=os.environ["GCH_DB_PASSWORD"],
                        sslmode="verify-full", sslrootcert="/etc/gch-ca/server.crt")
    with connect_verified(dsn) as conn:
        if conn.execute("SELECT to_regnamespace('coaching') IS NOT NULL OR to_regnamespace('planning_private') IS NOT NULL").fetchone()[0]:
            raise RuntimeError("The application schema already exists")
        existing = conn.execute("SELECT id FROM auth.users WHERE email = %s",
                                (os.environ["GCH_OWNER_EMAIL"],)).fetchone()
        if existing:
            user = existing[0]
        else:
            request = urllib.request.Request("http://auth:9999/admin/users", method="POST",
                headers={"Authorization": "Bearer " + os.environ["GCH_SERVICE_ROLE_KEY"],
                         "Content-Type": "application/json"},
                data=json.dumps({"email": os.environ["GCH_OWNER_EMAIL"], "password": os.environ["GCH_OWNER_PASSWORD"],
                                 "email_confirm": True}).encode())
            with urllib.request.urlopen(request, timeout=15) as response:
                user = json.load(response)["id"]
        base = Path("supabase")
        files = [base / "bootstrap.sql", base / "dashboard.sql", *sorted((base / "migrations").glob("003[4-8]_*.sql"))]
        if len(files) != 7:
            raise RuntimeError("Unexpected migration list")
        for path in files:
            conn.execute(path.read_text(encoding="utf-8").replace("\nBEGIN;\n", "\n", 1)
                         .removeprefix("BEGIN;\n").rstrip().removesuffix("\nCOMMIT;"))
        conn.execute(sql.SQL("CREATE ROLE gch_writer LOGIN PASSWORD {}").format(
            sql.Literal(os.environ["GCH_WRITER_PASSWORD"])))
        conn.execute("""
            GRANT USAGE ON SCHEMA coaching TO gch_writer;
            GRANT SELECT ON coaching.intelligence_state TO gch_writer;
            GRANT SELECT, INSERT, UPDATE ON coaching.garmin_activities,
                coaching.garmin_daily_metrics, coaching.import_coverage TO gch_writer;
        """)
        conn.execute("INSERT INTO dashboard_private.allowed_users(user_id) VALUES (%s)", (user,))
    print("V4.3 bootstrap completed")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        code = getattr(exc, "sqlstate", None) or getattr(exc, "code", None)
        print(f"Bootstrap failed ({type(exc).__name__}, {code or 'no status'})", file=sys.stderr)
        sys.exit(1)
