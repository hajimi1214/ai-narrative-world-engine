[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ArchivePath,
  [Parameter(Mandatory = $false)]
  [string]$ReceiptPath
)

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$pythonPath = Join-Path $repoRoot ".venv\Scripts\python.exe"
$validatorPath = Join-Path $repoRoot "scripts\validate_offline_delivery.py"

if (-not (Test-Path -LiteralPath $pythonPath -PathType Leaf)) {
  [Console]::Error.WriteLine("离线交付校验失败：项目 Python 虚拟环境不可用。")
  exit 2
}

$arguments = @($validatorPath, $ArchivePath)
if (-not [string]::IsNullOrWhiteSpace($ReceiptPath)) { $arguments += @("--receipt", $ReceiptPath) }
$output = & $pythonPath @arguments 2>$null
$validatorExitCode = $LASTEXITCODE

foreach ($line in $output) {
  [Console]::Out.WriteLine([string]$line)
}

exit $validatorExitCode
