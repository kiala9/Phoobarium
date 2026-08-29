use crate::{
    error::{ApiError, ApiResult},
    foobar,
    models::{BackendInstallResult, BackendLifecycle, BackendRepairResult, BackendStatus},
    session::{AppPaths, SessionDescriptor},
};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::AppHandle;

pub const MANAGED_FOOBAR_VERSION: &str = "2.25.10";
const MANAGED_INSTALLER_URL: &str =
    "https://www.foobar2000.org/downloads/foobar2000-x64_v2.25.10.exe";
const MANAGED_INSTALLER_SHA256: &str =
    "530e6c9db829874bc250af038c1d07f8b42fef61c5dd99f7edcde6393a93ee23";
const MANAGED_INSTALLER_FILE: &str = "foobar2000-x64_v2.25.10.exe";

#[cfg(windows)]
fn configure_hidden_gui_command(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn configure_hidden_gui_command(_command: &mut Command) {}

#[cfg(windows)]
fn hide_process_windows(process_id: u32) {
    use windows_sys::Win32::{
        Foundation::{BOOL, HWND, LPARAM},
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, ShowWindowAsync, SW_HIDE,
        },
    };

    unsafe extern "system" fn hide_owned_window(window: HWND, target: LPARAM) -> BOOL {
        let mut owner_process_id = 0_u32;
        unsafe {
            GetWindowThreadProcessId(window, &mut owner_process_id);
            if owner_process_id == target as u32 {
                ShowWindowAsync(window, SW_HIDE);
            }
        }
        1
    }

    unsafe {
        EnumWindows(Some(hide_owned_window), process_id as LPARAM);
    }
}

#[cfg(not(windows))]
fn hide_process_windows(_process_id: u32) {}

#[cfg(windows)]
pub(crate) fn managed_process_ids(executable: &Path) -> Vec<u32> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };

    let target = executable
        .canonicalize()
        .unwrap_or_else(|_| executable.to_path_buf())
        .to_string_lossy()
        .replace('/', "\\");
    let mut result = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return result;
        }
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut has_entry = Process32FirstW(snapshot, &mut entry) != 0;
        while has_entry {
            let name_end = entry
                .szExeFile
                .iter()
                .position(|value| *value == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..name_end]);
            if name.eq_ignore_ascii_case("foobar2000.exe") {
                let process =
                    OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                if !process.is_null() {
                    let mut buffer = vec![0_u16; 32_768];
                    let mut length = buffer.len() as u32;
                    if QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) != 0
                    {
                        let path = String::from_utf16_lossy(&buffer[..length as usize]);
                        if path.eq_ignore_ascii_case(&target) {
                            result.push(entry.th32ProcessID);
                        }
                    }
                    CloseHandle(process);
                }
            }
            has_entry = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    result
}

#[cfg(not(windows))]
pub(crate) fn managed_process_ids(_executable: &Path) -> Vec<u32> {
    Vec::new()
}

fn spawn_startup_window_guard(status: Arc<RwLock<BackendStatus>>, process_id: u32) {
    std::thread::spawn(move || {
        // The Bridge can finish its handshake before foobar creates/restores the
        // native UI. Keep enforcing the private-backend invariant for the whole
        // startup window instead of stopping at the first successful handshake.
        for _ in 0..600 {
            let same_process = {
                let snapshot = status.read();
                snapshot.process_id == Some(process_id) && snapshot.owned_process
            };
            if !same_process {
                return;
            }
            hide_process_windows(process_id);
            std::thread::sleep(Duration::from_millis(25));
        }
    });
}

fn spawn_transient_window_guard(process_id: u32) {
    std::thread::spawn(move || {
        for _ in 0..200 {
            hide_process_windows(process_id);
            std::thread::sleep(Duration::from_millis(5));
        }
    });
}

#[derive(Debug)]
pub struct BackendManager {
    paths: AppPaths,
    status: Arc<RwLock<BackendStatus>>,
    child: Mutex<Option<Child>>,
    shutting_down: AtomicBool,
    supervisor_generation: AtomicU64,
}

impl BackendManager {
    pub fn new(paths: AppPaths) -> Arc<Self> {
        let installed = managed_executable(&paths).is_file();
        Arc::new(Self {
            paths,
            status: Arc::new(RwLock::new(BackendStatus {
                state: if installed {
                    BackendLifecycle::Stopped
                } else {
                    BackendLifecycle::Uninstalled
                },
                version: installed.then(|| MANAGED_FOOBAR_VERSION.into()),
                process_id: None,
                owned_process: false,
                bridge_connected: false,
                retry_attempt: 0,
                last_error: None,
                since: chrono::Utc::now().to_rfc3339(),
            })),
            child: Mutex::new(None),
            shutting_down: AtomicBool::new(false),
            supervisor_generation: AtomicU64::new(0),
        })
    }

    fn clear_private_crash_marker(&self) -> bool {
        let marker = self
            .paths
            .backend_foobar_dir
            .join("profile")
            .join("running");
        match fs::remove_file(&marker) {
            Ok(()) => {
                tracing::info!(
                    marker = %marker.display(),
                    "removed stale managed foobar2000 crash marker"
                );
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(error) => {
                // A live foobar instance keeps this file locked. In that case
                // the marker is not stale and must remain untouched.
                tracing::debug!(
                    marker = %marker.display(),
                    %error,
                    "managed foobar2000 crash marker is still active"
                );
                false
            }
        }
    }

    pub fn status(&self) -> BackendStatus {
        self.status.read().clone()
    }

    pub fn managed_executable(&self) -> PathBuf {
        managed_executable(&self.paths)
    }

    pub fn mark_bridge_connected(&self, connected: bool) {
        let process_id = {
            let mut status = self.status.write();
            status.bridge_connected = connected;
            status.since = chrono::Utc::now().to_rfc3339();
            if connected {
                status.state = BackendLifecycle::Ready;
                status.last_error = None;
            } else if status.owned_process
                && matches!(
                    status.state,
                    BackendLifecycle::Ready | BackendLifecycle::Starting
                )
            {
                status.state = BackendLifecycle::Degraded;
                status.last_error = Some("Bridge disconnected from the managed backend".into());
            }
            status.process_id
        };
        if connected {
            if let Some(process_id) = process_id {
                hide_process_windows(process_id);
            }
        }
    }

    pub fn start(
        self: &Arc<Self>,
        app: &AppHandle,
        session: &SessionDescriptor,
    ) -> ApiResult<BackendStatus> {
        self.shutting_down.store(false, Ordering::Release);
        let executable = match self.validate_installation() {
            Ok(executable) => executable,
            Err(error) => {
                let state = if error.code == "backend_uninstalled" {
                    BackendLifecycle::Uninstalled
                } else {
                    BackendLifecycle::Degraded
                };
                self.set_state(state, Some(error.to_string()));
                return Err(error);
            }
        };
        {
            let mut child = self.child.lock();
            if let Some(process) = child.as_mut() {
                if process.try_wait()?.is_none() {
                    return Ok(self.status());
                }
                *child = None;
            }
        }

        // Only issue `/exit` when this exact private executable is already
        // running. Launching `/exit` unconditionally races foobar's singleton
        // startup: the subsequent `/hide` process can attach to the transient
        // exit instance and then disappear cleanly immediately after handshake.
        let stale_processes = managed_process_ids(&executable);
        if !stale_processes.is_empty() {
            let mut stale_exit = Command::new(&executable);
            stale_exit
                .arg("/exit")
                .current_dir(&self.paths.backend_foobar_dir);
            configure_hidden_gui_command(&mut stale_exit);
            if let Ok(stale_process) = stale_exit.spawn() {
                spawn_transient_window_guard(stale_process.id());
            }
            let recovery_deadline = Instant::now() + Duration::from_secs(5);
            while !managed_process_ids(&executable).is_empty() {
                if Instant::now() >= recovery_deadline {
                    let error = ApiError::new(
                        "backend_recovery_blocked",
                        "The private foobar2000 backend is still running; use Repair to retire the stale managed process",
                    );
                    self.mark_degraded(error.to_string());
                    return Err(error);
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        let _ = self.clear_private_crash_marker();
        foobar::ensure_managed_bridge_at(app, &executable)?;

        let supervisor_generation = self.supervisor_generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.spawn_owned_process(
            &executable,
            &self.paths.session_file,
            &session.backend_instance_id,
            0,
        )?;
        self.spawn_supervisor(
            executable,
            self.paths.session_file.clone(),
            session.backend_instance_id.clone(),
            supervisor_generation,
        );
        Ok(self.status())
    }

    fn spawn_owned_process(
        &self,
        executable: &Path,
        session_file: &Path,
        backend_instance_id: &str,
        retry_attempt: u8,
    ) -> ApiResult<()> {
        let mut command = Command::new(executable);
        command
            .arg("/hide")
            .current_dir(&self.paths.backend_foobar_dir)
            .env("PHOOBARIUM_SESSION_FILE", session_file)
            .env("PHOOBARIUM_BACKEND_INSTANCE_ID", backend_instance_id);
        configure_hidden_gui_command(&mut command);
        let child = command.spawn().map_err(|error| {
            ApiError::new(
                "backend_start_failed",
                format!("could not start {}: {error}", executable.display()),
            )
        })?;
        let pid = child.id();
        *self.child.lock() = Some(child);
        let mut status = self.status.write();
        status.state = BackendLifecycle::Starting;
        status.version = Some(MANAGED_FOOBAR_VERSION.into());
        status.process_id = Some(pid);
        status.owned_process = true;
        status.bridge_connected = false;
        status.retry_attempt = retry_attempt;
        status.last_error = None;
        status.since = chrono::Utc::now().to_rfc3339();
        tracing::info!(
            process_id = pid,
            retry_attempt,
            executable = %executable.display(),
            "started managed foobar2000 backend"
        );
        spawn_startup_window_guard(Arc::clone(&self.status), pid);
        Ok(())
    }

    fn spawn_supervisor(
        self: &Arc<Self>,
        executable: PathBuf,
        session_file: PathBuf,
        backend_instance_id: String,
        supervisor_generation: u64,
    ) {
        let manager = Arc::clone(self);
        std::thread::spawn(move || {
            let mut bridge_deadline = Instant::now() + Duration::from_secs(15);
            let mut process_started_at = Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(250));
                if manager.shutting_down.load(Ordering::Acquire)
                    || manager.supervisor_generation.load(Ordering::Acquire)
                        != supervisor_generation
                {
                    return;
                }

                let snapshot = manager.status();
                let bridge_timed_out = snapshot.owned_process
                    && !snapshot.bridge_connected
                    && matches!(snapshot.state, BackendLifecycle::Starting)
                    && Instant::now() >= bridge_deadline;
                let restart_needed = {
                    let mut child = manager.child.lock();
                    if bridge_timed_out {
                        if let Some(process) = child.as_mut() {
                            tracing::warn!(
                                process_id = process.id(),
                                "managed backend did not connect its Bridge within 15 seconds"
                            );
                            let _ = process.kill();
                            let _ = process.wait();
                            let _ = manager.clear_private_crash_marker();
                        }
                        *child = None;
                        true
                    } else {
                        match child.as_mut() {
                            Some(process) => match process.try_wait() {
                                Ok(Some(status)) => {
                                    tracing::warn!(?status, "managed foobar2000 backend exited");
                                    *child = None;
                                    let _ = manager.clear_private_crash_marker();
                                    true
                                }
                                Ok(None) => false,
                                Err(error) => {
                                    tracing::warn!(%error, "could not inspect managed backend process");
                                    *child = None;
                                    true
                                }
                            },
                            None if snapshot.owned_process
                                && matches!(snapshot.state, BackendLifecycle::Degraded) =>
                            {
                                tracing::warn!(
                                    "managed backend restart attempt did not spawn a process"
                                );
                                true
                            }
                            _ => false,
                        }
                    }
                };
                if !restart_needed {
                    if snapshot.bridge_connected
                        && snapshot.retry_attempt > 0
                        && process_started_at.elapsed() >= Duration::from_secs(30)
                    {
                        manager.reset_retry_attempt_after_stable_run();
                    }
                    continue;
                }

                let retry_attempt = snapshot.retry_attempt.saturating_add(1);
                if retry_attempt > 3 {
                    manager.mark_retry_degraded(
                        3,
                        "Managed backend failed after three retries; use Repair or Restart",
                        false,
                    );
                    return;
                }
                let delay = [1_u64, 2, 5][usize::from(retry_attempt - 1)];
                manager.mark_retry_degraded(
                    retry_attempt,
                    if bridge_timed_out {
                        "Bridge handshake timed out; retrying managed backend"
                    } else {
                        "Managed backend exited unexpectedly; retrying"
                    },
                    true,
                );
                std::thread::sleep(Duration::from_secs(delay));
                if manager.shutting_down.load(Ordering::Acquire)
                    || manager.supervisor_generation.load(Ordering::Acquire)
                        != supervisor_generation
                {
                    return;
                }
                match manager.spawn_owned_process(
                    &executable,
                    &session_file,
                    &backend_instance_id,
                    retry_attempt,
                ) {
                    Ok(()) => {
                        bridge_deadline = Instant::now() + Duration::from_secs(15);
                        process_started_at = Instant::now();
                    }
                    Err(error) => {
                        manager.mark_retry_degraded(retry_attempt, error.to_string(), true);
                    }
                }
            }
        });
    }

    fn reset_retry_attempt_after_stable_run(&self) {
        let mut status = self.status.write();
        if status.owned_process && status.bridge_connected {
            status.retry_attempt = 0;
        }
    }

    fn mark_degraded(&self, error: impl Into<String>) {
        let mut status = self.status.write();
        status.state = BackendLifecycle::Degraded;
        status.bridge_connected = false;
        status.last_error = Some(error.into());
        status.since = chrono::Utc::now().to_rfc3339();
    }

    fn mark_retry_degraded(
        &self,
        retry_attempt: u8,
        error: impl Into<String>,
        owned_process: bool,
    ) {
        let mut status = self.status.write();
        status.state = BackendLifecycle::Degraded;
        status.process_id = None;
        status.owned_process = owned_process;
        status.bridge_connected = false;
        status.retry_attempt = retry_attempt;
        status.last_error = Some(error.into());
        status.since = chrono::Utc::now().to_rfc3339();
    }

    pub fn stop(&self) -> ApiResult<BackendStatus> {
        self.shutting_down.store(true, Ordering::Release);
        self.supervisor_generation.fetch_add(1, Ordering::AcqRel);
        let executable = self.managed_executable();
        if executable.is_file() {
            let mut exit = Command::new(&executable);
            exit.arg("/exit")
                .current_dir(&self.paths.backend_foobar_dir);
            configure_hidden_gui_command(&mut exit);
            if let Ok(exit_process) = exit.spawn() {
                spawn_transient_window_guard(exit_process.id());
            }
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut child = self.child.lock();
        if let Some(process) = child.as_mut() {
            while Instant::now() < deadline {
                if process.try_wait()?.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if process.try_wait()?.is_none() {
                tracing::warn!(
                    process_id = process.id(),
                    "managed backend did not exit in five seconds; terminating owned process"
                );
                process.kill()?;
                let _ = process.wait();
                let _ = self.clear_private_crash_marker();
            }
        }
        *child = None;
        let managed_exit_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < managed_exit_deadline && !managed_process_ids(&executable).is_empty()
        {
            std::thread::sleep(Duration::from_millis(100));
        }
        let remaining_processes = managed_process_ids(&executable);
        if !remaining_processes.is_empty() {
            let error = ApiError::new(
                "backend_stop_blocked",
                format!(
                    "The private foobar2000 backend did not exit; refusing to replace a loaded Bridge (processes: {})",
                    remaining_processes
                        .iter()
                        .map(u32::to_string)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            );
            self.mark_degraded(error.to_string());
            return Err(error);
        }
        let installed = executable.is_file();
        let mut status = self.status.write();
        status.state = if installed {
            BackendLifecycle::Stopped
        } else {
            BackendLifecycle::Uninstalled
        };
        status.process_id = None;
        status.owned_process = false;
        status.bridge_connected = false;
        status.retry_attempt = 0;
        status.since = chrono::Utc::now().to_rfc3339();
        Ok(status.clone())
    }

    pub fn validate_installation(&self) -> ApiResult<PathBuf> {
        let executable = foobar::validate_executable(self.managed_executable()).map_err(|_| {
            ApiError::new(
                "backend_uninstalled",
                format!(
                    "Install foobar2000 Portable into {}",
                    self.paths.backend_foobar_dir.display()
                ),
            )
        })?;
        if !self
            .paths
            .backend_foobar_dir
            .join("portable_mode_enabled")
            .is_file()
        {
            return Err(ApiError::new(
                "backend_not_portable",
                format!(
                    "foobar2000 must be installed in Portable mode at {}",
                    self.paths.backend_foobar_dir.display()
                ),
            ));
        }
        if foobar::pe_machine(&executable)? != 0x8664 {
            return Err(ApiError::new(
                "architecture_mismatch",
                "the managed backend must be the x64 foobar2000 build",
            ));
        }
        let version = windows_file_version(&executable)?;
        if version != MANAGED_FOOBAR_VERSION {
            return Err(ApiError::new(
                "backend_version_mismatch",
                format!(
                    "managed foobar2000 {version} is not in the compatibility manifest (expected {MANAGED_FOOBAR_VERSION})"
                ),
            ));
        }
        Ok(executable)
    }

    pub async fn install(
        &self,
        app: &AppHandle,
        confirmed: bool,
    ) -> ApiResult<BackendInstallResult> {
        if !confirmed {
            return Err(ApiError::invalid(
                "managed backend installation requires explicit user confirmation",
            ));
        }
        self.set_state(BackendLifecycle::Installing, None);
        let installer = match download_and_verify_installer(&self.paths.backend_download_dir).await
        {
            Ok(installer) => installer,
            Err(error) => {
                self.mark_degraded(error.to_string());
                return Err(error);
            }
        };

        let installer_for_process = installer.clone();
        let install_dir = self.paths.backend_foobar_dir.clone();
        let status = tauri::async_runtime::spawn_blocking(move || {
            let mut command = Command::new(&installer_for_process);
            command.arg("/S");
            #[cfg(not(windows))]
            command.arg(format!("/D={}", install_dir.display()));
            if let Some(parent) = installer_for_process.parent() {
                command.current_dir(parent);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                // NSIS requires /D to be the final raw argument and permits an
                // unquoted path containing spaces because it consumes the
                // remainder of the command line.
                command.raw_arg(format!("/D={}", install_dir.display()));
                command.creation_flags(CREATE_NO_WINDOW);
            }
            command.spawn().and_then(|mut child| child.wait())
        })
        .await
        .map_err(|error| ApiError::new("installer_failed", error.to_string()))?
        .map_err(|error| ApiError::new("installer_failed", error.to_string()))?;
        if !status.success() {
            let error = ApiError::new(
                "installer_failed",
                format!("official installer exited with {status}"),
            );
            self.mark_degraded(error.to_string());
            return Err(error);
        }

        let executable = self.paths.backend_foobar_dir.join("foobar2000.exe");
        if !executable.is_file() {
            let error = ApiError::new(
                "installer_incomplete",
                format!(
                    "silent installation completed without creating {}",
                    executable.display()
                ),
            );
            self.mark_degraded(error.to_string());
            return Err(error);
        }
        let finish = (|| -> ApiResult<BackendInstallResult> {
            // The official NSIS silent mode installs the program payload into
            // the requested directory. This marker makes the resulting
            // instance self-contained and prevents it from using the user's
            // roaming profile.
            std::fs::write(
                self.paths.backend_foobar_dir.join("portable_mode_enabled"),
                [],
            )?;
            let executable = self.validate_installation()?;
            foobar::install_bridge_at(app, &executable, true)?;
            self.set_state(BackendLifecycle::Stopped, None);
            Ok(BackendInstallResult {
                state: BackendLifecycle::Stopped,
                installer_version: MANAGED_FOOBAR_VERSION.into(),
                installer_verified: true,
                installer_path: installer.to_string_lossy().into_owned(),
                requires_user_action: false,
                message: "私有 foobar2000 与 Phoobarium Bridge 已一键安装完成。".into(),
            })
        })();
        if let Err(error) = &finish {
            self.mark_degraded(error.to_string());
        }
        finish
    }

    pub fn repair(
        self: &Arc<Self>,
        app: &AppHandle,
        session: &SessionDescriptor,
    ) -> ApiResult<BackendRepairResult> {
        let executable = self.validate_installation()?;
        self.stop()?;
        let install = foobar::install_bridge_at(app, &executable, true)?;
        let status = self.start(app, session)?;
        Ok(BackendRepairResult {
            repaired: true,
            bridge_installed: install.installed,
            restarted: true,
            status,
        })
    }

    pub fn open_native_settings(&self) -> ApiResult<()> {
        let executable = self.validate_installation()?;
        Command::new(&executable)
            .arg("/show")
            .current_dir(&self.paths.backend_foobar_dir)
            .spawn()
            .map_err(|error| {
                ApiError::new(
                    "backend_settings_failed",
                    format!("could not show backend settings: {error}"),
                )
            })?;
        Ok(())
    }

    pub fn hide_native_ui(&self) -> ApiResult<()> {
        let executable = self.validate_installation()?;
        let mut command = Command::new(&executable);
        command
            .arg("/hide")
            .current_dir(&self.paths.backend_foobar_dir);
        configure_hidden_gui_command(&mut command);
        let process = command.spawn().map_err(|error| {
            ApiError::new(
                "backend_hide_failed",
                format!("could not hide {}: {error}", executable.display()),
            )
        })?;
        spawn_transient_window_guard(process.id());
        Ok(())
    }

    fn set_state(&self, state: BackendLifecycle, error: Option<String>) {
        let mut status = self.status.write();
        status.state = state;
        status.last_error = error;
        status.since = chrono::Utc::now().to_rfc3339();
    }
}

fn managed_executable(paths: &AppPaths) -> PathBuf {
    paths.backend_foobar_dir.join("foobar2000.exe")
}

async fn download_and_verify_installer(download_dir: &Path) -> ApiResult<PathBuf> {
    std::fs::create_dir_all(download_dir)?;
    let installer = download_dir.join(MANAGED_INSTALLER_FILE);
    if installer.is_file() && verify_installer(&installer).is_ok() {
        return Ok(installer);
    }

    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()
        .map_err(|error| ApiError::new("backend_download_failed", error.to_string()))?;
    let response = client
        .get(MANAGED_INSTALLER_URL)
        .send()
        .await
        .map_err(|error| ApiError::new("backend_download_failed", error.to_string()))?;
    if !response.status().is_success() {
        return Err(ApiError::new(
            "backend_download_failed",
            format!("official server returned HTTP {}", response.status()),
        ));
    }
    let trusted_host = response
        .url()
        .host_str()
        .map(|host| host == "foobar2000.org" || host.ends_with(".foobar2000.org"))
        .unwrap_or(false);
    if !trusted_host {
        return Err(ApiError::new(
            "backend_download_untrusted",
            "the installer download redirected outside foobar2000.org",
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| ApiError::new("backend_download_failed", error.to_string()))?;
    let staging = download_dir.join(format!("{MANAGED_INSTALLER_FILE}.part"));
    tokio::fs::write(&staging, &bytes).await?;
    if let Err(error) = verify_installer(&staging) {
        let _ = tokio::fs::remove_file(&staging).await;
        return Err(error);
    }
    if installer.exists() {
        std::fs::remove_file(&installer)?;
    }
    std::fs::rename(&staging, &installer)?;
    Ok(installer)
}

fn verify_installer(path: &Path) -> ApiResult<()> {
    let bytes = std::fs::read(path)?;
    let actual = hex::encode(Sha256::digest(&bytes));
    if actual != MANAGED_INSTALLER_SHA256 {
        return Err(ApiError::new(
            "backend_hash_mismatch",
            format!(
                "official installer SHA-256 mismatch: expected {MANAGED_INSTALLER_SHA256}, got {actual}"
            ),
        ));
    }
    if foobar::pe_machine(path)? != 0x8664 {
        return Err(ApiError::new(
            "architecture_mismatch",
            "the downloaded installer is not an x64 Windows executable",
        ));
    }
    verify_authenticode(path)?;
    let version = windows_file_version(path)?;
    if version != MANAGED_FOOBAR_VERSION {
        return Err(ApiError::new(
            "backend_version_mismatch",
            format!(
                "downloaded installer reports version {version}; expected {MANAGED_FOOBAR_VERSION}"
            ),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn verify_authenticode(path: &Path) -> ApiResult<()> {
    use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::Security::WinTrust::{
        WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_FILE_INFO,
        WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE,
        WTD_STATEACTION_VERIFY, WTD_UICONTEXT_INSTALL, WTD_UI_NONE,
    };

    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut file_info: WINTRUST_FILE_INFO = unsafe { std::mem::zeroed() };
    file_info.cbStruct = std::mem::size_of::<WINTRUST_FILE_INFO>() as u32;
    file_info.pcwszFilePath = wide.as_ptr();
    file_info.hFile = ptr::null_mut();
    file_info.pgKnownSubject = ptr::null_mut();

    let mut trust_data: WINTRUST_DATA = unsafe { std::mem::zeroed() };
    trust_data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
    trust_data.dwUIChoice = WTD_UI_NONE;
    trust_data.fdwRevocationChecks = WTD_REVOKE_NONE;
    trust_data.dwUnionChoice = WTD_CHOICE_FILE;
    trust_data.Anonymous.pFile = &mut file_info;
    trust_data.dwStateAction = WTD_STATEACTION_VERIFY;
    trust_data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    trust_data.dwUIContext = WTD_UICONTEXT_INSTALL;
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let result = unsafe {
        WinVerifyTrust(
            ptr::null_mut(),
            &mut action,
            &mut trust_data as *mut WINTRUST_DATA as *mut c_void,
        )
    };
    trust_data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe {
        WinVerifyTrust(
            ptr::null_mut(),
            &mut action,
            &mut trust_data as *mut WINTRUST_DATA as *mut c_void,
        );
    }
    if result != 0 {
        return Err(ApiError::new(
            "backend_signature_invalid",
            format!("WinVerifyTrust rejected the installer (0x{result:08X})"),
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn verify_authenticode(_path: &Path) -> ApiResult<()> {
    Err(ApiError::new(
        "unsupported_platform",
        "Authenticode verification is only available on Windows",
    ))
}

#[cfg(windows)]
fn windows_file_version(path: &Path) -> ApiResult<String> {
    use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
    };

    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut ignored = 0_u32;
    let size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut ignored) };
    if size == 0 {
        return Err(ApiError::new(
            "backend_version_invalid",
            format!("{} has no Windows version information", path.display()),
        ));
    }
    let mut data = vec![0_u8; size as usize];
    if unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, size, data.as_mut_ptr().cast::<c_void>()) }
        == 0
    {
        return Err(ApiError::new(
            "backend_version_invalid",
            "GetFileVersionInfoW failed",
        ));
    }
    let root = ['\\' as u16, 0];
    let mut value: *mut c_void = ptr::null_mut();
    let mut value_len = 0_u32;
    if unsafe {
        VerQueryValueW(
            data.as_ptr().cast::<c_void>(),
            root.as_ptr(),
            &mut value,
            &mut value_len,
        )
    } == 0
        || value.is_null()
        || value_len < std::mem::size_of::<VS_FIXEDFILEINFO>() as u32
    {
        return Err(ApiError::new(
            "backend_version_invalid",
            "VerQueryValueW did not return VS_FIXEDFILEINFO",
        ));
    }
    let info = unsafe { &*(value.cast::<VS_FIXEDFILEINFO>()) };
    let major = info.dwFileVersionMS >> 16;
    let minor = info.dwFileVersionMS & 0xffff;
    let patch = info.dwFileVersionLS >> 16;
    let revision = info.dwFileVersionLS & 0xffff;
    if revision == 0 {
        Ok(format!("{major}.{minor}.{patch}"))
    } else {
        Ok(format!("{major}.{minor}.{patch}.{revision}"))
    }
}

#[cfg(not(windows))]
fn windows_file_version(_path: &Path) -> ApiResult<String> {
    Err(ApiError::new(
        "unsupported_platform",
        "Windows file versions are only available on Windows",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_paths() -> AppPaths {
        let root = std::env::temp_dir().join("phoobarium-backend-state-tests");
        AppPaths {
            data_dir: root.join("data"),
            cache_dir: root.join("cache"),
            log_dir: root.join("logs"),
            settings_file: root.join("settings.json"),
            database_file: root.join("library.sqlite3"),
            ledger_file: root.join("data/event-ledger.sqlite3"),
            session_file: root.join("session.json"),
            backend_foobar_dir: root.join("backend"),
            backend_download_dir: root.join("downloads"),
        }
    }

    #[test]
    fn short_handshake_does_not_reset_restart_budget() {
        let manager = BackendManager::new(test_paths());
        {
            let mut status = manager.status.write();
            status.state = BackendLifecycle::Starting;
            status.process_id = Some(42);
            status.owned_process = true;
            status.retry_attempt = 2;
        }

        manager.mark_bridge_connected(true);

        let status = manager.status();
        assert_eq!(status.state, BackendLifecycle::Ready);
        assert_eq!(status.retry_attempt, 2);
    }

    #[test]
    fn stable_connected_backend_recovers_restart_budget() {
        let manager = BackendManager::new(test_paths());
        {
            let mut status = manager.status.write();
            status.state = BackendLifecycle::Ready;
            status.process_id = Some(42);
            status.owned_process = true;
            status.bridge_connected = true;
            status.retry_attempt = 3;
        }

        manager.reset_retry_attempt_after_stable_run();

        assert_eq!(manager.status().retry_attempt, 0);
    }
}
