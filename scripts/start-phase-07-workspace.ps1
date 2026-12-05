param()

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$python = Join-Path $repoRoot ".venv\Scripts\python.exe"
$dataParent = Join-Path $env:LOCALAPPDATA "AI Narrative World Engine\phase07-runs"
if (-not (Test-Path -LiteralPath $python)) {
  throw "Python environment missing. Install the documented project dependencies first."
}
if (-not (Test-Path -LiteralPath $dataParent)) {
  New-Item -ItemType Directory -Force -Path $dataParent | Out-Null
}
if (@(Get-NetTCPConnection -State Listen -LocalPort 3000,8000 -ErrorAction SilentlyContinue).Count -gt 0) {
  throw "Phase 7 requires local API/Web ports 8000/3000 to be free. Close the existing service and rerun. No process was stopped."
}

$workspace = Join-Path $dataParent ("run-" + [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N"))
$workspaceUrl = $workspace.Replace("\", "/")
$env:DATABASE_URL = "sqlite:///" + $workspaceUrl + "/literary-pilot.sqlite"
$env:LITERARY_EXPERIMENT_ROOT = Join-Path $workspace "evaluation\frozen-pilot"
$env:AI_PROVIDER = "disabled"
$env:AI_API_KEY = ""
Remove-Item Env:AI_CREDENTIAL_MASTER_KEY -ErrorAction SilentlyContinue
$env:AI_EMBEDDING_PROVIDER = "disabled"
$env:AI_EMBEDDING_API_KEY = ""
$env:AI_MAX_OUTPUT_TOKENS = "4096"
$env:AI_TEMPERATURE = "0.7"
$env:AI_TOP_P = "0.9"
$env:AI_SEED = "731"

& $python (Join-Path $repoRoot "apps/api/scripts/prepare_phase07_experiment_workspace.py") --workspace $workspace --experiment-template (Join-Path $repoRoot "research/evaluation/experiment-record-template.json") --pilot-manifest (Join-Path $repoRoot "research/evaluation/pilot-manifest.json")
if ($LASTEXITCODE -ne 0) {
  Remove-Item -LiteralPath $workspace -Recurse -Force -ErrorAction SilentlyContinue
  throw "PHASE07_WORKSPACE_PREPARATION_FAILED"
}

$appsDirectory = Join-Path $workspace "apps"
New-Item -ItemType Directory -Force -Path $appsDirectory | Out-Null
New-Item -ItemType Junction -Path (Join-Path $workspace ".venv") -Target (Join-Path $repoRoot ".venv") | Out-Null
New-Item -ItemType Junction -Path (Join-Path $appsDirectory "api") -Target (Join-Path $repoRoot "apps/api") | Out-Null
$logDirectory = Join-Path $workspace "logs"
New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
$apiExecutable = (Resolve-Path (Join-Path $workspace ".venv\Scripts\python.exe")).Path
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
      provider = "disabled until explicitly configured"
      embeddings = "disabled"
      chapter_units = $summary.chapter_unit_count
      database = "isolated SQLite"
    } | ConvertTo-Json -Depth 5
    exit 0
  }
  Start-Sleep -Milliseconds 300
} while ([DateTime]::UtcNow -lt $deadline)

foreach ($process in @($apiProcess, $webProcess)) {
  if ($process -and -not $process.HasExited) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  }
}
throw "PHASE07_WORKSPACE_READINESS_TIMEOUT"
