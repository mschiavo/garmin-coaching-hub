#!/bin/sh
set -eu
tls=/etc/postgresql-custom/gch-tls
if [ ! -s "$tls/server.key" ] || [ ! -s "$tls/server.crt" ]; then
    install -d -o postgres -g postgres -m 0700 "$tls"
    umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj /CN=db \
        -addext subjectAltName=DNS:db -keyout "$tls/server.key" -out "$tls/server.crt" >/dev/null 2>&1
    chown postgres:postgres "$tls/server.key" "$tls/server.crt"
fi
exec docker-entrypoint.sh "$@" -c ssl=on -c "ssl_cert_file=$tls/server.crt" -c "ssl_key_file=$tls/server.key"
