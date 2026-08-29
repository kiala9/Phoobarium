# Phoobarium local Bridge protocol v2

This is the interoperability contract between the Tauri process and
`foo_phoobarium_bridge`. v1 is accepted only as a legacy migration compatibility
concept; the managed daily backend requires v2 capabilities and instance
identity.

## Discovery and identity

Tauri creates a random pipe under `\\.\pipe\phoobarium-next-...` and atomically
writes a current-user-only session descriptor:

```json
{
  "protocolVersion": 2,
  "pipeName": "\\\\.\\pipe\\phoobarium-next-<random>",
  "token": "<cryptographically random capability>",
  "backendInstanceId": "<random managed instance identity>",
  "pid": 1234,
  "appVersion": "0.1.0",
  "createdAt": "2026-07-31T00:00:00Z",
  "expiresAt": "2026-07-31T01:00:00Z"
}
```

The managed process receives `PHOOBARIUM_SESSION_FILE` and
`PHOOBARIUM_BACKEND_INSTANCE_ID`. The Bridge reads only that descriptor and sends
the same identity in `HELLO`. Tauri rejects a wrong token, expired session,
wrong identity, unsupported version, or pipe outside the reserved prefix.

## Framing

```text
offset  size  field
0       4     payloadLength, u32 little-endian
4       1     frameKind
5       N     payload
```

`payloadLength` excludes the kind byte. The maximum payload is 8 MiB. Readers
must handle split frames, sticky frames, and multiple frames per read, and must
reject an oversized declaration before allocating its payload.

| Value | Kind | Payload |
| ---: | --- | --- |
| `0x01` | `HELLO` | JSON handshake |
| `0x02` | `WELCOME` | JSON negotiated identity/capabilities |
| `0x10` | `REQUEST` | JSON request |
| `0x11` | `RESPONSE` | JSON result |
| `0x12` | `EVENT` | JSON ordered event |
| `0x20` | `PING` | JSON liveness probe |
| `0x21` | `PONG` | JSON liveness response |
| `0x30` | `BINARY` | reserved bounded binary frame |
| `0xFF` | `ERROR` | JSON structured error |

## Handshake

The Bridge's first frame is:

```json
{
  "v": 2,
  "type": "hello",
  "token": "<session token>",
  "backendInstanceId": "<managed identity>",
  "client": "foo_phoobarium_bridge",
  "bridgeVersion": "0.4.2",
  "foobarVersion": "2.25.10",
  "architecture": "x64",
  "capabilities": [
    "bridge.core",
    "player.read",
    "player.control",
    "player.queue",
    "player.queue.chunked",
    "player.queue.current-preserving-replace",
    "player.playback-order",
    "media.inspect",
    "library.roots",
    "playlist.read",
    "queue.read",
    "artwork.read",
    "audio.read",
    "audio.write",
    "audio.settings.read",
    "audio.settings.write",
    "audio.output",
    "audio.dsp",
    "audio.replaygain",
    "audio.replayGain",
    "audio.playbackOrder",
    "audio.playback",
    "audio.spectrum",
    "host.openPreferences"
  ]
}
```

`WELCOME` echoes protocol v2, the accepted `backendInstanceId`, server session
identity, negotiated capabilities, and payload limit. Requests are illegal
before `WELCOME`. Tauri requests a canonical `player.getState` immediately
after connection and after partial playback events.

## Envelopes and errors

Requests use opaque IDs:

```json
{"v":2,"type":"request","id":"req-42","method":"player.getState","params":{}}
```

A request receives exactly one correlated `RESPONSE` or `ERROR`. Events carry a
monotonic `seq`; a gap or reconnect requires a full state refresh. Stable error
codes are:

- `NOT_READY`
- `NOT_FOUND`
- `INVALID_ARGUMENT`
- `UNSUPPORTED`
- `VERSION_MISMATCH`
- `INTERNAL`
- `AUTH_FAILED`
- `FRAME_TOO_LARGE`
- `PROTOCOL_ERROR`
- `SHUTTING_DOWN`
- `STATE_CONFLICT` — the supplied audio settings revision is stale; details
  include `currentRevision` and the current settings snapshot.

## v2 methods

Playback:

- `player.getState`, `player.play`, `player.pause`, `player.stop`. State includes
  `queueRevision`, `queueTotal`, `currentIndex`, `activePlaybackOrder` (`{id,name}` or `null`) and
  `availablePlaybackOrders` (`[{id,name}]`). The compatibility `shuffle` and
  `repeatMode` (`off`, `all`, or `one`) fields are derived from the active
  foobar playback order.
- `player.previous`, `player.next`, `player.seek`, `player.setVolume`
- `player.setPlaybackOrder` takes `{"orderId":"<stable foobar GUID>"}` and
  returns the selected `activePlaybackOrder`.
- `player.playTrack` takes `path`/`subsong` and optionally the paired
  `queueRevision`/`queueIndex`. A valid pair starts that item in the existing
  `Foobaka Playback` playlist; the legacy one-item fallback is used only when
  there is no valid queue reference.
- `player.replaceQueue` with the complete ordered locations and Phoobarium queue
  revision. `player.appendQueue` takes `paths`/`subsongs` and an optional
  `baseRevision`; `player.playQueueIndex` takes `queueRevision`/`queueIndex`.
- With `player.queue.chunked`, a replacement is staged without changing the
  live playlist: `player.beginQueueReplace` takes
  `{"baseRevision":0,"total":1200}` and returns `transactionId`; each awaited
  `player.appendQueueChunk` takes `transactionId` plus equally sized `paths`
  and `subsongs` arrays (at most 1,000 items per chunk);
  `player.commitQueueReplace` or
  `player.cancelQueueReplace` takes that `transactionId`. Commit succeeds only
  when the staged count equals `total` and the live revision still equals
  `baseRevision`, then returns `count` and the new `revision`.
- `player.queue.current-preserving-replace` guarantees that replacing a queue
  which still contains the live item keeps the unchanged prefix and the exact
  playing occurrence attached to foobar's playlist cursor. Heartbeat refresh
  requires this capability so repeated future-tail replacement cannot make a
  Random/Shuffle cursor replay the current or first row.

Phoobarium library adapters:

- `media.inspectPaths` — returns only files/subsongs the foobar SDK can parse,
  with duration, tags, and embedded lyrics.
- `artwork.get` — extracts front-cover bytes for a path/subsong. Tauri supplies
  a random path inside its private artwork-staging directory so large covers do
  not exceed the frame limit; the Bridge caps staged input at 64 MiB and returns
  only encoding/length metadata. Rust reads that exact path, deletes it, and
  produces the bounded WebP thumbnails. Base64 remains a ≤5 MiB compatibility
  fallback when no staging path is supplied.

Legacy migration reads:

- `library.getRoots`
- `library.beginSnapshot`, `library.getPage`
- `playlist.list`, `playlist.getItems`
- `queue.get`

Host:

- `host.exit`
- `host.openPreferences` — accepts a legacy typed `page` alias (`output`,
  `dsp`, `playback`, `components`, `decoding`, `advanced`) or a `pageGuid` from
  the current `nativePreferences` catalog. Arbitrary, hidden, and stale GUIDs
  are rejected rather than falling back to the wrong page.
- `host.showNativeUi`, `host.hideNativeUi`

Audio settings:

- `audio.getSpectrum` — reads one real-time FFT frame from foobar's
  `visualisation_stream`. The request accepts `bands` (16–96) and a power-of-two
  `fftSize` (256–4096). The response contains `available`, normalized `bands`
  in the 0–1 range, `sampleRate`, and the effective `fftSize`; unavailable
  backlog returns a zero frame instead of synthetic production data.
- `audio.getSettings` — returns `schemaVersion: 2`, a monotonic `revision`,
  negotiated `capabilities`, strict per-group `groupAccess`, and the canonical
  `output`, `dsp`, `replayGain`, `playback`, `buffering`, `decoding`, `network`,
  `advanced`, and read-only `components` groups, plus a read-only
  `nativePreferences` page catalog. `decoding.decoders` is the real ordered
  `input_manager_v3` inventory with enabled state, priority, and optional
  decoder Preferences GUID. Empty capabilities never imply
  write access. Advanced entries carry stable GUID/parent/path, type, current
  and default values, validation/write flags, constraints, and
  `none|playback|backend` restart impact. Components carry file, name, version,
  load status, and optional failure reason.
- `audio.applySettings` — applies the normalized `settings` object when
  `revision` matches the current snapshot. The legacy `draft` key is accepted
  as an input alias. Each supplied key must be a complete writable group. The
  Bridge validates and materializes all requested values, captures every
  touched SDK preimage, commits in deterministic order with output last, then
  reads back every group before advancing the revision. Any validation, setter,
  or readback failure restores and verifies all touched preimages. A stale
  revision fails with `STATE_CONFLICT`; other failures report `rolledBack` and
  `degraded` in error details. Success returns canonical `settings`, exact
  `appliedGroups`, and `restartRequired` (`none|playback|backend`).
- Built-in Equalizer parameters are typed as exactly 18 whole-dB values in
  `[-20,20]`. Version-sensitive Advanced writes are permitted only when the
  runtime reports either official 2.25.10 version-string form (`2.25.10` or
  `foobar2000 v2.25.10`); previews and unknown versions remain readable but
  those writes are disabled. The SDK exposes decoder order and enabled state
  without a setter, so that inventory is intentionally read-only.
  `outputCoreConfig_t` exposes the global fading enable flag; the six
  pause/stop, seek and manual-track-change fade durations use an explicit
  2.25.10-only `configStore` allowlist. They are integer milliseconds in the
  `0..=10000` range with a 10 ms step, and participate in the same preimage,
  readback and full-group rollback transaction. Networking uses the same pinned
  transaction for the typed proxy mode (`none|system|manual`) and radio-song-
  title toggle. `network.proxy.manualAddressConfigured` is only a boolean;
  proxy addresses, usernames, passwords, and Saved Password contents never
  cross the Bridge. Selecting manual mode is rejected until an address has been
  configured in foobar's native Networking page. The per-device DSP/bit-depth
  table remains partial and deep-links to the exact native page. Third-party
  Preferences HWNDs require a dedicated adapter and
  otherwise use `audio.openPreferences`.
  Output buffer length mirrors the 2.25.10 native slider at `50..=30000` ms in
  10 ms steps; complete Output-group validation accepts existing values across
  that full range before applying an unrelated Fading change.
- `audio.openPreferences` — opens the native foobar preferences page for
  component-specific options that Bridge v2 cannot model.

The Bridge may emit `player.changed`, `track.changed`, `library.changed`,
`playlist.changed`, `queue.changed`, `host.shuttingDown`, and
`bridge.capabilitiesChanged`. Audio setting callbacks emit
`audio.settingsChanged` with `source`, `revision`, and `settings`. Progress is corrected at one-second cadence;
60 Hz interpolation is a frontend concern.

## Threading contract

Named-pipe reads and request dispatch run on a dedicated Bridge I/O thread.
foobar SDK services are used only on permitted threads; playback and playlist
mutations are marshalled to the foobar main thread. Artwork extraction uses the
SDK's threaded processing facility. Callbacks copy SDK-owned data before
publishing, all writes are serialized, and shutdown stops callbacks before
closing/joining transport resources.
