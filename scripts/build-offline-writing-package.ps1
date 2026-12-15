[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$OutputDirectory,
  [switch]$SkipBuild
)

# Build requirements: Node.js 20, the repository's pinned pnpm dependencies.
# Runtime requirements: Python 3.10+ only; the package does not contain a runtime.
# The isolated Next app is built by build-offline-writing-static.cjs. Its output
# is copied through a fixed allowlist; the full platform and author data are not
# package inputs. Existing destinations are never replaced or recursively removed.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-RegularItem([string] $Path, [bool] $Directory) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.PSIsContainer -ne $Directory) {
    throw "A package input is not a regular file or directory."
  }
}

function Assert-RegularAncestors([string] $Path) {
  $candidate = [IO.DirectoryInfo]::new($Path)
  while ($null -ne $candidate) {
    $item = Get-Item -LiteralPath $candidate.FullName -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and
        (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $item.PSIsContainer)) {
      throw "Package paths must not traverse a link or file."
    }
    $candidate = $candidate.Parent
  }
}

function Get-NormalizedFullPath([string] $Path) {
  $fullPath = [IO.Path]::GetFullPath($Path)
  $root = [IO.Path]::GetPathRoot($fullPath)
  $trimmed = $fullPath.TrimEnd([char[]]@("\", "/"))
  $trimmedRoot = $root.TrimEnd([char[]]@("\", "/"))
  if ($trimmed.Equals($trimmedRoot, [StringComparison]::OrdinalIgnoreCase)) {
    return $root
  }
  return $trimmed
}

function Assert-RepositorySourceDirectory([string] $Path, [string] $RepositoryRoot) {
  $sourcePath = Get-NormalizedFullPath $Path
  $repositoryPath = Get-NormalizedFullPath $RepositoryRoot
  $repositoryPrefix = $repositoryPath + [IO.Path]::DirectorySeparatorChar
  if (-not $sourcePath.StartsWith($repositoryPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Package input must remain inside the repository."
  }
  # Checking the leaf alone misses a junction in distribution or another ancestor.
  Assert-RegularAncestors $sourcePath
  Assert-RegularItem $sourcePath $true
  $resolvedRepository = Get-NormalizedFullPath ((Resolve-Path -LiteralPath $repositoryPath -ErrorAction Stop).ProviderPath)
  $resolvedPath = Get-NormalizedFullPath ((Resolve-Path -LiteralPath $sourcePath -ErrorAction Stop).ProviderPath)
  $resolvedPrefix = $resolvedRepository + [IO.Path]::DirectorySeparatorChar
  if (-not $resolvedPath.StartsWith($resolvedPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Resolved package input must remain inside the repository."
  }
  return $resolvedPath
}

function Test-PathsOverlap([string] $First, [string] $Second) {
  $firstPath = Get-NormalizedFullPath $First
  $secondPath = Get-NormalizedFullPath $Second
  if ($firstPath.Equals($secondPath, [StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }

  $separator = [IO.Path]::DirectorySeparatorChar
  $firstPrefix = if ($firstPath.EndsWith([string]$separator, [StringComparison]::Ordinal)) {
    $firstPath
  } else {
    $firstPath + $separator
  }
  $secondPrefix = if ($secondPath.EndsWith([string]$separator, [StringComparison]::Ordinal)) {
    $secondPath
  } else {
    $secondPath + $separator
  }
  return $firstPath.StartsWith($secondPrefix, [StringComparison]::OrdinalIgnoreCase) -or
    $secondPath.StartsWith($firstPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-BuildRoot([string] $Path, [string] $WebRoot) {
  if (-not [IO.Path]::IsPathRooted($Path) -or
      -not [IO.Path]::GetPathRoot($Path).EndsWith([string][IO.Path]::DirectorySeparatorChar)) {
    throw "Build directory must be absolute."
  }
  $buildPath = Get-NormalizedFullPath $Path
  $parentPath = Get-NormalizedFullPath ([IO.Path]::GetDirectoryName($buildPath))
  if (-not $parentPath.Equals((Get-NormalizedFullPath $WebRoot), [StringComparison]::OrdinalIgnoreCase) -or
      [IO.Path]::GetFileName($buildPath) -cnotmatch '^\.offline-writing-build(?:-[0-9a-f]{32})?$') {
    throw "Invalid isolated static build cache."
  }
  Assert-RegularAncestors $buildPath
  $existing = Get-Item -LiteralPath $buildPath -Force -ErrorAction SilentlyContinue
  if ($null -ne $existing) { Assert-RegularItem $buildPath $true }
  return $buildPath
}

function Test-OwnedBuildRoot([string] $Path) {
  $markerPath = Join-Path $Path ".offline-package-build"
  $expectedMarker = "offline-package-build.v1`n"
  $marker = Get-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
  if ($null -eq $marker -or $marker.PSIsContainer -or
      ($marker.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
      $marker.Length -ne $expectedMarker.Length) {
    return $false
  }
  return [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($markerPath)) -ceq $expectedMarker
}

function Select-BuildRoot([string] $WebRoot, [bool] $ReadOnly) {
  $requestedRoot = [Environment]::GetEnvironmentVariable("OFFLINE_WRITING_BUILD_ROOT", "Process")
  if ($null -ne $requestedRoot) {
    $selectedRoot = Assert-BuildRoot $requestedRoot $WebRoot
    if (($ReadOnly -or (Test-Path -LiteralPath $selectedRoot)) -and -not (Test-OwnedBuildRoot $selectedRoot)) {
      throw "Build directory is not owned by this script."
    }
    return $selectedRoot
  }
  $defaultRoot = Assert-BuildRoot (Join-Path $WebRoot ".offline-writing-build") $WebRoot
  if ($ReadOnly -and -not (Test-OwnedBuildRoot $defaultRoot)) {
    throw "Build directory is not owned by this script."
  }
  if ($ReadOnly -or -not (Test-Path -LiteralPath $defaultRoot) -or (Test-OwnedBuildRoot $defaultRoot)) {
    return $defaultRoot
  }
  do {
    $fallbackRoot = Join-Path $WebRoot (".offline-writing-build-" + [Guid]::NewGuid().ToString("N"))
  } while (Test-Path -LiteralPath $fallbackRoot)
  return Assert-BuildRoot $fallbackRoot $WebRoot
}

function Test-BuildCacheOverlap([string] $Path, [string] $WebRoot, [string] $SelectedRoot) {
  if ((Test-PathsOverlap $Path $SelectedRoot) -or
      (Test-PathsOverlap $Path (Join-Path $WebRoot ".offline-writing-build"))) {
    return $true
  }
  $normalizedPath = Get-NormalizedFullPath $Path
  $webPrefix = (Get-NormalizedFullPath $WebRoot) + [IO.Path]::DirectorySeparatorChar
  if (-not $normalizedPath.StartsWith($webPrefix, [StringComparison]::OrdinalIgnoreCase)) { return $false }
  $firstChild = $normalizedPath.Substring($webPrefix.Length).Split([IO.Path]::DirectorySeparatorChar)[0]
  return $firstChild -imatch '^\.offline-writing-build(?:-[0-9a-f]{32})?$'
}

function Get-StaticAssetFiles([string] $Directory, [string] $RelativePrefix, [string] $RepositoryRoot) {
  $Directory = Assert-RepositorySourceDirectory $Directory $RepositoryRoot
  foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.Name.StartsWith(".")) {
      throw "Static assets must not contain links or hidden inputs."
    }
    $relative = "$RelativePrefix/$($item.Name)"
    if ($item.PSIsContainer) {
      Get-StaticAssetFiles $item.FullName $relative $RepositoryRoot
    } else {
      $extension = $item.Extension.ToLowerInvariant()
      if ($extension -notin @(".js", ".css", ".woff", ".woff2", ".ttf", ".otf", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico", ".avif", ".gif")) {
        throw "Static export contains an unsupported asset."
      }
      [PSCustomObject]@{ Source = $item.FullName; Relative = $relative }
    }
  }
}

try {
  $repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
  $webRoot = Join-Path $repoRoot "apps\web"
  $buildRoot = Select-BuildRoot $webRoot ([bool]$SkipBuild)
  $staticRoot = Join-Path $buildRoot "out"
  # Check existing output paths before the builder can clean or traverse them.
  # Missing directories are allowed so the first build can create its output.
  foreach ($staticSourcePath in @(
    $staticRoot,
    (Join-Path $staticRoot "_next\static"),
    (Join-Path $staticRoot "offline-writing")
  )) {
    # Validate known nested output paths before Node can clean or traverse them.
    Assert-RegularAncestors $staticSourcePath
  }
  $runtimeRoot = Assert-RepositorySourceDirectory (Join-Path $repoRoot "distribution\offline-writing") $repoRoot
  $scriptsRoot = Assert-RepositorySourceDirectory (Join-Path $repoRoot "scripts") $repoRoot
  $packageRoot = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory))
  $zipPath = $packageRoot.TrimEnd([char[]]@("\", "/")) + ".zip"
  if ((Test-BuildCacheOverlap $packageRoot $webRoot $buildRoot) -or (Test-BuildCacheOverlap $zipPath $webRoot $buildRoot)) {
    throw "Package destination overlaps the isolated static build cache."
  }
  foreach ($sourceRoot in @($staticRoot, $runtimeRoot, $scriptsRoot)) {
    $prefix = $sourceRoot.TrimEnd([char[]]@("\", "/")) + [IO.Path]::DirectorySeparatorChar
    if ($packageRoot.Equals($sourceRoot, [StringComparison]::OrdinalIgnoreCase) -or
        $packageRoot.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
      throw "Package destination overlaps a source directory."
    }
  }
  Assert-RegularAncestors $packageRoot
  if ((Test-Path -LiteralPath $packageRoot) -or (Test-Path -LiteralPath $zipPath)) {
    throw "Package destination already exists."
  }

  if (-not $SkipBuild) {
    $buildScript = Join-Path $scriptsRoot "build-offline-writing-static.cjs"
    Assert-RegularItem $buildScript $false
    $node = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $previousBuildRoot = [Environment]::GetEnvironmentVariable("OFFLINE_WRITING_BUILD_ROOT", "Process")
    try {
      [Environment]::SetEnvironmentVariable("OFFLINE_WRITING_BUILD_ROOT", $buildRoot, "Process")
      & $node.Source $buildScript
      if ($LASTEXITCODE -ne 0) { throw "Isolated static build failed." }
    } finally {
      [Environment]::SetEnvironmentVariable("OFFLINE_WRITING_BUILD_ROOT", $previousBuildRoot, "Process")
    }
  }

  $staticRoot = Assert-RepositorySourceDirectory $staticRoot $repoRoot
  Assert-RegularItem $staticRoot $true
  $routeCandidates = @("offline-writing.html", "offline-writing/index.html")
  $routeFiles = @()
  foreach ($relative in $routeCandidates) {
    $routePath = Join-Path $staticRoot $relative
    # Validate every parent before Test-Path or reading a nested route file.
    Assert-RegularAncestors ([IO.Path]::GetDirectoryName($routePath))
    if (Test-Path -LiteralPath $routePath -PathType Leaf) {
      Assert-RegularItem $routePath $false
      $routeFiles += [PSCustomObject]@{ Source = $routePath; Relative = "web/$relative" }
    }
  }
  if ($routeFiles.Count -ne 1) { throw "Expected one offline writing entry page."
  }
  $routeHtml = [IO.File]::ReadAllText($routeFiles[0].Source)
  if (-not $routeHtml.Contains("/_next/static/")) { throw "Offline entry page has no runtime assets." }

  $assetRoot = Join-Path $staticRoot "_next\static"
  $assetRoot = Assert-RepositorySourceDirectory $assetRoot $repoRoot
  $assets = @(Get-StaticAssetFiles $assetRoot "web/_next/static" $repoRoot)
  if (-not ($assets | Where-Object { $_.Relative.EndsWith(".js") }) -or
      -not ($assets | Where-Object { $_.Relative.EndsWith(".css") })) {
    throw "Offline static runtime is incomplete."
  }
  $payload = @($routeFiles) + @($assets)
  # Next's optional route data accompanies the exact same isolated page only.
  foreach ($relative in @("offline-writing.txt", "offline-writing/index.txt")) {
    $dataPath = Join-Path $staticRoot $relative
    # Nested route data may otherwise traverse an _next-style junction.
    Assert-RegularAncestors ([IO.Path]::GetDirectoryName($dataPath))
    if (Test-Path -LiteralPath $dataPath -PathType Leaf) {
      Assert-RegularItem $dataPath $false
      $payload += [PSCustomObject]@{ Source = $dataPath; Relative = "web/$relative" }
    }
  }
  foreach ($name in @("serve_offline.py", "start-offline-writing.cmd", "run-author-decision-flow.cmd", "apply-author-decisions.cmd", "validate-delivery.cmd", "validate-continuity-ledger.cmd", "README.zh-CN.md", "START-HERE.txt", "AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md", "check-toolkit.py")) {
    $source = Join-Path $runtimeRoot $name
    Assert-RegularItem $source $false
    $payload += [PSCustomObject]@{ Source = $source; Relative = $name }
  }
  $authorLauncher = Join-Path $runtimeRoot "author_package_launcher.py"
  Assert-RegularItem $authorLauncher $false
  $payload += [PSCustomObject]@{ Source = $authorLauncher; Relative = "author_package_launcher.py" }
  $applyLauncherCommand = @'
@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0"
python -c "import sys;raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if errorlevel 1 goto use_py
python "author_package_launcher.py"
goto finish
:use_py
py -3 "author_package_launcher.py"
:finish
pause
popd
'@
  $payload += [PSCustomObject]@{ Content = $applyLauncherCommand; Relative = "2-apply-author-decisions.cmd" }
  $ledgerCreatorCommand = Join-Path $runtimeRoot "create-continuity-ledger.cmd"
  Assert-RegularItem $ledgerCreatorCommand $false
  $payload += [PSCustomObject]@{ Source = $ledgerCreatorCommand; Relative = "create-continuity-ledger.cmd" }
  foreach ($name in @("validate_offline_delivery.py", "validate_continuity_ledger.py", "create_continuity_ledger.py", "apply_author_decisions.py")) {
    $scriptPath = Join-Path $scriptsRoot $name
    Assert-RegularItem $scriptPath $false
    $payload += [PSCustomObject]@{ Source = $scriptPath; Relative = $name }
  }
  $payload = @($payload | Sort-Object -Property Relative)
  if (@($payload | Group-Object Relative | Where-Object { $_.Count -ne 1 }).Count -ne 0) {
    throw "Package paths are not unique."
  }
  $revision = & git -C $repoRoot rev-parse HEAD 2>$null
  if ($LASTEXITCODE -ne 0 -or $revision -notmatch '^[0-9a-f]{40}$') { throw "Source revision is unavailable." }
  & git -C $repoRoot diff --quiet HEAD -- .
  if ($LASTEXITCODE -notin @(0, 1)) { throw "Source state is unavailable." }
  $sourceState = if ($LASTEXITCODE -eq 0) { "CLEAN_TRACKED" } else { "MODIFIED_TRACKED" }

  # CreateNew/no-overwrite semantics protect an existing toolkit and its local data.
  $null = New-Item -ItemType Directory -Path $packageRoot -ErrorAction Stop
  $manifestFiles = @()
  foreach ($file in $payload) {
    $destination = Join-Path $packageRoot $file.Relative
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
    if ($null -ne $file.PSObject.Properties["Content"]) {
      [IO.File]::WriteAllText($destination, [string]$file.Content, [Text.UTF8Encoding]::new($false))
    } else {
      [IO.File]::Copy($file.Source, $destination, $false)
    }
    $manifestFiles += [ordered]@{
      path = $file.Relative
      bytes = (Get-Item -LiteralPath $destination).Length
      sha256 = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  }
  $manifest = [ordered]@{
    schema_version = "offline-writing-toolkit.v1"
    source_revision = [string]$revision
    source_tree_state = $sourceState
    provenance_notice = "Payload SHA-256 values identify packaged bytes; untracked files are excluded from source tree state."
    status = "TOOLKIT_ONLY"
    literary_quality_status = "NOT_ASSESSED"
    quality_approval = "NOT_GRANTED"
    runtime = "Python >=3.10; no runtime bundled"
    entry_url = "http://127.0.0.1:8765/offline-writing"
    file_scope = "All package payload files except package-manifest.json"
    files = $manifestFiles
  }
  $utf8 = [Text.UTF8Encoding]::new($false)
  $manifestPath = Join-Path $packageRoot "package-manifest.json"
  [IO.File]::WriteAllText($manifestPath, (($manifest | ConvertTo-Json -Depth 6) + "`n"), $utf8)

  Add-Type -AssemblyName System.IO.Compression
  $temporaryZip = $zipPath + ".partial-" + [Guid]::NewGuid().ToString("N")
  $zipStream = [IO.File]::Open($temporaryZip, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try {
    $zip = [IO.Compression.ZipArchive]::new($zipStream, [IO.Compression.ZipArchiveMode]::Create, $true)
    try {
      $zipFiles = @($manifestFiles | ForEach-Object { $_.path }) + @("package-manifest.json")
      foreach ($relative in ($zipFiles | Sort-Object)) {
        $entry = $zip.CreateEntry($relative, [IO.Compression.CompressionLevel]::NoCompression)
        $entry.LastWriteTime = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $entryStream = $entry.Open()
        try {
          $inputStream = [IO.File]::OpenRead((Join-Path $packageRoot $relative))
          try { $inputStream.CopyTo($entryStream) }
          finally { $inputStream.Dispose() }
        } finally { $entryStream.Dispose() }
      }
    } finally { $zip.Dispose() }
  } finally { $zipStream.Dispose() }
  [IO.File]::Move($temporaryZip, $zipPath)
  [ordered]@{
    status = "OFFLINE_TOOLKIT_PACKAGED"
    directory = $packageRoot
    archive = $zipPath
    file_count = $manifestFiles.Count + 1
    sha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    literary_quality_status = "NOT_ASSESSED"
    quality_approval = "NOT_GRANTED"
  } | ConvertTo-Json -Compress
  exit 0
} catch {
  [Console]::Error.WriteLine("Offline toolkit packaging failed. Check build inputs and choose an unused destination. Existing files were not replaced.")
  exit 1
}
