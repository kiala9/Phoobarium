param(
    [ValidateSet("active", "overnight")]
    [string]$Mode = "active",
    [ValidateSet("visible", "tray")]
    [string]$ExpectedState,
    [int]$DurationMinutes = 0,
    [int]$IntervalSeconds = 10,
    [string]$OutputDirectory = ".tmp/soak",
    [switch]$AllowNoProcess
)

$ErrorActionPreference = "Stop"
if ($DurationMinutes -le 0) {
    $DurationMinutes = if ($Mode -eq "active") { 120 } else { 480 }
}
$acceptanceDurationMinutes = if ($Mode -eq "active") { 120 } else { 480 }
$diagnosticOnly = $AllowNoProcess -or $DurationMinutes -lt $acceptanceDurationMinutes
if (-not $ExpectedState) {
    $ExpectedState = if ($Mode -eq "active") { "visible" } else { "tray" }
}
if ($IntervalSeconds -lt 5) { throw "IntervalSeconds must be at least 5." }

$resolvedOutput = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $OutputDirectory))
New-Item -ItemType Directory -Path $resolvedOutput -Force | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$csv = Join-Path $resolvedOutput "$Mode-$stamp.csv"
$reportPath = Join-Path $resolvedOutput "$Mode-$stamp.summary.json"
$samples = [math]::Ceiling(($DurationMinutes * 60) / $IntervalSeconds)
$logRoot = Join-Path $env:LOCALAPPDATA "Foobaka\logs"
$hostPattern = '^(phoobarium|foobaka-next)'
$knownBackendPids = [System.Collections.Generic.HashSet[int]]::new()
$rows = [System.Collections.Generic.List[object]]::new()

Write-Host "Phoobarium $Mode soak: $DurationMinutes minutes, $samples samples, expected state $ExpectedState."
Write-Host "Keep the production build in the intended visible/tray state and perform the manual matrix while this sampler runs."
if ($diagnosticOnly) {
    Write-Warning "This shortened/AllowNoProcess run validates the sampler only and is not acceptance evidence."
}

for ($index = 0; $index -lt $samples; $index++) {
    $hosts = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match $hostPattern })
    if ($hosts.Count -eq 0 -and -not $AllowNoProcess) {
        throw "No Phoobarium production process is running. Start the installed/release build before the soak."
    }
    $hostPids = @($hosts | ForEach-Object { $_.Id })
    $processRows = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $descendantIds = [System.Collections.Generic.HashSet[int]]::new()
    $frontier = [System.Collections.Generic.Queue[int]]::new()
    foreach ($hostPid in $hostPids) { $frontier.Enqueue([int]$hostPid) }
    while ($frontier.Count -gt 0) {
        $parentPid = $frontier.Dequeue()
        foreach ($child in $processRows | Where-Object { $_.ParentProcessId -eq $parentPid }) {
            if ($descendantIds.Add([int]$child.ProcessId)) {
                $frontier.Enqueue([int]$child.ProcessId)
            }
        }
    }
    $descendantRows = @($processRows | Where-Object { $descendantIds.Contains([int]$_.ProcessId) })
    $descendants = @($descendantRows | ForEach-Object {
        Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    } | Where-Object { $_ })
    $webviews = @($descendantRows | Where-Object { $_.Name -eq "msedgewebview2.exe" } | ForEach-Object {
        Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    } | Where-Object { $_ })
    $backends = @($descendantRows | Where-Object { $_.Name -eq "foobar2000.exe" } | ForEach-Object {
        [void]$knownBackendPids.Add([int]$_.ProcessId)
        Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    } | Where-Object { $_ })

    $all = @($hosts) + @($descendants)
    $totalWs = ($all | Measure-Object WorkingSet64 -Sum).Sum
    $totalCommit = ($all | Measure-Object PrivateMemorySize64 -Sum).Sum
    $handles = ($all | Measure-Object HandleCount -Sum).Sum
    $threads = ($all | ForEach-Object { $_.Threads.Count } | Measure-Object -Sum).Sum
    $operational = Join-Path $logRoot "operational.log"
    $operationalBytes = if (Test-Path -LiteralPath $operational) { (Get-Item -LiteralPath $operational).Length } else { 0 }
    $bridgeLog = Join-Path $env:LOCALAPPDATA "Foobaka\run\bridge.log"
    $bridgeLogBytes = if (Test-Path -LiteralPath $bridgeLog) { (Get-Item -LiteralPath $bridgeLog).Length } else { 0 }
    $allLogBytes = if (Test-Path -LiteralPath $logRoot) {
        (Get-ChildItem -LiteralPath $logRoot -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
    } else { 0 }
    $row = [pscustomobject]@{
        timestamp = (Get-Date).ToString("o")
        mode = $Mode
        hostCount = $hosts.Count
        webviewCount = $webviews.Count
        backendCount = $backends.Count
        totalWS_MB = [math]::Round($totalWs / 1MB, 1)
        totalCommit_MB = [math]::Round($totalCommit / 1MB, 1)
        handles = [int64]$handles
        threads = [int64]$threads
        operationalLogBytes = [int64]$operationalBytes
        bridgeLogBytes = [int64]$bridgeLogBytes
        allLogBytes = [int64]$allLogBytes
    }
    $rows.Add($row)
    $row | Export-Csv -LiteralPath $csv -NoTypeInformation -Append -Encoding utf8
    Write-Host ("[{0}/{1}] WS={2} MiB handles={3} threads={4}" -f ($index + 1), $samples, $row.totalWS_MB, $row.handles, $row.threads)
    if ($index + 1 -lt $samples) { Start-Sleep -Seconds $IntervalSeconds }
}

$first = $rows[0]
$last = $rows[$rows.Count - 1]
$peakWs = ($rows | Measure-Object totalWS_MB -Maximum).Maximum
$minWs = ($rows | Measure-Object totalWS_MB -Minimum).Minimum
$growthPercent = if ($first.totalWS_MB -gt 0) {
    [math]::Round((($last.totalWS_MB - $first.totalWS_MB) / $first.totalWS_MB) * 100, 1)
} else { 0 }
$handleGrowth = $last.handles - $first.handles
$threadGrowth = $last.threads - $first.threads
$memoryLimit = if ($ExpectedState -eq "visible") { 400 } else { 200 }
$failures = [System.Collections.Generic.List[string]]::new()
if ($peakWs -gt $memoryLimit) { $failures.Add("Peak working set $peakWs MiB exceeds $memoryLimit MiB for $Mode mode.") }
if ($growthPercent -gt 20) { $failures.Add("Working-set growth $growthPercent% exceeds 20%.") }
if ($handleGrowth -gt 50) { $failures.Add("Handle growth $handleGrowth exceeds the bounded allowance of 50.") }
if ($threadGrowth -gt 20) { $failures.Add("Thread growth $threadGrowth exceeds the bounded allowance of 20.") }
if (($rows | Measure-Object operationalLogBytes -Maximum).Maximum -gt 2MB) {
    $failures.Add("operational.log exceeded 2 MiB instead of rotating.")
}
if (($rows | Measure-Object bridgeLogBytes -Maximum).Maximum -gt 256KB) {
    $failures.Add("run/bridge.log exceeded its 256 KiB transient diagnostic limit.")
}
if ($knownBackendPids.Count -gt 6) {
    $failures.Add("Observed $($knownBackendPids.Count) backend PIDs; reconnect/restart growth is not bounded.")
}

$summary = [ordered]@{
    mode = $Mode
    expectedState = $ExpectedState
    startedAt = $first.timestamp
    finishedAt = $last.timestamp
    durationMinutes = $DurationMinutes
    samples = $rows.Count
    peakWorkingSetMiB = $peakWs
    minimumWorkingSetMiB = $minWs
    growthPercent = $growthPercent
    handleGrowth = $handleGrowth
    threadGrowth = $threadGrowth
    backendPids = @($knownBackendPids)
    automatedPass = ($failures.Count -eq 0)
    acceptanceEligible = (-not $diagnosticOnly -and $failures.Count -eq 0)
    diagnosticOnly = $diagnosticOnly
    failures = @($failures)
    manualEvidenceRequired = @(
        "No crash, freeze, duplicate tracks, state drift, or reconnect loop",
        "Queue/current track/Continue Playing/settings converged after 1/2/5 second backend recovery",
        "Every observed backend PID change was an intentional recovery or a single bounded supervisor retry",
        "Tray, minimize, show/hide, media keys, rapid track/seek, scan mutations, and Windows sleep recovery",
        "E:\\foobaka files, configuration, timestamps, and plugin directory remained unchanged"
    )
    csv = $csv
}
$summary | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding utf8
Write-Host "Summary: $reportPath"
if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ }
    exit 1
}
exit 0
