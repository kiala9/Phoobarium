param(
    [string]$SourceSvg = "",
    [string]$LightSourceSvg = ""
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$iconDir = Join-Path $repoRoot "src-tauri\icons"

if ([string]::IsNullOrWhiteSpace($SourceSvg)) {
    $SourceSvg = Join-Path $iconDir "source\Fooboreal-icon-alt-vector-smooth.svg"
}
if ([string]::IsNullOrWhiteSpace($LightSourceSvg)) {
    $LightSourceSvg = Join-Path $iconDir "source\Fooboreal-icon-alt-vector-smooth-light.svg"
}

$SourceSvg = [System.IO.Path]::GetFullPath($SourceSvg)
$LightSourceSvg = [System.IO.Path]::GetFullPath($LightSourceSvg)
foreach ($svgPath in @($SourceSvg, $LightSourceSvg)) {
    if (-not (Test-Path -LiteralPath $svgPath -PathType Leaf)) {
        throw "Icon SVG was not found: $svgPath"
    }
}

$pnpm = (Get-Command pnpm -ErrorAction Stop).Source
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("phoobarium-icons-" + [guid]::NewGuid().ToString("N"))
$variantDir = Join-Path $tempRoot "variants"
$renderDir = Join-Path $tempRoot "rendered"
New-Item -ItemType Directory -Force -Path $variantDir, $renderDir | Out-Null

function Get-SvgNode {
    param(
        [System.Xml.XmlDocument]$Document,
        [string]$Id
    )

    $node = $Document.SelectSingleNode("//*[@id='$Id']")
    if ($null -eq $node) {
        throw "SVG layer or element '$Id' was not found."
    }
    return $node
}

function Set-SvgAttribute {
    param(
        [System.Xml.XmlElement]$Node,
        [string]$Name,
        [string]$Value
    )

    $Node.SetAttribute($Name, $Value)
}

function Remove-SvgAttribute {
    param(
        [System.Xml.XmlElement]$Node,
        [string]$Name
    )

    if ($Node.HasAttribute($Name)) {
        $Node.RemoveAttribute($Name)
    }
}

function Set-OpticalVariant {
    param(
        [ValidateSet("small", "medium", "large")]
        [string]$Variant,
        [string]$OutputPath,
        [string]$InputPath = $SourceSvg
    )

    $document = New-Object System.Xml.XmlDocument
    $document.PreserveWhitespace = $true
    $document.Load($InputPath)

    $root = $document.DocumentElement
    $viewBoxParts = @($root.GetAttribute("viewBox") -split "[,\s]+" | Where-Object { $_ -ne "" })
    if ($viewBoxParts.Count -ne 4) {
        throw "Icon SVG must have a four-value viewBox."
    }

    $invariant = [System.Globalization.CultureInfo]::InvariantCulture
    $viewBoxX = [double]::Parse($viewBoxParts[0], $invariant)
    $viewBoxY = [double]::Parse($viewBoxParts[1], $invariant)
    $viewBoxWidth = [double]::Parse($viewBoxParts[2], $invariant)
    $viewBoxHeight = [double]::Parse($viewBoxParts[3], $invariant)

    # Preserve square masters as authored. Legacy rectangular sources are
    # centered in a square viewBox without stretching their geometry.
    if ([Math]::Abs($viewBoxWidth - $viewBoxHeight) -gt 0.001) {
        $squareSize = [Math]::Max($viewBoxWidth, $viewBoxHeight)
        $squareX = $viewBoxX - (($squareSize - $viewBoxWidth) / 2)
        $squareY = $viewBoxY - (($squareSize - $viewBoxHeight) / 2)
        $squareSizeText = $squareSize.ToString("0.###", $invariant)
        Set-SvgAttribute $root "width" $squareSizeText
        Set-SvgAttribute $root "height" $squareSizeText
        Set-SvgAttribute $root "viewBox" ("{0} {1} {2} {2}" -f
            $squareX.ToString("0.###", $invariant),
            $squareY.ToString("0.###", $invariant),
            $squareSizeText)
    }

    $editorNotes = $document.SelectSingleNode("//*[@id='editor-notes']")
    if ($null -ne $editorNotes) {
        Set-SvgAttribute $editorNotes "display" "none"
    }

    if ($Variant -eq "large") {
        $document.Save($OutputPath)
        return
    }

    # Blur radii that look rich at 512 px become haze at taskbar sizes. The
    # optical masters keep the authored color gradients but use crisp marks.
    Set-SvgAttribute (Get-SvgNode $document "effects") "display" "none"
    Remove-SvgAttribute (Get-SvgNode $document "north-star") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "waveform") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-top-stroke") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-bottom-stroke") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-top-node") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-left-dots") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-bottom-dots") "filter"
    Remove-SvgAttribute (Get-SvgNode $document "orbit-bottom-bars") "filter"

    if ($Variant -eq "small") {
        Set-SvgAttribute (Get-SvgNode $document "tile-base") "stroke-width" "34"
        Set-SvgAttribute (Get-SvgNode $document "tile-inner-edge") "display" "none"

        Set-SvgAttribute (Get-SvgNode $document "orbit-top-stroke") "stroke-width" "34"
        Set-SvgAttribute (Get-SvgNode $document "orbit-bottom-stroke") "stroke-width" "34"
        Set-SvgAttribute (Get-SvgNode $document "orbit-left-dots") "display" "none"
        Set-SvgAttribute (Get-SvgNode $document "orbit-bottom-dots") "display" "none"
        Set-SvgAttribute (Get-SvgNode $document "orbit-bottom-bars") "display" "none"

        $nodeOuter = Get-SvgNode $document "circle41"
        $nodeInner = Get-SvgNode $document "circle42"
        Set-SvgAttribute $nodeOuter "r" "32"
        Set-SvgAttribute $nodeOuter "stroke-width" "7"
        Set-SvgAttribute $nodeInner "r" "19"

        # Enlarge the filled star while preserving its authored visual center.
        Set-SvgAttribute (Get-SvgNode $document "north-star") "transform" "matrix(1.2 0 0 1.2 -188.1 -178.7)"
        Set-SvgAttribute (Get-SvgNode $document "waveform-upper") "stroke-width" "34"
        Set-SvgAttribute (Get-SvgNode $document "waveform-lower") "stroke-width" "34"
        Set-SvgAttribute (Get-SvgNode $document "waveform-bars") "stroke-width" "38"

        # Lift the tile just enough to remain distinct on a dark Windows shell.
        Set-SvgAttribute (Get-SvgNode $document "stop7") "stop-color" "#173766"
        Set-SvgAttribute (Get-SvgNode $document "stop8") "stop-color" "#0d2348"
        Set-SvgAttribute (Get-SvgNode $document "stop9") "stop-color" "#081836"
    }
    else {
        Set-SvgAttribute (Get-SvgNode $document "tile-base") "stroke-width" "22"
        Set-SvgAttribute (Get-SvgNode $document "tile-inner-edge") "stroke-width" "5"
        Set-SvgAttribute (Get-SvgNode $document "tile-inner-edge") "stroke-opacity" "0.2"

        Set-SvgAttribute (Get-SvgNode $document "orbit-top-stroke") "stroke-width" "22"
        Set-SvgAttribute (Get-SvgNode $document "orbit-bottom-stroke") "stroke-width" "22"
        Set-SvgAttribute (Get-SvgNode $document "north-star") "transform" "matrix(1.1 0 0 1.1 -125.3 -118.1)"
        Set-SvgAttribute (Get-SvgNode $document "waveform-upper") "stroke-width" "22"
        Set-SvgAttribute (Get-SvgNode $document "waveform-lower") "stroke-width" "22"
        Set-SvgAttribute (Get-SvgNode $document "waveform-bars") "stroke-width" "25"

        foreach ($groupId in @("orbit-left-dots", "orbit-bottom-dots")) {
            $group = Get-SvgNode $document $groupId
            foreach ($circle in $group.SelectNodes(".//*[local-name()='circle']")) {
                $radius = [double]::Parse($circle.GetAttribute("r"), [System.Globalization.CultureInfo]::InvariantCulture)
                Set-SvgAttribute $circle "r" (($radius * 1.65).ToString("0.###", [System.Globalization.CultureInfo]::InvariantCulture))
            }
        }
    }

    $document.Save($OutputPath)
}

function Render-SvgSize {
    param(
        [string]$SvgPath,
        [int]$Size,
        [string]$Destination
    )

    $singleRenderDir = Join-Path $renderDir ("render-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $singleRenderDir | Out-Null

    & $pnpm tauri icon --output $singleRenderDir --png $Size $SvgPath | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri failed to render $Size px from $SvgPath"
    }

    $rendered = Join-Path $singleRenderDir ("${Size}x${Size}.png")
    if (-not (Test-Path -LiteralPath $rendered -PathType Leaf)) {
        throw "Expected rendered icon was not created: $rendered"
    }
    Copy-Item -LiteralPath $rendered -Destination $Destination -Force
}

function Write-PngIco {
    param(
        [array]$Images,
        [string]$Destination
    )

    $frames = foreach ($image in $Images) {
        [pscustomobject]@{
            Size = [int]$image.Size
            Bytes = [System.IO.File]::ReadAllBytes([string]$image.Path)
        }
    }

    $stream = New-Object System.IO.MemoryStream
    $writer = New-Object System.IO.BinaryWriter($stream)
    try {
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]$frames.Count)

        $offset = 6 + (16 * $frames.Count)
        foreach ($frame in $frames) {
            $dimension = if ($frame.Size -ge 256) { [byte]0 } else { [byte]$frame.Size }
            $writer.Write($dimension)
            $writer.Write($dimension)
            $writer.Write([byte]0)
            $writer.Write([byte]0)
            $writer.Write([uint16]1)
            $writer.Write([uint16]32)
            $writer.Write([uint32]$frame.Bytes.Length)
            $writer.Write([uint32]$offset)
            $offset += $frame.Bytes.Length
        }

        foreach ($frame in $frames) {
            $writer.Write($frame.Bytes)
        }
        $writer.Flush()
        [System.IO.File]::WriteAllBytes($Destination, $stream.ToArray())
    }
    finally {
        $writer.Dispose()
        $stream.Dispose()
    }
}

try {
    $largeSvg = Join-Path $variantDir "fooboreal-large.svg"
    $lightLargeSvg = Join-Path $variantDir "fooboreal-light-large.svg"
    Set-OpticalVariant "large" $largeSvg $SourceSvg
    Set-OpticalVariant "large" $lightLargeSvg $LightSourceSvg

    # Tauri decodes entries()[0] from icon.ico for the runtime window icon.
    # Keep the high-resolution frame first; Windows Shell can still select any
    # of the remaining size-specific frames from the same ICO resource.
    $icoFrames = @()
    foreach ($size in @(256, 128, 64, 48, 40, 32, 24, 20, 16)) {
        $path = Join-Path $renderDir "large-${size}.png"
        Render-SvgSize $largeSvg $size $path
        $icoFrames += @{ Size = $size; Path = $path }
    }

    # The Windows notification area uses a 28 px physical icon at 175% DPI.
    # Give the tray an exact-size raster instead of letting Explorer shrink the
    # 256 px default window icon a second time.
    Render-SvgSize $largeSvg 28 (Join-Path $iconDir "tray-icon-28.png")

    # Runtime light-theme alternatives. The executable and Explorer keep the
    # dark ICO as a stable fallback; the running window and tray switch these.
    Render-SvgSize $lightLargeSvg 256 (Join-Path $iconDir "window-icon-light-256.png")
    Render-SvgSize $lightLargeSvg 28 (Join-Path $iconDir "tray-icon-light-28.png")

    Copy-Item -LiteralPath (Join-Path $renderDir "large-32.png") -Destination (Join-Path $iconDir "32x32.png") -Force
    Copy-Item -LiteralPath (Join-Path $renderDir "large-64.png") -Destination (Join-Path $iconDir "64x64.png") -Force
    Copy-Item -LiteralPath (Join-Path $renderDir "large-128.png") -Destination (Join-Path $iconDir "128x128.png") -Force
    Copy-Item -LiteralPath (Join-Path $renderDir "large-256.png") -Destination (Join-Path $iconDir "128x128@2x.png") -Force

    foreach ($size in @(30, 44, 50, 71, 89)) {
        $destination = if ($size -eq 50) { Join-Path $iconDir "StoreLogo.png" } else { Join-Path $iconDir "Square${size}x${size}Logo.png" }
        Render-SvgSize $largeSvg $size $destination
    }

    Write-PngIco $icoFrames (Join-Path $iconDir "icon.ico")
    Write-Host "Phoobarium Windows icons rebuilt from $SourceSvg with light alternative $LightSourceSvg"
}
finally {
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
}
