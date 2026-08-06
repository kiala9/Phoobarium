use crate::db::IncomingTrack;
use encoding_rs::{BIG5, GBK, SHIFT_JIS};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarLyrics {
    pub text: String,
    pub source: String,
    pub synced: bool,
}

pub fn enrich_tracks(tracks: &mut [IncomingTrack]) {
    for track in tracks {
        enrich_track(track);
    }
}

fn enrich_track(track: &mut IncomingTrack) {
    if let Some(text) = nonempty(track.embedded_synced_lyrics.take()) {
        track.lyrics_text = Some(text);
        track.lyrics_source = Some("嵌入时间轴歌词".into());
        track.lyrics_synced = true;
        return;
    }

    let media_path = local_media_path(&track.path);
    if let Some(text) = read_sidecar(&media_path, "lrc") {
        track.lyrics_synced = has_timestamp(&text);
        track.lyrics_text = Some(text);
        track.lyrics_source = Some("同名 LRC".into());
        return;
    }

    if let Some(text) = nonempty(track.embedded_lyrics.take()) {
        track.lyrics_synced = has_timestamp(&text);
        track.lyrics_text = Some(text);
        track.lyrics_source = Some("嵌入歌词".into());
        return;
    }

    if let Some(text) = read_sidecar(&media_path, "txt") {
        track.lyrics_text = Some(text);
        track.lyrics_source = Some("同名 TXT".into());
        track.lyrics_synced = false;
    }
}

/// Loads a sidecar directly from the current media location. This is also used
/// by the lyrics command as a low-cost fallback for libraries cached before a
/// sidecar was added.
pub fn load_sidecar(media_location: &str) -> Option<SidecarLyrics> {
    let media_path = local_media_path(media_location);
    if let Some(text) = read_sidecar(&media_path, "lrc") {
        return Some(SidecarLyrics {
            synced: has_timestamp(&text),
            text,
            source: "同名 LRC".into(),
        });
    }
    read_sidecar(&media_path, "txt").map(|text| SidecarLyrics {
        text,
        source: "同名 TXT".into(),
        synced: false,
    })
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

fn sidecar_path(media_path: &Path, extension: &str) -> PathBuf {
    media_path.with_extension(extension)
}

fn local_media_path(location: &str) -> PathBuf {
    let Some(mut path) = strip_prefix_ascii_case(location.trim(), "file://") else {
        return PathBuf::from(location);
    };

    // foobar commonly returns `file://E:\\Music\\track.flac`; standard file
    // URIs use `file:///E:/Music/track.flac`. Accept both without changing the
    // stored location identity used by the queue and Bridge.
    if path.starts_with('/') && is_drive_path(&path[1..]) {
        path = &path[1..];
    }
    if is_drive_path(path) || path.starts_with('/') {
        PathBuf::from(path)
    } else {
        PathBuf::from(format!(r"\\{path}"))
    }
}

fn strip_prefix_ascii_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|candidate| candidate.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

fn is_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn read_sidecar(media_path: &Path, extension: &str) -> Option<String> {
    let bytes = std::fs::read(sidecar_path(media_path, extension)).ok()?;
    decode_text(&bytes).filter(|text| !text.trim().is_empty())
}

fn decode_text(bytes: &[u8]) -> Option<String> {
    if let Some(bytes) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(bytes.to_vec()).ok();
    }
    if let Some(bytes) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16(&units).ok();
    }
    if let Some(bytes) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16(&units).ok();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.to_owned());
    }
    for encoding in [GBK, SHIFT_JIS, BIG5] {
        let (decoded, _, had_errors) = encoding.decode(bytes);
        if !had_errors {
            return Some(decoded.into_owned());
        }
    }
    None
}

fn has_timestamp(text: &str) -> bool {
    text.lines().any(|line| {
        let Some(open) = line.find('[') else {
            return false;
        };
        let Some(close) = line[open + 1..].find(']') else {
            return false;
        };
        let tag = &line[open + 1..open + 1 + close];
        let Some((minutes, seconds)) = tag.split_once(':') else {
            return false;
        };
        !minutes.is_empty()
            && minutes.bytes().all(|value| value.is_ascii_digit())
            && seconds
                .split_once('.')
                .map(|(whole, fraction)| {
                    !whole.is_empty()
                        && whole.bytes().all(|value| value.is_ascii_digit())
                        && !fraction.is_empty()
                        && fraction.bytes().all(|value| value.is_ascii_digit())
                })
                .unwrap_or_else(|| {
                    !seconds.is_empty() && seconds.bytes().all(|value| value.is_ascii_digit())
                })
    })
}

#[cfg(test)]
mod tests {
    use super::{decode_text, has_timestamp, load_sidecar, local_media_path};

    #[test]
    fn detects_mixed_lrc_timestamps() {
        assert!(has_timestamp("[01:02.34]中文 English 日本語"));
        assert!(!has_timestamp("[ar:Artist]\nplain lyrics"));
    }

    #[test]
    fn decodes_utf16_sidecar_text() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "歌词".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_text(&bytes).as_deref(), Some("歌词"));
    }

    #[test]
    fn converts_foobar_file_location_to_local_path() {
        assert_eq!(
            local_media_path(r"file://E:\Music\Album\Track.flac"),
            std::path::PathBuf::from(r"E:\Music\Album\Track.flac")
        );
        assert_eq!(
            local_media_path("file:///E:/Music/Album/Track.flac"),
            std::path::PathBuf::from("E:/Music/Album/Track.flac")
        );
    }

    #[test]
    fn loads_lrc_beside_a_file_uri_media_location() {
        let directory = std::env::temp_dir().join(format!(
            "phoobarium-lyrics-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let media = directory.join("Artist - title (feat. singer).flac");
        let sidecar = media.with_extension("lrc");
        std::fs::write(&media, []).unwrap();
        std::fs::write(&sidecar, "[00:01.00]line").unwrap();
        let location = format!("file://{}", media.display());

        let loaded = load_sidecar(&location).unwrap();
        assert_eq!(loaded.text, "[00:01.00]line");
        assert!(loaded.synced);

        std::fs::remove_dir_all(directory).unwrap();
    }
}
