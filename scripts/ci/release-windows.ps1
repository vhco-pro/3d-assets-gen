# Uploads the Windows installer, portable executable and SHA-256 checksums to an existing GitHub Release.
# Safe to re-run: checks existing release assets and uploads only what is missing.
param(
    [Parameter(Mandatory = $true)][string]$Tag,
    [Parameter(Mandatory = $true)][string]$Version
)

$ErrorActionPreference = "Stop"

$files = @(
    "dist/AssetStudio-$Version-Setup.exe",
    "dist/asset-studio.exe",
    "dist/SHA256SUMS-windows.txt"
)

foreach ($f in $files) {
    if (-not (Test-Path $f)) {
        throw "Expected release artifact missing: $f"
    }
}

$existing = @(gh release view $Tag --json assets --jq '.assets[].name')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$missing = foreach ($f in $files) {
    $name = Split-Path -Leaf $f
    if ($existing -notcontains $name) { $f }
}

if (-not $missing -or $missing.Count -eq 0) {
    Write-Host "All Windows release assets are already present on $Tag."
    exit 0
}

Write-Host "Uploading $($missing.Count) Windows asset(s) to release $Tag..."
& gh release upload $Tag @missing
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
