# Phoobarium

Phoobarium is a Windows x64 media player built with Tauri 2 and React.
Phoobarium owns the media library, playlists, queue, search index, artwork cache,
and lyrics. A private portable foobar2000 process is managed as a hidden
playback/DSP/output backend; it is not the product UI or the library source of
truth.

The private backend lives at:

```text
%LOCALAPPDATA%\Foobaka\backend\foobar2000
```

Phoobarium does not bundle foobar2000. With explicit confirmation it downloads the
official, pinned x64 stable installer, verifies its origin, SHA-256,
Authenticode signature, version, and architecture, then runs it silently into
the managed directory and enables Portable mode automatically.

## Development

Prerequisites:

- Node.js 22 and pnpm 11
- Rust stable with `x86_64-pc-windows-msvc`
- Visual Studio C++ workload, Windows SDK, CMake, and WebView2 Runtime

```powershell
pnpm install
pnpm dev
pnpm tauri dev
```

The browser build uses deterministic fixtures. Production Tauri builds never
seed demo tracks, playlists, queue entries, or a current track.

Useful verification commands:

```powershell
pnpm check
pnpm check:bridge
pnpm build:bridge-sdk
pnpm test:e2e
pnpm test:visual
pnpm test:bridge-live
pnpm package:nsis
```

`test:bridge-live` copies the existing `E:\foobaka` portable installation into
an ignored temporary managed-backend directory, installs the just-built Bridge,
and verifies an isolated v2 handshake plus canonical player state. It does not
modify the source installation.

## Runtime model

- `src/` — React UI, Glass Reservoir visuals, virtualized library, lyrics,
  queue, and backend/library/migration controls.
- `src-tauri/` — managed backend lifecycle, authenticated IPC, SQLite/FTS5,
  scanning and monitoring, migration staging, artwork and lyrics cache.
- `bridge/` — C++20 foobar2000 SDK component and standalone protocol tests.
- `docs/` — architecture, protocol, test matrix, legacy baseline, and asset
  notes.

Phoobarium closes to the tray. An explicit Quit first requests `/exit`, waits up to
five seconds, and may terminate only the private process it started. The native
foobar window is hidden in normal use and opened only for backend preferences
or repair.

## Legacy migration

The first-run migration imports media roots, path/subsong identities, and
playlist order from an existing foobar2000 installation. Import is staged and
committed atomically; cancellation or failure leaves both databases unchanged.
The source foobar installation is restored after a temporary Bridge session and
is never kept in sync afterward.

foobar2000 itself is governed by its
[official license](https://www.foobar2000.org/license). Public releases must
also replace or clear the private-use status of `BG.png`.
