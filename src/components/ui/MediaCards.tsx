import type { Album, Artist, Playlist, Track } from "../../data/library";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "./CoverArt";
import { Icon, type IconName } from "./Icon";
import { albumMenuItems, artistMenuItems, playlistMenuItems, TrackMoreButton } from "./ItemActions";
import { MenuButton } from "./MenuSurface";

export function SectionHeader({
  title,
  subtitle,
  action = "查看全部",
  actionIcon,
  actionVariant = "link",
  onAction,
}: {
  title: string;
  subtitle?: string;
  action?: string;
  actionIcon?: IconName;
  actionVariant?: "link" | "button";
  onAction?: () => void;
}) {
  return (
    <div className="section-heading">
      <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      {onAction && <button className={`section-heading__action section-heading__action--${actionVariant}`} onClick={onAction} type="button">
        {actionIcon && <Icon name={actionIcon} size={13} />}{action}{actionVariant === "link" && <Icon name="chevron-right" size={15} />}
      </button>}
    </div>
  );
}

export function AlbumCard({ album, onOpen }: { album: Album; onOpen?: (album: Album) => void }) {
  const current = usePlayerStore((state) => state.currentTrack);
  const source = usePlayerStore((state) => state.source);
  const selected = (source?.type === "album" && source.albumId === album.id) || current.album === album.title;
  return (
    <article aria-current={selected ? "true" : undefined} className={`media-card ${selected ? "is-selected" : ""}`} data-context-id={album.id} data-context-title={album.title} data-context-type="album">
      <div className="media-card__cover-wrap">
        <button aria-label={`打开专辑 ${album.title}`} className="media-card__open-cover" onClick={() => { onOpen?.(album); playerActions.openAlbum(album); }}><CoverArt albumId={album.id} artworkTrackIds={album.artworkTrackIds ?? album.trackIds} artworkUrl={album.artworkUrl} hue={album.hue} size="medium" title={album.title} trackId={album.artworkTrackId} /></button>
        <button aria-label={`播放专辑 ${album.title}`} className="media-card__play" onClick={() => playerActions.playSource({ type: "album", albumId: album.id })}><Icon name="play" size={18} /></button>
      </div>
      <div className="media-card__title-row"><button className="media-card__open" onClick={() => { onOpen?.(album); playerActions.openAlbum(album); }}>{album.title}</button><MenuButton ariaLabel={`专辑操作：${album.title}`} items={albumMenuItems(album)}><Icon name="more" size={16} /></MenuButton></div>
      <span>{album.artist}</span><small>{album.year || "—"} · {album.description}</small>
    </article>
  );
}

export function ArtistCard({ artist, onOpen }: { artist: Artist; onOpen?: (artist: Artist) => void }) {
  const current = usePlayerStore((state) => state.currentTrack);
  const source = usePlayerStore((state) => state.source);
  const selected = (source?.type === "artist" && source.artistId === artist.id) ||
    current.artistCredit?.contributors.some((contributor) => contributor.artistId === artist.id) ||
    current.artist === artist.name;
  return (
    <article aria-current={selected ? "true" : undefined} className={`artist-card ${selected ? "is-selected" : ""}`} data-context-id={artist.id} data-context-title={artist.name} data-context-type="artist">
      <div className="artist-card__cover">
        <button aria-label={`打开艺人 ${artist.name}`} className="media-card__open-cover" onClick={() => { onOpen?.(artist); playerActions.openArtist(artist); }}><CoverArt circle artworkUrl={artist.artworkUrl} hue={artist.hue} size="medium" title={artist.name} trackId={artist.artworkTrackId} /></button>
        <button aria-label={`播放艺人 ${artist.name}`} className="media-card__play" onClick={() => playerActions.playSource({ type: "artist", artistId: artist.id })}><Icon name="play" size={18} /></button>
      </div>
      <div className="media-card__title-row"><button className="media-card__open" onClick={() => { onOpen?.(artist); playerActions.openArtist(artist); }}>{artist.name}</button><MenuButton ariaLabel={`艺人操作：${artist.name}`} items={artistMenuItems(artist)}><Icon name="more" size={16} /></MenuButton></div>
      <span>{artist.caption}</span><small>{artist.listeners}</small>
    </article>
  );
}

export function PlaylistArtwork({
  playlist,
  size = "medium",
  showPlayCount = true,
}: {
  playlist: Playlist;
  size?: "tiny" | "small" | "medium" | "large" | "hero";
  showPlayCount?: boolean;
}) {
  return (
    <span className={`playlist-artwork playlist-artwork--${size}`}>
      <CoverArt
        artworkUrl={playlist.artworkUrl}
        hue={playlist.hue}
        label={playlist.name.slice(0, 4)}
        size={size}
        title={playlist.name}
        trackId={playlist.artworkTrackId ?? undefined}
      />
      {playlist.systemView && (
        <span aria-hidden="true" className="playlist-card__favorite-overlay"><Icon fill="currentColor" name="heart" size={size === "small" || size === "tiny" ? 18 : 44} /></span>
      )}
      {showPlayCount && playlist.playCount !== undefined && playlist.playCount > 0 && (
        <span className="playlist-card__play-count"><Icon name="headphones" size={12} />{formatCompactCount(playlist.playCount)}</span>
      )}
    </span>
  );
}

export function PlaylistCard({ playlist, onOpen }: { playlist: Playlist; onOpen?: (playlist: Playlist) => void }) {
  const source = usePlayerStore((state) => state.source);
  const playbackSource = playlist.systemView
    ? { type: "library" as const, view: playlist.systemView }
    : { type: "playlist" as const, playlistId: playlist.id };
  const selected = playlist.systemView
    ? source?.type === "library" && source.view === playlist.systemView
    : source?.type === "playlist" && source.playlistId === playlist.id;
  const capturePointerLocation = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button === 0) onOpen?.(playlist);
  };
  const captureKeyboardLocation = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") onOpen?.(playlist);
  };
  const openPlaylist = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Assistive-technology/programmatic clicks have no preceding pointer event.
    if (event.detail === 0) onOpen?.(playlist);
    playerActions.openPlaylist(playlist.id);
  };
  return (
    <article aria-current={selected ? "true" : undefined} className={`media-card playlist-card ${playlist.systemView ? "is-system-playlist" : ""} ${selected ? "is-selected" : ""}`} data-context-id={playlist.id} data-context-title={playlist.name} data-context-type={playlist.systemView ? "system-playlist" : "playlist"}>
      <div className="media-card__cover-wrap">
        <button aria-label={`打开歌单 ${playlist.name}`} className="media-card__open-cover" onClick={openPlaylist} onKeyDown={captureKeyboardLocation} onPointerDown={capturePointerLocation}>
          <PlaylistArtwork playlist={playlist} />
        </button>
        <button aria-label={`播放歌单 ${playlist.name}`} className="media-card__play" onClick={() => playerActions.playSource(playbackSource)}><Icon name="play" size={18} /></button>
      </div>
      <div className="media-card__title-row"><button className="media-card__open" onClick={openPlaylist} onKeyDown={captureKeyboardLocation} onPointerDown={capturePointerLocation}>{playlist.name}</button>{!playlist.systemView && <MenuButton ariaLabel={`歌单操作：${playlist.name}`} items={playlistMenuItems(playlist)}><Icon name="more" size={16} /></MenuButton>}</div>
      <span>{playlist.subtitle}</span><small>{playlist.count} 首歌曲{playlist.playCount ? ` · 播放 ${formatCompactCount(playlist.playCount)}` : ""}</small>
    </article>
  );
}

function formatCompactCount(value: number): string {
  if (value >= 10_000) return `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1)}万`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}千`;
  return String(Math.max(0, Math.round(value)));
}

export function CompactTrack({ index, queue, track, source }: { index: number; queue: Track[]; track: Track; source?: Parameters<typeof playerActions.playSource>[0] }) {
  const current = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const selected = current.id === track.id;
  const context = source ?? { type: "explicit" as const, trackIds: queue.map((item) => item.id) };
  return (
    <div aria-current={selected ? "true" : undefined} className={`compact-track ${selected ? "is-selected" : ""}`} data-context-id={track.id} data-context-title={track.title} data-context-type="track" data-favorite={track.liked} data-track-id={track.id}>
      <button className="compact-track__main" onClick={() => playerActions.playSource(context, track)}>
        <span className="compact-track__index">{selected && playing ? <Icon name="pause" size={13} /> : String(index + 1).padStart(2, "0")}</span>
        <CoverArt albumId={track.albumId} artworkTrackIds={track.albumArtworkTrackIds} artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} />
        <span className="compact-track__meta"><strong>{track.title}</strong><span>{track.artist}</span></span>
        <span className="compact-track__album">{track.album}</span><span className="compact-track__duration">{track.duration}</span>
      </button>
      <TrackMoreButton source={context} track={track} />
    </div>
  );
}
