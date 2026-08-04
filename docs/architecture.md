# Phoobarium architecture

Phoobarium is the product and the durable source of truth. foobar2000 is an
isolated implementation detail used for decoding, playback, DSP, output
selection, and metadata/artwork extraction.

## Runtime topology

```mermaid
flowchart LR
    UI["React / WebView2<br/>library, search, queue, lyrics"] <-->|"typed Tauri commands<br/>ordered events"| CORE["Tauri / Rust<br/>BackendManager, SQLite/FTS5,<br/>scanner, migration, caches"]
    CORE <-->|"authenticated named pipe v2<br/>token + backendInstanceId"| BRIDGE["foo_phoobarium_bridge<br/>dedicated I/O thread"]
    BRIDGE <-->|"foobar main-thread dispatch<br/>and SDK callbacks"| FB["Private portable foobar2000<br/>hidden process"]
    CORE -->|"enumerate and monitor"| MEDIA["User-approved media roots"]
```

The private backend is fixed at
`%LOCALAPPDATA%\Foobaka\backend\foobar2000`. The managed process receives a
random session descriptor path and `backendInstanceId` through environment
variables. A Bridge that does not present the matching protocol version, token,
and instance identity is rejected, so a user's unrelated foobar process cannot
become the daily backend accidentally.

## Ownership boundaries

### React

- Renders home, albums, artists, songs, playlists, search, queue, lyrics, and
  managed-backend settings.
- Receives track IDs, root IDs, cache-only artwork URLs, and typed status
  objects. It cannot open arbitrary paths, named pipes, or SQLite.
- Uses virtual lists and deterministic `?e2e=` fixtures only in browser tests.

### Tauri/Rust

- Owns `BackendManager` and its
  `uninstalled → installing → stopped → starting → ready → degraded/updating`
  lifecycle.
- Downloads only the pinned official x64 stable installer, verifies hostname,
  SHA-256, Authenticode, PE architecture, and file version, then performs a
  silent fixed-directory install and enables Portable mode itself.
- Owns approved media roots, background enumeration, debounced file watching,
  generation-atomic reconciliation, queue revision, playlists, FTS5 search,
  migration staging, lyrics, and WebP artwork thumbnails.
- Exposes artwork only through the validated cache-only
  `phoobarium-art://localhost/<track-id>/<128|256|512>` protocol.

### Bridge

- Uses blocking pipe I/O on a dedicated thread and marshals SDK-required work to
  foobar's main thread.
- Implements `media.inspectPaths` so Phoobarium scanning and the playback engine
  agree on supported files, CUE subsongs, duration, and tags.
- Maintains one hidden internal `Foobaka Playback` playlist as an ephemeral
  projection of Phoobarium's durable queue.
- Keeps no durable product library and never owns playlist truth.

## Backend lifecycle

At app startup the pipe server and restricted session descriptor are created
first. If the private backend is installed, Phoobarium starts it with `/hide`.
Bridge connection must complete within 15 seconds. A crash or handshake timeout
retries after 1, 2, and 5 seconds; a fourth failure stays offline/degraded while
the Tauri UI remains usable.

Closing the window hides it to the tray. Explicit Quit sends `/exit`, waits up
to five seconds, and terminates only the child handle Phoobarium owns. Backend
Preferences temporarily opens the native settings UI and daily operation keeps
the native main window hidden.

## Phoobarium media library

SQLite contains roots, tracks and subsongs, playlists, queue, lyrics, scan
generations, migration runs, and staging tables. FTS5 indexes title, artist,
album, genre, filename/path. The frontend never reads the database directly.

A scan enumerates a user-approved root in Rust, reuses unchanged file metadata,
and asks `media.inspectPaths` only for new or changed candidates. Parsed tracks
are written to a temporary generation and atomically replace that root only
after completion. Failed or cancelled work cannot expose a partial library.
Watch events are debounced; backend reconnect schedules reconciliation without
restarting Tauri.

Lyrics resolve in this order:

1. embedded synchronized lyrics;
2. same-name `.lrc`;
3. embedded plain lyrics;
4. same-name `.txt`.

The decoder accepts UTF-8/BOM, UTF-16LE/BE, GBK, Shift-JIS, and Big5. Artwork is
extracted through the SDK, decoded in Rust, and cached as 128, 256, and 512 pixel
WebP files.

## One-time legacy migration

Migration auto-discovers existing foobar installations but excludes the managed
private executable. It starts a dedicated temporary authenticated v2
session. If needed, it backs up and temporarily installs the migration Bridge,
imports library roots, path/subsong identities, and playlist order, exits the
source process, and restores the exact prior component state.

All imported rows live in migration staging tables until validation succeeds.
Missing files are reported, existing files outside confirmed roots become
external tracks, and duplicate playlist names receive ` (2)`, ` (3)`, and so
on. Commit is atomic; the old foobar configuration is otherwise untouched and
there is no ongoing synchronization.

## Security boundary

- Session directory/file and named pipe use current-user-only Windows ACLs.
- Session tokens are random, short-lived capabilities and are never logged.
- The frontend has no shell command, arbitrary file-read, or direct database
  permission.
- Installer verification is fail-closed.
- Process termination is restricted to the managed child process.
