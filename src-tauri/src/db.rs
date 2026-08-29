use crate::{
    error::{ApiError, ApiResult},
    models::{
        AlbumPage, AlbumSummary, ArtistPage, ArtistSummary, LibraryPage, LibraryRoot,
        LibrarySummary, LibraryTrackLocation, LyricsPayload, MigrationLifecycle, MigrationStatus,
        PlaybackLastSession, PlaybackProgressRecord, PlaybackResumeItem, PlaybackResumeRecord,
        PlaybackSource, PlaylistItem, PlaylistItemsPage, PlaylistSummary, QueueItem, QueuePage,
        QueuePayload, TopArtistItem, Track,
    },
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Params, Row};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[cfg(test)]
use rusqlite::Transaction;

const LEGACY_DEMO_TRACK_PATH_PATTERN: &str = "demo://%";
const LEGACY_DEMO_PLAYLIST_IDS: [&str; 2] = ["demo-focus", "demo-night"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DatabaseHealth {
    Healthy,
    IntegrityCheckFailed { reason: String },
    ReadOnly { reason: String },
    Unavailable { reason: String },
}

impl DatabaseHealth {
    pub fn is_writable(&self) -> bool {
        matches!(self, Self::Healthy)
    }
}

pub struct OpenedDatabase {
    pub connection: Connection,
    pub health: DatabaseHealth,
}

#[cfg(test)]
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

pub fn open(path: &Path) -> ApiResult<OpenedDatabase> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if path.exists() {
        let read_only = match open_read_only(path) {
            Ok(connection) => connection,
            Err(error) => {
                return open_ephemeral_database(DatabaseHealth::Unavailable {
                    reason: bounded_health_reason(format!(
                        "database could not be opened for its preflight integrity check: {error}"
                    )),
                });
            }
        };
        if let Err(error) = quick_check(&read_only) {
            drop(read_only);
            // Keep the corrupt original byte-for-byte and use a query-only,
            // in-memory schema so the shell and diagnostics remain usable.
            return open_ephemeral_database(DatabaseHealth::IntegrityCheckFailed {
                reason: bounded_health_reason(error.to_string()),
            });
        }
    }

    let connection = match Connection::open(path) {
        Ok(connection) => connection,
        Err(error) => {
            return open_degraded_database(
                path,
                DatabaseHealth::ReadOnly {
                    reason: bounded_health_reason(format!(
                        "database passed its integrity check but writable access failed: {error}"
                    )),
                },
            );
        }
    };
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    if let Err(error) = migrate_and_verify(&connection) {
        drop(connection);
        let health = if error.code == "database_integrity_error" {
            DatabaseHealth::IntegrityCheckFailed {
                reason: bounded_health_reason(error.to_string()),
            }
        } else {
            DatabaseHealth::ReadOnly {
                reason: bounded_health_reason(format!(
                    "database migration was rolled back: {error}"
                )),
            }
        };
        return open_degraded_database(path, health);
    }
    if let Err(error) = connection.pragma_update(None, "journal_mode", "WAL") {
        drop(connection);
        return open_degraded_database(
            path,
            DatabaseHealth::ReadOnly {
                reason: bounded_health_reason(format!(
                    "database is healthy but WAL mode could not be enabled: {error}"
                )),
            },
        );
    }
    Ok(OpenedDatabase {
        connection,
        health: DatabaseHealth::Healthy,
    })
}

fn open_read_only(path: &Path) -> ApiResult<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    connection.pragma_update(None, "query_only", "ON")?;
    Ok(connection)
}

fn open_degraded_database(path: &Path, health: DatabaseHealth) -> ApiResult<OpenedDatabase> {
    match open_read_only(path) {
        Ok(connection) => Ok(OpenedDatabase { connection, health }),
        Err(error) => open_ephemeral_database(DatabaseHealth::Unavailable {
            reason: bounded_health_reason(format!(
                "the original database is unavailable even for read-only access: {error}"
            )),
        }),
    }
}

fn open_ephemeral_database(health: DatabaseHealth) -> ApiResult<OpenedDatabase> {
    let connection = Connection::open_in_memory()?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    migrate_and_verify(&connection)?;
    connection.pragma_update(None, "query_only", "ON")?;
    Ok(OpenedDatabase { connection, health })
}

fn bounded_health_reason(reason: impl AsRef<str>) -> String {
    const MAX_REASON_CHARS: usize = 512;
    let reason = reason.as_ref();
    if reason.chars().count() <= MAX_REASON_CHARS {
        reason.to_owned()
    } else {
        reason
            .chars()
            .take(MAX_REASON_CHARS.saturating_sub(3))
            .chain("...".chars())
            .collect()
    }
}

pub fn quick_check(connection: &Connection) -> ApiResult<()> {
    let mut statement = connection.prepare("PRAGMA quick_check")?;
    let mut rows = statement.query([])?;
    let mut findings = Vec::new();
    let mut reported_ok = false;
    while let Some(row) = rows.next()? {
        let finding = row.get::<_, String>(0)?;
        if finding.eq_ignore_ascii_case("ok") {
            reported_ok = true;
        } else {
            findings.push(finding);
        }
    }
    if findings.is_empty() && reported_ok {
        Ok(())
    } else {
        if findings.is_empty() {
            findings.push("quick_check returned no result".into());
        }
        Err(ApiError::new(
            "database_integrity_error",
            bounded_health_reason(findings.join("; ")),
        ))
    }
}

fn migrate_and_verify(connection: &Connection) -> ApiResult<()> {
    migrate_transactionally(connection)
}

fn migrate_transactionally(connection: &Connection) -> ApiResult<()> {
    let foreign_keys_enabled: bool =
        connection.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
    if foreign_keys_enabled {
        connection.pragma_update(None, "foreign_keys", "OFF")?;
    }
    if let Err(error) = connection.execute_batch("BEGIN IMMEDIATE") {
        if foreign_keys_enabled {
            let _ = connection.pragma_update(None, "foreign_keys", "ON");
        }
        return Err(error.into());
    }

    let migration = migrate_body(connection).and_then(|_| quick_check(connection));
    let result: ApiResult<()> = match migration {
        Ok(()) => match connection.execute_batch("COMMIT") {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = connection.execute_batch("ROLLBACK");
                Err(error.into())
            }
        },
        Err(error) => {
            if let Err(rollback_error) = connection.execute_batch("ROLLBACK") {
                tracing::error!(%rollback_error, "database migration rollback failed");
            }
            Err(error)
        }
    };
    let restore_foreign_keys = if foreign_keys_enabled {
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .map_err(ApiError::from)
    } else {
        Ok(())
    };
    match (result, restore_foreign_keys) {
        (Err(error), Err(restore_error)) => {
            tracing::error!(%restore_error, "could not restore database foreign-key enforcement");
            Err(error)
        }
        (Err(error), Ok(())) => Err(error),
        (Ok(()), Err(error)) => Err(error),
        (Ok(()), Ok(())) => Ok(()),
    }
}

#[cfg(test)]
fn migrate(connection: &Connection) -> ApiResult<()> {
    if connection.is_autocommit() {
        migrate_transactionally(connection)
    } else {
        migrate_body(connection)
    }
}

fn migrate_body(connection: &Connection) -> ApiResult<()> {
    connection.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          root_id TEXT,
          file_size INTEGER,
          modified_at TEXT,
          external INTEGER NOT NULL DEFAULT 0,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL,
          UNIQUE(path, subsong)
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
          id UNINDEXED,
          title,
          artist,
          album,
          genre,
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

        CREATE TABLE IF NOT EXISTS queue_generations (
          id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL,
          active INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS queue_generation_items (
          generation_id TEXT NOT NULL REFERENCES queue_generations(id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
          PRIMARY KEY (generation_id, position)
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

        CREATE TABLE IF NOT EXISTS playback_resume (
          context_id TEXT PRIMARY KEY,
          track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
          position_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          completed INTEGER NOT NULL DEFAULT 0,
          source_json TEXT
        );

        CREATE TABLE IF NOT EXISTS playback_resume_suppressed (
          context_id TEXT PRIMARY KEY
        );

        -- Deliberately has no foreign key: this is the last renderer/app session
        -- and must survive a library rescan long enough for startup to decide
        -- whether the referenced track still exists.
        CREATE TABLE IF NOT EXISTS playback_last_session (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          track_id TEXT NOT NULL,
          position_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          source_json TEXT,
          context_id TEXT
        );

        CREATE TABLE IF NOT EXISTS favorite_activity (
          track_id TEXT PRIMARY KEY,
          favorited_at TEXT NOT NULL
        );

        -- Deliberately has no foreign key. A managed-library rescan deletes
        -- renamed or moved files from `tracks`; CASCADE used to wipe every
        -- listening_daily row for that id. Queries join tracks, so orphans
        -- are harmless and the playback-count history must survive.
        CREATE TABLE IF NOT EXISTS listening_daily (
          track_id TEXT NOT NULL,
          local_day TEXT NOT NULL,
          listened_ms INTEGER NOT NULL DEFAULT 0,
          qualifying_plays INTEGER NOT NULL DEFAULT 0,
          last_played_at TEXT NOT NULL,
          PRIMARY KEY(track_id, local_day)
        );

        CREATE TABLE IF NOT EXISTS snapshot_tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          root_id TEXT,
          file_size INTEGER,
          modified_at TEXT,
          external INTEGER NOT NULL DEFAULT 0,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL,
          UNIQUE(path, subsong)
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist_track
          ON playlist_tracks(playlist_id, track_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_one_active_generation
          ON queue_generations(active) WHERE active = 1;
        CREATE INDEX IF NOT EXISTS idx_queue_generation_track
          ON queue_generation_items(generation_id, track_id);
        CREATE INDEX IF NOT EXISTS idx_playback_resume_updated
          ON playback_resume(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_favorite_activity_recent
          ON favorite_activity(favorited_at DESC);
        CREATE INDEX IF NOT EXISTS idx_listening_daily_day
          ON listening_daily(local_day, last_played_at DESC);
        CREATE INDEX IF NOT EXISTS idx_listening_daily_track
          ON listening_daily(track_id);
        "#,
    )?;
    let user_version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if user_version < 5 {
        // Rebuild before `ensure_track_schema_v2` may DROP `tracks`. Existing
        // libraries still have the CASCADE foreign key; removing it first
        // keeps history intact if that rebuild runs.
        rebuild_listening_daily_without_track_fk(connection)?;
    }
    if user_version < 2 {
        connection.pragma_update(None, "user_version", 2)?;
    }
    ensure_track_schema_v2(connection)?;
    ensure_fts_schema_v2(connection)?;
    ensure_queue_schema_v2(connection)?;
    ensure_playback_context_schema(connection)?;
    if user_version < 3 {
        // The application identifier and storage root intentionally survived
        // the product rename. Rewrite URLs persisted by the previous custom
        // protocol so the same database and artwork cache remain usable.
        connection.execute_batch(
            r#"
            UPDATE tracks
            SET artwork_url = replace(
              replace(artwork_url,
                'http://foobaka-art.localhost/',
                'http://phoobarium-art.localhost/'),
              'foobaka-art://localhost/',
              'phoobarium-art://localhost/'
            )
            WHERE artwork_url LIKE '%foobaka-art%';

            UPDATE snapshot_tracks
            SET artwork_url = replace(
              replace(artwork_url,
                'http://foobaka-art.localhost/',
                'http://phoobarium-art.localhost/'),
              'foobaka-art://localhost/',
              'phoobarium-art://localhost/'
            )
            WHERE artwork_url LIKE '%foobaka-art%';
            "#,
        )?;
        connection.pragma_update(None, "user_version", 3)?;
    }
    if user_version < 4 {
        connection.pragma_update(None, "user_version", 4)?;
    }
    if user_version < 5 {
        connection.pragma_update(None, "user_version", 5)?;
    }
    connection.execute_batch(
        r#"
        INSERT INTO favorite_activity(track_id, favorited_at)
        SELECT id, added_at FROM tracks
        WHERE favorite = 1
        ON CONFLICT(track_id) DO NOTHING;
        "#,
    )?;
    connection.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS library_roots (
          id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL,
          last_scan_at TEXT,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS scan_generations (
          id TEXT PRIMARY KEY,
          root_id TEXT NOT NULL REFERENCES library_roots(id) ON DELETE CASCADE,
          state TEXT NOT NULL,
          discovered_files INTEGER NOT NULL DEFAULT 0,
          imported_tracks INTEGER NOT NULL DEFAULT 0,
          rejected_files INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS scan_track_members (
          generation_id TEXT NOT NULL REFERENCES scan_generations(id) ON DELETE CASCADE,
          track_id TEXT NOT NULL,
          PRIMARY KEY (generation_id, track_id)
        );

        CREATE TABLE IF NOT EXISTS scan_rejections (
          root_id TEXT NOT NULL REFERENCES library_roots(id) ON DELETE CASCADE,
          path_key TEXT NOT NULL,
          file_size INTEGER NOT NULL,
          modified_at TEXT NOT NULL,
          PRIMARY KEY (root_id, path_key)
        );

        CREATE TABLE IF NOT EXISTS migration_runs (
          id TEXT PRIMARY KEY,
          source_path TEXT,
          state TEXT NOT NULL,
          phase TEXT NOT NULL,
          discovered_tracks INTEGER NOT NULL DEFAULT 0,
          imported_tracks INTEGER NOT NULL DEFAULT 0,
          imported_playlists INTEGER NOT NULL DEFAULT 0,
          missing_items INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          cancelled INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS migration_roots (
          migration_id TEXT NOT NULL REFERENCES migration_runs(id) ON DELETE CASCADE,
          path TEXT NOT NULL,
          PRIMARY KEY (migration_id, path)
        );

        CREATE TABLE IF NOT EXISTS migration_tracks (
          migration_id TEXT NOT NULL REFERENCES migration_runs(id) ON DELETE CASCADE,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          metadata_json TEXT NOT NULL,
          file_exists INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (migration_id, path, subsong)
        );

        CREATE TABLE IF NOT EXISTS migration_playlists (
          migration_id TEXT NOT NULL REFERENCES migration_runs(id) ON DELETE CASCADE,
          source_index INTEGER NOT NULL,
          name TEXT NOT NULL,
          PRIMARY KEY (migration_id, source_index)
        );

        CREATE TABLE IF NOT EXISTS migration_playlist_items (
          migration_id TEXT NOT NULL,
          source_index INTEGER NOT NULL,
          position INTEGER NOT NULL,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (migration_id, source_index, position),
          FOREIGN KEY (migration_id, source_index)
            REFERENCES migration_playlists(migration_id, source_index) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_root ON tracks(root_id);
        CREATE INDEX IF NOT EXISTS idx_tracks_location ON tracks(path, subsong);
        CREATE INDEX IF NOT EXISTS idx_tracks_library_order
          ON tracks(artist COLLATE NOCASE, album COLLATE NOCASE, disc_number, track_number, title COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_tracks_album_order
          ON tracks(album COLLATE NOCASE, disc_number, track_number, title COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_tracks_recent_order
          ON tracks(added_at DESC, title COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_scan_generations_root ON scan_generations(root_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_migration_runs_started ON migration_runs(started_at);
        "#,
    )?;
    Ok(())
}

fn ensure_queue_schema_v2(connection: &Connection) -> ApiResult<()> {
    let has_generation: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM queue_generations WHERE active=1)",
        [],
        |row| row.get(0),
    )?;
    if has_generation {
        return Ok(());
    }

    let owns_transaction = connection.is_autocommit();
    if owns_transaction {
        connection.execute_batch("BEGIN IMMEDIATE")?;
    }
    let result = (|| {
        let id = Uuid::new_v4().to_string();
        let revision = cache_revision(connection, "queue_revision")?;
        connection.execute(
            "INSERT INTO queue_generations(id, revision, active, created_at) VALUES (?1, ?2, 1, ?3)",
            params![id, revision, chrono::Utc::now().to_rfc3339()],
        )?;
        connection.execute(
            r#"
            INSERT INTO queue_generation_items(generation_id, position, track_id)
            SELECT ?1, position, track_id FROM queue ORDER BY position
            "#,
            params![id],
        )?;
        connection.execute("DELETE FROM queue", [])?;
        Ok(())
    })();
    if !owns_transaction {
        return result;
    }
    match result {
        Ok(()) => {
            connection.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(error) => {
            let _ = connection.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn rebuild_listening_daily_without_track_fk(connection: &Connection) -> ApiResult<()> {
    connection.execute_batch(
        r#"
        CREATE TABLE listening_daily_v5 (
          track_id TEXT NOT NULL,
          local_day TEXT NOT NULL,
          listened_ms INTEGER NOT NULL DEFAULT 0,
          qualifying_plays INTEGER NOT NULL DEFAULT 0,
          last_played_at TEXT NOT NULL,
          PRIMARY KEY(track_id, local_day)
        );
        INSERT INTO listening_daily_v5(
          track_id, local_day, listened_ms, qualifying_plays, last_played_at
        )
        SELECT track_id, local_day, listened_ms, qualifying_plays, last_played_at
        FROM listening_daily;
        DROP TABLE listening_daily;
        ALTER TABLE listening_daily_v5 RENAME TO listening_daily;
        CREATE INDEX IF NOT EXISTS idx_listening_daily_day
          ON listening_daily(local_day, last_played_at DESC);
        CREATE INDEX IF NOT EXISTS idx_listening_daily_track
          ON listening_daily(track_id);
        "#,
    )?;
    Ok(())
}

fn has_column(connection: &Connection, table: &str, column: &str) -> ApiResult<bool> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in rows {
        if name?.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_playback_context_schema(connection: &Connection) -> ApiResult<()> {
    if !has_column(connection, "playback_resume", "source_json")? {
        connection.execute(
            "ALTER TABLE playback_resume ADD COLUMN source_json TEXT",
            [],
        )?;
    }
    if !has_column(connection, "playback_resume", "context_id")? {
        connection.execute_batch(
            r#"
            CREATE TABLE playback_resume_v2 (
              context_id TEXT PRIMARY KEY,
              track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
              position_ms INTEGER NOT NULL,
              duration_ms INTEGER NOT NULL,
              updated_at TEXT NOT NULL,
              completed INTEGER NOT NULL DEFAULT 0,
              source_json TEXT
            );
            INSERT INTO playback_resume_v2(
              context_id, track_id, position_ms, duration_ms, updated_at, completed, source_json
            )
            SELECT COALESCE(source_json, 'legacy:' || track_id),
                   track_id, position_ms, duration_ms, updated_at, completed, source_json
            FROM playback_resume;
            DROP TABLE playback_resume;
            ALTER TABLE playback_resume_v2 RENAME TO playback_resume;
            CREATE INDEX IF NOT EXISTS idx_playback_resume_updated
              ON playback_resume(updated_at DESC);
            "#,
        )?;
    }
    if !has_column(connection, "playback_last_session", "source_json")? {
        connection.execute(
            "ALTER TABLE playback_last_session ADD COLUMN source_json TEXT",
            [],
        )?;
    }
    if !has_column(connection, "playback_last_session", "context_id")? {
        connection.execute(
            "ALTER TABLE playback_last_session ADD COLUMN context_id TEXT",
            [],
        )?;
    }
    connection.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS playback_resume_suppressed (
          context_id TEXT PRIMARY KEY
        );
        "#,
    )?;
    Ok(())
}

fn ensure_track_schema_v2(connection: &Connection) -> ApiResult<()> {
    if has_column(connection, "tracks", "subsong")? {
        return Ok(());
    }

    connection.execute_batch(
        r#"
        CREATE TABLE tracks_v2 (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          root_id TEXT,
          file_size INTEGER,
          modified_at TEXT,
          external INTEGER NOT NULL DEFAULT 0,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL,
          UNIQUE(path, subsong)
        );
        INSERT INTO tracks_v2 (
          id, title, artist, album, duration_ms, path, subsong, root_id,
          file_size, modified_at, external, artwork_url, track_number,
          disc_number, year, genre, favorite, added_at
        )
        SELECT
          id, title, artist, album, duration_ms, path, 0, NULL,
          NULL, NULL, 0, artwork_url, track_number,
          disc_number, year, genre, favorite, added_at
        FROM tracks;
        DROP TABLE tracks;
        ALTER TABLE tracks_v2 RENAME TO tracks;

        CREATE TABLE snapshot_tracks_v2 (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL,
          subsong INTEGER NOT NULL DEFAULT 0,
          root_id TEXT,
          file_size INTEGER,
          modified_at TEXT,
          external INTEGER NOT NULL DEFAULT 0,
          artwork_url TEXT,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          genre TEXT,
          favorite INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL,
          UNIQUE(path, subsong)
        );
        INSERT INTO snapshot_tracks_v2 (
          id, title, artist, album, duration_ms, path, subsong, root_id,
          file_size, modified_at, external, artwork_url, track_number,
          disc_number, year, genre, favorite, added_at
        )
        SELECT
          id, title, artist, album, duration_ms, path, 0, NULL,
          NULL, NULL, 0, artwork_url, track_number,
          disc_number, year, genre, favorite, added_at
        FROM snapshot_tracks;
        DROP TABLE snapshot_tracks;
        ALTER TABLE snapshot_tracks_v2 RENAME TO snapshot_tracks;

        CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
        "#,
    )?;
    Ok(())
}

fn ensure_fts_schema_v2(connection: &Connection) -> ApiResult<()> {
    if has_column(connection, "tracks_fts", "genre")? {
        return Ok(());
    }

    connection.execute_batch(
        r#"
        DROP TABLE tracks_fts;
        CREATE VIRTUAL TABLE tracks_fts USING fts5(
          id UNINDEXED,
          title,
          artist,
          album,
          genre,
          path,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        INSERT INTO tracks_fts(id, title, artist, album, genre, path)
        SELECT id, title, artist, album, COALESCE(genre, ''), path FROM tracks;
        "#,
    )?;
    Ok(())
}

#[cfg(test)]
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
            "INSERT INTO tracks_fts(id, title, artist, album, genre, path) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![stable_track_id(path), title, artist, album, genre, path],
        )?;
    }
    seed_playlists(&transaction)?;
    seed_queue(&transaction)?;
    seed_lyrics(&transaction)?;
    transaction.commit()?;
    Ok(())
}

#[cfg(test)]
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

#[cfg(test)]
fn seed_queue(transaction: &Transaction<'_>) -> ApiResult<()> {
    let generation_id: String = transaction.query_row(
        "SELECT id FROM queue_generations WHERE active=1",
        [],
        |row| row.get(0),
    )?;
    for (position, source_index) in [0_usize, 4, 7, 11].into_iter().enumerate() {
        transaction.execute(
            "INSERT INTO queue_generation_items(generation_id, position, track_id) VALUES (?1, ?2, ?3)",
            params![
                generation_id,
                position as i64,
                stable_track_id(DEMO_TRACKS[source_index].3)
            ],
        )?;
    }
    Ok(())
}

#[cfg(test)]
fn seed_lyrics(transaction: &Transaction<'_>) -> ApiResult<()> {
    let text = "[00:00.00] Signal Bloom\n[00:08.00] A quiet current under city light\n[00:18.00] We tune the dark until it answers\n[00:28.00] Follow the signal home";
    transaction.execute(
        "INSERT INTO lyrics(track_id, text, source, synced) VALUES (?1, ?2, 'Phoobarium demo', 1)",
        params![stable_track_id(DEMO_TRACKS[0].3), text],
    )?;
    Ok(())
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct LegacyDemoCleanup {
    pub tracks: usize,
    pub playlists: usize,
    pub fts_rows: usize,
}

impl LegacyDemoCleanup {
    pub fn total(&self) -> usize {
        self.tracks + self.playlists + self.fts_rows
    }
}

/// Removes prototype-only rows that shipped in the first local build.
///
/// A completed snapshot may legitimately contain zero tracks. Older builds
/// treated that state as a reason to seed the demo library again, while the
/// fixed demo playlist IDs survived the snapshot and caused startup to fail
/// with a primary-key violation. Production startup never seeds demo content;
/// this targeted cleanup makes affected caches recover without deleting real
/// library or playlist rows.
pub fn remove_legacy_demo_data(connection: &mut Connection) -> ApiResult<LegacyDemoCleanup> {
    let transaction = connection.transaction()?;
    let fts_rows = transaction.execute(
        "DELETE FROM tracks_fts WHERE path LIKE ?1",
        params![LEGACY_DEMO_TRACK_PATH_PATTERN],
    )?;
    let tracks = transaction.execute(
        "DELETE FROM tracks WHERE path LIKE ?1",
        params![LEGACY_DEMO_TRACK_PATH_PATTERN],
    )?;
    let playlists = transaction.execute(
        "DELETE FROM playlists WHERE id IN (?1, ?2)",
        params![LEGACY_DEMO_PLAYLIST_IDS[0], LEGACY_DEMO_PLAYLIST_IDS[1]],
    )?;
    transaction.commit()?;
    Ok(LegacyDemoCleanup {
        tracks,
        playlists,
        fts_rows,
    })
}

#[cfg(test)]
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
        track.id = stable_track_id_for_subsong(&track.path, track.subsong);
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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
    pub file_size: Option<u64>,
    #[serde(default)]
    pub modified_at: Option<String>,
    #[serde(default)]
    pub embedded_synced_lyrics: Option<String>,
    #[serde(default)]
    pub embedded_lyrics: Option<String>,
    #[serde(default)]
    pub lyrics_text: Option<String>,
    #[serde(default)]
    pub lyrics_source: Option<String>,
    #[serde(default)]
    pub lyrics_synced: bool,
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
pub struct ScanRejection {
    pub path_key: String,
    pub file_size: u64,
    pub modified_at: String,
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotIngestResult {
    pub accepted: usize,
    pub completed: bool,
    pub track_count: u64,
}

#[cfg(test)]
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

#[cfg(test)]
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
              id, title, artist, album, duration_ms, path, subsong, artwork_url,
              track_number, disc_number, year, genre, favorite, added_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, artist=excluded.artist, album=excluded.album,
              duration_ms=excluded.duration_ms, path=excluded.path,
              subsong=excluded.subsong, artwork_url=excluded.artwork_url,
              track_number=excluded.track_number,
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
                incoming.subsong,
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
              id, title, artist, album, duration_ms, path, subsong, root_id,
              file_size, modified_at, external, artwork_url, track_number,
              disc_number, year, genre, favorite, added_at
            )
            SELECT
              id, title, artist, album, duration_ms, path, subsong, root_id,
              file_size, modified_at, external, artwork_url, track_number,
              disc_number, year, genre, favorite, added_at
            FROM snapshot_tracks
            "#,
            [],
        )?;
        transaction.execute(
            r#"
            INSERT INTO tracks_fts(id, title, artist, album, genre, path)
            SELECT id, title, artist, album, COALESCE(genre, ''), path FROM snapshot_tracks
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
    let artist_count = derived_artist_count(connection)?;
    connection
        .query_row(
            r#"
            SELECT
              COUNT(*),
              COUNT(DISTINCT lower(album)),
              (SELECT COUNT(*) FROM playlists),
              COALESCE(SUM(duration_ms), 0),
              COALESCE(SUM(CASE WHEN favorite=1 THEN 1 ELSE 0 END), 0),
              (SELECT COUNT(*) FROM playlist_tracks),
              (SELECT COALESCE(SUM(t.duration_ms), 0)
                 FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id)
            FROM tracks
            "#,
            [],
            |row| {
                Ok(LibrarySummary {
                    track_count: row.get(0)?,
                    album_count: row.get(1)?,
                    artist_count,
                    playlist_count: row.get(2)?,
                    total_duration_ms: row.get(3)?,
                    favorite_count: row.get(4)?,
                    playlist_item_count: row.get(5)?,
                    playlist_duration_ms: row.get(6)?,
                    favorite_artwork_url: connection
                        .query_row(
                            r#"
                        SELECT t.artwork_url
                        FROM tracks t
                        LEFT JOIN favorite_activity fa ON fa.track_id = t.id
                        WHERE t.favorite = 1 AND t.artwork_url IS NOT NULL
                        ORDER BY COALESCE(fa.favorited_at, t.added_at) DESC, t.id
                        LIMIT 1
                        "#,
                            [],
                            |artwork| artwork.get(0),
                        )
                        .optional()?,
                    favorite_artwork_track_id: connection
                        .query_row(
                            r#"
                        SELECT t.id
                        FROM tracks t
                        LEFT JOIN favorite_activity fa ON fa.track_id = t.id
                        WHERE t.favorite = 1
                        ORDER BY COALESCE(fa.favorited_at, t.added_at) DESC, t.id
                        LIMIT 1
                        "#,
                            [],
                            |track| track.get(0),
                        )
                        .optional()?,
                    favorite_play_count: connection.query_row(
                        r#"
                        SELECT COALESCE(SUM(ld.qualifying_plays), 0)
                        FROM listening_daily ld
                        JOIN tracks t ON t.id = ld.track_id
                        WHERE t.favorite = 1
                        "#,
                        [],
                        |plays| plays.get(0),
                    )?,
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
    list_tracks_sorted(connection, view, query, None, offset, limit)
}

pub fn list_tracks_sorted(
    connection: &Connection,
    view: &str,
    query: Option<&str>,
    sort: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<LibraryPage> {
    if let Some(query) = query.filter(|value| !value.trim().is_empty()) {
        return search_tracks_sorted(connection, query, sort, offset, limit, view);
    }

    let order = track_order_clause(sort, view, "", false);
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
    search_tracks_sorted(connection, query, None, offset, limit, view)
}

pub fn search_tracks_sorted(
    connection: &Connection,
    query: &str,
    sort: Option<&str>,
    offset: u32,
    limit: u32,
    view: &str,
) -> ApiResult<LibraryPage> {
    let fts_query = fts_query(query);
    if fts_query.is_empty() {
        return list_tracks(connection, view, None, offset, limit);
    }

    let order = track_order_clause(sort, view, "t.", true);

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
        ORDER BY {order}
        LIMIT ?2 OFFSET ?3
        "#,
        TRACK_COLUMNS_PREFIXED,
        order = order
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

#[cfg(test)]
pub fn list_albums(
    connection: &Connection,
    query: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<AlbumPage> {
    list_albums_sorted(connection, query, None, offset, limit)
}

pub fn list_albums_sorted(
    connection: &Connection,
    query: Option<&str>,
    sort: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<AlbumPage> {
    let query = query.map(str::trim).filter(|value| !value.is_empty());
    let where_clause = if query.is_some() {
        "WHERE album LIKE '%' || ?1 || '%' OR artist LIKE '%' || ?1 || '%'"
    } else {
        ""
    };
    let count_sql =
        format!("SELECT COUNT(*) FROM (SELECT 1 FROM tracks {where_clause} GROUP BY lower(album))");
    let total: u64 = if let Some(query) = query {
        connection.query_row(&count_sql, params![query], |row| row.get(0))?
    } else {
        connection.query_row(&count_sql, [], |row| row.get(0))?
    };
    let order = match sort {
        Some("artist:asc") => "MIN(artist) COLLATE NOCASE, MIN(album) COLLATE NOCASE",
        Some("year:desc") => "COALESCE(MAX(year), 0) DESC, MIN(album) COLLATE NOCASE",
        Some("trackCount:desc") => "COUNT(*) DESC, MIN(album) COLLATE NOCASE",
        Some("recent:desc") => "MAX(added_at) DESC, MIN(album) COLLATE NOCASE",
        _ => "MIN(album) COLLATE NOCASE, MIN(artist) COLLATE NOCASE",
    };
    let item_sql = format!(
        r#"
        SELECT MIN(album),
               CASE WHEN COUNT(DISTINCT lower(artist)) = 1
                    THEN MIN(artist) ELSE '多位艺人' END,
               MAX(year), COUNT(*),
               COALESCE(SUM(duration_ms), 0), MAX(artwork_url), MIN(id)
        FROM tracks {where_clause}
        GROUP BY lower(album)
        ORDER BY {order}
        LIMIT ?{limit_parameter} OFFSET ?{offset_parameter}
        "#,
        limit_parameter = if query.is_some() { 2 } else { 1 },
        offset_parameter = if query.is_some() { 3 } else { 2 },
        order = order,
    );
    let mut statement = connection.prepare(&item_sql)?;
    let mapper = |row: &Row<'_>| {
        let title: String = row.get(0)?;
        let artist: String = row.get(1)?;
        Ok(AlbumSummary {
            // Soundtracks and compilations commonly use a different track
            // artist per song. Including that field split one album into many
            // cards and made a detail route stale during an in-progress scan.
            id: stable_collection_id("album", &title),
            title,
            artist,
            year: row.get(2)?,
            track_count: row.get(3)?,
            duration_ms: row.get(4)?,
            artwork_url: row.get(5)?,
            artwork_track_id: row.get(6)?,
        })
    };
    let items = if let Some(query) = query {
        statement
            .query_map(params![query, limit as i64, offset as i64], mapper)?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        statement
            .query_map(params![limit as i64, offset as i64], mapper)?
            .collect::<Result<Vec<_>, _>>()?
    };
    Ok(AlbumPage {
        items,
        total,
        offset,
        limit,
    })
}

#[cfg(test)]
pub fn list_artists(
    connection: &Connection,
    query: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<ArtistPage> {
    list_artists_sorted(connection, query, None, offset, limit)
}

fn unique_artist_tokens(tokens: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    tokens
        .into_iter()
        .filter(|token| seen.insert(token.to_lowercase()))
        .collect()
}

fn contributor_names(raw: &str) -> Vec<String> {
    let normalized = raw.trim();
    if normalized.eq_ignore_ascii_case("AC/DC") || normalized.is_empty() {
        return vec![normalized.to_string()];
    }
    let tokens = normalized
        .split(|character| matches!(character, '/' | '／' | '、' | ';' | '；'))
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(ToOwned::to_owned)
        .collect::<Vec<_>>();
    if tokens.len() > 1 {
        return unique_artist_tokens(tokens);
    }
    vec![normalized.to_string()]
}

fn derived_artist_count(connection: &Connection) -> ApiResult<u64> {
    let mut statement = connection.prepare("SELECT artist FROM tracks")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut identities = HashSet::new();
    for row in rows {
        for name in contributor_names(&row?) {
            identities.insert(stable_collection_id("artist", &name));
        }
    }
    Ok(identities.len() as u64)
}

fn artist_credit_contains_id(raw: &str, artist_id: &str) -> bool {
    contributor_names(raw)
        .into_iter()
        .any(|name| stable_collection_id("artist", &name) == artist_id)
}

pub fn list_artists_sorted(
    connection: &Connection,
    query: Option<&str>,
    sort: Option<&str>,
    offset: u32,
    limit: u32,
) -> ApiResult<ArtistPage> {
    let query = query.map(str::trim).filter(|value| !value.is_empty());
    #[derive(Default)]
    struct Builder {
        name: String,
        albums: HashSet<String>,
        tracks: HashSet<String>,
        duration_ms: u64,
        artwork_url: Option<String>,
        artwork_track_id: Option<String>,
    }

    let mut statement = connection.prepare(
        "SELECT id, artist, album, duration_ms, artwork_url FROM tracks ORDER BY artist COLLATE NOCASE, id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, u64>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    })?;
    let query_lower = query.map(|value| value.to_lowercase());
    let mut summaries: HashMap<String, Builder> = HashMap::new();
    for row in rows {
        let (track_id, raw_artist, album, duration_ms, artwork_url) = row?;
        for name in contributor_names(&raw_artist) {
            if let Some(query) = &query_lower {
                if !name.to_lowercase().contains(query)
                    && !raw_artist.to_lowercase().contains(query)
                {
                    continue;
                }
            }
            let artist_id = stable_collection_id("artist", &name);
            let entry = summaries.entry(artist_id).or_insert_with(|| Builder {
                name: name.clone(),
                ..Default::default()
            });
            entry.albums.insert(album.to_lowercase());
            if entry.tracks.insert(track_id.clone()) {
                entry.duration_ms += duration_ms;
            }
            if entry.artwork_url.is_none() {
                entry.artwork_url = artwork_url.clone();
                entry.artwork_track_id = Some(track_id.clone());
            }
        }
    }
    let mut items = summaries
        .into_iter()
        .map(|(id, summary)| ArtistSummary {
            id,
            name: summary.name,
            album_count: summary.albums.len() as u64,
            track_count: summary.tracks.len() as u64,
            duration_ms: summary.duration_ms,
            artwork_url: summary.artwork_url,
            artwork_track_id: summary.artwork_track_id,
        })
        .collect::<Vec<_>>();
    items.sort_by(|left, right| match sort {
        Some("trackCount:desc") => right
            .track_count
            .cmp(&left.track_count)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase())),
        Some("albumCount:desc") => right
            .album_count
            .cmp(&left.album_count)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase())),
        _ => left.name.to_lowercase().cmp(&right.name.to_lowercase()),
    });
    let total = items.len() as u64;
    let items = items
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .collect();
    Ok(ArtistPage {
        items,
        total,
        offset,
        limit,
    })
}

#[cfg(test)]
pub fn locate_track(
    connection: &Connection,
    track_id: &str,
) -> ApiResult<Option<LibraryTrackLocation>> {
    locate_track_sorted(connection, track_id, "tracks", None, None)
}

pub fn locate_track_sorted(
    connection: &Connection,
    track_id: &str,
    view: &str,
    query: Option<&str>,
    sort: Option<&str>,
) -> ApiResult<Option<LibraryTrackLocation>> {
    if let Some(query) = query.filter(|value| !value.trim().is_empty()) {
        let fts_query = fts_query(query);
        if !fts_query.is_empty() {
            let order = track_order_clause(sort, view, "t.", true);
            let sql = format!(
                r#"
                SELECT track_index, {TRACK_COLUMNS}
                FROM (
                  SELECT ROW_NUMBER() OVER (ORDER BY {order}) - 1 AS track_index,
                         {TRACK_COLUMNS_PREFIXED}
                  FROM tracks_fts
                  JOIN tracks t ON t.id = tracks_fts.id
                  WHERE tracks_fts MATCH ?1
                )
                WHERE id=?2
                "#
            );
            return connection
                .query_row(&sql, params![fts_query, track_id], |row| {
                    track_location_from_row(row)
                })
                .optional()
                .map_err(Into::into);
        }
    }

    let order = track_order_clause(sort, view, "", false);
    let where_clause = if view == "favorites" {
        "WHERE favorite = 1"
    } else {
        ""
    };
    let sql = format!(
        r#"
        SELECT track_index, {TRACK_COLUMNS}
        FROM (
          SELECT ROW_NUMBER() OVER (ORDER BY {order}) - 1 AS track_index,
                 {TRACK_COLUMNS}
          FROM tracks {where_clause}
        )
        WHERE id=?1
        "#
    );
    connection
        .query_row(&sql, params![track_id], |row| track_location_from_row(row))
        .optional()
        .map_err(Into::into)
}

fn track_location_from_row(row: &Row<'_>) -> rusqlite::Result<LibraryTrackLocation> {
    let track = track_from_row_offset(row, 1)?;
    let artist_name = contributor_names(&track.artist)
        .into_iter()
        .next()
        .unwrap_or_else(|| track.artist.clone());
    Ok(LibraryTrackLocation {
        track_index: row.get(0)?,
        album_id: stable_collection_id("album", &track.album),
        artist_id: stable_collection_id("artist", &artist_name),
        track,
    })
}

fn track_order_clause(sort: Option<&str>, view: &str, prefix: &str, ranked: bool) -> String {
    let field = |name: &str| format!("{prefix}{name}");
    let order = match sort {
        Some("title:asc") => format!(
            "{} COLLATE NOCASE, {} COLLATE NOCASE, {} COLLATE NOCASE",
            field("title"),
            field("artist"),
            field("album")
        ),
        Some("artist:asc") => format!(
            "{} COLLATE NOCASE, {} COLLATE NOCASE, {}, {}",
            field("artist"),
            field("album"),
            field("disc_number"),
            field("track_number")
        ),
        Some("album:asc") => format!(
            "{} COLLATE NOCASE, {}, {}, {} COLLATE NOCASE",
            field("album"),
            field("disc_number"),
            field("track_number"),
            field("title")
        ),
        Some("year:desc") => format!(
            "COALESCE({}, 0) DESC, {} COLLATE NOCASE, {}, {}",
            field("year"),
            field("album"),
            field("disc_number"),
            field("track_number")
        ),
        Some("recent:desc") => format!(
            "{} DESC, {} COLLATE NOCASE",
            field("added_at"),
            field("title")
        ),
        _ if ranked => format!(
            "rank, {} COLLATE NOCASE, {} COLLATE NOCASE, {}",
            field("artist"),
            field("album"),
            field("track_number")
        ),
        _ => match view {
            "recent" | "recently_added" => format!(
                "{} DESC, {} COLLATE NOCASE",
                field("added_at"),
                field("title")
            ),
            "favorites" => format!(
                "{} DESC, {} COLLATE NOCASE, {} COLLATE NOCASE, {}",
                field("favorite"),
                field("artist"),
                field("album"),
                field("track_number")
            ),
            "albums" => format!(
                "{} COLLATE NOCASE, {}, {}, {} COLLATE NOCASE",
                field("album"),
                field("disc_number"),
                field("track_number"),
                field("title")
            ),
            _ => format!(
                "{} COLLATE NOCASE, {} COLLATE NOCASE, {}, {}",
                field("artist"),
                field("album"),
                field("disc_number"),
                field("track_number")
            ),
        },
    };
    format!("{order}, {}", field("id"))
}

pub fn set_favorite(connection: &Connection, track_id: &str, favorite: bool) -> ApiResult<Track> {
    let changed = connection.execute(
        "UPDATE tracks SET favorite=?2 WHERE id=?1",
        params![track_id, favorite],
    )?;
    if changed == 0 {
        return Err(ApiError::not_found(format!("unknown track: {track_id}")));
    }
    if favorite {
        connection.execute(
            r#"
            INSERT INTO favorite_activity(track_id, favorited_at)
            VALUES (?1, ?2)
            ON CONFLICT(track_id) DO UPDATE SET favorited_at=excluded.favorited_at
            "#,
            params![track_id, chrono::Utc::now().to_rfc3339()],
        )?;
    } else {
        connection.execute(
            "DELETE FROM favorite_activity WHERE track_id=?1",
            params![track_id],
        )?;
    }
    get_track(connection, track_id)?
        .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))
}

pub fn resolve_playback_source(
    connection: &Connection,
    source: &PlaybackSource,
) -> ApiResult<Vec<String>> {
    match source {
        PlaybackSource::Explicit { track_ids } => {
            for track_id in track_ids {
                if get_track(connection, track_id)?.is_none() {
                    return Err(ApiError::not_found(format!("unknown track: {track_id}")));
                }
            }
            Ok(track_ids.clone())
        }
        PlaybackSource::Playlist { playlist_id } => {
            ensure_playlist_exists(connection, playlist_id)?;
            collect_string_column(
                connection,
                "SELECT track_id FROM playlist_tracks WHERE playlist_id=?1 ORDER BY position",
                params![playlist_id],
            )
        }
        PlaybackSource::Search { query } => {
            let query = fts_query(query);
            if query.is_empty() {
                return Err(ApiError::invalid("search playback source cannot be empty"));
            }
            collect_string_column(
                connection,
                r#"
                SELECT t.id FROM tracks_fts
                JOIN tracks t ON t.id=tracks_fts.id
                WHERE tracks_fts MATCH ?1
                ORDER BY rank, t.artist COLLATE NOCASE, t.album COLLATE NOCASE,
                         COALESCE(t.disc_number, 0), COALESCE(t.track_number, 0), t.title COLLATE NOCASE
                "#,
                params![query],
            )
        }
        PlaybackSource::Library { view, query, sort } => {
            let view = view.as_deref().unwrap_or("tracks");
            if !matches!(
                view,
                "favorites"
                    | "recent"
                    | "recently_added"
                    | "tracks"
                    | "albums"
                    | "artists"
                    | "library"
            ) {
                return Err(ApiError::invalid(format!(
                    "unsupported library view: {view}"
                )));
            }
            if let Some(query) = query
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let query = fts_query(query);
                let order = track_order_clause(
                    sort.as_ref().and_then(|value| value.as_str()),
                    view,
                    "t.",
                    true,
                );
                let favorite_filter = if view == "favorites" {
                    "AND t.favorite=1"
                } else {
                    ""
                };
                let sql = format!(
                    r#"
                    SELECT t.id FROM tracks_fts
                    JOIN tracks t ON t.id=tracks_fts.id
                    WHERE tracks_fts MATCH ?1 {favorite_filter}
                    ORDER BY {order}
                    "#
                );
                return collect_string_column(connection, &sql, params![query]);
            }
            let where_clause = if view == "favorites" {
                "WHERE favorite=1"
            } else {
                ""
            };
            let order = track_order_clause(
                sort.as_ref().and_then(|value| value.as_str()),
                view,
                "",
                false,
            );
            let sql = format!("SELECT id FROM tracks {where_clause} ORDER BY {order}");
            collect_string_column(connection, &sql, [])
        }
        PlaybackSource::Album { album_id } => {
            let Some(album) = find_album_identity(connection, album_id)? else {
                return Err(ApiError::not_found(format!("unknown album: {album_id}")));
            };
            collect_string_column(
                connection,
                r#"
                SELECT id FROM tracks
                WHERE lower(album)=lower(?1)
                ORDER BY COALESCE(disc_number,0), COALESCE(track_number,0), title COLLATE NOCASE, id
                "#,
                params![album],
            )
        }
        PlaybackSource::Artist { artist_id } => {
            let ids = track_ids_for_artist_identity(connection, artist_id)?;
            if ids.is_empty() {
                return Err(ApiError::not_found(format!("unknown artist: {artist_id}")));
            };
            Ok(ids)
        }
    }
}

pub fn list_collection_tracks(
    connection: &Connection,
    source: &PlaybackSource,
    offset: u32,
    limit: u32,
) -> ApiResult<LibraryPage> {
    match source {
        PlaybackSource::Album { album_id } => {
            let Some(album) = find_album_identity(connection, album_id)? else {
                return Err(ApiError::not_found(format!("unknown album: {album_id}")));
            };
            let total = connection.query_row(
                "SELECT COUNT(*) FROM tracks WHERE lower(album)=lower(?1)",
                params![album],
                |row| row.get(0),
            )?;
            let sql = format!(
                "SELECT {TRACK_COLUMNS} FROM tracks
                 WHERE lower(album)=lower(?1)
                 ORDER BY COALESCE(disc_number,0), COALESCE(track_number,0), title COLLATE NOCASE, id
                 LIMIT ?2 OFFSET ?3"
            );
            let mut statement = connection.prepare(&sql)?;
            let items = statement
                .query_map(params![album, limit as i64, offset as i64], track_from_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(LibraryPage {
                view: "album".into(),
                items,
                total,
                offset,
                limit,
            })
        }
        PlaybackSource::Artist { artist_id } => {
            let ids = track_ids_for_artist_identity(connection, artist_id)?;
            if ids.is_empty() {
                return Err(ApiError::not_found(format!("unknown artist: {artist_id}")));
            };
            let total = ids.len() as u64;
            let items = ids
                .into_iter()
                .skip(offset as usize)
                .take(limit as usize)
                .map(|id| {
                    get_track(connection, &id)?
                        .ok_or_else(|| ApiError::not_found(format!("unknown track: {id}")))
                })
                .collect::<ApiResult<Vec<_>>>()?;
            Ok(LibraryPage {
                view: "artist".into(),
                items,
                total,
                offset,
                limit,
            })
        }
        _ => Err(ApiError::invalid(
            "collection detail supports album and artist sources only",
        )),
    }
}

pub fn track_locations_for_ids(
    connection: &Connection,
    track_ids: &[String],
) -> ApiResult<Vec<(String, u32)>> {
    track_ids
        .iter()
        .map(|track_id| {
            track_location(connection, track_id)?
                .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))
        })
        .collect()
}

pub fn artwork_candidate_locations(
    connection: &Connection,
    track_id: &str,
) -> ApiResult<Vec<(String, u32)>> {
    let Some((album, artist)) = connection
        .query_row(
            "SELECT album, artist FROM tracks WHERE id = ?1",
            params![track_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
    else {
        return Ok(Vec::new());
    };
    let mut statement = connection.prepare(
        r#"
        SELECT path, subsong
        FROM tracks
        WHERE album = ?1
        ORDER BY
          CASE WHEN id = ?2 THEN 0 WHEN artist = ?3 THEN 1 ELSE 2 END,
          COALESCE(disc_number, 0), COALESCE(track_number, 0), title COLLATE NOCASE
        LIMIT 16
        "#,
    )?;
    let rows = statement.query_map(params![album, track_id, artist], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
    })?;
    let mut candidates = Vec::new();
    for row in rows {
        let candidate = row?;
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    Ok(candidates)
}

/// Return stable sibling ids that can reuse an already-generated on-disk
/// thumbnail for this album. The artwork service only probes the filesystem;
/// it does not decode, copy, or retain another bitmap.
pub fn artwork_album_sibling_ids(
    connection: &Connection,
    track_id: &str,
) -> ApiResult<Vec<String>> {
    let album = connection
        .query_row(
            "SELECT album FROM tracks WHERE id = ?1",
            params![track_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(album) = album else {
        return Ok(Vec::new());
    };
    collect_string_column(
        connection,
        r#"
        SELECT id FROM tracks
        WHERE album = ?1 AND id <> ?2
        ORDER BY CASE WHEN artwork_url IS NOT NULL AND artwork_url <> '' THEN 0 ELSE 1 END,
                 COALESCE(disc_number, 0), COALESCE(track_number, 0), title COLLATE NOCASE
        LIMIT 64
        "#,
        params![album, track_id],
    )
}

pub fn playlists(connection: &Connection) -> ApiResult<Vec<PlaylistSummary>> {
    let mut statement = connection.prepare(
        r#"
        SELECT
          p.id, p.name, p.description, COUNT(pt.track_id),
          COALESCE(SUM(t.duration_ms), 0),
          (
            SELECT COALESCE(SUM(ld.qualifying_plays), 0)
            FROM listening_daily ld
            WHERE EXISTS (
              SELECT 1 FROM playlist_tracks unique_pt
              WHERE unique_pt.playlist_id = p.id AND unique_pt.track_id = ld.track_id
            )
          ),
          p.updated_at
        FROM playlists p
        LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
        LEFT JOIN tracks t ON t.id = pt.track_id
        GROUP BY p.id
        ORDER BY p.updated_at DESC, p.name COLLATE NOCASE
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        let id: String = row.get(0)?;
        Ok(PlaylistSummary {
            id,
            name: row.get(1)?,
            description: row.get(2)?,
            track_count: row.get(3)?,
            duration_ms: row.get(4)?,
            artwork_urls: Vec::new(),
            play_count: row.get(5)?,
            updated_at: row.get(6)?,
        })
    })?;
    let mut summaries = rows.collect::<Result<Vec<_>, _>>()?;
    let artwork_by_playlist = playlist_artworks_batch(connection)?;
    for summary in &mut summaries {
        summary.artwork_urls = artwork_by_playlist
            .get(&summary.id)
            .cloned()
            .unwrap_or_default();
    }
    Ok(summaries)
}

pub fn playlist_items(
    connection: &Connection,
    playlist_id: &str,
    offset: u32,
    limit: u32,
) -> ApiResult<PlaylistItemsPage> {
    ensure_playlist_exists(connection, playlist_id)?;
    let total: u64 = connection.query_row(
        "SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=?1",
        params![playlist_id],
        |row| row.get(0),
    )?;
    let sql = format!(
        r#"
        SELECT pt.position, {TRACK_COLUMNS_PREFIXED}
        FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id
        WHERE pt.playlist_id=?1
        ORDER BY pt.position
        LIMIT ?2 OFFSET ?3
        "#
    );
    let mut statement = connection.prepare(&sql)?;
    let items = statement
        .query_map(params![playlist_id, limit as i64, offset as i64], |row| {
            Ok(PlaylistItem {
                position: row.get(0)?,
                track: track_from_row_offset(row, 1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(PlaylistItemsPage {
        items,
        total,
        offset,
        limit,
    })
}

pub fn create_playlist(
    connection: &Connection,
    requested_name: &str,
    description: Option<&str>,
) -> ApiResult<PlaylistSummary> {
    let name = available_playlist_name(connection, requested_name, None)?;
    let id = Uuid::new_v4().to_string();
    connection.execute(
        "INSERT INTO playlists(id, name, description, updated_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, description, chrono::Utc::now().to_rfc3339()],
    )?;
    playlist_summary(connection, &id)
}

pub fn create_playlist_with_tracks(
    connection: &mut Connection,
    requested_name: &str,
    description: Option<&str>,
    track_ids: &[String],
) -> ApiResult<PlaylistSummary> {
    if track_ids.is_empty() {
        return Err(ApiError::invalid(
            "cannot create a playlist from an empty queue",
        ));
    }
    for track_id in track_ids {
        if get_track(connection, track_id)?.is_none() {
            return Err(ApiError::not_found(format!("unknown track: {track_id}")));
        }
    }
    let name = available_playlist_name(connection, requested_name, None)?;
    let id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let transaction = connection.transaction()?;
    transaction.execute(
        "INSERT INTO playlists(id, name, description, updated_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, description, now],
    )?;
    for (position, track_id) in track_ids.iter().enumerate() {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
            params![id, track_id, position as u64],
        )?;
    }
    transaction.commit()?;
    playlist_summary(connection, &id)
}

pub fn rename_playlist(
    connection: &Connection,
    playlist_id: &str,
    requested_name: &str,
) -> ApiResult<PlaylistSummary> {
    ensure_playlist_exists(connection, playlist_id)?;
    let name = available_playlist_name(connection, requested_name, Some(playlist_id))?;
    connection.execute(
        "UPDATE playlists SET name=?2, updated_at=?3 WHERE id=?1",
        params![playlist_id, name, chrono::Utc::now().to_rfc3339()],
    )?;
    playlist_summary(connection, playlist_id)
}

pub fn delete_playlist(connection: &Connection, playlist_id: &str) -> ApiResult<bool> {
    Ok(connection.execute("DELETE FROM playlists WHERE id=?1", params![playlist_id])? > 0)
}

pub fn add_playlist_tracks(
    connection: &mut Connection,
    playlist_id: &str,
    track_ids: &[String],
) -> ApiResult<PlaylistSummary> {
    ensure_playlist_exists(connection, playlist_id)?;
    for track_id in track_ids {
        if get_track(connection, track_id)?.is_none() {
            return Err(ApiError::not_found(format!("unknown track: {track_id}")));
        }
    }
    let transaction = connection.transaction()?;
    let mut position: u64 = transaction.query_row(
        "SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=?1",
        params![playlist_id],
        |row| row.get(0),
    )?;
    for track_id in track_ids {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
            params![playlist_id, track_id, position],
        )?;
        position += 1;
    }
    transaction.execute(
        "UPDATE playlists SET updated_at=?2 WHERE id=?1",
        params![playlist_id, chrono::Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    playlist_summary(connection, playlist_id)
}

pub fn remove_playlist_items(
    connection: &mut Connection,
    playlist_id: &str,
    positions: &[u64],
) -> ApiResult<PlaylistSummary> {
    ensure_playlist_exists(connection, playlist_id)?;
    let current = collect_string_column(
        connection,
        "SELECT track_id FROM playlist_tracks WHERE playlist_id=?1 ORDER BY position",
        params![playlist_id],
    )?;
    let positions = positions
        .iter()
        .copied()
        .collect::<std::collections::BTreeSet<_>>();
    if let Some(position) = positions
        .iter()
        .find(|position| **position >= current.len() as u64)
    {
        return Err(ApiError::invalid(format!(
            "playlist position is out of range: {position}"
        )));
    }
    let retained = current
        .into_iter()
        .enumerate()
        .filter_map(|(index, track_id)| (!positions.contains(&(index as u64))).then_some(track_id))
        .collect::<Vec<_>>();
    let transaction = connection.transaction()?;
    transaction.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id=?1",
        params![playlist_id],
    )?;
    for (position, track_id) in retained.iter().enumerate() {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
            params![playlist_id, track_id, position as u64],
        )?;
    }
    transaction.execute(
        "UPDATE playlists SET updated_at=?2 WHERE id=?1",
        params![playlist_id, chrono::Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    playlist_summary(connection, playlist_id)
}

pub fn move_playlist_item(
    connection: &mut Connection,
    playlist_id: &str,
    from_position: u64,
    to_position: u64,
    expected_track_id: Option<&str>,
) -> ApiResult<PlaylistSummary> {
    ensure_playlist_exists(connection, playlist_id)?;
    let mut current = collect_string_column(
        connection,
        "SELECT track_id FROM playlist_tracks WHERE playlist_id=?1 ORDER BY position",
        params![playlist_id],
    )?;
    let length = current.len() as u64;
    if from_position >= length || to_position >= length {
        return Err(ApiError::invalid("playlist move position is out of range"));
    }
    if expected_track_id.is_some_and(|expected| {
        current
            .get(from_position as usize)
            .is_none_or(|track_id| track_id != expected)
    }) {
        return Err(ApiError::new(
            "STATE_CONFLICT",
            "歌单顺序已更新，请重试刚才的操作",
        ));
    }
    if from_position == to_position {
        return playlist_summary(connection, playlist_id);
    }

    let item = current.remove(from_position as usize);
    current.insert(to_position as usize, item);
    let transaction = connection.transaction()?;
    transaction.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id=?1",
        params![playlist_id],
    )?;
    for (position, track_id) in current.iter().enumerate() {
        transaction.execute(
            "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
            params![playlist_id, track_id, position as u64],
        )?;
    }
    transaction.execute(
        "UPDATE playlists SET updated_at=?2 WHERE id=?1",
        params![playlist_id, chrono::Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    playlist_summary(connection, playlist_id)
}

fn playlist_summary(connection: &Connection, playlist_id: &str) -> ApiResult<PlaylistSummary> {
    let summary = connection
        .query_row(
            r#"
            SELECT p.id, p.name, p.description, COUNT(pt.track_id),
                   COALESCE(SUM(t.duration_ms), 0),
                   (
                     SELECT COALESCE(SUM(ld.qualifying_plays), 0)
                     FROM listening_daily ld
                     WHERE EXISTS (
                       SELECT 1 FROM playlist_tracks unique_pt
                       WHERE unique_pt.playlist_id = p.id AND unique_pt.track_id = ld.track_id
                     )
                   ),
                   p.updated_at
            FROM playlists p
            LEFT JOIN playlist_tracks pt ON pt.playlist_id=p.id
            LEFT JOIN tracks t ON t.id=pt.track_id
            WHERE p.id=?1 GROUP BY p.id
            "#,
            params![playlist_id],
            |row| {
                Ok(PlaylistSummary {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    track_count: row.get(3)?,
                    duration_ms: row.get(4)?,
                    artwork_urls: Vec::new(),
                    play_count: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("unknown playlist: {playlist_id}")))?;
    Ok(PlaylistSummary {
        artwork_urls: playlist_artworks(connection, playlist_id)?,
        ..summary
    })
}

fn ensure_playlist_exists(connection: &Connection, playlist_id: &str) -> ApiResult<()> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM playlists WHERE id=?1)",
        params![playlist_id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(ApiError::not_found(format!(
            "unknown playlist: {playlist_id}"
        )))
    }
}

fn available_playlist_name(
    connection: &Connection,
    requested: &str,
    exclude_id: Option<&str>,
) -> ApiResult<String> {
    let mut statement = connection.prepare(
        "SELECT name FROM playlists WHERE (?1 IS NULL OR id<>?1) ORDER BY name COLLATE NOCASE",
    )?;
    let names = statement
        .query_map(params![exclude_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(unique_playlist_name(requested, &names))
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

fn playlist_artworks_batch(connection: &Connection) -> ApiResult<HashMap<String, Vec<String>>> {
    let mut statement = connection.prepare(
        r#"
        SELECT pt.playlist_id, t.artwork_url
        FROM playlist_tracks pt
        JOIN tracks t ON t.id = pt.track_id
        WHERE t.artwork_url IS NOT NULL
        GROUP BY pt.playlist_id, pt.position, t.artwork_url
        ORDER BY pt.playlist_id, pt.position
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut result: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (playlist_id, artwork_url) = row?;
        let urls = result.entry(playlist_id).or_default();
        if urls.len() < 4 && !urls.iter().any(|value| value == &artwork_url) {
            urls.push(artwork_url);
        }
    }
    Ok(result)
}

pub fn queue(connection: &Connection) -> ApiResult<QueuePayload> {
    let (generation_id, revision) = active_queue_generation(connection)?;
    let sql = format!(
        r#"
        SELECT q.position, {}
        FROM queue_generation_items q
        JOIN tracks t ON t.id = q.track_id
        WHERE q.generation_id=?1 ORDER BY q.position
        "#,
        TRACK_COLUMNS_PREFIXED
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(params![generation_id], |row| {
        Ok(QueueItem {
            position: row.get(0)?,
            track: track_from_row_offset(row, 1)?,
        })
    })?;
    let items = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(QueuePayload {
        total: items.len() as u64,
        items,
        revision,
    })
}

pub fn queue_page(
    connection: &Connection,
    offset: u32,
    limit: u32,
    autoplay_similar: bool,
) -> ApiResult<QueuePage> {
    let (generation_id, revision) = active_queue_generation(connection)?;
    let total: u64 = connection.query_row(
        "SELECT COUNT(*) FROM queue_generation_items WHERE generation_id=?1",
        params![generation_id],
        |row| row.get(0),
    )?;
    let sql = format!(
        r#"
        SELECT q.position, {TRACK_COLUMNS_PREFIXED}
        FROM queue_generation_items q JOIN tracks t ON t.id=q.track_id
        WHERE q.generation_id=?1 ORDER BY q.position
        LIMIT ?2 OFFSET ?3
        "#
    );
    let mut statement = connection.prepare(&sql)?;
    let items = statement
        .query_map(params![generation_id, limit as i64, offset as i64], |row| {
            Ok(QueueItem {
                position: row.get(0)?,
                track: track_from_row_offset(row, 1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(QueuePage {
        items,
        total,
        offset,
        limit,
        revision,
        current_index: None,
        autoplay_similar,
        changed_count: 0,
    })
}

#[cfg(test)]
pub fn replace_queue(connection: &mut Connection, track_ids: &[String]) -> ApiResult<QueuePayload> {
    replace_queue_with_revision(connection, track_ids, None)
}

pub fn replace_queue_with_revision(
    connection: &mut Connection,
    track_ids: &[String],
    requested_revision: Option<u64>,
) -> ApiResult<QueuePayload> {
    let transaction = connection.transaction()?;
    for track_id in track_ids {
        let exists: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM tracks WHERE id=?1)",
            params![track_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(ApiError::not_found(format!("unknown track: {track_id}")));
        }
    }
    let current_revision = active_queue_generation(&transaction)?.1;
    let revision = requested_revision.unwrap_or(current_revision + 1);
    let generation_id = Uuid::new_v4().to_string();
    transaction.execute(
        "INSERT INTO queue_generations(id, revision, active, created_at) VALUES (?1, ?2, 0, ?3)",
        params![generation_id, revision, chrono::Utc::now().to_rfc3339()],
    )?;
    for (position, track_id) in track_ids.iter().enumerate() {
        transaction.execute(
            "INSERT INTO queue_generation_items(generation_id, position, track_id) VALUES (?1, ?2, ?3)",
            params![generation_id, position as u64, track_id],
        )?;
    }
    transaction.execute("UPDATE queue_generations SET active=0 WHERE active=1", [])?;
    transaction.execute(
        "UPDATE queue_generations SET active=1 WHERE id=?1",
        params![generation_id],
    )?;
    transaction.execute(
        r#"
        INSERT INTO cache_meta(key, value) VALUES ('queue_revision', ?1)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
        "#,
        params![revision.to_string()],
    )?;
    transaction.execute("DELETE FROM queue_generations WHERE active=0", [])?;
    transaction.commit()?;
    queue(connection)
}

pub fn queue_track_ids(connection: &Connection) -> ApiResult<Vec<String>> {
    let (generation_id, _) = active_queue_generation(connection)?;
    collect_string_column(
        connection,
        "SELECT track_id FROM queue_generation_items WHERE generation_id=?1 ORDER BY position",
        params![generation_id],
    )
}

pub fn similar_track_candidates(
    connection: &Connection,
    seed_track_ids: &[String],
    excluded_track_ids: &[String],
    limit: usize,
) -> ApiResult<Vec<String>> {
    similar_track_candidates_at(
        connection,
        seed_track_ids,
        excluded_track_ids,
        limit,
        chrono::Utc::now(),
        &mut crate::heartbeat::random_unit,
    )
}

#[cfg(test)]
pub fn similar_track_candidates_with_sampler(
    connection: &Connection,
    seed_track_ids: &[String],
    excluded_track_ids: &[String],
    limit: usize,
    now: chrono::DateTime<chrono::Utc>,
    next_unit: &mut dyn FnMut() -> f64,
) -> ApiResult<Vec<String>> {
    similar_track_candidates_at(
        connection,
        seed_track_ids,
        excluded_track_ids,
        limit,
        now,
        next_unit,
    )
}

fn similar_track_candidates_at(
    connection: &Connection,
    seed_track_ids: &[String],
    excluded_track_ids: &[String],
    limit: usize,
    now: chrono::DateTime<chrono::Utc>,
    next_unit: &mut dyn FnMut() -> f64,
) -> ApiResult<Vec<String>> {
    let mut seeds = Vec::new();
    for seed_id in seed_track_ids {
        if let Some(track) = get_track(connection, seed_id)? {
            seeds.push(crate::heartbeat::SeedProfile {
                id: track.id,
                artist: track.artist,
                album: track.album,
                genre: track.genre,
                year: track.year,
            });
        }
    }
    if seeds.is_empty() {
        let label = seed_track_ids
            .first()
            .map(String::as_str)
            .unwrap_or("missing seed");
        return Err(ApiError::not_found(format!("unknown track: {label}")));
    }

    let mut history = HashMap::<String, (i64, Option<String>)>::new();
    {
        let mut statement = connection.prepare(
            r#"
            SELECT track_id, COALESCE(SUM(qualifying_plays), 0), MAX(last_played_at)
            FROM listening_daily
            GROUP BY track_id
            "#,
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (track_id, plays, last_played_at) = row?;
            history.insert(track_id, (plays, last_played_at));
        }
    }

    let mut statement =
        connection.prepare("SELECT id, artist, album, genre, year, favorite FROM tracks")?;
    let profiles = statement
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let (qualifying_plays, last_played_at) = history.get(&id).cloned().unwrap_or((0, None));
            Ok(crate::heartbeat::TrackProfile {
                id,
                artist: row.get(1)?,
                album: row.get(2)?,
                genre: row.get(3)?,
                year: row.get(4)?,
                favorite: row.get(5)?,
                qualifying_plays,
                last_played_at,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let seed_ids = seeds
        .iter()
        .map(|seed| seed.id.clone())
        .collect::<HashSet<_>>();
    let scored = profiles
        .into_iter()
        .filter(|profile| !seed_ids.contains(&profile.id))
        .map(|profile| {
            let score = crate::heartbeat::score_track(&seeds, &profile, now);
            (profile, score)
        })
        .collect::<Vec<_>>();
    let excluded = excluded_track_ids.iter().cloned().collect::<HashSet<_>>();
    Ok(crate::heartbeat::pick_heartbeat_batch(
        scored, &excluded, &seed_ids, limit, next_unit,
    ))
}

#[cfg(test)]
pub fn remove_queue_item(connection: &mut Connection, position: u64) -> ApiResult<QueuePayload> {
    let mut ids = queue_track_ids(connection)?;
    if position >= ids.len() as u64 {
        return Err(ApiError::invalid(format!(
            "queue position is out of range: {position}"
        )));
    }
    ids.remove(position as usize);
    replace_queue(connection, &ids)
}

#[cfg(test)]
pub fn move_queue_item(
    connection: &mut Connection,
    from_position: u64,
    to_position: u64,
) -> ApiResult<QueuePayload> {
    let mut ids = queue_track_ids(connection)?;
    let length = ids.len() as u64;
    if from_position >= length || to_position >= length {
        return Err(ApiError::invalid("queue move position is out of range"));
    }
    if from_position != to_position {
        let item = ids.remove(from_position as usize);
        ids.insert(to_position as usize, item);
    }
    replace_queue(connection, &ids)
}

fn active_queue_generation(connection: &Connection) -> ApiResult<(String, u64)> {
    connection
        .query_row(
            "SELECT id, revision FROM queue_generations WHERE active=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(Into::into)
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

pub fn set_lyrics(
    connection: &Connection,
    track_id: &str,
    text: &str,
    source: &str,
    synced: bool,
) -> ApiResult<()> {
    connection.execute(
        r#"
        INSERT INTO lyrics(track_id, text, source, synced)
        VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(track_id) DO UPDATE SET
          text=excluded.text, source=excluded.source, synced=excluded.synced
        "#,
        params![track_id, text, source, synced],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct LibraryRootRecord {
    pub root: LibraryRoot,
    pub path: PathBuf,
}

pub fn list_library_roots(connection: &Connection) -> ApiResult<Vec<LibraryRoot>> {
    Ok(list_library_root_records(connection)?
        .into_iter()
        .map(|record| record.root)
        .collect())
}

pub fn list_library_root_records(connection: &Connection) -> ApiResult<Vec<LibraryRootRecord>> {
    let mut statement = connection.prepare(
        r#"
        SELECT
          r.id, r.display_name, r.path, r.enabled, r.state,
          COUNT(t.id), r.last_scan_at, r.last_error
        FROM library_roots r
        LEFT JOIN tracks t ON t.root_id = r.id
        GROUP BY r.id
        ORDER BY r.display_name COLLATE NOCASE, r.created_at
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        Ok(LibraryRootRecord {
            root: LibraryRoot {
                id: row.get(0)?,
                display_name: row.get(1)?,
                enabled: row.get(3)?,
                state: row.get(4)?,
                track_count: row.get(5)?,
                last_scan_at: row.get(6)?,
                last_error: row.get(7)?,
            },
            path: PathBuf::from(row.get::<_, String>(2)?),
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn cached_tracks_for_root(
    connection: &Connection,
    root_id: &str,
) -> ApiResult<Vec<IncomingTrack>> {
    let mut statement = connection.prepare(
        r#"
        SELECT
          title, artist, album, duration_ms, path, subsong, artwork_url,
          track_number, disc_number, year, genre, favorite, file_size, modified_at,
          l.text, l.source, l.synced
        FROM tracks
        LEFT JOIN lyrics l ON l.track_id = tracks.id
        WHERE root_id=?1
        ORDER BY path, subsong
        "#,
    )?;
    let rows = statement.query_map(params![root_id], |row| {
        Ok(IncomingTrack {
            title: row.get(0)?,
            artist: row.get(1)?,
            album: row.get(2)?,
            duration_ms: row.get::<_, u64>(3)?,
            path: row.get(4)?,
            subsong: row.get(5)?,
            artwork_url: row.get(6)?,
            track_number: row.get(7)?,
            disc_number: row.get(8)?,
            year: row.get(9)?,
            genre: row.get(10)?,
            favorite: row.get(11)?,
            file_size: row.get(12)?,
            modified_at: row.get(13)?,
            embedded_synced_lyrics: None,
            embedded_lyrics: None,
            lyrics_text: row.get(14)?,
            lyrics_source: row.get(15)?,
            lyrics_synced: row.get::<_, Option<bool>>(16)?.unwrap_or(false),
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn cached_rejections_for_root(
    connection: &Connection,
    root_id: &str,
) -> ApiResult<Vec<ScanRejection>> {
    let mut statement = connection.prepare(
        r#"
        SELECT path_key, file_size, modified_at
        FROM scan_rejections
        WHERE root_id=?1
        ORDER BY path_key
        "#,
    )?;
    let rows = statement.query_map(params![root_id], |row| {
        Ok(ScanRejection {
            path_key: row.get(0)?,
            file_size: row.get(1)?,
            modified_at: row.get(2)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn get_library_root(
    connection: &Connection,
    root_id: &str,
) -> ApiResult<Option<LibraryRootRecord>> {
    connection
        .query_row(
            r#"
            SELECT
              r.id, r.display_name, r.path, r.enabled, r.state,
              (SELECT COUNT(*) FROM tracks t WHERE t.root_id = r.id),
              r.last_scan_at, r.last_error
            FROM library_roots r
            WHERE r.id = ?1
            "#,
            params![root_id],
            |row| {
                Ok(LibraryRootRecord {
                    root: LibraryRoot {
                        id: row.get(0)?,
                        display_name: row.get(1)?,
                        enabled: row.get(3)?,
                        state: row.get(4)?,
                        track_count: row.get(5)?,
                        last_scan_at: row.get(6)?,
                        last_error: row.get(7)?,
                    },
                    path: PathBuf::from(row.get::<_, String>(2)?),
                })
            },
        )
        .optional()
        .map_err(Into::into)
}

pub fn add_library_root(connection: &Connection, path: &Path) -> ApiResult<LibraryRoot> {
    let canonical = path.canonicalize().map_err(|error| {
        ApiError::new(
            "library_root_invalid",
            format!("could not open {}: {error}", path.display()),
        )
    })?;
    if !canonical.is_dir() {
        return Err(ApiError::invalid(
            "the selected media root is not a directory",
        ));
    }
    let normalized = canonical
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase();
    let id = Uuid::new_v5(&Uuid::NAMESPACE_URL, normalized.as_bytes()).to_string();
    let display_name = canonical
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("Media")
        .to_owned();
    connection.execute(
        r#"
        INSERT INTO library_roots (
          id, display_name, path, enabled, state, created_at
        ) VALUES (?1, ?2, ?3, 1, 'idle', ?4)
        ON CONFLICT(path) DO UPDATE SET
          enabled=1, display_name=excluded.display_name
        "#,
        params![
            id,
            display_name,
            canonical.to_string_lossy().into_owned(),
            chrono::Utc::now().to_rfc3339()
        ],
    )?;
    get_library_root(connection, &id)?
        .map(|record| record.root)
        .ok_or_else(|| ApiError::new("database_error", "library root was not persisted"))
}

pub fn remove_library_root(connection: &mut Connection, root_id: &str) -> ApiResult<bool> {
    let transaction = connection.transaction()?;
    transaction.execute(
        "DELETE FROM tracks_fts WHERE id IN (SELECT id FROM tracks WHERE root_id = ?1)",
        params![root_id],
    )?;
    let removed =
        transaction.execute("DELETE FROM library_roots WHERE id = ?1", params![root_id])?;
    // The foreign key from tracks to roots is intentionally soft so external
    // migration records can survive independently. Removing a managed root,
    // however, explicitly removes all of its library entries.
    transaction.execute("DELETE FROM tracks WHERE root_id = ?1", params![root_id])?;
    transaction.commit()?;
    Ok(removed > 0)
}

pub fn begin_scan_generation(connection: &Connection, root_id: &str) -> ApiResult<String> {
    if get_library_root(connection, root_id)?.is_none() {
        return Err(ApiError::not_found(format!(
            "unknown library root: {root_id}"
        )));
    }
    let id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    connection.execute(
        r#"
        INSERT INTO scan_generations(id, root_id, state, started_at)
        VALUES (?1, ?2, 'scanning', ?3)
        "#,
        params![id, root_id, now],
    )?;
    connection.execute(
        "UPDATE library_roots SET state='scanning', last_error=NULL WHERE id=?1",
        params![root_id],
    )?;
    Ok(id)
}

pub fn fail_scan_generation(
    connection: &Connection,
    generation_id: &str,
    root_id: &str,
    error: &str,
) -> ApiResult<()> {
    let now = chrono::Utc::now().to_rfc3339();
    connection.execute(
        r#"
        UPDATE scan_generations
        SET state='failed', error=?2, completed_at=?3
        WHERE id=?1
        "#,
        params![generation_id, error, now],
    )?;
    connection.execute(
        "UPDATE library_roots SET state='error', last_error=?2 WHERE id=?1",
        params![root_id, error],
    )?;
    Ok(())
}

pub fn complete_unchanged_root_scan(
    connection: &Connection,
    generation_id: &str,
    root_id: &str,
    discovered_files: u64,
    imported_tracks: u64,
    rejected_files: u64,
) -> ApiResult<()> {
    let transaction = connection.unchecked_transaction()?;
    let now = chrono::Utc::now().to_rfc3339();
    transaction.execute(
        r#"
        UPDATE scan_generations
        SET state='completed', discovered_files=?2, imported_tracks=?3,
            rejected_files=?4, completed_at=?5
        WHERE id=?1 AND root_id=?6
        "#,
        params![
            generation_id,
            discovered_files,
            imported_tracks,
            rejected_files,
            now,
            root_id
        ],
    )?;
    transaction.execute(
        r#"
        UPDATE library_roots
        SET state='ready', last_scan_at=?2, last_error=NULL
        WHERE id=?1
        "#,
        params![root_id, now],
    )?;
    transaction.execute(
        "DELETE FROM scan_track_members WHERE generation_id=?1",
        params![generation_id],
    )?;
    transaction.commit()?;
    Ok(())
}

pub fn commit_root_scan(
    connection: &mut Connection,
    generation_id: &str,
    root_id: &str,
    changed_tracks: &[IncomingTrack],
    unchanged_tracks: &[IncomingTrack],
    rejections: &[ScanRejection],
    discovered_files: u64,
    rejected_files: u64,
) -> ApiResult<u64> {
    let transaction = connection.transaction()?;
    transaction.execute(
        "DELETE FROM scan_track_members WHERE generation_id=?1",
        params![generation_id],
    )?;
    // Unchanged tracks (same size + mtime) already have identical rows in
    // tracks/tracks_fts/lyrics. They only need generation membership so the
    // deletion sweep below keeps them. Rewriting all of them held the single
    // DB connection lock for 12+ seconds per scan on a ~6k-track library,
    // which starved every UI command while files were being copied in.
    for incoming in unchanged_tracks {
        if incoming.path.trim().is_empty() {
            continue;
        }
        let id = stable_track_id_for_subsong(&incoming.path, incoming.subsong);
        transaction.execute(
            "INSERT OR IGNORE INTO scan_track_members(generation_id, track_id) VALUES (?1, ?2)",
            params![generation_id, id],
        )?;
    }
    for incoming in changed_tracks {
        if incoming.path.trim().is_empty() {
            continue;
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
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, path, subsong, root_id,
              file_size, modified_at, external, artwork_url, track_number,
              disc_number, year, genre, favorite, added_at
            ) VALUES (
              ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?13,
              ?14, ?15, ?16, ?17
            )
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, artist=excluded.artist, album=excluded.album,
              duration_ms=excluded.duration_ms, path=excluded.path,
              subsong=excluded.subsong, root_id=excluded.root_id, external=0,
              file_size=excluded.file_size, modified_at=excluded.modified_at,
              artwork_url=COALESCE(excluded.artwork_url, tracks.artwork_url),
              track_number=excluded.track_number, disc_number=excluded.disc_number,
              year=excluded.year, genre=excluded.genre
            "#,
            params![
                id,
                title,
                artist,
                album,
                incoming.duration_ms as i64,
                incoming.path,
                incoming.subsong,
                root_id,
                incoming.file_size,
                incoming.modified_at,
                incoming.artwork_url,
                incoming.track_number,
                incoming.disc_number,
                incoming.year,
                incoming.genre,
                incoming.favorite,
                chrono::Utc::now().to_rfc3339(),
            ],
        )?;
        transaction.execute("DELETE FROM tracks_fts WHERE id=?1", params![id])?;
        transaction.execute(
            "INSERT INTO tracks_fts(id, title, artist, album, genre, path) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, title, artist, album, incoming.genre, incoming.path],
        )?;
        transaction.execute(
            "INSERT OR IGNORE INTO scan_track_members(generation_id, track_id) VALUES (?1, ?2)",
            params![generation_id, id],
        )?;
        persist_lyrics(&transaction, &id, incoming)?;
    }

    transaction.execute(
        r#"
        DELETE FROM tracks_fts
        WHERE id IN (
          SELECT id FROM tracks
          WHERE root_id=?1
            AND id NOT IN (
              SELECT track_id FROM scan_track_members WHERE generation_id=?2
            )
        )
        "#,
        params![root_id, generation_id],
    )?;
    transaction.execute(
        r#"
        DELETE FROM tracks
        WHERE root_id=?1
          AND id NOT IN (
            SELECT track_id FROM scan_track_members WHERE generation_id=?2
          )
        "#,
        params![root_id, generation_id],
    )?;
    transaction.execute(
        "DELETE FROM scan_rejections WHERE root_id=?1",
        params![root_id],
    )?;
    for rejection in rejections {
        transaction.execute(
            r#"
            INSERT INTO scan_rejections(root_id, path_key, file_size, modified_at)
            VALUES (?1, ?2, ?3, ?4)
            "#,
            params![
                root_id,
                rejection.path_key,
                rejection.file_size,
                rejection.modified_at
            ],
        )?;
    }
    let imported_tracks: u64 = transaction.query_row(
        "SELECT COUNT(*) FROM scan_track_members WHERE generation_id=?1",
        params![generation_id],
        |row| row.get(0),
    )?;
    let now = chrono::Utc::now().to_rfc3339();
    transaction.execute(
        r#"
        UPDATE scan_generations
        SET state='completed', discovered_files=?2, imported_tracks=?3,
            rejected_files=?4, completed_at=?5
        WHERE id=?1
        "#,
        params![
            generation_id,
            discovered_files,
            imported_tracks,
            rejected_files,
            now
        ],
    )?;
    transaction.execute(
        r#"
        UPDATE library_roots
        SET state='ready', last_scan_at=?2, last_error=NULL
        WHERE id=?1
        "#,
        params![root_id, now],
    )?;
    transaction.execute(
        "DELETE FROM scan_track_members WHERE generation_id=?1",
        params![generation_id],
    )?;
    transaction.commit()?;
    Ok(imported_tracks)
}

fn persist_lyrics(
    connection: &Connection,
    track_id: &str,
    incoming: &IncomingTrack,
) -> ApiResult<()> {
    if let Some(text) = incoming
        .lyrics_text
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        set_lyrics(
            connection,
            track_id,
            text,
            incoming.lyrics_source.as_deref().unwrap_or("本地歌词"),
            incoming.lyrics_synced,
        )?;
    } else {
        connection.execute("DELETE FROM lyrics WHERE track_id=?1", params![track_id])?;
    }
    Ok(())
}

pub fn create_migration_run(
    connection: &Connection,
    source_path: Option<&str>,
) -> ApiResult<MigrationStatus> {
    let id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    connection.execute(
        r#"
        INSERT INTO migration_runs(id, source_path, state, phase, started_at)
        VALUES (?1, ?2, 'staging', 'reading_source', ?3)
        "#,
        params![id, source_path, now],
    )?;
    migration_status(connection, Some(&id))
}

pub fn fail_migration(connection: &Connection, id: &str, error: &str) -> ApiResult<()> {
    connection.execute(
        r#"
        UPDATE migration_runs
        SET state='failed', phase='failed', error=?2, completed_at=?3
        WHERE id=?1 AND cancelled=0
        "#,
        params![id, error, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn latest_migration_status(connection: &Connection) -> ApiResult<MigrationStatus> {
    migration_status(connection, None)
}

pub fn get_migration_status(
    connection: &Connection,
    migration_id: &str,
) -> ApiResult<MigrationStatus> {
    migration_status(connection, Some(migration_id))
}

fn migration_status(connection: &Connection, id: Option<&str>) -> ApiResult<MigrationStatus> {
    let (sql, value) = match id {
        Some(id) => (
            r#"
            SELECT id, state, phase, discovered_tracks, imported_tracks,
              imported_playlists, missing_items, error, cancelled,
              started_at, completed_at
            FROM migration_runs WHERE id=?1
            "#,
            Some(id),
        ),
        None => (
            r#"
            SELECT id, state, phase, discovered_tracks, imported_tracks,
              imported_playlists, missing_items, error, cancelled,
              started_at, completed_at
            FROM migration_runs ORDER BY started_at DESC LIMIT 1
            "#,
            None,
        ),
    };
    let result = if let Some(value) = value {
        connection
            .query_row(sql, params![value], migration_status_from_row)
            .optional()?
    } else {
        connection
            .query_row(sql, [], migration_status_from_row)
            .optional()?
    };
    Ok(result.unwrap_or_default())
}

fn migration_status_from_row(row: &Row<'_>) -> rusqlite::Result<MigrationStatus> {
    let state: String = row.get(1)?;
    let cancelled: bool = row.get(8)?;
    let state = if cancelled {
        MigrationLifecycle::Cancelled
    } else {
        match state.as_str() {
            "inspecting" => MigrationLifecycle::Inspecting,
            "staging" => MigrationLifecycle::Staging,
            "verifying" => MigrationLifecycle::Verifying,
            "committing" => MigrationLifecycle::Committing,
            "completed" => MigrationLifecycle::Completed,
            "cancelled" => MigrationLifecycle::Cancelled,
            "failed" => MigrationLifecycle::Failed,
            _ => MigrationLifecycle::Idle,
        }
    };
    let cancellable = matches!(
        state,
        MigrationLifecycle::Inspecting
            | MigrationLifecycle::Staging
            | MigrationLifecycle::Verifying
    );
    Ok(MigrationStatus {
        id: Some(row.get(0)?),
        state,
        phase: row.get(2)?,
        discovered_tracks: row.get(3)?,
        imported_tracks: row.get(4)?,
        imported_playlists: row.get(5)?,
        missing_items: row.get(6)?,
        cancellable,
        error: row.get(7)?,
        started_at: row.get(9)?,
        completed_at: row.get(10)?,
    })
}

pub fn cancel_migration(connection: &Connection, id: &str) -> ApiResult<bool> {
    let changed = connection.execute(
        r#"
        UPDATE migration_runs
        SET state='cancelled', phase='cancelled', cancelled=1, completed_at=?2
        WHERE id=?1 AND state IN ('inspecting', 'staging', 'verifying')
        "#,
        params![id, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(changed > 0)
}

#[derive(Debug, Clone)]
pub struct MigrationPlaylistInput {
    pub source_index: u32,
    pub name: String,
    pub items: Vec<IncomingTrack>,
}

pub fn stage_migration(
    connection: &mut Connection,
    migration_id: &str,
    roots: &[String],
    tracks: &[IncomingTrack],
    playlists: &[MigrationPlaylistInput],
) -> ApiResult<()> {
    let transaction = connection.transaction()?;
    let cancelled: bool = transaction.query_row(
        "SELECT cancelled FROM migration_runs WHERE id=?1",
        params![migration_id],
        |row| row.get(0),
    )?;
    if cancelled {
        return Err(ApiError::new(
            "migration_cancelled",
            "migration was cancelled",
        ));
    }
    transaction.execute(
        "DELETE FROM migration_roots WHERE migration_id=?1",
        params![migration_id],
    )?;
    transaction.execute(
        "DELETE FROM migration_tracks WHERE migration_id=?1",
        params![migration_id],
    )?;
    transaction.execute(
        "DELETE FROM migration_playlists WHERE migration_id=?1",
        params![migration_id],
    )?;
    for root in roots {
        transaction.execute(
            "INSERT OR IGNORE INTO migration_roots(migration_id, path) VALUES (?1, ?2)",
            params![migration_id, root],
        )?;
    }
    for track in tracks {
        transaction.execute(
            r#"
            INSERT INTO migration_tracks(
              migration_id, path, subsong, metadata_json, file_exists
            ) VALUES (?1, ?2, ?3, ?4, ?5)
            "#,
            params![
                migration_id,
                track.path,
                track.subsong,
                serde_json::to_string(track)?,
                Path::new(&track.path).is_file(),
            ],
        )?;
    }
    for playlist in playlists {
        transaction.execute(
            r#"
            INSERT INTO migration_playlists(migration_id, source_index, name)
            VALUES (?1, ?2, ?3)
            "#,
            params![migration_id, playlist.source_index, playlist.name],
        )?;
        for (position, item) in playlist.items.iter().enumerate() {
            transaction.execute(
                r#"
                INSERT INTO migration_playlist_items(
                  migration_id, source_index, position, path, subsong
                ) VALUES (?1, ?2, ?3, ?4, ?5)
                "#,
                params![
                    migration_id,
                    playlist.source_index,
                    position as u64,
                    item.path,
                    item.subsong,
                ],
            )?;
        }
    }
    let missing_items: u64 = transaction.query_row(
        "SELECT COUNT(*) FROM migration_tracks WHERE migration_id=?1 AND file_exists=0",
        params![migration_id],
        |row| row.get(0),
    )?;
    transaction.execute(
        r#"
        UPDATE migration_runs
        SET state='verifying', phase='staged', discovered_tracks=?2,
            imported_playlists=?3, missing_items=?4
        WHERE id=?1
        "#,
        params![
            migration_id,
            tracks.len() as u64,
            playlists.len() as u64,
            missing_items
        ],
    )?;
    transaction.commit()?;
    Ok(())
}

pub fn commit_migration(
    connection: &mut Connection,
    migration_id: &str,
) -> ApiResult<MigrationStatus> {
    let transaction = connection.transaction()?;
    let cancelled: bool = transaction.query_row(
        "SELECT cancelled FROM migration_runs WHERE id=?1",
        params![migration_id],
        |row| row.get(0),
    )?;
    if cancelled {
        return Err(ApiError::new(
            "migration_cancelled",
            "migration was cancelled",
        ));
    }
    transaction.execute(
        "UPDATE migration_runs SET state='committing', phase='atomic_commit' WHERE id=?1",
        params![migration_id],
    )?;

    let mut roots = Vec::<(String, String)>::new();
    {
        let mut statement = transaction.prepare(
            "SELECT path FROM migration_roots WHERE migration_id=?1 ORDER BY length(path) DESC",
        )?;
        let values = statement.query_map(params![migration_id], |row| row.get::<_, String>(0))?;
        for value in values {
            let path = PathBuf::from(value?);
            if !path.is_dir() {
                continue;
            }
            let canonical = path.canonicalize()?;
            let normalized = canonical
                .to_string_lossy()
                .replace('\\', "/")
                .to_lowercase();
            let id = Uuid::new_v5(&Uuid::NAMESPACE_URL, normalized.as_bytes()).to_string();
            let display_name = canonical
                .file_name()
                .and_then(|value| value.to_str())
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("Imported media")
                .to_owned();
            transaction.execute(
                r#"
                INSERT INTO library_roots(id, display_name, path, enabled, state, created_at)
                VALUES (?1, ?2, ?3, 1, 'pending_scan', ?4)
                ON CONFLICT(path) DO UPDATE SET enabled=1
                "#,
                params![
                    id,
                    display_name,
                    canonical.to_string_lossy().into_owned(),
                    chrono::Utc::now().to_rfc3339()
                ],
            )?;
            roots.push((id, normalized));
        }
    }

    let mut imported_tracks = 0_u64;
    {
        let mut statement = transaction.prepare(
            r#"
            SELECT metadata_json
            FROM migration_tracks
            WHERE migration_id=?1 AND file_exists=1
            ORDER BY path, subsong
            "#,
        )?;
        let values = statement.query_map(params![migration_id], |row| row.get::<_, String>(0))?;
        for value in values {
            let incoming: IncomingTrack = serde_json::from_str(&value?)?;
            let normalized_path = incoming.path.replace('\\', "/").to_lowercase();
            let root_id = roots
                .iter()
                .find(|(_, root)| {
                    normalized_path == *root
                        || normalized_path
                            .strip_prefix(root.as_str())
                            .is_some_and(|suffix| suffix.starts_with('/'))
                })
                .map(|(id, _)| id.clone());
            let external = root_id.is_none();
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
                INSERT INTO tracks (
                  id, title, artist, album, duration_ms, path, subsong, root_id,
                  external, artwork_url, track_number, disc_number, year, genre,
                  favorite, added_at
                ) VALUES (
                  ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
                )
                ON CONFLICT(id) DO UPDATE SET
                  root_id=excluded.root_id, external=excluded.external
                "#,
                params![
                    id,
                    title,
                    artist,
                    album,
                    incoming.duration_ms,
                    incoming.path,
                    incoming.subsong,
                    root_id,
                    external,
                    incoming.artwork_url,
                    incoming.track_number,
                    incoming.disc_number,
                    incoming.year,
                    incoming.genre,
                    incoming.favorite,
                    chrono::Utc::now().to_rfc3339(),
                ],
            )?;
            transaction.execute("DELETE FROM tracks_fts WHERE id=?1", params![id])?;
            transaction.execute(
                "INSERT INTO tracks_fts(id, title, artist, album, genre, path) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, title, artist, album, incoming.genre, incoming.path],
            )?;
            persist_lyrics(&transaction, &id, &incoming)?;
            imported_tracks += 1;
        }
    }

    let mut used_names = {
        let mut statement = transaction.prepare("SELECT name FROM playlists")?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        names
    };
    let mut playlist_statement = transaction.prepare(
        r#"
        SELECT source_index, name
        FROM migration_playlists
        WHERE migration_id=?1
        ORDER BY source_index
        "#,
    )?;
    let playlist_rows = playlist_statement
        .query_map(params![migration_id], |row| {
            Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(playlist_statement);
    for (source_index, requested_name) in playlist_rows {
        let name = unique_playlist_name(&requested_name, &used_names);
        used_names.push(name.clone());
        let playlist_id = Uuid::new_v5(
            &Uuid::NAMESPACE_URL,
            format!("foobaka-migration:{migration_id}:{source_index}").as_bytes(),
        )
        .to_string();
        transaction.execute(
            r#"
            INSERT INTO playlists(id, name, description, updated_at)
            VALUES (?1, ?2, 'Imported from foobar2000', ?3)
            "#,
            params![playlist_id, name, chrono::Utc::now().to_rfc3339()],
        )?;
        let mut items = transaction.prepare(
            r#"
            SELECT path, subsong
            FROM migration_playlist_items
            WHERE migration_id=?1 AND source_index=?2
            ORDER BY position
            "#,
        )?;
        let item_rows = items
            .query_map(params![migration_id, source_index], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(items);
        let mut position = 0_u64;
        for (path, subsong) in item_rows {
            let track_id = stable_track_id_for_subsong(&path, subsong);
            let exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM tracks WHERE id=?1)",
                params![track_id],
                |row| row.get(0),
            )?;
            if exists {
                transaction.execute(
                    "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
                    params![playlist_id, track_id, position],
                )?;
                position += 1;
            }
        }
    }
    transaction.execute(
        r#"
        UPDATE migration_runs
        SET state='completed', phase='completed', imported_tracks=?2,
            completed_at=?3
        WHERE id=?1
        "#,
        params![
            migration_id,
            imported_tracks,
            chrono::Utc::now().to_rfc3339()
        ],
    )?;
    transaction.commit()?;
    migration_status(connection, Some(migration_id))
}

fn unique_playlist_name(requested: &str, used_names: &[String]) -> String {
    let base = if requested.trim().is_empty() {
        "Imported playlist"
    } else {
        requested.trim()
    };
    if !used_names
        .iter()
        .any(|name| name.eq_ignore_ascii_case(base))
    {
        return base.into();
    }
    for suffix in 2_u32.. {
        let candidate = format!("{base} ({suffix})");
        if !used_names
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&candidate))
        {
            return candidate;
        }
    }
    unreachable!()
}

pub fn track_file_size(connection: &Connection, id: &str) -> ApiResult<Option<u64>> {
    let size = connection
        .query_row(
            "SELECT file_size FROM tracks WHERE id = ?1",
            params![id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .optional()?;
    Ok(size.flatten().and_then(|value| u64::try_from(value).ok()))
}

pub fn track_location(connection: &Connection, track_id: &str) -> ApiResult<Option<(String, u32)>> {
    connection
        .query_row(
            "SELECT path, subsong FROM tracks WHERE id=?1",
            params![track_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(Into::into)
}

pub fn set_artwork_url(
    connection: &Connection,
    track_id: &str,
    artwork_url: &str,
) -> ApiResult<()> {
    let updated = connection.execute(
        "UPDATE tracks SET artwork_url=?2 WHERE id=?1",
        params![track_id, artwork_url],
    )?;
    if updated == 0 {
        return Err(ApiError::not_found(format!(
            "unknown track for artwork cache: {track_id}"
        )));
    }
    Ok(())
}

pub fn set_artwork_url_if_missing(
    connection: &Connection,
    track_id: &str,
    artwork_url: &str,
) -> ApiResult<()> {
    let current = connection
        .query_row(
            "SELECT artwork_url FROM tracks WHERE id=?1",
            params![track_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?;
    match current {
        None => Err(ApiError::not_found(format!(
            "unknown track for artwork cache: {track_id}"
        ))),
        Some(Some(_)) => Ok(()),
        Some(None) => {
            connection.execute(
                "UPDATE tracks SET artwork_url=?2 WHERE id=?1 AND artwork_url IS NULL",
                params![track_id, artwork_url],
            )?;
            Ok(())
        }
    }
}

fn cache_revision(connection: &Connection, key: &str) -> ApiResult<u64> {
    let value = connection
        .query_row(
            "SELECT value FROM cache_meta WHERE key=?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(value
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0))
}

fn stable_collection_id(kind: &str, value: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("foobaka:{kind}:{}", value.trim().to_lowercase()).as_bytes(),
    )
    .to_string()
}

fn find_album_identity(connection: &Connection, album_id: &str) -> ApiResult<Option<String>> {
    let mut statement =
        connection.prepare("SELECT MIN(album) FROM tracks GROUP BY lower(album)")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        let album = row?;
        if stable_collection_id("album", &album) == album_id {
            return Ok(Some(album));
        }
    }
    Ok(None)
}

fn track_ids_for_artist_identity(
    connection: &Connection,
    artist_id: &str,
) -> ApiResult<Vec<String>> {
    let mut statement = connection.prepare(
        r#"
        SELECT id, artist FROM tracks
        ORDER BY album COLLATE NOCASE, COALESCE(disc_number,0),
                 COALESCE(track_number,0), title COLLATE NOCASE, id
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.filter_map(|row| match row {
        Ok((id, artist)) if artist_credit_contains_id(&artist, artist_id) => Some(Ok(id)),
        Ok(_) => None,
        Err(error) => Some(Err(error)),
    })
    .collect::<Result<Vec<_>, _>>()
    .map_err(Into::into)
}

fn qualifying_play_threshold_ms(duration_ms: u64) -> u64 {
    duration_ms.min(10_000.max(30_000.min(duration_ms / 2)))
}

fn playback_completed(position_ms: u64, duration_ms: u64) -> bool {
    duration_ms > 0
        && (position_ms >= duration_ms.saturating_mul(9) / 10
            || duration_ms.saturating_sub(position_ms) <= 15_000)
}

fn resume_eligible(position_ms: u64, duration_ms: u64, completed: bool) -> bool {
    duration_ms > 0
        && !completed
        && position_ms >= 10_000
        && duration_ms.saturating_sub(position_ms) >= 15_000
}

fn local_day_from_timestamp(value: &str) -> String {
    value.chars().take(10).collect()
}

const PLAYBACK_RESUME_SUPPRESSED_KEY: &str = "playback_resume_suppressed";
const PLAYBACK_RESUME_ACTIVE_CONTEXT_KEY: &str = "playback_resume_active_context";
/// Max contexts shown in the home continue-playing list.
const PLAYBACK_RESUME_LIMIT: i64 = 5;
/// Stored rows can exceed the display limit so list eligibility filtering still
/// has enough multi-track queue snapshots to fill five visible slots.
const PLAYBACK_RESUME_STORAGE_LIMIT: i64 = 16;

fn playback_context_id(source: &PlaybackSource) -> ApiResult<String> {
    Ok(serde_json::to_string(source)?)
}

fn active_playback_context_id(connection: &Connection) -> ApiResult<Option<String>> {
    connection
        .query_row(
            "SELECT value FROM cache_meta WHERE key=?1",
            params![PLAYBACK_RESUME_ACTIVE_CONTEXT_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
}

fn playback_context_is_suppressed(connection: &Connection, context_id: &str) -> ApiResult<bool> {
    Ok(connection
        .query_row(
            "SELECT 1 FROM playback_resume_suppressed WHERE context_id=?1",
            params![context_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn canonical_playback_source(
    connection: &Connection,
    track_id: &str,
    candidate: Option<PlaybackSource>,
) -> ApiResult<PlaybackSource> {
    let queue_track_ids = queue_track_ids(connection)?;
    if queue_track_ids.iter().any(|id| id == track_id) {
        // Persist an executable snapshot, not a live query. Context identity is
        // stored separately, so later playlist edits or heartbeat tail changes
        // cannot silently rewrite an older resume queue.
        return Ok(PlaybackSource::Explicit {
            track_ids: queue_track_ids,
        });
    }
    if let Some(source) = candidate {
        if let Ok(source_track_ids) = resolve_playback_source(connection, &source) {
            let contains_track = source_track_ids.iter().any(|id| id == track_id);
            if contains_track {
                return Ok(source);
            }
        }
    }
    Ok(PlaybackSource::Explicit {
        track_ids: vec![track_id.to_owned()],
    })
}

fn find_resume_context_id_by_source_json(
    connection: &Connection,
    source_json: &str,
) -> ApiResult<Option<String>> {
    connection
        .query_row(
            "SELECT context_id FROM playback_resume WHERE source_json=?1 LIMIT 1",
            params![source_json],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
}

/// Resolve which context_id owns this executable queue.
/// Explicit multi-track snapshots are identity-stable by content: a second write
/// without a requested id reuses the existing row instead of minting a twin.
fn resolve_playback_resume_context_id(
    connection: &Connection,
    requested_context_id: Option<&str>,
    identity_source: &PlaybackSource,
    source_json: &str,
) -> ApiResult<String> {
    if let Some(requested) = requested_context_id {
        return Ok(requested.to_owned());
    }
    if let Some(existing) = find_resume_context_id_by_source_json(connection, source_json)? {
        return Ok(existing);
    }
    playback_context_id(identity_source)
}

fn write_playback_resume_context(
    connection: &Connection,
    requested_context_id: Option<&str>,
    track_id: &str,
    position_ms: u64,
    duration_ms: u64,
    source: Option<PlaybackSource>,
) -> ApiResult<PlaybackResumeRecord> {
    let track = get_track(connection, track_id)?
        .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))?;
    let duration_ms = if duration_ms > 0 {
        duration_ms
    } else {
        track.duration_ms
    };
    let position_ms = position_ms.min(duration_ms);
    let updated_at = chrono::Local::now().to_rfc3339();
    let identity_source = source.clone().unwrap_or_else(|| PlaybackSource::Explicit {
        track_ids: vec![track_id.to_owned()],
    });
    let source = canonical_playback_source(connection, track_id, source)?;
    let source_json = serde_json::to_string(&source)?;
    let context_id = resolve_playback_resume_context_id(
        connection,
        requested_context_id,
        &identity_source,
        &source_json,
    )?;
    let transaction = connection.unchecked_transaction()?;
    transaction.execute(
        r#"
        INSERT INTO playback_resume(context_id, track_id, position_ms, duration_ms, updated_at, completed, source_json)
        VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
        ON CONFLICT(context_id) DO UPDATE SET
          track_id=excluded.track_id,
          position_ms=excluded.position_ms,
          duration_ms=excluded.duration_ms,
          updated_at=excluded.updated_at,
          completed=0,
          source_json=excluded.source_json
        "#,
        params![
            context_id,
            track_id,
            position_ms as i64,
            duration_ms as i64,
            updated_at,
            source_json,
        ],
    )?;
    // Drop other identities that already stored the same executable queue so
    // the home list cannot show two pointers at the same track sequence.
    transaction.execute(
        "DELETE FROM playback_resume WHERE source_json=?1 AND context_id!=?2",
        params![source_json, context_id],
    )?;
    transaction.execute(
        r#"
        DELETE FROM playback_resume
        WHERE context_id NOT IN (
          SELECT context_id FROM playback_resume
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?1
        )
        "#,
        params![PLAYBACK_RESUME_STORAGE_LIMIT],
    )?;
    transaction.commit()?;
    Ok(PlaybackResumeRecord {
        track_id: track_id.to_owned(),
        position_ms,
        duration_ms,
        updated_at,
        completed: false,
    })
}

/// Upserts a resumable playback context after the executable queue
/// has been rebuilt. Track-level progress writes deliberately do not call this:
/// advancing inside the same queue must never make the context disappear.
pub fn replace_playback_resume_context(
    connection: &Connection,
    requested_context_id: Option<&str>,
    track_id: &str,
    position_ms: u64,
    duration_ms: u64,
    source: Option<PlaybackSource>,
) -> ApiResult<PlaybackResumeRecord> {
    let identity_source = source.clone().unwrap_or_else(|| PlaybackSource::Explicit {
        track_ids: vec![track_id.to_owned()],
    });
    let canonical = canonical_playback_source(connection, track_id, source.clone())?;
    let source_json = serde_json::to_string(&canonical)?;
    let context_id = resolve_playback_resume_context_id(
        connection,
        requested_context_id,
        &identity_source,
        &source_json,
    )?;
    connection.execute(
        "DELETE FROM cache_meta WHERE key=?1",
        params![PLAYBACK_RESUME_SUPPRESSED_KEY],
    )?;
    // Suppression only protects the currently active context from being
    // resurrected by its final progress/exit flush. Establishing any queue
    // makes older markers irrelevant, so keep this table bounded to at most
    // one short-lived row instead of accumulating serialized context ids.
    connection.execute("DELETE FROM playback_resume_suppressed", [])?;
    connection.execute(
        r#"
        INSERT INTO cache_meta(key, value) VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
        "#,
        params![PLAYBACK_RESUME_ACTIVE_CONTEXT_KEY, context_id],
    )?;
    write_playback_resume_context(
        connection,
        Some(&context_id),
        track_id,
        position_ms,
        duration_ms,
        source,
    )
}

/// Freezes the currently active queue context immediately before another
/// playback context replaces the executable queue. Automatic recommendation
/// extension mutates that queue in place, so the older context must capture the
/// expanded snapshot while it is still available.
pub fn checkpoint_active_playback_resume_before_rebuild(
    connection: &Connection,
    track_id: &str,
    position_ms: u64,
    duration_ms: u64,
    source: Option<PlaybackSource>,
) -> ApiResult<Option<PlaybackResumeRecord>> {
    let suppressed = connection
        .query_row(
            "SELECT 1 FROM cache_meta WHERE key=?1",
            params![PLAYBACK_RESUME_SUPPRESSED_KEY],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if suppressed {
        return Ok(None);
    }
    let Some(context_id) = active_playback_context_id(connection)? else {
        return Ok(None);
    };
    if playback_context_is_suppressed(connection, &context_id)? {
        return Ok(None);
    }
    write_playback_resume_context(
        connection,
        Some(&context_id),
        track_id,
        position_ms,
        duration_ms,
        source,
    )
    .map(Some)
}

/// Updates the context anchor during an orderly application exit. A manual
/// "clear continue playing" action remains authoritative until a new queue is
/// explicitly established, while last-session progress continues separately.
pub fn checkpoint_playback_resume_on_exit(
    connection: &Connection,
    track_id: &str,
    position_ms: u64,
    duration_ms: u64,
    source: Option<PlaybackSource>,
) -> ApiResult<Option<PlaybackResumeRecord>> {
    let suppressed = connection
        .query_row(
            "SELECT 1 FROM cache_meta WHERE key=?1",
            params![PLAYBACK_RESUME_SUPPRESSED_KEY],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if suppressed {
        return Ok(None);
    }
    let context_id = match active_playback_context_id(connection)? {
        Some(context_id) => context_id,
        None => {
            let identity_source = source.clone().unwrap_or_else(|| PlaybackSource::Explicit {
                track_ids: vec![track_id.to_owned()],
            });
            playback_context_id(&identity_source)?
        }
    };
    if playback_context_is_suppressed(connection, &context_id)? {
        return Ok(None);
    }
    write_playback_resume_context(
        connection,
        Some(&context_id),
        track_id,
        position_ms,
        duration_ms,
        source,
    )
    .map(Some)
}

pub fn record_playback_progress(
    connection: &Connection,
    record: &PlaybackProgressRecord,
) -> ApiResult<PlaybackResumeRecord> {
    if get_track(connection, &record.track_id)?.is_none() {
        return Err(ApiError::not_found(format!(
            "unknown track: {}",
            record.track_id
        )));
    }
    let now = record
        .played_at
        .clone()
        .unwrap_or_else(|| chrono::Local::now().to_rfc3339());
    let duration_ms = record.duration_ms.max(0);
    let position_ms = record.position_ms.min(duration_ms);
    let completed = record
        .completed
        .unwrap_or_else(|| playback_completed(position_ms, duration_ms));
    let resume = PlaybackResumeRecord {
        track_id: record.track_id.clone(),
        position_ms,
        duration_ms,
        updated_at: now.clone(),
        completed,
    };
    let previous_source = if record.source.is_none() {
        connection
            .query_row(
                "SELECT source_json FROM playback_last_session WHERE id=1 AND track_id=?1",
                params![record.track_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .and_then(|value| serde_json::from_str::<PlaybackSource>(&value).ok())
    } else {
        None
    };
    let source = canonical_playback_source(
        connection,
        &record.track_id,
        record.source.clone().or(previous_source),
    )?;
    let source_json = serde_json::to_string(&source)?;
    // The persisted active-context marker is only refreshed by
    // `player_play_context`. Playback adopted from the Bridge (or any path
    // skipping that command) leaves it pointing at an older context, and
    // stamping it here would merge this live session into that older
    // context's resume row. The record carries its identity source on every
    // track change, so resolve the owner of this executable queue exactly
    // like context writes do and let the marker converge to the context
    // that is actually playing.
    let active_context_id = match record.source.as_ref() {
        Some(identity_source) => {
            let resolved = match find_resume_context_id_by_source_json(connection, &source_json)? {
                Some(existing) => existing,
                None => playback_context_id(identity_source)?,
            };
            if active_playback_context_id(connection)?.as_deref() != Some(resolved.as_str()) {
                connection.execute(
                    r#"
                    INSERT INTO cache_meta(key, value) VALUES (?1, ?2)
                    ON CONFLICT(key) DO UPDATE SET value=excluded.value
                    "#,
                    params![PLAYBACK_RESUME_ACTIVE_CONTEXT_KEY, resolved],
                )?;
            }
            Some(resolved)
        }
        None => active_playback_context_id(connection)?,
    };
    connection.execute(
        r#"
        INSERT INTO playback_last_session(id, track_id, position_ms, duration_ms, updated_at, source_json, context_id)
        VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
        ON CONFLICT(id) DO UPDATE SET
          track_id=excluded.track_id,
          position_ms=excluded.position_ms,
          duration_ms=excluded.duration_ms,
          updated_at=excluded.updated_at,
          source_json=excluded.source_json,
          context_id=excluded.context_id
        "#,
        params![
            record.track_id,
            position_ms as i64,
            duration_ms as i64,
            resume.updated_at,
            source_json,
            active_context_id,
        ],
    )?;
    // `playback_resume` is a queue-context checkpoint. Updating it here used
    // to delete the active playlist on every track change, then hide the new
    // zero-second row behind the resume eligibility threshold. Only
    // `replace_playback_resume_context` and the orderly-exit checkpoint own it.
    let listened_ms = record.listened_ms.unwrap_or(0);
    if listened_ms > 0 {
        let local_day = local_day_from_timestamp(&resume.updated_at);
        let qualifying_threshold = qualifying_play_threshold_ms(duration_ms);
        let qualifying_plays = if qualifying_threshold > 0 {
            listened_ms / qualifying_threshold
        } else {
            0
        };
        connection.execute(
            r#"
            INSERT INTO listening_daily(
              track_id, local_day, listened_ms, qualifying_plays, last_played_at
            ) VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(track_id, local_day) DO UPDATE SET
              listened_ms=listening_daily.listened_ms + excluded.listened_ms,
              qualifying_plays=listening_daily.qualifying_plays
                + CAST((listening_daily.listened_ms + excluded.listened_ms) / ?6 AS INTEGER)
                - CAST(listening_daily.listened_ms / ?6 AS INTEGER),
              last_played_at=CASE
                WHEN listening_daily.last_played_at > excluded.last_played_at
                THEN listening_daily.last_played_at ELSE excluded.last_played_at END
            "#,
            params![
                record.track_id,
                local_day,
                listened_ms as i64,
                qualifying_plays as i64,
                resume.updated_at,
                qualifying_threshold.max(1) as i64,
            ],
        )?;
    }
    Ok(resume)
}

pub fn list_playback_resume(
    connection: &Connection,
    limit: u32,
) -> ApiResult<Vec<PlaybackResumeItem>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let display_limit = limit.min(PLAYBACK_RESUME_LIMIT as u32);
    // Fetch a wider candidate window, then eligibility-filter / dedupe, then
    // take(display_limit). Limiting in SQL first left the UI with 2–3 rows when
    // recent incomplete single-track crumbs occupied the top of the table.
    let candidate_limit = i64::from(display_limit.saturating_mul(4).max(20));
    let sql = format!(
        r#"
        SELECT r.context_id, r.track_id, r.position_ms, r.duration_ms, r.updated_at, r.completed, r.source_json,
               {TRACK_COLUMNS_PREFIXED}
        FROM playback_resume r
        JOIN tracks t ON t.id = r.track_id
        WHERE r.completed = 0
        ORDER BY r.updated_at DESC, r.rowid DESC
        LIMIT ?1
        "#
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(params![candidate_limit], |row| {
        let position_ms: u64 = row.get(2)?;
        let duration_ms: u64 = row.get(3)?;
        let completed: bool = row.get(5)?;
        Ok(PlaybackResumeItem {
            context_id: row.get(0)?,
            track_id: row.get(1)?,
            position_ms,
            duration_ms,
            updated_at: row.get(4)?,
            completed,
            source: row
                .get::<_, Option<String>>(6)?
                .and_then(|value| serde_json::from_str(&value).ok()),
            context_source: None,
            preview_tracks: Vec::new(),
            track_count: 0,
            track: track_from_row_offset(row, 7)?,
        })
    })?;
    let mut items = rows.collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let last_session = get_last_playback_session(connection)?;
    let active_context_id = active_playback_context_id(connection)?;
    for item in &mut items {
        let context_source = serde_json::from_str::<PlaybackSource>(&item.context_id).ok();
        let mut source = match item.source.take() {
            Some(source)
                if resolve_playback_source(connection, &source)
                    .map(|ids| ids.iter().any(|id| id == &item.track_id))
                    .unwrap_or(false) =>
            {
                source
            }
            _ => PlaybackSource::Explicit {
                track_ids: vec![item.track_id.clone()],
            },
        };
        if let Some(last_session) = last_session.as_ref().filter(|session| {
            if session.context_id.as_deref() != Some(item.context_id.as_str()) {
                return false;
            }
            // Only merge a live session that provably belongs to this
            // context: both queues must agree up to and including the
            // live track. A stale active-context marker points at a
            // different queue whose ids diverge immediately, so a foreign
            // session can no longer borrow this row's identity while
            // replacing its anchor, count, and artwork.
            let row_track_ids = resolve_playback_source(connection, &source).unwrap_or_default();
            let session_track_ids = session
                .source
                .as_ref()
                .and_then(|session_source| resolve_playback_source(connection, session_source).ok())
                .unwrap_or_default();
            resume_session_belongs_to_context(&row_track_ids, &session_track_ids, &session.track_id)
        }) {
            // The context owns queue identity; the independently persisted last
            // session owns the live anchor, progress, and latest executable
            // snapshot within that queue. Heartbeat may replace the tail without
            // creating a new context, so keeping the older snapshot here can put
            // the live track outside its playback source until orderly exit.
            item.track_id.clone_from(&last_session.track_id);
            item.position_ms = last_session.position_ms;
            item.duration_ms = last_session.duration_ms;
            item.updated_at.clone_from(&last_session.updated_at);
            item.completed = false;
            item.track = last_session.track.clone();
            if let Some(last_source) = &last_session.source {
                source = last_source.clone();
            }
        }
        let source_track_ids = resolve_playback_source(connection, &source).unwrap_or_default();
        let preview_start = source_track_ids
            .iter()
            .position(|track_id| track_id == &item.track_id)
            .unwrap_or(0);
        item.preview_tracks = source_track_ids
            .iter()
            .skip(preview_start)
            .take(3)
            .filter_map(|track_id| get_track(connection, track_id).ok().flatten())
            .collect();
        item.track_count = source_track_ids.len() as u64;
        item.source = Some(source);
        item.context_source = context_source;
    }
    items.retain(|item| {
        let contextual = match item.source.as_ref() {
            Some(PlaybackSource::Explicit { track_ids }) => track_ids.len() > 1,
            Some(_) => true,
            None => false,
        };
        contextual || resume_eligible(item.position_ms, item.duration_ms, item.completed)
    });
    // Album/playlist identity and a later Explicit rebuild of the same expanded
    // queue used to appear as two "31 首" twins. Collapse identical executable
    // snapshots, preferring a named identity and the active context.
    items = dedupe_resume_items_by_executable_queue(items, active_context_id.as_deref());
    // Pin after eligibility filtering so a non-eligible active row cannot leave
    // the live context stranded behind a stale outgoing queue in the UI.
    if let Some(active_id) = active_context_id.as_deref() {
        if let Some(active_index) = items.iter().position(|item| item.context_id == active_id) {
            if active_index != 0 {
                let active = items.remove(active_index);
                items.insert(0, active);
            }
        }
    }
    items.truncate(display_limit as usize);
    Ok(items)
}

/// Whether a live session plausibly belongs to a stored resume context: the
/// stored queue and the session queue must agree up to and including the live
/// track. In-queue advancement and heartbeat tail replacement both keep the
/// already-played prefix, while a stale active-context marker points at a
/// different queue whose ids diverge immediately.
fn resume_session_belongs_to_context(
    row_track_ids: &[String],
    session_track_ids: &[String],
    session_track_id: &str,
) -> bool {
    let Some(position) = session_track_ids
        .iter()
        .position(|track_id| track_id == session_track_id)
    else {
        return false;
    };
    row_track_ids.len() > position && row_track_ids[..=position] == session_track_ids[..=position]
}

fn resume_executable_queue_key(item: &PlaybackResumeItem) -> Option<String> {
    match item.source.as_ref() {
        Some(PlaybackSource::Explicit { track_ids }) if track_ids.len() > 1 => {
            Some(track_ids.join("\u{1f}"))
        }
        _ => None,
    }
}

fn resume_identity_rank(item: &PlaybackResumeItem, active_context_id: Option<&str>) -> (u8, u8) {
    // Active first so the live row stays selectable; named identity next so an
    // Explicit twin of the same queue does not outrank an album/playlist row.
    let active = if active_context_id == Some(item.context_id.as_str()) {
        1
    } else {
        0
    };
    let named = match item.context_source.as_ref() {
        Some(PlaybackSource::Explicit { .. }) | None => 0,
        Some(_) => 1,
    };
    (active, named)
}

fn dedupe_resume_items_by_executable_queue(
    items: Vec<PlaybackResumeItem>,
    active_context_id: Option<&str>,
) -> Vec<PlaybackResumeItem> {
    let mut kept: Vec<PlaybackResumeItem> = Vec::with_capacity(items.len());
    let mut key_index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for item in items {
        let Some(key) = resume_executable_queue_key(&item) else {
            kept.push(item);
            continue;
        };
        if let Some(&index) = key_index.get(&key) {
            let existing = &kept[index];
            let keep_new = resume_identity_rank(&item, active_context_id)
                > resume_identity_rank(existing, active_context_id)
                || (resume_identity_rank(&item, active_context_id)
                    == resume_identity_rank(existing, active_context_id)
                    && item.updated_at > existing.updated_at);
            if keep_new {
                kept[index] = item;
            }
            continue;
        }
        key_index.insert(key, kept.len());
        kept.push(item);
    }
    kept
}

pub fn clear_playback_resume(connection: &Connection) -> ApiResult<()> {
    if let Some(context_id) = active_playback_context_id(connection)? {
        connection.execute(
            "INSERT OR IGNORE INTO playback_resume_suppressed(context_id) VALUES (?1)",
            params![context_id],
        )?;
    }
    connection.execute("DELETE FROM playback_resume", [])?;
    connection.execute(
        r#"
        INSERT INTO cache_meta(key, value) VALUES (?1, '1')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
        "#,
        params![PLAYBACK_RESUME_SUPPRESSED_KEY],
    )?;
    Ok(())
}

pub fn remove_playback_resume(connection: &Connection, context_id: &str) -> ApiResult<bool> {
    let removed = connection.execute(
        "DELETE FROM playback_resume WHERE context_id=?1",
        params![context_id],
    )? > 0;
    if active_playback_context_id(connection)?.as_deref() == Some(context_id) {
        connection.execute(
            "INSERT OR IGNORE INTO playback_resume_suppressed(context_id) VALUES (?1)",
            params![context_id],
        )?;
    }
    Ok(removed)
}

pub fn playback_resume_track_ids(
    connection: &Connection,
    context_id: &str,
) -> ApiResult<Vec<String>> {
    let source_json = connection
        .query_row(
            "SELECT source_json FROM playback_resume WHERE context_id=?1",
            params![context_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .ok_or_else(|| ApiError::not_found(format!("unknown playback context: {context_id}")))?;
    let source = serde_json::from_str::<PlaybackSource>(&source_json)?;
    resolve_playback_source(connection, &source)
}

pub fn get_last_playback_session(
    connection: &Connection,
) -> ApiResult<Option<PlaybackLastSession>> {
    // The table intentionally has no FK, so a deleted library track is cleaned
    // here rather than surfacing as a broken startup placeholder.
    connection.execute(
        "DELETE FROM playback_last_session WHERE id=1 AND NOT EXISTS (SELECT 1 FROM tracks WHERE tracks.id=playback_last_session.track_id)",
        [],
    )?;
    let sql = format!(
        r#"
        SELECT s.context_id, s.track_id, s.position_ms, s.duration_ms, s.updated_at, s.source_json,
               {TRACK_COLUMNS_PREFIXED}
        FROM playback_last_session s
        JOIN tracks t ON t.id = s.track_id
        WHERE s.id = 1
        "#
    );
    let mut item = connection
        .query_row(&sql, [], |row| {
            let stored_position: u64 = row.get(2)?;
            let stored_duration: u64 = row.get(3)?;
            let track = track_from_row_offset(row, 6)?;
            let duration_ms = if stored_duration > 0 {
                stored_duration
            } else {
                track.duration_ms
            };
            let position_ms = if duration_ms == 0
                || duration_ms.saturating_sub(stored_position) <= 15_000
                || stored_position >= duration_ms.saturating_mul(9) / 10
            {
                0
            } else {
                stored_position.min(duration_ms)
            };
            Ok(PlaybackLastSession {
                context_id: row.get(0)?,
                track_id: row.get(1)?,
                position_ms,
                duration_ms,
                updated_at: row.get(4)?,
                completed: false,
                source: row
                    .get::<_, Option<String>>(5)?
                    .and_then(|value| serde_json::from_str(&value).ok()),
                track,
            })
        })
        .optional()?;
    if let Some(item) = &mut item {
        item.source = Some(canonical_playback_source(
            connection,
            &item.track_id,
            item.source.take(),
        )?);
    }
    Ok(item)
}

pub fn top_listening_artists(connection: &Connection, limit: u32) -> ApiResult<Vec<TopArtistItem>> {
    let mut statement = connection.prepare(
        r#"
        SELECT
          t.id,
          t.artist,
          COALESCE(SUM(d.listened_ms), 0) AS listened_ms,
          MAX(d.last_played_at) AS last_played_at,
          t.album
        FROM listening_daily d
        JOIN tracks t ON t.id = d.track_id
        WHERE d.local_day >= date('now', '-90 days')
        GROUP BY t.id, t.artist, t.album
        HAVING listened_ms > 0
        ORDER BY listened_ms DESC, last_played_at DESC, lower(t.artist) ASC
        "#,
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, u64>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    #[derive(Default)]
    struct Builder {
        name: String,
        listened_ms: u64,
        last_played_at: String,
        tracks: HashSet<String>,
        albums: HashSet<String>,
        artwork_track_id: Option<String>,
    }
    let mut ranked: HashMap<String, Builder> = HashMap::new();
    for row in rows {
        let (track_id, raw_artist, listened_ms, last_played_at, album) = row?;
        let contributors = contributor_names(&raw_artist);
        let contributor_count = contributors.len().max(1) as u64;
        let share = listened_ms / contributor_count;
        for name in contributors {
            let artist_id = stable_collection_id("artist", &name);
            let entry = ranked.entry(artist_id).or_insert_with(|| Builder {
                name: name.clone(),
                ..Default::default()
            });
            entry.listened_ms += share;
            if entry.last_played_at < last_played_at {
                entry.last_played_at = last_played_at.clone();
            }
            entry.tracks.insert(track_id.clone());
            entry.albums.insert(album.to_lowercase());
            if entry.artwork_track_id.is_none() {
                entry.artwork_track_id = Some(track_id.clone());
            }
        }
    }
    let mut items = ranked
        .into_iter()
        .map(|(artist_id, entry)| TopArtistItem {
            artist_id,
            name: entry.name,
            listened_ms: entry.listened_ms,
            last_played_at: if entry.last_played_at.is_empty() {
                chrono::Utc::now().to_rfc3339()
            } else {
                entry.last_played_at
            },
            track_count: entry.tracks.len() as u64,
            album_count: entry.albums.len() as u64,
            artwork_track_id: entry.artwork_track_id,
        })
        .collect::<Vec<_>>();
    items.sort_by(|left, right| {
        right
            .listened_ms
            .cmp(&left.listened_ms)
            .then_with(|| right.last_played_at.cmp(&left.last_played_at))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    items.truncate(limit as usize);
    Ok(items)
}

fn collect_string_column<P: Params>(
    connection: &Connection,
    sql: &str,
    params: P,
) -> ApiResult<Vec<String>> {
    let mut statement = connection.prepare(sql)?;
    let rows = statement.query_map(params, |row| row.get::<_, String>(0))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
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
    "id, title, artist, album, duration_ms, path, subsong, artwork_url, track_number, disc_number, year, genre, favorite";
const TRACK_COLUMNS_PREFIXED: &str =
    "t.id, t.title, t.artist, t.album, t.duration_ms, t.path, t.subsong, t.artwork_url, t.track_number, t.disc_number, t.year, t.genre, t.favorite";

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
        subsong: row.get(offset + 6)?,
        artwork_url: row.get(offset + 7)?,
        track_number: row.get(offset + 8)?,
        disc_number: row.get(offset + 9)?,
        year: row.get(offset + 10)?,
        genre: row.get(offset + 11)?,
        favorite: row.get(offset + 12)?,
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

    fn temporary_database_path(label: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "phoobarium-db-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory.join("library.sqlite3")
    }

    #[test]
    fn database_open_runs_integrity_checks_and_returns_a_writable_healthy_connection() {
        let path = temporary_database_path("healthy");

        let opened = open(&path).unwrap();

        assert_eq!(opened.health, DatabaseHealth::Healthy);
        assert!(opened.health.is_writable());
        quick_check(&opened.connection).unwrap();
        opened
            .connection
            .execute(
                "INSERT INTO cache_meta(key, value) VALUES ('health-test', 'ok')",
                [],
            )
            .unwrap();
        drop(opened);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn corrupt_database_is_left_untouched_and_exposed_read_only() {
        let path = temporary_database_path("corrupt");
        let original = b"not a sqlite database; preserve these exact bytes".to_vec();
        std::fs::write(&path, &original).unwrap();

        let opened = open(&path).unwrap();

        assert!(matches!(
            opened.health,
            DatabaseHealth::IntegrityCheckFailed { .. }
        ));
        assert!(!opened.health.is_writable());
        assert!(opened
            .connection
            .execute("CREATE TABLE should_not_exist(value INTEGER)", [])
            .is_err());
        drop(opened);
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );

        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    fn insert_numbered_tracks(connection: &mut Connection, count: usize) -> Vec<String> {
        let transaction = connection.transaction().unwrap();
        let mut ids = Vec::with_capacity(count);
        for index in 0..count {
            let path = format!(r"D:\Bulk\track-{index:05}.flac");
            let id = stable_track_id(&path);
            transaction
                .execute(
                    r#"
                    INSERT INTO tracks(
                      id, title, artist, album, duration_ms, path, subsong, added_at
                    ) VALUES (?1, ?2, 'Bulk Artist', 'Bulk Album', 1000, ?3, 0, ?4)
                    "#,
                    params![
                        id,
                        format!("Track {index:05}"),
                        path,
                        chrono::Utc::now().to_rfc3339()
                    ],
                )
                .unwrap();
            ids.push(id);
        }
        transaction.commit().unwrap();
        ids
    }

    #[test]
    fn stable_ids_ignore_windows_path_case_and_separator() {
        assert_eq!(
            stable_track_id(r"C:\Music\Album\Track.flac"),
            stable_track_id("c:/music/album/track.flac")
        );
    }

    #[test]
    fn migration_rewrites_legacy_artwork_protocol_urls() {
        let connection = database();
        let track_id = list_tracks(&connection, "tracks", None, 0, 1)
            .unwrap()
            .items
            .remove(0)
            .id;
        connection
            .execute(
                "UPDATE tracks SET artwork_url='http://foobaka-art.localhost/legacy/256' WHERE id=?1",
                params![track_id],
            )
            .unwrap();
        connection.pragma_update(None, "user_version", 2).unwrap();

        migrate(&connection).unwrap();

        let artwork_url: String = connection
            .query_row(
                "SELECT artwork_url FROM tracks WHERE id=?1",
                params![track_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(artwork_url, "http://phoobarium-art.localhost/legacy/256");
    }

    #[test]
    fn seeded_database_supports_fts_prefix_search() {
        let connection = database();
        let page = search_tracks(&connection, "signal lum", 0, 20, "search").unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].title, "Signal Bloom");
        assert_eq!(
            search_tracks(&connection, "electronic", 0, 20, "search")
                .unwrap()
                .total,
            3
        );
    }

    #[test]
    fn library_summary_reports_collection_and_playlist_statistics() {
        let connection = database();
        let stats = summary(&connection).unwrap();

        assert_eq!(stats.track_count, 12);
        assert_eq!(stats.album_count, 4);
        assert_eq!(stats.artist_count, 4);
        assert_eq!(stats.playlist_count, 2);
        assert_eq!(stats.favorite_count, 3);
        assert_eq!(stats.playlist_item_count, 10);
        assert!(stats.favorite_artwork_track_id.is_some());
        assert!(stats.total_duration_ms > 0);
        assert!(stats.playlist_duration_ms > 0);
    }

    #[test]
    fn favorite_update_round_trips_through_library_pages() {
        let connection = database();
        let track = list_tracks(&connection, "tracks", None, 0, 1)
            .unwrap()
            .items
            .remove(0);

        let updated = set_favorite(&connection, &track.id, !track.favorite).unwrap();
        let favorites = list_tracks(&connection, "favorites", None, 0, 500).unwrap();

        assert_eq!(updated.favorite, !track.favorite);
        assert_eq!(
            favorites
                .items
                .iter()
                .any(|candidate| candidate.id == track.id),
            updated.favorite
        );
        assert!(set_favorite(&connection, "missing", true).is_err());
    }

    #[test]
    fn album_artist_and_track_location_are_stable_and_paged() {
        let connection = database();
        let first_album_page = list_albums(&connection, None, 0, 2).unwrap();
        let second_album_page = list_albums(&connection, None, 2, 2).unwrap();
        let artists = list_artists(&connection, None, 0, 2).unwrap();
        let track = list_tracks(&connection, "tracks", None, 0, 1)
            .unwrap()
            .items
            .remove(0);
        let located = locate_track(&connection, &track.id).unwrap().unwrap();

        assert_eq!(first_album_page.total, 4);
        assert_eq!(first_album_page.items.len(), 2);
        assert_eq!(second_album_page.items.len(), 2);
        assert_eq!(artists.total, 4);
        assert_eq!(located.track.id, track.id);
        assert_eq!(located.track_index, 0);
        let album_source = PlaybackSource::Album {
            album_id: located.album_id.clone(),
        };
        assert_eq!(
            resolve_playback_source(&connection, &album_source)
                .unwrap()
                .len(),
            3
        );
        let album_tracks = list_collection_tracks(&connection, &album_source, 0, 2).unwrap();
        assert_eq!(album_tracks.total, 3);
        assert_eq!(album_tracks.items.len(), 2);

        let artist_tracks = list_collection_tracks(
            &connection,
            &PlaybackSource::Artist {
                artist_id: located.artist_id,
            },
            0,
            2,
        )
        .unwrap();
        assert!(artist_tracks.total >= 3);
        assert_eq!(artist_tracks.items.len(), 2);
    }

    #[test]
    fn playback_context_columns_are_added_to_existing_databases() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE playback_resume (
                  track_id TEXT PRIMARY KEY,
                  position_ms INTEGER NOT NULL,
                  duration_ms INTEGER NOT NULL,
                  updated_at TEXT NOT NULL,
                  completed INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE playback_last_session (
                  id INTEGER PRIMARY KEY CHECK (id = 1),
                  track_id TEXT NOT NULL,
                  position_ms INTEGER NOT NULL,
                  duration_ms INTEGER NOT NULL,
                  updated_at TEXT NOT NULL
                );
                PRAGMA user_version = 3;
                "#,
            )
            .unwrap();

        migrate(&connection).unwrap();

        assert!(has_column(&connection, "playback_resume", "source_json").unwrap());
        assert!(has_column(&connection, "playback_resume", "context_id").unwrap());
        assert!(has_column(&connection, "playback_last_session", "source_json").unwrap());
        assert!(has_column(&connection, "playback_last_session", "context_id").unwrap());
        assert_eq!(
            connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            5
        );
    }

    #[test]
    fn legacy_track_and_fts_schema_migrate_inside_the_verified_transaction() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE tracks (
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
                CREATE TABLE snapshot_tracks AS SELECT * FROM tracks WHERE 0;
                CREATE VIRTUAL TABLE tracks_fts USING fts5(
                  id UNINDEXED, title, artist, album, path
                );
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, favorite, added_at
                ) VALUES (
                  'legacy-track', 'Legacy', 'Artist', 'Album', 1000,
                  'C:\Music\legacy.flac', 0, '2026-08-08T00:00:00Z'
                );
                INSERT INTO tracks_fts(id, title, artist, album, path)
                VALUES ('legacy-track', 'Legacy', 'Artist', 'Album', 'C:\Music\legacy.flac');
                PRAGMA user_version = 1;
                "#,
            )
            .unwrap();

        migrate(&connection).unwrap();

        assert!(has_column(&connection, "tracks", "subsong").unwrap());
        assert!(has_column(&connection, "tracks_fts", "genre").unwrap());
        assert_eq!(
            connection
                .query_row(
                    "SELECT path FROM tracks WHERE id='legacy-track'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            r"C:\Music\legacy.flac"
        );
        quick_check(&connection).unwrap();
    }

    #[test]
    fn playback_resume_and_listening_artists_are_persisted_separately() {
        let connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        let track = get_track(&connection, &queue_ids[0]).unwrap().unwrap();
        let duration_ms = track.duration_ms.max(80_000);
        let playback_source = PlaybackSource::Explicit {
            track_ids: queue_ids,
        };
        replace_playback_resume_context(
            &connection,
            None,
            &track.id,
            0,
            duration_ms,
            Some(playback_source.clone()),
        )
        .unwrap();
        record_playback_progress(
            &connection,
            &PlaybackProgressRecord {
                track_id: track.id.clone(),
                position_ms: 20_000,
                duration_ms,
                listened_ms: Some(35_000),
                played_at: Some("2026-08-02T10:00:00+08:00".into()),
                completed: None,
                source: Some(playback_source.clone()),
            },
        )
        .unwrap();

        let resume = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(resume.len(), 1);
        assert_eq!(resume[0].track_id, track.id);
        assert_eq!(resume[0].source, Some(playback_source.clone()));
        let last_session = get_last_playback_session(&connection).unwrap().unwrap();
        assert_eq!(last_session.track_id, track.id);
        assert_eq!(last_session.position_ms, 20_000);
        assert_eq!(last_session.duration_ms, duration_ms);
        assert_eq!(last_session.source, Some(playback_source.clone()));

        record_playback_progress(
            &connection,
            &PlaybackProgressRecord {
                track_id: track.id.clone(),
                position_ms: duration_ms.saturating_sub(5_000),
                duration_ms,
                listened_ms: Some(1_000),
                played_at: Some("2026-08-02T10:01:00+08:00".into()),
                completed: None,
                source: None,
            },
        )
        .unwrap();
        assert_eq!(
            get_last_playback_session(&connection)
                .unwrap()
                .unwrap()
                .position_ms,
            0
        );
        assert_eq!(
            get_last_playback_session(&connection)
                .unwrap()
                .unwrap()
                .source,
            Some(playback_source)
        );

        clear_playback_resume(&connection).unwrap();
        assert!(list_playback_resume(&connection, 5).unwrap().is_empty());
        assert_eq!(
            top_listening_artists(&connection, 4).unwrap()[0].name,
            track.artist
        );
    }

    #[test]
    fn playback_resume_keeps_the_active_queue_context_while_progress_moves_its_anchor() {
        let connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        let first = get_track(&connection, &queue_ids[0]).unwrap().unwrap();
        let second = get_track(&connection, &queue_ids[1]).unwrap().unwrap();
        let queue_source = PlaybackSource::Explicit {
            track_ids: queue_ids.clone(),
        };
        replace_playback_resume_context(
            &connection,
            None,
            &first.id,
            0,
            first.duration_ms.max(80_000),
            Some(queue_source.clone()),
        )
        .unwrap();

        for (track, source, played_at) in [
            (&first, queue_source.clone(), "2026-08-04T10:00:00+08:00"),
            (
                &second,
                PlaybackSource::Explicit {
                    track_ids: vec![first.id.clone()],
                },
                "2026-08-04T10:01:00+08:00",
            ),
        ] {
            record_playback_progress(
                &connection,
                &PlaybackProgressRecord {
                    track_id: track.id.clone(),
                    position_ms: 20_000,
                    duration_ms: track.duration_ms.max(80_000),
                    listened_ms: None,
                    played_at: Some(played_at.into()),
                    completed: Some(false),
                    source: Some(source),
                },
            )
            .unwrap();
        }

        let resume = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(resume.len(), 1);
        assert_eq!(resume[0].track_id, second.id);
        assert_eq!(resume[0].source, Some(queue_source.clone()));
        assert_eq!(
            get_last_playback_session(&connection)
                .unwrap()
                .unwrap()
                .source,
            Some(queue_source)
        );
        assert_eq!(
            connection
                .query_row("SELECT COUNT(*) FROM playback_resume", [], |row| {
                    row.get::<_, u64>(0)
                })
                .unwrap(),
            1
        );
    }

    #[test]
    fn playback_resume_keeps_five_contexts_and_updates_an_existing_context_in_place() {
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 12);
        let first = get_track(&connection, &available[0]).unwrap().unwrap();
        let second = get_track(&connection, &available[1]).unwrap().unwrap();

        // Distinct executable queues so list-layer dedupe does not collapse them.
        for index in 0..6 {
            let pair = vec![available[index].clone(), available[index + 1].clone()];
            let start_id = pair[0].clone();
            replace_queue(&mut connection, &pair).unwrap();
            replace_playback_resume_context(
                &connection,
                Some(&format!("context-{index}")),
                &start_id,
                20_000,
                first.duration_ms.max(80_000),
                Some(PlaybackSource::Explicit { track_ids: pair }),
            )
            .unwrap();
        }
        // Display list is hard-capped at five; storage may retain more candidates.
        let contexts = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(contexts.len(), 5);
        let stored: u64 = connection
            .query_row("SELECT COUNT(*) FROM playback_resume", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            stored, 6,
            "storage window keeps the sixth context for later eligibility fill"
        );

        let pair_3 = vec![available[3].clone(), available[4].clone()];
        replace_queue(&mut connection, &pair_3).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-3"),
            &available[3],
            21_000,
            second.duration_ms.max(80_000),
            Some(PlaybackSource::Explicit { track_ids: pair_3 }),
        )
        .unwrap();
        let contexts = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(contexts.len(), 5);
        let updated = contexts
            .iter()
            .find(|item| item.context_id == "context-3")
            .unwrap();
        assert_eq!(updated.track_id, available[3]);
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM playback_resume WHERE context_id='context-3'",
                    [],
                    |row| row.get::<_, u64>(0),
                )
                .unwrap(),
            1
        );
    }

    #[test]
    fn list_playback_resume_fills_limit_after_eligibility_filter() {
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 8);
        // Three ineligible single-track crumbs plus five multi-track queues.
        // Storage keeps more than five rows so filtering can still fill the
        // display limit instead of returning 2–3 visible contexts.
        for index in 0..3 {
            let track = get_track(&connection, &available[index]).unwrap().unwrap();
            replace_playback_resume_context(
                &connection,
                Some(&format!("crumb-{index}")),
                &track.id,
                1_000,
                track.duration_ms.max(80_000),
                Some(PlaybackSource::Explicit {
                    track_ids: vec![track.id.clone()],
                }),
            )
            .unwrap();
        }
        for index in 0..5 {
            let pair = vec![available[index].clone(), available[index + 1].clone()];
            replace_queue(&mut connection, &pair).unwrap();
            let track = get_track(&connection, &pair[0]).unwrap().unwrap();
            replace_playback_resume_context(
                &connection,
                Some(&format!("queue-{index}")),
                &track.id,
                20_000,
                track.duration_ms.max(80_000),
                Some(PlaybackSource::Explicit { track_ids: pair }),
            )
            .unwrap();
        }

        let stored: u64 = connection
            .query_row("SELECT COUNT(*) FROM playback_resume", [], |row| row.get(0))
            .unwrap();
        assert!(stored >= 8, "storage window must retain crumbs + queues");

        let contexts = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(contexts.len(), 5);
        assert!(contexts.iter().all(|item| item.track_count > 1));
        assert!(contexts
            .iter()
            .all(|item| item.context_id.starts_with("queue-")));
    }

    #[test]
    fn write_playback_resume_merges_identical_executable_queues() {
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 4);
        let pair = vec![available[0].clone(), available[1].clone()];
        replace_queue(&mut connection, &pair).unwrap();
        let track = get_track(&connection, &pair[0]).unwrap().unwrap();
        let source = PlaybackSource::Explicit {
            track_ids: pair.clone(),
        };

        replace_playback_resume_context(
            &connection,
            Some("identity-a"),
            &track.id,
            20_000,
            track.duration_ms.max(80_000),
            Some(source.clone()),
        )
        .unwrap();
        // A second write with a different requested id but the same executable
        // snapshot must not leave two home-list pointers at the same queue.
        replace_playback_resume_context(
            &connection,
            Some("identity-b"),
            &track.id,
            21_000,
            track.duration_ms.max(80_000),
            Some(source),
        )
        .unwrap();

        let count: u64 = connection
            .query_row("SELECT COUNT(*) FROM playback_resume", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let contexts = list_playback_resume(&connection, 5).unwrap();
        assert_eq!(contexts.len(), 1);
        assert_eq!(contexts[0].context_id, "identity-b");
        assert_eq!(contexts[0].track_count, 2);
    }

    #[test]
    fn list_playback_resume_dedupes_identical_executable_queues() {
        let connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        assert!(queue_ids.len() >= 2);
        let first = get_track(&connection, &queue_ids[0]).unwrap().unwrap();
        let explicit = PlaybackSource::Explicit {
            track_ids: queue_ids.clone(),
        };
        // Named identity and a later Explicit twin of the same expanded queue.
        replace_playback_resume_context(
            &connection,
            Some(r#"{"type":"album","albumId":"love-music"}"#),
            &first.id,
            20_000,
            first.duration_ms.max(80_000),
            Some(explicit.clone()),
        )
        .unwrap();
        replace_playback_resume_context(
            &connection,
            Some(serde_json::to_string(&explicit).unwrap().as_str()),
            &first.id,
            21_000,
            first.duration_ms.max(80_000),
            Some(explicit),
        )
        .unwrap();

        let contexts = list_playback_resume(&connection, 5).unwrap();
        let matching = contexts
            .iter()
            .filter(|item| item.track_count == queue_ids.len() as u64)
            .count();
        assert_eq!(
            matching, 1,
            "identical executable queues must collapse to one resume row"
        );
        let explicit_id = serde_json::to_string(&PlaybackSource::Explicit {
            track_ids: queue_ids.clone(),
        })
        .unwrap();
        // The Explicit write is active, so it wins over the named twin.
        assert_eq!(contexts[0].context_id, explicit_id);
        assert_eq!(contexts[0].track_count, queue_ids.len() as u64);
    }

    #[test]
    fn list_playback_resume_pins_the_active_context_first() {
        let mut connection = database();
        let available = queue_track_ids(&connection).unwrap();
        assert!(available.len() >= 3);
        let older_ids = available[..2].to_vec();
        let active_ids = available[1..3].to_vec();
        let first = get_track(&connection, &older_ids[0]).unwrap().unwrap();
        let second = get_track(&connection, &active_ids[0]).unwrap().unwrap();

        // Canonical source is the live queue, so swap it between writes to get
        // two genuinely different executable snapshots.
        replace_queue(&mut connection, &older_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-older"),
            &first.id,
            20_000,
            first.duration_ms.max(80_000),
            Some(PlaybackSource::Explicit {
                track_ids: older_ids.clone(),
            }),
        )
        .unwrap();

        replace_queue(&mut connection, &active_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-active"),
            &second.id,
            21_000,
            second.duration_ms.max(80_000),
            Some(PlaybackSource::Explicit {
                track_ids: active_ids,
            }),
        )
        .unwrap();
        // Force equal timestamps so ORDER BY updated_at alone is ambiguous.
        connection
            .execute(
                "UPDATE playback_resume SET updated_at='2026-08-06T00:00:00+08:00'",
                [],
            )
            .unwrap();

        let contexts = list_playback_resume(&connection, 5).unwrap();
        assert!(contexts.len() >= 2);
        assert_eq!(contexts[0].context_id, "context-active");
        assert!(contexts
            .iter()
            .any(|item| item.context_id == "context-older"));
    }

    #[test]
    fn list_playback_resume_never_merges_a_foreign_session_into_a_row() {
        // Screenshot repro: a stale active-context marker stamped the live
        // session with the victim row's context id; the list then displayed
        // the live queue's anchor/count/artwork under the victim's identity
        // until a reload. The override now requires both queues to agree up
        // to and including the live track.
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 8);
        let victim_ids = available[..3].to_vec();
        let live_ids = available[3..5].to_vec();
        let victim_anchor = victim_ids[0].clone();

        replace_queue(&mut connection, &victim_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-victim"),
            &victim_anchor,
            20_000,
            80_000,
            Some(PlaybackSource::Explicit {
                track_ids: victim_ids.clone(),
            }),
        )
        .unwrap();
        replace_queue(&mut connection, &live_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-live"),
            &live_ids[0],
            0,
            80_000,
            Some(PlaybackSource::Explicit {
                track_ids: live_ids.clone(),
            }),
        )
        .unwrap();

        // Stale marker: the live session carries the victim's context id.
        connection
            .execute(
                r#"
                INSERT INTO playback_last_session(id, track_id, position_ms, duration_ms, updated_at, source_json, context_id)
                VALUES (1, ?1, 20000, 80000, '2026-08-06T10:00:00+08:00', ?2, 'context-victim')
                ON CONFLICT(id) DO UPDATE SET
                  track_id=excluded.track_id,
                  position_ms=excluded.position_ms,
                  duration_ms=excluded.duration_ms,
                  updated_at=excluded.updated_at,
                  source_json=excluded.source_json,
                  context_id=excluded.context_id
                "#,
                params![
                    live_ids[0],
                    serde_json::to_string(&PlaybackSource::Explicit {
                        track_ids: live_ids.clone(),
                    })
                    .unwrap(),
                ],
            )
            .unwrap();

        let contexts = list_playback_resume(&connection, 5).unwrap();
        let victim = contexts
            .iter()
            .find(|item| item.context_id == "context-victim")
            .unwrap();
        assert_eq!(
            victim.track_id, victim_anchor,
            "foreign session must not move the row's anchor"
        );
        assert_eq!(
            victim.source,
            Some(PlaybackSource::Explicit {
                track_ids: victim_ids.clone(),
            }),
            "foreign session must not swap the row's queue",
        );
        assert_eq!(victim.track_count, victim_ids.len() as u64);

        // A session stamped with the queue it actually belongs to still merges.
        connection
            .execute(
                "UPDATE playback_last_session SET context_id='context-live', track_id=?1 WHERE id=1",
                params![live_ids[1]],
            )
            .unwrap();
        let contexts = list_playback_resume(&connection, 5).unwrap();
        let live = contexts
            .iter()
            .find(|item| item.context_id == "context-live")
            .unwrap();
        assert_eq!(
            live.track_id, live_ids[1],
            "in-queue advancement still follows the live track"
        );
    }

    #[test]
    fn record_playback_progress_heals_a_stale_active_context_marker() {
        // Playback adopted without `player_play_context` (e.g. Bridge-side)
        // leaves the persisted marker on the outgoing context. A progress
        // record carrying its identity source must converge the marker back
        // to the context that owns the live executable queue.
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 8);
        let outgoing_ids = available[..2].to_vec();
        let live_ids = available[2..5].to_vec();

        replace_queue(&mut connection, &outgoing_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-outgoing"),
            &outgoing_ids[0],
            20_000,
            80_000,
            Some(PlaybackSource::Explicit {
                track_ids: outgoing_ids.clone(),
            }),
        )
        .unwrap();
        replace_queue(&mut connection, &live_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("context-live"),
            &live_ids[0],
            0,
            80_000,
            Some(PlaybackSource::Explicit {
                track_ids: live_ids.clone(),
            }),
        )
        .unwrap();
        // Simulate adoption: queue switched to live, marker stuck on outgoing.
        connection
            .execute(
                "UPDATE cache_meta SET value='context-outgoing' WHERE key=?1",
                params![PLAYBACK_RESUME_ACTIVE_CONTEXT_KEY],
            )
            .unwrap();

        record_playback_progress(
            &connection,
            &PlaybackProgressRecord {
                track_id: live_ids[1].clone(),
                position_ms: 20_000,
                duration_ms: 80_000,
                listened_ms: None,
                played_at: Some("2026-08-06T10:00:00+08:00".into()),
                completed: Some(false),
                source: Some(PlaybackSource::Explicit {
                    track_ids: live_ids.clone(),
                }),
            },
        )
        .unwrap();

        assert_eq!(
            active_playback_context_id(&connection).unwrap().as_deref(),
            Some("context-live"),
            "marker must converge to the owner of the live queue",
        );
        assert_eq!(
            get_last_playback_session(&connection)
                .unwrap()
                .unwrap()
                .context_id
                .as_deref(),
            Some("context-live"),
        );
        let contexts = list_playback_resume(&connection, 5).unwrap();
        let live = contexts
            .iter()
            .find(|item| item.context_id == "context-live")
            .unwrap();
        assert_eq!(live.track_id, live_ids[1]);
        let outgoing = contexts
            .iter()
            .find(|item| item.context_id == "context-outgoing")
            .unwrap();
        assert_eq!(outgoing.track_id, outgoing_ids[0]);
    }

    #[test]
    fn list_playback_resume_merges_queue_drift_only_up_to_the_live_track() {
        // Heartbeat may replace the queue tail inside one context. The live
        // session still merges while the live track is inside the shared
        // prefix, but once playback moves into the replaced tail the stored
        // snapshot no longer explains the session and the row keeps its own
        // anchor until the next checkpoint freeze.
        let mut connection = database();
        let available = insert_numbered_tracks(&mut connection, 8);
        let initial_ids = available[..4].to_vec();
        let drifted_ids = vec![
            available[0].clone(),
            available[1].clone(),
            available[4].clone(),
            available[5].clone(),
        ];
        let identity_source = PlaybackSource::Explicit {
            track_ids: initial_ids.clone(),
        };

        replace_queue(&mut connection, &initial_ids).unwrap();
        replace_playback_resume_context(
            &connection,
            None,
            &initial_ids[0],
            0,
            80_000,
            Some(identity_source.clone()),
        )
        .unwrap();

        replace_queue(&mut connection, &drifted_ids).unwrap();
        for (track_id, expected_anchor) in [
            (initial_ids[1].clone(), initial_ids[1].clone()),
            (available[4].clone(), initial_ids[0].clone()),
        ] {
            record_playback_progress(
                &connection,
                &PlaybackProgressRecord {
                    track_id,
                    position_ms: 20_000,
                    duration_ms: 80_000,
                    listened_ms: None,
                    played_at: Some("2026-08-06T10:00:00+08:00".into()),
                    completed: Some(false),
                    source: Some(identity_source.clone()),
                },
            )
            .unwrap();
            let contexts = list_playback_resume(&connection, 5).unwrap();
            assert_eq!(contexts.len(), 1);
            assert_eq!(contexts[0].track_id, expected_anchor);
        }
    }

    #[test]
    fn outgoing_context_freezes_an_extended_queue_before_the_next_queue_replaces_it() {
        let mut connection = database();
        let available = queue_track_ids(&connection).unwrap();
        assert!(available.len() >= 3);
        let initial = available[..2].to_vec();
        replace_queue(&mut connection, &initial).unwrap();
        let anchor = get_track(&connection, &initial[1]).unwrap().unwrap();
        let identity_source = PlaybackSource::Explicit {
            track_ids: initial.clone(),
        };
        replace_playback_resume_context(
            &connection,
            Some("extended-context"),
            &anchor.id,
            20_000,
            anchor.duration_ms.max(80_000),
            Some(identity_source.clone()),
        )
        .unwrap();

        let expanded = available[..3].to_vec();
        replace_queue(&mut connection, &expanded).unwrap();
        checkpoint_active_playback_resume_before_rebuild(
            &connection,
            &anchor.id,
            21_000,
            anchor.duration_ms.max(80_000),
            Some(identity_source),
        )
        .unwrap();

        replace_queue(&mut connection, &[available[0].clone()]).unwrap();
        replace_playback_resume_context(
            &connection,
            Some("next-context"),
            &available[0],
            0,
            get_track(&connection, &available[0])
                .unwrap()
                .unwrap()
                .duration_ms,
            Some(PlaybackSource::Explicit {
                track_ids: vec![available[0].clone()],
            }),
        )
        .unwrap();

        let contexts = list_playback_resume(&connection, 5).unwrap();
        let outgoing = contexts
            .iter()
            .find(|item| item.context_id == "extended-context")
            .unwrap();
        assert_eq!(outgoing.track_count, expanded.len() as u64);
        assert_eq!(
            outgoing.source,
            Some(PlaybackSource::Explicit {
                track_ids: expanded
            })
        );
    }

    #[test]
    fn playlist_created_from_queue_preserves_order_and_duplicates() {
        let mut connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        let ordered = vec![
            queue_ids[1].clone(),
            queue_ids[0].clone(),
            queue_ids[1].clone(),
        ];
        let playlist =
            create_playlist_with_tracks(&mut connection, "Saved queue", None, &ordered).unwrap();
        let items = playlist_items(&connection, &playlist.id, 0, 10).unwrap();
        assert_eq!(
            items
                .items
                .iter()
                .map(|item| item.track.id.clone())
                .collect::<Vec<_>>(),
            ordered
        );
    }

    #[test]
    fn clearing_resume_survives_progress_and_exit_until_a_new_context_is_built() {
        let connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        let track = get_track(&connection, &queue_ids[0]).unwrap().unwrap();
        let source = PlaybackSource::Explicit {
            track_ids: queue_ids,
        };

        replace_playback_resume_context(
            &connection,
            None,
            &track.id,
            0,
            track.duration_ms,
            Some(source.clone()),
        )
        .unwrap();
        clear_playback_resume(&connection).unwrap();
        record_playback_progress(
            &connection,
            &PlaybackProgressRecord {
                track_id: track.id.clone(),
                position_ms: 20_000,
                duration_ms: track.duration_ms,
                listened_ms: None,
                played_at: Some("2026-08-04T10:00:00+08:00".into()),
                completed: Some(false),
                source: Some(source.clone()),
            },
        )
        .unwrap();
        assert!(checkpoint_playback_resume_on_exit(
            &connection,
            &track.id,
            20_000,
            track.duration_ms,
            Some(source.clone()),
        )
        .unwrap()
        .is_none());
        assert!(list_playback_resume(&connection, 5).unwrap().is_empty());

        replace_playback_resume_context(
            &connection,
            None,
            &track.id,
            0,
            track.duration_ms,
            Some(source),
        )
        .unwrap();
        assert_eq!(list_playback_resume(&connection, 5).unwrap().len(), 1);
    }

    #[test]
    fn removing_the_active_resume_context_survives_the_exit_checkpoint() {
        let connection = database();
        let queue_ids = queue_track_ids(&connection).unwrap();
        let track = get_track(&connection, &queue_ids[0]).unwrap().unwrap();
        let source = PlaybackSource::Explicit {
            track_ids: queue_ids,
        };

        replace_playback_resume_context(
            &connection,
            Some("removable-context"),
            &track.id,
            20_000,
            track.duration_ms,
            Some(source.clone()),
        )
        .unwrap();
        assert!(remove_playback_resume(&connection, "removable-context").unwrap());
        assert!(checkpoint_playback_resume_on_exit(
            &connection,
            &track.id,
            21_000,
            track.duration_ms,
            Some(source.clone()),
        )
        .unwrap()
        .is_none());
        assert!(list_playback_resume(&connection, 5).unwrap().is_empty());

        replace_playback_resume_context(
            &connection,
            Some("removable-context"),
            &track.id,
            0,
            track.duration_ms,
            Some(source),
        )
        .unwrap();
        assert_eq!(list_playback_resume(&connection, 5).unwrap().len(), 1);
    }

    #[test]
    fn compilation_tracks_with_different_artists_share_one_album_detail() {
        let connection = database();
        for (index, artist) in ["Vocalist A", "Vocalist B"].into_iter().enumerate() {
            let path = format!(r"D:\Compilation\shared-{index}.flac");
            connection
                .execute(
                    r#"
                    INSERT INTO tracks(
                      id, title, artist, album, duration_ms, path, subsong, added_at
                    ) VALUES (?1, ?2, ?3, 'Shared Soundtrack', 1000, ?4, 0, ?5)
                    "#,
                    params![
                        stable_track_id(&path),
                        format!("Song {index}"),
                        artist,
                        path,
                        chrono::Utc::now().to_rfc3339()
                    ],
                )
                .unwrap();
        }

        let albums = list_albums(&connection, Some("Shared Soundtrack"), 0, 10).unwrap();
        assert_eq!(albums.total, 1);
        assert_eq!(albums.items[0].track_count, 2);
        assert_eq!(albums.items[0].artist, "多位艺人");
        let detail = list_collection_tracks(
            &connection,
            &PlaybackSource::Album {
                album_id: albums.items[0].id.clone(),
            },
            0,
            10,
        )
        .unwrap();
        assert_eq!(detail.total, 2);
        assert_eq!(detail.items.len(), 2);
        let sibling_ids = artwork_album_sibling_ids(&connection, &detail.items[0].id).unwrap();
        assert_eq!(sibling_ids, vec![detail.items[1].id.clone()]);
    }

    #[test]
    fn slash_credit_artists_are_indexed_as_contributors() {
        let connection = database();
        let raw = "*菜乃/ろん/こばと/F9/nayuta/のぞむ/nameless";
        let path = r"D:\Compilation\slash-credit.flac";
        connection
            .execute(
                r#"
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, subsong, added_at
                ) VALUES (?1, 'Slash Credit', ?2, 'Contributor Album', 120000, ?3, 0, ?4)
                "#,
                params![
                    stable_track_id(path),
                    raw,
                    path,
                    chrono::Utc::now().to_rfc3339()
                ],
            )
            .unwrap();

        let artists = list_artists(&connection, Some("ろん"), 0, 10).unwrap();
        assert!(artists.items.iter().any(|artist| artist.name == "ろん"));
        assert!(!artists.items.iter().any(|artist| artist.name == raw));
        let contributor = artists
            .items
            .iter()
            .find(|artist| artist.name == "ろん")
            .unwrap();
        let detail = list_collection_tracks(
            &connection,
            &PlaybackSource::Artist {
                artist_id: contributor.id.clone(),
            },
            0,
            10,
        )
        .unwrap();
        assert!(detail.items.iter().any(|track| track.artist == raw));
    }

    #[test]
    fn two_token_slash_credits_do_not_require_standalone_artist_evidence() {
        let connection = database();
        for (index, artist) in ["40mP/GUMI", "Gəyxe/HJLL"].into_iter().enumerate() {
            let path = format!(r"D:\Vocaloid\leading-credit-{index}.flac");
            connection
                .execute(
                    r#"
                    INSERT INTO tracks(
                      id, title, artist, album, duration_ms, path, subsong, added_at
                    ) VALUES (?1, ?2, ?3, 'Leading Credit Album', 120000, ?4, 0, ?5)
                    "#,
                    params![
                        stable_track_id(&path),
                        format!("Leading Credit {index}"),
                        artist,
                        path,
                        chrono::Utc::now().to_rfc3339()
                    ],
                )
                .unwrap();
        }

        let artists = list_artists(&connection, None, 0, 50).unwrap();
        assert!(artists.items.iter().any(|artist| artist.name == "40mP"));
        assert!(artists.items.iter().any(|artist| artist.name == "GUMI"));
        assert!(artists.items.iter().any(|artist| artist.name == "Gəyxe"));
        assert!(artists.items.iter().any(|artist| artist.name == "HJLL"));
        assert!(!artists
            .items
            .iter()
            .any(|artist| artist.name == "40mP/GUMI"));
        assert!(!artists
            .items
            .iter()
            .any(|artist| artist.name == "Gəyxe/HJLL"));
        assert_eq!(summary(&connection).unwrap().artist_count, artists.total);

        let gumi = artists
            .items
            .iter()
            .find(|artist| artist.name == "GUMI")
            .unwrap();
        let detail = list_collection_tracks(
            &connection,
            &PlaybackSource::Artist {
                artist_id: gumi.id.clone(),
            },
            0,
            10,
        )
        .unwrap();
        assert!(detail.items.iter().any(|track| track.artist == "40mP/GUMI"));
    }

    #[test]
    fn protected_slash_artist_names_stay_whole() {
        assert_eq!(contributor_names("AC/DC"), vec!["AC/DC".to_string()]);
    }

    #[test]
    fn library_sort_modes_are_applied_server_side() {
        let connection = database();
        let tracks = list_tracks_sorted(&connection, "tracks", None, Some("title:asc"), 0, 50)
            .unwrap()
            .items;
        assert!(tracks
            .windows(2)
            .all(|pair| pair[0].title.to_lowercase() <= pair[1].title.to_lowercase()));

        for sort in ["artist:asc", "album:asc", "year:desc", "recent:desc"] {
            assert_eq!(
                list_tracks_sorted(&connection, "tracks", None, Some(sort), 0, 50)
                    .unwrap()
                    .total,
                12
            );
        }
        for sort in [
            "title:asc",
            "artist:asc",
            "year:desc",
            "trackCount:desc",
            "recent:desc",
        ] {
            assert_eq!(
                list_albums_sorted(&connection, None, Some(sort), 0, 50)
                    .unwrap()
                    .total,
                4
            );
        }
        for sort in ["name:asc", "trackCount:desc", "albumCount:desc"] {
            assert_eq!(
                list_artists_sorted(&connection, None, Some(sort), 0, 50)
                    .unwrap()
                    .total,
                4
            );
        }
    }

    #[test]
    fn track_location_uses_the_same_filter_and_sort_as_the_visible_page() {
        let connection = database();
        for (view, query, sort) in [
            ("tracks", None, Some("title:asc")),
            ("tracks", None, Some("year:desc")),
            ("favorites", None, Some("artist:asc")),
            ("tracks", Some("electronic"), Some("title:asc")),
            ("tracks", Some("electronic"), None),
        ] {
            let page = list_tracks_sorted(&connection, view, query, sort, 0, 500).unwrap();
            assert!(!page.items.is_empty());
            for (index, track) in page.items.iter().enumerate() {
                let located = locate_track_sorted(&connection, &track.id, view, query, sort)
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    located.track_index, index as u64,
                    "wrong position for {} in {view:?}/{query:?}/{sort:?}",
                    track.title
                );
            }
        }
    }

    #[test]
    fn library_playback_context_uses_the_visible_sort_and_filter() {
        let connection = database();
        for (view, query, sort) in [
            ("tracks", None, "title:asc"),
            ("tracks", None, "year:desc"),
            ("favorites", None, "artist:asc"),
            ("tracks", Some("electronic"), "title:asc"),
        ] {
            let visible = list_tracks_sorted(&connection, view, query, Some(sort), 0, 500)
                .unwrap()
                .items
                .into_iter()
                .map(|track| track.id)
                .collect::<Vec<_>>();
            let source = PlaybackSource::Library {
                view: Some(view.to_owned()),
                query: query.map(str::to_owned),
                sort: Some(serde_json::Value::String(sort.to_owned())),
            };

            assert_eq!(
                resolve_playback_source(&connection, &source).unwrap(),
                visible
            );
        }
    }

    fn listening_daily_create_sql(connection: &Connection) -> String {
        connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='listening_daily'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn insert_listening_daily_row(
        connection: &Connection,
        track_id: &str,
        local_day: &str,
        listened_ms: i64,
        qualifying_plays: i64,
        last_played_at: &str,
    ) {
        connection
            .execute(
                r#"
                INSERT INTO listening_daily(
                  track_id, local_day, listened_ms, qualifying_plays, last_played_at
                ) VALUES (?1, ?2, ?3, ?4, ?5)
                "#,
                params![
                    track_id,
                    local_day,
                    listened_ms,
                    qualifying_plays,
                    last_played_at
                ],
            )
            .unwrap();
    }

    fn listening_daily_row_count(connection: &Connection, track_id: &str) -> i64 {
        connection
            .query_row(
                "SELECT COUNT(*) FROM listening_daily WHERE track_id=?1",
                params![track_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn listening_daily_survives_track_delete_after_rescan_style_removal() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .unwrap();
        migrate(&connection).unwrap();
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .unwrap();

        let sql = listening_daily_create_sql(&connection);
        assert!(
            !sql.to_ascii_uppercase().contains("REFERENCES"),
            "listening_daily must not keep a tracks foreign key: {sql}"
        );

        let path = r"D:\Rescan\moved-track.flac";
        let track_id = stable_track_id(path);
        connection
            .execute(
                r#"
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, subsong, added_at
                ) VALUES (?1, 'Moved', 'Artist', 'Album', 1000, ?2, 0, ?3)
                "#,
                params![track_id, path, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        insert_listening_daily_row(
            &connection,
            &track_id,
            "2026-08-01",
            90_000,
            2,
            "2026-08-01T12:00:00+00:00",
        );
        insert_listening_daily_row(
            &connection,
            &track_id,
            "2026-08-02",
            45_000,
            1,
            "2026-08-02T18:00:00+00:00",
        );

        // Managed rescan deletes tracks that vanished from the current
        // generation (renames / moves change the stable id).
        connection
            .execute("DELETE FROM tracks WHERE id=?1", params![track_id])
            .unwrap();

        assert_eq!(listening_daily_row_count(&connection, &track_id), 2);
        let listened_ms: i64 = connection
            .query_row(
                "SELECT SUM(listened_ms) FROM listening_daily WHERE track_id=?1",
                params![track_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(listened_ms, 135_000);
    }

    #[test]
    fn listening_daily_migration_drops_cascade_and_keeps_existing_rows() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE tracks (
                  id TEXT PRIMARY KEY,
                  title TEXT NOT NULL,
                  artist TEXT NOT NULL,
                  album TEXT NOT NULL,
                  duration_ms INTEGER NOT NULL DEFAULT 0,
                  path TEXT NOT NULL,
                  subsong INTEGER NOT NULL DEFAULT 0,
                  root_id TEXT,
                  file_size INTEGER,
                  modified_at TEXT,
                  external INTEGER NOT NULL DEFAULT 0,
                  artwork_url TEXT,
                  track_number INTEGER,
                  disc_number INTEGER,
                  year INTEGER,
                  genre TEXT,
                  favorite INTEGER NOT NULL DEFAULT 0,
                  added_at TEXT NOT NULL
                );
                CREATE TABLE snapshot_tracks AS SELECT * FROM tracks WHERE 0;
                CREATE TABLE listening_daily (
                  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
                  local_day TEXT NOT NULL,
                  listened_ms INTEGER NOT NULL DEFAULT 0,
                  qualifying_plays INTEGER NOT NULL DEFAULT 0,
                  last_played_at TEXT NOT NULL,
                  PRIMARY KEY(track_id, local_day)
                );
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, favorite, added_at
                ) VALUES (
                  'gone-track', 'Gone', 'Artist', 'Album', 1000,
                  'C:\Music\gone.flac', 0, '2026-08-01T00:00:00Z'
                );
                INSERT INTO listening_daily(
                  track_id, local_day, listened_ms, qualifying_plays, last_played_at
                ) VALUES (
                  'gone-track', '2026-08-01', 120000, 3, '2026-08-01T20:00:00Z'
                );
                PRAGMA user_version = 4;
                "#,
            )
            .unwrap();

        assert!(listening_daily_create_sql(&connection)
            .to_ascii_uppercase()
            .contains("REFERENCES"));
        connection
            .execute("DELETE FROM tracks WHERE id='gone-track'", [])
            .unwrap();
        assert_eq!(
            listening_daily_row_count(&connection, "gone-track"),
            0,
            "pre-migration CASCADE must still wipe history so the fixture is honest"
        );

        connection
            .execute(
                r#"
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, favorite, added_at
                ) VALUES (
                  'gone-track', 'Gone', 'Artist', 'Album', 1000,
                  'C:\Music\gone.flac', 0, '2026-08-01T00:00:00Z'
                )
                "#,
                [],
            )
            .unwrap();
        insert_listening_daily_row(
            &connection,
            "gone-track",
            "2026-08-01",
            120_000,
            3,
            "2026-08-01T20:00:00Z",
        );
        connection.pragma_update(None, "user_version", 4).unwrap();

        migrate(&connection).unwrap();
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .unwrap();

        assert!(!listening_daily_create_sql(&connection)
            .to_ascii_uppercase()
            .contains("REFERENCES"));
        assert_eq!(
            connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            5
        );

        connection
            .execute("DELETE FROM tracks WHERE id='gone-track'", [])
            .unwrap();
        assert_eq!(listening_daily_row_count(&connection, "gone-track"), 1);
    }

    #[test]
    fn similar_radio_excludes_the_queue_and_relaxes_to_the_library() {
        let connection = database();
        let tracks = list_tracks(&connection, "tracks", None, 0, 50)
            .unwrap()
            .items;
        let current = tracks[0].id.clone();
        let excluded = tracks
            .iter()
            .take(3)
            .map(|track| track.id.clone())
            .collect::<Vec<_>>();
        let candidates =
            similar_track_candidates(&connection, &[current.clone()], &excluded, 30).unwrap();

        assert!(!candidates.is_empty());
        assert!(candidates.iter().all(|id| !excluded.contains(id)));
        assert!(candidates.len() <= 30);
    }

    fn insert_scored_track(
        connection: &Connection,
        path: &str,
        title: &str,
        artist: &str,
        album: &str,
        year: i32,
        genre: &str,
        favorite: bool,
    ) -> String {
        let id = stable_track_id(path);
        connection
            .execute(
                r#"
                INSERT INTO tracks(
                  id, title, artist, album, duration_ms, path, subsong,
                  year, genre, favorite, added_at
                ) VALUES (?1, ?2, ?3, ?4, 1000, ?5, 0, ?6, ?7, ?8, ?9)
                "#,
                params![
                    id,
                    title,
                    artist,
                    album,
                    path,
                    year,
                    genre,
                    favorite,
                    chrono::Utc::now().to_rfc3339()
                ],
            )
            .unwrap();
        id
    }

    fn empty_library() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        migrate(&connection).unwrap();
        connection
    }

    fn greedy_candidates(
        connection: &Connection,
        seeds: &[String],
        excluded: &[String],
        limit: usize,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Vec<String> {
        let mut greedy = || 0.0;
        similar_track_candidates_with_sampler(connection, seeds, excluded, limit, now, &mut greedy)
            .unwrap()
    }

    fn fixed_now() -> chrono::DateTime<chrono::Utc> {
        chrono::TimeZone::with_ymd_and_hms(&chrono::Utc, 2026, 8, 29, 12, 0, 0).unwrap()
    }

    #[test]
    fn similar_radio_caps_same_album_and_artist_inside_a_batch() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://quota/seed.flac",
            "Seed",
            "Same Artist",
            "Same Album",
            2024,
            "Rock",
            false,
        );
        for index in 0..6 {
            insert_scored_track(
                &connection,
                &format!("demo://quota/same-{index}.flac"),
                &format!("Same {index}"),
                "Same Artist",
                "Same Album",
                2024,
                "Rock",
                false,
            );
        }
        let mut others = Vec::new();
        for index in 0..6 {
            others.push(insert_scored_track(
                &connection,
                &format!("demo://quota/other-{index}.flac"),
                &format!("Other {index}"),
                &format!("Artist {index}"),
                &format!("Album {index}"),
                2024,
                "Rock",
                false,
            ));
        }

        let picked = greedy_candidates(&connection, &[seed.clone()], &[], 8, fixed_now());
        let same_album = picked
            .iter()
            .filter(|id| !others.contains(id) && *id != &seed)
            .count();
        assert_eq!(same_album, crate::heartbeat::HEARTBEAT_MAX_PER_ALBUM);
        assert_eq!(picked.len(), 8);
    }

    #[test]
    fn similar_radio_boosts_favorites_and_log_scaled_play_counts() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://behavior/seed.flac",
            "Seed",
            "Seed Artist",
            "Seed Album",
            2020,
            "Jazz",
            false,
        );
        let plain = insert_scored_track(
            &connection,
            "demo://behavior/plain.flac",
            "Plain",
            "Other",
            "A",
            2000,
            "Folk",
            false,
        );
        let liked = insert_scored_track(
            &connection,
            "demo://behavior/liked.flac",
            "Liked",
            "Other",
            "B",
            2000,
            "Folk",
            true,
        );
        let familiar = insert_scored_track(
            &connection,
            "demo://behavior/familiar.flac",
            "Familiar",
            "Other",
            "C",
            2000,
            "Folk",
            false,
        );
        insert_listening_daily_row(
            &connection,
            &familiar,
            "2026-01-01",
            90_000,
            5,
            "2026-01-01T12:00:00+00:00",
        );

        let picked = greedy_candidates(&connection, &[seed], &[], 3, fixed_now());
        assert_eq!(picked[0], liked);
        assert_eq!(picked[1], familiar);
        assert_eq!(picked[2], plain);
    }

    #[test]
    fn similar_radio_downweights_recent_listening_daily_instead_of_excluding() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://fresh/seed.flac",
            "Seed",
            "Seed Artist",
            "Seed Album",
            2020,
            "Jazz",
            false,
        );
        let stale = insert_scored_track(
            &connection,
            "demo://fresh/stale.flac",
            "Stale",
            "Other",
            "A",
            2000,
            "Folk",
            false,
        );
        let recent = insert_scored_track(
            &connection,
            "demo://fresh/recent.flac",
            "Recent",
            "Other",
            "B",
            2000,
            "Folk",
            false,
        );
        insert_listening_daily_row(
            &connection,
            &stale,
            "2026-01-01",
            90_000,
            4,
            "2026-01-01T12:00:00+00:00",
        );
        insert_listening_daily_row(
            &connection,
            &recent,
            "2026-08-28",
            90_000,
            4,
            "2026-08-28T12:00:00+00:00",
        );

        let picked = greedy_candidates(&connection, &[seed], &[], 2, fixed_now());
        assert_eq!(picked, vec![stale, recent.clone()]);
        assert!(
            picked.contains(&recent),
            "recent listening_daily rows stay eligible after the freshness penalty"
        );
    }

    #[test]
    fn similar_radio_matches_genre_tokens_and_decays_year() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://match/seed.flac",
            "Seed",
            "Seed Artist",
            "Seed Album",
            2024,
            "Rock / Pop",
            false,
        );
        let genre_hit = insert_scored_track(
            &connection,
            "demo://match/genre.flac",
            "Genre Hit",
            "Other",
            "A",
            2010,
            "Pop; Electronic",
            false,
        );
        let year_near = insert_scored_track(
            &connection,
            "demo://match/year-near.flac",
            "Year Near",
            "Other",
            "B",
            2019,
            "Jazz",
            false,
        );
        let year_far = insert_scored_track(
            &connection,
            "demo://match/year-far.flac",
            "Year Far",
            "Other",
            "C",
            2010,
            "Jazz",
            false,
        );

        let picked = greedy_candidates(&connection, &[seed], &[], 3, fixed_now());
        assert_eq!(picked[0], genre_hit);
        assert_eq!(picked[1], year_near);
        assert_eq!(picked[2], year_far);
    }

    #[test]
    fn similar_radio_weights_session_seeds_with_decay() {
        let connection = empty_library();
        let older = insert_scored_track(
            &connection,
            "demo://seeds/older.flac",
            "Older",
            "Older Artist",
            "Older Album",
            2010,
            "Jazz",
            false,
        );
        let current = insert_scored_track(
            &connection,
            "demo://seeds/current.flac",
            "Current",
            "Current Artist",
            "Current Album",
            2024,
            "Rock",
            false,
        );
        let matches_older = insert_scored_track(
            &connection,
            "demo://seeds/old-match.flac",
            "Old Match",
            "Older Artist",
            "Older Album",
            2010,
            "Jazz",
            false,
        );
        let matches_current = insert_scored_track(
            &connection,
            "demo://seeds/now-match.flac",
            "Now Match",
            "Current Artist",
            "Current Album",
            2024,
            "Rock",
            false,
        );

        let picked = greedy_candidates(&connection, &[older, current], &[], 2, fixed_now());
        assert_eq!(picked[0], matches_current);
        assert_eq!(picked[1], matches_older);
    }

    #[test]
    fn similar_radio_relaxes_hard_excludes_when_the_library_would_be_empty() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://tiny/seed.flac",
            "Seed",
            "A",
            "X",
            2024,
            "Rock",
            false,
        );
        let only = insert_scored_track(
            &connection,
            "demo://tiny/only.flac",
            "Only",
            "B",
            "Y",
            2024,
            "Rock",
            false,
        );
        let excluded = vec![seed.clone(), only.clone()];
        let picked = greedy_candidates(&connection, &[seed], &excluded, 2, fixed_now());
        assert_eq!(picked, vec![only]);
    }

    #[test]
    fn similar_radio_sampler_changes_equal_score_batches() {
        let connection = empty_library();
        let seed = insert_scored_track(
            &connection,
            "demo://sample/seed.flac",
            "Seed",
            "A",
            "X",
            2024,
            "Rock",
            false,
        );
        for index in 0..6 {
            insert_scored_track(
                &connection,
                &format!("demo://sample/t{index}.flac"),
                &format!("T{index}"),
                &format!("Artist {index}"),
                &format!("Album {index}"),
                2000,
                "Folk",
                false,
            );
        }
        let mut low = || 0.01;
        let mut high = || 0.99;
        let first = similar_track_candidates_with_sampler(
            &connection,
            &[seed.clone()],
            &[],
            6,
            fixed_now(),
            &mut low,
        )
        .unwrap();
        let second = similar_track_candidates_with_sampler(
            &connection,
            &[seed],
            &[],
            6,
            fixed_now(),
            &mut high,
        )
        .unwrap();
        assert_ne!(first, second);
        assert_eq!(first.len(), 6);
        assert_eq!(second.len(), 6);
    }

    #[test]
    fn playlist_crud_collision_and_item_paging_are_deterministic() {
        let mut connection = database();
        let first = create_playlist(&connection, "Road", Some("one")).unwrap();
        let second = create_playlist(&connection, "road", None).unwrap();
        assert_eq!(first.name, "Road");
        assert_eq!(second.name, "road (2)");

        let ids = list_tracks(&connection, "tracks", None, 0, 5)
            .unwrap()
            .items
            .into_iter()
            .map(|track| track.id)
            .collect::<Vec<_>>();
        let added = add_playlist_tracks(&mut connection, &first.id, &ids).unwrap();
        let page = playlist_items(&connection, &first.id, 1, 2).unwrap();
        assert_eq!(added.track_count, 5);
        assert_eq!(page.total, 5);
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].position, 1);

        let moved = move_playlist_item(&mut connection, &first.id, 0, 4, Some(&ids[0])).unwrap();
        let reordered = playlist_items(&connection, &first.id, 0, 10).unwrap();
        assert_eq!(moved.track_count, 5);
        assert_eq!(
            reordered
                .items
                .iter()
                .map(|item| item.track.id.as_str())
                .collect::<Vec<_>>(),
            vec![
                ids[1].as_str(),
                ids[2].as_str(),
                ids[3].as_str(),
                ids[4].as_str(),
                ids[0].as_str(),
            ]
        );
        assert_eq!(
            move_playlist_item(&mut connection, &first.id, 0, 1, Some(&ids[0]))
                .unwrap_err()
                .code,
            "STATE_CONFLICT"
        );

        let removed = remove_playlist_items(&mut connection, &first.id, &[1, 3]).unwrap();
        let compacted = playlist_items(&connection, &first.id, 0, 10).unwrap();
        assert_eq!(removed.track_count, 3);
        assert_eq!(
            compacted
                .items
                .iter()
                .map(|item| item.position)
                .collect::<Vec<_>>(),
            vec![0, 1, 2]
        );

        let renamed = rename_playlist(&connection, &first.id, "Focus Current").unwrap();
        assert_eq!(renamed.name, "Focus Current (2)");
        assert!(delete_playlist(&connection, &second.id).unwrap());
        assert!(!delete_playlist(&connection, &second.id).unwrap());
    }

    #[test]
    fn queue_pages_preserve_101_items_without_truncation() {
        let mut connection = database();
        let ids = insert_numbered_tracks(&mut connection, 101);

        let queue = replace_queue(&mut connection, &ids).unwrap();
        let first = queue_page(&connection, 0, 100, false).unwrap();
        let second = queue_page(&connection, 100, 100, false).unwrap();

        assert_eq!(queue.total, 101);
        assert_eq!(first.items.len(), 100);
        assert_eq!(second.items.len(), 1);
        assert_eq!(second.items[0].track.id, ids[100]);
    }

    #[test]
    fn queue_accepts_more_than_5001_items_and_rolls_back_failed_replace() {
        let mut connection = database();
        let ids = insert_numbered_tracks(&mut connection, 5_021);
        let initial = replace_queue(&mut connection, &ids).unwrap();
        let tail = queue_page(&connection, 5_000, 500, true).unwrap();

        assert_eq!(initial.total, 5_021);
        assert_eq!(tail.items.len(), 21);
        assert!(tail.autoplay_similar);
        assert_eq!(tail.items[0].track.id, ids[5_000]);

        let error =
            replace_queue(&mut connection, &[ids[0].clone(), "missing".into()]).unwrap_err();
        let after = queue(&connection).unwrap();
        assert_eq!(error.code, "not_found");
        assert_eq!(after.revision, initial.revision);
        assert_eq!(after.total, initial.total);
        assert_eq!(after.items[0].track.id, ids[0]);
        assert_eq!(
            after.items.last().unwrap().track.id,
            ids.last().unwrap().as_str()
        );
    }

    #[test]
    fn queue_remove_and_move_rebuild_positions_atomically() {
        let mut connection = database();
        let ids = insert_numbered_tracks(&mut connection, 4);
        replace_queue(&mut connection, &ids).unwrap();

        let moved = move_queue_item(&mut connection, 0, 3).unwrap();
        assert_eq!(moved.items[3].track.id, ids[0]);
        let removed = remove_queue_item(&mut connection, 1).unwrap();
        assert_eq!(removed.total, 3);
        assert_eq!(
            removed
                .items
                .iter()
                .map(|item| item.position)
                .collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
    }

    #[test]
    fn queue_generation_migration_preserves_legacy_queue() {
        let connection = database();
        let ids = list_tracks(&connection, "tracks", None, 0, 3)
            .unwrap()
            .items
            .into_iter()
            .map(|track| track.id)
            .collect::<Vec<_>>();
        connection
            .execute("DELETE FROM queue_generations", [])
            .unwrap();
        connection.execute("DELETE FROM queue", []).unwrap();
        for (position, track_id) in ids.iter().enumerate() {
            connection
                .execute(
                    "INSERT INTO queue(position, track_id) VALUES (?1, ?2)",
                    params![position as u64, track_id],
                )
                .unwrap();
        }

        ensure_queue_schema_v2(&connection).unwrap();
        let migrated = queue(&connection).unwrap();

        assert_eq!(migrated.total, 3);
        assert_eq!(
            migrated
                .items
                .iter()
                .map(|item| item.track.id.as_str())
                .collect::<Vec<_>>(),
            ids.iter().map(String::as_str).collect::<Vec<_>>()
        );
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
            file_size: None,
            modified_at: None,
            embedded_synced_lyrics: None,
            embedded_lyrics: None,
            lyrics_text: None,
            lyrics_source: None,
            lyrics_synced: false,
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

    #[test]
    fn startup_cleanup_recovers_empty_snapshot_and_preserves_real_playlists() {
        let mut connection = database();
        connection
            .execute(
                "INSERT INTO playlists(id, name, description, updated_at) VALUES (?1, ?2, NULL, ?3)",
                params![
                    "user-playlist",
                    "User playlist",
                    chrono::Utc::now().to_rfc3339()
                ],
            )
            .unwrap();
        begin_snapshot(&mut connection, "empty-snapshot").unwrap();
        ingest_snapshot_page(&mut connection, "empty-snapshot", &[], true).unwrap();

        let cleanup = remove_legacy_demo_data(&mut connection).unwrap();

        assert_eq!(
            cleanup,
            LegacyDemoCleanup {
                tracks: 0,
                playlists: 2,
                fts_rows: 0,
            }
        );
        assert_eq!(summary(&connection).unwrap().track_count, 0);
        assert_eq!(
            playlists(&connection)
                .unwrap()
                .into_iter()
                .map(|playlist| playlist.id)
                .collect::<Vec<_>>(),
            vec!["user-playlist"]
        );
        assert_eq!(
            remove_legacy_demo_data(&mut connection).unwrap(),
            LegacyDemoCleanup::default()
        );
    }

    #[test]
    fn managed_scan_accepts_multiple_subsongs_from_one_cue_path() {
        let mut connection = database();
        let root_path = std::env::temp_dir().join(format!("foobaka-root-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root_path).unwrap();
        let cue_path = root_path.join("album.cue");
        std::fs::write(&cue_path, b"FILE \"album.flac\" WAVE").unwrap();
        let root = add_library_root(&connection, &root_path).unwrap();
        let generation = begin_scan_generation(&connection, &root.id).unwrap();
        let make_track = |subsong, title: &str| IncomingTrack {
            subsong,
            title: title.into(),
            artist: "Cue Artist".into(),
            album: "Cue Album".into(),
            duration_ms: 60_000,
            path: cue_path.to_string_lossy().into_owned(),
            file_size: Some(32),
            modified_at: Some("1".into()),
            embedded_synced_lyrics: None,
            embedded_lyrics: None,
            lyrics_text: None,
            lyrics_source: None,
            lyrics_synced: false,
            artwork_url: None,
            track_number: Some(subsong + 1),
            disc_number: Some(1),
            year: Some(2026),
            genre: Some("Test".into()),
            favorite: false,
        };
        let tracks = [make_track(0, "Part One"), make_track(1, "Part Two")];

        let imported = commit_root_scan(
            &mut connection,
            &generation,
            &root.id,
            &tracks,
            &[],
            &[],
            1,
            0,
        )
        .unwrap();

        assert_eq!(imported, 2);
        assert_eq!(list_library_roots(&connection).unwrap()[0].track_count, 2);
        assert_ne!(
            stable_track_id_for_subsong(&tracks[0].path, 0),
            stable_track_id_for_subsong(&tracks[1].path, 1)
        );
        std::fs::remove_dir_all(&root_path).unwrap();
    }

    #[test]
    fn managed_scan_persists_rejected_candidate_stamps() {
        let mut connection = database();
        let root_path = std::env::temp_dir().join(format!("foobaka-root-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root_path).unwrap();
        let root = add_library_root(&connection, &root_path).unwrap();
        let generation = begin_scan_generation(&connection, &root.id).unwrap();
        let rejection = ScanRejection {
            path_key: "e:/music/unsupported.cue".into(),
            file_size: 42,
            modified_at: "1234".into(),
        };

        commit_root_scan(
            &mut connection,
            &generation,
            &root.id,
            &[],
            &[],
            std::slice::from_ref(&rejection),
            1,
            1,
        )
        .unwrap();

        assert_eq!(
            cached_rejections_for_root(&connection, &root.id).unwrap(),
            vec![rejection]
        );
        std::fs::remove_dir_all(&root_path).unwrap();
    }

    #[test]
    fn foobaka_queue_replacement_increments_revision() {
        let mut connection = database();
        let ids = list_tracks(&connection, "tracks", None, 0, 3)
            .unwrap()
            .items
            .into_iter()
            .map(|track| track.id)
            .collect::<Vec<_>>();

        let first = replace_queue(&mut connection, &ids[..2]).unwrap();
        let second = replace_queue(&mut connection, &ids[1..]).unwrap();

        assert_eq!(first.revision, 1);
        assert_eq!(first.total, 2);
        assert_eq!(second.revision, 2);
        assert_eq!(second.total, 2);
    }

    #[test]
    fn migration_commit_suffixes_duplicate_playlist_names_atomically() {
        let mut connection = database();
        let media_path =
            std::env::temp_dir().join(format!("foobaka-migration-{}.flac", Uuid::new_v4()));
        std::fs::write(&media_path, b"test").unwrap();
        let track = IncomingTrack {
            subsong: 0,
            title: "Imported".into(),
            artist: "Legacy".into(),
            album: "Legacy Album".into(),
            duration_ms: 1_000,
            path: media_path.to_string_lossy().into_owned(),
            file_size: Some(4),
            modified_at: None,
            embedded_synced_lyrics: None,
            embedded_lyrics: None,
            lyrics_text: None,
            lyrics_source: None,
            lyrics_synced: false,
            artwork_url: None,
            track_number: Some(1),
            disc_number: Some(1),
            year: None,
            genre: None,
            favorite: false,
        };
        let status = create_migration_run(&connection, Some("legacy")).unwrap();
        let migration_id = status.id.unwrap();
        let inputs = [
            MigrationPlaylistInput {
                source_index: 0,
                name: "Focus Current".into(),
                items: vec![track.clone()],
            },
            MigrationPlaylistInput {
                source_index: 1,
                name: "Focus Current".into(),
                items: vec![track.clone()],
            },
        ];
        stage_migration(&mut connection, &migration_id, &[], &[track], &inputs).unwrap();

        let completed = commit_migration(&mut connection, &migration_id).unwrap();
        let names = playlists(&connection)
            .unwrap()
            .into_iter()
            .map(|playlist| playlist.name)
            .collect::<Vec<_>>();

        assert_eq!(completed.state, MigrationLifecycle::Completed);
        assert!(names.iter().any(|name| name == "Focus Current (2)"));
        assert!(names.iter().any(|name| name == "Focus Current (3)"));
        std::fs::remove_file(media_path).unwrap();
    }
}
