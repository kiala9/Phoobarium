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

export function AlbumCard({ album }: { album: Album }) {
  const current = usePlayerStore((state) => state.currentTrack);
  const source = usePlayerStore((state) => state.source);
  const selected = (source?.type === "album" && source.albumId === album.id) || current.album === album.title;
  return (
    <article aria-current={selected ? "true" : undefined} className={`media-card ${selected ? "is-selected" : ""}`} data-context-id={album.id} data-context-title={album.title} data-context-type="album">
      <div className="media-card__cover-wrap">
        <button aria-label={`打开专辑 ${album.title}`} className="media-card__open-cover" onClick={() => playerActions.openAlbum(album)}><CoverArt hue={album.hue} size="medium" title={album.title} trackId={album.artworkTrackId} /></button>
        <button aria-label={`播放专辑 ${album.title}`} className="media-card__play" onClick={() => playerActions.playSource({ type: "album", albumId: album.id })}><Icon name="play" size={18} /></button>
      </div>
      <div className="media-card__title-row"><button className="media-card__open" onClick={() => playerActions.openAlbum(album)}>{album.title}</button><MenuButton ariaLabel={`专辑操作：${album.title}`} items={albumMenuItems(album)}><Icon name="more" size={16} /></MenuButton></div>
      <span>{album.artist}</span><small>{album.year || "—"} · {album.description}</small>
    </article>
  );
}

export function ArtistCard({ artist }: { artist: Artist }) {
  const current = usePlayerStore((state) => state.currentTrack);
  const source = usePlayerStore((state) => state.source);
  const selected = (source?.type === "artist" && source.artistId === artist.id) || current.artist === artist.name;
  return (
    <article aria-current={selected ? "true" : undefined} className={`artist-card ${selected ? "is-selected" : ""}`} data-context-id={artist.id} data-context-title={artist.name} data-context-type="artist">
      <div className="artist-card__cover">
        <button aria-label={`打开艺人 ${artist.name}`} className="media-card__open-cover" onClick={() => playerActions.openArtist(artist)}><CoverArt circle hue={artist.hue} size="medium" title={artist.name} trackId={artist.artworkTrackId} /></button>
        <button aria-label={`播放艺人 ${artist.name}`} className="media-card__play" onClick={() => playerActions.playSource({ type: "artist", artistId: artist.id })}><Icon name="play" size={18} /></button>
      </div>
      <div className="media-card__title-row"><button className="media-card__open" onClick={() => playerActions.openArtist(artist)}>{artist.name}</button><MenuButton ariaLabel={`艺人操作：${artist.name}`} items={artistMenuItems(artist)}><Icon name="more" size={16} /></MenuButton></div>
      <span>{artist.caption}</span><small>{artist.listeners}</small>
    </article>
  );
}

export function PlaylistCard({ playlist }: { playlist: Playlist }) {
  const source = usePlayerStore((state) => state.source);
  const selected = source?.type === "playlist" && source.playlistId === playlist.id;
  return (
    <article aria-current={selected ? "true" : undefined} className={`media-card playlist-card ${selected ? "is-selected" : ""}`} data-context-id={playlist.id} data-context-title={playlist.name} data-context-type="playlist">
      <button aria-label={`播放歌单 ${playlist.name}`} className="media-card__cover-wrap" onClick={() => playerActions.playSource({ type: "playlist", playlistId: playlist.id })}>
        <CoverArt hue={playlist.hue} label={playlist.name.slice(0, 4)} size="medium" title={playlist.name} />
        <span className="media-card__play"><Icon name="play" size={18} /></span>
      </button>
      <div className="media-card__title-row"><button className="media-card__open" onClick={() => playerActions.openPlaylist(playlist.id)}>{playlist.name}</button><MenuButton ariaLabel={`歌单操作：${playlist.name}`} items={playlistMenuItems(playlist)}><Icon name="more" size={16} /></MenuButton></div>
      <span>{playlist.subtitle}</span><small>{playlist.count} 首歌曲</small>
    </article>
  );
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
        <CoverArt artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} />
        <span className="compact-track__meta"><strong>{track.title}</strong><span>{track.artist}</span></span>
        <span className="compact-track__album">{track.album}</span><span className="compact-track__duration">{track.duration}</span>
      </button>
      <TrackMoreButton source={context} track={track} />
    </div>
  );
}
