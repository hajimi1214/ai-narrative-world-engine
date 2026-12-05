param(
  [Parameter(Mandatory = $true)]
  [string] $Workspace
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$allowedRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "AI Narrative World Engine\phase07-runs")).TrimEnd("\") + [System.IO.Path]::DirectorySeparatorChar
$workspace = [System.IO.Path]::GetFullPath($Workspace)
if (-not $workspace.StartsWith($allowedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "PHASE07_WORKSPACE_PATH_OUTSIDE_USER_DATA"
}
if (-not (Test-Path -LiteralPath (Join-Path $workspace "workspace-summary.json")) -or -not (Test-Path -LiteralPath (Join-Path $workspace ".env"))) {
  throw "PHASE07_WORKSPACE_INCOMPLETE"
}
if (@(Get-NetTCPConnection -State Listen -LocalPort 3000,8000 -ErrorAction SilentlyContinue).Count -gt 0) {
  throw "PHASE07_PORT_ALREADY_IN_USE"
}

$env:DATABASE_URL = "sqlite:///" + (Join-Path $workspace "literary-pilot.sqlite").Replace("\", "/")
$env:LITERARY_EXPERIMENT_ROOT = Join-Path $workspace "evaluation\frozen-pilot"
$env:AI_PROVIDER = "disabled"
$env:AI_API_KEY = ""
$env:AI_EMBEDDING_PROVIDER = "disabled"
$env:AI_EMBEDDING_API_KEY = ""

$logDirectory = Join-Path $workspace "logs"
New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
$apiExecutable = (Resolve-Path (Join-Path $repoRoot ".venv\Scripts\python.exe")).Path
$apiProcess = Start-Process -FilePath $apiExecutable -WorkingDirectory $workspace -WindowStyle Hidden -PassThru -ArgumentList @(
  "-m", "uvicorn", "app.main:app", "--app-dir", "apps/api",
  "--host", "127.0.0.1", "--port", "8000"
) -RedirectStandardOutput (Join-Path $logDirectory "api.log") -RedirectStandardError (Join-Path $logDirectory "api.error.log")

$nodeExecutable = (Get-Command node -ErrorAction Stop).Source
$nextCli = Join-Path $repoRoot "apps/web/node_modules/next/dist/bin/next"
$quotedNextCli = '"' + $nextCli + '"'
$webProcess = Start-Process -FilePath $nodeExecutable -WorkingDirectory (Join-Path $repoRoot "apps/web") -WindowStyle Hidden -PassThru -ArgumentList @(
  $quotedNextCli, "start", "--hostname", "127.0.0.1", "--port", "3000"
) -RedirectStandardOutput (Join-Path $logDirectory "web.log") -RedirectStandardError (Join-Path $logDirectory "web.error.log")
$services = [ordered]@{
  workspace = $workspace
  api = [ordered]@{ process_id = $apiProcess.Id; executable = $apiExecutable; started_at = $apiProcess.StartTime.ToUniversalTime().ToString("o"); port = 8000 }
  web = [ordered]@{ process_id = $webProcess.Id; executable = $nodeExecutable; started_at = $webProcess.StartTime.ToUniversalTime().ToString("o"); port = 3000 }
}
$services | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $workspace "services.json") -Encoding utf8

$deadline = [DateTime]::UtcNow.AddSeconds(60)
do {
  $health = $null
  $webStatus = $null
  try { $health = Invoke-RestMethod "http://127.0.0.1:8000/health" -TimeoutSec 2 } catch {}
  try { $webStatus = (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:3000/" -TimeoutSec 3).StatusCode } catch {}
  if ($health.status -eq "ok" -and $health.service -eq "ai-narrative-world-engine" -and $webStatus -eq 200) {
    $summary = Get-Content -LiteralPath (Join-Path $workspace "workspace-summary.json") -Raw | ConvertFrom-Json
    [pscustomobject]@{
      status = "ready"
      workspace = $workspace
      experiment_id = $summary.experiment_id
      project_id = $summary.connection_test_project_id
      settings_url = "http://127.0.0.1:3000/projects/$($summary.connection_test_project_id)/model-config"
      model = $summary.model_id
      provider = "disabled until configured"
      chapter_units = $summary.chapter_unit_count
      database = "isolated SQLite"
    } | ConvertTo-Json -Depth 4
    exit 0
  }
  Start-Sleep -Milliseconds 300
} while ([DateTime]::UtcNow -lt $deadline)
throw "PHASE07_WORKSPACE_READINESS_TIMEOUT"
