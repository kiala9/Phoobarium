param(
    [string]$InstallerPath = "",
    [switch]$Confirmed
)

$ErrorActionPreference = "Stop"
if (-not $Confirmed) {
    throw "NSIS smoke installs and uninstalls a disposable local copy. Re-run with -Confirmed."
}

$repositoryRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repositoryRoot

if (-not $InstallerPath) {
    $candidate = Get-ChildItem -Path "src-tauri/target/release/bundle/nsis" -Filter "*.exe" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $candidate) { throw "No NSIS installer found. Run pnpm package:nsis first." }
    $InstallerPath = $candidate.FullName
}
$resolvedInstaller = [System.IO.Path]::GetFullPath($InstallerPath)
if (-not (Test-Path -LiteralPath $resolvedInstaller -PathType Leaf)) { throw "Installer not found: $resolvedInstaller" }

function Get-Sha256Hex([string]$Path) {
    $provider = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        return [BitConverter]::ToString($provider.ComputeHash($bytes)).Replace("-", "")
    } finally {
        $provider.Dispose()
    }
}

function Get-HkcuDefaultValue([string]$RelativeKey) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($RelativeKey)
    if (-not $key) { return $null }
    try { return $key.GetValue("") } finally { $key.Dispose() }
}

function Set-HkcuDefaultValue([string]$RelativeKey, $Value) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($RelativeKey)
    try {
        if ($null -eq $Value) {
            $key.DeleteValue("", $false)
        } else {
            $key.SetValue("", [string]$Value)
        }
    } finally { $key.Dispose() }
}

function Remove-HkcuKeyIfPresent([string]$RelativeKey) {
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($RelativeKey, $false)
}

$locationKey = "Software\foobaka\Phoobarium"
$uninstKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\Phoobarium"
$savedLocation = Get-HkcuDefaultValue $locationKey
$savedUninst = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($uninstKey)
$hadUninst = $null -ne $savedUninst
if ($savedUninst) { $savedUninst.Dispose() }

$smokeRoot = Join-Path $env:LOCALAPPDATA ("Phoobarium-Nsis-Smoke-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $smokeRoot -Force | Out-Null
try {
    $install = Start-Process -FilePath $resolvedInstaller -ArgumentList @("/S", "/D=$smokeRoot") -Wait -PassThru -WindowStyle Hidden
    if ($install.ExitCode -ne 0) { throw "NSIS installer exited with $($install.ExitCode)." }
    $application = Get-ChildItem -LiteralPath $smokeRoot -Filter "*.exe" -File |
        Where-Object { $_.Name -notmatch 'unins' } | Select-Object -First 1
    if (-not $application) { throw "Installed application executable was not found in $smokeRoot." }
    $uninstaller = Get-ChildItem -LiteralPath $smokeRoot -Filter "unins*.exe" -File | Select-Object -First 1
    if (-not $uninstaller) { throw "NSIS uninstaller was not created." }
    $version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($application.FullName)
    if (-not $version.ProductName -or $version.ProductName -notmatch "Phoobarium") {
        throw "Installed executable metadata does not identify Phoobarium."
    }
    $applicationBytes = [System.IO.File]::ReadAllBytes($application.FullName)
    $applicationAscii = [System.Text.Encoding]::ASCII.GetString($applicationBytes)
    if (-not $applicationAscii.Contains("reset transient Bridge diagnostic at desktop startup")) {
        throw "Installed executable does not contain the current transient-log startup guard."
    }
    $installedBridge = Get-ChildItem -LiteralPath $smokeRoot -Recurse -Filter "foo_phoobarium_bridge.dll" -File |
        Select-Object -First 1
    if (-not $installedBridge) { throw "Installed Bridge resource was not found." }
    $sourceBridge = [System.IO.Path]::GetFullPath("src-tauri/resources/bridge/foo_phoobarium_bridge.dll")
    if ((Get-Sha256Hex $installedBridge.FullName) -ne (Get-Sha256Hex $sourceBridge)) {
        throw "Installed Bridge resource does not match the verified build resource."
    }
    Write-Host "NSIS install smoke passed: $($application.FullName) $($version.ProductVersion)"
    $uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList @("/S", "_?=$smokeRoot") -Wait -PassThru -WindowStyle Hidden
    if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstaller exited with $($uninstall.ExitCode)." }
    if (Test-Path -LiteralPath $application.FullName -PathType Leaf) {
        throw "NSIS uninstall completed but the installed application still exists."
    }
} finally {
    if (Test-Path -LiteralPath $smokeRoot) {
        $resolvedRoot = [System.IO.Path]::GetFullPath($smokeRoot)
        $localRoot = [System.IO.Path]::GetFullPath($env:LOCALAPPDATA)
        if ($resolvedRoot.StartsWith($localRoot, [System.StringComparison]::OrdinalIgnoreCase) -and
            (Split-Path -Leaf $resolvedRoot) -like "Phoobarium-Nsis-Smoke-*") {
            Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $restoredLocation = $savedLocation
    if ([string]$restoredLocation -like "*Phoobarium-Nsis-Smoke-*") {
        $restoredLocation = $null
    }
    if ($null -ne $restoredLocation -and "$restoredLocation" -ne "") {
        Set-HkcuDefaultValue $locationKey $restoredLocation
    } else {
        $current = Get-HkcuDefaultValue $locationKey
        if ([string]$current -like "*Phoobarium-Nsis-Smoke-*") {
            Set-HkcuDefaultValue $locationKey $null
        }
        if (-not $savedLocation) {
            $remaining = Get-HkcuDefaultValue $locationKey
            $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($locationKey)
            $valueCount = 0
            if ($key) {
                $valueCount = $key.ValueCount
                $key.Dispose()
            }
            if (-not $remaining -and $valueCount -le 1) {
                Remove-HkcuKeyIfPresent $locationKey
            }
        }
    }

    if (-not $hadUninst) {
        Remove-HkcuKeyIfPresent $uninstKey
    }
}
