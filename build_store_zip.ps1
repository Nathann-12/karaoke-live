# Build a Chrome Web Store & Microsoft Edge Add-ons compliant ZIP package.
# Keeps local extension/manifest.json untouched (preserving local unpacked ID via "key"),
# while stripping "key" inside dist/karaoke-live-store.zip as required by Chrome Web Store.
param([string]$OutputZip, [switch]$KeepUnpackedKey, [string]$SixModelPath)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExtDir = Join-Path $Root "extension"
$DistDir = Join-Path $Root "dist"
$OutZip = if ($OutputZip) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputZip) } else { Join-Path $DistDir "karaoke-live-store.zip" }

if (-not (Test-Path $ExtDir)) {
  throw "extension/ directory not found at $ExtDir"
}

$StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("karaoke-store-stage-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path -Parent $OutZip) -Force | Out-Null

try {
  # Copy extension files cleanly
  Copy-Item -Path (Join-Path $ExtDir "*") -Destination $StageDir -Recurse -Force

  if ($SixModelPath) {
    $model = Get-Item -LiteralPath $SixModelPath
    $expectedHash = "94554f47ec046069278be7c5ac4bcdbd1b46ff07b709c835ce4e66d51096a6ca"
    if ((Get-FileHash -LiteralPath $model.FullName -Algorithm SHA256).Hash -ne $expectedHash) {
      throw "The bundled 6-stem model does not match the supported HT-Demucs model."
    }
    $modelDir = Join-Path $StageDir "models/six"
    New-Item -ItemType Directory -Path $modelDir -Force | Out-Null
    Copy-Item -LiteralPath $model.FullName -Destination (Join-Path $modelDir "htdemucs_6s_core.onnx")
    Copy-Item -LiteralPath (Join-Path $Root "licenses/DEMUCS-MIT.txt") -Destination $modelDir
    $info = @{ size = $model.Length; sha256 = $expectedHash } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $modelDir "bundle.json"), $info)
  }

  # Remove any OS/editor junk files if present
  Get-ChildItem -Path $StageDir -Recurse -Force -Include ".DS_Store","Thumbs.db","*.map","*.tmp","*.bak" | Remove-Item -Force -ErrorAction SilentlyContinue

  # Parse and sanitize manifest.json (strip "key", validate Chrome Web Store constraints)
  $ManifestPath = Join-Path $StageDir "manifest.json"
  $Manifest = Get-Content -Path $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

  if ($Manifest.manifest_version -ne 3) {
    throw "manifest_version must be 3"
  }
  if ($Manifest.PSObject.Properties.Name -contains "cross_origin_embedder_policy" -or
      $Manifest.PSObject.Properties.Name -contains "cross_origin_opener_policy") {
    throw "Manifest must NOT contain COOP/COEP headers (breaks MV3 tabCapture)"
  }
  if (-not $KeepUnpackedKey -and $Manifest.PSObject.Properties.Name -contains "key") {
    $Manifest.PSObject.Properties.Remove("key")
  }
  if ($Manifest.name.Length -gt 45) {
    throw "Manifest name exceeds 45 chars ($($Manifest.name.Length))"
  }
  if ($Manifest.description.Length -gt 132) {
    throw "Manifest description exceeds 132 chars ($($Manifest.description.Length))"
  }

  # Verify all declared icon files exist
  foreach ($size in @("16", "32", "48", "128")) {
    $iconRel = $Manifest.icons.$size
    if (-not $iconRel -or -not (Test-Path (Join-Path $StageDir $iconRel))) {
      throw "Missing icon for size ${size}: $iconRel"
    }
  }

  # Write clean UTF-8 (no BOM) manifest.json
  $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $CleanJson = $Manifest | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($ManifestPath, $CleanJson + "`n", $Utf8NoBom)

  # Build ZIP with forward-slash entry paths (Linux / Chrome Web Store validator safe)
  if (Test-Path $OutZip) { Remove-Item -Path $OutZip -Force }
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  $ZipStream = [System.IO.File]::Open($OutZip, [System.IO.FileMode]::Create)
  try {
    $Archive = New-Object System.IO.Compression.ZipArchive($ZipStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
    try {
      $Files = Get-ChildItem -Path $StageDir -Recurse -File | Sort-Object FullName
      $PrefixLen = $StageDir.TrimEnd('\', '/').Length + 1
      foreach ($File in $Files) {
        $EntryName = $File.FullName.Substring($PrefixLen).Replace('\', '/')
        $Entry = $Archive.CreateEntry($EntryName, [System.IO.Compression.CompressionLevel]::Optimal)
        $EntryStream = $Entry.Open()
        try {
          $InStream = [System.IO.File]::OpenRead($File.FullName)
          try {
            $InStream.CopyTo($EntryStream)
          } finally {
            $InStream.Dispose()
          }
        } finally {
          $EntryStream.Dispose()
        }
      }
    } finally {
      $Archive.Dispose()
    }
  } finally {
    $ZipStream.Dispose()
  }

  $ZipInfo = Get-Item $OutZip
  $SizeMB = [math]::Round($ZipInfo.Length / 1MB, 2)
  Write-Host "Built Chrome Web Store / Edge Add-ons package successfully!" -ForegroundColor Green
  Write-Host "  Output : $OutZip"
  Write-Host "  Version: $($Manifest.version)"
  Write-Host "  Name   : $($Manifest.name)"
  Write-Host "  Size   : $SizeMB MB"
  Write-Host "  Key    : $(if ($KeepUnpackedKey) { 'preserved for unpacked installation' } else { 'stripped for Store upload' })"
} finally {
  if (Test-Path $StageDir) {
    Remove-Item -Path $StageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
