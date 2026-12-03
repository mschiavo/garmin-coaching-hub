param(
    [Parameter(Mandatory)][string]$Stack,
    [Parameter(Mandatory)][string]$Backup
)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
$Stack=(Resolve-Path -LiteralPath $Stack).Path
$Backup=(Resolve-Path -LiteralPath $Backup).Path
$n='gch-offline-restore-'+[guid]::NewGuid().ToString('N').Substring(0,8)
$mounts=@()
foreach($pair in @('roles.sql:init-scripts/99-roles.sql','jwt.sql:init-scripts/99-jwt.sql','webhooks.sql:init-scripts/98-webhooks.sql','_supabase.sql:migrations/97-_supabase.sql','logs.sql:migrations/99-logs.sql','pooler.sql:migrations/99-pooler.sql','realtime.sql:migrations/99-realtime.sql')){
    $pieces=$pair.Split(':')
    $mounts+=@('--mount',"type=bind,source=$Stack/volumes/db/$($pieces[0]),target=/docker-entrypoint-initdb.d/$($pieces[1]),readonly")
}
try {
    docker run --rm -d --network none --name $n -e POSTGRES_PASSWORD=synthetic-offline-test -e JWT_EXP=3600 @mounts --mount "type=bind,source=$Backup,target=/backup,readonly" garmin-v43-db postgres -c config_file=/etc/postgresql/postgresql.conf
    docker exec $n sh -ec 'for i in $(seq 1 50); do pg_isready -h 127.0.0.1 -q && exit 0; sleep 1; done; exit 1'
    docker exec $n sh -ec 'cd /backup && sha256sum -c SHA256SUMS'
    docker exec $n psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE gch_writer NOLOGIN'
    docker exec $n pg_restore -U supabase_admin -d postgres --clean --if-exists --single-transaction --exit-on-error /backup/database.dump
    $query="SELECT (SELECT count(*) FROM auth.users),(SELECT count(*) FROM dashboard_private.allowed_users),(SELECT count(*) FROM coaching.garmin_activities),(SELECT count(*) FROM coaching.garmin_daily_metrics),to_regclass('planning_private.coach_decisions') IS NOT NULL,NOT has_schema_privilege('gch_writer','planning_private','USAGE');"
    $original=docker compose --project-directory $Stack exec -T db psql -X -U supabase_admin -Atc $query
    $restored=docker exec $n psql -X -U supabase_admin -d postgres -Atc $query
    if ($restored -cne $original) { throw 'Restore and source inventories differ' }
    'Restore: checksum, Auth and allowlist counts, Garmin counts and Planning ACL verified.'
} finally {
    $PSNativeCommandUseErrorActionPreference=$false
    docker stop $n 2>$null
}
