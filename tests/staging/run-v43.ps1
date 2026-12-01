# Requires Docker Desktop Linux.
param([string]$RunnerImage = 'ubuntu:26.04', [string]$Tree = 'HEAD')
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$network = 'gch-stage-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$runner = "$network-client"
$db = "$network-db"
$dbHost = 'db.aaaaaaaaaaaaaaaaaaaa.supabase.co'
$temp = Join-Path ([IO.Path]::GetTempPath()) $network

function Invoke-Docker { docker --context desktop-linux @args }

try {
    New-Item -ItemType Directory -Path $temp | Out-Null
    $archive = Join-Path $temp 'source.tar'
    Write-Output "Staging TLS source $(git rev-parse --verify $Tree)"
    git -c core.autocrlf=false -c core.eol=lf archive --format=tar "--output=$archive" $Tree
    tar -xf $archive -C $temp tests/staging/tls-v43.sh
    Invoke-Docker network create --internal $network
    Invoke-Docker run --rm -d --name $runner --entrypoint sleep $RunnerImage infinity
    Invoke-Docker exec $runner bash -ec 'if ! command -v pg_restore || ! python3 -m venv --help >/dev/null || ! command -v openssl; then apt-get update -qq && apt-get install -y --no-install-recommends python3-venv openssl postgresql-client >/dev/null; fi'
    Invoke-Docker cp $archive "${runner}:/source.tar"
    Invoke-Docker exec $runner bash -ec 'mkdir /suite; tar -xf /source.tar -C /suite; python3 -m venv /venv; /venv/bin/pip install -q -r /suite/requirements.txt'
    Invoke-Docker network connect $network $runner
    Invoke-Docker network disconnect bridge $runner
    Invoke-Docker run --rm -d --name $db --network $network --network-alias $dbHost --network-alias db.cccccccccccccccccccc.supabase.co -e POSTGRES_PASSWORD=synthetic-admin postgres:17.6
    Invoke-Docker exec $runner bash /suite/tests/staging/tls-v43.sh certify $dbHost
    foreach ($file in 'server.key','server.crt') {
        Invoke-Docker cp "${runner}:/certs/$file" (Join-Path $temp $file)
        Invoke-Docker cp (Join-Path $temp $file) "${db}:/tmp/$file"
    }
    Invoke-Docker cp (Join-Path $temp 'tests/staging/tls-v43.sh') "${db}:/tmp/tls-v43.sh"
    Invoke-Docker exec $db bash /tmp/tls-v43.sh server
    Invoke-Docker exec $runner bash /suite/tests/staging/tls-v43.sh client $dbHost
} finally {
    $PSNativeCommandUseErrorActionPreference = $false
    docker --context desktop-linux stop $db $runner 2>$null
    docker --context desktop-linux network rm $network 2>$null
    foreach ($file in 'source.tar','server.key','server.crt','tests/staging/tls-v43.sh','tests/staging','tests') {
        Remove-Item -LiteralPath (Join-Path $temp $file) -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
}
