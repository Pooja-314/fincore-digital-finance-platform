[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('provision', 'verify')]
  [string]$Action
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repositoryRoot

$expectedProject = 'fincore-local'
$expectedVolume = 'fincore-local_fincore_postgres_data:/var/lib/postgresql/data'
$expectedDatabaseMarker = 'FinCore synthetic demonstration database; isolated fincore-local Compose project'
$expectedMaintenanceIdentity = 'postgres|/var/lib/postgresql/data'
$expectedDemoIdentity = "fincore_demo|/var/lib/postgresql/data|$expectedDatabaseMarker"
$expectedSourceDatabase = 'fincore_test'
$expectedHostPort = 55432
$credentialDirectory = Join-Path $env:LOCALAPPDATA 'FinCoreDemo'
$credentialFile = Join-Path $credentialDirectory 'demo-credentials.json'

function Assert-IsolatedComposeIdentity {
  $containerIds = @(docker ps --filter "label=com.docker.compose.project=$expectedProject" --filter 'label=com.docker.compose.service=postgres' --format '{{.ID}}')
  if ($LASTEXITCODE -ne 0 -or $containerIds.Count -ne 1) {
    throw 'Expected exactly one running fincore-local PostgreSQL container; stopped before database access.'
  }

  $script:postgresContainerId = $containerIds[0].Trim()
  $containerJson = docker inspect $script:postgresContainerId | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or $containerJson.Count -ne 1) {
    throw 'Could not inspect the isolated PostgreSQL container.'
  }
  $container = $containerJson[0]
  if ($container.Config.Image -ne 'postgres:16-alpine' -or
      $container.Config.Labels.'com.docker.compose.project' -ne $expectedProject -or
      $container.Config.Labels.'com.docker.compose.service' -ne 'postgres' -or
      $container.Config.Labels.'com.docker.compose.project.working_dir' -ne $repositoryRoot -or
      $container.Config.Labels.'com.docker.compose.project.config_files' -ne (Join-Path $repositoryRoot 'docker-compose.yml')) {
    throw 'The PostgreSQL container project identity does not match fincore-local.'
  }
  $dataMounts = @($container.Mounts | Where-Object { $_.Destination -eq '/var/lib/postgresql/data' })
  if ($dataMounts.Count -ne 1 -or "$($dataMounts[0].Name):$($dataMounts[0].Destination)" -ne $expectedVolume) {
    throw 'The PostgreSQL data volume is not the expected fincore-local volume.'
  }

  $containerEnvironment = @{}
  foreach ($entry in $container.Config.Env) {
    $split = $entry -split '=', 2
    if ($split.Count -eq 2) { $containerEnvironment[$split[0]] = $split[1] }
  }
  if ($containerEnvironment.POSTGRES_DB -ne $expectedSourceDatabase -or
      $containerEnvironment.POSTGRES_USER -ne 'fincore_user') {
    throw 'The isolated container bootstrap identity is unexpected.'
  }

  $publishedPort = (docker port $script:postgresContainerId '5432/tcp' | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $publishedPort -ne "127.0.0.1:$expectedHostPort") {
    throw 'The isolated PostgreSQL host port is unexpected.'
  }

  $developmentIds = @(docker ps --filter 'name=^/fincore-postgres$' --format '{{.ID}}')
  if ($LASTEXITCODE -ne 0 -or $developmentIds.Count -ne 1) {
    throw 'Could not positively identify the existing development PostgreSQL container; stopped.'
  }
  $development = (docker inspect $developmentIds[0] | ConvertFrom-Json)[0]
  $developmentMount = @($development.Mounts | Where-Object { $_.Destination -eq '/var/lib/postgresql/data' })
  if ($developmentMount.Count -ne 1 -or
      $developmentMount[0].Name -ne 'fincore_fincore_postgres_data' -or
      $developmentMount[0].Name -eq $dataMounts[0].Name) {
    throw 'Development and demo PostgreSQL volumes are not positively separated.'
  }
}

function Invoke-VerifiedPsqlQuery {
  param(
    [Parameter(Mandatory = $true)][string]$Database,
    [Parameter(Mandatory = $true)][string]$Query
  )
  Assert-IsolatedComposeIdentity
  $result = docker exec $script:postgresContainerId psql -X -U fincore_user -d $Database -v ON_ERROR_STOP=1 -Atqc $Query
  if ($LASTEXITCODE -ne 0) { throw "Read-only database identity query failed for $Database." }
  return ($result | Out-String).Trim()
}

function Assert-MaintenanceIdentity {
  $identity = Invoke-VerifiedPsqlQuery -Database 'postgres' -Query "SELECT current_database() || '|' || current_setting('data_directory')"
  if ($identity -ne $expectedMaintenanceIdentity) {
    throw 'Maintenance database identity mismatch; no database write was attempted.'
  }
}

function Assert-DemoIdentity {
  $identity = Invoke-VerifiedPsqlQuery -Database 'fincore_demo' -Query "SELECT current_database() || '|' || current_setting('data_directory') || '|' || COALESCE(shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()), 'pg_database'), '')"
  if ($identity -ne $expectedDemoIdentity) {
    throw 'fincore_demo identity marker mismatch; stopped before the next operation.'
  }
}

function Ensure-DemoDatabase {
  Assert-MaintenanceIdentity
  $exists = Invoke-VerifiedPsqlQuery -Database 'postgres' -Query "SELECT count(*) FROM pg_database WHERE datname = 'fincore_demo'"
  if ($exists -eq '0') {
    Assert-IsolatedComposeIdentity
    Assert-MaintenanceIdentity
    $null = docker exec $script:postgresContainerId psql -X -U fincore_user -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE fincore_demo'
    if ($LASTEXITCODE -ne 0) { throw 'CREATE DATABASE fincore_demo failed.' }

    $bareIdentity = Invoke-VerifiedPsqlQuery -Database 'fincore_demo' -Query "SELECT current_database() || '|' || current_setting('data_directory')"
    if ($bareIdentity -ne 'fincore_demo|/var/lib/postgresql/data') {
      throw 'New database identity mismatch; stopped before adding its identity marker.'
    }
    Assert-IsolatedComposeIdentity
    $bareIdentity = Invoke-VerifiedPsqlQuery -Database 'fincore_demo' -Query "SELECT current_database() || '|' || current_setting('data_directory')"
    if ($bareIdentity -ne 'fincore_demo|/var/lib/postgresql/data') {
      throw 'New database identity changed; stopped before adding its identity marker.'
    }
    $null = docker exec $script:postgresContainerId psql -X -U fincore_user -d fincore_demo -v ON_ERROR_STOP=1 -c "COMMENT ON DATABASE fincore_demo IS '$expectedDatabaseMarker'"
    if ($LASTEXITCODE -ne 0) { throw 'Could not mark the isolated demo database.' }
  } elseif ($exists -eq '1') {
    Assert-DemoIdentity
  } else {
    throw 'Unexpected fincore_demo database catalog result.'
  }
  Assert-DemoIdentity
}

function Read-LocalEnvironment {
  $path = Join-Path $repositoryRoot '.env'
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    throw 'The local .env file is required; its contents will not be displayed.'
  }
  $values = @{}
  foreach ($line in Get-Content -LiteralPath $path) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
      $values[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
    }
  }
  return $values
}

function Protect-CredentialDirectory {
  if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is unavailable; credentials will not be written.' }
  $repoPrefix = $repositoryRoot.TrimEnd('\') + '\'
  if ($credentialDirectory.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Credential path must remain outside the repository.'
  }
  if (Test-Path -LiteralPath $credentialDirectory) {
    $unexpected = @(Get-ChildItem -LiteralPath $credentialDirectory -Force | Where-Object { $_.Name -ne 'demo-credentials.json' })
    if ($unexpected.Count -gt 0) {
      throw 'Credential directory already contains unrelated files; refusing to change its ACL.'
    }
  } else {
    $null = New-Item -ItemType Directory -Path $credentialDirectory
  }

  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $directoryRules = @(
    "*$($currentSid):(OI)(CI)F",
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F'
  )
  $null = & icacls.exe $credentialDirectory /inheritance:r /grant:r @directoryRules
  if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the external demo credential directory ACL.' }
  if (Test-Path -LiteralPath $credentialFile) {
    $fileRules = @(
      "*$($currentSid):F",
      '*S-1-5-18:F',
      '*S-1-5-32-544:F'
    )
    $null = & icacls.exe $credentialFile /inheritance:r /grant:r @fileRules
    if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the external demo credential file ACL.' }
  }
}

function Invoke-BackendScript {
  param([Parameter(Mandatory = $true)][string[]]$Arguments)
  & npm @Arguments
  if ($LASTEXITCODE -ne 0) { throw "npm command failed with exit code $LASTEXITCODE." }
}

Assert-IsolatedComposeIdentity
$localEnvironment = Read-LocalEnvironment
if (-not $localEnvironment.ContainsKey('DATABASE_URL')) { throw 'DATABASE_URL is missing from .env.' }
$sourceUrl = [System.UriBuilder]::new($localEnvironment['DATABASE_URL'])
if ($sourceUrl.Host -notin @('localhost', '127.0.0.1') -or
    $sourceUrl.Port -ne $expectedHostPort -or
    $sourceUrl.Path -ne "/$expectedSourceDatabase") {
  throw 'The .env database endpoint differs from the verified local test configuration; stopped.'
}
$sourceUrl.Path = '/fincore_demo'
$demoDatabaseUrl = $sourceUrl.Uri.AbsoluteUri

Protect-CredentialDirectory
$previousDatabaseUrl = $env:DATABASE_URL
$previousCredentialFile = $env:FINCORE_DEMO_CREDENTIALS_FILE
try {
  $env:DATABASE_URL = $demoDatabaseUrl
  $env:FINCORE_DEMO_CREDENTIALS_FILE = $credentialFile

  if ($Action -eq 'provision') {
    Ensure-DemoDatabase
    Assert-DemoIdentity
    Invoke-BackendScript -Arguments @('run', 'prisma:migrate:deploy', '--workspace', '@fincore/backend')
    Assert-DemoIdentity
    Invoke-BackendScript -Arguments @('run', 'build', '--workspace', '@fincore/backend')
    Assert-DemoIdentity
    Invoke-BackendScript -Arguments @('run', 'demo:provision', '--workspace', '@fincore/backend')
    Assert-DemoIdentity
  } else {
    Assert-DemoIdentity
    Invoke-BackendScript -Arguments @('run', 'build', '--workspace', '@fincore/backend')
    Assert-DemoIdentity
    Invoke-BackendScript -Arguments @('run', 'demo:verify', '--workspace', '@fincore/backend')
    Assert-DemoIdentity
  }
} finally {
  if ($null -eq $previousDatabaseUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue }
  else { $env:DATABASE_URL = $previousDatabaseUrl }
  if ($null -eq $previousCredentialFile) { Remove-Item Env:FINCORE_DEMO_CREDENTIALS_FILE -ErrorAction SilentlyContinue }
  else { $env:FINCORE_DEMO_CREDENTIALS_FILE = $previousCredentialFile }
}
