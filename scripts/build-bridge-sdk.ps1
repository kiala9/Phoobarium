param(
    [string]$SdkDir = "",
    [switch]$SkipDownload
)

$ErrorActionPreference = "Stop"

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$bridgeRoot = Join-Path $repositoryRoot "bridge"
$cacheRoot = Join-Path $repositoryRoot ".cache\foobar-sdk-2025-03-07"
$archivePath = Join-Path $repositoryRoot ".cache\SDK-2025-03-07.7z"
$buildRoot = Join-Path $bridgeRoot "build-sdk"
$resourceRoot = Join-Path $repositoryRoot "src-tauri\resources\bridge"
$resourceDll = Join-Path $resourceRoot "foo_phoobarium_bridge.dll"
$verifyBridge = Join-Path $PSScriptRoot "verify-bridge-binary.ps1"
$sdkUrl = "https://www.foobar2000.org/downloads/SDK-2025-03-07.7z"

function Resolve-CMake {
    $command = Get-Command cmake.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $visualStudioRoot = "C:\Program Files\Microsoft Visual Studio"
    $candidate = Get-ChildItem -LiteralPath $visualStudioRoot -Filter cmake.exe -File -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe" } |
        Sort-Object FullName -Descending |
        Select-Object -First 1 -ExpandProperty FullName
    if (-not $candidate) { throw "CMake was not found on PATH or in Visual Studio." }
    return $candidate
}

function Get-Sha256Hex([string]$Path) {
    $provider = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        return [BitConverter]::ToString($provider.ComputeHash($bytes)).Replace("-", "")
    } finally {
        $provider.Dispose()
    }
}

if (-not $SdkDir) {
    $SdkDir = $cacheRoot
    $sdkHeader = Join-Path $SdkDir "foobar2000\SDK\foobar2000.h"
    if (-not (Test-Path -LiteralPath $sdkHeader)) {
        if ($SkipDownload) {
            throw "The SDK is missing at $SdkDir and -SkipDownload was specified."
        }
        $sevenZip = Get-Command 7z.exe -ErrorAction SilentlyContinue
        if (-not $sevenZip) { throw "7-Zip (7z.exe) is required to extract the official SDK." }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $archivePath) | Out-Null
        if (-not (Test-Path -LiteralPath $archivePath)) {
            Invoke-WebRequest -Uri $sdkUrl -OutFile $archivePath
        }
        New-Item -ItemType Directory -Force -Path $SdkDir | Out-Null
        & $sevenZip.Source x $archivePath "-o$SdkDir" -y | Out-Null
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}

$resolvedSdk = (Resolve-Path -LiteralPath $SdkDir).Path
$cmake = Resolve-CMake

& $cmake -S $bridgeRoot -B $buildRoot -A x64 `
    "-DFOOBAR_SDK_DIR=$resolvedSdk" `
    -DPHOOBARIUM_BUILD_TESTS=ON `
    -DPHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER=ON `
    -DPHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER=ON `
    -DPHOOBARIUM_SDK_ENABLE_PLAYLIST_ADAPTER=ON `
    -DPHOOBARIUM_SDK_ENABLE_ARTWORK_ADAPTER=ON `
    -DPHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER=ON
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $cmake --build $buildRoot --config Release --target foo_phoobarium_bridge phoobarium_bridge_tests --parallel
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ctest = Join-Path (Split-Path -Parent $cmake) "ctest.exe"
& $ctest --test-dir $buildRoot -C Release --output-on-failure
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$builtDll = Join-Path $buildRoot "Release\foo_phoobarium_bridge.dll"
if (-not (Test-Path -LiteralPath $builtDll)) {
    throw "The SDK build did not produce $builtDll."
}
& $verifyBridge -Path $builtDll
$builtHash = Get-Sha256Hex $builtDll
New-Item -ItemType Directory -Force -Path $resourceRoot | Out-Null
$stagingDll = "$resourceDll.new"
try {
    Copy-Item -LiteralPath $builtDll -Destination $stagingDll -Force
    & $verifyBridge -Path $stagingDll -ExpectedSha256 $builtHash
    Move-Item -LiteralPath $stagingDll -Destination $resourceDll -Force
} finally {
    if (Test-Path -LiteralPath $stagingDll) {
        Remove-Item -LiteralPath $stagingDll -Force
    }
}
& $verifyBridge -Path $resourceDll -ExpectedSha256 $builtHash
Write-Host "Bridge resource ready: $resourceDll"
