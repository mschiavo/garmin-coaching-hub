$ErrorActionPreference = 'Stop'
if (!(Get-Acl -LiteralPath (Split-Path $PSScriptRoot)).AreAccessRulesProtected) {
    throw 'Place the Compose project under a private directory with protected ACLs.'
}
$path = Join-Path $PSScriptRoot 'garmin.env'
if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The target file must not be a reparse point.'
}
$temp = Join-Path $PSScriptRoot ('garmin-' + [guid]::NewGuid().ToString('N') + '.tmp')
try {
    $value = Get-Clipboard -Raw
    if ([string]::IsNullOrWhiteSpace($value) -or $value.Length -lt 2 -or $value -match '[\x00-\x1f\x7f]') {
        throw 'Copy only the complete API key on one line, without labels or control characters.'
    }
    $escaped = $value.Replace('\','\\').Replace('"','\"').Replace('$','$$')
    [IO.File]::WriteAllText($temp, ('GARMIN_PERSONAL_API_KEY="' + $escaped + '"' + [char]10), [Text.UTF8Encoding]::new($false,$true))
    [IO.File]::Replace($temp, $path, [NullString]::Value)
} finally {
    Remove-Variable value,escaped -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
Write-Output 'Chiave Garmin salvata nella directory protetta.'
