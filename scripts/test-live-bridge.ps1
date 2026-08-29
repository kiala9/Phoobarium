param(
    [string]$FoobarRoot = "E:\foobaka",
    [string]$TauriExe = "",
    [string]$BridgeDll = "",
    [int]$TimeoutSeconds = 25,
    [switch]$KeepArtifacts
)

$ErrorActionPreference = "Stop"

$repositoryRoot = Split-Path -Parent $PSScriptRoot
if (-not $TauriExe) {
    $TauriExe = Join-Path $repositoryRoot "src-tauri\target\release\foobaka-next.exe"
}
if (-not $BridgeDll) {
    $BridgeDll = Join-Path $repositoryRoot "src-tauri\resources\bridge\foo_phoobarium_bridge.dll"
}
$cacheRoot = Join-Path $repositoryRoot ".cache"
$verifyBridge = Join-Path $PSScriptRoot "verify-bridge-binary.ps1"
$testLocalAppData = Join-Path $cacheRoot "live-localappdata"
$testRoot = Join-Path $testLocalAppData "Foobaka\backend\foobar2000"

foreach ($required in @(
    (Join-Path $FoobarRoot "foobar2000.exe"),
    (Join-Path $FoobarRoot "shared.dll"),
    $TauriExe,
    $BridgeDll
)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required live-test file is missing: $required"
    }
}
& $verifyBridge -Path $BridgeDll
$tauriResourceBridge = Join-Path (Split-Path -Parent $TauriExe) "resources\bridge\foo_phoobarium_bridge.dll"
if (Test-Path -LiteralPath $tauriResourceBridge) {
    $requestedBridgeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $BridgeDll).Hash
    $tauriResourceHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $tauriResourceBridge).Hash
    if ($requestedBridgeHash -ne $tauriResourceHash) {
        throw "The release host would install a stale Bridge resource ($tauriResourceHash instead of $requestedBridgeHash). Rebuild the desktop host after the SDK Bridge."
    }
}

$resolvedCache = [System.IO.Path]::GetFullPath($cacheRoot).TrimEnd('\')
$resolvedTarget = [System.IO.Path]::GetFullPath($testLocalAppData)
if (-not $resolvedTarget.StartsWith("$resolvedCache\", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to reset a live-test path outside $resolvedCache`: $resolvedTarget"
}
if (Test-Path -LiteralPath $resolvedTarget) {
    Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $testRoot | Out-Null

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

# The source fixture intentionally keeps the legacy Foobaka component for
# migration coverage. A managed Phoobarium smoke must load exactly the new
# component, otherwise a successful handshake would not prove which DLL won.
$legacyComponentRoots = @(
    (Join-Path $profileRoot "user-components-x64\foo_foobaka_bridge"),
    (Join-Path $profileRoot "user-components\foo_foobaka_bridge")
)
foreach ($legacyComponentRoot in $legacyComponentRoots) {
    if (Test-Path -LiteralPath $legacyComponentRoot) {
        Remove-Item -LiteralPath $legacyComponentRoot -Recurse -Force
    }
}

$componentRoot = Join-Path $profileRoot "user-components-x64\foo_phoobarium_bridge"
New-Item -ItemType Directory -Force -Path $componentRoot | Out-Null
Copy-Item -LiteralPath $BridgeDll -Destination (Join-Path $componentRoot "foo_phoobarium_bridge.dll")

$previousLocalAppData = $env:LOCALAPPDATA
$previousIsolatedTest = $env:PHOOBARIUM_TEST_ISOLATED
$previousSettingsRoundtrip = $env:PHOOBARIUM_LIVE_SETTINGS_ROUNDTRIP
$desktopProcess = $null
$passed = $false
$desktopStdout = Join-Path $testLocalAppData "Foobaka\logs\live-desktop.stdout.log"
$desktopStderr = Join-Path $testLocalAppData "Foobaka\logs\live-desktop.stderr.log"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $desktopStdout) | Out-Null

if (-not ("PhoobariumLiveWindowProbe" -as [type])) {
    Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class PhoobariumLiveWindowProbe {
    public sealed class WindowInfo {
        public uint ProcessId { get; set; }
        public string Title { get; set; }
    }

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr state);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr state);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int maximum);

    public static WindowInfo[] VisibleForProcess(uint targetProcessId) {
        var result = new List<WindowInfo>();
        EnumWindows((window, state) => {
            uint processId;
            GetWindowThreadProcessId(window, out processId);
            if (processId == targetProcessId && IsWindowVisible(window)) {
                var title = new StringBuilder(512);
                GetWindowText(window, title, title.Capacity);
                result.Add(new WindowInfo { ProcessId = processId, Title = title.ToString() });
            }
            return true;
        }, IntPtr.Zero);
        return result.ToArray();
    }
}
"@
}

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
    $env:PHOOBARIUM_TEST_ISOLATED = "1"
    $env:PHOOBARIUM_LIVE_SETTINGS_ROUNDTRIP = "1"
    $desktopProcess = Start-Process -FilePath $TauriExe -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $desktopStdout -RedirectStandardError $desktopStderr

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $accepted = $false
    $playerState = $false
    $audioSettings = $false
    $fadingRoundtrip = $false
    $networkRoundtrip = $false
    $bridgeLog = Join-Path $testLocalAppData "Foobaka\run\bridge.log"
    $operationalLog = Join-Path $testLocalAppData "Foobaka\logs\operational.log"
    do {
        Start-Sleep -Milliseconds 250
        if (Test-Path -LiteralPath $bridgeLog) {
            $content = Read-SharedTextFile $bridgeLog
            if ($content.Contains("WELCOME accepted")) { $accepted = $true }
        }
        if (Test-Path -LiteralPath $operationalLog) {
            $content = Read-SharedTextFile $operationalLog
            if ($content.Contains("bridge response resolved:")) { $playerState = $true }
            if ($content -match "canonical audio settings refreshed: schema=2, capabilities=\d+, output_devices=([1-9]\d*), playback_orders=([1-9]\d*), components=([1-9]\d*), advanced_entries=\d+, decoders=([1-9]\d*), preference_pages=([1-9]\d*), advanced_writable=true, fading_timings=true") {
                $audioSettings = $true
            }
            if ($content.Contains("live Fading settings roundtrip restored")) { $fadingRoundtrip = $true }
            if ($content.Contains("live Networking settings roundtrip restored")) { $networkRoundtrip = $true }
        }
    } while ([DateTime]::UtcNow -lt $deadline -and (-not $accepted -or -not $playerState -or -not $audioSettings -or -not $fadingRoundtrip -or -not $networkRoundtrip))

    if (-not $accepted) { throw "Timed out waiting for the SDK Bridge handshake." }
    if (-not $playerState) { throw "Bridge connected, but player.getState did not complete." }
    if (-not $audioSettings) { throw "Bridge connected, but canonical schema-v2 settings did not include writable Advanced entries, tunable Fading timings, real output/playback data, decoders, and Preferences pages." }
    if (-not $fadingRoundtrip) { throw "Bridge exposed Fading timings, but the disposable modify/readback/restore roundtrip did not complete." }
    if (-not $networkRoundtrip) { throw "Bridge exposed typed Networking settings, but the disposable modify/readback/restore roundtrip did not complete." }
    $bridgeContent = Read-SharedTextFile $bridgeLog
    if ((Get-Item -LiteralPath $bridgeLog).Length -gt 256KB) {
        throw "Bridge transient diagnostic exceeded 256 KiB."
    }
    foreach ($forbidden in @($testRoot, "session=", "request received:", "response sent:", "error sent:")) {
        if ($bridgeContent.Contains($forbidden)) {
            throw "Bridge diagnostic exposed a forbidden path or per-frame payload marker: $forbidden"
        }
    }
    $foobarInstances = @(
        Get-CimInstance Win32_Process -Filter "Name = 'foobar2000.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($testRoot, [System.StringComparison]::OrdinalIgnoreCase) }
    )
    if ($foobarInstances.Count -ne 1) {
        throw "Expected one hidden portable foobar host, found $($foobarInstances.Count)."
    }
    $managedProcessId = [uint32]$foobarInstances[0].ProcessId
    Write-Host "Live Bridge managed foobar PID: $managedProcessId"
    $stabilityDeadline = [DateTime]::UtcNow.AddSeconds(8)
    do {
        if ($desktopProcess.HasExited) {
            throw "Phoobarium desktop host exited during live acceptance (exit code $($desktopProcess.ExitCode)); inspect $desktopStderr."
        }
        if (-not (Get-Process -Id $managedProcessId -ErrorAction SilentlyContinue)) {
            # Leave enough time for BackendManager's one-second first recovery
            # attempt to become observable. Immediate cleanup used to erase the
            # only evidence that distinguished a clean exit from a PID handoff
            # or an app-initiated restart.
            Start-Sleep -Milliseconds 1500
            $replacementInstances = @(
                Get-CimInstance Win32_Process -Filter "Name = 'foobar2000.exe'" -ErrorAction SilentlyContinue |
                    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($testRoot, [System.StringComparison]::OrdinalIgnoreCase) }
            )
            $replacementProcessIds = @($replacementInstances | ForEach-Object { $_.ProcessId })
            $replacementSummary = if ($replacementProcessIds.Count -eq 0) {
                "none"
            } else {
                $replacementProcessIds -join ","
            }
            throw "Managed foobar PID $managedProcessId exited or restarted during the hidden-window stability check while the desktop host remained alive; same-path PIDs after the recovery window: $replacementSummary."
        }
        $visibleBackendWindows = @(
            [PhoobariumLiveWindowProbe]::VisibleForProcess($managedProcessId)
        )
        if ($visibleBackendWindows.Count -ne 0) {
            $windowTitles = ($visibleBackendWindows | ForEach-Object {
                if ($_.Title) { $_.Title } else { "<untitled>" }
            }) -join ", "
            throw "Managed foobar created visible top-level windows after handshake: $windowTitles"
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $stabilityDeadline)
    $passed = $true
    Write-Host "Live Bridge acceptance passed: managed private process + handshake + player state + writable Advanced, Fading, and Networking settings + decoder inventory + Preferences catalog + no visible top-level windows."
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
    $env:PHOOBARIUM_TEST_ISOLATED = $previousIsolatedTest
    $env:PHOOBARIUM_LIVE_SETTINGS_ROUNDTRIP = $previousSettingsRoundtrip

    if ($passed -and -not $KeepArtifacts) {
        foreach ($target in @($testLocalAppData)) {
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
