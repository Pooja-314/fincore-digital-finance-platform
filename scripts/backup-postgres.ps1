[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BackupDirectory
)

$ErrorActionPreference = 'Stop'
$connectionUri = $null
if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL) -or -not [uri]::TryCreate($env:DATABASE_URL, [UriKind]::Absolute, [ref]$connectionUri)) {
  throw 'DATABASE_URL must be a valid PostgreSQL connection URI.'
}
if ($connectionUri.Scheme -notin @('postgres', 'postgresql') -or [string]::IsNullOrWhiteSpace($connectionUri.Host)) {
  throw 'DATABASE_URL must use postgres:// or postgresql:// and include a host.'
}
$databaseName = [uri]::UnescapeDataString($connectionUri.AbsolutePath.TrimStart('/'))
if ([string]::IsNullOrWhiteSpace($databaseName)) { throw 'DATABASE_URL must include a database name.' }
$userInfo = $connectionUri.UserInfo -split ':', 2
if ($userInfo.Count -ne 2) { throw 'DATABASE_URL must include a username and password.' }
$queryValues = @{}
foreach ($pair in $connectionUri.Query.TrimStart('?').Split('&', [StringSplitOptions]::RemoveEmptyEntries)) {
  $parts = $pair -split '=', 2
  $queryValues[[uri]::UnescapeDataString($parts[0])] = if ($parts.Count -gt 1) { [uri]::UnescapeDataString($parts[1]) } else { '' }
}
$pgNames = @('PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE')
$oldPgValues = @{}
foreach ($name in $pgNames) { $oldPgValues[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
  $env:PGHOST = $connectionUri.Host
  $env:PGPORT = $connectionUri.Port.ToString()
  $env:PGUSER = [uri]::UnescapeDataString($userInfo[0])
  $env:PGPASSWORD = [uri]::UnescapeDataString($userInfo[1])
  $env:PGDATABASE = $databaseName
  if ($queryValues.ContainsKey('sslmode')) { $env:PGSSLMODE = $queryValues['sslmode'] } else { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
$resolvedDirectory = [System.IO.Path]::GetFullPath($BackupDirectory)
if (-not (Test-Path -LiteralPath $resolvedDirectory -PathType Container)) {
  throw 'Backup directory must already exist; create and secure it before running this script.'
}
$timestamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$destination = Join-Path $resolvedDirectory "fincore-$timestamp.dump"
if (Test-Path -LiteralPath $destination) { throw 'Refusing to overwrite an existing backup.' }

  # Credentials are passed through libpq's process environment, never command arguments.
  & pg_dump --format=custom --no-owner --no-acl --file $destination
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $destination -Force -ErrorAction SilentlyContinue
    throw "pg_dump failed with exit code $LASTEXITCODE."
  }
} finally {
  foreach ($name in $pgNames) {
    if ($null -eq $oldPgValues[$name]) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    else { [Environment]::SetEnvironmentVariable($name, $oldPgValues[$name], 'Process') }
  }
}
Get-FileHash -LiteralPath $destination -Algorithm SHA256 | Select-Object Path, Hash
