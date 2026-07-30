import "./App.css";
import { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import { LyricsDrawer } from "./components/drawers/LyricsDrawer";
import { QueueDrawer } from "./components/drawers/QueueDrawer";
import { Sidebar } from "./components/layout/Sidebar";
import { TitleBar } from "./components/layout/TitleBar";
import { NowPlaying } from "./components/player/NowPlaying";
import { AlbumsPage } from "./pages/AlbumsPage";
import { ArtistsPage } from "./pages/ArtistsPage";
import { HomePage } from "./pages/HomePage";
import { PlaylistsPage } from "./pages/PlaylistsPage";
import { SearchPage } from "./pages/SearchPage";
import { SongsPage } from "./pages/SongsPage";
import { playerActions, playerStore, usePlayerStore } from "./store/playerStore";
import { isTauriRuntime, libraryActions, toLibraryTrack } from "./store/libraryStore";
import { backend } from "./services/backend";

const pages = {
  home: HomePage,
  albums: AlbumsPage,
  artists: ArtistsPage,
  songs: SongsPage,
  playlists: PlaylistsPage,
  search: SearchPage,
};

export default function App() {
  const activePage = usePlayerStore((state) => state.activePage);
  const playing = usePlayerStore((state) => state.playing);
  const duration = usePlayerStore((state) => state.currentTrack.seconds);
  const queueOpen = usePlayerStore((state) => state.queueOpen);
  const lyricsOpen = usePlayerStore((state) => state.lyricsOpen);
  const ActivePage = pages[activePage];

  useEffect(() => {
    void libraryActions.hydrate().then(async () => {
      if (!isTauriRuntime()) return;
      const queue = await backend.listQueue();
      playerActions.replaceQueue(queue.items.map((item) => toLibraryTrack(item.track)));
    });
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    const apply = (snapshot: Awaited<ReturnType<typeof backend.getAppBootstrap>>["player"]) => {
      playerActions.applySnapshot({
        track: snapshot.track ? toLibraryTrack(snapshot.track) : undefined,
        playing: snapshot.status === "playing",
        progress:
          snapshot.durationMs > 0
            ? Math.min(1, snapshot.positionMs / snapshot.durationMs)
            : 0,
        volume: snapshot.muted ? 0 : snapshot.volume,
        shuffle: snapshot.shuffle,
        repeat: snapshot.repeatMode,
      });
    };
    void backend.getAppBootstrap().then((payload) => apply(payload.player));
    void backend.onPlayerState(apply).then((stop) => {
      unlisten = stop;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    if (!playing || duration <= 0 || playerStore.getState().progress >= 1) return;
    let frame = 0;
    let previous = performance.now();
    const animate = (now: number) => {
      const elapsed = (now - previous) / 1_000;
      previous = now;
      const current = playerStore.getState();
      const snapshot = current.progress + elapsed / Math.max(1, current.currentTrack.seconds);
      playerActions.interpolateProgress(snapshot);
      if (snapshot < 1) frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [duration, playing]);

  return (
    <div
      className={`app-shell ${queueOpen ? "queue-open" : ""} ${lyricsOpen ? "lyrics-open" : ""}`}
      data-testid="app-shell"
    >
      <TitleBar />
      <Sidebar />
      <main className="content-stage">
        <div className="content-scroll">
          <AnimatePresence mode="wait">
            <motion.div
              animate={{ opacity: 1, y: 0 }}
              className="page-motion"
              exit={{ opacity: 0, y: -6 }}
              initial={{ opacity: 0, y: 8 }}
              key={activePage}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            >
              <ActivePage />
            </motion.div>
          </AnimatePresence>
        </div>
      </main>
      <QueueDrawer />
      <LyricsDrawer />
      <NowPlaying />
    </div>
  );
}
