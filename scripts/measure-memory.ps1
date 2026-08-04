# Phoobarium memory sampler (v2).
# Records working set AND commit (private bytes) per process group:
#   webview  - msedgewebview2.exe instances bound to this app's user-data folder
#   host     - the Phoobarium executable itself
#   backend  - direct child processes of the host (managed foobar2000 + bridge)
# Commit matters because EmptyWorkingSet only moves the working-set column;
# a real release shows up in the commit columns too.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/measure-memory.ps1                 # one snapshot
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/measure-memory.ps1 -Samples 36     # 6 min at 10 s
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/measure-memory.ps1 -Label baseline
param(
    [int]$IntervalSeconds = 10,
    [int]$Samples = 1,
    [string]$OutputCsv = ".tmp/memory-samples.csv",
    [string]$Label = "sample"
)

$marker = "phoobarium"
# The Cargo package name remains foobaka-next until the explicit rename decision;
# keep the debug sampler compatible while installed builds use the new marker.
$legacyMarker = "foobaka-next"
$hostPattern = '^(phoobarium|foobaka-next)'

function Get-GroupMemory {
    param([int[]]$HostPids)
    $webviews = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and
            ($_.CommandLine.ToLower().Contains($marker) -or $_.CommandLine.ToLower().Contains($legacyMarker))
        }
    $webviewPids = @($webviews | ForEach-Object { $_.ProcessId })

    $group = @{
        WebviewCount  = 0; WebviewWS = 0L; WebviewCommit = 0L
        HostWS        = 0L; HostCommit = 0L
        BackendWS     = 0L; BackendCommit = 0L
    }

    foreach ($proc in $webviews) {
        $p = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
        if ($p) {
            $group.WebviewCount += 1
            $group.WebviewWS += $p.WorkingSet64
            $group.WebviewCommit += $p.PrivateMemorySize64
        }
    }

    $hostProcs = @()
    foreach ($hostPid in $HostPids) {
        $p = Get-Process -Id $hostPid -ErrorAction SilentlyContinue
        if ($p) {
            $hostProcs += $p
            $group.HostWS += $p.WorkingSet64
            $group.HostCommit += $p.PrivateMemorySize64
        }
    }

    if ($HostPids.Count -gt 0) {
        $children = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $HostPids -contains $_.ParentProcessId -and $webviewPids -notcontains $_.ProcessId }
        foreach ($child in $children) {
            $p = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
            if ($p) {
                $group.BackendWS += $p.WorkingSet64
                $group.BackendCommit += $p.PrivateMemorySize64
            }
        }
    }
    $group
}

$dir = Split-Path -Parent $OutputCsv
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$header = "timestamp,label,webviewCount,webviewWS_MB,webviewCommit_MB,hostWS_MB,hostCommit_MB,backendWS_MB,backendCommit_MB,totalWS_MB,totalCommit_MB"
if (-not (Test-Path $OutputCsv)) { $header | Out-File -Encoding utf8 $OutputCsv }

for ($i = 0; $i -lt $Samples; $i++) {
    $hostPids = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -match $hostPattern } |
        ForEach-Object { $_.Id })
    $g = Get-GroupMemory -HostPids $hostPids
    $totalWS = $g.WebviewWS + $g.HostWS + $g.BackendWS
    $totalCommit = $g.WebviewCommit + $g.HostCommit + $g.BackendCommit
    $row = "{0},{1},{2},{3},{4},{5},{6},{7},{8},{9},{10}" -f `
        (Get-Date -Format "yyyy-MM-ddTHH:mm:ssK"), $Label, `
        $g.WebviewCount, [math]::Round($g.WebviewWS / 1MB, 1), [math]::Round($g.WebviewCommit / 1MB, 1), `
        [math]::Round($g.HostWS / 1MB, 1), [math]::Round($g.HostCommit / 1MB, 1), `
        [math]::Round($g.BackendWS / 1MB, 1), [math]::Round($g.BackendCommit / 1MB, 1), `
        [math]::Round($totalWS / 1MB, 1), [math]::Round($totalCommit / 1MB, 1)
    $row | Out-File -Encoding utf8 -Append $OutputCsv
    $row
    if ($i -lt $Samples - 1) { Start-Sleep -Seconds $IntervalSeconds }
}
