import { useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../ui/Icon";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { backend } from "../../services/backend";

const pageNames = {
  home: "首页",
  albums: "专辑",
  artists: "艺人",
  songs: "歌曲",
  playlists: "歌单",
  search: "搜索",
};

export function TitleBar() {
  const activePage = usePlayerStore((state) => state.activePage);
  const searchQuery = usePlayerStore((state) => state.searchQuery);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const controlWindow = (action: "close" | "minimize" | "toggleMaximize") => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const appWindow = getCurrentWindow();
    void appWindow[action]();
  };

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="window-lights" aria-label="窗口控制">
        <button aria-label="关闭" className="window-light window-light--close" onClick={() => controlWindow("close")} />
        <button aria-label="最小化" className="window-light window-light--minimize" onClick={() => controlWindow("minimize")} />
        <button aria-label="最大化" className="window-light window-light--maximize" onClick={() => controlWindow("toggleMaximize")} />
      </div>
      <div className="titlebar__history">
        <button aria-label="后退" className="icon-button icon-button--quiet">
          <Icon name="chevron-left" size={17} />
        </button>
        <button aria-label="前进" className="icon-button icon-button--quiet">
          <Icon name="chevron-right" size={17} />
        </button>
      </div>
      <span className="titlebar__crumb">资料库</span>
      <span className="titlebar__divider">/</span>
      <span className="titlebar__current">{pageNames[activePage]}</span>
      <label className="titlebar-search">
        <Icon name="search" size={15} />
        <input
          data-testid="search-input"
          onChange={(event) => playerActions.setSearchQuery(event.target.value)}
          onFocus={() => playerActions.navigate("search")}
          placeholder="搜索你的音乐"
          ref={searchRef}
          value={searchQuery}
        />
        <kbd>⌘ K</kbd>
      </label>
      <button aria-label="显示 foobar2000 窗口" className="native-ui-button" onClick={() => void backend.showNativeUi()}>
        <span className="native-ui-button__pulse" />
        foobar
      </button>
      <div className="profile-avatar" aria-label="用户 Kiala">
        K
      </div>
    </header>
  );
}
