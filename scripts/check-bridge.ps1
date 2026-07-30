$ErrorActionPreference = "Stop"

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$bridgeRoot = Join-Path $repositoryRoot "bridge"
$buildRoot = Join-Path $bridgeRoot "build"

$cmakeCommand = Get-Command cmake.exe -ErrorAction SilentlyContinue
if ($cmakeCommand) {
    $cmakePath = $cmakeCommand.Source
} else {
    $visualStudioRoot = "C:\Program Files\Microsoft Visual Studio"
    $cmakePath = Get-ChildItem -LiteralPath $visualStudioRoot -Filter cmake.exe -File -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe" } |
        Sort-Object FullName -Descending |
        Select-Object -First 1 -ExpandProperty FullName
}

if (-not $cmakePath) {
    throw "CMake was not found on PATH or in the Visual Studio installation."
}

$ctestPath = Join-Path (Split-Path -Parent $cmakePath) "ctest.exe"
if (-not (Test-Path -LiteralPath $ctestPath)) {
    throw "CTest was not found next to $cmakePath."
}

& $cmakePath -S $bridgeRoot -B $buildRoot -DBUILD_TESTING=ON
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $cmakePath --build $buildRoot --config Release
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $ctestPath --test-dir $buildRoot -C Release --output-on-failure
exit $LASTEXITCODE
