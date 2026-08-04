import type { Album, Artist, PageId } from "../data/library";

export const VIEW_MEMORY_MAX_ENTRIES = 64;

export type ViewMemorySnapshot = {
  viewKey: string;
  anchorItemId: string | null;
  anchorItemIndex: number | null;
  anchorOffsetPx: number;
  scrollOffsetPx: number;
  focusedItemId: string | null;
  savedAt: number;
};

export type ViewMemorySaveInput = Omit<ViewMemorySnapshot, "savedAt" | "anchorItemIndex"> & {
  anchorItemIndex?: number | null;
  savedAt?: number;
};

const VIEW_MEMORY_STORAGE_KEY = "phoobarium:view-memory:v3";
const VIEW_CONTROL_STORAGE_KEY = "phoobarium:view-controls:v1";
const NAVIGATION_MEMORY_STORAGE_KEY = "phoobarium:navigation-memory:v1";
const VIEW_MEMORY_PERSIST_DEBOUNCE_MS = 250;
const snapshots = new Map<string, ViewMemorySnapshot>();
let storageHydrated = false;
let persistTimer: number | undefined;
const controls = new Map<string, string>();
let controlsHydrated = false;

export type NavigationMemorySnapshot = {
  activePage: PageId;
  searchQuery: string;
  activeAlbum: Album | null;
  activeArtist: Artist | null;
  activePlaylistId: string | null;
  libraryTab: "roots" | "scan" | "migration" | "cache" | "backend";
};

type NavigationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const pageIds = new Set<PageId>(["home", "albums", "artists", "songs", "playlists", "search", "library", "audio"]);
const libraryTabs = new Set<NavigationMemorySnapshot["libraryTab"]>(["roots", "scan", "migration", "cache", "backend"]);

function sessionStorageOrNull(): NavigationStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function compactAlbum(value: Album | null): Album | null {
  if (!value) return null;
  return {
    id: value.id,
    title: value.title,
    artist: value.artist,
    year: value.year,
    hue: value.hue,
    trackCount: value.trackCount,
    description: value.description,
    artworkTrackId: value.artworkTrackId,
    artworkUrl: null,
  };
}

function compactArtist(value: Artist | null): Artist | null {
  if (!value) return null;
  return {
    id: value.id,
    name: value.name,
    hue: value.hue,
    listeners: value.listeners,
    caption: value.caption,
    artworkTrackId: value.artworkTrackId,
    artworkUrl: null,
  };
}

function validAlbum(value: unknown): value is Album {
  if (!value || typeof value !== "object") return false;
  const album = value as Partial<Album>;
  return typeof album.id === "string"
    && typeof album.title === "string"
    && typeof album.artist === "string"
    && typeof album.year === "number"
    && typeof album.hue === "number"
    && typeof album.trackCount === "number"
    && typeof album.description === "string";
}

function validArtist(value: unknown): value is Artist {
  if (!value || typeof value !== "object") return false;
  const artist = value as Partial<Artist>;
  return typeof artist.id === "string"
    && typeof artist.name === "string"
    && typeof artist.hue === "number"
    && typeof artist.listeners === "string"
    && typeof artist.caption === "string";
}

export function saveNavigationMemory(
  input: NavigationMemorySnapshot,
  storage: NavigationStorage | null = sessionStorageOrNull(),
): NavigationMemorySnapshot {
  const snapshot: NavigationMemorySnapshot = {
    activePage: pageIds.has(input.activePage) ? input.activePage : "home",
    searchQuery: input.searchQuery.slice(0, 512),
    activeAlbum: compactAlbum(input.activeAlbum),
    activeArtist: compactArtist(input.activeArtist),
    activePlaylistId: input.activePlaylistId?.slice(0, 512) || null,
    libraryTab: libraryTabs.has(input.libraryTab) ? input.libraryTab : "roots",
  };
  try {
    storage?.setItem(NAVIGATION_MEMORY_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Navigation persistence is optional; the in-memory store remains usable.
  }
  return snapshot;
}

export function loadNavigationMemory(
  storage: NavigationStorage | null = sessionStorageOrNull(),
): NavigationMemorySnapshot | null {
  try {
    const raw = storage?.getItem(NAVIGATION_MEMORY_STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<NavigationMemorySnapshot>;
    if (!pageIds.has(value.activePage as PageId)) return null;
    return {
      activePage: value.activePage as PageId,
      searchQuery: typeof value.searchQuery === "string" ? value.searchQuery.slice(0, 512) : "",
      activeAlbum: validAlbum(value.activeAlbum) ? compactAlbum(value.activeAlbum) : null,
      activeArtist: validArtist(value.activeArtist) ? compactArtist(value.activeArtist) : null,
      activePlaylistId: typeof value.activePlaylistId === "string" ? value.activePlaylistId.slice(0, 512) || null : null,
      libraryTab: libraryTabs.has(value.libraryTab as NavigationMemorySnapshot["libraryTab"])
        ? value.libraryTab as NavigationMemorySnapshot["libraryTab"]
        : "roots",
    };
  } catch {
    return null;
  }
}

export function clearNavigationMemory(
  storage: NavigationStorage | null = sessionStorageOrNull(),
): void {
  try {
    storage?.removeItem(NAVIGATION_MEMORY_STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
}

function hydrateStorage(): void {
  if (storageHydrated || typeof window === "undefined") return;
  storageHydrated = true;
  try {
    const raw = window.sessionStorage.getItem(VIEW_MEMORY_STORAGE_KEY);
    if (!raw) return;
    const entries = JSON.parse(raw) as unknown;
    if (!Array.isArray(entries)) return;
    for (const value of entries) {
      if (!value || typeof value !== "object") continue;
      const candidate = value as Partial<ViewMemorySnapshot>;
      if (typeof candidate.viewKey !== "string") continue;
      saveViewMemory({
        viewKey: candidate.viewKey,
        anchorItemId: typeof candidate.anchorItemId === "string" ? candidate.anchorItemId : null,
        anchorItemIndex: typeof candidate.anchorItemIndex === "number" ? candidate.anchorItemIndex : null,
        anchorOffsetPx: typeof candidate.anchorOffsetPx === "number" ? candidate.anchorOffsetPx : 0,
        scrollOffsetPx: typeof candidate.scrollOffsetPx === "number" ? candidate.scrollOffsetPx : 0,
        focusedItemId: typeof candidate.focusedItemId === "string" ? candidate.focusedItemId : null,
        savedAt: typeof candidate.savedAt === "number" ? candidate.savedAt : Date.now(),
      }, Date.now(), false);
    }
  } catch {
    // Storage can be unavailable in private/embedded contexts. The in-memory
    // LRU remains the source of truth for that session.
  }
}

function persistStorage(): void {
  persistTimer = undefined;
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(VIEW_MEMORY_STORAGE_KEY, JSON.stringify([...snapshots.values()]));
  } catch {
    // A full or disabled sessionStorage must not affect scrolling.
  }
}

function schedulePersist(): void {
  if (typeof window === "undefined" || persistTimer !== undefined) return;
  persistTimer = window.setTimeout(persistStorage, VIEW_MEMORY_PERSIST_DEBOUNCE_MS);
}

function hydrateControls(): void {
  if (controlsHydrated || typeof window === "undefined") return;
  controlsHydrated = true;
  try {
    const raw = window.sessionStorage.getItem(VIEW_CONTROL_STORAGE_KEY);
    const entries = raw ? JSON.parse(raw) as unknown : null;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === "string") controls.set(key, value);
    }
  } catch {
    // Ignore unavailable storage.
  }
}

function persistControls(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(VIEW_CONTROL_STORAGE_KEY, JSON.stringify(Object.fromEntries(controls)));
  } catch {
    // Ignore unavailable storage.
  }
}

export function getViewControl(viewKey: string, fallback: string): string {
  hydrateControls();
  return controls.get(viewKey) ?? fallback;
}

export function saveViewControl(viewKey: string, value: string): void {
  hydrateControls();
  controls.delete(viewKey);
  controls.set(viewKey, value);
  while (controls.size > VIEW_MEMORY_MAX_ENTRIES) {
    const oldestKey = controls.keys().next().value;
    if (oldestKey === undefined) break;
    controls.delete(oldestKey);
  }
  persistControls();
}

export function makeViewKey(parts: Array<string | number | null | undefined | boolean>): string {
  return parts.map((part) => encodeURIComponent(String(part ?? ""))).join("|");
}

export function saveViewMemory(
  input: ViewMemorySaveInput,
  now = Date.now(),
  persist = true,
): ViewMemorySnapshot {
  hydrateStorage();
  const snapshot: ViewMemorySnapshot = {
    ...input,
    anchorItemId: input.anchorItemId ?? null,
    anchorItemIndex: Number.isFinite(input.anchorItemIndex) ? Math.max(0, Math.floor(input.anchorItemIndex as number)) : null,
    focusedItemId: input.focusedItemId ?? null,
    anchorOffsetPx: Number.isFinite(input.anchorOffsetPx) ? input.anchorOffsetPx : 0,
    scrollOffsetPx: Math.max(0, Number.isFinite(input.scrollOffsetPx) ? input.scrollOffsetPx : 0),
    savedAt: input.savedAt ?? now,
  };
  snapshots.delete(snapshot.viewKey);
  snapshots.set(snapshot.viewKey, snapshot);
  while (snapshots.size > VIEW_MEMORY_MAX_ENTRIES) {
    const oldestKey = snapshots.keys().next().value;
    if (oldestKey === undefined) break;
    snapshots.delete(oldestKey);
  }
  if (persist) schedulePersist();
  return snapshot;
}

export function getViewMemory(viewKey: string): ViewMemorySnapshot | null {
  hydrateStorage();
  const snapshot = snapshots.get(viewKey);
  if (!snapshot) return null;
  snapshots.delete(viewKey);
  snapshots.set(viewKey, snapshot);
  schedulePersist();
  return snapshot;
}

export function deleteViewMemory(viewKey: string): void {
  hydrateStorage();
  snapshots.delete(viewKey);
  schedulePersist();
}

export function clearViewMemory(): void {
  snapshots.clear();
  controls.clear();
  if (persistTimer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(VIEW_MEMORY_STORAGE_KEY);
      window.sessionStorage.removeItem(VIEW_CONTROL_STORAGE_KEY);
      window.sessionStorage.removeItem(NAVIGATION_MEMORY_STORAGE_KEY);
    } catch {
      // Ignore unavailable storage.
    }
  }
}

export function flushViewMemory(): void {
  if (persistTimer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  persistStorage();
}

export function clampScrollOffset(value: number, maxScroll: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.max(0, maxScroll), value));
}
