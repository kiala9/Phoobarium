use super::types::{
    map_stop_reason, resolve_track_id, AnnotationKind, BridgeEvent, BridgeEventKind, BridgeTrack,
    DerivedEvent, IntentAnnotation, Milestone, SeekIntent, ANNOTATION_WINDOW_MS, EVENT_PLAY_ENDED,
    EVENT_PLAY_PROGRESS_MILESTONE, EVENT_PLAY_SEEKED, EVENT_PLAY_STARTED, EVENT_PLAY_STATE_CHANGED,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ListenState {
    Idle,
    Playing,
    Paused,
}

#[derive(Debug, Clone)]
struct PendingStart {
    command: u32,
    paused: bool,
}

#[derive(Debug)]
pub struct PlaybackMachine {
    playback_session_id: Option<String>,
    track_id: Option<String>,
    track: Option<BridgeTrack>,
    duration_ms: u64,
    listened_ms: u64,
    last_position_ms: u64,
    state: ListenState,
    listen_anchor: Option<DateTime<Utc>>,
    fired_milestones: HashSet<Milestone>,
    pending_start: Option<PendingStart>,
    annotations: VecDeque<IntentAnnotation>,
}

impl Default for PlaybackMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl PlaybackMachine {
    pub fn new() -> Self {
        Self {
            playback_session_id: None,
            track_id: None,
            track: None,
            duration_ms: 0,
            listened_ms: 0,
            last_position_ms: 0,
            state: ListenState::Idle,
            listen_anchor: None,
            fired_milestones: HashSet::new(),
            pending_start: None,
            annotations: VecDeque::new(),
        }
    }

    pub fn annotate(&mut self, mut annotation: IntentAnnotation, now: DateTime<Utc>) {
        if annotation.submitted_at.is_none() {
            annotation.submitted_at = Some(now);
        }
        self.expire_annotations(now);
        self.annotations.push_back(annotation);
    }

    pub fn ingest(&mut self, event: BridgeEvent) -> Vec<DerivedEvent> {
        let now = event.occurred_at;
        self.expire_annotations(now);
        match event.kind {
            BridgeEventKind::PlaybackStarting { command, paused } => {
                self.pending_start = Some(PendingStart { command, paused });
                Vec::new()
            }
            BridgeEventKind::TrackChanged(track) => self.on_track_changed(track, now),
            BridgeEventKind::Playing => self.on_state(ListenState::Playing, now),
            BridgeEventKind::Paused => self.on_state(ListenState::Paused, now),
            BridgeEventKind::Seeked { position_ms } => self.on_seeked(position_ms, now),
            BridgeEventKind::Stopped { reason_code } => self.on_stopped(reason_code, now),
        }
    }

    pub fn tick(&mut self, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        if self.playback_session_id.is_none() || self.state != ListenState::Playing {
            return Vec::new();
        }
        self.flush_listen(now);
        self.emit_due_milestones(now)
    }

    pub fn close_open_session(&mut self, reason: &str, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        if self.playback_session_id.is_none() {
            return Vec::new();
        }
        self.flush_listen(now);
        let mut events = self.emit_due_milestones(now);
        events.push(self.build_play_ended(reason, None, now));
        self.reset_session();
        events
    }

    fn on_track_changed(&mut self, track: BridgeTrack, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        let track_id = resolve_track_id(&track);
        if track_id.is_empty() {
            return Vec::new();
        }
        if self.playback_session_id.is_some() && self.track_id.as_deref() == Some(track_id.as_str())
        {
            return Vec::new();
        }

        let mut events = Vec::new();
        if self.playback_session_id.is_some() {
            self.flush_listen(now);
            events.extend(self.emit_due_milestones(now));
            events.push(self.build_play_ended("starting_another", Some(2), now));
            self.reset_session();
        }

        let pending = self.pending_start.take();
        let paused = pending.as_ref().is_some_and(|start| start.paused);
        let session_id = Uuid::new_v4().to_string();
        self.playback_session_id = Some(session_id.clone());
        self.track_id = Some(track_id.clone());
        self.duration_ms = track.duration_ms;
        self.listened_ms = 0;
        self.last_position_ms = 0;
        self.fired_milestones.clear();
        self.track = Some(track.clone());
        if paused {
            self.state = ListenState::Paused;
            self.listen_anchor = None;
        } else {
            self.state = ListenState::Playing;
            self.listen_anchor = Some(now);
        }

        events.push(DerivedEvent {
            event_type: EVENT_PLAY_STARTED.into(),
            occurred_at: now,
            track_id: Some(track_id.clone()),
            playback_session_id: Some(session_id.clone()),
            end_reason: None,
            payload: play_started_payload(&track, &track_id, pending.as_ref(), paused),
        });
        if paused {
            events.push(self.build_state_changed("paused", now));
        }
        events
    }

    fn on_state(&mut self, next: ListenState, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        if self.playback_session_id.is_none() || self.state == next {
            return Vec::new();
        }
        match next {
            ListenState::Playing => {
                self.state = ListenState::Playing;
                self.listen_anchor = Some(now);
                vec![self.build_state_changed("playing", now)]
            }
            ListenState::Paused => {
                self.flush_listen(now);
                self.state = ListenState::Paused;
                self.listen_anchor = None;
                let mut events = self.emit_due_milestones(now);
                events.push(self.build_state_changed("paused", now));
                events
            }
            ListenState::Idle => Vec::new(),
        }
    }

    fn on_seeked(&mut self, position_ms: u64, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        if self.playback_session_id.is_none() {
            return Vec::new();
        }
        self.flush_listen(now);
        let annotation = self.take_seek_annotation(now);
        let from_position_ms = self.last_position_ms;
        self.last_position_ms = position_ms;
        let mut events = self.emit_due_milestones(now);
        events.push(DerivedEvent {
            event_type: EVENT_PLAY_SEEKED.into(),
            occurred_at: now,
            track_id: self.track_id.clone(),
            playback_session_id: self.playback_session_id.clone(),
            end_reason: None,
            payload: json!({
                "from_position_ms": from_position_ms,
                "to_position_ms": position_ms,
                "listened_ms": self.listened_ms,
                "intent": annotation.as_ref().and_then(|item| item.intent.as_ref()).map(seek_intent_name),
                "surface": annotation.as_ref().and_then(|item| item.surface.clone()),
            }),
        });
        events
    }

    fn on_stopped(&mut self, reason_code: u32, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        if self.playback_session_id.is_none() {
            return Vec::new();
        }
        self.flush_listen(now);
        let mut events = self.emit_due_milestones(now);
        events.push(self.build_play_ended(&map_stop_reason(reason_code), Some(reason_code), now));
        self.reset_session();
        events
    }

    fn flush_listen(&mut self, now: DateTime<Utc>) {
        if self.state != ListenState::Playing {
            return;
        }
        if let Some(anchor) = self.listen_anchor {
            let delta = (now - anchor).num_milliseconds().max(0) as u64;
            self.listened_ms = self.listened_ms.saturating_add(delta);
        }
        self.listen_anchor = Some(now);
    }

    fn emit_due_milestones(&mut self, now: DateTime<Utc>) -> Vec<DerivedEvent> {
        let mut events = Vec::new();
        for milestone in Milestone::ALL {
            if self.fired_milestones.contains(&milestone) {
                continue;
            }
            if !milestone.reached(self.listened_ms, self.duration_ms) {
                continue;
            }
            self.fired_milestones.insert(milestone);
            events.push(DerivedEvent {
                event_type: EVENT_PLAY_PROGRESS_MILESTONE.into(),
                occurred_at: now,
                track_id: self.track_id.clone(),
                playback_session_id: self.playback_session_id.clone(),
                end_reason: None,
                payload: json!({
                    "milestone": milestone.as_str(),
                    "listened_ms": self.listened_ms,
                    "duration_ms": self.duration_ms,
                }),
            });
        }
        events
    }

    fn build_state_changed(&self, state: &str, now: DateTime<Utc>) -> DerivedEvent {
        DerivedEvent {
            event_type: EVENT_PLAY_STATE_CHANGED.into(),
            occurred_at: now,
            track_id: self.track_id.clone(),
            playback_session_id: self.playback_session_id.clone(),
            end_reason: None,
            payload: json!({
                "state": state,
                "position_ms": self.last_position_ms,
                "listened_ms": self.listened_ms,
            }),
        }
    }

    fn build_play_ended(
        &self,
        end_reason: &str,
        reason_code: Option<u32>,
        now: DateTime<Utc>,
    ) -> DerivedEvent {
        DerivedEvent {
            event_type: EVENT_PLAY_ENDED.into(),
            occurred_at: now,
            track_id: self.track_id.clone(),
            playback_session_id: self.playback_session_id.clone(),
            end_reason: Some(end_reason.to_string()),
            payload: json!({
                "end_reason": end_reason,
                "end_reason_code": reason_code,
                "listened_ms": self.listened_ms,
                "position_ms": self.last_position_ms,
                "duration_ms": self.duration_ms,
            }),
        }
    }

    fn reset_session(&mut self) {
        self.playback_session_id = None;
        self.track_id = None;
        self.track = None;
        self.duration_ms = 0;
        self.listened_ms = 0;
        self.last_position_ms = 0;
        self.state = ListenState::Idle;
        self.listen_anchor = None;
        self.fired_milestones.clear();
    }

    fn expire_annotations(&mut self, now: DateTime<Utc>) {
        self.annotations.retain(|annotation| {
            annotation.submitted_at.is_some_and(|submitted| {
                (now - submitted).num_milliseconds() <= ANNOTATION_WINDOW_MS
            })
        });
    }

    fn take_seek_annotation(&mut self, now: DateTime<Utc>) -> Option<IntentAnnotation> {
        self.expire_annotations(now);
        let index = self
            .annotations
            .iter()
            .position(|annotation| annotation.kind == AnnotationKind::Seek)?;
        self.annotations.remove(index)
    }
}

fn seek_intent_name(intent: &SeekIntent) -> &'static str {
    match intent {
        SeekIntent::UserScrub => "user_scrub",
        SeekIntent::ResumeRestore => "resume_restore",
    }
}

fn play_started_payload(
    track: &BridgeTrack,
    track_id: &str,
    pending: Option<&PendingStart>,
    paused: bool,
) -> Value {
    let (fingerprint, artist_title) = super::types::cheap_fingerprint(
        track.file_size,
        track.duration_ms,
        &track.artist,
        &track.title,
    );
    json!({
        "track_id": track_id,
        "fingerprint": {
            "file_size": track.file_size,
            "duration_ms": track.duration_ms,
            "artist_title": artist_title,
            "value": fingerprint,
        },
        "duration_ms": track.duration_ms,
        "title": track.title,
        "artist": track.artist,
        "album": track.album,
        "start_command": pending.map(|start| start.command),
        "paused": paused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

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
            file_size: Some(1_024),
        }
    }

    fn types_of(events: &[DerivedEvent]) -> Vec<&str> {
        events
            .iter()
            .map(|event| event.event_type.as_str())
            .collect()
    }

    fn payload_str(event: &DerivedEvent, key: &str) -> String {
        event
            .payload
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    }

    fn payload_u64(event: &DerivedEvent, key: &str) -> u64 {
        event
            .payload
            .get(key)
            .and_then(Value::as_u64)
            .unwrap_or_default()
    }

    #[test]
    fn natural_finish_emits_started_milestones_and_ended_with_eof() {
        let mut machine = PlaybackMachine::new();
        let started = machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 30_000)),
        });
        assert_eq!(types_of(&started), ["play_started"]);

        let ended = machine.ingest(BridgeEvent {
            occurred_at: at(30_000),
            kind: BridgeEventKind::Stopped { reason_code: 1 },
        });
        assert_eq!(
            types_of(&ended),
            [
                "play_progress_milestone",
                "play_progress_milestone",
                "play_progress_milestone",
                "play_progress_milestone",
                "play_ended"
            ]
        );
        let milestones: Vec<_> = ended
            .iter()
            .filter(|event| event.event_type == EVENT_PLAY_PROGRESS_MILESTONE)
            .map(|event| payload_str(event, "milestone"))
            .collect();
        assert_eq!(milestones, ["10s", "30s", "50pct", "90pct"]);
        assert_eq!(payload_str(ended.last().unwrap(), "end_reason"), "eof");
        assert_eq!(payload_u64(ended.last().unwrap(), "listened_ms"), 30_000);
    }

    #[test]
    fn skip_emits_play_ended_with_starting_another_then_starts_the_next_track() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 180_000)),
        });
        let skipped = machine.ingest(BridgeEvent {
            occurred_at: at(8_000),
            kind: BridgeEventKind::Stopped { reason_code: 2 },
        });
        assert_eq!(types_of(&skipped), ["play_ended"]);
        assert_eq!(payload_str(&skipped[0], "end_reason"), "starting_another");
        assert!(!types_of(&skipped).contains(&"play_progress_milestone"));

        let next = machine.ingest(BridgeEvent {
            occurred_at: at(8_050),
            kind: BridgeEventKind::TrackChanged(track("b", 180_000)),
        });
        assert_eq!(types_of(&next), ["play_started"]);
        assert_eq!(next[0].track_id.as_deref(), Some("b"));
        assert_ne!(skipped[0].playback_session_id, next[0].playback_session_id);
    }

    #[test]
    fn track_change_without_stop_closes_the_previous_session() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 180_000)),
        });
        let switched = machine.ingest(BridgeEvent {
            occurred_at: at(12_000),
            kind: BridgeEventKind::TrackChanged(track("b", 180_000)),
        });
        assert_eq!(
            types_of(&switched),
            ["play_progress_milestone", "play_ended", "play_started"]
        );
        assert_eq!(payload_str(&switched[1], "end_reason"), "starting_another");
        assert_eq!(payload_str(&switched[0], "milestone"), "10s");
    }

    #[test]
    fn pause_and_resume_accumulate_real_listen_time() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 200_000)),
        });
        let paused = machine.ingest(BridgeEvent {
            occurred_at: at(20_000),
            kind: BridgeEventKind::Paused,
        });
        assert_eq!(
            types_of(&paused),
            ["play_progress_milestone", "play_state_changed"]
        );
        assert_eq!(payload_str(&paused[0], "milestone"), "10s");
        assert_eq!(payload_str(&paused[1], "state"), "paused");
        assert_eq!(payload_u64(&paused[1], "listened_ms"), 20_000);

        let resumed = machine.ingest(BridgeEvent {
            occurred_at: at(80_000),
            kind: BridgeEventKind::Playing,
        });
        assert_eq!(types_of(&resumed), ["play_state_changed"]);
        assert_eq!(payload_str(&resumed[0], "state"), "playing");

        let paused_again = machine.ingest(BridgeEvent {
            occurred_at: at(95_000),
            kind: BridgeEventKind::Paused,
        });
        let milestones: Vec<_> = paused_again
            .iter()
            .filter(|event| event.event_type == EVENT_PLAY_PROGRESS_MILESTONE)
            .map(|event| payload_str(event, "milestone"))
            .collect();
        assert_eq!(milestones, ["30s"]);
        assert_eq!(
            payload_u64(
                paused_again
                    .iter()
                    .find(|event| event.event_type == EVENT_PLAY_STATE_CHANGED)
                    .unwrap(),
                "listened_ms"
            ),
            35_000
        );
    }

    #[test]
    fn seek_does_not_count_as_listen_time_and_does_not_unlock_position_milestones() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 200_000)),
        });
        let seeked = machine.ingest(BridgeEvent {
            occurred_at: at(5_000),
            kind: BridgeEventKind::Seeked {
                position_ms: 180_000,
            },
        });
        assert_eq!(types_of(&seeked), ["play_seeked"]);
        assert_eq!(payload_u64(&seeked[0], "to_position_ms"), 180_000);
        assert_eq!(payload_u64(&seeked[0], "listened_ms"), 5_000);

        let later = machine.tick(at(16_000));
        assert_eq!(types_of(&later), ["play_progress_milestone"]);
        assert_eq!(payload_str(&later[0], "milestone"), "10s");
        assert!(!later
            .iter()
            .any(|event| payload_str(event, "milestone") == "90pct"));
        assert!(!later
            .iter()
            .any(|event| payload_str(event, "milestone") == "50pct"));
    }

    #[test]
    fn milestones_do_not_repeat_across_ticks() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 200_000)),
        });
        let first = machine.tick(at(12_000));
        assert_eq!(types_of(&first), ["play_progress_milestone"]);
        assert_eq!(payload_str(&first[0], "milestone"), "10s");
        let second = machine.tick(at(13_000));
        assert!(second.is_empty());
        let third = machine.tick(at(31_000));
        assert_eq!(types_of(&third), ["play_progress_milestone"]);
        assert_eq!(payload_str(&third[0], "milestone"), "30s");
    }

    #[test]
    fn seek_annotation_merges_within_the_time_window_and_is_optional() {
        let mut machine = PlaybackMachine::new();
        machine.ingest(BridgeEvent {
            occurred_at: at(0),
            kind: BridgeEventKind::TrackChanged(track("a", 200_000)),
        });
        machine.annotate(
            IntentAnnotation {
                kind: AnnotationKind::Seek,
                intent: Some(SeekIntent::UserScrub),
                surface: Some("home_hero".into()),
                position_ms: Some(12_000),
                submitted_at: Some(at(4_900)),
            },
            at(4_900),
        );
        let matched = machine.ingest(BridgeEvent {
            occurred_at: at(5_000),
            kind: BridgeEventKind::Seeked {
                position_ms: 12_000,
            },
        });
        assert_eq!(payload_str(&matched[0], "intent"), "user_scrub");
        assert_eq!(payload_str(&matched[0], "surface"), "home_hero");

        let unmatched = machine.ingest(BridgeEvent {
            occurred_at: at(8_000),
            kind: BridgeEventKind::Seeked {
                position_ms: 20_000,
            },
        });
        assert!(unmatched[0].payload.get("intent").unwrap().is_null());
        assert!(unmatched[0].payload.get("surface").unwrap().is_null());
    }
}
