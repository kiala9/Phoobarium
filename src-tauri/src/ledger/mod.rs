mod machine;
mod parse;
mod schema;
mod store;
mod types;

pub use types::{
    IntentAnnotation, EVENT_APP_LIFECYCLE, EVENT_FAVORITE_CHANGED, EVENT_RECOMMENDATION_BATCH,
    EVENT_RECOMMENDATION_MODE_CHANGED, ITEM_RETENTION_DAYS, LEDGER_FILE_NAME,
};

use crate::error::{ApiError, ApiResult};
use chrono::{DateTime, Duration, Utc};
use machine::PlaybackMachine;
use parking_lot::Mutex;
use parse::parse_bridge_event;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use types::{BridgeEvent, DerivedEvent};
use uuid::Uuid;

pub struct EventLedger {
    connection: Mutex<Connection>,
    machine: Mutex<PlaybackMachine>,
    app_session_id: String,
    last_batch_id: Mutex<Option<String>>,
}

impl EventLedger {
    pub fn open(path: &Path, app_session_id: impl Into<String>) -> ApiResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(path).map_err(|error| {
            ApiError::new(
                "ledger_open_failed",
                format!("could not open the event ledger: {error}"),
            )
        })?;
        Self::from_connection(connection, app_session_id)
    }

    pub fn open_in_memory(app_session_id: impl Into<String>) -> ApiResult<Self> {
        Self::from_connection(Connection::open_in_memory()?, app_session_id)
    }

    fn from_connection(
        connection: Connection,
        app_session_id: impl Into<String>,
    ) -> ApiResult<Self> {
        schema::initialize(&connection)?;
        let last_batch_id = store::load_last_batch_id(&connection)?;
        if let Err(error) = store::prune_recommendation_items(
            &connection,
            Utc::now() - Duration::days(ITEM_RETENTION_DAYS),
        ) {
            tracing::warn!(%error, "could not prune expired recommendation items");
        }
        Ok(Self {
            connection: Mutex::new(connection),
            machine: Mutex::new(PlaybackMachine::new()),
            app_session_id: app_session_id.into(),
            last_batch_id: Mutex::new(last_batch_id),
        })
    }

    pub fn annotate(&self, annotation: IntentAnnotation) {
        self.machine.lock().annotate(annotation, Utc::now());
    }

    pub fn ingest_bridge_json<F>(&self, event: &str, data: &Value, resolve_file_size: F)
    where
        F: FnOnce(&str) -> Option<u64>,
    {
        let Some(mut parsed) = parse_bridge_event(event, data, Utc::now()) else {
            return;
        };
        if let types::BridgeEventKind::TrackChanged(ref mut track) = parsed.kind {
            let track_id = types::resolve_track_id(track);
            if !track_id.is_empty() {
                track.track_id = Some(track_id.clone());
                if track.file_size.is_none() {
                    track.file_size = resolve_file_size(&track_id);
                }
            }
        }
        self.ingest_parsed(parsed);
    }

    pub fn ingest_parsed(&self, event: BridgeEvent) {
        let derived = self.machine.lock().ingest(event);
        self.persist(derived);
    }

    pub fn tick(&self) {
        let derived = self.machine.lock().tick(Utc::now());
        self.persist(derived);
    }

    pub fn record_lifecycle(&self, phase: &str) -> ApiResult<()> {
        self.append_direct(DerivedEvent {
            event_type: EVENT_APP_LIFECYCLE.into(),
            occurred_at: Utc::now(),
            track_id: None,
            playback_session_id: None,
            end_reason: None,
            payload: json!({ "phase": phase }),
        })
    }

    pub fn record_favorite_changed(
        &self,
        track_id: &str,
        favorite: bool,
        surface: Option<&str>,
    ) -> ApiResult<()> {
        self.append_direct(DerivedEvent {
            event_type: EVENT_FAVORITE_CHANGED.into(),
            occurred_at: Utc::now(),
            track_id: Some(track_id.into()),
            playback_session_id: None,
            end_reason: None,
            payload: json!({
                "favorite": favorite,
                "surface": surface,
            }),
        })
    }

    pub fn record_recommendation_mode_changed(&self, autoplay_similar: bool) -> ApiResult<()> {
        self.append_direct(DerivedEvent {
            event_type: EVENT_RECOMMENDATION_MODE_CHANGED.into(),
            occurred_at: Utc::now(),
            track_id: None,
            playback_session_id: None,
            end_reason: None,
            payload: json!({ "autoplay_similar": autoplay_similar }),
        })
    }

    pub fn record_recommendation_batch(
        &self,
        seed_track_id: &str,
        item_track_ids: &[String],
        force: bool,
    ) -> ApiResult<String> {
        if item_track_ids.is_empty() {
            return Err(ApiError::invalid(
                "recommendation batch requires at least one item",
            ));
        }
        let batch_id = Uuid::new_v4().to_string();
        let replaced_batch_id = if force {
            self.last_batch_id.lock().clone()
        } else {
            None
        };
        let now = Utc::now();
        let payload = json!({
            "batch_id": batch_id,
            "seed_track_id": seed_track_id,
            "force": force,
            "replaced_batch_id": replaced_batch_id,
            "item_count": item_track_ids.len(),
            "exposure": "served",
        });
        self.append_direct(DerivedEvent {
            event_type: EVENT_RECOMMENDATION_BATCH.into(),
            occurred_at: now,
            track_id: Some(seed_track_id.into()),
            playback_session_id: None,
            end_reason: None,
            payload: payload.clone(),
        })?;
        store::insert_recommendation_items(
            &self.connection.lock(),
            &batch_id,
            item_track_ids,
            now,
            &json!({
                "seed_track_id": seed_track_id,
                "batch_id": batch_id,
                "source": "served",
            }),
        )?;
        *self.last_batch_id.lock() = Some(batch_id.clone());
        Ok(batch_id)
    }

    pub fn prune_items_older_than(&self, cutoff: DateTime<Utc>) -> ApiResult<u64> {
        store::prune_recommendation_items(&self.connection.lock(), cutoff)
    }

    pub fn shutdown(&self) {
        let derived = self
            .machine
            .lock()
            .close_open_session("app_exit", Utc::now());
        self.persist(derived);
        if let Err(error) = self.record_lifecycle("exiting") {
            tracing::warn!(%error, "could not record app_lifecycle exiting");
        }
    }

    fn append_direct(&self, event: DerivedEvent) -> ApiResult<()> {
        store::append_events(
            &self.connection.lock(),
            &self.app_session_id,
            &[event],
            Utc::now(),
        )
    }

    fn persist(&self, events: Vec<DerivedEvent>) {
        if events.is_empty() {
            return;
        }
        if let Err(error) = store::append_events(
            &self.connection.lock(),
            &self.app_session_id,
            &events,
            Utc::now(),
        ) {
            tracing::warn!(%error, count = events.len(), "could not persist ledger events");
        }
    }

    #[cfg(test)]
    pub fn list_events(&self) -> ApiResult<Vec<types::StoredEvent>> {
        store::list_events(&self.connection.lock())
    }

    #[cfg(test)]
    pub fn list_recommendation_items(&self) -> ApiResult<Vec<types::StoredRecommendationItem>> {
        store::list_recommendation_items(&self.connection.lock())
    }

    #[cfg(test)]
    pub fn insert_item_at(
        &self,
        batch_id: &str,
        item_index: i64,
        track_id: &str,
        served_at: DateTime<Utc>,
    ) -> ApiResult<()> {
        store::insert_recommendation_item_at(
            &self.connection.lock(),
            batch_id,
            item_index,
            track_id,
            served_at,
            "{}",
        )
    }
}

pub fn ledger_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join(LEDGER_FILE_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::types::{
        BridgeEvent, BridgeEventKind, BridgeTrack, StoredEvent, EVENT_VERSION,
    };
    use chrono::TimeZone;
    use serde_json::Value;

    fn ledger() -> EventLedger {
        EventLedger::open_in_memory("app-session-test").unwrap()
    }

    fn at(ms: i64) -> DateTime<Utc> {
        Utc.timestamp_millis_opt(1_700_000_000_000 + ms)
            .single()
            .unwrap()
    }

    fn track(id: &str, duration_ms: u64) -> BridgeTrack {
        BridgeTrack {
            track_id: Some(id.into()),
            path: format!("file:///{id}.flac"),
            subsong: 0,
            title: id.into(),
            artist: "Artist".into(),
            album: "Album".into(),
            duration_ms,
            file_size: Some(2048),
        }
    }

    fn payload(event: &StoredEvent) -> Value {
        serde_json::from_str(&event.payload).unwrap()
    }

    #[test]
    fn ledger_file_is_under_data_dir_not_cache() {
        let data_dir = std::path::Path::new("/tmp/phoobarium/data");
        let cache_dir = std::path::Path::new("/tmp/phoobarium/cache");
        let path = ledger_path(data_dir);
        assert_eq!(path.file_name().unwrap(), LEDGER_FILE_NAME);
        assert!(path.starts_with(data_dir));
        assert!(!path.starts_with(cache_dir));
    }

    #[test]
    fn recommendation_batch_writes_items_and_replaced_batch_id_on_force() {
        let ledger = ledger();
        let first = ledger
            .record_recommendation_batch("seed-a", &["t1".into(), "t2".into()], false)
            .unwrap();
        let second = ledger
            .record_recommendation_batch("seed-a", &["t3".into()], true)
            .unwrap();

        let events = ledger.list_events().unwrap();
        let batches: Vec<_> = events
            .iter()
            .filter(|event| event.event_type == EVENT_RECOMMENDATION_BATCH)
            .collect();
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].event_version, EVENT_VERSION);
        assert_eq!(payload(batches[0])["batch_id"], first);
        assert!(payload(batches[0])["replaced_batch_id"].is_null());
        assert_eq!(payload(batches[0])["exposure"], "served");
        assert_eq!(payload(batches[1])["batch_id"], second);
        assert_eq!(payload(batches[1])["replaced_batch_id"], first);
        assert_eq!(payload(batches[1])["force"], true);

        let items = ledger.list_recommendation_items().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].batch_id, first);
        assert_eq!(items[0].item_index, 0);
        assert_eq!(items[0].track_id, "t1");
        assert_eq!(items[2].batch_id, second);
        assert_eq!(items[2].track_id, "t3");
        let item_payload: Value = serde_json::from_str(&items[0].payload).unwrap();
        assert_eq!(item_payload["source"], "served");
        assert_eq!(item_payload["batch_id"], first);
    }

    #[test]
    fn rolling_cleanup_deletes_items_but_keeps_batch_events() {
        let ledger = ledger();
        let batch_id = ledger
            .record_recommendation_batch("seed-b", &["fresh".into()], false)
            .unwrap();
        ledger
            .insert_item_at(
                &batch_id,
                99,
                "stale",
                Utc.with_ymd_and_hms(2024, 8, 1, 0, 0, 0).single().unwrap(),
            )
            .unwrap();
        let removed = ledger
            .prune_items_older_than(Utc.with_ymd_and_hms(2025, 8, 1, 0, 0, 0).single().unwrap())
            .unwrap();
        assert_eq!(removed, 1);

        let items = ledger.list_recommendation_items().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].track_id, "fresh");

        let batches: Vec<_> = ledger
            .list_events()
            .unwrap()
            .into_iter()
            .filter(|event| event.event_type == EVENT_RECOMMENDATION_BATCH)
            .collect();
        assert_eq!(batches.len(), 1);
        assert_eq!(payload(&batches[0])["batch_id"], batch_id);
    }

    #[test]
    fn constructed_bridge_stream_is_persisted_without_a_live_bridge() {
        let ledger = ledger();
        ledger.ingest_parsed(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("song-a", 30_000)),
        });
        ledger.ingest_parsed(BridgeEvent {
            occurred_at: at(30_000),
            kind: BridgeEventKind::Stopped { reason_code: 1 },
        });
        let types: Vec<_> = ledger
            .list_events()
            .unwrap()
            .into_iter()
            .map(|event| event.event_type)
            .collect();
        assert!(types.contains(&"play_started".to_string()));
        assert!(types.contains(&"play_ended".to_string()));
        assert!(types.contains(&"play_progress_milestone".to_string()));
        assert!(ledger
            .list_events()
            .unwrap()
            .iter()
            .any(|event| event.end_reason.as_deref() == Some("eof")));
    }
}
