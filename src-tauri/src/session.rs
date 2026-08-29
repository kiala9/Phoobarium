use crate::{
    error::{ApiError, ApiResult},
    models::{BridgeLifecycle, BridgeStatus},
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub log_dir: PathBuf,
    pub settings_file: PathBuf,
    pub database_file: PathBuf,
    pub ledger_file: PathBuf,
    pub session_file: PathBuf,
    pub backend_foobar_dir: PathBuf,
    pub backend_download_dir: PathBuf,
}

pub fn product_root() -> ApiResult<PathBuf> {
    #[cfg(windows)]
    {
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(|| ApiError::new("path_error", "LOCALAPPDATA is not available"))?;
        Ok(local_app_data.join("Foobaka"))
    }
    #[cfg(not(windows))]
    {
        if let Some(root) = std::env::var_os("PHOOBARIUM_DATA_ROOT") {
            return Ok(PathBuf::from(root));
        }
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            return Ok(PathBuf::from(xdg).join("Foobaka"));
        }
        let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| {
            ApiError::new("path_error", "HOME is not available")
        })?;
        Ok(home.join(".local/share/Foobaka"))
    }
}

impl AppPaths {
    pub fn resolve(_app: &tauri::AppHandle) -> ApiResult<Self> {
        let product_root = product_root()?;
        let data_dir = product_root.join("data");
        let cache_dir = product_root.join("cache");
        let log_dir = product_root.join("logs");
        let session_dir = product_root.join("run");
        let backend_dir = product_root.join("backend");
        let backend_foobar_dir = backend_dir.join("foobar2000");
        let backend_download_dir = backend_dir.join("downloads");

        for directory in [
            &data_dir,
            &cache_dir,
            &log_dir,
            &session_dir,
            &backend_dir,
            &backend_download_dir,
        ] {
            fs::create_dir_all(directory)?;
        }
        protect_owner_only(&session_dir)?;

        Ok(Self {
            settings_file: data_dir.join("settings.json"),
            database_file: cache_dir.join("library-cache.sqlite3"),
            ledger_file: data_dir.join(crate::ledger::LEDGER_FILE_NAME),
            session_file: session_dir.join("session.json"),
            data_dir,
            cache_dir,
            log_dir,
            backend_foobar_dir,
            backend_download_dir,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDescriptor {
    pub protocol_version: u32,
    pub pipe_name: String,
    pub token: String,
    pub pid: u32,
    pub app_version: String,
    pub backend_instance_id: String,
    pub mode: String,
    pub created_at: String,
    pub expires_at: String,
}

impl SessionDescriptor {
    pub fn create(app_version: &str, backend_instance_id: &str) -> Self {
        Self::create_for_mode(app_version, backend_instance_id, "managed")
    }

    pub fn create_legacy_migration(app_version: &str) -> Self {
        let backend_instance_id = Uuid::new_v4().to_string();
        Self::create_for_mode(app_version, &backend_instance_id, "legacy_migration")
    }

    fn create_for_mode(app_version: &str, backend_instance_id: &str, mode: &str) -> Self {
        let pid = std::process::id();
        let instance_id = Uuid::new_v4().simple().to_string();
        let created_at = chrono::Utc::now();
        Self {
            protocol_version: crate::protocol::PROTOCOL_VERSION,
            pipe_name: {
                #[cfg(windows)]
                {
                    format!(r"\\.\pipe\phoobarium-next-{pid}-{instance_id}")
                }
                #[cfg(not(windows))]
                {
                    std::env::temp_dir()
                        .join(format!("phoobarium-next-{pid}-{instance_id}.sock"))
                        .to_string_lossy()
                        .into_owned()
                }
            },
            token: Uuid::new_v4().simple().to_string(),
            pid,
            app_version: app_version.into(),
            backend_instance_id: backend_instance_id.into(),
            mode: mode.into(),
            created_at: created_at.to_rfc3339(),
            expires_at: (created_at + chrono::Duration::hours(12)).to_rfc3339(),
        }
    }

    pub fn write(&self, path: &Path) -> ApiResult<()> {
        let parent = path.parent().ok_or_else(|| {
            ApiError::new(
                "session_path_invalid",
                "session path has no parent directory",
            )
        })?;
        fs::create_dir_all(parent)?;
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        protect_owner_only(&temporary)?;
        if path.exists() {
            fs::remove_file(path)?;
        }
        fs::rename(temporary, path)?;
        Ok(())
    }
}

#[cfg(windows)]
fn protect_owner_only(path: &Path) -> ApiResult<()> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
            PSECURITY_DESCRIPTOR,
        },
    };

    let sddl = "D:P(A;;GA;;;OW)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        )
    };
    if converted == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let applied = unsafe {
        SetFileSecurityW(
            wide.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        )
    };
    unsafe {
        LocalFree(descriptor.cast());
    }
    if applied == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn protect_owner_only(path: &Path) -> ApiResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = if path.is_dir() { 0o700 } else { 0o600 };
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PipeRuntime {
    pub shutdown: Arc<AtomicBool>,
    pub bridge: Arc<RwLock<BridgeStatus>>,
}

impl PipeRuntime {
    pub fn new(pipe_name: &str) -> Self {
        Self {
            shutdown: Arc::new(AtomicBool::new(false)),
            bridge: Arc::new(RwLock::new(BridgeStatus {
                state: if cfg!(any(windows, unix)) {
                    BridgeLifecycle::Starting
                } else {
                    BridgeLifecycle::Disabled
                },
                pipe_name: if cfg!(any(windows, unix)) {
                    Some(pipe_name.into())
                } else {
                    None
                },
                protocol_version: crate::protocol::PROTOCOL_VERSION,
                connected_client: None,
                backend_instance_id: None,
                bridge_version: None,
                foobar_version: None,
                architecture: None,
                last_error: None,
                since: chrono::Utc::now().to_rfc3339(),
            })),
        }
    }

    pub fn request_shutdown(&self) {
        self.shutdown.store(true, Ordering::Release);
        let mut status = self.bridge.write();
        status.state = BridgeLifecycle::Stopped;
        status.connected_client = None;
        status.since = chrono::Utc::now().to_rfc3339();
    }
}
