use crate::{
    backend::BackendManager,
    db,
    error::{ApiError, ApiResult},
    models::{AppInfo, PlayerState},
    rpc::BridgeRpc,
    scanner::LibraryScanner,
    session::{AppPaths, PipeRuntime, SessionDescriptor},
    settings::AppSettings,
};
use parking_lot::{Mutex, RwLock};
use rusqlite::Connection;
use std::{
    collections::VecDeque,
    io::{Read, Write},
    sync::{Arc, OnceLock},
};
use tracing_appender::non_blocking::WorkerGuard;

static LOG_GUARD: OnceLock<WorkerGuard> = OnceLock::new();
static OPERATIONAL_LOG_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
const LOG_RETENTION_DAYS: u64 = 14;
const OPERATIONAL_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
const OPERATIONAL_MESSAGE_MAX_CHARS: usize = 1_024;
const FORMATTED_LOG_MAX_BYTES: usize = 16 * 1024;
const DAILY_LOG_PREFIX: &str = "phoobarium.log.";
const OPERATIONAL_ARCHIVE_PREFIX: &str = "operational.log.";

#[derive(Clone)]
struct RedactingMakeWriter<M> {
    inner: M,
}

struct RedactingWriter<W: Write> {
    inner: W,
    buffer: Vec<u8>,
    rejected: bool,
}

impl<'writer, M> tracing_subscriber::fmt::MakeWriter<'writer> for RedactingMakeWriter<M>
where
    M: tracing_subscriber::fmt::MakeWriter<'writer>,
    M::Writer: Write,
{
    type Writer = RedactingWriter<M::Writer>;

    fn make_writer(&'writer self) -> Self::Writer {
        RedactingWriter {
            inner: self.inner.make_writer(),
            buffer: Vec::with_capacity(512),
            rejected: false,
        }
    }
}

impl<W: Write> Write for RedactingWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if !self.rejected
            && self.buffer.len().saturating_add(bytes.len()) <= FORMATTED_LOG_MAX_BYTES
        {
            self.buffer.extend_from_slice(bytes);
        } else {
            self.buffer.clear();
            self.rejected = true;
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<W: Write> Drop for RedactingWriter<W> {
    fn drop(&mut self) {
        if self.rejected {
            return;
        }
        let Some(line) = redact_formatted_log_line(&self.buffer) else {
            return;
        };
        let _ = self.inner.write_all(line.as_bytes());
        let _ = self.inner.flush();
    }
}

pub struct AppState {
    pub database: Arc<Mutex<Connection>>,
    pub ledger: Arc<crate::ledger::EventLedger>,
    pub database_health: db::DatabaseHealth,
    pub database_writable: bool,
    /// Serializes every mutation of Phoobarium's managed playback queue. The
    /// Bridge revision is optimistic-concurrency state, so two otherwise valid
    /// writers must never stage replacements against the same base revision.
    pub queue_mutation: Arc<tokio::sync::Mutex<()>>,
    pub settings: RwLock<AppSettings>,
    pub player: Arc<Mutex<PlayerState>>,
    pub recent_tracks: Mutex<VecDeque<String>>,
    pub paths: AppPaths,
    pub session: SessionDescriptor,
    pub pipe: PipeRuntime,
    pub rpc: BridgeRpc,
    pub backend: Arc<BackendManager>,
    pub scanner: Arc<LibraryScanner>,
}

impl AppState {
    pub fn initialize(app: &tauri::AppHandle) -> ApiResult<Self> {
        let paths = AppPaths::resolve(app)?;
        initialize_process_logging()?;
        let run_dir = paths
            .session_file
            .parent()
            .ok_or_else(|| ApiError::new("path_error", "session file has no parent directory"))?;
        let previous_bridge_log_bytes = reset_transient_bridge_log(run_dir)?;
        if previous_bridge_log_bytes > 0 {
            tracing::info!(
                previous_bytes = previous_bridge_log_bytes,
                "reset transient Bridge diagnostic at desktop startup"
            );
        }
        let mut settings = AppSettings::load(&paths.settings_file).unwrap_or_else(|error| {
            tracing::warn!(%error, "settings file is invalid; using defaults");
            AppSettings::default()
        });
        let backend_instance_id = settings
            .backend_instance_id
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if settings.backend_instance_id.as_deref() != Some(&backend_instance_id) {
            settings.backend_instance_id = Some(backend_instance_id.clone());
            settings.save(&paths.settings_file)?;
        }
        let opened_database = db::open(&paths.database_file)?;
        let database_health = opened_database.health;
        let database_writable = database_health.is_writable();
        let mut database = opened_database.connection;
        if database_writable {
            let demo_cleanup = db::remove_legacy_demo_data(&mut database)?;
            if demo_cleanup.total() > 0 {
                tracing::info!(
                    tracks = demo_cleanup.tracks,
                    playlists = demo_cleanup.playlists,
                    fts_rows = demo_cleanup.fts_rows,
                    "removed legacy prototype demo data"
                );
            }
        } else {
            tracing::error!(
                database_health = ?database_health,
                "database is not writable; migrations, cleanup, and library scanning are disabled"
            );
        }
        let version = app.package_info().version.to_string();
        let session = SessionDescriptor::create(&version, &backend_instance_id);
        session.write(&paths.session_file)?;
        let pipe = PipeRuntime::new(&session.pipe_name);
        let backend = BackendManager::new(paths.clone());
        let database = Arc::new(Mutex::new(database));
        let ledger = Arc::new(crate::ledger::EventLedger::open(
            &paths.ledger_file,
            uuid::Uuid::new_v4().to_string(),
        )?);
        if let Err(error) = ledger.record_lifecycle("started") {
            tracing::warn!(%error, "could not record app_lifecycle started");
        }
        let rpc = BridgeRpc::new();
        let scanner = LibraryScanner::new(database.clone(), rpc.clone());

        tracing::info!(
            version = %version,
            data_dir = %paths.data_dir.display(),
            cache_dir = %paths.cache_dir.display(),
            log_dir = %paths.log_dir.display(),
            session_file = %paths.session_file.display(),
            "Phoobarium core initialized"
        );
        append_operational_log("core initialized");

        Ok(Self {
            database,
            ledger,
            database_health,
            database_writable,
            queue_mutation: Arc::new(tokio::sync::Mutex::new(())),
            settings: RwLock::new(settings),
            player: Arc::new(Mutex::new(PlayerState::default())),
            recent_tracks: Mutex::new(VecDeque::with_capacity(100)),
            paths,
            session,
            pipe,
            rpc,
            backend,
            scanner,
        })
    }

    pub fn app_info(&self) -> AppInfo {
        AppInfo {
            name: "Phoobarium".into(),
            version: self.session.app_version.clone(),
            platform: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            data_dir: self.paths.data_dir.to_string_lossy().into_owned(),
            session_file: self.paths.session_file.to_string_lossy().into_owned(),
        }
    }

    pub fn database_health(&self) -> &db::DatabaseHealth {
        &self.database_health
    }

    pub fn database_writable(&self) -> bool {
        self.database_writable
    }

    pub fn cleanup(&self) {
        self.ledger.shutdown();
        let player = self.player.lock().clone();
        if self.database_writable {
            if let Some(track) = player.track.as_ref() {
                if let Err(error) = db::checkpoint_playback_resume_on_exit(
                    &self.database.lock(),
                    &track.id,
                    player.position_ms,
                    player.duration_ms.max(track.duration_ms),
                    player.source.clone(),
                ) {
                    tracing::warn!(%error, track_id = %track.id, "could not checkpoint playback context on exit");
                }
            }
        } else if player.track.is_some() {
            tracing::info!("skipped playback checkpoint because the database is read-only");
        }
        if let Err(error) = self.backend.stop() {
            tracing::warn!(%error, "could not stop managed foobar2000 backend");
        }
        self.pipe.request_shutdown();
        let marker = self
            .paths
            .session_file
            .with_file_name("library-snapshot.ready.json");
        for marker in [
            marker,
            self.paths
                .session_file
                .with_file_name("library-snapshot.error.json"),
        ] {
            if let Err(error) = std::fs::remove_file(&marker) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(%error, path = %marker.display(), "could not remove library snapshot marker");
                }
            }
        }
        match std::fs::remove_file(&self.paths.session_file) {
            Ok(()) => tracing::info!("removed bridge session descriptor"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => tracing::warn!(%error, "could not remove bridge session descriptor"),
        }
    }
}

/// A deliberately small, dependency-free product log for lifecycle events
/// that must remain observable even when a host process installs its own
/// tracing subscriber before Tauri setup runs.
pub fn append_operational_log(message: &str) {
    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    let log_dir = std::path::PathBuf::from(local_app_data)
        .join("Foobaka")
        .join("logs");
    let lock = OPERATIONAL_LOG_LOCK.get_or_init(|| std::sync::Mutex::new(()));
    let Ok(_guard) = lock.lock() else {
        return;
    };
    let _ = append_operational_log_at(
        &log_dir,
        message,
        chrono::Utc::now(),
        OPERATIONAL_LOG_MAX_BYTES,
    );
}

fn append_operational_log_at(
    log_dir: &std::path::Path,
    message: &str,
    now: chrono::DateTime<chrono::Utc>,
    max_bytes: u64,
) -> std::io::Result<()> {
    let Some(message) = redact_operational_message(message) else {
        return Ok(());
    };
    std::fs::create_dir_all(log_dir)?;
    let _ = prune_expired_logs_at(log_dir, now.date_naive());

    let line = format!(
        "{} {}\n",
        now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        message
    );
    let active_path = log_dir.join("operational.log");
    let metadata = std::fs::metadata(&active_path).ok();
    let crosses_day = operational_active_date(&active_path)
        .is_some_and(|active_date| active_date != now.date_naive());
    let exceeds_size = metadata
        .is_some_and(|metadata| metadata.len().saturating_add(line.len() as u64) > max_bytes);
    if crosses_day || exceeds_size {
        let archive_time = if crosses_day {
            let active_date = operational_active_date(&active_path).unwrap_or(now.date_naive());
            let midnight = active_date
                .and_hms_opt(0, 0, 0)
                .expect("a valid date always has a midnight");
            chrono::DateTime::<chrono::Utc>::from_naive_utc_and_offset(midnight, chrono::Utc)
        } else {
            now
        };
        rotate_operational_log(log_dir, &active_path, archive_time)?;
    }

    let mut output = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(active_path)?;
    output.write_all(line.as_bytes())?;
    output.flush()?;
    output.sync_data()
}

fn operational_active_date(path: &std::path::Path) -> Option<chrono::NaiveDate> {
    let mut prefix = [0_u8; 10];
    if let Ok(mut file) = std::fs::File::open(path) {
        if file.read_exact(&mut prefix).is_ok() {
            if let Ok(text) = std::str::from_utf8(&prefix) {
                if let Ok(date) = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d") {
                    return Some(date);
                }
            }
        }
    }
    std::fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .map(chrono::DateTime::<chrono::Utc>::from)
        .map(|modified| modified.date_naive())
}

fn rotate_operational_log(
    log_dir: &std::path::Path,
    active_path: &std::path::Path,
    now: chrono::DateTime<chrono::Utc>,
) -> std::io::Result<()> {
    if !active_path.exists() {
        return Ok(());
    }
    let timestamp = now.format("%Y-%m-%dT%H-%M-%S%.3fZ");
    for collision in 0..10_000_u32 {
        let suffix = if collision == 0 {
            String::new()
        } else {
            format!(".{collision}")
        };
        let destination = log_dir.join(format!(
            "{OPERATIONAL_ARCHIVE_PREFIX}{timestamp}{suffix}.log"
        ));
        if destination.exists() {
            continue;
        }
        return std::fs::rename(active_path, destination);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not allocate a unique operational log archive name",
    ))
}

fn prune_expired_logs_at(
    log_dir: &std::path::Path,
    today: chrono::NaiveDate,
) -> std::io::Result<usize> {
    let cutoff = today
        .checked_sub_days(chrono::Days::new(LOG_RETENTION_DAYS.saturating_sub(1)))
        .unwrap_or(chrono::NaiveDate::MIN);
    let entries = match std::fs::read_dir(log_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut removed = 0;
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(date) = retained_log_date(&name) else {
            continue;
        };
        if date >= cutoff {
            continue;
        }
        match std::fs::remove_file(entry.path()) {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(removed)
}

fn retained_log_date(name: &str) -> Option<chrono::NaiveDate> {
    let suffix = name
        .strip_prefix(DAILY_LOG_PREFIX)
        .or_else(|| name.strip_prefix(OPERATIONAL_ARCHIVE_PREFIX))?;
    chrono::NaiveDate::parse_from_str(suffix.get(..10)?, "%Y-%m-%d").ok()
}

fn redact_operational_message(message: &str) -> Option<String> {
    if message.is_empty() || message.chars().any(char::is_control) {
        return None;
    }

    let mut parts = Vec::new();
    for raw in message.split_whitespace() {
        let token = raw.trim_matches(|character: char| {
            matches!(character, ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}')
        });
        let lower = token.to_ascii_lowercase();
        if lower == "bearer" {
            parts.push("Bearer <redacted>".to_string());
            break;
        }
        if let Some(key) = lower.strip_suffix(':') {
            if is_sensitive_log_key(key) {
                parts.push(format!("{}:<redacted>", token.trim_end_matches(':')));
                break;
            }
        }
        if let Some((key, value)) = token.split_once('=') {
            if is_sensitive_log_key(&key.to_ascii_lowercase()) {
                parts.push(format!("{key}=<redacted>"));
                break;
            }
            if looks_like_private_path(value) {
                parts.push(format!("{key}=<redacted-path>"));
                continue;
            }
            if looks_like_opaque_identifier(value) {
                parts.push(format!("{key}=<redacted-id>"));
                continue;
            }
        }
        if let Some((key, value)) = token.split_once(':') {
            if is_sensitive_log_key(&key.to_ascii_lowercase()) {
                parts.push(format!("{key}:<redacted>"));
                break;
            }
            if looks_like_opaque_identifier(value) {
                parts.push(format!("{key}:<redacted-id>"));
                continue;
            }
        }
        if looks_like_private_path(token) {
            parts.push("<redacted-path>".to_string());
        } else if looks_like_opaque_identifier(token) {
            parts.push("<redacted-id>".to_string());
        } else {
            parts.push(raw.to_string());
        }
    }

    let redacted = parts.join(" ");
    if redacted.chars().count() <= OPERATIONAL_MESSAGE_MAX_CHARS {
        Some(redacted)
    } else {
        Some(
            redacted
                .chars()
                .take(OPERATIONAL_MESSAGE_MAX_CHARS.saturating_sub(3))
                .chain("...".chars())
                .collect(),
        )
    }
}

fn redact_formatted_log_line(bytes: &[u8]) -> Option<String> {
    if bytes.len() > FORMATTED_LOG_MAX_BYTES {
        return None;
    }
    let line = std::str::from_utf8(bytes).ok()?;
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let redacted = redact_operational_message(line)?;
    Some(format!("{redacted}\n"))
}

fn is_sensitive_log_key(key: &str) -> bool {
    matches!(
        key.trim_matches(|character: char| !character.is_ascii_alphanumeric()),
        "authorization"
            | "auth"
            | "cookie"
            | "credential"
            | "credentials"
            | "password"
            | "passwd"
            | "proxy_password"
            | "proxy_username"
            | "secret"
            | "session"
            | "token"
            | "username"
            | "api_key"
            | "apikey"
            | "lyrics"
            | "lyric"
            | "text"
            | "title"
            | "artist"
            | "album"
            | "metadata"
            | "media_metadata"
            | "track"
            | "track_id"
    )
}

fn looks_like_private_path(token: &str) -> bool {
    let token = token.trim_matches(|character: char| {
        matches!(character, '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']')
    });
    let bytes = token.as_bytes();
    token.starts_with('/')
        || token.starts_with('\\')
        || token.contains("\\")
        || token.contains("://")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn looks_like_opaque_identifier(token: &str) -> bool {
    let token = token.trim_matches(|character: char| !character.is_ascii_alphanumeric());
    let compact = token
        .bytes()
        .filter(|byte| byte.is_ascii_alphanumeric())
        .collect::<Vec<_>>();
    compact.len() >= 24
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && compact.iter().any(u8::is_ascii_digit)
        && compact.iter().any(u8::is_ascii_alphabetic)
}

pub fn initialize_process_logging() -> ApiResult<()> {
    use tracing_subscriber::EnvFilter;

    if LOG_GUARD.get().is_some() {
        return Ok(());
    }
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| ApiError::new("logging_error", "LOCALAPPDATA is not available"))?;
    let log_dir = local_app_data.join("Foobaka").join("logs");
    std::fs::create_dir_all(&log_dir)?;
    if let Err(error) = prune_expired_logs_at(&log_dir, chrono::Utc::now().date_naive()) {
        eprintln!("Phoobarium log retention cleanup failed: {error}");
    }
    let appender = tracing_appender::rolling::daily(&log_dir, "phoobarium.log");
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("foobaka_next_lib=info,warn"));
    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_writer(RedactingMakeWriter { inner: writer })
        .finish();
    match tracing::subscriber::set_global_default(subscriber) {
        Ok(()) => {
            let _ = LOG_GUARD.set(guard);
            Ok(())
        }
        Err(error) => {
            drop(guard);
            if error.to_string().is_empty() {
                Err(ApiError::new(
                    "logging_error",
                    "could not initialize tracing",
                ))
            } else {
                Ok(())
            }
        }
    }
}

fn reset_transient_bridge_log(run_dir: &std::path::Path) -> std::io::Result<u64> {
    std::fs::create_dir_all(run_dir)?;
    let path = run_dir.join("bridge.log");
    let previous_bytes = match std::fs::metadata(&path) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error),
    };
    std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)?;
    Ok(previous_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn temporary_log_dir(label: &str) -> std::path::PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "phoobarium-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[test]
    fn retention_keeps_exactly_the_current_fourteen_calendar_days() {
        let directory = temporary_log_dir("retention");
        for name in [
            "phoobarium.log.2026-07-25",
            "phoobarium.log.2026-07-26",
            "phoobarium.log.2026-08-08",
            "operational.log.2026-07-24T23-59-59.000Z.log",
            "operational.log.2026-08-01T01-02-03.000Z.log",
            "unrelated.log.2020-01-01",
        ] {
            std::fs::write(directory.join(name), b"log").unwrap();
        }

        let removed = prune_expired_logs_at(
            &directory,
            chrono::NaiveDate::from_ymd_opt(2026, 8, 8).unwrap(),
        )
        .unwrap();

        assert_eq!(removed, 2);
        assert!(!directory.join("phoobarium.log.2026-07-25").exists());
        assert!(!directory
            .join("operational.log.2026-07-24T23-59-59.000Z.log")
            .exists());
        assert!(directory.join("phoobarium.log.2026-07-26").exists());
        assert!(directory.join("phoobarium.log.2026-08-08").exists());
        assert!(directory.join("unrelated.log.2020-01-01").exists());

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn operational_log_rotates_before_an_append_would_cross_the_limit() {
        let directory = temporary_log_dir("rotation");
        let active = directory.join("operational.log");
        std::fs::write(&active, vec![b'x'; 64]).unwrap();
        let now = chrono::Utc
            .with_ymd_and_hms(2026, 8, 8, 12, 34, 56)
            .single()
            .unwrap();
        let collision = directory.join("operational.log.2026-08-08T12-34-56.000Z.log");
        std::fs::write(&collision, b"existing archive").unwrap();

        append_operational_log_at(&directory, "core initialized", now, 64).unwrap();

        let archived = directory.join("operational.log.2026-08-08T12-34-56.000Z.1.log");
        assert_eq!(std::fs::read(archived).unwrap(), vec![b'x'; 64]);
        assert_eq!(std::fs::read(collision).unwrap(), b"existing archive");
        let active_text = std::fs::read_to_string(active).unwrap();
        assert!(active_text.ends_with(" core initialized\n"));

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn operational_log_rolls_at_the_utc_day_boundary() {
        let directory = temporary_log_dir("daily-rotation");
        let day_one = chrono::Utc
            .with_ymd_and_hms(2026, 8, 7, 23, 59, 59)
            .single()
            .unwrap();
        let day_two = chrono::Utc
            .with_ymd_and_hms(2026, 8, 8, 0, 0, 1)
            .single()
            .unwrap();

        append_operational_log_at(&directory, "day one", day_one, 1_024).unwrap();
        append_operational_log_at(&directory, "day two", day_two, 1_024).unwrap();

        let archive = directory.join("operational.log.2026-08-07T00-00-00.000Z.log");
        assert!(std::fs::read_to_string(archive)
            .unwrap()
            .contains("day one"));
        let active = std::fs::read_to_string(directory.join("operational.log")).unwrap();
        assert!(active.contains("day two"));
        assert!(!active.contains("day one"));

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn operational_log_rejects_newlines_and_redacts_credentials_paths_and_ids() {
        assert!(redact_operational_message("safe\nforged entry").is_none());
        let redacted = redact_operational_message(
            r"path=C:\Users\Alice\Music request 1234567890abcdef1234567890abcdef token=hunter2 trailing=hidden",
        )
        .unwrap();
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("Alice"));
        assert!(!redacted.contains("1234567890abcdef1234567890abcdef"));
        assert!(!redacted.contains("hidden"));
        assert!(redacted.contains("token=<redacted>"));
        assert!(redacted.contains("<redacted-path>"));
        assert!(redacted.contains("<redacted-id>"));

        let media = redact_operational_message(
            "title=Private_Song artist=Private_Artist lyrics=verbatim_body password=network_secret",
        )
        .unwrap();
        assert!(!media.contains("Private_Song"));
        assert!(!media.contains("Private_Artist"));
        assert!(!media.contains("verbatim_body"));
        assert!(!media.contains("network_secret"));
    }

    #[test]
    fn desktop_startup_resets_only_the_transient_bridge_diagnostic() {
        let directory = temporary_log_dir("bridge-diagnostic");
        let bridge = directory.join("bridge.log");
        let unrelated = directory.join("keep.txt");
        std::fs::write(&bridge, vec![b'x'; 300 * 1024]).unwrap();
        std::fs::write(&unrelated, b"keep").unwrap();

        assert_eq!(reset_transient_bridge_log(&directory).unwrap(), 300 * 1024);
        assert_eq!(std::fs::metadata(&bridge).unwrap().len(), 0);
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep");

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn tracing_line_redaction_allows_only_the_formatter_terminator() {
        let safe = redact_formatted_log_line(
            b"2026-08-08 INFO request token=hunter2 path=C:\\Users\\Alice\\Music\n",
        )
        .unwrap();
        assert_eq!(safe.matches('\n').count(), 1);
        assert!(safe.ends_with('\n'));
        assert!(!safe.contains("hunter2"));
        assert!(!safe.contains("Alice"));
        assert!(redact_formatted_log_line(b"INFO forged\nsecond line\n").is_none());
    }
}
