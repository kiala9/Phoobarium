import { useMemo, useRef, useState } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { deriveAlbums, useLibraryStore } from "../store/libraryStore";
import { AlbumCard } from "../components/ui/MediaCards";
import { Icon } from "../components/ui/Icon";

export function AlbumsPage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const albums = useMemo(() => deriveAlbums(tracks), [tracks]);
  const [filter, setFilter] = useState("全部");
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, filter);
  const visibleAlbums = useMemo(
    () => filter === "全部" ? albums : albums.filter((album) => album.year >= (filter === "最近添加" ? 2023 : 2018)),
    [albums, filter],
  );

  return (
    <div className="page" data-testid="page-albums" ref={pageRef}>
      <div className="library-header">
        <div><span className="eyebrow">资料库</span><h1>专辑</h1><p>{albums.length.toLocaleString("zh-CN")} 张专辑 · 按最近添加排序</p></div>
        <div className="library-actions">
          <div className="segmented">
            {["全部", "最近添加", "近十年"].map((item) => (
              <button className={filter === item ? "is-active" : ""} key={item} onClick={() => setFilter(item)}>{item}</button>
            ))}
          </div>
          <button className="sort-button"><Icon name="menu" size={16} /> 排序</button>
        </div>
      </div>
      <div className="media-grid media-grid--responsive">
        {visibleAlbums.map((album) => <AlbumCard album={album} key={album.id} />)}
      </div>
    </div>
  );
}
