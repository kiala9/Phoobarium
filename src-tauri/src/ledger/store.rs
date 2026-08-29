use super::types::{
    DerivedEvent, StoredEvent, StoredRecommendationItem, EVENT_PLAY_STARTED, EVENT_VERSION,
};
use crate::error::ApiResult;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

pub fn append_events(
    connection: &Connection,
    app_session_id: &str,
    events: &[DerivedEvent],
    recorded_at: DateTime<Utc>,
) -> ApiResult<()> {
    if events.is_empty() {
        return Ok(());
    }
    let recorded_at = recorded_at.to_rfc3339();
    let transaction = connection.unchecked_transaction()?;
    {
        let mut insert = transaction.prepare(
            "INSERT INTO events(
                id, event_version, occurred_at, recorded_at, event_type,
                track_id, app_session_id, playback_session_id, end_reason, payload
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )?;
        for event in events {
            let id = Uuid::new_v4().to_string();
            let payload = event.payload.to_string();
            insert.execute(params![
                id,
                EVENT_VERSION,
                event.occurred_at.to_rfc3339(),
                recorded_at,
                event.event_type,
                event.track_id,
                app_session_id,
                event.playback_session_id,
                event.end_reason,
                payload,
            ])?;
            if event.event_type == EVENT_PLAY_STARTED {
                upsert_track_alias(&transaction, event, &recorded_at)?;
            }
        }
    }
    transaction.commit()?;
    Ok(())
}

fn upsert_track_alias(
    connection: &Connection,
    event: &DerivedEvent,
    recorded_at: &str,
) -> ApiResult<()> {
    let Some(track_id) = event.track_id.as_deref() else {
        return Ok(());
    };
    let fingerprint = event
        .payload
        .pointer("/fingerprint/value")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if fingerprint.is_empty() {
        return Ok(());
    }
    let file_size = event
        .payload
        .pointer("/fingerprint/file_size")
        .and_then(Value::as_u64)
        .map(|value| value as i64);
    let duration_ms = event
        .payload
        .pointer("/fingerprint/duration_ms")
        .and_then(Value::as_u64)
        .unwrap_or(0) as i64;
    let artist_title = event
        .payload
        .pointer("/fingerprint/artist_title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    connection.execute(
        "INSERT INTO track_alias(fingerprint, track_id, file_size, duration_ms, artist_title, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(fingerprint) DO UPDATE SET
            track_id = excluded.track_id,
            file_size = excluded.file_size,
            duration_ms = excluded.duration_ms,
            artist_title = excluded.artist_title,
            updated_at = excluded.updated_at",
        params![
            fingerprint,
            track_id,
            file_size,
            duration_ms,
            artist_title,
            recorded_at
        ],
    )?;
    Ok(())
}

pub fn insert_recommendation_items(
    connection: &Connection,
    batch_id: &str,
    track_ids: &[String],
    served_at: DateTime<Utc>,
    payload: &Value,
) -> ApiResult<()> {
    if track_ids.is_empty() {
        return Ok(());
    }
    let served_at = served_at.to_rfc3339();
    let payload = payload.to_string();
    let transaction = connection.unchecked_transaction()?;
    {
        let mut insert = transaction.prepare(
            "INSERT INTO recommendation_items(batch_id, item_index, track_id, served_at, payload)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for (index, track_id) in track_ids.iter().enumerate() {
            insert.execute(params![
                batch_id,
                index as i64,
                track_id,
                served_at,
                payload
            ])?;
        }
    }
    transaction.commit()?;
    Ok(())
}

pub fn prune_recommendation_items(
    connection: &Connection,
    cutoff: DateTime<Utc>,
) -> ApiResult<u64> {
    let removed = connection.execute(
        "DELETE FROM recommendation_items WHERE served_at < ?1",
        params![cutoff.to_rfc3339()],
    )?;
    Ok(removed as u64)
}

pub fn load_last_batch_id(connection: &Connection) -> ApiResult<Option<String>> {
    connection
        .query_row(
            "SELECT json_extract(payload, '$.batch_id')
             FROM events
             WHERE event_type = 'recommendation_batch'
             ORDER BY occurred_at DESC, recorded_at DESC
             LIMIT 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map(|value| value.flatten())
        .map_err(Into::into)
}

pub fn list_events(connection: &Connection) -> ApiResult<Vec<StoredEvent>> {
    let mut statement = connection.prepare(
        "SELECT id, event_version, occurred_at, recorded_at, event_type,
                track_id, app_session_id, playback_session_id, end_reason, payload
         FROM events
         ORDER BY occurred_at ASC, rowid ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StoredEvent {
            id: row.get(0)?,
            event_version: row.get(1)?,
            occurred_at: row.get(2)?,
            recorded_at: row.get(3)?,
            event_type: row.get(4)?,
            track_id: row.get(5)?,
            app_session_id: row.get(6)?,
            playback_session_id: row.get(7)?,
            end_reason: row.get(8)?,
            payload: row.get(9)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn list_recommendation_items(
    connection: &Connection,
) -> ApiResult<Vec<StoredRecommendationItem>> {
    let mut statement = connection.prepare(
        "SELECT id, batch_id, item_index, track_id, served_at, payload
         FROM recommendation_items
         ORDER BY id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StoredRecommendationItem {
            id: row.get(0)?,
            batch_id: row.get(1)?,
            item_index: row.get(2)?,
            track_id: row.get(3)?,
            served_at: row.get(4)?,
            payload: row.get(5)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub fn insert_recommendation_item_at(
    connection: &Connection,
    batch_id: &str,
    item_index: i64,
    track_id: &str,
    served_at: DateTime<Utc>,
    payload: &str,
) -> ApiResult<()> {
    connection.execute(
        "INSERT INTO recommendation_items(batch_id, item_index, track_id, served_at, payload)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            batch_id,
            item_index,
            track_id,
            served_at.to_rfc3339(),
            payload
        ],
    )?;
    Ok(())
}
