use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use thiserror::Error;

/// The built-in foobar2000 equalizer has exactly 18 bands.
///
/// Evidence: the official `foo_dsp_eq` source declares `N_BANDS=18` and its
/// `.feq` loader fills exactly that array:
/// <https://www.foobar2000.org/sources/foo_dsp_eq.zip>
pub const FOOBAR_EQ_BAND_COUNT: usize = 18;

/// The official loader rejects values below -20 dB.
pub const FOOBAR_EQ_MIN_DB: i8 = -20;

/// The official loader rejects values above +20 dB.
pub const FOOBAR_EQ_MAX_DB: i8 = 20;

static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqualizerPreset {
    pub name: String,
    pub bands: [i8; FOOBAR_EQ_BAND_COUNT],
    /// Provenance only. Imported presets keep the source `.feq` path here;
    /// playback never reads the source again.
    pub source: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EqualizerImportReport {
    pub presets: Vec<EqualizerPreset>,
    pub imported_count: usize,
    pub unchanged_count: usize,
    pub target_updated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum FeqParseError {
    #[error("expected exactly {expected} equalizer values, found {actual}")]
    BandCount { expected: usize, actual: usize },
    #[error("line {line} is empty")]
    EmptyValue { line: usize },
    #[error("line {line} is not a number: {value:?}")]
    InvalidNumber { line: usize, value: String },
    #[error("line {line} is not finite: {value:?}")]
    NonFinite { line: usize, value: String },
    #[error("line {line} is not an integer: {value:?}")]
    NonInteger { line: usize, value: String },
    #[error("line {line} is outside foobar2000's {minimum}..={maximum} dB range: {value:?}")]
    OutOfRange {
        line: usize,
        value: String,
        minimum: i8,
        maximum: i8,
    },
}

#[derive(Debug, Error)]
pub enum EqualizerPresetError {
    #[error("could not {operation} {path}: {cause}")]
    Io {
        operation: &'static str,
        path: PathBuf,
        #[source]
        cause: io::Error,
    },
    #[error("invalid foobar2000 equalizer preset {path}: {cause}")]
    InvalidFeq {
        path: PathBuf,
        #[source]
        cause: FeqParseError,
    },
    #[error("could not decode preset library {path}: {cause}")]
    InvalidJson {
        path: PathBuf,
        #[source]
        cause: serde_json::Error,
    },
    #[error("invalid preset library {path}: {reason}")]
    InvalidLibrary { path: PathBuf, reason: String },
    #[error("invalid import timestamp {value:?}: {cause}")]
    InvalidTimestamp {
        value: String,
        #[source]
        cause: chrono::ParseError,
    },
    #[error("target {target} is inside read-only source directory {source_directory}")]
    TargetInsideSource {
        source_directory: PathBuf,
        target: PathBuf,
    },
    #[error("target path has no file name: {0}")]
    TargetPathInvalid(PathBuf),
    #[error("could not encode preset library for {path}: {cause}")]
    Serialization {
        path: PathBuf,
        #[source]
        cause: serde_json::Error,
    },
}

pub type EqualizerPresetResult<T> = Result<T, EqualizerPresetError>;

/// Parse the strict legacy `.feq` interchange format.
///
/// A single terminal newline and an optional UTF-8 BOM are accepted. Every
/// logical line must otherwise contain one finite, integer-valued number.
pub fn parse_feq(input: &str) -> Result<[i8; FOOBAR_EQ_BAND_COUNT], FeqParseError> {
    let input = input.strip_prefix('\u{feff}').unwrap_or(input);
    let lines = input.lines().collect::<Vec<_>>();
    if lines.len() != FOOBAR_EQ_BAND_COUNT {
        return Err(FeqParseError::BandCount {
            expected: FOOBAR_EQ_BAND_COUNT,
            actual: lines.len(),
        });
    }

    let mut bands = [0_i8; FOOBAR_EQ_BAND_COUNT];
    for (index, line) in lines.into_iter().enumerate() {
        let line_number = index + 1;
        let value = line.trim();
        if value.is_empty() {
            return Err(FeqParseError::EmptyValue { line: line_number });
        }
        let parsed = value
            .parse::<f64>()
            .map_err(|_| FeqParseError::InvalidNumber {
                line: line_number,
                value: value.to_owned(),
            })?;
        if !parsed.is_finite() {
            return Err(FeqParseError::NonFinite {
                line: line_number,
                value: value.to_owned(),
            });
        }
        if parsed.fract() != 0.0 {
            return Err(FeqParseError::NonInteger {
                line: line_number,
                value: value.to_owned(),
            });
        }
        if parsed < f64::from(FOOBAR_EQ_MIN_DB) || parsed > f64::from(FOOBAR_EQ_MAX_DB) {
            return Err(FeqParseError::OutOfRange {
                line: line_number,
                value: value.to_owned(),
                minimum: FOOBAR_EQ_MIN_DB,
                maximum: FOOBAR_EQ_MAX_DB,
            });
        }
        bands[index] = parsed as i8;
    }
    Ok(bands)
}

pub fn parse_feq_file(path: &Path) -> EqualizerPresetResult<[i8; FOOBAR_EQ_BAND_COUNT]> {
    let input = fs::read_to_string(path).map_err(|cause| EqualizerPresetError::Io {
        operation: "read",
        path: path.to_path_buf(),
        cause,
    })?;
    parse_feq(&input).map_err(|cause| EqualizerPresetError::InvalidFeq {
        path: path.to_path_buf(),
        cause,
    })
}

/// Load and validate a local JSON preset library. A missing target is an empty
/// library; malformed or invariant-breaking data fails closed.
pub fn load_preset_library(path: &Path) -> EqualizerPresetResult<Vec<EqualizerPreset>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(cause) if cause.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(cause) => {
            return Err(EqualizerPresetError::Io {
                operation: "read",
                path: path.to_path_buf(),
                cause,
            })
        }
    };
    let presets = serde_json::from_slice::<Vec<EqualizerPreset>>(&bytes).map_err(|cause| {
        EqualizerPresetError::InvalidJson {
            path: path.to_path_buf(),
            cause,
        }
    })?;
    validate_library(path, &presets)?;
    Ok(presets)
}

/// Atomically replace the caller-selected target with a validated JSON array.
/// The temporary file is created in the target directory so the final rename
/// cannot cross filesystems. On Windows, an existing destination is swapped
/// with `ReplaceFileW` instead of being deleted first.
pub fn save_preset_library_atomic(
    path: &Path,
    presets: &[EqualizerPreset],
) -> EqualizerPresetResult<()> {
    validate_library(path, presets)?;
    let parent = target_parent(path)?;
    fs::create_dir_all(parent).map_err(|cause| EqualizerPresetError::Io {
        operation: "create target directory for",
        path: path.to_path_buf(),
        cause,
    })?;

    let mut encoded = serde_json::to_vec_pretty(presets).map_err(|cause| {
        EqualizerPresetError::Serialization {
            path: path.to_path_buf(),
            cause,
        }
    })?;
    encoded.push(b'\n');

    let (temporary_path, mut temporary_file) = create_temporary_file(path)?;
    let mut temporary_guard = TemporaryFileGuard::new(temporary_path.clone());
    temporary_file
        .write_all(&encoded)
        .and_then(|_| temporary_file.sync_all())
        .map_err(|cause| EqualizerPresetError::Io {
            operation: "write temporary preset library for",
            path: path.to_path_buf(),
            cause,
        })?;
    drop(temporary_file);

    replace_atomically(&temporary_path, path).map_err(|cause| EqualizerPresetError::Io {
        operation: "atomically replace",
        path: path.to_path_buf(),
        cause,
    })?;
    temporary_guard.committed = true;
    Ok(())
}

/// Import every direct child with a case-insensitive `.feq` extension from a
/// legacy directory. The source is opened read-only and the caller chooses the
/// independent JSON target.
pub fn import_legacy_feq_directory(
    source_directory: &Path,
    target_file: &Path,
) -> EqualizerPresetResult<EqualizerImportReport> {
    import_legacy_feq_directory_at(source_directory, target_file, &Utc::now().to_rfc3339())
}

/// Timestamp-injected variant used by migration orchestration and deterministic
/// tests. `imported_at` must be RFC 3339.
pub fn import_legacy_feq_directory_at(
    source_directory: &Path,
    target_file: &Path,
    imported_at: &str,
) -> EqualizerPresetResult<EqualizerImportReport> {
    DateTime::parse_from_rfc3339(imported_at).map_err(|cause| {
        EqualizerPresetError::InvalidTimestamp {
            value: imported_at.to_owned(),
            cause,
        }
    })?;
    ensure_target_outside_source(source_directory, target_file)?;

    // Parse the complete source batch before touching the destination. One bad
    // preset aborts the import and leaves the previous JSON intact.
    let candidates = read_legacy_candidates(source_directory)?;
    let target_existed = target_file.exists();
    let mut presets = load_preset_library(target_file)?;
    let mut imported_count = 0;
    let mut unchanged_count = 0;

    for candidate in candidates {
        match merge_preset(
            &mut presets,
            &candidate.name,
            candidate.bands,
            candidate.source,
            imported_at,
        ) {
            MergeOutcome::Imported => imported_count += 1,
            MergeOutcome::Unchanged => unchanged_count += 1,
        }
    }

    let target_updated = imported_count > 0 || !target_existed;
    if target_updated {
        save_preset_library_atomic(target_file, &presets)?;
    }

    Ok(EqualizerImportReport {
        presets,
        imported_count,
        unchanged_count,
        target_updated,
    })
}

#[derive(Debug)]
struct LegacyCandidate {
    name: String,
    bands: [i8; FOOBAR_EQ_BAND_COUNT],
    source: String,
}

fn read_legacy_candidates(source_directory: &Path) -> EqualizerPresetResult<Vec<LegacyCandidate>> {
    let entries = fs::read_dir(source_directory).map_err(|cause| EqualizerPresetError::Io {
        operation: "enumerate",
        path: source_directory.to_path_buf(),
        cause,
    })?;
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|cause| EqualizerPresetError::Io {
            operation: "enumerate",
            path: source_directory.to_path_buf(),
            cause,
        })?;
        let file_type = entry
            .file_type()
            .map_err(|cause| EqualizerPresetError::Io {
                operation: "inspect",
                path: entry.path(),
                cause,
            })?;
        if file_type.is_file() && has_feq_extension(&entry.path()) {
            paths.push(entry.path());
        }
    }
    paths.sort_by(|left, right| {
        let left_name = left
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let right_name = right
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        normalized_name(&left_name)
            .cmp(&normalized_name(&right_name))
            .then_with(|| left_name.cmp(&right_name))
    });

    paths
        .into_iter()
        .map(|path| {
            let name = path
                .file_stem()
                .map(|value| value.to_string_lossy().trim().to_owned())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| EqualizerPresetError::InvalidLibrary {
                    path: path.clone(),
                    reason: "preset file name has no usable stem".to_owned(),
                })?;
            let bands = parse_feq_file(&path)?;
            Ok(LegacyCandidate {
                name,
                bands,
                source: path.to_string_lossy().into_owned(),
            })
        })
        .collect()
}

fn has_feq_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case("feq"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MergeOutcome {
    Imported,
    Unchanged,
}

fn merge_preset(
    presets: &mut Vec<EqualizerPreset>,
    requested_name: &str,
    bands: [i8; FOOBAR_EQ_BAND_COUNT],
    source: String,
    imported_at: &str,
) -> MergeOutcome {
    let requested_name = requested_name.trim();

    // Search the whole suffix family first. This preserves idempotence even if
    // an earlier suffixed entry was removed and left a numbering gap.
    let mut same_value_match = None;
    let mut occupied_suffixes = HashSet::new();
    for preset in presets.iter() {
        if let Some(suffix) = suffix_in_family(&preset.name, requested_name) {
            occupied_suffixes.insert(suffix);
            if preset.bands == bands
                && same_value_match
                    .map(|existing_suffix| suffix < existing_suffix)
                    .unwrap_or(true)
            {
                same_value_match = Some(suffix);
            }
        }
    }
    if same_value_match.is_some() {
        return MergeOutcome::Unchanged;
    }

    let suffix = (1_usize..)
        .find(|candidate| !occupied_suffixes.contains(candidate))
        .expect("an unbounded suffix sequence always has a free value");
    let name = if suffix == 1 {
        requested_name.to_owned()
    } else {
        format!("{requested_name} ({suffix})")
    };
    presets.push(EqualizerPreset {
        name,
        bands,
        source,
        created_at: imported_at.to_owned(),
        updated_at: imported_at.to_owned(),
    });
    MergeOutcome::Imported
}

fn suffix_in_family(candidate: &str, requested_name: &str) -> Option<usize> {
    let candidate = normalized_name(candidate);
    let requested = normalized_name(requested_name);
    if candidate == requested {
        return Some(1);
    }
    let prefix = format!("{requested} (");
    let suffix = candidate.strip_prefix(&prefix)?.strip_suffix(')')?;
    let suffix = suffix.parse::<usize>().ok()?;
    (suffix >= 2).then_some(suffix)
}

fn normalized_name(name: &str) -> String {
    name.to_lowercase()
}

fn validate_library(path: &Path, presets: &[EqualizerPreset]) -> EqualizerPresetResult<()> {
    let mut names = HashSet::with_capacity(presets.len());
    for (index, preset) in presets.iter().enumerate() {
        if preset.name.is_empty() || preset.name.trim() != preset.name {
            return Err(invalid_library(
                path,
                format!("preset {index} has an empty or untrimmed name"),
            ));
        }
        if !names.insert(normalized_name(&preset.name)) {
            return Err(invalid_library(
                path,
                format!(
                    "preset {index} duplicates a case-insensitive name: {:?}",
                    preset.name
                ),
            ));
        }
        if preset.source.trim().is_empty() {
            return Err(invalid_library(
                path,
                format!("preset {index} has an empty source"),
            ));
        }
        for (band_index, band) in preset.bands.iter().enumerate() {
            if !(FOOBAR_EQ_MIN_DB..=FOOBAR_EQ_MAX_DB).contains(band) {
                return Err(invalid_library(
                    path,
                    format!(
                        "preset {index} band {band_index} is outside {}..={}: {band}",
                        FOOBAR_EQ_MIN_DB, FOOBAR_EQ_MAX_DB
                    ),
                ));
            }
        }
        let created_at = DateTime::parse_from_rfc3339(&preset.created_at).map_err(|error| {
            invalid_library(
                path,
                format!("preset {index} has invalid createdAt: {error}"),
            )
        })?;
        let updated_at = DateTime::parse_from_rfc3339(&preset.updated_at).map_err(|error| {
            invalid_library(
                path,
                format!("preset {index} has invalid updatedAt: {error}"),
            )
        })?;
        if updated_at < created_at {
            return Err(invalid_library(
                path,
                format!("preset {index} has updatedAt before createdAt"),
            ));
        }
    }
    Ok(())
}

fn invalid_library(path: &Path, reason: String) -> EqualizerPresetError {
    EqualizerPresetError::InvalidLibrary {
        path: path.to_path_buf(),
        reason,
    }
}

fn target_parent(path: &Path) -> EqualizerPresetResult<&Path> {
    if path.file_name().is_none() {
        return Err(EqualizerPresetError::TargetPathInvalid(path.to_path_buf()));
    }
    Ok(path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new(".")))
}

fn create_temporary_file(path: &Path) -> EqualizerPresetResult<(PathBuf, File)> {
    let parent = target_parent(path)?;
    let file_name = path
        .file_name()
        .expect("target_parent verifies a file name")
        .to_string_lossy();
    for _ in 0..100 {
        let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temporary_path = parent.join(format!(
            ".{file_name}.{}.{}.tmp",
            std::process::id(),
            sequence
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary_path)
        {
            Ok(file) => return Ok((temporary_path, file)),
            Err(cause) if cause.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(cause) => {
                return Err(EqualizerPresetError::Io {
                    operation: "create temporary preset library for",
                    path: path.to_path_buf(),
                    cause,
                })
            }
        }
    }
    Err(EqualizerPresetError::Io {
        operation: "create unique temporary preset library for",
        path: path.to_path_buf(),
        cause: io::Error::new(
            io::ErrorKind::AlreadyExists,
            "could not allocate a unique temporary file name",
        ),
    })
}

struct TemporaryFileGuard {
    path: PathBuf,
    committed: bool,
}

impl TemporaryFileGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }
}

impl Drop for TemporaryFileGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(not(windows))]
fn replace_atomically(temporary_path: &Path, target_path: &Path) -> io::Result<()> {
    fs::rename(temporary_path, target_path)
}

#[cfg(windows)]
fn replace_atomically(temporary_path: &Path, target_path: &Path) -> io::Result<()> {
    if !target_path.exists() {
        match fs::rename(temporary_path, target_path) {
            Ok(()) => return Ok(()),
            Err(cause) if !target_path.exists() => return Err(cause),
            Err(_) => {
                // The destination appeared between the existence check and the
                // rename. Fall through to an atomic replacement.
            }
        }
    }
    replace_existing_file_windows(temporary_path, target_path)
}

#[cfg(windows)]
fn replace_existing_file_windows(temporary_path: &Path, target_path: &Path) -> io::Result<()> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

    let target = target_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let replacement = temporary_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let replaced = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            replacement.as_ptr(),
            ptr::null(),
            0,
            ptr::null(),
            ptr::null(),
        )
    };
    if replaced == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn ensure_target_outside_source(
    source_directory: &Path,
    target_file: &Path,
) -> EqualizerPresetResult<()> {
    let source = fs::canonicalize(source_directory).map_err(|cause| EqualizerPresetError::Io {
        operation: "resolve",
        path: source_directory.to_path_buf(),
        cause,
    })?;
    let target =
        resolve_with_missing_tail(target_file).map_err(|cause| EqualizerPresetError::Io {
            operation: "resolve",
            path: target_file.to_path_buf(),
            cause,
        })?;
    if target.starts_with(&source) {
        return Err(EqualizerPresetError::TargetInsideSource {
            source_directory: source,
            target,
        });
    }
    Ok(())
}

fn resolve_with_missing_tail(path: &Path) -> io::Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut cursor = absolute.as_path();
    let mut missing = Vec::<OsString>::new();
    while !cursor.exists() {
        let file_name = cursor.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "path has no existing ancestor")
        })?;
        missing.push(file_name.to_os_string());
        cursor = cursor.parent().unwrap_or_else(|| Path::new("."));
    }
    let mut resolved = fs::canonicalize(cursor)?;
    for component in missing.into_iter().rev() {
        resolved.push(component);
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::time::{SystemTime, UNIX_EPOCH};

    const T0: &str = "2026-08-08T00:00:00Z";
    const T1: &str = "2026-08-08T01:00:00Z";

    #[test]
    fn parses_exactly_eighteen_finite_integer_values() {
        let input = (-9..=8)
            .map(|value| value.to_string())
            .collect::<Vec<_>>()
            .join("\r\n")
            + "\r\n";
        assert_eq!(parse_feq(&input).unwrap()[0], -9);
        assert_eq!(parse_feq(&input).unwrap()[17], 8);

        let too_short = std::iter::repeat_n("0", 17).collect::<Vec<_>>().join("\n");
        assert!(matches!(
            parse_feq(&too_short),
            Err(FeqParseError::BandCount { actual: 17, .. })
        ));
        let too_long = std::iter::repeat_n("0", 19).collect::<Vec<_>>().join("\n");
        assert!(matches!(
            parse_feq(&too_long),
            Err(FeqParseError::BandCount { actual: 19, .. })
        ));

        let mut values = vec!["0"; FOOBAR_EQ_BAND_COUNT];
        values[4] = "NaN";
        assert!(matches!(
            parse_feq(&values.join("\n")),
            Err(FeqParseError::NonFinite { line: 5, .. })
        ));
        values[4] = "1.5";
        assert!(matches!(
            parse_feq(&values.join("\n")),
            Err(FeqParseError::NonInteger { line: 5, .. })
        ));
    }

    #[test]
    fn enforces_foobar_range_and_accepts_both_boundaries() {
        let mut values = [0_i8; FOOBAR_EQ_BAND_COUNT];
        values[0] = FOOBAR_EQ_MIN_DB;
        values[17] = FOOBAR_EQ_MAX_DB;
        let input = feq_text(values);
        assert_eq!(parse_feq(&input).unwrap(), values);

        let mut below = vec!["0"; FOOBAR_EQ_BAND_COUNT];
        below[0] = "-21";
        assert!(matches!(
            parse_feq(&below.join("\n")),
            Err(FeqParseError::OutOfRange { line: 1, .. })
        ));
        let mut above = vec!["0"; FOOBAR_EQ_BAND_COUNT];
        above[17] = "21";
        assert!(matches!(
            parse_feq(&above.join("\n")),
            Err(FeqParseError::OutOfRange { line: 18, .. })
        ));
    }

    #[test]
    fn case_insensitive_same_value_import_is_idempotent() {
        let bands = [3_i8; FOOBAR_EQ_BAND_COUNT];
        let mut presets = vec![preset("Rock", bands, "first.feq", T0)];
        let before = presets.clone();
        assert_eq!(
            merge_preset(&mut presets, "rOcK", bands, "second.feq".into(), T1),
            MergeOutcome::Unchanged
        );
        assert_eq!(presets, before);
    }

    #[test]
    fn conflicting_names_receive_stable_suffixes() {
        let first = [1_i8; FOOBAR_EQ_BAND_COUNT];
        let second = [2_i8; FOOBAR_EQ_BAND_COUNT];
        let third = [3_i8; FOOBAR_EQ_BAND_COUNT];
        let mut presets = vec![preset("Rock", first, "a.feq", T0)];

        assert_eq!(
            merge_preset(&mut presets, "rock", second, "b.feq".into(), T1),
            MergeOutcome::Imported
        );
        assert_eq!(presets[1].name, "rock (2)");
        assert_eq!(
            merge_preset(&mut presets, "ROCK", third, "c.feq".into(), T1),
            MergeOutcome::Imported
        );
        assert_eq!(presets[2].name, "ROCK (3)");

        // Re-importing the second value finds its existing suffix instead of
        // allocating another name, even when the requested casing changes.
        assert_eq!(
            merge_preset(&mut presets, "ROCK", second, "moved.feq".into(), T1),
            MergeOutcome::Unchanged
        );
        assert_eq!(presets.len(), 3);

        // A numbering gap must not defeat value idempotence.
        presets.remove(1);
        assert_eq!(
            merge_preset(&mut presets, "rock", third, "again.feq".into(), T1),
            MergeOutcome::Unchanged
        );
        assert_eq!(presets.len(), 2);
    }

    #[test]
    fn directory_import_is_read_only_idempotent_and_uses_camel_case_json() {
        let fixture = TestDirectory::new("import");
        let source = fixture.path.join("legacy");
        let output = fixture.path.join("local").join("equalizer-presets.json");
        fs::create_dir_all(&source).unwrap();
        let source_file = source.join("Air.feq");
        let source_bytes = feq_text([0_i8; FOOBAR_EQ_BAND_COUNT]).into_bytes();
        fs::write(&source_file, &source_bytes).unwrap();

        let first = import_legacy_feq_directory_at(&source, &output, T0).unwrap();
        assert_eq!(first.imported_count, 1);
        assert_eq!(first.unchanged_count, 0);
        assert!(first.target_updated);
        assert_eq!(fs::read(&source_file).unwrap(), source_bytes);

        let output_before = fs::read(&output).unwrap();
        let json: Value = serde_json::from_slice(&output_before).unwrap();
        let object = json[0].as_object().unwrap();
        assert!(object.contains_key("name"));
        assert!(object.contains_key("bands"));
        assert!(object.contains_key("source"));
        assert!(object.contains_key("createdAt"));
        assert!(object.contains_key("updatedAt"));
        assert!(!object.contains_key("created_at"));

        let second = import_legacy_feq_directory_at(&source, &output, T1).unwrap();
        assert_eq!(second.imported_count, 0);
        assert_eq!(second.unchanged_count, 1);
        assert!(!second.target_updated);
        assert_eq!(fs::read(&output).unwrap(), output_before);
        assert_eq!(second.presets[0].created_at, T0);
        assert_eq!(second.presets[0].updated_at, T0);
    }

    #[test]
    fn invalid_source_aborts_without_replacing_existing_target() {
        let fixture = TestDirectory::new("atomic-failure");
        let source = fixture.path.join("legacy");
        let output = fixture.path.join("local").join("equalizer-presets.json");
        fs::create_dir_all(&source).unwrap();
        let existing = vec![preset(
            "Existing",
            [0_i8; FOOBAR_EQ_BAND_COUNT],
            "existing.feq",
            T0,
        )];
        save_preset_library_atomic(&output, &existing).unwrap();
        let before = fs::read(&output).unwrap();

        fs::write(
            source.join("Broken.feq"),
            std::iter::repeat_n("0", 17).collect::<Vec<_>>().join("\n"),
        )
        .unwrap();
        assert!(matches!(
            import_legacy_feq_directory_at(&source, &output, T1),
            Err(EqualizerPresetError::InvalidFeq { .. })
        ));
        assert_eq!(fs::read(&output).unwrap(), before);
    }

    #[test]
    fn refuses_to_write_a_target_inside_the_read_only_source() {
        let fixture = TestDirectory::new("source-boundary");
        let source = fixture.path.join("legacy");
        fs::create_dir_all(&source).unwrap();
        let target = source.join("presets.json");
        assert!(matches!(
            import_legacy_feq_directory_at(&source, &target, T0),
            Err(EqualizerPresetError::TargetInsideSource { .. })
        ));
        assert!(!target.exists());
    }

    fn feq_text(bands: [i8; FOOBAR_EQ_BAND_COUNT]) -> String {
        bands
            .iter()
            .map(i8::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n"
    }

    fn preset(
        name: &str,
        bands: [i8; FOOBAR_EQ_BAND_COUNT],
        source: &str,
        timestamp: &str,
    ) -> EqualizerPreset {
        EqualizerPreset {
            name: name.to_owned(),
            bands,
            source: source.to_owned(),
            created_at: timestamp.to_owned(),
            updated_at: timestamp.to_owned(),
        }
    }

    struct TestDirectory {
        path: PathBuf,
    }

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("foobaka-eq-{label}-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
