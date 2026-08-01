import { useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useMotionIn } from "../hooks/useMotionIn";
import { EMPTY_TRACK_ID, playerActions, usePlayerStore } from "../store/playerStore";
import { useLibraryStore } from "../store/libraryStore";
import { usePagedAlbums, usePagedArtists } from "../hooks/usePagedLibrary";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { AlbumCard, ArtistCard, SectionHeader } from "../components/ui/MediaCards";
import { setTrackFavorite, TrackMoreButton } from "../components/ui/ItemActions";
import { RealtimeSpectrum } from "../components/ui/RealtimeSpectrum";

const formatDuration = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

export function HomePage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const playlists = useLibraryStore((state) => state.playlists);
  const summary = useLibraryStore((state) => state.summary);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const progress = usePlayerStore((state) => state.progress);
  const source = usePlayerStore((state) => state.source);
  const albums = usePagedAlbums({ sort: "recent:desc" }, 6);
  const artists = usePagedArtists({ sort: "name:asc" }, 4);
  const recentTracks = tracks.slice(0, 5);
  const recentAlbums = albums.items.slice(0, 6);
  const pageRef = useRef<HTMLDivElement>(null);
  const [continueHidden, setContinueHidden] = useState(false);
  useMotionIn(pageRef, "home-editorial");

  const currentSeconds = currentTrack.seconds * progress;
  const hasCurrentTrack = currentTrack.id !== EMPTY_TRACK_ID;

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
            onAction={() => setContinueHidden(true)}
            title="继续播放"
            subtitle="从上次停下的地方开始"
          />
          {continueHidden ? (
            <div className="continue-listening__empty">本页的继续播放记录已清除</div>
          ) : (
            <div className="continue-listening__rows">
              {recentTracks.map((track) => {
                const selected = track.id === currentTrack.id;
                return (
                  <button
                    aria-current={selected ? "true" : undefined}
                    className={`continue-row ${selected ? "is-selected" : ""}`}
                    data-selected={selected ? "true" : "false"}
                    key={track.id}
                    onClick={() => selected ? playerActions.togglePlaying() : playerActions.playTrack(track, recentTracks)}
                  >
                    <span className="continue-row__play">{selected && playing ? <Icon name="pause" size={13} /> : <Icon name="play" size={13} />}</span>
                    <CoverArt artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} />
                    <span className="continue-row__meta"><strong>{track.title}</strong><small>{track.artist} · {track.album}</small></span>
                    <span className="continue-row__duration">{track.duration}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div className="curated-shelf">
          <SectionHeader action="查看全部" onAction={() => playerActions.navigate("playlists")} title="为你整理" subtitle="不重复的私人精选" />
          <div className="curated-shelf__grid">
            {playlists.slice(0, 4).map((playlist) => (
              <button className={`curated-item ${source?.type === "playlist" && source.playlistId === playlist.id ? "is-selected" : ""}`} data-context-id={playlist.id} data-context-title={playlist.name} data-context-type="playlist" key={playlist.id} onClick={() => playerActions.playSource({ type: "playlist", playlistId: playlist.id })}>
                <CoverArt hue={playlist.hue} size="small" title={playlist.name} />
                <span><strong>{playlist.name}</strong><small>{playlist.count} 首曲目</small></span>
                <Icon name="play" size={15} />
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="editorial-artists">
        <SectionHeader action="查看艺人" onAction={() => playerActions.navigate("artists")} title="常听艺人" subtitle="你最近反复回到的声音" />
        <div className="artist-row">
          {artists.items.slice(0, 4).map((artist) => <ArtistCard artist={artist} key={artist.id} />)}
        </div>
      </section>
    </div>
  );
}
