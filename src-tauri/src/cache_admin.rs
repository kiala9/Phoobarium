use crate::{
    error::{ApiError, ApiResult},
    models::{CacheDiagnostics, CacheOperationResult},
    session::AppPaths,
};
use rusqlite::Connection;
use std::path::{Path, PathBuf};

fn immediate_files(directory: &Path) -> ApiResult<Vec<PathBuf>> {
    if !directory.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            files.push(entry.path());
        }
    }
    Ok(files)
}

fn extension_is(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(expected))
}

fn safe_artwork_directory(cache_dir: &Path) -> ApiResult<PathBuf> {
    let artwork = cache_dir.join("artwork");
    if artwork.file_name().and_then(|name| name.to_str()) != Some("artwork")
        || artwork.parent() != Some(cache_dir)
    {
        return Err(ApiError::new(
            "cache_path_invalid",
            "refusing to operate outside the managed artwork cache",
        ));
    }
    if artwork.exists() {
        let canonical_cache = cache_dir.canonicalize().map_err(|error| {
            ApiError::new(
                "cache_path_invalid",
                format!("could not resolve the managed cache directory: {error}"),
            )
        })?;
        let canonical_artwork = artwork.canonicalize().map_err(|error| {
            ApiError::new(
                "cache_path_invalid",
                format!("could not resolve the managed artwork cache: {error}"),
            )
        })?;
        if canonical_artwork.parent() != Some(canonical_cache.as_path()) {
            return Err(ApiError::new(
                "cache_path_invalid",
                "refusing to follow an artwork cache link outside the managed cache",
            ));
        }
    }
    Ok(artwork)
}

pub fn snapshot(paths: &AppPaths, connection: &Connection) -> ApiResult<CacheDiagnostics> {
    snapshot_for_cache_dir(&paths.cache_dir, connection)
}

fn snapshot_for_cache_dir(
    cache_dir: &Path,
    connection: &Connection,
) -> ApiResult<CacheDiagnostics> {
    let artwork_dir = safe_artwork_directory(cache_dir)?;
    let artwork_files = immediate_files(&artwork_dir)?;
    let mut artwork_count = 0_u64;
    let mut artwork_bytes = 0_u64;
    let mut missing_markers = 0_u64;
    for path in artwork_files {
        if extension_is(&path, "webp") {
            artwork_count += 1;
            artwork_bytes = artwork_bytes.saturating_add(std::fs::metadata(path)?.len());
        } else if extension_is(&path, "missing") {
            missing_markers += 1;
        }
    }

    let staging_files = immediate_files(&cache_dir.join("artwork-staging"))?;
    let mut staging_bytes = 0_u64;
    for path in &staging_files {
        staging_bytes = staging_bytes.saturating_add(std::fs::metadata(path)?.len());
    }
    let total_tracks = connection
        .query_row("SELECT COUNT(*) FROM tracks", [], |row| {
            row.get::<_, u64>(0)
        })
        .unwrap_or(0);
    let lyrics_tracks = connection
        .query_row(
            "SELECT COUNT(*) FROM lyrics WHERE text IS NOT NULL AND trim(text) <> ''",
            [],
            |row| row.get::<_, u64>(0),
        )
        .unwrap_or(0);
    let lyrics_coverage = if total_tracks == 0 {
        0.0
    } else {
        lyrics_tracks as f64 / total_tracks as f64
    };
    Ok(CacheDiagnostics {
        artwork_files: artwork_count,
        artwork_bytes,
        missing_markers,
        lyrics_tracks,
        total_tracks,
        lyrics_coverage,
        staging_files: staging_files.len() as u64,
        staging_bytes,
    })
}

pub fn clear_artwork(paths: &AppPaths, connection: &Connection) -> ApiResult<CacheOperationResult> {
    let artwork_dir = safe_artwork_directory(&paths.cache_dir)?;
    let mut removed_files = 0_u64;
    let mut removed_bytes = 0_u64;
    for path in immediate_files(&artwork_dir)? {
        // Only generated thumbnails and their interrupted temporary files are
        // removable here. Missing markers have their own explicit retry action.
        let removable = extension_is(&path, "webp")
            || path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".webp.tmp"));
        if !removable {
            continue;
        }
        let bytes = std::fs::metadata(&path)?.len();
        std::fs::remove_file(&path)?;
        removed_files += 1;
        removed_bytes = removed_bytes.saturating_add(bytes);
    }
    connection.execute(
        "UPDATE tracks SET artwork_url = NULL WHERE artwork_url LIKE 'phoobarium-art:%'",
        [],
    )?;
    Ok(CacheOperationResult {
        removed_files,
        removed_bytes,
        snapshot: snapshot(paths, connection)?,
    })
}

pub fn retry_missing(paths: &AppPaths, connection: &Connection) -> ApiResult<CacheOperationResult> {
    let artwork_dir = safe_artwork_directory(&paths.cache_dir)?;
    let mut removed_files = 0_u64;
    for path in immediate_files(&artwork_dir)? {
        if extension_is(&path, "missing") {
            std::fs::remove_file(path)?;
            removed_files += 1;
        }
    }
    Ok(CacheOperationResult {
        removed_files,
        removed_bytes: 0,
        snapshot: snapshot(paths, connection)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn fixture() -> (PathBuf, Connection) {
        let root = std::env::temp_dir().join(format!(
            "phoobarium-cache-admin-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("artwork")).unwrap();
        std::fs::create_dir_all(root.join("artwork-staging")).unwrap();
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE tracks (id TEXT PRIMARY KEY, artwork_url TEXT);\
                 CREATE TABLE lyrics (track_id TEXT PRIMARY KEY, text TEXT);\
                 INSERT INTO tracks VALUES ('a', 'phoobarium-art://a/256');\
                 INSERT INTO tracks VALUES ('b', NULL);\
                 INSERT INTO lyrics VALUES ('a', 'line');",
            )
            .unwrap();
        (root, connection)
    }

    #[test]
    fn snapshot_counts_only_managed_cache_files() {
        let (root, connection) = fixture();
        std::fs::write(root.join("artwork/a-256.webp"), [1_u8, 2, 3]).unwrap();
        std::fs::write(root.join("artwork/a.missing"), []).unwrap();
        std::fs::write(root.join("artwork/lyrics.txt"), b"must survive").unwrap();
        std::fs::write(root.join("artwork-staging/stale.bin"), [4_u8]).unwrap();

        let snapshot = snapshot_for_cache_dir(&root, &connection).unwrap();
        assert_eq!(snapshot.artwork_files, 1);
        assert_eq!(snapshot.artwork_bytes, 3);
        assert_eq!(snapshot.missing_markers, 1);
        assert_eq!(snapshot.staging_files, 1);
        assert_eq!(snapshot.lyrics_coverage, 0.5);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clear_boundary_never_touches_lyrics_or_missing_markers() {
        let (root, connection) = fixture();
        let paths = AppPaths {
            data_dir: root.join("data"),
            cache_dir: root.clone(),
            log_dir: root.join("logs"),
            settings_file: root.join("data/settings.json"),
            database_file: root.join("library.sqlite3"),
            ledger_file: root.join("data/event-ledger.sqlite3"),
            session_file: root.join("run/session.json"),
            backend_foobar_dir: root.join("backend/foobar2000"),
            backend_download_dir: root.join("backend/downloads"),
        };
        std::fs::write(root.join("artwork/a-256.webp"), [1_u8]).unwrap();
        std::fs::write(root.join("artwork/a.missing"), []).unwrap();
        std::fs::write(root.join("artwork/lyrics.txt"), b"must survive").unwrap();

        let result = clear_artwork(&paths, &connection).unwrap();
        assert_eq!(result.removed_files, 1);
        assert!(root.join("artwork/a.missing").is_file());
        assert!(root.join("artwork/lyrics.txt").is_file());

        std::fs::remove_dir_all(root).unwrap();
    }
}
