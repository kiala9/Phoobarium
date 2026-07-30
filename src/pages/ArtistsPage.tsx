import { useMemo, useRef, useState } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { ArtistCard } from "../components/ui/MediaCards";
import { deriveArtists, useLibraryStore } from "../store/libraryStore";

export function ArtistsPage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const [query, setQuery] = useState("");
  const artists = useMemo(() => {
    const all = deriveArtists(tracks);
    const normalized = query.trim().toLocaleLowerCase();
    return normalized
      ? all.filter((artist) => artist.name.toLocaleLowerCase().includes(normalized))
      : all;
  }, [query, tracks]);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, "artists");
  return (
    <div className="page" data-testid="page-artists" ref={pageRef}>
      <div className="library-header">
        <div><span className="eyebrow">资料库</span><h1>艺人</h1><p>你最近听过的音乐人</p></div>
        <label className="inline-filter"><span>筛选</span><input onChange={(event) => setQuery(event.target.value)} placeholder="输入艺人名称" value={query} /></label>
      </div>
      <div className="artist-grid">
        {artists.map((artist) => <ArtistCard artist={artist} key={artist.id} />)}
      </div>
    </div>
  );
}
