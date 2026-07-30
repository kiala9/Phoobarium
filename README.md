# Foobaka Next

Foobaka Next is a Windows-first Tauri 2 interface for foobar2000. It keeps
foobar2000 as the playback engine and moves the daily media-library experience
into an independent, upgrade-tolerant desktop shell.

The checked-in application runs with a realistic local demo backend in a normal
browser. When built with Tauri it uses the Rust command layer and can connect to
the versioned `foo_foobaka_bridge` named-pipe protocol.

## Development

Prerequisites:

- Node.js 22 and pnpm 11
- Rust stable with the `x86_64-pc-windows-msvc` target
- Visual Studio C++ workload and WebView2 Runtime
- CMake for standalone Bridge tests

```powershell
pnpm install
pnpm dev
pnpm tauri dev
```

Useful verification commands:

```powershell
pnpm typecheck
pnpm test:unit
pnpm build
pnpm check:rust
pnpm check:bridge
pnpm test:e2e
```

## Local foobar2000

The default development target is the existing portable installation at
`E:\foobaka\foobar2000.exe`. Foobaka Next never modifies or redistributes that
binary. Foobar starts once with the official `/hide` switch and remains a
background playback host. Bridge installation is a separate, explicit action;
the native foobar2000 UI is exposed only through the `/show` recovery action.

For upgraded portable installs, the installer detects whether the active
profile is the legacy executable root or the modern `profile` directory before
placing the x64 Bridge under `user-components-x64`. It does not create an empty
profile over an existing root-level `config.sqlite`.

## Repository layout

- `src/` — React application and the Glass Reservoir renderer
- `src-tauri/` — Tauri commands, cache, process/session supervision
- `bridge/` — C++ protocol transport and optional foobar2000 SDK adapter
- `tests/` — unit, browser, visual and integration scenarios
- `docs/` — protocol, architecture, test and asset notes

## Current delivery boundary

The standalone UI, Rust backend, cache model, IPC framing and a real x64 SDK
Bridge DLL are implemented in this repository. The checked-in runtime resource
can be rebuilt with `pnpm build:bridge-sdk`; that script downloads the official
SDK into the ignored `.cache` directory when needed. Neither the SDK source nor
foobar2000 binaries are vendored or redistributed.

The live integration harness clones the configured portable install into the
ignored cache, leaving `E:\foobaka` untouched:

```powershell
pnpm test:bridge-live
```
