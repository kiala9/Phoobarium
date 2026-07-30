param(
    [string]$FoobarRoot = "E:\foobaka",
    [string]$TauriExe = "",
    [int]$TimeoutSeconds = 25,
    [switch]$KeepArtifacts
)

$ErrorActionPreference = "Stop"

$repositoryRoot = Split-Path -Parent $PSScriptRoot
if (-not $TauriExe) {
    $TauriExe = Join-Path $repositoryRoot "src-tauri\target\debug\foobaka-next.exe"
}
$bridgeDll = Join-Path $repositoryRoot "src-tauri\resources\bridge\foo_foobaka_bridge.dll"
$cacheRoot = Join-Path $repositoryRoot ".cache"
$testRoot = Join-Path $cacheRoot "live-foobar"
$testLocalAppData = Join-Path $cacheRoot "live-localappdata"

foreach ($required in @(
    (Join-Path $FoobarRoot "foobar2000.exe"),
    (Join-Path $FoobarRoot "shared.dll"),
    $TauriExe,
    $bridgeDll
)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required live-test file is missing: $required"
    }
}

$resolvedCache = [System.IO.Path]::GetFullPath($cacheRoot).TrimEnd('\')
foreach ($target in @($testRoot, $testLocalAppData)) {
    $resolvedTarget = [System.IO.Path]::GetFullPath($target)
    if (-not $resolvedTarget.StartsWith("$resolvedCache\", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to reset a live-test path outside $resolvedCache`: $resolvedTarget"
    }
    if (Test-Path -LiteralPath $resolvedTarget) {
        Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $resolvedTarget | Out-Null
}

# Clone the configured portable instance so startup reaches SDK init callbacks
# without modifying the source installation or requiring first-run UI input.
Get-ChildItem -LiteralPath $FoobarRoot -Force |
    Copy-Item -Destination $testRoot -Recurse -Force
$modernProfile = Join-Path $testRoot "profile"
if (Test-Path -LiteralPath (Join-Path $modernProfile "config.sqlite")) {
    $profileRoot = $modernProfile
} elseif (Test-Path -LiteralPath (Join-Path $testRoot "config.sqlite")) {
    # Preserve upgraded portable installs that still use the executable root
    # as their active profile. Creating an empty profile folder triggers the
    # first-run native UI and blocks foobar's main-thread callback queue.
    $profileRoot = $testRoot
} else {
    $profileRoot = $modernProfile
    New-Item -ItemType Directory -Force -Path $profileRoot | Out-Null
}

$componentRoot = Join-Path $profileRoot "user-components-x64\foo_foobaka_bridge"
New-Item -ItemType Directory -Force -Path $componentRoot | Out-Null
Copy-Item -LiteralPath $bridgeDll -Destination (Join-Path $componentRoot "foo_foobaka_bridge.dll")

$previousLocalAppData = $env:LOCALAPPDATA
$previousFoobarPath = $env:FOOBAR2000_PATH
$desktopProcess = $null
$passed = $false

function Read-SharedTextFile([string]$Path) {
    $stream = [System.IO.File]::Open(
        $Path,
        [System.IO.FileMode]::Open,
        [System.IO.FileAccess]::Read,
        [System.IO.FileShare]::ReadWrite
    )
    try {
        $reader = [System.IO.StreamReader]::new($stream)
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally {
        $stream.Dispose()
    }
}

try {
    $env:LOCALAPPDATA = $testLocalAppData
    $env:FOOBAR2000_PATH = Join-Path $testRoot "foobar2000.exe"
    $desktopProcess = Start-Process -FilePath $TauriExe -WindowStyle Hidden -PassThru

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $accepted = $false
    $snapshot = $false
    $bridgeLog = Join-Path $testLocalAppData "Foobaka\run\bridge.log"
    $snapshotMarker = Join-Path $testLocalAppData "Foobaka\run\library-snapshot.ready.json"
    do {
        Start-Sleep -Milliseconds 250
        if (Test-Path -LiteralPath $bridgeLog) {
            $content = Read-SharedTextFile $bridgeLog
            if ($content.Contains("WELCOME accepted")) { $accepted = $true }
        }
        $snapshot = Test-Path -LiteralPath $snapshotMarker
    } while ([DateTime]::UtcNow -lt $deadline -and (-not $accepted -or -not $snapshot))

    if (-not $accepted) { throw "Timed out waiting for the SDK Bridge handshake." }
    if (-not $snapshot) { throw "Bridge connected, but the library snapshot did not commit." }
    $foobarInstances = @(
        Get-CimInstance Win32_Process -Filter "Name = 'foobar2000.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($testRoot, [System.StringComparison]::OrdinalIgnoreCase) }
    )
    if ($foobarInstances.Count -ne 1) {
        throw "Expected one hidden portable foobar host, found $($foobarInstances.Count)."
    }
    $passed = $true
    Write-Host "Live Bridge acceptance passed: handshake + library snapshot."
}
finally {
    if ($desktopProcess -and -not $desktopProcess.HasExited) {
        Stop-Process -Id $desktopProcess.Id -Force -ErrorAction SilentlyContinue
        try { $desktopProcess.WaitForExit(5000) | Out-Null } catch {}
    }
    $scopedFoobar = @(
        Get-CimInstance Win32_Process -Filter "Name = 'foobar2000.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($testRoot, [System.StringComparison]::OrdinalIgnoreCase) }
    )
    foreach ($processInfo in $scopedFoobar) {
        Stop-Process -Id $processInfo.ProcessId -Force -ErrorAction SilentlyContinue
    }
    foreach ($processInfo in $scopedFoobar) {
        try {
            $process = Get-Process -Id $processInfo.ProcessId -ErrorAction Stop
            $process.WaitForExit(5000) | Out-Null
        } catch {}
    }
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:FOOBAR2000_PATH = $previousFoobarPath

    if ($passed -and -not $KeepArtifacts) {
        foreach ($target in @($testRoot, $testLocalAppData)) {
            for ($attempt = 0; $attempt -lt 10 -and (Test-Path -LiteralPath $target); $attempt++) {
                try {
                    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop
                } catch {
                    if ($attempt -eq 9) { throw }
                    Start-Sleep -Milliseconds 250
                }
            }
        }
    } elseif (-not $passed) {
        Write-Warning "Live-test artifacts were preserved for diagnosis under $cacheRoot."
    }
}
