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
    io::Write,
    sync::{Arc, OnceLock},
};
use tracing_appender::non_blocking::WorkerGuard;

static LOG_GUARD: OnceLock<WorkerGuard> = OnceLock::new();
static OPERATIONAL_LOG_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();

pub struct AppState {
    pub database: Arc<Mutex<Connection>>,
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
        let mut database = db::open(&paths.database_file)?;
        let demo_cleanup = db::remove_legacy_demo_data(&mut database)?;
        if demo_cleanup.total() > 0 {
            tracing::info!(
                tracks = demo_cleanup.tracks,
                playlists = demo_cleanup.playlists,
                fts_rows = demo_cleanup.fts_rows,
                "removed legacy prototype demo data"
            );
        }
        let version = app.package_info().version.to_string();
        let session = SessionDescriptor::create(&version, &backend_instance_id);
        session.write(&paths.session_file)?;
        let pipe = PipeRuntime::new(&session.pipe_name);
        let backend = BackendManager::new(paths.clone());
        let database = Arc::new(Mutex::new(database));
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

    pub fn cleanup(&self) {
        let player = self.player.lock().clone();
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
    if std::fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let lock = OPERATIONAL_LOG_LOCK.get_or_init(|| std::sync::Mutex::new(()));
    let Ok(_guard) = lock.lock() else {
        return;
    };
    let Ok(mut output) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("operational.log"))
    else {
        return;
    };
    let _ = writeln!(
        output,
        "{} {}",
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        message
    );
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
    let appender = tracing_appender::rolling::daily(&log_dir, "phoobarium.log");
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("foobaka_next_lib=info,warn"));
    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_writer(writer)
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
