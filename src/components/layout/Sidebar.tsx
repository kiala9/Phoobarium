import type { PageId } from "../../data/library";
import { libraryActions, useLibraryStore } from "../../store/libraryStore";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { Icon, type IconName } from "../ui/Icon";
import { backend } from "../../services/backend";
import { promptDialog } from "../ui/DialogSurface";

const navigation: Array<{ id: PageId; name: string; icon: IconName }> = [
  { id: "home", name: "首页", icon: "home" },
  { id: "albums", name: "专辑", icon: "disc" },
  { id: "artists", name: "艺人", icon: "artists" },
  { id: "songs", name: "歌曲", icon: "music" },
  { id: "playlists", name: "歌单", icon: "playlist" },
  { id: "search", name: "搜索", icon: "search" },
  { id: "library", name: "媒体库", icon: "music" },
  { id: "audio", name: "音频引擎", icon: "settings" },
];

export function Sidebar() {
  const activePage = usePlayerStore((state) => state.activePage);
  const playlists = useLibraryStore((state) => state.playlists);
  const summary = useLibraryStore((state) => state.summary);
  const navigationCounts: Partial<Record<PageId, number>> = {
    albums: summary.albumCount,
    artists: summary.artistCount,
    songs: summary.trackCount,
    playlists: playlists.length,
  };

  const createPlaylist = async () => {
    const name = (await promptDialog("为新歌单输入名称。", "", "新建歌单", "创建"))?.trim();
    if (!name) return;
    const playlist = await backend.playlistCreate({ name });
    await libraryActions.refreshPlaylists();
    playerActions.openPlaylist(playlist.id);
  };

  return (
    <aside className="sidebar" data-testid="sidebar">
      <div className="brand">
        <div className="brand__mark">
          <span />
          <span />
          <span />
        </div>
        <div>
          <div className="brand__name">Phoobarium</div>
          <div className="brand__edition">NEXT</div>
        </div>
      </div>
      <div className="sidebar__eyebrow">浏览</div>
      <nav className="main-nav" aria-label="主导航">
        {navigation.map((item) => {
          const count = navigationCounts[item.id];
          return <button
            aria-current={activePage === item.id ? "page" : undefined}
            className={activePage === item.id ? "main-nav__item is-active" : "main-nav__item"}
            data-page={item.id}
            data-testid={`nav-${item.id}`}
            key={item.id}
            onClick={() => playerActions.navigate(item.id)}
          >
            <Icon name={item.icon} size={19} />
            <span>{item.name}</span>
            {count !== undefined && <em data-testid={`nav-${item.id}-count`}>{count.toLocaleString("zh-CN")}</em>}
          </button>;
        })}
      </nav>
      <div className="sidebar__playlist-head">
        <span className="sidebar__eyebrow">我的歌单</span>
        <button aria-label="新建歌单" className="icon-button icon-button--quiet" onClick={() => void createPlaylist()}>
          <Icon name="plus" size={16} />
        </button>
      </div>
      <div className="sidebar-playlists">
        {playlists.slice(0, 5).map((playlist) => (
          <button
            className="sidebar-playlist"
            data-context-id={playlist.id}
            data-context-title={playlist.name}
            data-context-type={playlist.systemView ? "system-playlist" : "playlist"}
            key={playlist.id}
            onClick={() => playerActions.openPlaylist(playlist.id)}
          >
            {playlist.systemView
              ? <Icon aria-hidden="true" className="sidebar-playlist__heart" fill="currentColor" name="heart" size={12} />
              : <span className="sidebar-playlist__dot" style={{ backgroundColor: `hsl(${playlist.hue} 80% 70%)` }} />}
            <span>{playlist.name}</span>
          </button>
        ))}
      </div>
      <div className="sidebar__spacer" />
    </aside>
  );
}
