import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../ui/Icon";
import { playerActions, usePlayerStore } from "../../store/playerStore";

const pageNames = {
  home: "首页",
  albums: "专辑",
  artists: "艺人",
  songs: "歌曲",
  playlists: "歌单",
  search: "搜索",
  library: "媒体库",
  audio: "音频引擎",
};

export function TitleBar() {
  const activePage = usePlayerStore((state) => state.activePage);
  const searchQuery = usePlayerStore((state) => state.searchQuery);
  const searchRef = useRef<HTMLInputElement>(null);
  const [maximized, setMaximized] = useState(false);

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

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const appWindow = getCurrentWindow();
    let active = true;
    let unlisten: (() => void) | undefined;
    let refreshTimer: number | undefined;
    let refreshInFlight = false;
    const refresh = async () => {
      if (refreshInFlight) return;
      refreshInFlight = true;
      try {
        const next = await appWindow.isMaximized();
        if (active) setMaximized(next);
      } finally {
        refreshInFlight = false;
      }
    };
    const scheduleRefresh = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        void refresh();
      }, 90);
    };
    void refresh();
    void appWindow.onResized(scheduleRefresh).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    });
    return () => {
      active = false;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      unlisten?.();
    };
  }, []);

  const controlWindow = (action: "close" | "minimize" | "toggleMaximize") => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const appWindow = getCurrentWindow();
    void appWindow[action]();
  };

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-brand" aria-label={`Phoobarium / ${pageNames[activePage]}`}>
        <span>Phoobarium</span>
        <span aria-hidden="true" className="titlebar-brand__divider">/</span>
        <span className="titlebar-brand__current">{pageNames[activePage]}</span>
      </div>
      <div className="titlebar__history">
        <button aria-label="后退（暂无历史记录）" className="icon-button icon-button--quiet" disabled>
          <Icon name="chevron-left" size={17} />
        </button>
        <button aria-label="前进（暂无历史记录）" className="icon-button icon-button--quiet" disabled>
          <Icon name="chevron-right" size={17} />
        </button>
      </div>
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
        <kbd>Ctrl K</kbd>
      </label>
      <button aria-label="打开音频引擎" className="native-ui-button" onClick={() => playerActions.navigate("audio")}>
        <span className="native-ui-button__pulse" />
        Phoobarium
      </button>
      <div className="window-controls" aria-label="窗口控制">
        <button aria-label="最小化" className="window-control window-control--minimize" onClick={() => controlWindow("minimize")}>
          <span aria-hidden="true"></span>
        </button>
        <button aria-label="最大化" className="window-control window-control--maximize" onClick={() => controlWindow("toggleMaximize")}>
          <span aria-hidden="true">{maximized ? "" : ""}</span>
        </button>
        <button aria-label="关闭" className="window-control window-control--close" onClick={() => controlWindow("close")}>
          <span aria-hidden="true"></span>
        </button>
      </div>
    </header>
  );
}
