# Requires Docker Desktop Linux.
param([string]$RunnerImage = 'ubuntu:26.04', [string]$Tree = 'WORKTREE')
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$network = 'gch-stage-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$runner = "$network-client"
$db = "$network-db"
$dbHost = 'db.aaaaaaaaaaaaaaaaaaaa.supabase.co'
$temp = Join-Path ([IO.Path]::GetTempPath()) $network

function Invoke-Docker {
    $previousNativePreference = $PSNativeCommandUseErrorActionPreference
    $PSNativeCommandUseErrorActionPreference = $false
    try {
        & docker --context desktop-linux @args
        $dockerExit = $LASTEXITCODE
    } finally {
        $PSNativeCommandUseErrorActionPreference = $previousNativePreference
    }
    if ($dockerExit -ne 0) { throw "Docker staging operation failed (exit=$dockerExit)" }
}

try {
    New-Item -ItemType Directory -Path $temp | Out-Null
    $archive = Join-Path $temp 'source.tar'
    if ($Tree -eq 'WORKTREE') {
        $files = @(git ls-files --cached)
        if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { throw 'Unable to enumerate the current worktree' }
        $allowedUntracked = @(
            'tests/staging/check_expired_tls.py',
            'tests/staging/check_garmin_tls.py',
            'tests/staging/run_data_chain.py',
            'tests/test_postgres_tls.py'
        )
        $untracked = @(git ls-files --others --exclude-standard)
        if ($LASTEXITCODE -ne 0) { throw 'Unable to enumerate current test additions' }
        $files += @($untracked | Where-Object { $_ -in $allowedUntracked })
        $sourceRoot = Join-Path $temp 'worktree'
        foreach ($relative in $files) {
            $source = Join-Path (Get-Location).Path $relative
            $destination = Join-Path $sourceRoot $relative
            $parent = Split-Path -Parent $destination
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
            Copy-Item -LiteralPath $source -Destination $destination
            if ([IO.Path]::GetExtension($relative) -eq '.sh') {
                $text = [IO.File]::ReadAllText($destination)
                [IO.File]::WriteAllText($destination, $text.Replace("`r`n", "`n"), [Text.UTF8Encoding]::new($false))
            }
        }
        tar -cf $archive -C $sourceRoot .
        if ($LASTEXITCODE -ne 0) { throw 'Unable to archive the exact current worktree' }
        Write-Output "Staging exact worktree based on $(git rev-parse HEAD)"
    } else {
        Write-Output "Staging TLS source $(git rev-parse --verify $Tree)"
        git -c core.autocrlf=false -c core.eol=lf archive --format=tar "--output=$archive" $Tree
        if ($LASTEXITCODE -ne 0) { throw 'Unable to archive the requested Git tree' }
    }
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
    foreach ($file in 'server.key','server.crt','server-expired.crt','server-wrong-host.crt','wrong.crt') {
        Invoke-Docker cp "${runner}:/certs/$file" (Join-Path $temp $file)
        Invoke-Docker cp (Join-Path $temp $file) "${db}:/tmp/$file"
    }
    Invoke-Docker cp (Join-Path $temp 'tests/staging/tls-v43.sh') "${db}:/tmp/tls-v43.sh"
    Invoke-Docker exec $db bash /tmp/tls-v43.sh server
    Invoke-Docker exec $runner bash /suite/tests/staging/tls-v43.sh client $dbHost
    Invoke-Docker exec $db bash /tmp/tls-v43.sh server /tmp/server-expired.crt
    Invoke-Docker exec --env PYTHONPATH=/suite --workdir /suite $runner /venv/bin/python tests/staging/check_expired_tls.py $dbHost
    Invoke-Docker exec $db bash /tmp/tls-v43.sh server /tmp/server.crt
} finally {
    $PSNativeCommandUseErrorActionPreference = $false
    docker --context desktop-linux stop $db $runner 2>$null
    docker --context desktop-linux network rm $network 2>$null
    $resolvedTemp = [IO.Path]::GetFullPath($temp)
    $expectedParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if ($resolvedTemp.StartsWith($expectedParent, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path -Leaf $resolvedTemp) -match '^gch-stage-[0-9a-f]{12}$' -and
        (Test-Path -LiteralPath $resolvedTemp)) {
        Remove-Item -LiteralPath $resolvedTemp -Recurse -Force
    }
}
