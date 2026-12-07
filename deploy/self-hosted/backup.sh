#!/bin/sh
set -eu
umask 077
stack=${1:?Compose project directory required}
destination=${2:?Private backup directory required}
compose() { docker compose --project-directory "$stack" "$@"; }
mkdir -p "$destination"
folder=$(mktemp -d "$destination/.gch-backup.XXXXXXXX")
trap 'rm -f "$folder/database.dump" "$folder/SHA256SUMS"; rmdir "$folder"' EXIT
compose exec -T db pg_dump -U supabase_admin -d postgres --format=custom > "$folder/database.dump"
test -s "$folder/database.dump"
compose exec -T db pg_restore --list < "$folder/database.dump" >/dev/null
(cd "$folder"; sha256sum database.dump > SHA256SUMS; sha256sum -c SHA256SUMS >/dev/null)
final="$destination/gch-$(date -u +%Y%m%dT%H%M%SZ)-${folder##*.}"
mv "$folder" "$final"
trap - EXIT
printf '%s\n' "$final"
