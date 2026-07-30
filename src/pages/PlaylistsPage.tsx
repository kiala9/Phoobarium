import { useRef } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { useLibraryStore } from "../store/libraryStore";
import { PlaylistCard } from "../components/ui/MediaCards";
import { Icon } from "../components/ui/Icon";

export function PlaylistsPage() {
  const playlists = useLibraryStore((state) => state.playlists);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, "playlists");
  return (
    <div className="page" data-testid="page-playlists" ref={pageRef}>
      <div className="library-header">
        <div><span className="eyebrow">为你的每个时刻</span><h1>歌单</h1><p>{playlists.length} 个私人歌单</p></div>
        <button className="primary-button"><Icon name="plus" size={17} /> 新建歌单</button>
      </div>
      <div className="playlist-feature">
        <div><span className="eyebrow">智能歌单</span><h2>最近最常播放</h2><p>根据过去 30 天的 642 次播放自动更新。</p><button><Icon name="play" size={16} /> 播放歌单</button></div>
        <div className="playlist-feature__stat"><strong>30</strong><span>天</span></div>
        <div className="playlist-feature__stat"><strong>642</strong><span>次播放</span></div>
        <div className="playlist-feature__wave"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
      </div>
      <div className="media-grid media-grid--responsive">
        {playlists.map((playlist) => <PlaylistCard key={playlist.id} playlist={playlist} />)}
      </div>
    </div>
  );
}
