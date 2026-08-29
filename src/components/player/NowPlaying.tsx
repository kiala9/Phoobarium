import { useEffect, useRef, useState } from "react";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "../ui/CoverArt";
import { Icon } from "../ui/Icon";
import { setTrackFavorite, TrackMoreButton } from "../ui/ItemActions";
import { MenuButton, MenuSurface } from "../ui/MenuSurface";
import { describeBackendError } from "../../services/backend";

const formatSeconds = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

export function NowPlaying() {
  const track = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const shuffle = usePlayerStore((state) => state.shuffle);
  const repeat = usePlayerStore((state) => state.repeat);
  const progress = usePlayerStore((state) => state.progress);
  const volume = usePlayerStore((state) => state.volume);
  const queueOpen = usePlayerStore((state) => state.queueOpen);
  const lyricsOpen = usePlayerStore((state) => state.lyricsOpen);
  const heartbeatMode = usePlayerStore((state) => state.autoplaySimilar);
  const activePlaybackOrder = usePlayerStore((state) => state.activePlaybackOrder);
  const availablePlaybackOrders = usePlayerStore((state) => state.availablePlaybackOrders);
  const commandError = usePlayerStore((state) => state.commandError);
  const activeOrder = availablePlaybackOrders.find((order) => order.id === activePlaybackOrder);
  const activeOrderSignature = `${activeOrder?.id ?? activePlaybackOrder ?? ""} ${activeOrder?.name ?? ""}`;
  const playbackOrderIsShuffle = /shuffle|random|随机/i.test(activeOrderSignature) || shuffle;
  const playbackOrderIsRepeatOne = /repeat.*(track|one)|单曲循环/i.test(activeOrderSignature) || repeat === "one";
  const playbackOrderIsDefault = /default|默认/i.test(activeOrderSignature);
  const playbackOrderIsActive = !playbackOrderIsDefault && Boolean(activePlaybackOrder);
  const playbackOrdersReady = availablePlaybackOrders.length > 0;
  const [refreshingHeartbeat, setRefreshingHeartbeat] = useState(false);
  const [heartbeatNotice, setHeartbeatNotice] = useState<{ message: string; error: boolean } | null>(null);
  const heartbeatNoticeTimer = useRef<number | null>(null);
  const [heartbeatMenuOpen, setHeartbeatMenuOpen] = useState(false);
  const heartbeatButtonRef = useRef<HTMLButtonElement>(null);
  const heartbeatMenuCloseTimer = useRef<number | undefined>(undefined);
  const cancelHeartbeatMenuClose = () => window.clearTimeout(heartbeatMenuCloseTimer.current);
  const openHeartbeatMenu = () => {
    cancelHeartbeatMenuClose();
    setHeartbeatMenuOpen(true);
  };
  const scheduleHeartbeatMenuClose = () => {
    cancelHeartbeatMenuClose();
    heartbeatMenuCloseTimer.current = window.setTimeout(() => setHeartbeatMenuOpen(false), 200);
  };
  useEffect(() => () => {
    window.clearTimeout(heartbeatMenuCloseTimer.current);
  }, []);
  const elapsed = track.seconds * progress;
  const showHeartbeatNotice = (message: string, error = false) => {
    if (heartbeatNoticeTimer.current !== null) window.clearTimeout(heartbeatNoticeTimer.current);
    setHeartbeatNotice({ message, error });
    heartbeatNoticeTimer.current = window.setTimeout(() => {
      setHeartbeatNotice(null);
      heartbeatNoticeTimer.current = null;
    }, error ? 5_000 : 3_500);
  };
  useEffect(() => () => {
    if (heartbeatNoticeTimer.current !== null) window.clearTimeout(heartbeatNoticeTimer.current);
  }, []);
  const refreshHeartbeat = async () => {
    if (refreshingHeartbeat) return;
    const startedAt = performance.now();
    setRefreshingHeartbeat(true);
    try {
      const changedCount = await playerActions.refreshAutoplaySimilar();
      showHeartbeatNotice(`心动列表已刷新，已替换 ${changedCount} 首后续歌曲`);
    } catch (error) {
      showHeartbeatNotice(describeBackendError(error), true);
    } finally {
      const remainingFeedbackMs = 900 - (performance.now() - startedAt);
      if (remainingFeedbackMs > 0) await new Promise((resolve) => window.setTimeout(resolve, remainingFeedbackMs));
      setRefreshingHeartbeat(false);
    }
  };
  const cycleCommonPlaybackOrder = () => {
    const match = (pattern: RegExp) => availablePlaybackOrders.find((order) => pattern.test(`${order.id} ${order.name}`));
    const candidates = [
      match(/default|默认/i),
      match(/shuffle.*tracks|随机.*曲目/i) ?? match(/random|shuffle|随机/i),
      match(/repeat.*(playlist|all)|列表循环|全部循环/i),
      match(/repeat.*(track|one)|单曲循环/i),
    ].filter((order, index, orders) => order && orders.findIndex((candidate) => candidate?.id === order.id) === index);
    if (candidates.length === 0) return;
    const currentIndex = candidates.findIndex((order) => order?.id === activePlaybackOrder);
    const nextOrder = candidates[(currentIndex + 1 + candidates.length) % candidates.length];
    if (nextOrder) playerActions.setPlaybackOrder(nextOrder.id);
  };

  return (
    <footer className="now-playing" data-testid="now-playing">
      {heartbeatNotice && <div className={`page-notice ${heartbeatNotice.error ? "is-error" : ""}`} role={heartbeatNotice.error ? "alert" : "status"}>{heartbeatNotice.message}</div>}
      {!heartbeatNotice && commandError && <div className="page-notice is-error" role="alert">{commandError}</div>}
      <div className="now-playing__track" key={track.id}>
        <CoverArt albumId={track.albumId} artworkTrackIds={track.albumArtworkTrackIds} artworkUrl={track.artworkUrl} hue={track.hue} size="small" title={track.title} trackId={track.id} />
        <div className="now-playing__meta">
          <strong>{track.title}</strong>
          <span>{track.artist}</span>
        </div>
        <button aria-label={track.liked ? "取消收藏" : "收藏"} className={`icon-button icon-button--quiet ${track.liked ? "is-favorite" : ""}`} onClick={() => void setTrackFavorite(track.id, !track.liked)}>
          <Icon name="heart" size={17} fill={track.liked ? "currentColor" : "none"} />
        </button>
        <span className="now-playing__more"><TrackMoreButton track={track} /></span>
      </div>
      <div className="transport">
        <div className="transport__buttons">
          <div className={`playback-mode-control ${playbackOrderIsActive ? "is-active" : ""}`}>
            <button
              aria-label={`切换播放模式，当前：${activeOrder?.name ?? "默认"}`}
              className="playback-mode-button"
              disabled={!playbackOrdersReady}
              onClick={cycleCommonPlaybackOrder}
              title={`当前：${activeOrder?.name ?? "默认"}。点击切换常用模式`}
              type="button"
            >
              <Icon name={playbackOrderIsShuffle ? "shuffle" : "repeat"} size={16} />
              {playbackOrderIsRepeatOne && <span className="repeat-one">1</span>}
            </button>
            {playbackOrdersReady && (
              <MenuButton
                ariaLabel="选择播放模式"
                className="playback-mode-menu-button"
                items={availablePlaybackOrders.map((order) => ({ id: order.id, label: order.name, checked: order.id === activePlaybackOrder, onSelect: () => playerActions.setPlaybackOrder(order.id) }))}
              >
                <Icon name="chevron-right" size={12} />
              </MenuButton>
            )}
          </div>
          <button aria-label="上一首" className="icon-button icon-button--quiet" onClick={playerActions.previous}>
            <Icon name="previous" size={19} />
          </button>
          <button
            aria-label={playing ? "暂停" : "播放"}
            className="transport__play"
            onClick={playerActions.togglePlaying}
          >
            <Icon name={playing ? "pause" : "play"} size={20} />
          </button>
          <button aria-label="下一首" className="icon-button icon-button--quiet" onClick={playerActions.next}>
            <Icon name="next" size={19} />
          </button>
        </div>
        <div className="progress-row">
          <span>{formatSeconds(elapsed)}</span>
          <input
            aria-label="播放进度"
            className="range progress-range"
            max="1"
            min="0"
            onChange={(event) => playerActions.setProgress(Number(event.target.value), "now_playing")}
            step="0.001"
            style={{ "--range-progress": `${progress * 100}%` } as React.CSSProperties}
            type="range"
            value={progress}
          />
          <span>{formatSeconds(track.seconds)}</span>
        </div>
      </div>
      <div className="now-playing__tools">
        <label
          className="volume-control"
          onWheel={(event) => {
            if (event.deltaY === 0) return;
            event.preventDefault();
            playerActions.adjustVolume(event.deltaY < 0 ? 0.02 : -0.02);
          }}
          title="悬停后滚轮调节音量"
        >
          <Icon className="volume-icon" name="volume" size={17} />
          <input
            aria-label="音量"
            aria-valuetext={`${Math.round(volume * 100)}%`}
            className="range volume-range"
            max="1"
            min="0"
            onBlur={playerActions.commitVolume}
            onChange={(event) => playerActions.setVolume(Number(event.currentTarget.value))}
            onKeyUp={playerActions.commitVolume}
            onPointerCancel={playerActions.commitVolume}
            onPointerUp={playerActions.commitVolume}
            step="0.01"
            style={{ "--range-progress": `${volume * 100}%` } as React.CSSProperties}
            type="range"
            value={volume}
          />
          <output>{Math.round(volume * 100)}</output>
        </label>
        <div className="heartbeat-menu">
          <button
            aria-busy={refreshingHeartbeat}
            aria-expanded={heartbeatMenuOpen}
            aria-haspopup="menu"
            aria-label={heartbeatMode ? "换一批心动歌曲" : "开启心动模式"}
            aria-pressed={heartbeatMode}
            className={`tool-button tool-button--label heartbeat-button ${heartbeatMode ? "is-active" : ""} ${refreshingHeartbeat ? "is-loading" : ""}`}
            disabled={refreshingHeartbeat}
            onClick={() => void refreshHeartbeat()}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && !refreshingHeartbeat) {
                event.preventDefault();
                openHeartbeatMenu();
              }
            }}
            onPointerEnter={() => { if (!refreshingHeartbeat) openHeartbeatMenu(); }}
            onPointerLeave={scheduleHeartbeatMenuClose}
            ref={heartbeatButtonRef}
            title={heartbeatMode ? "保留当前歌曲并刷新后续推荐（悬停查看选项）" : "以当前歌曲为种子生成心动队列（悬停查看选项）"}
            type="button"
          >
            <Icon name="sparkles" size={16} /><span>{refreshingHeartbeat ? "正在换一批…" : heartbeatMode ? "换一批" : "心动"}</span>
          </button>
          <MenuSurface
            anchorRef={heartbeatButtonRef}
            ariaLabel="心动模式选项"
            items={heartbeatMode
              ? [
                  { id: "refresh", label: "换一批推荐", icon: "sparkles", onSelect: () => void refreshHeartbeat() },
                  { id: "disable", label: "关闭心动模式", icon: "x", separatorBefore: true, onSelect: () => void playerActions.setAutoplaySimilar(false) },
                ]
              : [{ id: "enable", label: "开启心动模式", icon: "sparkles", onSelect: () => void refreshHeartbeat() }]}
            onClose={() => setHeartbeatMenuOpen(false)}
            onPointerEnter={cancelHeartbeatMenuClose}
            onPointerLeave={scheduleHeartbeatMenuClose}
            open={heartbeatMenuOpen}
          />
        </div>
        <button
          aria-label="待播清单"
          aria-controls="queue-drawer"
          aria-expanded={queueOpen}
          className={`tool-button tool-button--label ${queueOpen ? "is-active" : ""}`}
          data-testid="queue-toggle"
          onClick={playerActions.toggleQueue}
        >
          <Icon name="queue" size={17} /><span>队列</span>
        </button>
        <button
          aria-label="歌词"
          aria-controls="lyrics-drawer"
          aria-expanded={lyricsOpen}
          className={`tool-button tool-button--label ${lyricsOpen ? "is-active" : ""}`}
          data-testid="lyrics-toggle"
          onClick={playerActions.toggleLyrics}
        >
          <Icon name="lyrics" size={16} /><span>歌词</span>
        </button>
      </div>
    </footer>
  );
}
