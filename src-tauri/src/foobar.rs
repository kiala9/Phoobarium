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

    // Portable Phoobarium distributions are commonly installed at a drive root.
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
                "foobar2000.exe was not found; configure its path in Phoobarium settings",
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
            "Phoobarium currently ships an x64 bridge and requires x64 foobar2000",
        ));
    }

    let source = resolve_bundled_bridge(app)?;
    if pe_machine(&source)? != 0x8664 {
        return Err(ApiError::new(
            "invalid_bundle",
            "the bundled bridge is not an x64 Windows component",
        ));
    }
    validate_bridge_binary_identity(&source)?;

    let destination = bridge_component_destination(&executable)?;
    let component_dir = destination
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no parent directory"))?;
    fs::create_dir_all(&component_dir)?;
    let staging = component_dir.join("foo_phoobarium_bridge.dll.new");
    fs::copy(&source, &staging)?;
    if fs::metadata(&staging)?.len() == 0 {
        let _ = fs::remove_file(&staging);
        return Err(ApiError::new(
            "invalid_bundle",
            "the staged bridge component is empty",
        ));
    }
    if let Err(error) = validate_bridge_binary_identity(&staging) {
        let _ = fs::remove_file(&staging);
        return Err(error);
    }

    let backup = if destination.exists() {
        let backup_root = bridge_backup_root(&destination)?;
        fs::create_dir_all(&backup_root)?;
        let backup = unique_backup_path(&backup_root, "foo_phoobarium_bridge.dll.bak");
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
    retire_legacy_managed_bridge_artifacts(&executable)?;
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

fn retire_legacy_managed_bridge_artifacts(executable: &Path) -> ApiResult<()> {
    let destination = bridge_component_destination(executable)?;
    retire_legacy_bridge_artifacts_at(&destination)
}

fn retire_legacy_bridge_artifacts_at(destination: &Path) -> ApiResult<()> {
    let component_dir = destination
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no component directory"))?;
    let components_root = component_dir
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no components root"))?;
    let backup_root = bridge_backup_root(destination)?;
    let legacy_component = components_root.join("foo_foobaka_bridge");
    let mut artifacts = Vec::new();

    if legacy_component.exists() {
        artifacts.push(legacy_component);
    }
    if component_dir.is_dir() {
        for entry in fs::read_dir(component_dir)? {
            let entry = entry?;
            let name = entry.file_name();
            if name
                .to_string_lossy()
                .starts_with("foo_phoobarium_bridge.dll.bak.")
            {
                artifacts.push(entry.path());
            }
        }
    }

    if artifacts.is_empty() {
        return Ok(());
    }

    fs::create_dir_all(&backup_root)?;
    for artifact in artifacts {
        let name = artifact
            .file_name()
            .ok_or_else(|| ApiError::invalid("legacy Bridge artifact has no file name"))?
            .to_string_lossy();
        let backup = unique_backup_path(&backup_root, &format!("{name}.retired"));
        fs::rename(&artifact, &backup)?;
        tracing::info!(
            artifact = %artifact.display(),
            backup = %backup.display(),
            "retired legacy Bridge artifact outside foobar2000 component scan path"
        );
    }
    Ok(())
}

fn bridge_backup_root(destination: &Path) -> ApiResult<PathBuf> {
    let component_dir = destination
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no component directory"))?;
    let components_root = component_dir
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no components root"))?;
    let profile_root = components_root
        .parent()
        .ok_or_else(|| ApiError::invalid("Bridge destination has no profile root"))?;
    Ok(profile_root.join("phoobarium-component-backups"))
}

fn unique_backup_path(root: &Path, stem: &str) -> PathBuf {
    let stamp = chrono::Utc::now().timestamp_millis();
    let mut candidate = root.join(format!("{stem}.{stamp}"));
    let mut suffix = 0_u32;
    while candidate.exists() {
        suffix += 1;
        candidate = root.join(format!("{stem}.{stamp}.{suffix}"));
    }
    candidate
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
        .join("foo_phoobarium_bridge")
        .join("foo_phoobarium_bridge.dll"))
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
        .join("foo_phoobarium_bridge.dll");
    let packaged_flat = resource_dir
        .join("bridge")
        .join("foo_phoobarium_bridge.dll");
    #[cfg(debug_assertions)]
    let development_resource = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("bridge")
        .join("foo_phoobarium_bridge.dll");
    // Tauri's target/debug resource copy is only refreshed when the Rust app is
    // rebuilt. Bridge-only rebuilds can therefore leave a live dev session one
    // DLL behind even though src-tauri/resources already contains the fix. In
    // debug builds prefer the source resource. Release builds must never fall
    // back to a developer checkout because that can hide a missing/stale bundle.
    #[cfg(debug_assertions)]
    let candidates = [development_resource, packaged_resource, packaged_flat];
    #[cfg(not(debug_assertions))]
    let candidates = [packaged_resource, packaged_flat];
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| ApiError::not_found("bundled foo_phoobarium_bridge.dll was not found"))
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

fn validate_bridge_binary_identity(path: &Path) -> ApiResult<()> {
    const REQUIRED_MARKERS: &[&str] = &[
        "foo_phoobarium_bridge.dll",
        "Phoobarium Bridge",
        "PHOOBARIUM_BACKEND_INSTANCE_ID",
    ];
    const FORBIDDEN_MARKERS: &[&str] = &["foo_foobaka_bridge.dll", "FOOBAKA_BACKEND_INSTANCE_ID"];

    let bytes = fs::read(path)?;
    for marker in REQUIRED_MARKERS {
        if !contains_binary_marker(&bytes, marker) {
            return Err(ApiError::new(
                "invalid_bundle",
                format!(
                    "the bundled Bridge is missing required identity marker {marker}: {}",
                    path.display()
                ),
            ));
        }
    }
    for marker in FORBIDDEN_MARKERS {
        if contains_binary_marker(&bytes, marker) {
            return Err(ApiError::new(
                "invalid_bundle",
                format!(
                    "the bundled Bridge still contains legacy runtime marker {marker}: {}",
                    path.display()
                ),
            ));
        }
    }
    Ok(())
}

fn contains_binary_marker(bytes: &[u8], marker: &str) -> bool {
    let ascii = marker.as_bytes();
    if bytes.windows(ascii.len()).any(|window| window == ascii) {
        return true;
    }
    let utf16 = marker
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();
    bytes
        .windows(utf16.len())
        .any(|window| window == utf16.as_slice())
}

#[cfg(test)]
mod bridge_identity_tests {
    use super::{contains_binary_marker, retire_legacy_bridge_artifacts_at};
    use std::fs;

    #[test]
    fn binary_marker_accepts_ascii_and_utf16le() {
        assert!(contains_binary_marker(
            b"prefix foo_phoobarium_bridge.dll suffix",
            "foo_phoobarium_bridge.dll"
        ));
        let utf16 = "Phoobarium Bridge"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        assert!(contains_binary_marker(&utf16, "Phoobarium Bridge"));
        assert!(!contains_binary_marker(&utf16, "Foobaka Bridge"));
    }

    #[test]
    fn legacy_components_and_scanned_backups_are_retired_outside_scan_root() {
        let root = std::env::temp_dir().join(format!(
            "phoobarium-bridge-retirement-{}",
            uuid::Uuid::new_v4()
        ));
        let profile = root.join("profile");
        let components = profile.join("user-components-x64");
        let component_dir = components.join("foo_phoobarium_bridge");
        let destination = component_dir.join("foo_phoobarium_bridge.dll");
        let legacy_dir = components.join("foo_foobaka_bridge");
        let scanned_backup = component_dir.join("foo_phoobarium_bridge.dll.bak.123");
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::create_dir_all(&component_dir).unwrap();
        fs::write(legacy_dir.join("foo_foobaka_bridge.dll"), b"legacy").unwrap();
        fs::write(&destination, b"current").unwrap();
        fs::write(&scanned_backup, b"backup").unwrap();

        retire_legacy_bridge_artifacts_at(&destination).unwrap();

        assert!(!legacy_dir.exists());
        assert!(!scanned_backup.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"current");
        let backup_root = profile.join("phoobarium-component-backups");
        let backup_names = fs::read_dir(&backup_root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(backup_names.len(), 2);
        assert!(backup_names
            .iter()
            .any(|name| name.starts_with("foo_foobaka_bridge.retired.")));
        assert!(backup_names
            .iter()
            .any(|name| name.starts_with("foo_phoobarium_bridge.dll.bak.123.retired.")));

        fs::remove_dir_all(root).unwrap();
    }
}
