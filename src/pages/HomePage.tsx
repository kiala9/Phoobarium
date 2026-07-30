import { useMemo, useRef } from "react";
import { useMotionIn } from "../hooks/useMotionIn";
import { playerActions } from "../store/playerStore";
import { deriveAlbums, deriveArtists, useLibraryStore } from "../store/libraryStore";
import { LiquidCanvas } from "../components/visual/LiquidCanvas";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { AlbumCard, ArtistCard, SectionHeader } from "../components/ui/MediaCards";

export function HomePage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const playlists = useLibraryStore((state) => state.playlists);
  const albums = useMemo(() => deriveAlbums(tracks), [tracks]);
  const artists = useMemo(() => deriveArtists(tracks), [tracks]);
  const dailyTracks = tracks.slice(0, 50);
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, "home");

  return (
    <div className="page page-home" data-testid="page-home" ref={pageRef}>
      <div className="page-intro">
        <div>
          <span className="eyebrow">7 月 30 日 · 星期四</span>
          <h1>晚上好，Kiala</h1>
          <p>让今天的音乐，从一首熟悉的歌开始。</p>
        </div>
        <div className="listening-streak">
          <Icon name="headphones" size={19} />
          <div><strong>2,418</strong><span>分钟 / 本月</span></div>
        </div>
      </div>

      <section className="daily-hero">
        <LiquidCanvas />
        <div className="daily-hero__aurora" />
        <div className="daily-hero__copy">
          <span className="daily-hero__kicker"><Icon name="sparkles" size={15} /> 为你制作</span>
          <h2>今日私享</h2>
          <p>从你最近反复播放的独立流行开始，混入一点夏夜 City Pop 和温柔的电子声响。</p>
          <div className="daily-hero__tags">
            <span>另类流行</span><span>City Pop</span><span>梦泡</span>
          </div>
          <div className="daily-hero__actions">
            <button className="primary-button" onClick={() => playerActions.playTrack(dailyTracks[0], dailyTracks)}>
              <Icon name="play" size={17} /> 播放
            </button>
            <button className="glass-button"><Icon name="shuffle" size={16} /> 随机播放</button>
            <button aria-label="更多" className="glass-icon-button"><Icon name="more" size={18} /></button>
          </div>
        </div>
        <div className="daily-hero__visual">
          <div className="hero-record">
            <span className="hero-record__groove" />
            <span className="hero-record__label">DAILY<br />MIX</span>
          </div>
          <CoverArt hue={246} label="今日私享" size="hero" title="今日私享" />
        </div>
        <div className="daily-hero__foot">
          <span>50 首 · 3 小时 18 分</span>
          <span>每日 6:00 更新</span>
        </div>
      </section>

      <section className="shelf">
        <SectionHeader title="最近播放" subtitle="继续你刚刚的旅程" />
        <div className="media-grid media-grid--six">
          {albums.slice(0, 6).map((album) => <AlbumCard album={album} key={album.id} />)}
        </div>
      </section>

      <section className="split-shelf">
        <div className="split-shelf__main">
          <SectionHeader title="常听艺人" action="查看艺人" />
          <div className="artist-row">
            {artists.slice(0, 4).map((artist) => <ArtistCard artist={artist} key={artist.id} />)}
          </div>
        </div>
        <article className="discovery-card">
          <span className="eyebrow">新鲜发现</span>
          <h3>本周 18 首<br />值得收藏的新歌</h3>
          <p>根据「午夜仍未结束」与近期收藏生成。</p>
          <div className="discovery-card__covers">
            {playlists.slice(0, 3).map((playlist) => (
              <CoverArt hue={playlist.hue} key={playlist.id} size="small" title={playlist.name} />
            ))}
          </div>
          <button>打开电台 <Icon name="chevron-right" size={15} /></button>
        </article>
      </section>
    </div>
  );
}
