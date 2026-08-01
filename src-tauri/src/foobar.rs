use crate::{
    error::{ApiError, ApiResult},
    models::{FoobarCandidate, FoobarDiscovery},
    settings::AppSettings,
};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeUiResult {
    pub visible: bool,
    pub process_requested: bool,
    pub executable_path: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInstallResult {
    pub installed: bool,
    pub destination: String,
    pub backup: Option<String>,
    pub restart_required: bool,
}

pub fn discover(settings: &AppSettings) -> FoobarDiscovery {
    let mut raw_candidates: Vec<(PathBuf, &str)> = Vec::new();
    if let Some(path) = settings.foobar_path.clone() {
        raw_candidates.push((path, "configured"));
    }
    if let Some(path) = std::env::var_os("FOOBAR2000_PATH") {
        raw_candidates.push((PathBuf::from(path), "environment"));
    }

    for variable in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(root) = std::env::var_os(variable) {
            let root = PathBuf::from(root);
            raw_candidates.push((root.join("foobar2000").join("foobar2000.exe"), "installed"));
            if variable == "LOCALAPPDATA" {
                raw_candidates.push((
                    root.join("Programs")
                        .join("foobar2000")
                        .join("foobar2000.exe"),
                    "installed",
                ));
            }
        }
    }

    if let Ok(current) = std::env::current_dir() {
        raw_candidates.push((current.join("foobar2000.exe"), "portable"));
        if let Some(parent) = current.parent() {
            raw_candidates.push((parent.join("foobar2000.exe"), "portable"));
            raw_candidates.push((
                parent.join("foobaka").join("foobar2000.exe"),
                "portable_sibling",
            ));
        }
    }

    // Portable Foobaka distributions are commonly installed at a drive root.
    #[cfg(windows)]
    for letter in b'C'..=b'Z' {
        raw_candidates.push((
            PathBuf::from(format!("{}:\\foobaka\\foobar2000.exe", letter as char)),
            "portable_root",
        ));
    }

    let mut seen = HashSet::new();
    let candidates = raw_candidates
        .into_iter()
        .filter_map(|(path, source)| {
            let key = path.to_string_lossy().to_lowercase();
            if !seen.insert(key) {
                return None;
            }
            Some(FoobarCandidate {
                exists: path.is_file(),
                path: path.to_string_lossy().into_owned(),
                source: source.into(),
            })
        })
        .collect::<Vec<_>>();
    let recommended_path = candidates
        .iter()
        .find(|candidate| candidate.exists)
        .map(|candidate| candidate.path.clone());

    FoobarDiscovery {
        configured_path: settings
            .foobar_path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        recommended_path,
        candidates,
    }
}

pub fn validate_executable(path: impl AsRef<Path>) -> ApiResult<PathBuf> {
    let path = path.as_ref();
    if !path.is_file() {
        return Err(ApiError::not_found(format!(
            "foobar2000 executable does not exist: {}",
            path.display()
        )));
    }
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !file_name.eq_ignore_ascii_case("foobar2000.exe") {
        return Err(ApiError::invalid(
            "the configured file must be named foobar2000.exe",
        ));
    }
    path.canonicalize().map_err(Into::into)
}

pub fn resolve_executable(settings: &AppSettings) -> ApiResult<PathBuf> {
    if let Some(path) = settings.foobar_path.as_ref() {
        return validate_executable(path);
    }
    let discovery = discover(settings);
    discovery
        .recommended_path
        .map(PathBuf::from)
        .ok_or_else(|| {
            ApiError::not_found(
                "foobar2000.exe was not found; configure its path in Foobaka settings",
            )
        })
}

pub fn request_native_ui(settings: &AppSettings, visible: bool) -> ApiResult<NativeUiResult> {
    let executable = resolve_executable(settings)?;
    let argument = if visible { "/show" } else { "/hide" };
    let mut command = Command::new(&executable);
    command.arg(argument);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command.spawn().map_err(|error| {
        ApiError::new(
            "foobar_launch_failed",
            format!("could not run {} {argument}: {error}", executable.display()),
        )
    })?;
    tracing::info!(
        executable = %executable.display(),
        visible,
        "requested foobar2000 native UI state"
    );
    Ok(NativeUiResult {
        visible,
        process_requested: true,
        executable_path: executable.to_string_lossy().into_owned(),
    })
}

pub fn install_bridge_component(
    app: &AppHandle,
    settings: &AppSettings,
    confirmed: bool,
) -> ApiResult<BridgeInstallResult> {
    if !confirmed {
        return Err(ApiError::invalid(
            "bridge installation requires explicit user confirmation",
        ));
    }

    let executable = resolve_executable(settings)?;
    install_bridge_at(app, &executable, confirmed)
}

pub fn install_bridge_at(
    app: &AppHandle,
    executable: &Path,
    confirmed: bool,
) -> ApiResult<BridgeInstallResult> {
    if !confirmed {
        return Err(ApiError::invalid(
            "bridge installation requires explicit user confirmation",
        ));
    }
    let executable = validate_executable(executable)?;
    if pe_machine(&executable)? != 0x8664 {
        return Err(ApiError::new(
            "architecture_mismatch",
            "Foobaka Next currently ships an x64 bridge and requires x64 foobar2000",
        ));
    }

    let source = resolve_bundled_bridge(app)?;
    if pe_machine(&source)? != 0x8664 {
        return Err(ApiError::new(
            "invalid_bundle",
            "the bundled bridge is not an x64 Windows component",
        ));
    }

    let destination = bridge_component_destination(&executable)?;
    let component_dir = destination
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no parent directory"))?;
    fs::create_dir_all(&component_dir)?;
    let staging = component_dir.join("foo_foobaka_bridge.dll.new");
    fs::copy(&source, &staging)?;
    if fs::metadata(&staging)?.len() == 0 {
        let _ = fs::remove_file(&staging);
        return Err(ApiError::new(
            "invalid_bundle",
            "the staged bridge component is empty",
        ));
    }

    let backup = if destination.exists() {
        let stamp = chrono::Utc::now().format("%Y%m%d%H%M%S");
        let backup = component_dir.join(format!("foo_foobaka_bridge.dll.bak.{stamp}"));
        fs::rename(&destination, &backup)?;
        Some(backup)
    } else {
        None
    };

    if let Err(error) = fs::rename(&staging, &destination) {
        if let Some(backup_path) = backup.as_ref() {
            let _ = fs::rename(backup_path, &destination);
        }
        let _ = fs::remove_file(&staging);
        return Err(error.into());
    }

    tracing::info!(
        source = %source.display(),
        destination = %destination.display(),
        "installed foobar2000 bridge component"
    );
    Ok(BridgeInstallResult {
        installed: true,
        destination: destination.to_string_lossy().into_owned(),
        backup: backup.map(|path| path.to_string_lossy().into_owned()),
        restart_required: true,
    })
}

pub fn ensure_managed_bridge_at(
    app: &AppHandle,
    executable: &Path,
) -> ApiResult<Option<BridgeInstallResult>> {
    let executable = validate_executable(executable)?;
    let source = resolve_bundled_bridge(app)?;
    let destination = bridge_component_destination(&executable)?;
    if destination.is_file()
        && fs::metadata(&source)?.len() == fs::metadata(&destination)?.len()
        && fs::read(&source)? == fs::read(&destination)?
    {
        return Ok(None);
    }

    tracing::info!(
        source = %source.display(),
        destination = %destination.display(),
        "managed Bridge differs from the bundled component; upgrading before backend start"
    );
    install_bridge_at(app, &executable, true).map(Some)
}

pub fn bridge_component_destination(executable: &Path) -> ApiResult<PathBuf> {
    let executable = validate_executable(executable)?;
    let foobar_root = executable
        .parent()
        .ok_or_else(|| ApiError::invalid("foobar2000 path has no parent directory"))?;
    let profile_root = if foobar_root.join("portable_mode_enabled").is_file() {
        let modern_profile = foobar_root.join("profile");
        if modern_profile.join("config.sqlite").is_file() {
            modern_profile
        } else if foobar_root.join("config.sqlite").is_file() {
            // In-place upgrades of older portable installs can keep the
            // active profile at the executable root.
            foobar_root.to_path_buf()
        } else {
            modern_profile
        }
    } else {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| foobar_root.to_path_buf())
            .join("foobar2000-v2")
    };
    Ok(profile_root
        .join("user-components-x64")
        .join("foo_foobaka_bridge")
        .join("foo_foobaka_bridge.dll"))
}

pub fn restore_bridge_component(install: &BridgeInstallResult) -> ApiResult<()> {
    let destination = PathBuf::from(&install.destination);
    if let Some(backup) = install.backup.as_ref().map(PathBuf::from) {
        if destination.exists() {
            fs::remove_file(&destination)?;
        }
        fs::rename(&backup, &destination)?;
        tracing::info!(
            destination = %destination.display(),
            backup = %backup.display(),
            "restored legacy foobar2000 Bridge component"
        );
    } else if destination.exists() {
        fs::remove_file(&destination)?;
        tracing::info!(
            destination = %destination.display(),
            "removed temporary legacy foobar2000 Bridge component"
        );
    }
    Ok(())
}

fn resolve_bundled_bridge(app: &AppHandle) -> ApiResult<PathBuf> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|error| ApiError::new("resource_error", error.to_string()))?;
    let packaged_resource = resource_dir
        .join("resources")
        .join("bridge")
        .join("foo_foobaka_bridge.dll");
    let packaged_flat = resource_dir.join("bridge").join("foo_foobaka_bridge.dll");
    let development_resource = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("bridge")
        .join("foo_foobaka_bridge.dll");
    // Tauri's target/debug resource copy is only refreshed when the Rust app is
    // rebuilt. Bridge-only rebuilds can therefore leave a live dev session one
    // DLL behind even though src-tauri/resources already contains the fix. In
    // debug builds prefer the source resource; packaged builds still resolve
    // only their signed bundle first.
    #[cfg(debug_assertions)]
    let candidates = [development_resource, packaged_resource, packaged_flat];
    #[cfg(not(debug_assertions))]
    let candidates = [packaged_resource, packaged_flat, development_resource];
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| ApiError::not_found("bundled foo_foobaka_bridge.dll was not found"))
}

pub(crate) fn pe_machine(path: &Path) -> ApiResult<u16> {
    let mut file = fs::File::open(path)?;
    let mut dos_header = [0_u8; 64];
    file.read_exact(&mut dos_header)?;
    if &dos_header[0..2] != b"MZ" {
        return Err(ApiError::invalid(format!(
            "{} is not a Windows PE executable",
            path.display()
        )));
    }
    let pe_offset = u32::from_le_bytes(
        dos_header[0x3c..0x40]
            .try_into()
            .expect("DOS header slice has a fixed length"),
    ) as u64;
    file.seek(SeekFrom::Start(pe_offset))?;
    let mut pe_header = [0_u8; 6];
    file.read_exact(&mut pe_header)?;
    if &pe_header[0..4] != b"PE\0\0" {
        return Err(ApiError::invalid(format!(
            "{} has an invalid PE signature",
            path.display()
        )));
    }
    Ok(u16::from_le_bytes([pe_header[4], pe_header[5]]))
}
