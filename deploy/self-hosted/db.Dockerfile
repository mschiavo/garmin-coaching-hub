ARG BASE_IMAGE
FROM ${BASE_IMAGE}
RUN apk add --no-cache openssl
COPY deploy/self-hosted/db-entrypoint.sh /opt/gch/db-entrypoint.sh
ENTRYPOINT ["/bin/sh", "/opt/gch/db-entrypoint.sh"]
