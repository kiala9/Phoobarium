# Foobaka local bridge protocol v1

This is the normative interoperability contract between the Tauri desktop
process and `foo_foobaka_bridge`. Protocol integers in this document are fixed
for version 1.

## Topology and discovery

Tauri is the named-pipe server and the only owner/writer of:

```text
%LOCALAPPDATA%\Foobaka\run\session.json
```

The foobar component is a reconnecting client. Tauri creates a randomized pipe
whose full name begins with:

```text
\\.\pipe\foobaka-next-
```

Tauri writes the descriptor atomically (sibling temporary file, flush, replace)
only after the server is ready to accept connections:

```json
{
  "protocolVersion": 1,
  "pipeName": "\\\\.\\pipe\\foobaka-next-<random>",
  "token": "<at least 128 bits of cryptographic randomness>",
  "pid": 1234,
  "appVersion": "0.1.0",
  "createdAt": "2026-07-30T00:00:00Z"
}
```

Field names are case-sensitive. Unknown fields must be ignored. The bridge
rejects another protocol version, an empty/oversized descriptor, tokens shorter
than 32 encoded characters, and pipe names outside the reserved prefix.

The descriptor contains a bearer token and must be readable only by the current
Windows user. The server must also restrict the pipe ACL to that user. Neither
side logs the token.

The bridge retries a missing/invalid descriptor or unavailable pipe. A
disconnect invalidates authentication and in-flight requests. Tauri creates a
new randomized pipe and token on restart, replaces `session.json`, and closes
the old server. The bridge re-reads discovery before every connection attempt.
No protocol event is replayed automatically; Tauri should request fresh state
after `WELCOME`.

## Framing

Every message is one frame:

```text
offset  size  field
0       4     payloadLength, unsigned 32-bit little-endian
4       1     frameKind
5       N     payload bytes
```

`payloadLength` is the number of payload bytes only. It excludes the one-byte
`frameKind`. The complete frame size is therefore `5 + payloadLength`.

The maximum payload length is **8 MiB (8,388,608 bytes)**. A receiver rejects
the connection as soon as a larger declared length is available; it does not
buffer the declared payload. Reads may split or coalesce frames, so receivers
must use a streaming decoder. JSON payloads are UTF-8 without BOM or a trailing
NUL.

### Frame kinds

| Value | Name | Payload |
| ---: | --- | --- |
| `0x01` | `HELLO` | JSON hello envelope |
| `0x02` | `WELCOME` | JSON welcome envelope |
| `0x10` | `REQUEST` | JSON request envelope |
| `0x11` | `RESPONSE` | JSON successful response envelope |
| `0x12` | `EVENT` | JSON event envelope |
| `0x20` | `PING` | JSON ping envelope |
| `0x21` | `PONG` | JSON pong envelope |
| `0x30` | `BINARY` | Binary transfer payload described below |
| `0xFF` | `ERROR` | JSON error envelope |

Kinds are semantic rather than directional. In v1 the normal direction is:
bridge sends `HELLO`, Tauri sends `WELCOME` and `REQUEST`, bridge sends
`RESPONSE`/`EVENT`/`BINARY`, and either side may use `PING`/`PONG` or `ERROR`.
An unexpected known kind is a protocol error.

## Handshake

The bridge's first frame after connecting must be `HELLO`:

```json
{
  "v": 1,
  "type": "hello",
  "token": "<token copied from session.json>",
  "client": "foo_foobaka_bridge",
  "capabilities": [
    "player.read",
    "player.control",
    "library.read",
    "library.events",
    "playlist.read",
    "queue.read"
  ]
}
```

Tauri compares the token without data-dependent early exit and validates
`v`. On success its first frame is `WELCOME`:

```json
{
  "v": 1,
  "type": "welcome",
  "session": "<server session id>",
  "capabilities": ["player.read", "player.control"],
  "limits": {
    "max_payload_bytes": 8388608
  }
}
```

The `capabilities` in `WELCOME` are the negotiated intersection. Requests must
not be sent before `WELCOME`. Authentication/version failure produces an
`ERROR` if safe to do so, then the server closes the connection.

Capability names are lowercase dot-separated stable identifiers. Additive
capabilities may be introduced without changing protocol v1. A side must not
assume an unnegotiated capability. `bridge.core` denotes framing, handshake,
errors, ping/pong, and request dispatch independent of optional SDK adapters.

## JSON envelopes

All envelopes contain `v: 1` and a string `type`. Receivers ignore unknown
object fields but reject a missing required field, the wrong JSON type, invalid
UTF-8/JSON, or an envelope larger than the frame limit.

### Request

Tauri chooses a non-empty request ID, unique among its in-flight requests:

```json
{
  "v": 1,
  "type": "request",
  "id": "req-42",
  "method": "player.getState",
  "params": {}
}
```

IDs are opaque UTF-8 strings up to 128 encoded bytes. Methods are strings up to
256 encoded bytes. `params` defaults to JSON `null`.

Every accepted request gets exactly one `RESPONSE` or `ERROR` with the same ID.
A successful response is:

```json
{
  "v": 1,
  "type": "response",
  "id": "req-42",
  "ok": true,
  "result": {
    "state": "playing"
  }
}
```

The v1 command namespace is:

- `player.*` for state and playback controls;
- `library.beginSnapshot` and `library.getPage` for a stable paginated snapshot;
- `playlist.*` for playlist reads and mutations;
- `queue.*` for playback queue reads and mutations;
- `artwork.get` for asynchronous artwork transfer;
- `track.getDetails` for canonical metadata;
- `host.showNativeUi` and `host.hideNativeUi` for the foobar window.

Individual method/parameter/result schemas are capability-owned and may be
extended additively. Unsupported methods return `UNSUPPORTED`. Implementations
must not silently alias old `playback.*` or `library.snapshot` names.

`player.seek` uses `{"positionMs": <non-negative number>}`. A library sync
begins with `library.beginSnapshot`, whose result contains `snapshotId`,
`tracks`, `nextCursor`, and `complete`. While `complete` is false, Tauri calls
`library.getPage` with `{"snapshotId":"...","cursor":<nextCursor>}`. Each page
repeats `snapshotId` and returns the same page fields. The bridge invalidates a
snapshot after a library mutation; a stale ID returns `NOT_FOUND`.

`playlist.list` takes `{}` and returns:

```json
{
  "playlists": [
    {
      "id": "0",
      "name": "Default",
      "itemCount": 12,
      "active": true,
      "playing": false
    }
  ]
}
```

Playlist IDs are opaque strings. `playlist.getItems` takes
`{"playlistId":"0","cursor":0,"limit":250}` and returns:

```json
{
  "playlistId": "0",
  "cursor": 0,
  "total": 12,
  "items": [],
  "nextCursor": null,
  "complete": true
}
```

`limit` is optional and the bridge caps it at 500. Each `items` entry is a
canonical track object. A missing playlist returns `NOT_FOUND`.

`queue.get` takes `{}` and returns
`{"items":[{"index":0,"playlistId":"0","playlistItemIndex":3,"track":{}}]}`.
For a queue item not associated with a playlist, `playlistId` and
`playlistItemIndex` are `null`. Queue order is array order.

### Event and sequence numbers

Bridge events carry a monotonically increasing unsigned 64-bit `seq`:

```json
{
  "v": 1,
  "type": "event",
  "seq": 17,
  "event": "player.changed",
  "data": {
    "state": "paused"
  }
}
```

Sequence numbers start at 1 for a loaded component runtime and never decrease
across reconnects in that runtime. They provide ordering and gap detection, not
durable replay. Tauri must refresh state when it sees a gap or reconnects.

Initial event names are `player.changed`, `track.changed`,
`library.changed`, and `artwork.ready`.

### Ping and pong

Either side may probe a live authenticated connection:

```json
{"v":1,"type":"ping","id":"probe-7"}
```

The peer responds promptly:

```json
{"v":1,"type":"pong","seq":18,"id":"probe-7"}
```

The `id` is echoed. The bridge increments its outbound sequence for `PONG`.
Transport EOF, not a missed single probe, is the primary disconnect signal.

### Error

Errors use frame kind `ERROR`:

```json
{
  "v": 1,
  "type": "error",
  "id": "req-42",
  "code": "INVALID_ARGUMENT",
  "message": "positionMs must be non-negative",
  "details": null
}
```

`id` is the request ID when applicable and `null` for connection-level errors.
`message` is diagnostic and not a stable programmatic value. `details` is JSON
and may be `null`.

Stable v1 error codes:

| Code | Meaning |
| --- | --- |
| `NOT_READY` | Required SDK/host state is temporarily unavailable |
| `NOT_FOUND` | Requested track, snapshot, playlist, or artwork does not exist |
| `INVALID_ARGUMENT` | Request fields or method parameters failed validation |
| `UNSUPPORTED` | Method/capability is not implemented or negotiated |
| `VERSION_MISMATCH` | Peer/session protocol version is unsupported |
| `INTERNAL` | Unexpected implementation error |
| `AUTH_FAILED` | Discovery token did not match |
| `FRAME_TOO_LARGE` | Declared or outgoing payload exceeds 8 MiB |
| `PROTOCOL_ERROR` | Invalid framing, JSON, kind, or handshake order |
| `SHUTTING_DOWN` | Peer is no longer accepting work |

An error does not automatically close the connection. Framing errors,
authentication failures, handshake-order violations, and repeated malformed
envelopes should close it after sending an error when safe.

## Binary artwork payload

`BINARY` avoids base64 expansion. Its payload is:

```text
offset  size  field
0       8     seq, unsigned 64-bit little-endian
8       2     transferIdLength, unsigned 16-bit little-endian
10      M     transferId UTF-8 bytes
10+M    N     binary bytes
```

The total payload, including this 10-byte prefix and transfer ID, must not
exceed 8 MiB. `transferId` is non-empty and at most 1,024 bytes. The preceding
`artwork.ready` event identifies content type, dimensions, byte length, and the
same transfer ID; its returned `seq` is repeated in the binary prefix. Unknown
transfer IDs or mismatched lengths are discarded. Version 1 does not chunk a
single binary asset.

## Threading contract

The bridge owns one dedicated blocking IO thread for discovery, connect, reads,
frame decoding, and request dispatch. Named-pipe writes are serialized because
SDK callbacks may publish concurrently.

The IO thread must never call a foobar SDK service directly. The adapter copies
each request and schedules work through the SDK's main-thread callback facility.
Playback, library, and artwork callbacks copy SDK-owned data before returning,
then publish through the thread-safe bridge host. Shutdown first prevents new
callbacks, cancels/unregisters SDK work, closes the pipe to unblock IO, joins the
IO thread, and finally releases adapter state.
