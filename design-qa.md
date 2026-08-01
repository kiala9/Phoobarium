# Design QA — 首页实时频谱

- Source visual truth: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/01-bipolar-spectrum-white.png`
- Implementation screenshot: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/implementation-1620x968-final.png`
- Full-view comparison: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/qa-comparison-final.png`
- Focused hero comparison: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/qa-hero-focus-final.png`
- Progress CSS truth: Git baseline `a0d4cb0:src/App.css` (`.range` rules)
- Rest-state screenshot: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/progress-original-restored-rest.png`
- Interaction-state screenshot: `docs/design-redesign/2026-08-02-realtime-spectrum-selected/progress-original-restored-interaction.png`
- Viewport: 1620 × 968 CSS px, dark theme, 首页, playing state
- Density normalization: source 1619 × 972 px; implementation 1620 × 968 px at browser DPR 1.75. The full comparison scales the source horizontally by 1 px only. The focused comparison uses matching 1620 × 210 px hero strips.
- State note: the source uses the `Blue Zenith` artwork/content while browser preview uses deterministic local mock content. The compared target is the hero composition, spectrum treatment, title allocation, timing position, and progress geometry; existing artwork/data differences are not implementation drift.

## Findings

No actionable P0/P1/P2 differences remain.

- Typography: existing Foobaka type tokens, title size, weight, and hierarchy remain unchanged. The title owns a fixed 320 px maximum column, stays on one line, uses ellipsis, and exposes the full string through `title`.
- Spacing and layout rhythm: the existing ~197 px hero height and cover sizing were preserved. Final measured spectrum size is 475.7 × 93.7 px with a 43.9 px gap from metadata. The progress rail still ends at the hero's right edge; only the duration label is independently centered at exactly 50% of the rail.
- Progress style: restored from the actual pre-restyle Git CSS instead of continuing visual guesses: 3 px full-width rail and 9 px thumb, hidden at rest and visible only on hover/focus. The Hero-scoped rules preserve this appearance even though the bottom-player range uses newer global styling. A user-lock comment and regression assertions protect the contract.
- Colors and visual tokens: the spectrum is neutral white with restrained opacity/glow. No blue-purple fill, card, axis, or secondary accent was introduced; existing playback colors were not redesigned.
- Image quality and asset fidelity: the approved visual form is rendered as DPR-aware Canvas bars driven by FFT data, not CSS/div art. Existing shell background and cover rendering were left intact.
- Copy/content: existing labels and metadata copy remain unchanged. The canvas has the accessible label `实时音频频谱`.
- Responsiveness: at 1180 px desktop width the rail still reaches the frame edge, the spectrum remains 387.6 px wide, the metadata/spectrum gap remains 30 px, and no horizontal overflow is introduced.
- Interaction/health: hero pause → play → pause state was exercised successfully. Browser console contained zero warnings or errors.

## Comparison history

1. Pass 1 — `implementation-1620x968-pass1.png`
   - P2: the mock spectrum was nearly full-height and visually saturated, so it read as a solid decorative fence rather than the restrained selected design.
   - Fix: replaced hard gain compression with bounded amplitude mapping and retained attack/release smoothing.
2. Pass 2/3 — `implementation-1620x968-pass2.png`, `implementation-1620x968-pass3.png`
   - P2: the spectrum was still narrower and less dense than the selected source.
   - Fix: widened the spectrum by fixing metadata at 320 px, raised the canvas to 94 px, kept the 44 px separation, and increased the log-spaced bank to 64 bars with adaptive gain.
3. Final — `implementation-1620x968-final.png`
   - Post-fix evidence: the focused comparison shows the same white, centered bipolar language at the intended density and scale while preserving the explicitly requested extra title space. No P0/P1/P2 issue remains.
4. Progress correction — `progress-original-restored-rest.png`, `progress-original-restored-interaction.png`
   - P1: several attempted reconstructions changed the original Hero thumb into hidden, always-visible circular, and horizontal-glow variants.
   - Fix: discarded those guesses and restored the exact pre-restyle Hero range declarations from Git baseline `a0d4cb0`: 3 px rail, 9 px thumb, opacity `0` at rest and `1` only on hover/focus. Only the already-approved full-width geometry and duration anchor at 50% remain changed.
   - Post-fix evidence: runtime measurements report a 3 px input height, 17 px meter top spacing, full-width rail, and duration center ratio `0.5`.

## Implementation checklist

- [x] Real foobar FFT data path reaches the React canvas.
- [x] Production unavailability renders an empty frame, never fake audio.
- [x] Browser-only mock remains deterministic for visual preview.
- [x] Long title truncation does not move the spectrum.
- [x] Duration is independently centered at 50% of the full-width progress rail.
- [x] The pre-restyle Hero range is restored exactly and locked against borrowing bottom-player styles or further visual reconstruction.
- [x] 1620 px target and 1180 px desktop breakpoint verified.
- [x] Browser console checked.

final result: passed
