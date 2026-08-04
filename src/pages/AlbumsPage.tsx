import { useRef, useState } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { usePagedAlbums } from "../hooks/usePagedLibrary";
import { AlbumCard } from "../components/ui/MediaCards";
import { Select } from "../components/ui/MenuSurface";
import { VirtualMediaGrid, type VirtualMediaGridHandle } from "../components/ui/VirtualMediaGrid";
import { useLibraryStore } from "../store/libraryStore";
import { usePlayerStore } from "../store/playerStore";
import { CollectionDetail } from "../components/library/CollectionDetail";
import { getViewControl, makeViewKey, saveViewControl } from "../lib/viewMemory";
import type { ViewMemorySnapshot } from "../lib/viewMemory";

const options = [
  { value: "recent:desc", label: "最近添加" },
  { value: "title:asc", label: "标题 A–Z" },
  { value: "artist:asc", label: "艺人 A–Z" },
  { value: "year:desc", label: "年份（新到旧）" },
  { value: "trackCount:desc", label: "曲目最多" },
];

const formatDuration = (durationMs: number) => {
  const hours = Math.floor(durationMs / 3_600_000);
  const days = Math.floor(hours / 24);
  return days > 0 ? `${days} 天 ${hours % 24} 小时` : `${hours} 小时`;
};

export function AlbumsPage() {
  const [sort, setSort] = useState(() => getViewControl("controls:albums:sort", "recent:desc"));
  const summary = useLibraryStore((state) => state.summary);
  const activeAlbum = usePlayerStore((state) => state.activeAlbum);
  const albums = usePagedAlbums({ sort });
  const pageRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<VirtualMediaGridHandle>(null);
  const returnLocationRef = useRef<ViewMemorySnapshot | null>(null);
  const viewKey = makeViewKey(["albums", sort]);
  const changeSort = (value: string) => {
    saveViewControl("controls:albums:sort", value);
    setSort(value);
  };
  useMotionIn(pageRef, sort, { duration: 140, easing: "cubic-bezier(.16,1,.3,1)", initialOpacity: .72, translateY: 4, scale: .998 });
  if (activeAlbum) return <CollectionDetail item={activeAlbum} kind="album" />;
  return (
    <div className="page page-virtual-library page-library-browser" data-testid="page-albums" ref={pageRef}>
      <div className="library-header">
        <div><span className="eyebrow">资料库</span><h1>专辑</h1><p>{summary.albumCount.toLocaleString("zh-CN")} 张专辑 · {summary.trackCount.toLocaleString("zh-CN")} 首歌曲 · {formatDuration(summary.totalDurationMs)} · {options.find((item) => item.value === sort)?.label}</p></div>
        <div className="library-actions"><Select ariaLabel="专辑排序" className="sort-button custom-select" onChange={changeSort} options={options} value={sort} /></div>
      </div>
      {albums.error && <div className="library-empty">专辑载入失败：{albums.error}<button onClick={albums.reload}>重试</button></div>}
      <VirtualMediaGrid ensureLoadedThrough={albums.ensureLoadedThrough} ref={gridRef} hasMore={albums.hasMore} itemKey={(album) => album.id} items={albums.items} loading={albums.loading} onEndReached={albums.loadMore} renderItem={(album) => <AlbumCard album={album} onOpen={() => { returnLocationRef.current = gridRef.current?.saveSnapshot(album.id) ?? null; }} />} returnLocation={returnLocationRef.current} viewKey={viewKey} />
    </div>
  );
}
