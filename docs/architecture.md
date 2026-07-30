# Foobaka Next architecture

Foobaka Next is a Windows desktop client for foobar2000. The React frontend is
deliberately separated from foobar2000: a Tauri/Rust core owns persistence and
the local IPC server, while a small native foobar component adapts foobar SDK
callbacks and commands to the versioned pipe protocol.

## Runtime topology

```mermaid
flowchart LR
    UI["React + player store<br/>WebView2"] <-->|"Tauri commands and events"| CORE["Tauri/Rust core<br/>state, settings, SQLite"]
    CORE <-->|"named pipe protocol v1<br/>authenticated local session"| BRIDGE["foobar bridge component<br/>dedicated I/O thread"]
    BRIDGE <-->|"main-thread marshaling<br/>SDK callbacks"| FB["foobar2000 SDK"]
```

The Tauri process is the named-pipe server. On startup it:

1. Resolves application data, cache, and log directories.
2. Creates a randomized pipe beginning with `\\.\pipe\foobaka-next-` and makes
   the server ready to accept.
3. Writes `%LOCALAPPDATA%\Foobaka\run\session.json` atomically only after the
   server is ready. The descriptor contains the pipe name, per-session token,
   protocol version, PID, app version, and creation time.
4. Reports lifecycle state independently of whether foobar2000 is installed or
   running.

The bridge component is the reconnecting client. It discovers the descriptor,
opens the pipe, proves possession of the token in its `HELLO`, and negotiates
protocol version 1. A foobar restart creates a new bridge process that reads the
current descriptor and reconnects. A desktop restart creates a new pipe and
token; the bridge must stop using stale discovery data and reconnect to the new
session.

Only one authenticated bridge connection is active at a time. Multi-client
sessions are out of scope for v1. The desktop must remain usable in a
disconnected state; CI, frontend preview, and Rust unit tests never require a
foobar2000 executable.

## Responsibility boundaries

### React frontend

- Renders the library, search, queue, lyrics, and now-playing surfaces.
- Keeps view-only and optimistic interaction state in
  `src/store/playerStore.ts`.
- Uses Tauri commands and events rather than opening files, SQLite, processes,
  or named pipes directly.
- Virtualizes large track lists and provides deterministic `?e2e=` fixture
  states for browser testing.

### Tauri/Rust core

- Owns the bridge lifecycle, request correlation, validation, reconnect-visible
  status, and the latest canonical player snapshot.
- Owns settings, logging, foobar executable discovery, and native-window
  requests.
- Owns the SQLite library cache. SQLite is an implementation detail of the core,
  not a frontend data source.
- Cleans up its session descriptor on orderly shutdown and treats stale
  descriptors as untrusted discovery hints.

### Native foobar bridge

- Runs blocking pipe I/O on a dedicated thread.
- Marshals SDK calls onto foobar2000's main thread.
- Serializes outbound SDK callbacks through one writer so frames cannot
  interleave.
- Applies no product UI policy and keeps no durable library database.
- Builds its framing/session logic as a standalone CMake library so CI can test
  it without the foobar SDK or foobar2000 binary. The SDK component target is
  excluded unless `FOOBAR_SDK_DIR` is supplied.

## Pipe protocol v1

Every frame has the same envelope:

| Field | Size | Meaning |
| --- | ---: | --- |
| Payload length | 4 bytes | Unsigned little-endian length; excludes the kind byte |
| Kind | 1 byte | Semantic frame kind |
| Payload | declared length | UTF-8 JSON, except the explicitly binary kind |

Payloads larger than 8 MiB are rejected before allocation or JSON decoding.
Readers must preserve partial frames across reads and decode multiple frames
from one read. Malformed UTF-8, malformed JSON, an unknown kind, an invalid
token, or a protocol-version mismatch terminates the current session and
surfaces a bounded error; it must not crash either host.

| Kind | Value | Purpose |
| --- | ---: | --- |
| `HELLO` | `0x01` | Client authentication and version proposal |
| `WELCOME` | `0x02` | Accepted protocol and bridge/server identity |
| `REQUEST` | `0x10` | Correlated command |
| `RESPONSE` | `0x11` | Correlated command result |
| `EVENT` | `0x12` | Unsolicited player/library update |
| `PING` | `0x20` | Liveness request |
| `PONG` | `0x21` | Liveness response |
| `BINARY` | `0x30` | Bounded opaque data, such as artwork |
| `ERROR` | `0xFF` | Structured protocol or request error |

The discovery descriptor uses the exact `camelCase` field names documented in
`docs/protocol.md`. Wire envelopes use the exact casing defined there (for
example `v`, `type`, and `id`); consumers must not apply an automatic casing
transform. Requests and responses carry a unique request ID, and late responses
for a closed session are discarded. Player and library events are snapshots or
revisioned changes, so the UI never has to infer canonical foobar state from a
button click.

The session token is a local capability, not a network password. The descriptor
directory and pipe ACL must be limited to the interactive user. Never log the
token or copy it into frontend telemetry.

## Data and lifecycle

The three important sources of truth are distinct:

- foobar2000 is authoritative for live playback, queue, metadata, and SDK
  library notifications.
- The Rust core is authoritative for bridge status, correlated in-flight work,
  settings, and the local SQLite cache.
- The React store is authoritative only for ephemeral presentation state.

Normal lifecycle states are `starting`, `listening`, `connected`,
`disconnected`, and `stopped`. Connection loss invalidates in-flight requests,
retains the last snapshot only as visibly stale data, and returns the server to
`listening`. The bridge reconnects with bounded backoff and rereads
`session.json`; neither side may busy-loop.

Application data is split by durability:

- Settings: the Tauri application data directory.
- Library cache: `library-cache.sqlite3` in the Tauri cache directory.
- Daily logs: the Tauri log directory.
- Ephemeral discovery: `%LOCALAPPDATA%\Foobaka\run\session.json`.

The database and mock frontend library are not interchangeable. Mock data exists
for design and browser tests; production data enters through Rust commands and
bridge events.

## Test seams

- Vitest locks the TypeScript frame envelope, semantic kinds, split/sticky frame
  behavior, LRC normalization, and pure selectors/helpers.
- Rust unit tests cover models, SQLite, settings, session descriptors, and its
  side of protocol encoding/decoding.
- Standalone CMake/CTest covers bridge framing and session logic without the
  foobar SDK.
- Playwright exercises the Vite-rendered shell at 1440×900, 1920×1080, and
  3840×2160. It does not pretend to validate Tauri or live foobar integration.
- A Windows manual matrix validates the complete WebView2 → Tauri → pipe →
  foobar SDK path. See `docs/testing.md`.

Signing, installer/updater validation, foobar SDK ABI certification, and
multi-client pipe support are release-track concerns and are not CI
prerequisites for this baseline.
