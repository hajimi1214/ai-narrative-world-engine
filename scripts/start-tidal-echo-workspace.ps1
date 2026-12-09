param(
  [Parameter(Mandatory = $true)]
  [string] $Workspace
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$allowedRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "AI Narrative World Engine\phase07-runs")).TrimEnd("\") + [System.IO.Path]::DirectorySeparatorChar
$workspace = [System.IO.Path]::GetFullPath($Workspace)
if (-not $workspace.StartsWith($allowedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "TIDAL_ECHO_WORKSPACE_OUTSIDE_USER_DATA"
}
if (-not (Test-Path -LiteralPath (Join-Path $workspace "workspace-summary.json")) -or -not (Test-Path -LiteralPath (Join-Path $workspace ".env"))) {
  throw "TIDAL_ECHO_WORKSPACE_INCOMPLETE"
}
if (@(Get-NetTCPConnection -State Listen -LocalPort 3002,8002 -ErrorAction SilentlyContinue).Count -gt 0) {
  throw "TIDAL_ECHO_PORT_ALREADY_IN_USE"
}

$summary = Get-Content -LiteralPath (Join-Path $workspace "workspace-summary.json") -Raw | ConvertFrom-Json
$databaseUrl = "sqlite:///" + (Join-Path $workspace "tidal-echo.sqlite").Replace("\", "/")
$env:DATABASE_URL = $databaseUrl
$env:AI_PROVIDER = "disabled"
$env:AI_API_KEY = ""
$env:AI_EMBEDDING_PROVIDER = "disabled"
$env:AI_EMBEDDING_API_KEY = ""
$env:NEXT_PUBLIC_API_URL = "http://127.0.0.1:8002"
$env:NARRATIVE_ALLOWED_ORIGINS = "http://127.0.0.1:3002"
$env:TIDAL_ECHO_WORKSPACE_ROOT = $workspace
$env:TIDAL_ECHO_SAFE_PREVIEW_MODE = "1"
$env:AI_MAX_OUTPUT_TOKENS = "32768"
Remove-Item Env:AI_CREDENTIAL_MASTER_KEY -ErrorAction SilentlyContinue
Remove-Item Env:LITERARY_EXPERIMENT_ROOT -ErrorAction SilentlyContinue
Remove-Item Env:TIDAL_ECHO_PROVIDER_LEDGER_DISABLED -ErrorAction SilentlyContinue

$appsDirectory = Join-Path $workspace "apps"
New-Item -ItemType Directory -Force -Path $appsDirectory | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $workspace ".venv"))) {
  New-Item -ItemType Junction -Path (Join-Path $workspace ".venv") -Target (Join-Path $repoRoot ".venv") | Out-Null
}
if (-not (Test-Path -LiteralPath (Join-Path $appsDirectory "api"))) {
  New-Item -ItemType Junction -Path (Join-Path $appsDirectory "api") -Target (Join-Path $repoRoot "apps/api") | Out-Null
}

$logDirectory = Join-Path $workspace "logs"
New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
$apiPython = (Resolve-Path (Join-Path $workspace ".venv\Scripts\python.exe")).Path
$api = Start-Process -FilePath $apiPython -WorkingDirectory $workspace -WindowStyle Hidden -PassThru -ArgumentList @(
  "-m", "uvicorn", "app.main:app", "--app-dir", "apps/api",
  "--host", "127.0.0.1", "--port", "8002"
) -RedirectStandardOutput (Join-Path $logDirectory "api.log") -RedirectStandardError (Join-Path $logDirectory "api.error.log")

$node = (Get-Command node -ErrorAction Stop).Source
$nextCli = Join-Path $repoRoot "apps/web/node_modules/next/dist/bin/next"
$quotedNextCli = '"' + $nextCli + '"'
$web = Start-Process -FilePath $node -WorkingDirectory (Join-Path $repoRoot "apps/web") -WindowStyle Hidden -PassThru -ArgumentList @(
  $quotedNextCli, "dev", "--hostname", "127.0.0.1", "--port", "3002"
) -RedirectStandardOutput (Join-Path $logDirectory "web.log") -RedirectStandardError (Join-Path $logDirectory "web.error.log")

$services = [ordered]@{
  workspace = $workspace
  api = [ordered]@{ process_id = $api.Id; executable = $apiPython; started_at = $api.StartTime.ToUniversalTime().ToString("o"); port = 8002 }
  web = [ordered]@{ process_id = $web.Id; executable = $node; started_at = $web.StartTime.ToUniversalTime().ToString("o"); port = 3002 }
}
$services | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $workspace "services.json") -Encoding utf8

$deadline = [DateTime]::UtcNow.AddSeconds(60)
do {
  $apiHealth = $null
  $webStatus = $null
  try { $apiHealth = Invoke-RestMethod "http://127.0.0.1:8002/health" -TimeoutSec 2 } catch {}
  try { $webStatus = (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:3002/" -TimeoutSec 3).StatusCode } catch {}
  if ($apiHealth.status -eq "ok" -and $webStatus -eq 200) {
    [pscustomobject]@{
      status = "ready"
      workspace = $workspace
      project_id = $summary.project_id
      settings_url = "http://127.0.0.1:3002/projects/$($summary.project_id)/model-config"
      provider = "disabled"
      model = $summary.initial_model_id
      chapter_count = 0
    } | ConvertTo-Json -Depth 4
    exit 0
  }
  Start-Sleep -Milliseconds 500
} while ([DateTime]::UtcNow -lt $deadline)

foreach ($process in @($api, $web)) {
  if ($process -and -not $process.HasExited) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  }
}
throw "TIDAL_ECHO_WORKSPACE_READINESS_TIMEOUT"
