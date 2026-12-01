#!/usr/bin/env bash
set -euo pipefail

case "$1" in
certify)
  mkdir /certs
  cd /certs
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=synthetic-ca -keyout ca.key -out ca.crt 2>/dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=wrong-ca -keyout wrong.key -out wrong.crt 2>/dev/null
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout server.key -out server.csr 2>/dev/null
  echo "subjectAltName=DNS:$2" > san
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile san -out server.crt
  ;;
server)
  chown postgres:postgres /tmp/server.{key,crt}
  chmod 600 /tmp/server.key
  for i in {1..30}; do pg_isready -h 127.0.0.1 -q && break; sleep 1; done
  psql -X -U postgres -v ON_ERROR_STOP=1 \
    -c "ALTER SYSTEM SET ssl_cert_file = '/tmp/server.crt'" \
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
  unset PGPASSWORD
  export GCH_TARGET=staging GCH_STAGING_PROJECT_REF=aaaaaaaaaaaaaaaaaaaa GCH_PRODUCTION_PROJECT_REF=bbbbbbbbbbbbbbbbbbbb
  export GCH_STAGING_SUPABASE_URL=https://aaaaaaaaaaaaaaaaaaaa.supabase.co GCH_STAGING_DB_CA_FILE=/certs/ca.crt
  export GCH_STAGING_DATABASE_URL="$dsn password=synthetic-admin"
  /venv/bin/python -m unittest discover -s tests/staging -v
  ;;
*) exit 2 ;;
esac
