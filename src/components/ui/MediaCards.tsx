import type { Album, Artist, Playlist, Track } from "../../data/library";
import { playerActions } from "../../store/playerStore";
import { CoverArt } from "./CoverArt";
import { Icon } from "./Icon";

export function SectionHeader({
  title,
  subtitle,
  action = "查看全部",
}: {
  title: string;
  subtitle?: string;
  action?: string;
}) {
  return (
    <div className="section-heading">
      <div>
        <h2>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </div>
      <button>{action}<Icon name="chevron-right" size={15} /></button>
    </div>
  );
}
export function AlbumCard({ album }: { album: Album }) {
  return (
    <article className="media-card">
      <button className="media-card__cover-wrap" onClick={() => playerActions.navigate("albums")}>
        <CoverArt hue={album.hue} size="medium" title={album.title} />
        <span className="media-card__play"><Icon name="play" size={18} /></span>
      </button>
      <strong>{album.title}</strong>
      <span>{album.artist}</span>
      <small>{album.year} · {album.description}</small>
    </article>
  );
}

export function ArtistCard({ artist }: { artist: Artist }) {
  return (
    <article className="artist-card">
      <button className="artist-card__cover">
        <CoverArt circle hue={artist.hue} size="medium" title={artist.name} />
        <span className="media-card__play"><Icon name="play" size={18} /></span>
      </button>
      <strong>{artist.name}</strong>
      <span>{artist.caption}</span>
      <small>{artist.listeners}</small>
    </article>
  );
}

export function PlaylistCard({ playlist }: { playlist: Playlist }) {
  return (
    <article className="media-card playlist-card">
      <button className="media-card__cover-wrap">
        <CoverArt
          hue={playlist.hue}
          label={playlist.name.slice(0, 4)}
          size="medium"
          title={playlist.name}
        />
        <span className="media-card__play"><Icon name="play" size={18} /></span>
      </button>
      <strong>{playlist.name}</strong>
      <span>{playlist.subtitle}</span>
      <small>{playlist.count} 首歌曲</small>
    </article>
  );
}

export function CompactTrack({
  index,
  queue,
  track,
}: {
  index: number;
  queue: Track[];
  track: Track;
}) {
  return (
    <button
      className="compact-track"
      data-track-id={track.id}
      onClick={() => playerActions.playTrack(track, queue)}
    >
      <span className="compact-track__index">{String(index + 1).padStart(2, "0")}</span>
      <CoverArt hue={track.hue} size="tiny" title={track.title} />
      <span className="compact-track__meta"><strong>{track.title}</strong><span>{track.artist}</span></span>
      <span className="compact-track__album">{track.album}</span>
      <span className="compact-track__duration">{track.duration}</span>
      <Icon name="more" size={17} />
    </button>
  );
}
