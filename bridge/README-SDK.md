# foobar2000 SDK integration

The SDK is intentionally not vendored. `scripts/build-bridge-sdk.ps1` uses the
official 2025-03-07 archive and a Visual Studio x64 Release toolchain. CMake
builds the SDK support projects and links `foo_phoobarium_bridge.dll` against
`shared-x64.lib`.

Implemented SDK surface:

- `player.getState/play/pause/resume/togglePause/stop/next/previous/seek`
- `player.setVolume`
- `library.beginSnapshot/getPage`, including core tags, duration, path, subsong,
  and bounded 250-row pages
- `playlist.list/getItems`
- `queue.get`
- `audio.getSpectrum` through foobar's normalized visualisation FFT stream
- playback and library callbacks
- `initquit` lifecycle, main-thread marshaling, reconnect, handshake, and
  protocol errors

Rust hashes path plus subsong into the public track identity. The raw path is
stored only in SQLite and is skipped during frontend serialization.

Still deferred and therefore not advertised:

- artwork extraction/binary transfer and WebP thumbnail generation
- playlist and queue mutation
- playback-order control
- track-detail expansion beyond snapshot metadata
- host UI control through the pipe (Tauri currently uses official `/show` and
  `/hide` command-line recovery)

The standalone test target does not load foobar. `pnpm test:bridge-live` clones
the configured portable instance into `.cache`, installs the Bridge into its
detected active profile, and verifies a real HELLO/WELCOME plus committed
library snapshot. The original portable directory remains read-only.

The Windows transport uses `FILE_FLAG_OVERLAPPED` with a distinct `OVERLAPPED`
operation/event for reads and writes. This is required for true full-duplex I/O
on one named-pipe handle; a synchronous handle deadlocks when the pipe thread is
waiting in `ReadFile` while a foobar main-thread callback tries to respond.

Release acceptance must additionally exercise unload/reload, both launch
orders, crash/restart recovery, and the stable plus then-current preview host.
