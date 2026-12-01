# Uses only a disposable PostgreSQL container with networking disabled.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$name = 'gch-production-rehearsal-' + [guid]::NewGuid().ToString('N').Substring(0,8)
$temp = Join-Path ([IO.Path]::GetTempPath()) "$name.py"
Push-Location $repo
try {
    $sha = '58df16989f8d781672dc6b5278efb91a7187bed4'
    git show "${sha}:sync_garmin.py" | Set-Content -LiteralPath $temp -Encoding utf8NoBOM
    docker --context desktop-linux run --rm -d --network none --name $name -e POSTGRES_PASSWORD=synthetic-admin gch-v43-staging-client
    docker --context desktop-linux exec $name mkdir /rehearsal
    docker --context desktop-linux cp supabase "${name}:/rehearsal/supabase"
    docker --context desktop-linux exec $name mkdir -p /rehearsal/tools
    docker --context desktop-linux cp tools/assemble_v43_upgrade.py "${name}:/rehearsal/tools/assemble_v43_upgrade.py"
    docker --context desktop-linux cp tests/sql/auth_stub.sql "${name}:/rehearsal/auth_stub.sql"
    docker --context desktop-linux cp tests/staging/production-rehearsal.sh "${name}:/rehearsal/run.sh"
    docker --context desktop-linux cp $temp "${name}:/rehearsal/legacy_writer.py"
    docker --context desktop-linux exec $name bash -c 'tr -d "\r" < /rehearsal/run.sh | bash'
} finally {
    $PSNativeCommandUseErrorActionPreference = $false
    docker --context desktop-linux stop $name 2>$null
    Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
    Pop-Location
}
