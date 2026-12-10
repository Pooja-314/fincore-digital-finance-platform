[CmdletBinding()]
param([string]$OutputFile = (Join-Path $env:TEMP 'fincore-auth-incident-simulation.json'))

$ErrorActionPreference = 'Stop'
$resolvedOutput = [System.IO.Path]::GetFullPath($OutputFile)
if (Test-Path -LiteralPath $resolvedOutput) { throw 'Refusing to overwrite the simulation output.' }
$events = @(
  [pscustomobject]@{ at = '2026-12-10T09:00:00Z'; event = 'synthetic_login_attempts'; source = '203.0.113.42'; count = 6 },
  [pscustomobject]@{ at = '2026-12-10T09:00:01Z'; event = 'synthetic_login_blocked'; source = '203.0.113.42'; status = 429; retryAfterSeconds = 900 },
  [pscustomobject]@{ at = '2026-12-10T09:02:00Z'; event = 'operator_triage'; action = 'review_logs_and_escalate' }
)
$events | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $resolvedOutput -Encoding utf8
Write-Output "Wrote synthetic file-only simulation to $resolvedOutput; no database or network calls were made."
