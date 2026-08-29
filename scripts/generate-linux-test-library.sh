#!/usr/bin/env bash
# Generate a small, tag-rich MP3 library for Linux heartbeat/ledger testing.
# Audio bodies are a few seconds of sine; sidecar *.json files carry the
# duration/tags the mock bridge reports through media.inspectPaths.
set -euo pipefail

ROOT="${1:-${PHOOBARIUM_TEST_LIBRARY:-$HOME/.local/share/Foobaka/test-library}}"
DURATION_MS="${PHOOBARIUM_TEST_DURATION_MS:-35000}"
AUDIO_SECONDS="${PHOOBARIUM_TEST_AUDIO_SECONDS:-3}"

mkdir -p "$ROOT"
rm -f "$ROOT"/*.mp3 "$ROOT"/*.json "$ROOT"/MANIFEST.tsv

write_track() {
  local stem="$1"
  local title="$2"
  local artist="$3"
  local album="$4"
  local year="$5"
  local genre="$6"
  local track_number="$7"
  local favorite="$8"
  local path="$ROOT/${stem}.mp3"
  local sidecar="$ROOT/${stem}.json"

  ffmpeg -y -hide_banner -loglevel error \
    -f lavfi -i "sine=frequency=$((220 + track_number * 17)):duration=${AUDIO_SECONDS}" \
    -c:a libmp3lame -b:a 64k \
    -metadata title="$title" \
    -metadata artist="$artist" \
    -metadata album="$album" \
    -metadata date="$year" \
    -metadata genre="$genre" \
    -metadata track="$track_number" \
    "$path"

  python3 - "$sidecar" "$title" "$artist" "$album" "$year" "$genre" "$track_number" "$favorite" "$DURATION_MS" <<'PY'
import json, sys
path, title, artist, album, year, genre, track_number, favorite, duration_ms = sys.argv[1:]
payload = {
    "title": title,
    "artist": artist,
    "album": album,
    "year": int(year),
    "genre": genre,
    "trackNumber": int(track_number),
    "discNumber": 1,
    "durationMs": int(duration_ms),
    "favorite": favorite.lower() in ("1", "true", "yes"),
    "subsong": 0,
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
PY

  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$stem" "$title" "$artist" "$album" "$year" "$genre" "$track_number" "$favorite" \
    >> "$ROOT/MANIFEST.tsv"
}

index=1
emit() {
  local cluster="$1" title="$2" artist="$3" album="$4" year="$5" genre="$6" favorite="$7"
  local stem
  stem=$(printf '%02d-%s' "$index" "$cluster")
  write_track "$stem" "$title" "$artist" "$album" "$year" "$genre" "$index" "$favorite"
  index=$((index + 1))
}

# Cluster A: one album with 6 tracks (album quota is 2).
for n in 1 2 3 4 5 6; do
  emit quota "Quota Side ${n}" "Quota Band" "Same LP" 2020 "Rock" false
done

# Cluster B: same artist, different albums.
for album_n in 1 2 3 4; do
  for n in 1 2 3; do
    emit echopilot "Pilot ${album_n}.${n}" "Echo Pilot" "Pilot Album ${album_n}" $((2018 + album_n)) "Electronic" false
  done
done

# Cluster C: shared genre, distinct artists.
for n in $(seq 1 8); do
  emit jazzclub "Late Set ${n}a" "Jazz Artist ${n}" "Club Night ${n}" 2015 "Jazz" false
  emit jazzclub "Late Set ${n}b" "Jazz Artist ${n}" "Club Night ${n}" 2015 "Jazz" false
done

# Cluster D: year gradient around a 2018 seed.
years=(1972 1978 1985 1991 1996 2001 2006 2010 2014 2018 2022 2025)
i=0
for year in "${years[@]}"; do
  i=$((i + 1))
  emit years "Yearcut ${year}" "Era Voice ${i}" "Era ${year}" "$year" "Pop" false
done

# Cluster E: multi-value genres.
emit hybrid "Split Signal" "Hybrid One" "Crossfade" 2019 "Rock / Indie" false
emit hybrid "Warm Circuit" "Hybrid Two" "Crossfade" 2019 "Electronic; Ambient" false
emit hybrid "Dust Radio" "Hybrid Three" "Crossfade" 2017 "Indie / Folk" false
emit hybrid "Glass Harbor" "Hybrid Four" "Crossfade" 2021 "Jazz / Electronic" false
emit hybrid "Night Market" "Hybrid Five" "Bazaar" 2016 "Pop / Electronic" false
emit hybrid "Copper Sky" "Hybrid Six" "Bazaar" 2018 "Rock; Electronic" false
emit hybrid "Paper Lantern" "Hybrid Seven" "Bazaar" 2020 "Folk / Ambient" false
emit hybrid "Second Moon" "Hybrid Eight" "Bazaar" 2023 "Indie; Electronic" false

# Cluster F: favorites (scoring bonus).
emit fav "Kept Aside" "Archive Heart" "Favorites Vol 1" 2018 "Indie" true
emit fav "Red Thread" "Archive Heart" "Favorites Vol 2" 2019 "Indie" true
emit fav "Low Light" "Quiet Room" "Favorites Vol 1" 2014 "Jazz" true
emit fav "Old Stamp" "Quiet Room" "Favorites Vol 2" 2016 "Jazz" true
emit fav "Pulse Keep" "Echo Pilot" "Favorites Vol 3" 2020 "Electronic" true
emit fav "Harbor Bell" "Quota Band" "Favorites Vol 3" 2021 "Rock" true
emit fav "Soft Grid" "Grid Painter" "Favorites Vol 4" 2017 "Electronic / Ambient" true
emit fav "Last Ember" "Grid Painter" "Favorites Vol 4" 2022 "Indie / Electronic" true

# Cluster G: unique filler so the 30-track batch has headroom.
for n in $(seq 1 18); do
  emit filler "Filler ${n}" "Soloist ${n}" "Solo LP ${n}" $((2000 + n)) "Soundtrack" false
done

count=$(find "$ROOT" -name '*.mp3' | wc -l)
echo "generated $count tracks in $ROOT (sidecar duration ${DURATION_MS}ms, audio ${AUDIO_SECONDS}s)"
echo "manifest: $ROOT/MANIFEST.tsv"
