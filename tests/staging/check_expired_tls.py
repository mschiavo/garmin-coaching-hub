"""Assert that the real libpq client rejects an expired PostgreSQL certificate."""
import sys

from psycopg import Error

from garmin_coverage import connect_verified


host = sys.argv[1]
dsn = (
    f"host={host} user=postgres dbname=postgres password=synthetic-admin "
    "sslrootcert=/certs/ca.crt"
)
try:
    connect_verified(dsn, connect_timeout=5)
except Error as error:
    detail = str(error).lower()
    if not any(
        marker in detail
        for marker in (
            "certificate verify failed",
            "certificate has expired",
            "certificate is not yet valid",
        )
    ):
        raise SystemExit("TLS failed for an unexpected reason") from None
    print("tls_expired_certificate=rejected")
else:
    raise SystemExit("TLS unexpectedly accepted an expired server certificate")
