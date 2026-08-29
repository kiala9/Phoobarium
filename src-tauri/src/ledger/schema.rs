use crate::error::ApiResult;
use rusqlite::Connection;

pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY NOT NULL,
  event_version INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  event_type TEXT NOT NULL,
  track_id TEXT,
  app_session_id TEXT NOT NULL,
  playback_session_id TEXT,
  end_reason TEXT,
  payload TEXT NOT NULL,
  CHECK (event_type IN (
    'play_started',
    'play_state_changed',
    'play_seeked',
    'play_progress_milestone',
    'play_ended',
    'favorite_changed',
    'recommendation_mode_changed',
    'recommendation_batch',
    'app_lifecycle'
  ))
);

CREATE INDEX IF NOT EXISTS events_type_occurred ON events(event_type, occurred_at);
CREATE INDEX IF NOT EXISTS events_track ON events(track_id, occurred_at);
CREATE INDEX IF NOT EXISTS events_playback_session ON events(playback_session_id);

CREATE TABLE IF NOT EXISTS recommendation_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  item_index INTEGER NOT NULL,
  track_id TEXT NOT NULL,
  served_at TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS recommendation_items_served_at ON recommendation_items(served_at);
CREATE INDEX IF NOT EXISTS recommendation_items_batch ON recommendation_items(batch_id);

CREATE TABLE IF NOT EXISTS track_alias (
  fingerprint TEXT PRIMARY KEY NOT NULL,
  track_id TEXT NOT NULL,
  file_size INTEGER,
  duration_ms INTEGER,
  artist_title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS track_alias_track ON track_alias(track_id);

CREATE TRIGGER IF NOT EXISTS events_block_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'ledger events are append-only');
END;

CREATE TRIGGER IF NOT EXISTS events_block_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'ledger events are append-only');
END;
"#;

pub fn initialize(connection: &Connection) -> ApiResult<()> {
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    connection.pragma_update(None, "foreign_keys", "OFF")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    // journal_mode is a query-style pragma; ignore the returned mode string.
    let _ = connection.pragma_update(None, "journal_mode", "WAL");
    connection.execute_batch(SCHEMA_SQL)?;
    connection.pragma_update(None, "user_version", 1)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::initialize;
    use rusqlite::Connection;
    use std::path::PathBuf;

    fn temp_ledger_path(label: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "phoobarium-ledger-schema-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory.join("event-ledger.sqlite3")
    }

    fn seed_event(connection: &Connection) {
        connection
            .execute(
                "INSERT INTO events(
                    id, event_version, occurred_at, recorded_at, event_type,
                    track_id, app_session_id, playback_session_id, end_reason, payload
                 ) VALUES (?1, 1, ?2, ?2, 'app_lifecycle', NULL, 'session', NULL, NULL, '{}')",
                rusqlite::params!["evt-1", "2026-08-12T00:00:00.000Z"],
            )
            .unwrap();
    }

    #[test]
    fn update_and_delete_are_rejected_by_append_only_triggers() {
        let connection = Connection::open_in_memory().unwrap();
        initialize(&connection).unwrap();
        seed_event(&connection);

        let update = connection.execute(
            "UPDATE events SET payload = '{\"tampered\":true}' WHERE id = 'evt-1'",
            [],
        );
        assert!(update.is_err(), "UPDATE must be rejected");
        assert!(update.unwrap_err().to_string().contains("append-only"));

        let delete = connection.execute("DELETE FROM events WHERE id = 'evt-1'", []);
        assert!(delete.is_err(), "DELETE must be rejected");
        assert!(delete.unwrap_err().to_string().contains("append-only"));

        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn synchronous_normal_and_wal_are_applied_on_a_file_backed_ledger() {
        let path = temp_ledger_path("pragmas");
        let connection = Connection::open(&path).unwrap();
        initialize(&connection).unwrap();

        let synchronous: i64 = connection
            .pragma_query_value(None, "synchronous", |row| row.get(0))
            .unwrap();
        assert_eq!(synchronous, 1, "PRAGMA synchronous should be NORMAL");

        let journal: String = connection
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(journal.to_ascii_lowercase(), "wal");

        drop(connection);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
