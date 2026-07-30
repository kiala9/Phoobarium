import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "../ui/CoverArt";
import { Icon } from "../ui/Icon";

export function NowPlaying() {
  const track = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const shuffle = usePlayerStore((state) => state.shuffle);
  const repeat = usePlayerStore((state) => state.repeat);
  const progress = usePlayerStore((state) => state.progress);
  const volume = usePlayerStore((state) => state.volume);
  const queueOpen = usePlayerStore((state) => state.queueOpen);
  const lyricsOpen = usePlayerStore((state) => state.lyricsOpen);

  return (
    <footer className="now-playing" data-testid="now-playing">
      <div className="now-playing__track">
        <CoverArt hue={track.hue} size="small" title={track.title} />
        <div className="now-playing__meta">
          <strong>{track.title}</strong>
          <span>{track.artist}</span>
        </div>
        <button aria-label="喜欢" className={`icon-button icon-button--quiet ${track.liked ? "is-favorite" : ""}`}>
          <Icon name="heart" size={17} fill={track.liked ? "currentColor" : "none"} />
        </button>
      </div>
      <div className="transport">
        <div className="transport__buttons">
          <button
            aria-label="随机播放"
            className={`icon-button icon-button--quiet ${shuffle ? "is-active" : ""}`}
            onClick={playerActions.toggleShuffle}
          >
            <Icon name="shuffle" size={16} />
          </button>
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
          <button
            aria-label="循环模式"
            className={`icon-button icon-button--quiet ${repeat !== "off" ? "is-active" : ""}`}
            onClick={playerActions.cycleRepeat}
          >
            <Icon name="repeat" size={16} />
            {repeat === "one" && <span className="repeat-one">1</span>}
          </button>
        </div>
        <div className="progress-row">
          <span>1:24</span>
          <input
            aria-label="播放进度"
            className="range progress-range"
            max="1"
            min="0"
            onChange={(event) => playerActions.setProgress(Number(event.target.value))}
            step="0.001"
            style={{ "--range-progress": `${progress * 100}%` } as React.CSSProperties}
            type="range"
            value={progress}
          />
          <span>-{track.duration}</span>
        </div>
      </div>
      <div className="now-playing__tools">
        <button
          aria-label="歌词"
          className={`tool-button ${lyricsOpen ? "is-active" : ""}`}
          data-testid="lyrics-toggle"
          onClick={playerActions.toggleLyrics}
        >
          <Icon name="lyrics" size={17} />
        </button>
        <button
          aria-label="待播清单"
          className={`tool-button ${queueOpen ? "is-active" : ""}`}
          data-testid="queue-toggle"
          onClick={playerActions.toggleQueue}
        >
          <Icon name="queue" size={18} />
        </button>
        <Icon className="volume-icon" name="volume" size={17} />
        <input
          aria-label="音量"
          className="range volume-range"
          max="1"
          min="0"
          onChange={(event) => playerActions.setVolume(Number(event.target.value))}
          step="0.01"
          style={{ "--range-progress": `${volume * 100}%` } as React.CSSProperties}
          type="range"
          value={volume}
        />
        <button aria-label="全屏播放" className="tool-button">
          <Icon name="maximize" size={16} />
        </button>
      </div>
    </footer>
  );
}
