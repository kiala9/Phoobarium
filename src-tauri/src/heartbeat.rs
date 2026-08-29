use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Default-layer radio batch size. Callers may request fewer.
pub const HEARTBEAT_CANDIDATE_LIMIT: usize = 30;
pub const HEARTBEAT_MAX_SEEDS: usize = 3;
pub const HEARTBEAT_MAX_PER_ARTIST: usize = 3;
pub const HEARTBEAT_MAX_PER_ALBUM: usize = 2;
pub const HEARTBEAT_SEED_DECAY: f64 = 0.5;

const SCORE_ARTIST: f64 = 6.0;
const SCORE_ALBUM: f64 = 4.0;
const SCORE_GENRE: f64 = 8.0;
const SCORE_YEAR_CLOSE: f64 = 2.0;
const SCORE_YEAR_NEAR: f64 = 1.0;
const SCORE_FAVORITE: f64 = 4.0;
const FAMILIARITY_SCALE: f64 = 2.0;
const FRESHNESS_WINDOW_DAYS: f64 = 7.0;
const FRESHNESS_PENALTY: f64 = 4.0;
const SAMPLE_TEMPERATURE: f64 = 4.0;

#[derive(Debug, Clone)]
pub struct SeedProfile {
    pub id: String,
    pub artist: String,
    pub album: String,
    pub genre: Option<String>,
    pub year: Option<i32>,
}

#[derive(Debug, Clone)]
pub struct TrackProfile {
    pub id: String,
    pub artist: String,
    pub album: String,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub favorite: bool,
    pub qualifying_plays: i64,
    pub last_played_at: Option<String>,
}

#[derive(Debug, Clone)]
struct RankedCandidate {
    id: String,
    artist_key: String,
    album_key: String,
    score: f64,
}

/// Session seeds: last up to 3 unique recent ids, current last (highest weight).
pub fn session_seed_ids(recent_track_ids: &[String], current_track_id: &str) -> Vec<String> {
    let mut seeds = Vec::new();
    let mut seen = HashSet::new();
    seen.insert(current_track_id);
    for id in recent_track_ids.iter().rev() {
        if seen.insert(id.as_str()) {
            seeds.push(id.clone());
            if seeds.len() == HEARTBEAT_MAX_SEEDS - 1 {
                break;
            }
        }
    }
    seeds.reverse();
    seeds.push(current_track_id.to_owned());
    seeds
}

/// Exponential decay: the last seed (current track) has weight 1.0.
pub fn seed_weights(count: usize) -> Vec<f64> {
    (0..count)
        .map(|index| {
            let from_end = count.saturating_sub(1).saturating_sub(index);
            HEARTBEAT_SEED_DECAY.powi(from_end as i32)
        })
        .collect()
}

pub fn genre_tokens(genre: &str) -> HashSet<String> {
    let normalized = genre.replace("//", "/").replace(';', "/").replace(',', "/");
    normalized
        .split('/')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect()
}

pub fn year_bonus(current: Option<i32>, candidate: Option<i32>) -> f64 {
    match (current, candidate) {
        (Some(left), Some(right)) => {
            let delta = (left - right).abs();
            if delta <= 2 {
                SCORE_YEAR_CLOSE
            } else if delta <= 5 {
                SCORE_YEAR_NEAR
            } else {
                0.0
            }
        }
        _ => 0.0,
    }
}

pub fn familiarity_bonus(qualifying_plays: i64) -> f64 {
    if qualifying_plays <= 0 {
        0.0
    } else {
        FAMILIARITY_SCALE * (1.0 + qualifying_plays as f64).ln()
    }
}

pub fn freshness_penalty(last_played_at: Option<&str>, now: DateTime<Utc>) -> f64 {
    let Some(raw) = last_played_at else {
        return 0.0;
    };
    let Ok(played) = DateTime::parse_from_rfc3339(raw) else {
        return 0.0;
    };
    let age = now.signed_duration_since(played.with_timezone(&Utc));
    let days = age.num_seconds() as f64 / 86_400.0;
    if !(0.0..FRESHNESS_WINDOW_DAYS).contains(&days) {
        0.0
    } else {
        -FRESHNESS_PENALTY * (1.0 - days / FRESHNESS_WINDOW_DAYS)
    }
}

pub fn metadata_overlap_score(seed: &SeedProfile, candidate: &TrackProfile) -> f64 {
    let mut score = 0.0;
    if !seed.artist.trim().is_empty() && seed.artist.eq_ignore_ascii_case(&candidate.artist) {
        score += SCORE_ARTIST;
    }
    if !seed.album.trim().is_empty() && seed.album.eq_ignore_ascii_case(&candidate.album) {
        score += SCORE_ALBUM;
    }
    let seed_genres = seed.genre.as_deref().map(genre_tokens).unwrap_or_default();
    let candidate_genres = candidate
        .genre
        .as_deref()
        .map(genre_tokens)
        .unwrap_or_default();
    if !seed_genres.is_empty() && seed_genres.intersection(&candidate_genres).next().is_some() {
        score += SCORE_GENRE;
    }
    score += year_bonus(seed.year, candidate.year);
    score
}

pub fn score_track(seeds: &[SeedProfile], candidate: &TrackProfile, now: DateTime<Utc>) -> f64 {
    let weights = seed_weights(seeds.len());
    let mut score = 0.0;
    for (seed, weight) in seeds.iter().zip(weights.iter()) {
        score += *weight * metadata_overlap_score(seed, candidate);
    }
    if candidate.favorite {
        score += SCORE_FAVORITE;
    }
    score += familiarity_bonus(candidate.qualifying_plays);
    score += freshness_penalty(candidate.last_played_at.as_deref(), now);
    score
}

pub fn random_unit() -> f64 {
    let bits = (Uuid::new_v4().as_u128() >> 75) as u64;
    (bits as f64) * (1.0 / ((1u64 << 53) as f64))
}

/// Softmax index pick. `unit` is in `[0, 1)`.
pub fn weighted_index(scores: &[f64], temperature: f64, unit: f64) -> usize {
    if scores.is_empty() {
        return 0;
    }
    let temperature = if temperature <= 0.0 {
        SAMPLE_TEMPERATURE
    } else {
        temperature
    };
    let max_score = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let weights: Vec<f64> = scores
        .iter()
        .map(|score| ((score - max_score) / temperature).exp())
        .collect();
    let total: f64 = weights.iter().sum();
    if !total.is_finite() || total <= 0.0 {
        let fallback = (unit.clamp(0.0, 0.999_999) * scores.len() as f64) as usize;
        return fallback.min(scores.len() - 1);
    }
    let mut threshold = unit.clamp(0.0, 0.999_999) * total;
    for (index, weight) in weights.iter().enumerate() {
        threshold -= weight;
        if threshold <= 0.0 {
            return index;
        }
    }
    scores.len() - 1
}

fn identity_key(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

fn fits_quota(
    candidate: &RankedCandidate,
    artist_counts: &HashMap<String, usize>,
    album_counts: &HashMap<String, usize>,
) -> bool {
    let artist_used = artist_counts
        .get(&candidate.artist_key)
        .copied()
        .unwrap_or(0);
    let album_used = album_counts.get(&candidate.album_key).copied().unwrap_or(0);
    artist_used < HEARTBEAT_MAX_PER_ARTIST && album_used < HEARTBEAT_MAX_PER_ALBUM
}

fn take_weighted(
    pool: &mut Vec<RankedCandidate>,
    selected: &mut Vec<RankedCandidate>,
    limit: usize,
    enforce_quota: bool,
    artist_counts: &mut HashMap<String, usize>,
    album_counts: &mut HashMap<String, usize>,
    next_unit: &mut dyn FnMut() -> f64,
) {
    while selected.len() < limit && !pool.is_empty() {
        let eligible: Vec<usize> = pool
            .iter()
            .enumerate()
            .filter(|(_, candidate)| {
                !enforce_quota || fits_quota(candidate, artist_counts, album_counts)
            })
            .map(|(index, _)| index)
            .collect();
        if eligible.is_empty() {
            break;
        }
        let scores: Vec<f64> = eligible.iter().map(|&index| pool[index].score).collect();
        let pick_in_eligible = weighted_index(&scores, SAMPLE_TEMPERATURE, next_unit());
        let pick = eligible[pick_in_eligible];
        let chosen = pool.remove(pick);
        *artist_counts.entry(chosen.artist_key.clone()).or_insert(0) += 1;
        *album_counts.entry(chosen.album_key.clone()).or_insert(0) += 1;
        selected.push(chosen);
    }
}

/// Rank and sample a Default-layer batch.
///
/// Queue / session ids are skipped first. If that leaves nothing, those ids
/// (except seeds) become eligible so a small library cannot go empty.
/// `listening_daily` recency is a score penalty, not a hard exclude.
pub fn pick_heartbeat_batch(
    candidates: Vec<(TrackProfile, f64)>,
    excluded_track_ids: &HashSet<String>,
    seed_ids: &HashSet<String>,
    limit: usize,
    next_unit: &mut dyn FnMut() -> f64,
) -> Vec<String> {
    if limit == 0 {
        return Vec::new();
    }
    let mut ranked: Vec<RankedCandidate> = candidates
        .into_iter()
        .filter(|(profile, _)| !seed_ids.contains(&profile.id))
        .map(|(profile, score)| RankedCandidate {
            artist_key: identity_key(&profile.artist),
            album_key: identity_key(&profile.album),
            id: profile.id,
            score,
        })
        .collect();
    ranked.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.id.cmp(&right.id))
    });

    let mut preferred = Vec::new();
    let mut overflow = Vec::new();
    for candidate in ranked {
        if excluded_track_ids.contains(&candidate.id) {
            overflow.push(candidate);
        } else {
            preferred.push(candidate);
        }
    }

    let mut selected = Vec::new();
    let mut artist_counts = HashMap::new();
    let mut album_counts = HashMap::new();
    take_weighted(
        &mut preferred,
        &mut selected,
        limit,
        true,
        &mut artist_counts,
        &mut album_counts,
        next_unit,
    );
    if selected.is_empty() {
        take_weighted(
            &mut overflow,
            &mut selected,
            limit,
            true,
            &mut artist_counts,
            &mut album_counts,
            next_unit,
        );
    }
    if selected.is_empty() {
        take_weighted(
            &mut preferred,
            &mut selected,
            limit,
            false,
            &mut artist_counts,
            &mut album_counts,
            next_unit,
        );
        take_weighted(
            &mut overflow,
            &mut selected,
            limit,
            false,
            &mut artist_counts,
            &mut album_counts,
            next_unit,
        );
    }
    selected.into_iter().map(|candidate| candidate.id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn seed(id: &str, artist: &str, album: &str, genre: &str, year: i32) -> SeedProfile {
        SeedProfile {
            id: id.to_owned(),
            artist: artist.to_owned(),
            album: album.to_owned(),
            genre: Some(genre.to_owned()),
            year: Some(year),
        }
    }

    fn track(
        id: &str,
        artist: &str,
        album: &str,
        genre: &str,
        year: i32,
        favorite: bool,
        plays: i64,
        last_played_at: Option<&str>,
    ) -> TrackProfile {
        TrackProfile {
            id: id.to_owned(),
            artist: artist.to_owned(),
            album: album.to_owned(),
            genre: Some(genre.to_owned()),
            year: Some(year),
            favorite,
            qualifying_plays: plays,
            last_played_at: last_played_at.map(str::to_owned),
        }
    }

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 8, 29, 12, 0, 0).unwrap()
    }

    #[test]
    fn session_seeds_keep_current_last_and_cap_at_three() {
        let recent = ["a", "b", "c", "d"].map(str::to_owned);
        assert_eq!(session_seed_ids(&recent, "d"), ["b", "c", "d"]);
        assert_eq!(session_seed_ids(&[], "now"), ["now"]);
        assert_eq!(
            session_seed_ids(&["a".into(), "b".into()], "now"),
            ["a", "b", "now"]
        );
    }

    #[test]
    fn seed_weights_decay_from_the_current_track() {
        assert_eq!(seed_weights(1), vec![1.0]);
        assert_eq!(seed_weights(2), vec![0.5, 1.0]);
        assert_eq!(seed_weights(3), vec![0.25, 0.5, 1.0]);
    }

    #[test]
    fn genre_tokens_split_common_separators() {
        let tokens = genre_tokens("Electronic; Ambient, IDM/Glitch // Downtempo");
        assert_eq!(
            tokens,
            HashSet::from([
                "electronic".into(),
                "ambient".into(),
                "idm".into(),
                "glitch".into(),
                "downtempo".into()
            ])
        );
        assert!(genre_tokens("Rock / Pop")
            .intersection(&genre_tokens("Pop; Electronic"))
            .next()
            .is_some());
        assert!(genre_tokens("Jazz")
            .intersection(&genre_tokens("Pop; Electronic"))
            .next()
            .is_none());
    }

    #[test]
    fn year_bonus_uses_a_decay_window() {
        assert_eq!(year_bonus(Some(2026), Some(2024)), 2.0);
        assert_eq!(year_bonus(Some(2026), Some(2021)), 1.0);
        assert_eq!(year_bonus(Some(2026), Some(2020)), 0.0);
        assert_eq!(year_bonus(Some(2026), None), 0.0);
    }

    #[test]
    fn familiarity_grows_logarithmically() {
        let low = familiarity_bonus(5);
        let high = familiarity_bonus(100);
        assert!(low > 0.0);
        assert!(high > low);
        assert!(high / low < 4.0, "log scale must cap single-track runaway");
    }

    #[test]
    fn freshness_penalizes_plays_inside_seven_days() {
        let recent = freshness_penalty(Some("2026-08-28T12:00:00+00:00"), now());
        let stale = freshness_penalty(Some("2026-08-20T12:00:00+00:00"), now());
        assert!(recent < 0.0);
        assert_eq!(stale, 0.0);
        assert!(recent < freshness_penalty(Some("2026-08-26T12:00:00+00:00"), now()));
    }

    #[test]
    fn metadata_overlap_uses_genre_intersection_not_exact_string() {
        let seed = seed("s", "A", "X", "Rock / Pop", 2024);
        let matched = track("m", "B", "Y", "Pop; Electronic", 2024, false, 0, None);
        let missed = track("n", "B", "Y", "Jazz", 2024, false, 0, None);
        assert!(
            (metadata_overlap_score(&seed, &matched) - (SCORE_GENRE + SCORE_YEAR_CLOSE)).abs()
                < f64::EPSILON
        );
        assert!((metadata_overlap_score(&seed, &missed) - SCORE_YEAR_CLOSE).abs() < f64::EPSILON);
    }

    #[test]
    fn current_seed_outweighs_an_older_session_seed() {
        let seeds = [
            seed("old", "Older", "Past", "Jazz", 2010),
            seed("now", "Current", "Now", "Rock", 2024),
        ];
        let matches_old = track("a", "Older", "Past", "Jazz", 2010, false, 0, None);
        let matches_now = track("b", "Current", "Now", "Rock", 2024, false, 0, None);
        let old_score = score_track(&seeds, &matches_old, now());
        let now_score = score_track(&seeds, &matches_now, now());
        assert!(now_score > old_score);
        assert!((now_score / old_score - 2.0).abs() < 1e-9);
    }

    #[test]
    fn favorite_and_history_adjust_score_without_claiming_audio() {
        let seeds = [seed("s", "A", "X", "Rock", 2024)];
        let baseline = track("a", "B", "Y", "Jazz", 2000, false, 0, None);
        let liked = track("b", "B", "Y", "Jazz", 2000, true, 0, None);
        let familiar = track("c", "B", "Y", "Jazz", 2000, false, 8, None);
        let recent = track(
            "d",
            "B",
            "Y",
            "Jazz",
            2000,
            false,
            8,
            Some("2026-08-28T12:00:00+00:00"),
        );
        assert!(score_track(&seeds, &liked, now()) > score_track(&seeds, &baseline, now()));
        assert!(score_track(&seeds, &familiar, now()) > score_track(&seeds, &baseline, now()));
        assert!(score_track(&seeds, &recent, now()) < score_track(&seeds, &familiar, now()));
    }

    #[test]
    fn weighted_index_zero_unit_picks_the_first_mass() {
        assert_eq!(weighted_index(&[10.0, 1.0, 1.0], 4.0, 0.0), 0);
        assert_eq!(weighted_index(&[1.0, 1.0, 1.0], 4.0, 0.99), 2);
    }

    #[test]
    fn diversity_caps_artist_and_album_when_alternatives_exist() {
        let mut pool = Vec::new();
        for index in 0..8 {
            pool.push((
                track(
                    &format!("same-{index}"),
                    "Same Artist",
                    "Same Album",
                    "Rock",
                    2024,
                    false,
                    0,
                    None,
                ),
                20.0,
            ));
        }
        for index in 0..8 {
            pool.push((
                track(
                    &format!("other-{index}"),
                    &format!("Artist {index}"),
                    &format!("Album {index}"),
                    "Rock",
                    2024,
                    false,
                    0,
                    None,
                ),
                8.0,
            ));
        }
        let excluded = HashSet::new();
        let seeds = HashSet::new();
        let mut greedy = || 0.0;
        let picked = pick_heartbeat_batch(pool, &excluded, &seeds, 10, &mut greedy);
        let same_album = picked.iter().filter(|id| id.starts_with("same-")).count();
        assert_eq!(same_album, HEARTBEAT_MAX_PER_ALBUM);
        assert_eq!(picked.len(), 10);
    }

    #[test]
    fn diversity_caps_the_same_artist_across_albums() {
        let mut pool = Vec::new();
        for index in 0..8 {
            pool.push((
                track(
                    &format!("artist-{index}"),
                    "Same Artist",
                    &format!("Album {index}"),
                    "Rock",
                    2024,
                    false,
                    0,
                    None,
                ),
                14.0,
            ));
        }
        for index in 0..8 {
            pool.push((
                track(
                    &format!("other-{index}"),
                    &format!("Artist {index}"),
                    &format!("Other {index}"),
                    "Rock",
                    2024,
                    false,
                    0,
                    None,
                ),
                8.0,
            ));
        }
        let excluded = HashSet::new();
        let seeds = HashSet::new();
        let mut greedy = || 0.0;
        let picked = pick_heartbeat_batch(pool, &excluded, &seeds, 10, &mut greedy);
        let same_artist = picked.iter().filter(|id| id.starts_with("artist-")).count();
        assert_eq!(same_artist, HEARTBEAT_MAX_PER_ARTIST);
        assert_eq!(picked.len(), 10);
    }

    #[test]
    fn exclusion_relaxes_only_when_the_preferred_pool_is_empty() {
        let pool = vec![
            (track("a", "A", "X", "Rock", 2024, false, 0, None), 4.0),
            (track("b", "B", "Y", "Rock", 2024, false, 0, None), 3.0),
            (track("c", "C", "Z", "Rock", 2024, false, 0, None), 2.0),
        ];
        let excluded = HashSet::from(["a".into(), "b".into(), "c".into()]);
        let seeds = HashSet::from(["seed".into()]);
        let mut greedy = || 0.0;
        let picked = pick_heartbeat_batch(pool.clone(), &excluded, &seeds, 3, &mut greedy);
        assert_eq!(picked, vec!["a", "b", "c"]);

        let partial_excluded = HashSet::from(["a".into()]);
        let preferred = pick_heartbeat_batch(pool, &partial_excluded, &seeds, 3, &mut greedy);
        assert_eq!(preferred, vec!["b", "c"]);
        assert!(!preferred.contains(&"a".to_owned()));
    }

    #[test]
    fn sampler_streams_change_equal_score_order() {
        let pool: Vec<_> = (0..6)
            .map(|index| {
                (
                    track(
                        &format!("t{index}"),
                        &format!("Artist {index}"),
                        &format!("Album {index}"),
                        "Rock",
                        2024,
                        false,
                        0,
                        None,
                    ),
                    5.0,
                )
            })
            .collect();
        let excluded = HashSet::new();
        let seeds = HashSet::new();
        let mut low = || 0.01;
        let mut high = || 0.99;
        let first = pick_heartbeat_batch(pool.clone(), &excluded, &seeds, 6, &mut low);
        let second = pick_heartbeat_batch(pool, &excluded, &seeds, 6, &mut high);
        assert_ne!(first, second);
        assert_eq!(first.len(), 6);
        assert_eq!(second.len(), 6);
    }
}
