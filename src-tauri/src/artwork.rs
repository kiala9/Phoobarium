use crate::{
    db,
    error::{ApiError, ApiResult},
    rpc::BridgeRpc,
    session::AppPaths,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, OnceLock},
    time::Duration,
};
use tauri::http::{header, Request, Response, StatusCode};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

const ARTWORK_SIZES: &[u32] = &[128, 256, 512];
const MAX_ARTWORK_BYTES: u64 = 64 * 1024 * 1024;
const MISSING_CACHE_TTL: Duration = Duration::from_secs(30 * 60);

static ARTWORK_LOCKS: OnceLock<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
/// Full-size source images decode to tens of MB of RGBA each; bound how many
/// thumbnail generations run concurrently so a scrolling burst cannot stack
/// dozens of them in the blocking pool.
static DECODE_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

#[derive(Debug, Deserialize)]
struct ArtworkResponse {
    encoding: String,
    #[serde(default)]
    data: String,
}

pub async fn get_or_create(
    track_id: &str,
    size: u32,
    paths: &AppPaths,
    database: Arc<Mutex<Connection>>,
    rpc: BridgeRpc,
) -> ApiResult<Option<String>> {
    validate_key(track_id, size)?;
    let request_lock = {
        let locks = ARTWORK_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
        let mut locks = locks
            .lock()
            .map_err(|_| ApiError::new("artwork_cache_failed", "artwork lock was poisoned"))?;
        // The map is keyed by track id and would otherwise grow by one entry
        // for every track ever browsed. The locks only dedupe concurrent
        // thumbnail generation, so resetting the table is harmless.
        if locks.len() >= 1_024 {
            locks.clear();
        }
        locks
            .entry(track_id.to_owned())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    };
    let _request_guard = request_lock.lock().await;
    let cache_dir = paths.cache_dir.join("artwork");
    let destination = cache_path(&cache_dir, track_id, size);
    let uri = artwork_uri(track_id, size);
    if destination.is_file() {
        // The artwork_url backfill is best-effort bookkeeping. Blocking here
        // chained every cover load behind whatever was holding the shared
        // connection (a library commit held it for 12+ seconds), so covers
        // froze whenever the scanner ran. Skip the write when the connection
        // is busy; the next uncontended request will backfill it.
        if let Some(guard) = database.try_lock() {
            db::set_artwork_url_if_missing(&guard, track_id, &uri)?;
        } else {
            // #region agent log
            crate::debuglog::log(
                "H-A",
                "artwork.rs:get_or_create",
                "artwork fast path skipped busy db (served without waiting)",
                serde_json::json!({ "trackId": track_id }),
            );
            // #endregion
        }
        return Ok(Some(uri));
    }
    let (candidates, sibling_ids) = {
        let connection = database.lock();
        (
            db::artwork_candidate_locations(&connection, track_id)?,
            db::artwork_album_sibling_ids(&connection, track_id)?,
        )
    };
    if candidates.is_empty() {
        return Err(ApiError::not_found(format!("unknown track: {track_id}")));
    }

    // Album siblings share cover art. Reusing a sibling's immutable thumbnail
    // URI is strictly a filesystem probe: no image decode, copy, prefetch, or
    // additional WebView bitmap is created. This also bypasses a stale
    // per-track `.missing` marker when another song has already resolved the
    // album cover.
    if let Some(sibling_id) = sibling_ids
        .iter()
        .find(|sibling_id| cache_path(&cache_dir, sibling_id, size).is_file())
    {
        clear_missing_marker(&cache_dir, track_id);
        return Ok(Some(artwork_uri(sibling_id, size)));
    }

    if let Some(external) = candidates
        .iter()
        .find_map(|(path, _)| find_external_artwork(Path::new(path)))
    {
        let metadata = std::fs::metadata(&external)?;
        if metadata.len() <= MAX_ARTWORK_BYTES {
            let bytes = std::fs::read(external)?;
            cache_all_sizes(bytes, cache_dir.clone(), track_id.to_owned()).await?;
            clear_missing_marker(&cache_dir, track_id);
            db::set_artwork_url(&database.lock(), track_id, &uri)?;
            return Ok(Some(uri));
        }
    }

    if missing_marker_is_fresh(&cache_dir, track_id) {
        return Ok(None);
    }
    if !rpc.is_connected() {
        return Ok(None);
    }

    let staging_dir = paths.cache_dir.join("artwork-staging");
    std::fs::create_dir_all(&staging_dir)?;
    let staging = staging_dir.join(format!("{}.bin", uuid::Uuid::new_v4().simple()));
    let candidate_paths = candidates
        .iter()
        .map(|(path, _)| path.as_str())
        .collect::<Vec<_>>();
    let candidate_subsongs = candidates
        .iter()
        .map(|(_, subsong)| *subsong)
        .collect::<Vec<_>>();
    let payload = match rpc
        .call_with_timeout(
            "artwork.get",
            json!({
                "paths": candidate_paths,
                "subsongs": candidate_subsongs,
                "stagingPath": staging,
            }),
            Duration::from_secs(15),
        )
        .await
    {
        Ok(payload) => payload,
        Err(error) if error.code == "not_found" || error.code == "NOT_FOUND" => {
            let _ = std::fs::remove_file(&staging);
            mark_missing(&cache_dir, track_id)?;
            return Ok(None);
        }
        Err(error) => {
            let _ = std::fs::remove_file(&staging);
            return Err(error);
        }
    };
    let response: ArtworkResponse = serde_json::from_value(payload).map_err(|error| {
        let _ = std::fs::remove_file(&staging);
        ApiError::new(
            "bridge_payload_invalid",
            format!("artwork.get returned an invalid payload: {error}"),
        )
    })?;
    let bytes = match response.encoding.as_str() {
        "staged" => {
            let metadata = std::fs::metadata(&staging)?;
            if metadata.len() > MAX_ARTWORK_BYTES {
                let _ = std::fs::remove_file(&staging);
                return Err(ApiError::new(
                    "artwork_too_large",
                    "foobar returned artwork larger than the managed staging limit",
                ));
            }
            let bytes = std::fs::read(&staging)?;
            let _ = std::fs::remove_file(&staging);
            bytes
        }
        "base64" => STANDARD.decode(response.data).map_err(|error| {
            ApiError::new(
                "bridge_payload_invalid",
                format!("artwork.get returned invalid base64: {error}"),
            )
        })?,
        _ => {
            let _ = std::fs::remove_file(&staging);
            return Err(ApiError::new(
                "bridge_payload_invalid",
                "artwork.get returned an unsupported encoding",
            ));
        }
    };
    cache_all_sizes(bytes, cache_dir.clone(), track_id.to_owned()).await?;
    clear_missing_marker(&cache_dir, track_id);
    db::set_artwork_url(&database.lock(), track_id, &uri)?;
    Ok(Some(uri))
}

async fn cache_all_sizes(bytes: Vec<u8>, cache_dir: PathBuf, track_id: String) -> ApiResult<()> {
    let semaphore = DECODE_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(2)))
        .clone();
    let permit = semaphore
        .acquire_owned()
        .await
        .map_err(|error| ApiError::new("artwork_cache_failed", error.to_string()))?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        write_webp_thumbnails(&bytes, &cache_dir, &track_id)
    })
    .await
    .map_err(|error| ApiError::new("artwork_cache_failed", error.to_string()))?
}

fn write_webp_thumbnails(bytes: &[u8], cache_dir: &Path, track_id: &str) -> ApiResult<()> {
    let decoded = image::load_from_memory(bytes).map_err(|error| {
        ApiError::new(
            "artwork_decode_failed",
            format!("foobar returned unsupported artwork: {error}"),
        )
    })?;
    std::fs::create_dir_all(cache_dir)?;
    for size in ARTWORK_SIZES {
        let destination = cache_path(cache_dir, track_id, *size);
        let temporary = destination.with_extension("webp.tmp");
        decoded
            .thumbnail(*size, *size)
            .save_with_format(&temporary, image::ImageFormat::WebP)
            .map_err(|error| ApiError::new("artwork_cache_failed", error.to_string()))?;
        if destination.exists() {
            std::fs::remove_file(&destination)?;
        }
        std::fs::rename(temporary, destination)?;
    }
    Ok(())
}

fn find_external_artwork(media_path: &Path) -> Option<PathBuf> {
    let directory = media_path.parent()?;
    let mut candidates = std::fs::read_dir(directory)
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let extension = path.extension()?.to_string_lossy().to_ascii_lowercase();
            if !matches!(extension.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                return None;
            }
            let stem = path.file_stem()?.to_string_lossy().to_ascii_lowercase();
            let rank = match stem.as_str() {
                "cover" => 0,
                "folder" => 1,
                "front" => 2,
                "album" => 3,
                "albumart" | "albumartsmall" | "albumartlarge" => 4,
                _ if stem.starts_with("cover") || stem.starts_with("front") => 5,
                _ => return None,
            };
            let size = entry.metadata().ok()?.len();
            Some((rank, std::cmp::Reverse(size), path))
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(rank, size, _)| (*rank, *size));
    candidates.into_iter().next().map(|(_, _, path)| path)
}

fn missing_marker(cache_dir: &Path, track_id: &str) -> PathBuf {
    cache_dir.join(format!("{track_id}.missing"))
}

fn missing_marker_is_fresh(cache_dir: &Path, track_id: &str) -> bool {
    let Ok(modified) = std::fs::metadata(missing_marker(cache_dir, track_id))
        .and_then(|metadata| metadata.modified())
    else {
        return false;
    };
    modified
        .elapsed()
        .is_ok_and(|elapsed| elapsed < MISSING_CACHE_TTL)
}

fn mark_missing(cache_dir: &Path, track_id: &str) -> ApiResult<()> {
    std::fs::create_dir_all(cache_dir)?;
    std::fs::write(missing_marker(cache_dir, track_id), [])?;
    Ok(())
}

fn clear_missing_marker(cache_dir: &Path, track_id: &str) {
    let _ = std::fs::remove_file(missing_marker(cache_dir, track_id));
}

fn validate_key(track_id: &str, size: u32) -> ApiResult<()> {
    if track_id.is_empty()
        || track_id.len() > 128
        || !track_id
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || value == b'-')
    {
        return Err(ApiError::invalid("artwork track id is invalid"));
    }
    if !ARTWORK_SIZES.contains(&size) {
        return Err(ApiError::invalid("artwork size must be 128, 256, or 512"));
    }
    Ok(())
}

fn cache_path(cache_dir: &Path, track_id: &str, size: u32) -> PathBuf {
    cache_dir.join(format!("{track_id}-{size}.webp"))
}

fn artwork_uri(track_id: &str, size: u32) -> String {
    if cfg!(windows) {
        // WebView2 exposes registered custom protocols through an HTTPS-like
        // origin. Returning the native scheme here makes <img> fail silently
        // on Windows even though the cache file was generated successfully.
        format!("http://phoobarium-art.localhost/{track_id}/{size}")
    } else {
        format!("phoobarium-art://localhost/{track_id}/{size}")
    }
}

pub fn protocol_response(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let unavailable = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Vec::new())
            .expect("static artwork error response")
    };
    let parts = request
        .uri()
        .path()
        .trim_start_matches('/')
        .split('/')
        .collect::<Vec<_>>();
    if parts.len() != 2 {
        return unavailable(StatusCode::BAD_REQUEST);
    }
    let Ok(size) = parts[1].parse::<u32>() else {
        return unavailable(StatusCode::BAD_REQUEST);
    };
    if validate_key(parts[0], size).is_err() {
        return unavailable(StatusCode::BAD_REQUEST);
    }
    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return unavailable(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let path = PathBuf::from(local_app_data)
        .join("Foobaka")
        .join("cache")
        .join("artwork")
        .join(format!("{}-{size}.webp", parts[0]));
    match std::fs::read(path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/webp")
            // Short cache window: re-reading our own on-disk cache costs
            // almost nothing, but no-store made every scroll-back re-decode
            // and re-upload every cover. A day-long max-age pinned renderer
            // caches past 2 GB; five minutes absorbs back-and-forth browsing
            // while the GPU budget and the reclaim loop bound retention.
            .header(header::CACHE_CONTROL, "public, max-age=300")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(bytes)
            .expect("static artwork response"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            unavailable(StatusCode::NOT_FOUND)
        }
        Err(_) => unavailable(StatusCode::INTERNAL_SERVER_ERROR),
    }
}
