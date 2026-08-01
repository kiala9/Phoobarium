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
$resourceDll = Join-Path $resourceRoot "foo_foobaka_bridge.dll"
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
    -DFOOBAKA_BUILD_TESTS=ON `
    -DFOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER=ON `
    -DFOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER=ON `
    -DFOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER=ON `
    -DFOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER=ON `
    -DFOOBAKA_SDK_ENABLE_AUDIO_ADAPTER=ON
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $cmake --build $buildRoot --config Release --target foo_foobaka_bridge foobaka_bridge_tests --parallel
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ctest = Join-Path (Split-Path -Parent $cmake) "ctest.exe"
& $ctest --test-dir $buildRoot -C Release --output-on-failure
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$builtDll = Join-Path $buildRoot "Release\foo_foobaka_bridge.dll"
if (-not (Test-Path -LiteralPath $builtDll)) {
    throw "The SDK build did not produce $builtDll."
}
New-Item -ItemType Directory -Force -Path $resourceRoot | Out-Null
Copy-Item -LiteralPath $builtDll -Destination $resourceDll -Force
Write-Host "Bridge resource ready: $resourceDll"
