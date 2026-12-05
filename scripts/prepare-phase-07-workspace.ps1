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

$occupied = @(Get-NetTCPConnection -State Listen -LocalPort 3000,8000 -ErrorAction SilentlyContinue)
if ($occupied.Count -gt 0) {
  throw "Phase 7 requires local API/Web ports 8000/3000 to be free. Close the existing service and rerun. No process was stopped."
}

$workspace = Join-Path $dataParent ("run-" + [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path (Join-Path $workspace "apps") | Out-Null
New-Item -ItemType Junction -Path (Join-Path $workspace ".venv") -Target (Join-Path $repoRoot ".venv") | Out-Null
New-Item -ItemType Junction -Path (Join-Path $workspace "apps/api") -Target (Join-Path $repoRoot "apps/api") | Out-Null
New-Item -ItemType Junction -Path (Join-Path $workspace "apps/web") -Target (Join-Path $repoRoot "apps/web") | Out-Null
New-Item -ItemType Junction -Path (Join-Path $workspace "scripts") -Target (Join-Path $repoRoot "scripts") | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot "start-platform.ps1") -Destination $workspace

$workspaceUrl = $workspace.Replace("\", "/")
$databaseUrl = "sqlite:///" + $workspaceUrl + "/literary-pilot.sqlite"
$experimentDirectory = Join-Path $workspace "evaluation"

$env:DATABASE_URL = $databaseUrl
$env:LITERARY_EXPERIMENT_ROOT = $experimentDirectory
$env:AI_PROVIDER = "disabled"
$env:AI_API_KEY = ""
$env:AI_EMBEDDING_PROVIDER = "disabled"
$env:AI_EMBEDDING_API_KEY = ""
$env:AI_TIMEOUT_SECONDS = "120"
$env:AI_MAX_OUTPUT_TOKENS = "4096"
$env:AI_TEMPERATURE = "0.7"
$env:AI_TOP_P = "0.9"
$env:AI_SEED = ""

try {
  & $python (Join-Path $repoRoot "apps/api/scripts/prepare_phase07_experiment_workspace.py") --workspace $workspace --experiment-template (Join-Path $repoRoot "research/evaluation/experiment-record-template.json") --pilot-manifest (Join-Path $repoRoot "research/evaluation/pilot-manifest.json")
  if ($LASTEXITCODE -ne 0) { throw "PHASE07_EXPERIMENT_WORKSPACE_PREPARATION_FAILED" }

  Push-Location $workspace
  try {
    & .\start-platform.ps1 -NoBrowser
    if ($LASTEXITCODE -ne 0) { throw "PHASE07_PLATFORM_START_FAILED" }
  } finally {
    Pop-Location
  }
} catch {
  $summaryPath = Join-Path $workspace "workspace-summary.json"
  if (Test-Path -LiteralPath $summaryPath) {
    Get-Content -LiteralPath $summaryPath -Raw | Write-Output
  }
  throw
}

$summaryPath = Join-Path $workspace "workspace-summary.json"
$summary = Get-Content -LiteralPath $summaryPath -Raw | ConvertFrom-Json
[pscustomobject]@{
  status = "ready"
  workspace = $workspace
  experiment_id = $summary.experiment_id
  project_id = $summary.connection_test_project_id
  model = "deepseek-v4.1-flash-1017"
  settings_url = "http://127.0.0.1:3000/projects/$($summary.connection_test_project_id)/model-config"
  database = "isolated SQLite in the phase-07 workspace"
  embeddings = "disabled"
  provider = "disabled until manually configured in the local settings page"
  fake_experiment_outputs = 0
} | ConvertTo-Json -Depth 5
