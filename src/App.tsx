import "./App.css";
import { useEffect, useRef } from "react";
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
import { LibraryPage } from "./pages/LibraryPage";
import { AudioEnginePage } from "./pages/AudioEnginePage";
import { EMPTY_TRACK_ID, playerActions, playerStore, usePlayerStore } from "./store/playerStore";
import { isTauriRuntime, libraryActions, toLibraryTrack } from "./store/libraryStore";
import { backend } from "./services/backend";
import { AppContextMenu } from "./components/ui/ItemActions";
import { DialogHost } from "./components/ui/DialogSurface";

const pages = {
  home: HomePage,
  albums: AlbumsPage,
  artists: ArtistsPage,
  songs: SongsPage,
  playlists: PlaylistsPage,
  search: SearchPage,
  library: LibraryPage,
  audio: AudioEnginePage,
};

export default function App() {
  const activePage = usePlayerStore((state) => state.activePage);
  const playing = usePlayerStore((state) => state.playing);
  const duration = usePlayerStore((state) => state.currentTrack.seconds);
  const queueOpen = usePlayerStore((state) => state.queueOpen);
  const lyricsOpen = usePlayerStore((state) => state.lyricsOpen);
  const ActivePage = pages[activePage];
  const autoplayExtensionKey = useRef<string | null>(null);

  useEffect(() => {
    void libraryActions.hydrate().then(async () => {
      if (!isTauriRuntime()) return;
      const queue = await backend.queueGetPage({ offset: 0, limit: 200 });
      playerActions.replaceQueue(queue.items.map((item) => toLibraryTrack(item.track)), {
        queueRevision: queue.revision,
        queueTotal: queue.total,
        currentIndex: queue.currentIndex,
        autoplaySimilar: queue.autoplaySimilar,
      });
    });
  }, []);

  useEffect(() => {
    const openBackend = () => playerActions.openLibraryTab("backend");
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        playerActions.navigate("audio");
        window.setTimeout(() => window.dispatchEvent(new Event("foobaka:audio-overview")), 0);
      }
    };
    window.addEventListener("foobaka:open-backend-manager", openBackend);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("foobaka:open-backend-manager", openBackend);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let receivedLiveSnapshot = false;
    const apply = (snapshot: Awaited<ReturnType<typeof backend.getAppBootstrap>>["player"]) => {
      playerActions.applySnapshot({
        // A connected Bridge can briefly report a playing/paused state before
        // its now-playing handle is available. That incomplete snapshot must
        // not erase the last canonical track shown by the UI.
        track: snapshot.track
          ? toLibraryTrack(snapshot.track)
          : snapshot.status === "stopped"
            ? null
            : undefined,
        playing: snapshot.status === "playing",
        progress:
          snapshot.durationMs > 0
            ? Math.min(1, snapshot.positionMs / snapshot.durationMs)
            : 0,
        volume: snapshot.muted ? 0 : snapshot.volume,
        shuffle: snapshot.shuffle,
        repeat: snapshot.repeatMode,
        queueRevision: snapshot.queueRevision,
        queueTotal: snapshot.queueTotal,
        currentIndex: snapshot.currentIndex,
        source: snapshot.source,
        activePlaybackOrder: snapshot.activePlaybackOrder?.id,
        availablePlaybackOrders: snapshot.availablePlaybackOrders,
        autoplaySimilar: snapshot.autoplaySimilar,
      });
      const current = playerStore.getState();
      const remaining = current.currentIndex === null ? Number.POSITIVE_INFINITY : current.queueTotal - current.currentIndex - 1;
      const key = `${current.queueRevision}:${current.currentIndex}:${current.currentTrack.id}`;
      if (
        current.autoplaySimilar &&
        current.currentTrack.id !== EMPTY_TRACK_ID &&
        remaining < 5 &&
        autoplayExtensionKey.current !== key
      ) {
        autoplayExtensionKey.current = key;
        void backend.queueMaybeExtend(current.currentTrack.id).then((page) => {
          playerStore.setState({ queueRevision: page.revision, queueTotal: page.total, autoplaySimilar: page.autoplaySimilar });
        }).catch((error) => {
          autoplayExtensionKey.current = null;
          console.error("Foobaka similar-track radio could not extend the queue", error);
        });
      }
    };
    void (async () => {
      const stop = await backend.onPlayerState((snapshot) => {
        receivedLiveSnapshot = true;
        apply(snapshot);
      });
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      const payload = await backend.getAppBootstrap();
      // Do not let a bootstrap request that started earlier arrive after and
      // overwrite a newer event from the Bridge.
      if (!disposed && !receivedLiveSnapshot) apply(payload.player);
    })().catch((error) => {
      console.error("Foobaka player bootstrap failed", error);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    void backend.onQueueChanged((page) => {
      playerStore.setState({
        queueRevision: page.revision,
        queueTotal: page.total,
        currentIndex: page.currentIndex,
        autoplaySimilar: page.autoplaySimilar,
      });
      window.dispatchEvent(new Event("foobaka:queue-changed"));
    }).then((stop) => {
      unlisten = stop;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("e2e")) return;
    if (!playing || duration <= 0) return;
    let frame = 0;
    let previous = performance.now();
    const animate = (now: number) => {
      const elapsed = (now - previous) / 1_000;
      previous = now;
      const current = playerStore.getState();
      if (!current.playing || current.currentTrack.seconds <= 0) return;
      if (current.progress < 1) {
        const snapshot = current.progress + elapsed / Math.max(1, current.currentTrack.seconds);
        playerActions.interpolateProgress(snapshot);
      }
      // Keep the clock alive at 100%. Repeat-one can reset the same track to
      // zero without changing either dependency of this effect; stopping the
      // RAF at the end would then leave the restarted progress frozen.
      frame = requestAnimationFrame(animate);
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
      <AppContextMenu />
      <DialogHost />
    </div>
  );
}
