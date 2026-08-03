import { useEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Album, Artist } from "../../data/library";
import { usePagedCollectionTracks } from "../../hooks/usePagedLibrary";
import { useMotionIn } from "../../hooks/useMotionIn";
import type { PlaybackSource } from "../../services/backend";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "../ui/CoverArt";
import { Icon } from "../ui/Icon";
import { albumMenuItems, artistMenuItems, TrackMoreButton } from "../ui/ItemActions";
import { MenuButton } from "../ui/MenuSurface";

const ROW_HEIGHT = 58;

type CollectionDetailProps =
  | { kind: "album"; item: Album }
  | { kind: "artist"; item: Artist };

export function CollectionDetail(props: CollectionDetailProps) {
  const isAlbum = props.kind === "album";
  const item = props.item;
  const source: PlaybackSource = props.kind === "album"
    ? { type: "album", albumId: props.item.id }
    : { type: "artist", artistId: props.item.id };
  const tracks = usePagedCollectionTracks(source);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const listRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, `${props.kind}:${item.id}`);
  const virtualizer = useVirtualizer({
    count: tracks.items.length + (tracks.hasMore || tracks.loading || Boolean(tracks.error) ? 1 : 0),
    estimateSize: () => ROW_HEIGHT,
    getScrollElement: () => listRef.current,
    overscan: 10,
  });
  const virtualRows = virtualizer.getVirtualItems();

  useEffect(() => {
    if (virtualRows[virtualRows.length - 1]?.index === tracks.items.length && tracks.hasMore && !tracks.loading) {
      tracks.loadMore();
    }
  }, [tracks, virtualRows]);

  const title = props.kind === "album" ? props.item.title : props.item.name;
  const subtitle = props.kind === "album"
    ? `${props.item.artist} · ${props.item.year || "年份未知"}`
    : `${props.item.caption} · ${props.item.listeners}`;
  const artworkTrackId = item.artworkTrackId;
  const albumArtworkTrackIds = props.kind === "album" ? props.item.artworkTrackIds ?? props.item.trackIds : undefined;
  const menuItems = props.kind === "album" ? albumMenuItems(props.item) : artistMenuItems(props.item);
  const close = () => isAlbum ? playerActions.openAlbum(null) : playerActions.openArtist(null);
  const visibleTotal = tracks.loading && tracks.total === 0 && "trackCount" in item
    ? item.trackCount
    : tracks.total;

  return (
    <div className="page page-playlist-detail page-collection-detail page-library-browser" data-testid={`page-${props.kind}-detail`} ref={pageRef}>
      <header className="playlist-detail__header collection-detail__header">
        <button aria-label={`返回${isAlbum ? "专辑" : "艺人"}`} className="icon-button icon-button--quiet" onClick={close}><Icon name="chevron-left" size={18} /></button>
        <CoverArt albumId={isAlbum ? item.id : undefined} artworkTrackIds={albumArtworkTrackIds} circle={!isAlbum} hue={item.hue} size="medium" title={title} trackId={artworkTrackId} />
        <div>
          <span className="eyebrow">{isAlbum ? "专辑" : "艺人"}</span>
          <h1>{title}</h1>
          <p>{subtitle} · {visibleTotal.toLocaleString("zh-CN")} 首歌曲</p>
          <div className="playlist-detail__actions">
            <button className="primary-button" disabled={!tracks.loading && tracks.total === 0} onClick={() => playerActions.playSource(source)}><Icon name="play" size={16} />播放{isAlbum ? "专辑" : "艺人"}</button>
            <MenuButton ariaLabel={`${isAlbum ? "专辑" : "艺人"}操作：${title}`} items={menuItems}><Icon name="more" size={18} /></MenuButton>
          </div>
        </div>
      </header>
      <div className="song-table-head"><span>#</span><span>标题</span><span>专辑</span><span>年份</span><span>类型</span><span><Icon name="music" size={15} /></span></div>
      <div className="song-list" ref={listRef}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualRows.map((row) => {
            const track = tracks.items[row.index];
            if (!track) return <div className="virtual-load-row" key="load" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>{tracks.error ? <><span>曲目载入失败：{tracks.error}</span><button onClick={tracks.reload}>重试</button></> : "正在载入曲目…"}</div>;
            const selected = track.id === currentTrack.id;
            return (
              <div aria-current={selected ? "true" : undefined} className={`song-row ${selected ? "is-selected" : ""}`} data-context-id={track.id} data-context-title={track.title} data-context-type="track" data-track-id={track.id} key={track.id} onDoubleClick={() => playerActions.playSource(source, track)} role="row" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>
                <span className="song-row__index">{row.index + 1}</span>
                <button className="song-row__title" onClick={() => playerActions.playSource(source, track)}><CoverArt albumId={isAlbum ? item.id : track.albumId} artworkTrackIds={isAlbum ? albumArtworkTrackIds : track.albumArtworkTrackIds} artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} /><span><strong>{track.title}</strong><small>{track.artist}</small></span></button>
                <span>{track.album}</span><span>{track.year || "—"}</span><span>{track.genre}</span>
                <span className="song-row__duration">{track.duration}<TrackMoreButton source={source} track={track} /></span>
              </div>
            );
          })}
        </div>
      </div>
      {tracks.error && tracks.items.length > 0 && <div className="page-notice" role="alert">{tracks.error}</div>}
    </div>
  );
}
