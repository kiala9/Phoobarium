use crate::db::IncomingTrack;
use encoding_rs::{BIG5, GBK, SHIFT_JIS};
use std::path::{Path, PathBuf};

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

    let media_path = Path::new(&track.path);
    if let Some(text) = read_sidecar(media_path, "lrc") {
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

    if let Some(text) = read_sidecar(media_path, "txt") {
        track.lyrics_text = Some(text);
        track.lyrics_source = Some("同名 TXT".into());
        track.lyrics_synced = false;
    }
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

fn sidecar_path(media_path: &Path, extension: &str) -> PathBuf {
    media_path.with_extension(extension)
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
    use super::{decode_text, has_timestamp};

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
}
