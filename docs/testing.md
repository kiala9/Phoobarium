# Testing Foobaka Next

The automated baseline is intentionally split from live foobar2000 acceptance.
Pull requests must be testable on a clean Windows runner without signing
credentials, the foobar SDK, or a foobar2000 installation. A release candidate
must also pass the live manual matrix below.

## Toolchain

- Node.js 22
- pnpm 11.3.0
- Stable Rust with the MSVC target
- CMake and an MSVC developer environment for standalone bridge tests
- Playwright Chromium for browser smoke/visual tests

Install dependencies and the browser once:

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
```

## Fast automated checks

```powershell
pnpm typecheck
pnpm test:unit
pnpm build
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --all-targets
```

`pnpm test:unit` covers:

- protocol-v1 byte layout, semantic kind values, UTF-8 payloads, split reads,
  sticky reads, and the 8 MiB guard;
- LRC metadata, offsets, multiple timestamps, fractional precision, stable
  ordering, and blank input;
- pure player-store selectors and the album-track helper.

Coverage is diagnostic rather than a merge percentage gate:

```powershell
pnpm test:coverage
```

The Windows CI workflow runs typecheck, Vitest, the Vite production build,
Playwright Chromium smoke and visual regression tests, `cargo check`, and Rust
tests. Browser diagnostics are retained on failure. If
`bridge/CMakeLists.txt` exists, CI also runs the standalone bridge target:

```powershell
cmake -S bridge -B bridge/out/build/ci -A x64 -DFOOBAKA_BUILD_TESTS=ON
cmake --build bridge/out/build/ci --config Debug --target foobaka_bridge_tests
ctest --test-dir bridge/out/build/ci -C Debug --output-on-failure
```

That target must not resolve or link `FOOBAR_SDK_DIR`. Building the actual
`foo_foobaka_bridge` component is a separate SDK-enabled integration step.

## Live SDK Bridge smoke

On the development machine, this command makes a disposable copy of the
configured portable installation under `.cache`, builds no state into the
source `E:\foobaka`, and verifies the real SDK component:

```powershell
pnpm build:bridge-sdk
pnpm test:bridge-live
```

The smoke requires HELLO/WELCOME authentication and an atomically committed
initial library snapshot, including the valid zero-track case. It also guards
against starting more than one portable foobar process. Test processes are
force-stopped and awaited before the disposable copy is removed.

## Playwright against Vite

The Playwright configuration defaults to `http://127.0.0.1:4173` and directly
starts the Vite development server:

```powershell
pnpm test:e2e
```

The default smoke suite loads the shell, exercises all primary navigation
destinations, and verifies that lyrics and queue drawers are mutually
exclusive. It runs each test at 1440×900, 1920×1080, and 3840×2160.

To exercise the production bundle through Vite preview:

```powershell
pnpm build
$env:PLAYWRIGHT_WEB_SERVER_COMMAND = "node ./node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173"
pnpm test:e2e
```

To point Playwright at an already running preview or dev server:

```powershell
$env:PLAYWRIGHT_BASE_URL = "http://127.0.0.1:5173"
$env:PLAYWRIGHT_SKIP_WEBSERVER = "1"
pnpm exec playwright test --grep-invert "@visual"
```

To let Playwright own a Vite server on a different port:

```powershell
$env:PLAYWRIGHT_PORT = "5173"
$env:PLAYWRIGHT_WEB_SERVER_COMMAND = "node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173"
pnpm exec playwright test --grep-invert "@visual"
```

Remove those environment variables after the run if the same terminal will be
used for preview testing.

## Visual baselines

Visual tests use deterministic frontend-only states:

- `?e2e=lyrics`
- `?e2e=queue`
- `?e2e=no-cover`

Together with the three desktop projects, these produce nine reviewed
screenshots. Generate or intentionally update them only from a clean,
fixed-toolchain Windows checkout:

```powershell
pnpm test:visual:update
pnpm test:visual
```

Review every changed PNG at native size before committing it. An update is not
evidence of correctness by itself. Check text clipping, drawer bounds, cover
fallback contrast, scrollbar placement, 4K scaling, and unintended animation
or font-loading differences. CI runs the committed Windows baselines without
updating them. The tests block remote Google font requests and use the Windows
fallback stack to keep rendering independent of network availability.

## Live foobar2000 manual matrix

Record the app commit, bridge commit, foobar2000 version/bitness, component
build, Windows version, WebView2 version, display scale, media fixture, and
result for every release-candidate run.

### Installation and discovery

1. Start Foobaka with foobar2000 stopped. The shell must render, show a
   disconnected/listening state, and must not hang or repeatedly launch
   foobar2000.
2. Verify `%LOCALAPPDATA%\Foobaka\run\session.json` exists, points to a pipe
   beginning `\\.\pipe\foobaka-next-`, names the running desktop PID, and does
   not remain after an orderly desktop exit.
3. Start foobar2000 with the matching bridge component. It must connect as a
   client, complete `HELLO`/`WELCOME`, and deliver an initial player snapshot.
4. Repeat in reverse launch order. The bridge must reread discovery and connect
   when the desktop starts.
5. Configure an installed and a portable `foobar2000.exe` path in turn. Invalid
   paths must produce a recoverable, actionable error and leave the desktop
   usable.

### Playback and state convergence

1. Exercise play, pause, previous, next, seek, volume, mute if exposed, shuffle,
   and every repeat mode from Foobaka.
2. Repeat each action in native foobar UI or with a media key. The Foobaka state
   must converge without requiring focus or a page reload.
3. Issue rapid next/previous and seek changes for 30 seconds. Request/response
   IDs must not cross, stale responses must not overwrite newer events, and
   frames must not interleave.
4. Verify empty queue, one item, duplicate items, and at least 1,000 queued or
   library rows. Selection, now-playing identity, and durations must remain
   correct.
5. Test Unicode, emoji, combining marks, CJK, very long title/artist/album
   fields, missing fields, unknown duration, and a file that disappears during
   playback.

### Artwork, lyrics, and library

1. Test embedded art, folder art, a large image, corrupt image data, and no
   artwork. No artwork must render the intentional `no-cover-state` fallback,
   not a broken image.
2. Test UTF-8 and BOM-prefixed LRC, CRLF and LF, positive/negative offsets,
   centisecond/millisecond timestamps, multiple timestamps on one line,
   unsorted lines, instrumental/blank lyrics, and no lyrics file.
3. Confirm LRC offsets are applied once: returned `timeMs` values are already
   normalized, while `offsetMs` remains available for diagnostics.
4. Add, remove, rename, and retag files while both processes are running.
   Library invalidation and the SQLite cache must converge after restart without
   duplicate tracks.

### Failure recovery and security

1. Kill foobar2000 during playback. Foobaka must mark the snapshot stale, fail
   in-flight commands cleanly, remain responsive, and return to listening.
2. Restart foobar2000. The bridge must reconnect with bounded backoff and
   deliver a fresh full snapshot before incremental events are trusted.
3. Exit and restart Foobaka while foobar2000 remains running. The old pipe/token
   must be abandoned and the bridge must connect to the new descriptor.
4. Suspend/resume Windows, switch users, and sleep beyond the heartbeat timeout.
   Recovery must not require deleting settings or cache files.
5. Attempt a wrong token, wrong protocol version, malformed JSON, unknown kind,
   split frame, sticky frames, and a declared payload over 8 MiB with the
   standalone harness. The session must close safely and log no token or raw
   private metadata.
6. Run for two hours with normal playback and periodic library navigation.
   Confirm no unbounded handle, thread, memory, log, or reconnect growth.

## Performance acceptance

Measure release builds on a named reference Windows machine after one warm-up
run. Record at least 30 samples for latency percentiles and use a 5,000-track
fixture plus a representative artwork/lyrics set. These are acceptance targets,
not claims about the current implementation.

| Measure | Acceptance |
| --- | ---: |
| Cold desktop launch to usable shell | p95 ≤ 1.5 s |
| Warm launch to usable shell | p95 ≤ 750 ms |
| Bridge connection to initial player snapshot | p95 ≤ 500 ms |
| Pointer/keyboard action to local visual feedback | p95 ≤ 100 ms |
| Command to canonical reflected state on local pipe | p95 ≤ 250 ms |
| Open/search a warm 5,000-track library view | p95 ≤ 200 ms |
| Scroll a 5,000-track virtualized list | ≥ 55 FPS at 1440p and 4K |
| Idle CPU, connected and not interacting | median < 1% of one logical core |
| Desktop working set after 30 minutes | ≤ 250 MiB |
| Two-hour working-set growth after warm state | ≤ 20% |
| Reconnect backoff while peer is absent | no busy loop; first retry ≥ 250 ms |

Also require zero long tasks over 200 ms during normal navigation, no clipped
controls at the three Playwright viewports, no main-thread foobar SDK calls from
the bridge I/O thread, and no frame above the 8 MiB protocol limit. If reference
hardware or instrumentation changes, record the change rather than silently
moving a threshold.
