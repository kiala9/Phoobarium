import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useMotionIn } from "../hooks/useMotionIn";
import { EMPTY_TRACK_ID, playerActions, usePlayerStore } from "../store/playerStore";
import { libraryActions, toLibraryTrack, useLibraryStore } from "../store/libraryStore";
import { toLibraryArtist, usePagedAlbums, usePagedArtists } from "../hooks/usePagedLibrary";
import { useResumeList, type ResumeRow } from "../hooks/useResumeList";
import { sameExecutableQueue } from "../lib/resumeListModel";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { AlbumCard, ArtistCard, PlaylistArtwork, SectionHeader } from "../components/ui/MediaCards";
import { setTrackFavorite, TrackMoreButton } from "../components/ui/ItemActions";
import { RealtimeSpectrum } from "../components/ui/RealtimeSpectrum";
import { promptDialog } from "../components/ui/DialogSurface";
import { MenuSurface } from "../components/ui/MenuSurface";
import { backend } from "../services/backend";
import { beatPulse } from "../services/beatPulse";
import type { Artist } from "../data/library";

const formatDuration = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** Deterministic per-burst spark trajectories (id-seeded, no Math.random at render). */
const sparkParticles = (burst: { id: number; dir: 1 | -1; big: boolean }) => {
  const count = burst.big ? 10 : 7;
  return Array.from({ length: count }, (_, index) => {
    const rand = (salt: number) => {
      const value = Math.sin(burst.id * 97 + index * 31 + salt * 13) * 10_000;
      return value - Math.floor(value);
    };
    const distance = (burst.big ? 24 : 16) + rand(1) * (burst.big ? 64 : 44);
    const lift = (rand(2) - 0.5) * (burst.big ? 38 : 30) - (burst.big ? 8 : 6);
    return {
      "--dx": `${(-burst.dir * distance).toFixed(1)}px`,
      "--dy": `${lift.toFixed(1)}px`,
      "--rot": `${((rand(3) - 0.5) * 140).toFixed(0)}deg`,
      "--dur": `${Math.round((burst.big ? 500 : 420) + rand(4) * 300)}ms`,
      "--delay": `${Math.round(rand(5) * (burst.big ? 140 : 110))}ms`,
      width: rand(6) > 0.4 ? "3px" : "2px",
    } as React.CSSProperties;
  });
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
  const activeResumeContextId = usePlayerStore((state) => state.resumeContextId);
  const resumeConfirmationRevision = usePlayerStore((state) => state.resumeConfirmationRevision);
  const albums = usePagedAlbums({ sort: "recent:desc" }, 6);
  const artists = usePagedArtists({ sort: "name:asc" }, 4);
  const recentAlbums = albums.items.slice(0, 6);
  const pageRef = useRef<HTMLDivElement>(null);
  const [resumeMenu, setResumeMenu] = useState<{ item: ResumeRow; x: number; y: number } | null>(null);
  useMotionIn(pageRef, "home-editorial");

  const {
    rows: resumeRows,
    pending: pendingResume,
    historyError,
    topArtistsRaw,
    switchIntent,
    switchSucceeded,
    switchFailed,
    clearAll,
    removeOne,
  } = useResumeList();

  const topArtists: Artist[] = topArtistsRaw.map((artist) => toLibraryArtist({
    id: artist.artistId,
    name: artist.name,
    trackCount: artist.trackCount,
    albumCount: artist.albumCount,
    durationMs: artist.listenedMs,
    artworkUrl: null,
    artworkTrackId: artist.artworkTrackId,
  }));

  const currentSeconds = currentTrack.seconds * progress;
  const hasCurrentTrack = currentTrack.id !== EMPTY_TRACK_ID;

  // Friction sparks: significant marker movement throws white sparks opposite
  // to the direction of travel (forward motion throws backward, and vice
  // versa). Seeks burst on the progress delta; while playing, the trickle
  // fires on detected beat onsets so the cadence follows the song's tempo.
  const [sparkBursts, setSparkBursts] = useState<Array<{ id: number; dir: 1 | -1; big: boolean }>>([]);
  const progressRef = useRef(progress);
  const lastSparkRef = useRef(0);
  const sparkIdRef = useRef(0);
  const fireSpark = useCallback((dir: 1 | -1, big: boolean) => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const now = performance.now();
    if (now - lastSparkRef.current < (big ? 300 : 240)) return;
    lastSparkRef.current = now;
    const id = ++sparkIdRef.current;
    setSparkBursts((current) => [...current.slice(-4), { id, dir, big }]);
    window.setTimeout(() => {
      setSparkBursts((current) => current.filter((burst) => burst.id !== id));
    }, 1_000);
  }, []);

  // Seeks and other large jumps burst on the progress delta itself.
  useEffect(() => {
    const previous = progressRef.current;
    progressRef.current = progress;
    const delta = progress - previous;
    if (Math.abs(delta) < 0.006) return;
    fireSpark(delta > 0 ? 1 : -1, true);
  }, [fireSpark, progress]);

  // Normal playback creeps forward; spark on each detected beat, with a
  // baseline cadence so low-BPM tracks still get a steady trickle.
  useEffect(() => {
    if (!playing) return;
    const unsubscribe = beatPulse.subscribeBeat(() => fireSpark(1, false));
    const baseline = window.setInterval(() => {
      if (performance.now() - lastSparkRef.current >= 700) fireSpark(1, false);
    }, 240);
    return () => {
      unsubscribe();
      window.clearInterval(baseline);
    };
  }, [fireSpark, playing]);

  const clearResume = async () => {
    await clearAll();
  };

  const playResume = async (item: ResumeRow) => {
    const selected = item.contextId === activeResumeContextId;
    if ((selected && playing) || pendingResume !== null) return;
    // Two context ids can point at the same executable queue. Treat that as
    // already-active so we do not run a fake switch animation.
    const activeRow = resumeRows.find((row) => row.contextId === activeResumeContextId);
    if (activeRow && sameExecutableQueue(activeRow, item) && playing) return;
    switchIntent(item, resumeConfirmationRevision, activeResumeContextId);
    const resumed = await playerActions.resumePlayback(
      item.viewTrack,
      item.positionMs,
      item.durationMs,
      item.source,
      item.contextId,
    );
    if (!resumed) {
      switchFailed();
      return;
    }
    try {
      await switchSucceeded(item.contextId);
    } catch (error) {
      // Playback is already live. Keep the transition visible and retry via the
      // hook's bounded timer rather than wiping membership with a partial list.
      console.error("Phoobarium resume history synchronization failed", error);
    }
  };

  const resumeContext = (item: ResumeRow) => {
    const track = item.viewTrack;
    const playbackSource = item.source;
    const identitySource = item.contextSource ?? playbackSource;
    const sourcePlaylist = identitySource?.type === "playlist"
      ? playlists.find((playlist) => playlist.id === identitySource.playlistId)
      : undefined;
    const previewTracks = item.previewTracks.map(toLibraryTrack);
    const queueIndex = queue.findIndex((candidate) => candidate.id === track.id);
    const stackTracks = previewTracks.length > 0
      ? previewTracks
      : queueIndex >= 0 ? queue.slice(queueIndex, queueIndex + 3) : [track];
    const distinctStackTracks = stackTracks.filter(
      (candidate, index, candidates) => candidates.findIndex((entry) => entry.id === candidate.id) === index,
    );
    const sourceCount = item.trackCount || (playbackSource?.type === "explicit"
      ? playbackSource.trackIds.length
      : sourcePlaylist?.count ?? queueTotal);
    const title = identitySource?.type === "playlist"
      ? sourcePlaylist?.name ?? "上次播放队列"
      : identitySource?.type === "album"
        ? track.album
        : identitySource?.type === "search"
          ? `搜索“${identitySource.query}”`
          : "上次播放队列";
    return {
      count: Math.max(1, sourceCount || distinctStackTracks.length),
      stackTracks: distinctStackTracks,
      title,
    };
  };

  const saveResumeAsPlaylist = async (item: ResumeRow) => {
    const context = resumeContext(item);
    const name = (await promptDialog(
      "按当前播放顺序保存，重复曲目也会保留。",
      context.title,
      "保存播放队列为歌单",
      "保存",
    ))?.trim();
    if (!name) return;
    await backend.playlistCreateFromQueue({ name, resumeContextId: item.contextId });
    await libraryActions.refreshPlaylists();
  };

  const removeResume = async (item: ResumeRow) => {
    await removeOne(item.contextId);
  };

  const fallbackArtists = artists.items.slice(0, 4);
  const visibleArtists = topArtists.length > 0 ? topArtists : fallbackArtists;
  const artistsPersonalized = topArtists.length > 0 && !historyError;

  // The marker's horizontal range is the meter's own span (the range input's
  // width — the segment the cover does NOT overlap); its vertical anchor is
  // the frame's bottom divider. Measure the meter into CSS vars so the marker
  // track overlays exactly that segment.
  const frameRef = useRef<HTMLDivElement>(null);
  const meterRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const meter = meterRef.current;
    if (!frame || !meter) return;
    const sync = () => {
      const frameRect = frame.getBoundingClientRect();
      const meterRect = meter.getBoundingClientRect();
      frame.style.setProperty("--progress-left", `${(meterRect.left - frameRect.left).toFixed(1)}px`);
      frame.style.setProperty("--progress-width", `${meterRect.width.toFixed(1)}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(meter);
    return () => observer.disconnect();
  }, [currentTrack.id, hasCurrentTrack]);

  return (
    <div className="page page-home editorial-home" data-testid="page-home" ref={pageRef}>
      <header className="editorial-home__header">
        <div className="editorial-home__summary">
          <span className="eyebrow">资料库</span>
          <p>{summary.trackCount.toLocaleString("zh-CN")} 首曲目 · {summary.albumCount.toLocaleString("zh-CN")} 张专辑</p>
        </div>
      </header>

      <div className="home-now-playing-frame" aria-live="polite" ref={frameRef}>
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
                <div className="home-now-playing__meter" ref={meterRef}>
                  <div className="home-now-playing__timing">
                    <span>播放进度</span>
                    <span className="home-now-playing__duration" data-testid="home-hero-duration">{formatDuration(currentSeconds)} / {currentTrack.duration}</span>
                  </div>
                  <input
                    aria-label="播放进度"
                    className="range"
                    max="1"
                    min="0"
                    onChange={(event) => playerActions.setProgress(Number(event.target.value), "home_hero")}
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
        {hasCurrentTrack && (
          <span aria-hidden="true" className="home-now-playing__marker-track">
            <span
              className="home-now-playing__progress-marker"
              data-testid="home-hero-progress-marker"
              style={{ left: `clamp(8px, ${progress * 100}%, calc(100% - 8px))` }}
            >
              {sparkBursts.map((burst) => (
                <span className="home-now-playing__spark-group" key={burst.id}>
                  {sparkParticles(burst).map((style, index) => (
                    <span className="home-now-playing__spark" key={index} style={style} />
                  ))}
                </span>
              ))}
            </span>
          </span>
        )}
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
                const selected = item.contextId === activeResumeContextId;
                const loading = item.contextId === pendingResume?.targetId || Boolean(item.provisional);
                const establishing = loading && (pendingResume?.provisional || item.provisional);
                const context = resumeContext(item);
                const loadingTitle = establishing ? "正在加入继续播放" : "正在切换播放队列";
                return (
                  <button
                    aria-busy={loading ? "true" : "false"}
                    aria-current={selected ? "true" : undefined}
                    className={`continue-row ${selected ? "is-selected" : ""} ${loading ? "is-loading" : ""}`}
                    data-loading={loading ? "true" : "false"}
                    data-selected={selected ? "true" : "false"}
                    data-context-id={item.contextId}
                    disabled={pendingResume !== null}
                    key={item.contextId}
                    onClick={() => void playResume(item)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setResumeMenu({ item, x: event.clientX, y: event.clientY });
                    }}
                  >
                    <span className="continue-row__play">
                      {loading ? (
                        <span aria-hidden="true" className="continue-row__loader">
                          <span />
                          <span />
                          <span />
                        </span>
                      ) : selected && playing ? <Icon name="pause" size={13} /> : <Icon name="play" size={13} />}
                    </span>
                    <span aria-hidden="true" className="continue-cover-stack">
                      {context.stackTracks.map((stackTrack) => (
                        <CoverArt albumId={stackTrack.albumId} artworkTrackIds={stackTrack.albumArtworkTrackIds} artworkUrl={stackTrack.artworkUrl} hue={stackTrack.hue} key={stackTrack.id} size="tiny" title={stackTrack.title} trackId={stackTrack.id} />
                      ))}
                    </span>
                    <span className="continue-row__meta">
                      <strong>{loading ? loadingTitle : context.title}</strong>
                      <small>{loading ? `${context.title} · ${context.count} 首` : `从「${track.title}」继续 · ${context.count} 首`}</small>
                    </span>
                    <span aria-live="polite" className="continue-row__duration">{loading ? "载入中" : track.duration}</span>
                  </button>
                );
              })}
              <MenuSurface
                ariaLabel="继续播放操作"
                items={resumeMenu ? [
                  { id: "save", label: "保存为歌单", icon: "playlist", onSelect: () => saveResumeAsPlaylist(resumeMenu.item) },
                  { id: "remove", label: "从继续播放移除", icon: "x", danger: true, separatorBefore: true, onSelect: () => removeResume(resumeMenu.item) },
                ] : []}
                onClose={() => setResumeMenu(null)}
                open={resumeMenu !== null}
                point={resumeMenu ? { x: resumeMenu.x, y: resumeMenu.y } : null}
              />
            </div>
          )}
        </div>
        <div className="curated-shelf">
          <SectionHeader action="查看全部" onAction={() => playerActions.navigate("playlists")} title="歌单速览" subtitle="你的本地歌单" />
          <div className="curated-shelf__grid">
            {playlists.slice(0, 4).map((playlist) => (
              <button className={`curated-item ${source?.type === "playlist" && source.playlistId === playlist.id ? "is-selected" : ""}`} data-context-id={playlist.id} data-context-title={playlist.name} data-context-type="playlist" key={playlist.id} onClick={() => playerActions.openPlaylist(playlist.id)}>
                <PlaylistArtwork playlist={playlist} showPlayCount={false} size="small" />
                <span className="curated-item__meta"><strong>{playlist.name}</strong><small>{playlist.count} 首曲目</small></span>
                <Icon name="chevron-right" size={15} />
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
