import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "../ui/CoverArt";
import { Icon } from "../ui/Icon";

export function QueueDrawer() {
  const open = usePlayerStore((state) => state.queueOpen);
  const queue = usePlayerStore((state) => state.queue);
  const current = usePlayerStore((state) => state.currentTrack);

  if (!open) return null;

  return (
    <aside className="drawer queue-drawer" data-testid="queue-drawer">
      <div className="drawer__header">
        <div>
          <span className="eyebrow">播放队列</span>
          <h2>接下来播放</h2>
        </div>
        <button aria-label="关闭待播清单" className="icon-button" onClick={playerActions.toggleQueue}>
          <Icon name="x" size={18} />
        </button>
      </div>
      <div className="queue-now">
        <span className="eyebrow">正在播放</span>
        <div className="queue-row is-current">
          <CoverArt hue={current.hue} size="small" title={current.title} />
          <div>
            <strong>{current.title}</strong>
            <span>{current.artist}</span>
          </div>
          <div className="playing-bars"><i /><i /><i /></div>
        </div>
      </div>
      <div className="queue-section">
        <div className="queue-section__label">
          <span className="eyebrow">接下来</span>
          <button>清除</button>
        </div>
        {queue.slice(1).map((track, index) => (
          <button
            className="queue-row"
            data-track-id={track.id}
            key={track.id}
            onClick={() => playerActions.playTrack(track, queue)}
          >
            <span className="queue-row__number">{index + 1}</span>
            <CoverArt hue={track.hue} size="tiny" title={track.title} />
            <span className="queue-row__meta">
              <strong>{track.title}</strong>
              <span>{track.artist}</span>
            </span>
            <span className="queue-row__duration">{track.duration}</span>
          </button>
        ))}
      </div>
      <button className="queue-autoplay">
        <span><Icon name="sparkles" size={17} /> 自动播放相似歌曲</span>
        <i />
      </button>
    </aside>
  );
}
