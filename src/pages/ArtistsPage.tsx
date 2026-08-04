import { useRef, useState } from "react";
import { ArtistCard } from "../components/ui/MediaCards";
import { Select } from "../components/ui/MenuSurface";
import { VirtualMediaGrid, type VirtualMediaGridHandle } from "../components/ui/VirtualMediaGrid";
import { usePagedArtists } from "../hooks/usePagedLibrary";
import { useMotionIn } from "../hooks/useMotionIn";
import { useLibraryStore } from "../store/libraryStore";
import { usePlayerStore } from "../store/playerStore";
import { CollectionDetail } from "../components/library/CollectionDetail";
import { getViewControl, makeViewKey, saveViewControl } from "../lib/viewMemory";
import type { ViewMemorySnapshot } from "../lib/viewMemory";

const sortOptions = [
  { value: "name:asc", label: "名称 A–Z" },
  { value: "trackCount:desc", label: "曲目最多" },
  { value: "albumCount:desc", label: "专辑最多" },
];

export function ArtistsPage() {
  const [query, setQuery] = useState(() => getViewControl("controls:artists:query", ""));
  const [sort, setSort] = useState(() => getViewControl("controls:artists:sort", "name:asc"));
  const summary = useLibraryStore((state) => state.summary);
  const activeArtist = usePlayerStore((state) => state.activeArtist);
  const artists = usePagedArtists({ query: query || undefined, sort });
  const pageRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<VirtualMediaGridHandle>(null);
  const returnLocationRef = useRef<ViewMemorySnapshot | null>(null);
  const viewKey = makeViewKey(["artists", query, sort]);
  const changeQuery = (value: string) => {
    saveViewControl("controls:artists:query", value);
    setQuery(value);
  };
  const changeSort = (value: string) => {
    saveViewControl("controls:artists:sort", value);
    setSort(value);
  };
  useMotionIn(pageRef, "artists", { duration: 140, easing: "cubic-bezier(.16,1,.3,1)", initialOpacity: .72, translateY: 4, scale: .998 });
  if (activeArtist) return <CollectionDetail item={activeArtist} kind="artist" />;
  return (
    <div className="page page-virtual-library page-library-browser" data-testid="page-artists" ref={pageRef}>
      <div className="library-header">
        <div><span className="eyebrow">资料库</span><h1>艺人</h1><p>{summary.artistCount.toLocaleString("zh-CN")} 位艺人 · {summary.albumCount.toLocaleString("zh-CN")} 张专辑 · {summary.trackCount.toLocaleString("zh-CN")} 首歌曲</p></div>
        <div className="library-actions"><label className="inline-filter"><span>筛选</span><input onChange={(event) => changeQuery(event.target.value)} placeholder="输入艺人名称" value={query} /></label><Select ariaLabel="艺人排序" className="sort-button custom-select" onChange={changeSort} options={sortOptions} value={sort} /></div>
      </div>
      {artists.error && <div className="library-empty">艺人载入失败：{artists.error}<button onClick={artists.reload}>重试</button></div>}
      <VirtualMediaGrid ensureLoadedThrough={artists.ensureLoadedThrough} ref={gridRef} hasMore={artists.hasMore} itemKey={(artist) => artist.id} items={artists.items} loading={artists.loading} onEndReached={artists.loadMore} renderItem={(artist) => <ArtistCard artist={artist} onOpen={() => { returnLocationRef.current = gridRef.current?.saveSnapshot(artist.id) ?? null; }} />} returnLocation={returnLocationRef.current} variant="artist" viewKey={viewKey} />
    </div>
  );
}
