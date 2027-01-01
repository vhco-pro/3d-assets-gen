# Builds the standalone Windows executable (dist/asset-studio.exe) and Inno Setup installer
# (dist/AssetStudio-<Version>-Setup.exe), plus dist/SHA256SUMS-windows.txt.
param(
    [string]$Version = "dev",
    [string]$Commit = "",
    [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repoRoot

if (-not $Commit) {
    try {
        $Commit = (git rev-parse HEAD 2>$null).Trim()
    } catch {
        $Commit = ""
    }
    if (-not $Commit) { $Commit = "unknown" }
}

Write-Host "Building frontend bundle..."
bun run build:web
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "Compiling Windows executable (version=$Version)..."
bun app/cli/build-exe.ts --target bun-windows-x64 --out dist/asset-studio.exe --version $Version --commit $Commit
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "Generating Windows icon..."
bun scripts/windows/make-ico.ts
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$artifacts = @("dist/asset-studio.exe")

if (-not $SkipInstaller) {
    $iscc = Get-Command iscc -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
    if (-not $iscc) {
        $candidates = @(
            "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
            "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
            "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
        )
        $iscc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    }
    if (-not $iscc) {
        throw "Inno Setup 6 (ISCC.exe) not found. Install it with: winget install -e --id JRSoftware.InnoSetup"
    }

    Write-Host "Compiling Windows installer with $iscc..."
    & $iscc "/DAppVersion=$Version" "scripts/windows/asset-studio.iss"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $artifacts += "dist/AssetStudio-$Version-Setup.exe"
}

$sumsPath = Join-Path $repoRoot "dist\SHA256SUMS-windows.txt"
$lines = foreach ($rel in $artifacts) {
    $full = Join-Path $repoRoot $rel
    $hash = (Get-FileHash -Path $full -Algorithm SHA256).Hash.ToLowerInvariant()
    $name = Split-Path -Leaf $full
    "$hash  $name"
}
Set-Content -Path $sumsPath -Value $lines -Encoding ascii
Write-Host "Wrote checksums to $sumsPath"
$lines | ForEach-Object { Write-Host "  $_" }
