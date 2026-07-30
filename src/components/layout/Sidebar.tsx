import { useEffect, useState } from "react";
import type { PageId } from "../../data/library";
import { backend, type BridgeStatus } from "../../services/backend";
import { useLibraryStore } from "../../store/libraryStore";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { Icon, type IconName } from "../ui/Icon";

const navigation: Array<{ id: PageId; name: string; icon: IconName }> = [
  { id: "home", name: "首页", icon: "home" },
  { id: "albums", name: "专辑", icon: "disc" },
  { id: "artists", name: "艺人", icon: "artists" },
  { id: "songs", name: "歌曲", icon: "music" },
  { id: "playlists", name: "歌单", icon: "playlist" },
  { id: "search", name: "搜索", icon: "search" },
];

export function Sidebar() {
  const activePage = usePlayerStore((state) => state.activePage);
  const playlists = useLibraryStore((state) => state.playlists);
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [libraryCount, setLibraryCount] = useState(5_000);
  const [installing, setInstalling] = useState(false);
  const connected = bridge?.state === "connected";

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const status = await backend.getBridgeStatus();
        if (active) setBridge(status);
      } catch (error) {
        console.error("Unable to read Bridge status", error);
      }
    };
    void backend.getAppBootstrap().then((payload) => {
      if (active) setLibraryCount(payload.library.trackCount);
    });
    void refresh();
    const interval = window.setInterval(refresh, 2_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  const installBridge = async () => {
    if (!window.confirm("将 Foobaka Bridge 安装到已发现的 foobar2000，并备份旧版本？")) return;
    setInstalling(true);
    try {
      const result = await backend.installBridgeComponent(true);
      window.alert(
        result.restartRequired
          ? "Bridge 已安装。请重启 foobar2000，Foobaka 会自动重连。"
          : "Bridge 已安装。",
      );
    } catch (error) {
      window.alert(`Bridge 安装失败：${String(error)}`);
    } finally {
      setInstalling(false);
    }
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
          <div className="brand__name">Foobaka</div>
          <div className="brand__edition">NEXT</div>
        </div>
      </div>
      <div className="sidebar__eyebrow">浏览</div>
      <nav className="main-nav" aria-label="主导航">
        {navigation.map((item) => (
          <button
            aria-current={activePage === item.id ? "page" : undefined}
            className={activePage === item.id ? "main-nav__item is-active" : "main-nav__item"}
            data-page={item.id}
            data-testid={`nav-${item.id}`}
            key={item.id}
            onClick={() => playerActions.navigate(item.id)}
          >
            <Icon name={item.icon} size={19} />
            <span>{item.name}</span>
            {item.id === "songs" && <em>{libraryCount.toLocaleString()}</em>}
          </button>
        ))}
      </nav>
      <div className="sidebar__playlist-head">
        <span className="sidebar__eyebrow">我的歌单</span>
        <button aria-label="新建歌单" className="icon-button icon-button--quiet">
          <Icon name="plus" size={16} />
        </button>
      </div>
      <div className="sidebar-playlists">
        {playlists.slice(0, 5).map((playlist) => (
          <button
            className="sidebar-playlist"
            key={playlist.id}
            onClick={() => playerActions.navigate("playlists")}
          >
            <span className="sidebar-playlist__dot" style={{ backgroundColor: `hsl(${playlist.hue} 80% 70%)` }} />
            <span>{playlist.name}</span>
          </button>
        ))}
      </div>
      <div className="sidebar__spacer" />
      <div className={`bridge-status ${connected ? "is-connected" : "is-offline"}`}>
        <span className="bridge-status__light" />
        <div>
          <strong>foobar2000</strong>
          <small>
            {connected
              ? `Bridge 已连接 · v${bridge?.protocolVersion ?? 1}`
              : bridge?.lastError ?? "Bridge 等待连接"}
          </small>
        </div>
        {!connected && (
          <button className="bridge-status__install" disabled={installing} onClick={() => void installBridge()}>
            {installing ? "安装中" : "安装"}
          </button>
        )}
      </div>
      <button className="sidebar-settings">
        <Icon name="settings" size={18} />
        <span>设置</span>
        <span className="sidebar-settings__shortcut">⌘,</span>
      </button>
    </aside>
  );
}
