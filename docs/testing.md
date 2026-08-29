# Testing Phoobarium

The automated baseline is intentionally split from live foobar2000 acceptance.
Pull requests must be testable on a clean Windows runner without signing
credentials or a foobar2000 installation. Standalone Bridge tests do not need
the foobar SDK; the SDK component build downloads the official SDK into the
ignored cache. A release candidate must also pass the live matrix below.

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

- protocol-v2 byte layout, semantic kind values, UTF-8 payloads, split reads,
  sticky reads, and the 8 MiB guard;
- LRC metadata, offsets, multiple timestamps, fractional precision, stable
  ordering, and blank input;
- pure player-store selectors and the album-track helper;
- audio-settings schema v2 normalization, strict per-group capability gates,
  compact Advanced trees, decoder inventories, exact Preferences-page routing,
  preset-only DSP loads, revision conflicts, canonical rollback/readback
  envelopes, and restart requirements.

Rust tests additionally cover startup `quick_check` degradation without
overwriting the original database, daily/2 MiB log rotation and redaction,
managed artwork-cache deletion boundaries, and strict 18-band FEQ parsing and
de-duplication.

Coverage is diagnostic rather than a merge percentage gate:

```powershell
pnpm test:coverage
```

The Windows CI workflow runs typecheck, Vitest, the Vite production build,
Playwright Chromium smoke and visual regression tests, `cargo check`, and Rust
tests. Browser diagnostics are retained on failure. If
`bridge/CMakeLists.txt` exists, CI also runs the standalone bridge target:

```powershell
cmake -S bridge -B bridge/out/build/ci -A x64 -DPHOOBARIUM_BUILD_TESTS=ON
cmake --build bridge/out/build/ci --config Debug --target phoobarium_bridge_tests
ctest --test-dir bridge/out/build/ci -C Debug --output-on-failure
```

That target must not resolve or link `FOOBAR_SDK_DIR`. Building the actual
`foo_phoobarium_bridge` component is a separate SDK-enabled integration step.

## Live SDK Bridge smoke

On the development machine, this command makes a disposable copy of the
configured portable installation under an isolated LocalAppData tree, installs
the rebuilt SDK component as a managed private backend, and leaves the source
`E:\foobaka` unchanged:

```powershell
pnpm test:bridge-live
```

The command rebuilds both the SDK component and the release desktop host. The
smoke requires a v2 HELLO/WELCOME exchange with the matching
`backendInstanceId`, then requests and validates canonical player state. It also
guards against starting more than one portable foobar process. Test processes
are stopped and awaited before the disposable copy is removed.

The Bridge's `run/bridge.log` is a transient per-session diagnostic rather than
an archival log: it is reset when a Bridge runtime starts, capped at 256 KiB,
and must not contain session paths, request IDs, per-frame payload markers, or
media paths. Desktop startup also truncates oversized logs left by an older
Bridge. Formal application logs remain in the daily-retained log folder.

The live smoke also reads the schema-v2 settings snapshot from the disposable
2.25.10 profile and requires real output-device, playback-order, decoder, and
visible Preferences-page entries. At least one validated Advanced entry must be
writable; this specifically guards the branded `foobar2000 v2.25.10` version
string from accidentally failing the pinned-version gate. The disposable smoke
also changes one Fading duration by 10 ms, applies it, checks canonical readback,
then restores and compares the complete Output preimage before it can pass. It
also switches the typed proxy mode between system and none, flips the radio-song-
title toggle, verifies canonical readback, and restores the complete Networking
preimage. Proxy addresses and credentials are never included in that payload. A
disposable native Output-page probe established that the buffer slider spans
50–30000 ms in 10 ms steps; the live roundtrip intentionally preserves an
existing 2200 ms value to catch narrower Bridge validators. A
release-candidate run must exercise each writable settings
group through read, apply, canonical readback, and restore; test offline,
unsupported-field and stale-revision paths; and keep the source `E:\foobaka`
tree byte-for-byte and timestamp-for-timestamp unchanged.

## Local NSIS smoke

Build and install a disposable unsigned personal-Beta package, validate its
metadata/uninstaller, then remove the disposable installation:

```powershell
pnpm package:nsis
pnpm test:nsis-smoke
```

The smoke requires the explicit `-Confirmed` switch in the underlying script
and accepts only a uniquely named directory below LocalAppData. It never uses
the real Foobaka or managed-backend directory as an install target. The installer
treats `Foobaka` and `Foobaka Next` as predecessor product names when choosing
the default destination; the smoke restores the previous-location registry so a
disposable install cannot leak into the next interactive run.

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
- `?e2e=audio-settings`, followed by deterministic navigation to the audio
  overview, DSP Manager, and Network tabs

Together with the three desktop projects, these produce eighteen reviewed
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

### Managed installation and isolation

1. Start Phoobarium without a managed backend. The shell must remain usable and
   show `uninstalled`; it must not attach to or launch an unrelated foobar.
2. Exercise offline, interrupted, wrong-hash, wrong-signature, wrong-architecture,
   cancelled, wrong-directory, and repeated installation. Only the pinned
   official x64 stable installer may run, and it must run silently into the
   fixed managed directory.
3. Install to `%LOCALAPPDATA%\Foobaka\backend\foobar2000` and verify the
   portable marker, version, architecture, and Bridge. Launch must use `/hide`.
4. Verify `%LOCALAPPDATA%\Foobaka\run\session.json` and the named pipe are
   current-user-only and include the running desktop PID, expiry, and random
   `backendInstanceId`.
5. Keep another foobar instance running. A Bridge with the wrong identity/token
   must be rejected and must not alter Phoobarium's player state.
6. Close the Phoobarium window and restore it from the tray. Explicit Quit must
   request `/exit`, wait up to five seconds, and terminate only its owned child
   if graceful exit fails.
7. Kill the managed backend and verify retries at 1, 2, and 5 seconds, followed
   by a diagnostic degraded state without a Tauri crash.

### Playback and state convergence

1. Exercise play, pause, previous, next, seek, volume, mute if exposed, shuffle,
   and every repeat mode from Phoobarium.
2. Repeat supported actions with a media key. Phoobarium state must converge
   without requiring focus or a page reload.
3. Issue rapid next/previous and seek changes for 30 seconds. Request/response
   IDs must not cross, stale responses must not overwrite newer events, and
   frames must not interleave.
4. Verify empty queue, one item, duplicates, complete queue replacement, playing
   reorder, previous/next, and queue-revision disagreement. The Bridge's hidden
   playback playlist must converge to the SQLite queue.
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
4. Scan 5,000 and 20,000 tracks including CUE subsongs, Unicode/long paths,
   corrupt files, and temporarily disconnected network roots.
5. Add, remove, rename, and retag files while both processes are running.
   Debounced monitoring and startup reconciliation must converge without
   duplicate tracks or partial generations.
6. Verify artwork is available only through 128/256/512 cache URLs and that
   synchronized embedded lyrics outrank LRC, embedded plain lyrics, and TXT in
   that order.

### Legacy migration

1. Test empty libraries, duplicate playlist names, external existing tracks,
   missing files, Unicode paths, and subsongs.
2. Cancel during inspection and staging. No source setting or committed Phoobarium
   row may change.
3. Test a source with no Bridge. After explicit confirmation, the temporary
   component must be backed up, installed, used, removed, and the exact previous
   component state restored.
4. Verify staging commit is atomic and duplicate names become ` (2)`, ` (3)`.
5. Restart both products after migration. Phoobarium must use its SQLite/scanned
   data only; changes in the old foobar must not synchronize.

### Failure recovery and security

1. Kill the managed foobar during playback. Phoobarium must fail in-flight commands
   cleanly, remain responsive, supervise retries, and keep the durable queue.
2. Repair or restart after degraded state. The Bridge must reconnect and Phoobarium
   must request a canonical player snapshot before trusting partial events.
3. Crash Phoobarium and relaunch. A stale private instance may be retired only by
   its private executable path; the new process must use a new token/identity.
4. Suspend/resume Windows, switch users, and sleep beyond the heartbeat timeout.
   Recovery must not require deleting settings or cache files.
5. Attempt a wrong token, wrong protocol version, malformed JSON, unknown kind,
   split frame, sticky frames, and a declared payload over 8 MiB with the
   standalone harness. The session must close safely and log no token or raw
   private metadata.
6. Run for two hours with normal playback and periodic library navigation.
   Confirm no unbounded handle, thread, memory, log, or reconnect growth.

## Personal Beta soak evidence

Start the production build, let it reach a warm steady state, then run both
samplers on the real approximately 5,875-track library:

```powershell
pnpm test:soak:active
pnpm test:soak:overnight
```

`active` defaults to 120 minutes in the visible state; `overnight` defaults to
480 minutes in the tray state. For an eight-hour visible playback run, call the
script directly with `-Mode overnight -ExpectedState visible`. Each run writes
timestamped CSV samples and a JSON summary below `.tmp/soak`. The sampler
checks aggregate Phoobarium/WebView/backend working set, handles, threads,
backend PID churn, and log size. Its `automatedPass` is necessary but not
sufficient: the summary deliberately lists manual evidence that must be signed
off for playback state, tray/media keys, rapid seek/switching, scan mutations,
Windows sleep, crash recovery, and the untouched `E:\foobaka` source.

Do not mark either gate passed from a shortened diagnostic run.
`-DurationMinutes` exists only to verify the sampler itself; acceptance requires
the full 120 and approximately 480 minutes.

## Performance acceptance

Measure release builds on a named reference Windows machine after one warm-up
run. Record at least 30 samples for latency percentiles and use a 5,000-track
fixture plus a representative artwork/lyrics set. These are acceptance targets,
not claims about the current implementation.

| Measure | Acceptance |
| --- | ---: |
| Cold desktop launch to usable shell | p95 ≤ 1.5 s |
| Warm launch to usable shell | p95 ≤ 750 ms |
| Bridge connection to canonical player snapshot | p95 ≤ 500 ms |
| Pointer/keyboard action to local visual feedback | p95 ≤ 100 ms |
| Command to canonical reflected state on local pipe | p95 ≤ 250 ms |
| Open/search a warm 5,000-track library view | p95 ≤ 200 ms |
| Scroll a 5,000-track virtualized list | ≥ 55 FPS at 1440p and 4K |
| Idle CPU, connected and not interacting | median < 1% of one logical core |
| Production visible-state total working-set peak | ≤ 400 MiB |
| Stable tray-state total working set | 100–200 MiB |
| Two-hour working-set growth after warm state | ≤ 20% |
| Backend crash recovery | retries at 1/2/5 s; no busy loop |

Also require zero long tasks over 200 ms during normal navigation, no clipped
controls at the three Playwright viewports, no main-thread foobar SDK calls from
the bridge I/O thread, and no frame above the 8 MiB protocol limit. If reference
hardware or instrumentation changes, record the change rather than silently
moving a threshold.
