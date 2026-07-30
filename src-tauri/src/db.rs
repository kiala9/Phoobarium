use crate::{
    error::{ApiError, ApiResult},
    models::{
        LibraryPage, LibrarySummary, LyricsPayload, PlaylistSummary, QueueItem, QueuePayload, Track,
    },
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::Deserialize;
use std::path::Path;
use uuid::Uuid;

const DEMO_TRACKS: &[(&str, &str, &str, &str, u64, i32, &str)] = &[
    (
        "Signal Bloom",
        "Lumen Park",
        "Afterimage",
        "demo://afterimage/01-signal-bloom.flac",
        247_000,
        2026,
        "Electronic",
    ),
    (
        "Glass Harbour",
        "Lumen Park",
        "Afterimage",
        "demo://afterimage/02-glass-harbour.flac",
        284_000,
        2026,
        "Electronic",
    ),
    (
        "Parallel Lines",
        "Lumen Park",
        "Afterimage",
        "demo://afterimage/03-parallel-lines.flac",
        219_000,
        2026,
        "Electronic",
    ),
    (
        "Lantern Weather",
        "Mika Arden",
        "Small Hours",
        "demo://small-hours/01-lantern-weather.flac",
        196_000,
        2024,
        "Indie",
    ),
    (
        "Paper Satellites",
        "Mika Arden",
        "Small Hours",
        "demo://small-hours/02-paper-satellites.flac",
        231_000,
        2024,
        "Indie",
    ),
    (
        "Low Tide Radio",
        "Mika Arden",
        "Small Hours",
        "demo://small-hours/03-low-tide-radio.flac",
        265_000,
        2024,
        "Indie",
    ),
    (
        "Night Transit",
        "Quiet Circuit",
        "City Sleep",
        "demo://city-sleep/01-night-transit.flac",
        315_000,
        2025,
        "Ambient",
    ),
    (
        "Neon Snow",
        "Quiet Circuit",
        "City Sleep",
        "demo://city-sleep/02-neon-snow.flac",
        303_000,
        2025,
        "Ambient",
    ),
    (
        "Last Train Home",
        "Quiet Circuit",
        "City Sleep",
        "demo://city-sleep/03-last-train-home.flac",
        278_000,
        2025,
        "Ambient",
    ),
    (
        "White Magnolia",
        "June Vale",
        "Soft Geometry",
        "demo://soft-geometry/01-white-magnolia.flac",
        208_000,
        2023,
        "Dream Pop",
    ),
    (
        "Open Window",
        "June Vale",
        "Soft Geometry",
        "demo://soft-geometry/02-open-window.flac",
        223_000,
        2023,
        "Dream Pop",
    ),
    (
        "Noon Moon",
        "June Vale",
        "Soft Geometry",
        "demo://soft-geometry/03-noon-moon.flac",
        252_000,
        2023,
        "Dream Pop",
    ),
];

pub fn open(path: &Path) -> ApiResult<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let connection = Connection::open(path)?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    migrate(&connection)?;
    Ok(connection)
}

fn migrate(connection: &Connection) -> ApiResult<()> {
    connection.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL UNIQUE,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
          id UNINDEXED,
          title,
          artist,
          album,
          path,
          tokenize = 'unicode61 remove_diacritics 2'
        );

        CREATE TABLE IF NOT EXISTS playlists (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS playlist_tracks (
          playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
          track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          PRIMARY KEY (playlist_id, position)
        );

        CREATE TABLE IF NOT EXISTS queue (
          position INTEGER PRIMARY KEY,
          track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS lyrics (
          track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          source TEXT,
          synced INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS cache_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS snapshot_tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL UNIQUE,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);
        "#,
    )?;
    Ok(())
}

pub fn seed_demo_if_empty(connection: &mut Connection) -> ApiResult<()> {
    let count: u64 = connection.query_row("SELECT COUNT(*) FROM tracks", [], |row| row.get(0))?;
    if count > 0 {
        return Ok(());
    }

    let transaction = connection.transaction()?;
    for (index, (title, artist, album, path, duration_ms, year, genre)) in
        DEMO_TRACKS.iter().enumerate()
    {
        let id = stable_track_id(path);
        // Artwork stays nullable until the bridge can provide a verified local file.
        // We deliberately do not expose an unregistered custom URI scheme.
        let artwork_url: Option<String> = None;
        transaction.execute(
            r#"
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, path, artwork_url,
              track_number, disc_number, year, genre, favorite, added_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10, ?11, ?12)
            "#,
            params![
                id,
                title,
                artist,
                album,
                *duration_ms as i64,
                path,
                artwork_url,
                (index % 3 + 1) as i64,
                year,
                genre,
                index % 5 == 0,
                chrono::Utc::now().to_rfc3339(),
            ],
        )?;
        transaction.execute(
            "INSERT INTO tracks_fts(id, title, artist, album, path) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![stable_track_id(path), title, artist, album, path],
        )?;
    }
    seed_playlists(&transaction)?;
    seed_queue(&transaction)?;
    seed_lyrics(&transaction)?;
    transaction.commit()?;
    Ok(())
}

fn seed_playlists(transaction: &Transaction<'_>) -> ApiResult<()> {
    let playlists = [
        (
            "demo-focus",
            "Focus Current",
            "Slow light for concentrated work",
        ),
        (
            "demo-night",
            "Night Drive",
            "After-hours motion and neon weather",
        ),
    ];
    for (id, name, description) in playlists {
        transaction.execute(
            "INSERT INTO playlists(id, name, description, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, name, description, chrono::Utc::now().to_rfc3339()],
        )?;
    }

    for (position, source_index) in [6_usize, 7, 9, 10, 3].into_iter().enumerate() {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES ('demo-focus', ?1, ?2)",
            params![stable_track_id(DEMO_TRACKS[source_index].3), position as i64],
        )?;
    }
    for (position, source_index) in [0_usize, 2, 5, 6, 8].into_iter().enumerate() {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES ('demo-night', ?1, ?2)",
            params![stable_track_id(DEMO_TRACKS[source_index].3), position as i64],
        )?;
    }
    Ok(())
}

fn seed_queue(transaction: &Transaction<'_>) -> ApiResult<()> {
    for (position, source_index) in [0_usize, 4, 7, 11].into_iter().enumerate() {
        transaction.execute(
            "INSERT INTO queue(position, track_id) VALUES (?1, ?2)",
            params![
                position as i64,
                stable_track_id(DEMO_TRACKS[source_index].3)
            ],
        )?;
    }
    Ok(())
}

fn seed_lyrics(transaction: &Transaction<'_>) -> ApiResult<()> {
    let text = "[00:00.00] Signal Bloom\n[00:08.00] A quiet current under city light\n[00:18.00] We tune the dark until it answers\n[00:28.00] Follow the signal home";
    transaction.execute(
        "INSERT INTO lyrics(track_id, text, source, synced) VALUES (?1, ?2, 'Foobaka demo', 1)",
        params![stable_track_id(DEMO_TRACKS[0].3), text],
    )?;
    Ok(())
}

pub fn stable_track_id(path: &str) -> String {
    stable_track_id_for_subsong(path, 0)
}

pub fn stable_track_id_for_subsong(path: &str, subsong: u32) -> String {
    let normalized = path.replace('\\', "/").to_lowercase();
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("{normalized}#{subsong}").as_bytes(),
    )
    .to_string()
}

pub fn normalize_track_identity(track: &mut Track) {
    if !track.path.trim().is_empty() {
        track.id = stable_track_id(&track.path);
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingTrack {
    #[serde(default)]
    pub subsong: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub duration_ms: u64,
    pub path: String,
    #[serde(default)]
    pub artwork_url: Option<String>,
    #[serde(default)]
    pub track_number: Option<u32>,
    #[serde(default)]
    pub disc_number: Option<u32>,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub favorite: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotIngestResult {
    pub accepted: usize,
    pub completed: bool,
    pub track_count: u64,
}

pub fn begin_snapshot(connection: &mut Connection, snapshot_id: &str) -> ApiResult<()> {
    if snapshot_id.is_empty() || snapshot_id.len() > 256 {
        return Err(ApiError::invalid("snapshot id length is invalid"));
    }
    let transaction = connection.transaction()?;
    transaction.execute("DELETE FROM snapshot_tracks", [])?;
    transaction.execute(
        r#"
        INSERT INTO cache_meta(key, value) VALUES ('active_snapshot', ?1)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        "#,
        params![snapshot_id],
    )?;
    transaction.commit()?;
    Ok(())
}

pub fn ingest_snapshot_page(
    connection: &mut Connection,
    snapshot_id: &str,
    tracks: &[IncomingTrack],
    complete: bool,
) -> ApiResult<SnapshotIngestResult> {
    let active: Option<String> = connection
        .query_row(
            "SELECT value FROM cache_meta WHERE key = 'active_snapshot'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if active.as_deref() != Some(snapshot_id) {
        return Err(ApiError::new(
            "snapshot_mismatch",
            "library page does not match the active snapshot",
        ));
    }

    let transaction = connection.transaction()?;
    for incoming in tracks {
        if incoming.path.trim().is_empty() {
            return Err(ApiError::invalid("snapshot track path cannot be empty"));
        }
        let id = stable_track_id_for_subsong(&incoming.path, incoming.subsong);
        let title = if incoming.title.trim().is_empty() {
            Path::new(&incoming.path)
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("Unknown track")
                .to_owned()
        } else {
            incoming.title.clone()
        };
        let artist = nonempty_or(&incoming.artist, "Unknown artist");
        let album = nonempty_or(&incoming.album, "Unknown album");
        transaction.execute(
            r#"
            INSERT INTO snapshot_tracks (
              id, title, artist, album, duration_ms, path, artwork_url,
              track_number, disc_number, year, genre, favorite, added_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, artist=excluded.artist, album=excluded.album,
              duration_ms=excluded.duration_ms, path=excluded.path,
              artwork_url=excluded.artwork_url, track_number=excluded.track_number,
              disc_number=excluded.disc_number, year=excluded.year,
              genre=excluded.genre, favorite=excluded.favorite
            "#,
            params![
                id,
                title,
                artist,
                album,
                incoming.duration_ms as i64,
                incoming.path,
                incoming.artwork_url,
                incoming.track_number,
                incoming.disc_number,
                incoming.year,
                incoming.genre,
                incoming.favorite,
                chrono::Utc::now().to_rfc3339(),
            ],
        )?;
    }

    let track_count: u64 =
        transaction.query_row("SELECT COUNT(*) FROM snapshot_tracks", [], |row| row.get(0))?;
    if complete {
        transaction.execute("DELETE FROM tracks_fts", [])?;
        transaction.execute("DELETE FROM tracks", [])?;
        transaction.execute(
            r#"
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, path, artwork_url,
              track_number, disc_number, year, genre, favorite, added_at
            )
            SELECT
              id, title, artist, album, duration_ms, path, artwork_url,
              track_number, disc_number, year, genre, favorite, added_at
            FROM snapshot_tracks
            "#,
            [],
        )?;
        transaction.execute(
            r#"
            INSERT INTO tracks_fts(id, title, artist, album, path)
            SELECT id, title, artist, album, path FROM snapshot_tracks
            "#,
            [],
        )?;
        transaction.execute("DELETE FROM snapshot_tracks", [])?;
        transaction.execute("DELETE FROM cache_meta WHERE key = 'active_snapshot'", [])?;
    }
    transaction.commit()?;
    Ok(SnapshotIngestResult {
        accepted: tracks.len(),
        completed: complete,
        track_count,
    })
}

fn nonempty_or(value: &str, fallback: &str) -> String {
    if value.trim().is_empty() {
        fallback.into()
    } else {
        value.into()
    }
}

pub fn summary(connection: &Connection) -> ApiResult<LibrarySummary> {
    connection
        .query_row(
            r#"
            SELECT
              COUNT(*),
              COUNT(DISTINCT album),
              COUNT(DISTINCT artist),
              (SELECT COUNT(*) FROM playlists),
              COALESCE(SUM(duration_ms), 0)
            FROM tracks
            "#,
            [],
            |row| {
                Ok(LibrarySummary {
                    track_count: row.get(0)?,
                    album_count: row.get(1)?,
                    artist_count: row.get(2)?,
                    playlist_count: row.get(3)?,
                    total_duration_ms: row.get(4)?,
                })
            },
        )
        .map_err(Into::into)
}

pub fn list_tracks(
    connection: &Connection,
    view: &str,
    query: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<LibraryPage> {
    if let Some(query) = query.filter(|value| !value.trim().is_empty()) {
        return search_tracks(connection, query, offset, limit, view);
    }

    let order = match view {
        "recent" | "recently_added" => "added_at DESC, title COLLATE NOCASE",
        "favorites" => "favorite DESC, artist COLLATE NOCASE, album COLLATE NOCASE, track_number",
        "albums" => "album COLLATE NOCASE, disc_number, track_number, title COLLATE NOCASE",
        "artists" => "artist COLLATE NOCASE, album COLLATE NOCASE, disc_number, track_number",
        _ => "artist COLLATE NOCASE, album COLLATE NOCASE, disc_number, track_number",
    };
    let where_clause = if view == "favorites" {
        "WHERE favorite = 1"
    } else {
        ""
    };
    let total: u64 = connection.query_row(
        &format!("SELECT COUNT(*) FROM tracks {where_clause}"),
        [],
        |row| row.get(0),
    )?;
    let sql = format!(
        "SELECT {} FROM tracks {where_clause} ORDER BY {order} LIMIT ?1 OFFSET ?2",
        TRACK_COLUMNS
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(params![limit as i64, offset as i64], track_from_row)?;
    let items = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(LibraryPage {
        view: view.into(),
        items,
        total,
        offset,
        limit,
    })
}

pub fn search_tracks(
    connection: &Connection,
    query: &str,
    offset: u32,
    limit: u32,
    view: &str,
) -> ApiResult<LibraryPage> {
    let fts_query = fts_query(query);
    if fts_query.is_empty() {
        return list_tracks(connection, view, None, offset, limit);
    }

    let total: u64 = connection.query_row(
        "SELECT COUNT(*) FROM tracks_fts WHERE tracks_fts MATCH ?1",
        params![fts_query],
        |row| row.get(0),
    )?;
    let sql = format!(
        r#"
        SELECT {}
        FROM tracks_fts
        JOIN tracks t ON t.id = tracks_fts.id
        WHERE tracks_fts MATCH ?1
        ORDER BY rank, t.artist COLLATE NOCASE, t.album COLLATE NOCASE, t.track_number
        LIMIT ?2 OFFSET ?3
        "#,
        TRACK_COLUMNS_PREFIXED
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(
        params![fts_query, limit as i64, offset as i64],
        track_from_row,
    )?;
    let items = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(LibraryPage {
        view: view.into(),
        items,
        total,
        offset,
        limit,
    })
}

pub fn get_track(connection: &Connection, id: &str) -> ApiResult<Option<Track>> {
    let sql = format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id = ?1");
    connection
        .query_row(&sql, params![id], track_from_row)
        .optional()
        .map_err(Into::into)
}

pub fn playlists(connection: &Connection) -> ApiResult<Vec<PlaylistSummary>> {
    let mut statement = connection.prepare(
        r#"
        SELECT
          p.id, p.name, p.description, COUNT(pt.track_id),
          COALESCE(SUM(t.duration_ms), 0), p.updated_at
        FROM playlists p
        LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
        LEFT JOIN tracks t ON t.id = pt.track_id
        GROUP BY p.id
        ORDER BY p.updated_at DESC, p.name COLLATE NOCASE
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        let id: String = row.get(0)?;
        let artwork_urls = playlist_artworks(connection, &id).unwrap_or_default();
        Ok(PlaylistSummary {
            id,
            name: row.get(1)?,
            description: row.get(2)?,
            track_count: row.get(3)?,
            duration_ms: row.get(4)?,
            artwork_urls,
            updated_at: row.get(5)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

fn playlist_artworks(connection: &Connection, playlist_id: &str) -> ApiResult<Vec<String>> {
    let mut statement = connection.prepare(
        r#"
        SELECT DISTINCT t.artwork_url
        FROM playlist_tracks pt
        JOIN tracks t ON t.id = pt.track_id
        WHERE pt.playlist_id = ?1 AND t.artwork_url IS NOT NULL
        ORDER BY pt.position
        LIMIT 4
        "#,
    )?;
    let rows = statement.query_map(params![playlist_id], |row| row.get(0))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn queue(connection: &Connection) -> ApiResult<QueuePayload> {
    let sql = format!(
        r#"
        SELECT q.position, {}
        FROM queue q
        JOIN tracks t ON t.id = q.track_id
        ORDER BY q.position
        "#,
        TRACK_COLUMNS_PREFIXED
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map([], |row| {
        Ok(QueueItem {
            position: row.get(0)?,
            track: track_from_row_offset(row, 1)?,
        })
    })?;
    let items = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(QueuePayload {
        total: items.len() as u64,
        items,
    })
}

pub fn lyrics(connection: &Connection, track_id: &str) -> ApiResult<LyricsPayload> {
    let result = connection
        .query_row(
            "SELECT text, source, synced FROM lyrics WHERE track_id = ?1",
            params![track_id],
            |row| {
                Ok(LyricsPayload {
                    track_id: track_id.into(),
                    text: Some(row.get(0)?),
                    source: row.get(1)?,
                    synced: row.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(result.unwrap_or_else(|| LyricsPayload {
        track_id: track_id.into(),
        text: None,
        source: None,
        synced: false,
    }))
}

fn fts_query(query: &str) -> String {
    query
        .split_whitespace()
        .map(|part| part.replace('"', "\"\""))
        .filter(|part| !part.is_empty())
        .map(|part| format!("\"{part}\"*"))
        .collect::<Vec<_>>()
        .join(" AND ")
}

const TRACK_COLUMNS: &str =
    "id, title, artist, album, duration_ms, path, artwork_url, track_number, disc_number, year, genre, favorite";
const TRACK_COLUMNS_PREFIXED: &str =
    "t.id, t.title, t.artist, t.album, t.duration_ms, t.path, t.artwork_url, t.track_number, t.disc_number, t.year, t.genre, t.favorite";

fn track_from_row(row: &Row<'_>) -> rusqlite::Result<Track> {
    track_from_row_offset(row, 0)
}

fn track_from_row_offset(row: &Row<'_>, offset: usize) -> rusqlite::Result<Track> {
    Ok(Track {
        id: row.get(offset)?,
        title: row.get(offset + 1)?,
        artist: row.get(offset + 2)?,
        album: row.get(offset + 3)?,
        duration_ms: row.get(offset + 4)?,
        path: row.get(offset + 5)?,
        artwork_url: row.get(offset + 6)?,
        track_number: row.get(offset + 7)?,
        disc_number: row.get(offset + 8)?,
        year: row.get(offset + 9)?,
        genre: row.get(offset + 10)?,
        favorite: row.get(offset + 11)?,
    })
}

pub fn first_track(connection: &Connection) -> ApiResult<Track> {
    let sql = format!("SELECT {TRACK_COLUMNS} FROM tracks ORDER BY added_at LIMIT 1");
    connection
        .query_row(&sql, [], track_from_row)
        .optional()?
        .ok_or_else(|| ApiError::not_found("the media library is empty"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&connection).unwrap();
        seed_demo_if_empty(&mut connection).unwrap();
        connection
    }

    #[test]
    fn stable_ids_ignore_windows_path_case_and_separator() {
        assert_eq!(
            stable_track_id(r"C:\Music\Album\Track.flac"),
            stable_track_id("c:/music/album/track.flac")
        );
    }

    #[test]
    fn seeded_database_supports_fts_prefix_search() {
        let connection = database();
        let page = search_tracks(&connection, "signal lum", 0, 20, "search").unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].title, "Signal Bloom");
    }

    #[test]
    fn real_snapshot_replaces_demo_only_when_completed() {
        let mut connection = database();
        begin_snapshot(&mut connection, "snapshot-1").unwrap();
        let tracks = vec![IncomingTrack {
            subsong: 0,
            title: "Real Track".into(),
            artist: "Real Artist".into(),
            album: "Real Album".into(),
            duration_ms: 123_000,
            path: r"D:\Music\Real Track.flac".into(),
            artwork_url: None,
            track_number: Some(1),
            disc_number: Some(1),
            year: Some(2026),
            genre: Some("Test".into()),
            favorite: false,
        }];

        let staged = ingest_snapshot_page(&mut connection, "snapshot-1", &tracks, false).unwrap();
        assert!(!staged.completed);
        assert_eq!(
            summary(&connection).unwrap().track_count,
            DEMO_TRACKS.len() as u64
        );

        let committed = ingest_snapshot_page(&mut connection, "snapshot-1", &[], true).unwrap();
        assert!(committed.completed);
        assert_eq!(summary(&connection).unwrap().track_count, 1);
        assert_eq!(
            search_tracks(&connection, "Real", 0, 10, "search")
                .unwrap()
                .items[0]
                .title,
            "Real Track"
        );
    }

    #[test]
    fn completed_empty_snapshot_clears_demo_cache() {
        let mut connection = database();
        begin_snapshot(&mut connection, "empty-snapshot").unwrap();

        let committed = ingest_snapshot_page(&mut connection, "empty-snapshot", &[], true).unwrap();

        assert!(committed.completed);
        assert_eq!(committed.track_count, 0);
        assert_eq!(summary(&connection).unwrap().track_count, 0);
        assert!(queue(&connection).unwrap().items.is_empty());
    }
}
