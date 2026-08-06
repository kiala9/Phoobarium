import "./App.css";
import { useEffect, useMemo, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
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
import { memoryGovernor } from "./services/memoryGovernor";
import { startWindowResizeFlag } from "./services/windowResizeFlag";
import { AppContextMenu } from "./components/ui/ItemActions";
import { DialogHost } from "./components/ui/DialogSurface";
import { useScrollViewMemory } from "./hooks/useScrollViewMemory";
import { makeViewKey } from "./lib/viewMemory";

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
  const searchQuery = usePlayerStore((state) => state.searchQuery);
  const activeAlbum = usePlayerStore((state) => state.activeAlbum);
  const activeArtist = usePlayerStore((state) => state.activeArtist);
  const activePlaylistId = usePlayerStore((state) => state.activePlaylistId);
  const playing = usePlayerStore((state) => state.playing);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const duration = currentTrack.seconds;
  const queueOpen = usePlayerStore((state) => state.queueOpen);
  const lyricsOpen = usePlayerStore((state) => state.lyricsOpen);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const pageMemoryItems = useMemo(() => [activePage], [activePage]);
  const pageMemoryKey = makeViewKey([
    "page",
    activePage,
    activePage === "search" ? searchQuery : "",
    activeAlbum?.id ?? "",
    activeArtist?.id ?? "",
    activePlaylistId ?? "",
  ]);
  useScrollViewMemory({
    viewKey: pageMemoryKey,
    ref: contentScrollRef,
    items: pageMemoryItems,
    itemKey: (page) => page,
    selector: "[data-context-id]",
  });
  const ActivePage = pages[activePage];
  const autoplayExtensionKey = useRef<string | null>(null);
  const playbackHistoryRef = useRef({
    trackId: "",
    durationMs: 0,
    lastPositionMs: 0,
    lastTickMs: 0,
    listenedMs: 0,
    lastResumeBucket: "",
    lastSourceKey: "",
  });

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
    memoryGovernor.start();
    const stopWindowResizeFlag = startWindowResizeFlag();
    return () => {
      stopWindowResizeFlag();
      memoryGovernor.stop();
    };
  }, []);

  useEffect(() => {
    // Page switches are the natural reclaim checkpoint: the previous page's
    // covers just unmounted, so paging their surfaces out costs nothing.
    if (!isTauriRuntime()) return;
    void invoke("memory_reclaim");
  }, [activePage]);

  // #region agent log
  useEffect(() => {
    const dbgSend = (hypothesisId: string, location: string, message: string, data: Record<string, unknown>) => {
      fetch('http://127.0.0.1:7793/ingest/d3d805fd-083f-4898-8085-6220888b2b38', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Debug-Session-Id': '7f74a6' }, body: JSON.stringify({ sessionId: '7f74a6', runId: 'post-fix', hypothesisId, location, message, data, timestamp: Date.now() }) }).catch(() => {});
    };
    let longTaskObserver: PerformanceObserver | undefined;
    try {
      longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= 200) {
            dbgSend("H-D", "App.tsx:longtask", "main-thread long task", { durationMs: Math.round(entry.duration) });
          }
        }
      });
      longTaskObserver.observe({ entryTypes: ["longtask"] });
    } catch {
      longTaskObserver = undefined;
    }
    const eventCounts: Record<string, number> = {};
    const unlisteners: Array<() => void> = [];
    let disposed = false;
    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event").then(({ listen }) => {
        for (const name of ["player-state", "queue-changed", "library-changed", "playlist-changed", "memory-usage"]) {
          void listen(name, () => { eventCounts[name] = (eventCounts[name] ?? 0) + 1; }).then((stop) => {
            if (disposed) stop();
            else unlisteners.push(stop);
          });
        }
      });
    }
    const eventInterval = globalThis.setInterval(() => {
      const total = Object.values(eventCounts).reduce((sum, count) => sum + count, 0);
      if (total >= 10) dbgSend("H-E", "App.tsx:events", "tauri event burst (2s)", { ...eventCounts, total });
      for (const key of Object.keys(eventCounts)) delete eventCounts[key];
    }, 2_000);
    // Heartbeat: a frozen renderer cannot tick, so the gap logged at recovery
    // measures the freeze; the 10s alive ping separates "nothing happened"
    // from "renderer dead / app closed" when the file goes silent.
    let lastBeat = performance.now();
    let lastAlive = 0;
    const heartbeat = globalThis.setInterval(() => {
      const now = performance.now();
      const gap = now - lastBeat;
      lastBeat = now;
      if (gap >= 1_500) {
        dbgSend("H-D", "App.tsx:heartbeat", "renderer freeze gap detected", {
          gapMs: Math.round(gap),
          hasFocus: document.hasFocus(),
          visibility: document.visibilityState,
        });
      }
      if (now - lastAlive >= 10_000) {
        lastAlive = now;
        dbgSend("F-ALIVE", "App.tsx:heartbeat", "renderer alive", {
          hasFocus: document.hasFocus(),
          visibility: document.visibilityState,
        });
      }
    }, 1_000);
    return () => {
      disposed = true;
      longTaskObserver?.disconnect();
      globalThis.clearInterval(eventInterval);
      globalThis.clearInterval(heartbeat);
      unlisteners.forEach((stop) => stop());
    };
  }, []);
  // #endregion

  useEffect(() => {
    const openBackend = () => playerActions.openLibraryTab("backend");
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        playerActions.navigate("audio");
        window.setTimeout(() => window.dispatchEvent(new Event("phoobarium:audio-overview")), 0);
      }
    };
    window.addEventListener("phoobarium:open-backend-manager", openBackend);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("phoobarium:open-backend-manager", openBackend);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!queueOpen && !lyricsOpen) return;
    const activeDrawerSelector = queueOpen ? "#queue-drawer" : "#lyrics-drawer";
    const activeToggleSelector = queueOpen ? "[data-testid='queue-toggle']" : "[data-testid='lyrics-toggle']";
    const focusToggle = () => {
      const toggle = document.querySelector<HTMLButtonElement>(activeToggleSelector);
      window.requestAnimationFrame(() => toggle?.focus());
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (target instanceof Element && target.closest(".dialog-scrim, .menu-surface")) return;
      const drawer = document.querySelector(activeDrawerSelector);
      const toggle = document.querySelector(activeToggleSelector);
      if (drawer?.contains(target) || toggle?.contains(target)) return;
      playerActions.closeDrawers();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      playerActions.closeDrawers();
      focusToggle();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [lyricsOpen, queueOpen]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let liveSnapshotRevision = 0;
    let refreshInFlight: Promise<void> | null = null;
    let databaseFallbackActive = false;
    const apply = (snapshot: Awaited<ReturnType<typeof backend.getAppBootstrap>>["player"]) => {
      if (snapshot.track) databaseFallbackActive = false;
      const preserveDatabaseFallback = databaseFallbackActive
        && !snapshot.track
        && snapshot.status === "stopped";
      playerActions.applySnapshot({
        // A connected Bridge can briefly report a playing/paused state before
        // its now-playing handle is available. That incomplete snapshot must
        // not erase the last canonical track shown by the UI. Likewise, the
        // Bridge's trackless startup "stopped" event is not a valid current
        // track and must not erase the database last-session fallback.
        track: snapshot.track
          ? toLibraryTrack(snapshot.track)
          : snapshot.status === "stopped" && !preserveDatabaseFallback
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
        currentIndex: preserveDatabaseFallback ? undefined : snapshot.currentIndex,
        source: preserveDatabaseFallback ? undefined : snapshot.source,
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
          console.error("Phoobarium similar-track radio could not extend the queue", error);
        });
      }
    };
    const refreshCanonicalPlayer = () => {
      if (refreshInFlight) return refreshInFlight;
      const revisionAtRequest = liveSnapshotRevision;
      refreshInFlight = backend.playerGetState()
        .then((snapshot) => {
          // A newer Bridge event always wins over a pull that was already in
          // flight. Otherwise this is the authoritative mount/resume snapshot.
          if (!disposed && revisionAtRequest === liveSnapshotRevision) apply(snapshot);
        })
        .catch(async (error) => {
          console.warn("Phoobarium canonical player refresh failed; using cached bootstrap", error);
          const payload = await backend.getAppBootstrap();
          if (!disposed && revisionAtRequest === liveSnapshotRevision) apply(payload.player);
        })
        .finally(() => {
          refreshInFlight = null;
        });
      return refreshInFlight;
    };
    const restoreDatabaseSession = async () => {
      if (disposed || playerStore.getState().currentTrack.id !== EMPTY_TRACK_ID) return;
      const session = await backend.playbackGetLastSession();
      if (disposed || !session || playerStore.getState().currentTrack.id !== EMPTY_TRACK_ID) return;
      playerActions.restoreLastSession(
        toLibraryTrack(session.track),
        session.positionMs,
        session.durationMs,
        session.source,
        session.contextId,
      );
      databaseFallbackActive = true;
    };
    void (async () => {
      const stop = await backend.onPlayerState((snapshot) => {
        liveSnapshotRevision += 1;
        apply(snapshot);
      });
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      await refreshCanonicalPlayer();
      await restoreDatabaseSession();
    })().catch((error) => {
      console.error("Phoobarium player bootstrap failed", error);
    });
    const onPageVisible = () => {
      if (document.visibilityState === "visible") void refreshCanonicalPlayer();
    };
    window.addEventListener("pageshow", refreshCanonicalPlayer);
    document.addEventListener("visibilitychange", onPageVisible);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("pageshow", refreshCanonicalPlayer);
      document.removeEventListener("visibilitychange", onPageVisible);
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void backend.onQueueChanged((page) => {
      // queue-changed carries the first page of the rebuilt queue. Apply those
      // tracks so the renderer does not keep showing the outgoing context while
      // only totals/revision update (resume switch used to look "done" early).
      const ordered = [...page.items].sort((left, right) => left.position - right.position);
      playerActions.replaceQueue(
        ordered.map((item) => toLibraryTrack(item.track)),
        {
          queueRevision: page.revision,
          queueTotal: page.total,
          currentIndex: page.currentIndex,
          autoplaySimilar: page.autoplaySimilar,
        },
      );
      window.dispatchEvent(new Event("phoobarium:queue-changed"));
    }).then((stop) => {
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void backend.onLibraryChanged((summary) => {
      libraryActions.applySummary(summary);
    }).then((stop) => {
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
    }).catch((error) => {
      console.error("Phoobarium library summary listener failed", error);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("e2e")) return;
    if (!playing || duration <= 0) return;
    let timer = 0;
    let disposed = false;
    let previous = performance.now();
    const tick = () => {
      if (disposed) return;
      const now = performance.now();
      const elapsed = (now - previous) / 1_000;
      previous = now;
      const current = playerStore.getState();
      if (!current.playing || current.currentTrack.seconds <= 0) return;
      if (current.progress < 1) {
        const snapshot = current.progress + elapsed / Math.max(1, current.currentTrack.seconds);
        playerActions.interpolateProgress(snapshot);
      }
      // A covered WebView has no visible animation to serve. Ten UI updates per
      // second remain smooth in front; one per second in the background keeps
      // the elapsed clock accurate without re-rendering the whole app at 60 Hz.
      timer = window.setTimeout(tick, document.hasFocus() ? 100 : 1_000);
    };
    timer = window.setTimeout(tick, document.hasFocus() ? 100 : 1_000);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [duration, playing]);

  useEffect(() => {
    if (currentTrack.id === EMPTY_TRACK_ID || duration <= 0) return;
    // Poll on a slow interval instead of subscribing to `progress`: subscribing
    // re-rendered the whole App tree at the 10 Hz playback tick.
    const record = () => {
      const state = playerStore.getState();
      if (state.currentTrack.id !== currentTrack.id) return;
      const positionMs = Math.round(duration * state.progress * 1_000);
      const durationMs = Math.round(duration * 1_000);
      const bucket = `${currentTrack.id}:${Math.floor(positionMs / 5_000)}`;
      if (playbackHistoryRef.current.lastResumeBucket === bucket) return;
      playbackHistoryRef.current.lastResumeBucket = bucket;
      const source = state.source ?? { type: "explicit", trackIds: [currentTrack.id] } as const;
      const sourceKey = `${currentTrack.id}:${JSON.stringify(source)}`;
      const shouldRecordSource = playbackHistoryRef.current.lastSourceKey !== sourceKey;
      void backend.playbackRecordProgress({
        trackId: currentTrack.id,
        positionMs,
        durationMs,
        ...(shouldRecordSource ? { source } : {}),
      })
        .then(() => {
          if (shouldRecordSource) playbackHistoryRef.current.lastSourceKey = sourceKey;
          window.dispatchEvent(new Event("phoobarium:playback-history-changed"));
        })
        .catch((error) => {
          console.error("Phoobarium playback resume snapshot failed", error);
        });
    };
    record();
    const timer = window.setInterval(record, 2_000);
    return () => window.clearInterval(timer);
  }, [currentTrack.id, duration]);

  useEffect(() => {
    if (currentTrack.id === EMPTY_TRACK_ID || duration <= 0) return;
    const initialPlayback = playerStore.getState();
    playbackHistoryRef.current = {
      trackId: currentTrack.id,
      durationMs: Math.round(duration * 1_000),
      lastPositionMs: Math.round(duration * initialPlayback.progress * 1_000),
      lastTickMs: performance.now(),
      listenedMs: 0,
      lastResumeBucket: playbackHistoryRef.current.lastResumeBucket,
      lastSourceKey: playbackHistoryRef.current.lastSourceKey,
    };
    const flush = () => {
      const ref = playbackHistoryRef.current;
      if (!ref.trackId || ref.trackId === EMPTY_TRACK_ID) return;
      const durationMs = ref.durationMs;
      const positionMs = Math.min(ref.lastPositionMs, durationMs);
      const listenedMs = Math.round(ref.listenedMs);
      ref.listenedMs = 0;
      void backend.playbackRecordProgress({
        trackId: ref.trackId,
        positionMs,
        durationMs,
        listenedMs,
      }).then(() => window.dispatchEvent(new Event("phoobarium:playback-history-changed")))
        .catch((error) => {
          console.error("Phoobarium playback history flush failed", error);
        });
    };
    const timer = window.setInterval(() => {
      const state = playerStore.getState();
      const ref = playbackHistoryRef.current;
      if (state.currentTrack.id !== ref.trackId) {
        flush();
        ref.trackId = state.currentTrack.id;
        ref.durationMs = Math.round(state.currentTrack.seconds * 1_000);
        ref.lastPositionMs = Math.round(state.currentTrack.seconds * state.progress * 1_000);
        ref.lastTickMs = performance.now();
        return;
      }
      const now = performance.now();
      const positionMs = Math.round(state.currentTrack.seconds * state.progress * 1_000);
      ref.durationMs = Math.round(state.currentTrack.seconds * 1_000);
      const elapsedMs = now - ref.lastTickMs;
      const advancedMs = positionMs - ref.lastPositionMs;
      if (state.playing && advancedMs > 0 && advancedMs <= elapsedMs + 1_500) {
        ref.listenedMs += advancedMs;
      }
      ref.lastPositionMs = positionMs;
      ref.lastTickMs = now;
      if (ref.listenedMs >= 5_000) flush();
    }, 1_000);
    const onPlaybackFlush = () => flush();
    window.addEventListener("phoobarium:playback-flush", onPlaybackFlush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("phoobarium:playback-flush", onPlaybackFlush);
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, [currentTrack.id, duration]);

  return (
    <div
      className={`app-shell ${queueOpen ? "queue-open" : ""} ${lyricsOpen ? "lyrics-open" : ""}`}
      data-testid="app-shell"
    >
      <TitleBar />
      <Sidebar />
      <main className="content-stage">
        <div className="content-scroll" ref={contentScrollRef}>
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
