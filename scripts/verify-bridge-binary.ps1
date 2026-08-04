param(
    [Parameter(Mandatory = $true)]
    [string]$Path,
    [string]$ExpectedSha256 = ""
)

$ErrorActionPreference = "Stop"

$resolvedPath = (Resolve-Path -LiteralPath $Path).Path
$bytes = [System.IO.File]::ReadAllBytes($resolvedPath)
if ($bytes.Length -lt 64 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) {
    throw "Bridge binary is not a valid PE image: $resolvedPath"
}

$peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
if ($peOffset -lt 0 -or $peOffset + 6 -gt $bytes.Length -or
    $bytes[$peOffset] -ne 0x50 -or $bytes[$peOffset + 1] -ne 0x45 -or
    $bytes[$peOffset + 2] -ne 0 -or $bytes[$peOffset + 3] -ne 0) {
    throw "Bridge binary has an invalid PE header: $resolvedPath"
}

$machine = [BitConverter]::ToUInt16($bytes, $peOffset + 4)
if ($machine -ne 0x8664) {
    throw ("Bridge binary is not x64 (machine 0x{0:X4}): {1}" -f $machine, $resolvedPath)
}

$ascii = [System.Text.Encoding]::ASCII.GetString($bytes)
$unicode = [System.Text.Encoding]::Unicode.GetString($bytes)
function Test-BridgeMarker([string]$Marker) {
    return $ascii.Contains($Marker) -or $unicode.Contains($Marker)
}

foreach ($requiredMarker in @(
    "foo_phoobarium_bridge.dll",
    "Phoobarium Bridge",
    "PHOOBARIUM_BACKEND_INSTANCE_ID"
)) {
    if (-not (Test-BridgeMarker $requiredMarker)) {
        throw "Bridge binary is missing required identity marker '$requiredMarker': $resolvedPath"
    }
}

foreach ($forbiddenMarker in @(
    "foo_foobaka_bridge.dll",
    "FOOBAKA_BACKEND_INSTANCE_ID"
)) {
    if (Test-BridgeMarker $forbiddenMarker) {
        throw "Bridge binary still contains legacy runtime marker '$forbiddenMarker': $resolvedPath"
    }
}

$sha256Provider = [System.Security.Cryptography.SHA256]::Create()
try {
    $sha256 = [BitConverter]::ToString($sha256Provider.ComputeHash($bytes)).Replace("-", "")
} finally {
    $sha256Provider.Dispose()
}
if ($ExpectedSha256 -and $sha256 -ne $ExpectedSha256.ToUpperInvariant()) {
    throw "Bridge binary SHA-256 mismatch for $resolvedPath (expected $ExpectedSha256, got $sha256)"
}

Write-Host "Bridge binary verified: $resolvedPath ($sha256)"
