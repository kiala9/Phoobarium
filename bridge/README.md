# foo_phoobarium_bridge

This directory contains the C++20 x64 protocol/runtime and foobar2000 SDK
adapter for Phoobarium. The standalone core and tests do not require the SDK.

## Standalone verification

```powershell
pnpm check:bridge
```

This builds and runs `phoobarium_bridge_tests`, covering framing, the 8 MiB limit,
session discovery, rich envelopes, reconnecting transport, and locked errors.

## SDK component

```powershell
pnpm build:bridge-sdk
```

The command downloads the official 2025-03-07 SDK into the ignored project
cache, compiles its PFC, SDK, and component-client libraries, builds
`foo_phoobarium_bridge.dll`, runs CTest, and copies the result into Tauri's bundled
resources. An existing SDK checkout can be supplied instead:

```powershell
powershell -File scripts/build-bridge-sdk.ps1 -SdkDir C:\src\foobar2000-sdk
```

The verified DLL exports `foobar2000_get_interface` and depends on foobar2000's
`shared.dll` plus the Visual C++ runtime.

## Runtime topology

Tauri owns the randomized, current-owner-only Windows named-pipe server and
atomically publishes `%LOCALAPPDATA%\Foobaka\run\session.json`. The component is
a reconnecting client. Its IO thread authenticates with the session token; SDK
work is marshalled to foobar's main thread and responses/events return through a
serialized writer.

Disconnects and desktop restarts are normal degraded states. The component
retries discovery every 500 ms. Rust requests a new state/library snapshot after
reconnect; callback events are not replayed.

The normative contract is [docs/protocol.md](../docs/protocol.md). See
[README-SDK.md](README-SDK.md) for implemented and deferred SDK commands.
