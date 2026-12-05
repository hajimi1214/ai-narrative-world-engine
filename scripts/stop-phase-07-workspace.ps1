param(
  [Parameter(Mandatory = $true)]
  [string] $Workspace
)

$ErrorActionPreference = "Stop"
$allowedRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "AI Narrative World Engine\phase07-runs")).TrimEnd("\") + "\"
$resolvedWorkspace = [System.IO.Path]::GetFullPath($Workspace)
if (-not $resolvedWorkspace.StartsWith($allowedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "PHASE07_WORKSPACE_PATH_OUTSIDE_USER_DATA"
}
$servicesPath = Join-Path $resolvedWorkspace "services.json"
if (-not (Test-Path -LiteralPath $servicesPath)) {
  throw "PHASE07_WORKSPACE_SERVICE_RECORD_NOT_FOUND"
}
$services = Get-Content -LiteralPath $servicesPath -Raw | ConvertFrom-Json -AsHashtable -DateKind String
$stopped = @()
foreach ($service in @($services.api, $services.web)) {
  $process = Get-Process -Id ([int]$service["process_id"]) -ErrorAction SilentlyContinue
  if (-not $process) { continue }
  $actualPath = $null
  try { $actualPath = [System.IO.Path]::GetFullPath($process.Path) } catch {}
  $expectedStart = [DateTimeOffset]::Parse([string]$service["started_at"]).UtcDateTime
  $actualStart = $process.StartTime.ToUniversalTime()
  $startMatches = [Math]::Abs(($actualStart - $expectedStart).TotalSeconds) -lt 2
  if (
    -not $startMatches -or
    -not $actualPath -or
    -not $actualPath.Equals([System.IO.Path]::GetFullPath([string]$service["executable"]), [System.StringComparison]::OrdinalIgnoreCase)
  ) {
    throw "PHASE07_SERVICE_PROCESS_IDENTITY_CHANGED"
  }
  Stop-Process -Id $process.Id -Force
  $stopped += $service["port"]
}
[pscustomobject]@{ stopped_ports = $stopped; workspace = $resolvedWorkspace } | ConvertTo-Json -Depth 3
