# ImageGen prompt set — realtime spectrum v2

Mode: built-in `image_gen`

## Shared prompt

```text
Use case: ui-mockup
Asset type: high-fidelity implementation prototype for the Foobaka Next Windows desktop music player
Input images: Image 1 is the edit target and absolute current-product baseline. Image 2 is a supporting reference only for the general idea of thin spectrum bars; do not inherit Image 2's blue-purple palette, altered text, scaling, or layout.
Primary request: add a genuine real-time frequency spectrum to the empty upper-right portion of Image 1's “正在播放” hero, to the right of the Blue Zenith cover/metadata/control block and above the existing hero playback-progress row.
Layout: preserve the left cover and metadata block exactly. Leave a clearly visible 80–96 px horizontal breathing gap after the left metadata/control block before the first spectrum bar. Make the spectrum approximately 500–580 px wide and 92–118 px tall, entirely before the background character's face and bouquet.
Progress requirement: retain “播放进度”, “3:24 / 4:20”, and the seek track beneath the spectrum. The filled progress proportion must accurately match 3:24 out of 4:20, approximately 78%; do not shorten the functional track relative to the line drawn.
Spectrum semantics: live frequency analyzer, not a whole-track waveform, not left-to-right progress, and not random decorative bars. Low, mid, and high amplitudes vary independently across the full width.
Exact text to retain verbatim: “Foobaka / 首页”, “Blue Zenith”, “xi”, “Parousia”, “播放进度”, “3:24 / 4:20”.
Invariants: preserve the rest of Image 1. No extra panel, glass card, border, legend, label, axis, logo, watermark, or decorative copy. The spectrum must be directly implementable in Canvas/SVG.
```

## V2-A — Cover-reactive Aurora

```text
Use 24–28 slim rounded bars. Derive the active palette from the Parousia cover: porcelain white, pale glacier cyan, sea-glass teal, and sparse ember-orange peak accents. Quiet bands are muted graphite. Distribute color by instantaneous energy rather than one continuous rainbow. Use only a tiny restrained glow.
```

## V2-B — Frequency Heat-map

```text
Use 28–32 fine logarithmic bars. Encode frequency regions with coral-orange and amber lows, acid chartreuse/yellow-green mids, and aqua/ice-cyan highs. Use dim neutral inactive stems and small warm-white peak caps. Keep saturation inside the bars with no neon fog.
```

## V2-C — Copper × Mint Peak-hold

```text
Use 20–24 slightly thicker professional analyzer bars. Current levels are warm copper, pale gold, and soft ivory; each bar has a small mint-green or turquoise peak-hold cap. Quiet levels recede into smoke-gray. Add only a subtle one-pixel baseline, no card. Premium studio-meter character, calm enough for an editorial home screen.
```
