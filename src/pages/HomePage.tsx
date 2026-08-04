import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useMotionIn } from "../hooks/useMotionIn";
import { EMPTY_TRACK_ID, playerActions, usePlayerStore } from "../store/playerStore";
import { toLibraryTrack, useLibraryStore } from "../store/libraryStore";
import { toLibraryArtist, usePagedAlbums, usePagedArtists } from "../hooks/usePagedLibrary";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { AlbumCard, ArtistCard, PlaylistArtwork, SectionHeader } from "../components/ui/MediaCards";
import { setTrackFavorite, TrackMoreButton } from "../components/ui/ItemActions";
import { RealtimeSpectrum } from "../components/ui/RealtimeSpectrum";
import { backend, type PlaybackResumeItem } from "../services/backend";
import type { Artist, Track } from "../data/library";

const formatDuration = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

export function HomePage() {
  const playlists = useLibraryStore((state) => state.playlists);
  const summary = useLibraryStore((state) => state.summary);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const progress = usePlayerStore((state) => state.progress);
  const source = usePlayerStore((state) => state.source);
  const queue = usePlayerStore((state) => state.queue);
  const queueTotal = usePlayerStore((state) => state.queueTotal);
  const albums = usePagedAlbums({ sort: "recent:desc" }, 6);
  const artists = usePagedArtists({ sort: "name:asc" }, 4);
  const recentAlbums = albums.items.slice(0, 6);
  const pageRef = useRef<HTMLDivElement>(null);
  const [resumeRows, setResumeRows] = useState<Array<PlaybackResumeItem & { viewTrack: Track }>>([]);
  const [topArtists, setTopArtists] = useState<Artist[]>([]);
  const [historyError, setHistoryError] = useState(false);
  useMotionIn(pageRef, "home-editorial");

  const currentSeconds = currentTrack.seconds * progress;
  const hasCurrentTrack = currentTrack.id !== EMPTY_TRACK_ID;
  const loadHistory = useCallback(() => {
    let active = true;
    void Promise.all([
      backend.playbackListResume(1),
      backend.playbackListTopArtists(4),
    ]).then(([resume, rankedArtists]) => {
      if (!active) return;
      setResumeRows(resume.map((item) => ({ ...item, viewTrack: toLibraryTrack(item.track) })));
      setTopArtists(rankedArtists.map((artist) => toLibraryArtist({
        id: artist.artistId,
        name: artist.name,
        trackCount: artist.trackCount,
        albumCount: artist.albumCount,
        durationMs: artist.listenedMs,
        artworkUrl: null,
        artworkTrackId: artist.artworkTrackId,
      })));
      setHistoryError(false);
    }).catch((error) => {
      console.error("Phoobarium home history load failed", error);
      if (active) {
        setResumeRows([]);
        setTopArtists([]);
        setHistoryError(true);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const cancel = loadHistory();
    const refresh = () => loadHistory();
    window.addEventListener("phoobarium:playback-history-changed", refresh);
    return () => {
      cancel();
      window.removeEventListener("phoobarium:playback-history-changed", refresh);
    };
  }, [loadHistory]);

  const clearResume = async () => {
    await backend.playbackClearResume();
    setResumeRows([]);
    window.dispatchEvent(new Event("phoobarium:playback-history-changed"));
  };

  const playResume = (item: PlaybackResumeItem & { viewTrack: Track }) => {
    const selected = item.viewTrack.id === currentTrack.id;
    if (selected && playing) return;
    playerActions.resumePlayback(
      item.viewTrack,
      item.positionMs,
      item.durationMs,
      item.source,
    );
  };

  const resumeContext = (item: PlaybackResumeItem & { viewTrack: Track }) => {
    const track = item.viewTrack;
    const playbackSource = item.source;
    const sourcePlaylist = playbackSource?.type === "playlist"
      ? playlists.find((playlist) => playlist.id === playbackSource.playlistId)
      : undefined;
    const queueIndex = queue.findIndex((candidate) => candidate.id === track.id);
    const stackTracks = queueIndex >= 0 ? queue.slice(queueIndex, queueIndex + 3) : [track];
    const distinctStackTracks = stackTracks.filter(
      (candidate, index, candidates) => candidates.findIndex((item) => item.id === candidate.id) === index,
    );
    const sourceCount = playbackSource?.type === "explicit"
      ? playbackSource.trackIds.length
      : playbackSource?.type === "playlist"
        ? sourcePlaylist?.count ?? queueTotal
        : queueTotal;
    const title = playbackSource?.type === "playlist"
      ? sourcePlaylist?.name ?? "上次播放队列"
      : playbackSource?.type === "album"
        ? track.album
        : playbackSource?.type === "search"
          ? `搜索“${playbackSource.query}”`
          : "上次播放队列";
    return {
      count: Math.max(1, sourceCount || distinctStackTracks.length),
      stackTracks: distinctStackTracks,
      title,
    };
  };

  const fallbackArtists = artists.items.slice(0, 4);
  const visibleArtists = topArtists.length > 0 ? topArtists : fallbackArtists;
  const artistsPersonalized = topArtists.length > 0 && !historyError;

  return (
    <div className="page page-home editorial-home" data-testid="page-home" ref={pageRef}>
      <header className="editorial-home__header">
        <div className="editorial-home__summary">
          <span className="eyebrow">资料库</span>
          <p>{summary.trackCount.toLocaleString("zh-CN")} 首曲目 · {summary.albumCount.toLocaleString("zh-CN")} 张专辑</p>
        </div>
      </header>

      <div className="home-now-playing-frame" aria-live="polite">
        <AnimatePresence initial={false}>
          {hasCurrentTrack ? (
            <motion.section
              animate={{ opacity: 1, filter: "blur(0px)", y: 0 }}
              aria-label="正在播放"
              className="home-now-playing"
              exit={{ opacity: 0, filter: "blur(3px)", y: -4 }}
              initial={{ opacity: 0, filter: "blur(5px)", y: 6 }}
              key={currentTrack.id}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="home-now-playing__art">
                <CoverArt
                  albumId={currentTrack.albumId}
                  artworkTrackIds={currentTrack.albumArtworkTrackIds}
                  artworkUrl={currentTrack.artworkUrl}
                  hue={currentTrack.hue}
                  size="hero"
                  title={currentTrack.title}
                  trackId={currentTrack.id}
                />
              </div>
              <div className="home-now-playing__info">
                <div className="home-now-playing__details">
                  <span className="eyebrow"><span className="live-dot" /> 正在播放</span>
                  <h2 title={currentTrack.title}>{currentTrack.title}</h2>
                  <p title={`${currentTrack.artist} · ${currentTrack.album} · ${currentTrack.year || "—"}`}>{currentTrack.artist} <span>·</span> {currentTrack.album} <span>·</span> {currentTrack.year || "—"}</p>
                  <div className="home-now-playing__controls">
                    <button
                      aria-label={playing ? "暂停" : "播放"}
                      className="transport__play"
                      onClick={playerActions.togglePlaying}
                    >
                      <Icon name={playing ? "pause" : "play"} size={19} />
                    </button>
                    <button aria-label={currentTrack.liked ? "取消收藏" : "收藏"} className={`icon-button icon-button--quiet ${currentTrack.liked ? "is-favorite" : ""}`} onClick={() => void setTrackFavorite(currentTrack.id, !currentTrack.liked)}><Icon fill={currentTrack.liked ? "currentColor" : "none"} name="heart" size={18} /></button>
                    <TrackMoreButton track={currentTrack} />
                  </div>
                </div>
                <RealtimeSpectrum active={playing} />
                <div className="home-now-playing__meter">
                  <div className="home-now-playing__timing">
                    <span>播放进度</span>
                    <span className="home-now-playing__duration" data-testid="home-hero-duration">{formatDuration(currentSeconds)} / {currentTrack.duration}</span>
                  </div>
                  <span
                    aria-hidden="true"
                    className="home-now-playing__progress-marker"
                    data-testid="home-hero-progress-marker"
                    style={{ left: `clamp(8px, ${progress * 100}%, calc(100% - 8px))` }}
                  />
                  <input
                    aria-label="播放进度"
                    className="range"
                    max="1"
                    min="0"
                    onChange={(event) => playerActions.setProgress(Number(event.target.value))}
                    step="0.001"
                    style={{ "--range-progress": `${progress * 100}%` } as React.CSSProperties}
                    type="range"
                    value={progress}
                  />
                </div>
              </div>
            </motion.section>
          ) : (
            <motion.section
              animate={{ opacity: 1, filter: "blur(0px)", y: 0 }}
              aria-label="当前没有播放"
              className="home-now-playing home-now-playing--idle"
              exit={{ opacity: 0, filter: "blur(3px)", y: -4 }}
              initial={{ opacity: 0, filter: "blur(5px)", y: 6 }}
              key="idle"
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            >
              <div>
                <span className="eyebrow">当前没有播放</span>
                <h2>从资料库选一首歌</h2>
                <p>封面与播放进度会在音乐开始后出现在这里。</p>
              </div>
              <button className="text-button home-now-playing__action" onClick={() => playerActions.navigate("songs")}>
                浏览歌曲 <Icon name="chevron-right" size={14} />
              </button>
            </motion.section>
          )}
        </AnimatePresence>
      </div>

      <section className="editorial-section">
        <SectionHeader action="查看全部" onAction={() => playerActions.navigate("albums")} title="最近添加" subtitle="从你的本地资料库继续探索" />
        <div className="media-grid media-grid--six editorial-album-grid">
          {recentAlbums.map((album) => <AlbumCard album={album} key={album.id} />)}
        </div>
      </section>

      <section className="editorial-lower-grid">
        <div className="continue-listening">
          <SectionHeader
            action="清除"
            actionIcon="x"
            actionVariant="button"
            onAction={resumeRows.length > 0 ? () => void clearResume() : undefined}
            title="继续播放"
            subtitle={resumeRows.length > 0 ? "从上次停下的地方开始" : "暂无未播完内容"}
          />
          {resumeRows.length === 0 ? (
            <div className="continue-listening__empty">暂无未播完内容</div>
          ) : (
            <div className="continue-listening__rows">
              {resumeRows.map((item) => {
                const track = item.viewTrack;
                const selected = track.id === currentTrack.id;
                const context = resumeContext(item);
                return (
                  <button
                    aria-current={selected ? "true" : undefined}
                    className={`continue-row ${selected ? "is-selected" : ""}`}
                    data-selected={selected ? "true" : "false"}
                    key={track.id}
                    onClick={() => playResume(item)}
                  >
                    <span className="continue-row__play">{selected && playing ? <Icon name="pause" size={13} /> : <Icon name="play" size={13} />}</span>
                    <span aria-hidden="true" className="continue-cover-stack">
                      {context.stackTracks.map((stackTrack) => (
                        <CoverArt albumId={stackTrack.albumId} artworkTrackIds={stackTrack.albumArtworkTrackIds} artworkUrl={stackTrack.artworkUrl} hue={stackTrack.hue} key={stackTrack.id} size="tiny" title={stackTrack.title} trackId={stackTrack.id} />
                      ))}
                    </span>
                    <span className="continue-row__meta"><strong>{context.title}</strong><small>从「{track.title}」继续 · {context.count} 首</small></span>
                    <span className="continue-row__duration">{track.duration}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div className="curated-shelf">
          <SectionHeader action="查看全部" onAction={() => playerActions.navigate("playlists")} title="歌单速览" subtitle="你的本地歌单" />
          <div className="curated-shelf__grid">
            {playlists.slice(0, 4).map((playlist) => (
              <button className={`curated-item ${source?.type === "playlist" && source.playlistId === playlist.id ? "is-selected" : ""}`} data-context-id={playlist.id} data-context-title={playlist.name} data-context-type="playlist" key={playlist.id} onClick={() => playerActions.playSource({ type: "playlist", playlistId: playlist.id })}>
                <PlaylistArtwork playlist={playlist} showPlayCount={false} size="small" />
                <span className="curated-item__meta"><strong>{playlist.name}</strong><small>{playlist.count} 首曲目</small></span>
                <Icon name="play" size={15} />
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="editorial-artists">
        <SectionHeader action="查看艺人" onAction={() => playerActions.navigate("artists")} title={artistsPersonalized ? "常听艺人" : "艺人速览"} subtitle={artistsPersonalized ? "你最近反复回到的声音" : "按名称浏览你的资料库"} />
        <div className="artist-row">
          {visibleArtists.map((artist) => <ArtistCard artist={artist} key={artist.id} />)}
        </div>
      </section>
    </div>
  );
}
