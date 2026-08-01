# Foobaka Next — ImageGen UI Redesign v1

Date: 2026-07-31

Figma: https://www.figma.com/design/91k8KWtumH4i9S2h3WOJ0Y

Figma page: `02 · Redesign / ImageGen v1`

These four images are visual targets, not implementation screenshots. After
direction approval, the selected layouts should be rebuilt as editable Figma
components and then implemented in React/Tauri.

## Screens

- `01-library-home.png` — compact Windows-native media-library home
- `02-now-playing-lyrics.png` — immersive now-playing view with one continuous
  background and a 440 px lyric glass pane
- `03-audio-engine.png` — in-app adaptation of the core foobar output, DSP,
  ReplayGain, playback, and component entry points
- `04-library-migration.png` — Foobaka-owned library roots, scanning, one-time
  migration, and private-backend health

## Visual contract

- Windows 11 window semantics; no macOS traffic lights.
- 208 px navigation rail and 76 px persistent player dock.
- Editorial rows and separators are the default structure; avoid card soup,
  oversized greeting heroes, fake vinyl, floating KPI pills, and generic
  magenta gradients.
- Glass is reserved for the application shell, player dock, and lyric pane.
- The anime artwork is one global background. The lyric transition must never
  duplicate the character or create a hard reveal strip.
- Cover-derived color behaves as a restrained liquid light field, not a second
  opaque background.

## foobar adaptation contract

- `Output`, `DSP`, `ReplayGain`, and `Playback` are first-class Foobaka panels
  backed by future typed Bridge read/write capabilities.
- Third-party component-specific configuration falls back to
  `host.openPreferences`; Foobaka must not pretend to understand arbitrary
  component-owned settings.
- Media library, playlists, search, and queue remain Foobaka SQLite truth.
- The private foobar process remains hidden during normal use; native settings
  are shown only for an explicit settings or recovery action.

## Generation

Mode: built-in `image_gen`.

The production prompt set is recorded in `prompts.md`.
