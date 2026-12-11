#!/usr/bin/env bash
set -euo pipefail

case "$1" in
certify)
  mkdir /certs
  cd /certs
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=synthetic-ca \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout ca.key -out ca.crt 2>/dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=wrong-ca -keyout wrong.key -out wrong.crt 2>/dev/null
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout server.key -out server.csr 2>/dev/null
  printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$2" > san
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile san -out server.crt
  printf 'subjectAltName=DNS:wrong.invalid\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > wrong-san
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAserial ca.srl -days 2 -extfile wrong-san -out server-wrong-host.crt
  openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost -keyout garmin.key -out garmin.csr 2>/dev/null
  printf 'subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > garmin-san
  openssl x509 -req -in garmin.csr -CA ca.crt -CAkey ca.key -CAserial ca.srl -days 2 -extfile garmin-san -out garmin.crt
  mkdir -p newcerts
  : > index.txt
  echo 1000 > serial
  cat > ca.cnf <<'EOF'
[ ca ]
default_ca = local_ca
[ local_ca ]
dir = /certs
database = $dir/index.txt
new_certs_dir = $dir/newcerts
certificate = $dir/ca.crt
private_key = $dir/ca.key
serial = $dir/serial
default_md = sha256
policy = policy_any
unique_subject = no
[ policy_any ]
commonName = supplied
[ server_cert ]
subjectAltName = @alt_names
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
[ alt_names ]
DNS.1 = __TLS_HOST__
[ garmin_cert ]
subjectAltName = @garmin_names
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
[ garmin_names ]
DNS.1 = localhost
EOF
  sed -i "s/__TLS_HOST__/$2/" ca.cnf
  openssl ca -batch -config ca.cnf -startdate 20200101000000Z -enddate 20200102000000Z \
    -in server.csr -out server-expired.crt -extensions server_cert 2>/dev/null
  openssl ca -batch -config ca.cnf -startdate 20200101000000Z -enddate 20200102000000Z \
    -in garmin.csr -out garmin-expired.crt -extensions garmin_cert 2>/dev/null
  ;;
server)
  cert=${2:-/tmp/server.crt}
  chown postgres:postgres /tmp/server.key "$cert"
  chmod 600 /tmp/server.key
  for i in {1..30}; do pg_isready -h 127.0.0.1 -q && break; sleep 1; done
  psql -X -U postgres -v ON_ERROR_STOP=1 \
    -c "ALTER SYSTEM SET ssl_cert_file = '$cert'" \
    -c "ALTER SYSTEM SET ssl_key_file = '/tmp/server.key'" \
    -c 'ALTER SYSTEM SET ssl = on' \
    -c 'SELECT pg_reload_conf()'
  ;;
client)
  cd /suite
  for key in "${!PG@}"; do unset "$key"; done
  /venv/bin/python --version
  psql --version
  export PGPASSWORD=synthetic-admin
  dsn="host=$2 user=postgres dbname=postgres sslmode=verify-full sslrootcert=/certs/ca.crt"
  for i in {1..30}; do psql "$dsn" -XAtc "SHOW ssl" 2>/dev/null | grep -qx on && break; sleep 1; done
  psql "$dsn" -X -v ON_ERROR_STOP=1 -f tests/sql/auth_stub.sql -f - <<'SQL'
CREATE SCHEMA dashboard_private;
CREATE TABLE dashboard_private.staging_identity (project_ref text);
INSERT INTO dashboard_private.staging_identity VALUES ('aaaaaaaaaaaaaaaaaaaa');
SQL
  /venv/bin/python - "$dsn" <<'PY'
import sys
from psycopg import Error
from psycopg.conninfo import make_conninfo
from garmin_coverage import connect_verified, writer

dsn = sys.argv[1]
with connect_verified(dsn, connect_timeout=5) as conn:
    assert conn.execute("SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()").fetchone() == (True,)
with writer(dsn) as (conn, version):
    assert version == 33
    assert conn.execute("SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()").fetchone() == (True,)

for label, bad in (
    ("untrusted CA", make_conninfo(dsn, sslrootcert="/certs/wrong.crt")),
    ("hostname mismatch", make_conninfo(dsn, host="db.cccccccccccccccccccc.supabase.co")),
):
    try:
        with writer(bad):
            pass
    except Error:
        print(f"tls_{label.replace(' ', '_')}=rejected")
    else:
        raise SystemExit(f"TLS unexpectedly accepted {label}")
PY
  PYTHONPATH=/suite /venv/bin/python tests/staging/check_garmin_tls.py
  unset PGPASSWORD
  export GCH_TARGET=staging GCH_STAGING_PROJECT_REF=aaaaaaaaaaaaaaaaaaaa GCH_PRODUCTION_PROJECT_REF=bbbbbbbbbbbbbbbbbbbb
  export GCH_STAGING_SUPABASE_URL=https://aaaaaaaaaaaaaaaaaaaa.supabase.co GCH_STAGING_DB_CA_FILE=/certs/ca.crt
  export GCH_STAGING_DATABASE_URL="$dsn password=synthetic-admin"
  /venv/bin/python -m unittest discover -s tests/staging -v
  ;;
*) exit 2 ;;
esac
