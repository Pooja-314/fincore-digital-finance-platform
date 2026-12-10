[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BackupFile,
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^fincore_restore_[a-z0-9_]{3,40}$')]
  [string]$TargetDatabase
)

$ErrorActionPreference = 'Stop'
if ($env:FINCORE_RESTORE_ALLOW -cne 'YES') {
  throw 'Restore is disabled by default. Set FINCORE_RESTORE_ALLOW=YES only after approval and a verified recovery plan.'
}
if ([string]::IsNullOrWhiteSpace($env:FINCORE_RESTORE_DATABASE_URL)) { throw 'FINCORE_RESTORE_DATABASE_URL must point specifically to the new target database.' }
$targetUri = $null
if (-not [uri]::TryCreate($env:FINCORE_RESTORE_DATABASE_URL, [UriKind]::Absolute, [ref]$targetUri) -or
    $targetUri.Scheme -notin @('postgres', 'postgresql') -or [string]::IsNullOrWhiteSpace($targetUri.Host)) {
  throw 'FINCORE_RESTORE_DATABASE_URL must be a valid postgres:// or postgresql:// URI with a host.'
}
$targetFromUrl = [uri]::UnescapeDataString($targetUri.AbsolutePath.TrimStart('/'))
if ($targetFromUrl -cne $TargetDatabase) { throw 'FINCORE_RESTORE_DATABASE_URL database path must exactly match TargetDatabase.' }
$userInfo = $targetUri.UserInfo -split ':', 2
if ($userInfo.Count -ne 2) { throw 'FINCORE_RESTORE_DATABASE_URL must include a username and password.' }
$queryValues = @{}
foreach ($pair in $targetUri.Query.TrimStart('?').Split('&', [StringSplitOptions]::RemoveEmptyEntries)) {
  $parts = $pair -split '=', 2
  $queryValues[[uri]::UnescapeDataString($parts[0])] = if ($parts.Count -gt 1) { [uri]::UnescapeDataString($parts[1]) } else { '' }
}
$pgNames = @('PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE')
$oldPgValues = @{}
foreach ($name in $pgNames) { $oldPgValues[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
$resolvedBackup = (Resolve-Path -LiteralPath $BackupFile -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath $resolvedBackup -PathType Leaf)) { throw 'BackupFile must be a regular file.' }
Write-Host "This creates a new database named '$TargetDatabase'. It never drops or cleans an existing database."
$confirmation = Read-Host "Type the exact target name '$TargetDatabase' to continue"
if ($confirmation -cne $TargetDatabase) { throw 'Target confirmation did not match; no restore was attempted.' }

# Both utilities inherit the same parsed libpq endpoint, username, and password. Credentials
# never appear in process arguments. Creating the target fails if it already exists.
try {
  $env:PGHOST = $targetUri.Host
  $env:PGPORT = $targetUri.Port.ToString()
  $env:PGUSER = [uri]::UnescapeDataString($userInfo[0])
  $env:PGPASSWORD = [uri]::UnescapeDataString($userInfo[1])
  $env:PGDATABASE = 'postgres'
  if ($queryValues.ContainsKey('sslmode')) { $env:PGSSLMODE = $queryValues['sslmode'] } else { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }

  # Use an explicit maintenance database on the same URI host/port/user; never pass a URL.
  & createdb --maintenance-db postgres $TargetDatabase
  if ($LASTEXITCODE -ne 0) { throw "createdb failed with exit code $LASTEXITCODE; no restore was attempted." }
  $env:PGDATABASE = $TargetDatabase
  # Never add --clean, --if-exists, or --create to pg_restore.
  & pg_restore --no-owner --no-acl --dbname $TargetDatabase $resolvedBackup
  if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE. Inspect the new target before retrying." }
} finally {
  foreach ($name in $pgNames) {
    if ($null -eq $oldPgValues[$name]) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    else { [Environment]::SetEnvironmentVariable($name, $oldPgValues[$name], 'Process') }
  }
}
