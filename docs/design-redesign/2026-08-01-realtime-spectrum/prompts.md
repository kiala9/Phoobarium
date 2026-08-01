# ImageGen prompt set

Mode: built-in `image_gen`

## Shared prompt

```text
Use case: ui-mockup
Asset type: high-fidelity implementation prototype for the Foobaka Next Windows desktop music player
Input images: Image 1 is the edit target and absolute visual baseline. Image 2 is a supporting layout reference only for the idea and approximate placement of a compact audio spectrum; do not copy Image 2's content or revert Image 1's current design.
Primary request: edit only the empty area in the Image 1 “正在播放” hero, to the right of the Blue Zenith metadata and before the background character, adding a genuine real-time frequency spectrum snapshot.
Semantic requirement: this is a live frequency analyzer, not a whole-track waveform and not a left-to-right progress visualization. Energy appears across the full band width, with independently varying low, mid, and high frequency bars. Do not show a contiguous colored prefix followed by an unplayed gray suffix.
Exact text to retain verbatim: “Foobaka / 首页”, “Blue Zenith”, “xi”, “Parousia”, “3:24 / 4:20”.
Invariants: preserve Image 1's full composition and aspect ratio; preserve all window chrome, title bar, search, sidebar, icons, album art, typography, labels, background anime character, content rows, separators, bottom player dock, progress slider, spacing, and colors. Change only the now-playing spectrum area. Remove only the redundant faint hero “播放进度” label and its long faint hero progress line if they conflict with the spectrum; keep the bottom dock progress bar unchanged. No extra panels, cards, labels, controls, logos, watermark, or decorative copy. Realistic shippable product UI, not concept art.
```

## Variant A — Compact Bars

```text
Place one horizontal bank of 24 very slim vertical bars in the upper-right half of the now-playing hero, optically aligned with the track controls and the existing “3:24 / 4:20” time. Use restrained cool violet-to-electric-blue bars with varied heights across the entire spectrum, subtle opacity falloff, tiny rounded ends, and almost no glow. No container or border. Keep the time immediately to the right. Calm, editorial, minimal, and visibly a live full-width spectrum.
```

## Variant B — Bipolar Spectrum

```text
Place 28 fine vertical frequency bars around a quiet horizontal centerline, extending both upward and downward with independent amplitudes across the full width. Use a restrained lavender/cobalt gradient matching the bottom progress accent, with gentle temporal smoothing implied by a few low-opacity ghost bars. No card, no border, no filled area. Keep “3:24 / 4:20” to the right. Sophisticated, airy, and more visibly dynamic than Variant A.
```

## Variant C — Peak-hold Analyzer

```text
Place 20 logarithmically spaced vertical bands across the available right-side hero space. Each band has a dim base column, a bright current level, and a tiny subtle peak-hold cap; amplitudes vary independently across low, mid, and high bands. Use violet-blue levels with restrained cyan highlights and no neon bloom. Add only an extremely faint one-pixel baseline, not a surrounding card. Keep “3:24 / 4:20” to the right. Give it the precision of a desktop audio tool while remaining elegant and consistent with Foobaka's editorial UI.
```
