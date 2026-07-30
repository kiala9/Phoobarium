import { useMemo, useRef } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { deriveAlbums, deriveArtists, useLibraryStore } from "../store/libraryStore";
import { usePlayerStore } from "../store/playerStore";
import { AlbumCard, ArtistCard, CompactTrack, SectionHeader } from "../components/ui/MediaCards";
import { Icon } from "../components/ui/Icon";

export function SearchPage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const albums = useMemo(() => deriveAlbums(tracks), [tracks]);
  const artists = useMemo(() => deriveArtists(tracks), [tracks]);
  const query = usePlayerStore((state) => state.searchQuery);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, query);
  const results = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return tracks.slice(0, 6);
    return tracks.filter((track) =>
      `${track.title} ${track.artist} ${track.album}`.toLocaleLowerCase().includes(normalized),
    ).slice(0, 8);
  }, [query, tracks]);
  const title = query ? `“${query}” 的搜索结果` : "在资料库中搜索";

  return (
    <div className="page" data-testid="page-search" ref={pageRef}>
      <div className="search-page-header"><span className="eyebrow">搜索</span><h1>{title}</h1><p>{query ? `找到 ${results.length} 个最相关结果` : "试试歌曲、艺人、专辑或歌单名称"}</p></div>
      {!query && (
        <div className="search-suggestions">
          {["午夜", "City Pop", "宇多田光", "安静工作", "2025 新歌"].map((item, index) => (
            <button key={item}><span style={{ "--suggestion-hue": 190 + index * 32 } as React.CSSProperties}><Icon name={index % 2 ? "disc" : "music"} size={22} /></span>{item}</button>
          ))}
        </div>
      )}
      <section className="search-results">
        <SectionHeader action="查看歌曲" subtitle={query ? "按相关度排序" : "来自最近播放"} title="歌曲" />
        <div className="compact-track-list">
          {results.slice(0, 5).map((track, index) => <CompactTrack index={index} key={track.id} queue={results} track={track} />)}
        </div>
      </section>
      <section className="shelf">
        <SectionHeader title="专辑与艺人" />
        <div className="search-mixed-grid">
          {albums.slice(0, 3).map((album) => <AlbumCard album={album} key={album.id} />)}
          {artists.slice(0, 2).map((artist) => <ArtistCard artist={artist} key={artist.id} />)}
        </div>
      </section>
    </div>
  );
}
