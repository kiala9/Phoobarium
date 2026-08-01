import { useRef } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { usePagedAlbums, usePagedArtists, usePagedTracks } from "../hooks/usePagedLibrary";
import { playerActions, usePlayerStore } from "../store/playerStore";
import { AlbumCard, ArtistCard, CompactTrack, SectionHeader } from "../components/ui/MediaCards";
import { Icon } from "../components/ui/Icon";

const suggestions = ["午夜", "City Pop", "宇多田光", "安静工作", "2025 新歌"];

export function SearchPage() {
  const query = usePlayerStore((state) => state.searchQuery);
  const results = usePagedTracks({ query: query || undefined, view: query ? "search" : "recent", sort: "relevance:desc" }, 60);
  const albums = usePagedAlbums({ query: query || undefined, sort: "relevance:desc" }, 24);
  const artists = usePagedArtists({ query: query || undefined, sort: "relevance:desc" }, 24);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, query);
  const title = query ? `“${query}” 的搜索结果` : "在资料库中搜索";
  const source = query ? { type: "search" as const, query } : { type: "library" as const, view: "recent" };
  return (
    <div className="page" data-testid="page-search" ref={pageRef}>
      <div className="search-page-header"><span className="eyebrow">搜索</span><h1>{title}</h1><p>{query ? `找到 ${results.total.toLocaleString("zh-CN")} 个结果` : "试试歌曲、艺人、专辑或歌单名称"}</p></div>
      {!query && <div className="search-suggestions">{suggestions.map((item, index) => (
        <button key={item} onClick={() => playerActions.setSearchQuery(item)}><span style={{ "--suggestion-hue": 190 + index * 32 } as React.CSSProperties}><Icon name={index % 2 ? "disc" : "music"} size={22} /></span>{item}</button>
      ))}</div>}
      <section className="search-results">
        <SectionHeader action="查看歌曲" onAction={() => playerActions.navigate("songs")} subtitle={query ? "按相关度排序" : "来自最近播放"} title="歌曲" />
        <div className="compact-track-list">
          {results.items.slice(0, 8).map((track, index) => <CompactTrack index={index} key={track.id} queue={results.items} source={source} track={track} />)}
          {!results.loading && results.items.length === 0 && <div className="library-empty">没有找到匹配的歌曲。</div>}
        </div>
      </section>
      <section className="shelf">
        <SectionHeader action="查看专辑" onAction={() => playerActions.navigate("albums")} title="专辑与艺人" />
        <div className="search-mixed-grid">{albums.items.slice(0, 3).map((album) => <AlbumCard album={album} key={album.id} />)}{artists.items.slice(0, 2).map((artist) => <ArtistCard artist={artist} key={artist.id} />)}</div>
      </section>
    </div>
  );
}
