import { useEffect, useMemo, useState } from "react";
import type { Album, Artist, Playlist, Track } from "../../data/library";
import { backend, type PlaybackSource } from "../../services/backend";
import { libraryActions, libraryStore } from "../../store/libraryStore";
import { playerActions, playerStore } from "../../store/playerStore";
import { Icon } from "./Icon";
import { MenuButton, MenuSurface, type MenuItem } from "./MenuSurface";
import { confirmDialog, promptDialog } from "./DialogSurface";

const locateTrack = (trackId: string) => {
  playerActions.requestLocateTrack(trackId);
};

export async function setTrackFavorite(trackId: string, favorite: boolean) {
  playerActions.updateTrackFavorite(trackId, favorite);
  try {
    await libraryActions.setFavorite(trackId, favorite, !favorite);
  } catch (error) {
    playerActions.updateTrackFavorite(trackId, !favorite);
    throw error;
  }
}

function addToPlaylistItems(trackId: string): MenuItem[] {
  return libraryStore.getState().playlists.map((playlist, index) => ({
    id: `add-${playlist.id}`,
    label: `添加到“${playlist.name}”`,
    icon: "playlist",
    separatorBefore: index === 0,
    onSelect: () => backend.playlistAddTracks({ playlistId: playlist.id, trackIds: [trackId] }).then(() => libraryActions.refreshPlaylists()),
  }));
}

function addSourceToPlaylistItems(source: PlaybackSource): MenuItem[] {
  return libraryStore.getState().playlists.map((playlist, index) => ({
    id: `add-source-${playlist.id}`,
    label: `添加到“${playlist.name}”`,
    icon: "playlist",
    separatorBefore: index === 0,
    onSelect: () => backend.playlistAddSource({ playlistId: playlist.id, source }).then(() => libraryActions.refreshPlaylists()),
  }));
}

function shuffleSourceItem(source: PlaybackSource): MenuItem {
  return { id: "shuffle", label: "随机播放", icon: "sparkles", onSelect: async () => {
    const order = playerStore.getState().availablePlaybackOrders.find((item) => /shuffle.*tracks|random|随机/i.test(`${item.name} ${item.id}`));
    if (order) await backend.playerSetPlaybackOrder(order.id);
    await playerActions.playSource(source);
  } };
}

export function trackMenuItems(track: Pick<Track, "id" | "title" | "liked"> & Partial<Pick<Track, "album" | "artist">>, source?: PlaybackSource): MenuItem[] {
  const single: PlaybackSource = { type: "explicit", trackIds: [track.id] };
  const items: MenuItem[] = [
    { id: "play", label: "播放", icon: "play", onSelect: () => playerActions.playSource(source ?? { type: "explicit", trackIds: [track.id] }, undefined, track.id) },
    { id: "play-next", label: "下一首播放", icon: "playlist", onSelect: () => backend.queueAddContext(single, true) },
    { id: "add-queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(single) },
    { id: "favorite", label: track.liked ? "取消收藏" : "收藏", icon: "heart", onSelect: () => setTrackFavorite(track.id, !track.liked) },
    { id: "locate", label: "在歌曲中定位", icon: "search", onSelect: () => locateTrack(track.id) },
    ...addToPlaylistItems(track.id),
  ];
  if (track.album) items.push({ id: "album", label: `查找专辑：${track.album}`, icon: "disc", separatorBefore: true, onSelect: () => playerActions.setSearchQuery(track.album!) });
  if (track.artist) items.push({ id: "artist", label: `查找艺人：${track.artist}`, icon: "artists", onSelect: () => playerActions.setSearchQuery(track.artist!) });
  return items;
}

export function TrackMoreButton({ track, source }: { track: Track; source?: PlaybackSource }) {
  return (
    <MenuButton ariaLabel={`更多操作：${track.title}`} items={trackMenuItems(track, source)}>
      <Icon name="more" size={17} />
    </MenuButton>
  );
}

export function albumMenuItems(album: Album): MenuItem[] {
  const source: PlaybackSource = { type: "album", albumId: album.id };
  return [
    { id: "play", label: "播放专辑", icon: "play", onSelect: () => playerActions.playSource(source) },
    shuffleSourceItem(source),
    { id: "queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(source) },
    ...addSourceToPlaylistItems(source),
    { id: "open", label: "打开专辑主页", icon: "disc", onSelect: () => playerActions.openAlbum(album) },
  ];
}

export function artistMenuItems(artist: Artist): MenuItem[] {
  const source: PlaybackSource = { type: "artist", artistId: artist.id };
  return [
    { id: "play", label: "播放艺人", icon: "play", onSelect: () => playerActions.playSource(source) },
    shuffleSourceItem(source),
    { id: "queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(source) },
    ...addSourceToPlaylistItems(source),
    { id: "open", label: "打开艺人主页", icon: "artists", onSelect: () => playerActions.openArtist(artist) },
  ];
}

export function playlistMenuItems(playlist: Pick<Playlist, "id" | "name">): MenuItem[] {
  const source: PlaybackSource = { type: "playlist", playlistId: playlist.id };
  return [
    { id: "open", label: "打开歌单", icon: "playlist", onSelect: () => playerActions.openPlaylist(playlist.id) },
    { id: "play", label: "播放歌单", icon: "play", onSelect: () => playerActions.playSource(source) },
    { id: "queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(source) },
    { id: "rename", label: "重命名", icon: "menu", separatorBefore: true, onSelect: async () => {
      const name = (await promptDialog("输入新的歌单名称。", playlist.name, "重命名歌单"))?.trim();
      if (!name || name === playlist.name) return;
      await backend.playlistRename({ playlistId: playlist.id, name });
      await libraryActions.refreshPlaylists();
    } },
    { id: "delete", label: "删除歌单", icon: "x", danger: true, onSelect: async () => {
      if (!(await confirmDialog(`删除“${playlist.name}”？歌曲文件不会被删除。`, "删除歌单", "删除"))) return;
      await backend.playlistDelete(playlist.id);
      await libraryActions.refreshPlaylists();
      playerActions.handlePlaylistDeleted(playlist.id);
    } },
  ];
}

function editableItems(target: HTMLInputElement | HTMLTextAreaElement): MenuItem[] {
  const run = (command: "undo" | "cut" | "copy" | "selectAll") => () => {
    target.focus();
    document.execCommand(command);
  };
  return [
    { id: "undo", label: "撤销", shortcut: "Ctrl Z", onSelect: run("undo") },
    { id: "cut", label: "剪切", shortcut: "Ctrl X", separatorBefore: true, onSelect: run("cut"), disabled: target.readOnly || target.disabled },
    { id: "copy", label: "复制", shortcut: "Ctrl C", onSelect: run("copy") },
    { id: "paste", label: "粘贴", shortcut: "Ctrl V", disabled: target.readOnly || target.disabled, onSelect: async () => {
      target.focus();
      const text = await navigator.clipboard.readText();
      target.setRangeText(text, target.selectionStart ?? target.value.length, target.selectionEnd ?? target.value.length, "end");
      target.dispatchEvent(new Event("input", { bubbles: true }));
    } },
    { id: "select-all", label: "全选", shortcut: "Ctrl A", separatorBefore: true, onSelect: run("selectAll") },
  ];
}

export function AppContextMenu() {
  const [menu, setMenu] = useState<{ point: { x: number; y: number }; items: MenuItem[]; label: string } | null>(null);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const element = event.target instanceof Element ? event.target : null;
      if (!element?.closest(".app-shell")) return;
      event.preventDefault();
      const editable = element.closest<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (editable) {
        setMenu({ point: { x: event.clientX, y: event.clientY }, items: editableItems(editable), label: "文本编辑" });
        return;
      }
      const context = element.closest<HTMLElement>("[data-context-type]");
      if (!context) {
        setMenu(null);
        return;
      }
      const type = context?.dataset.contextType;
      const id = context?.dataset.contextId ?? "";
      const title = context?.dataset.contextTitle ?? id;
      let items: MenuItem[] = [];
      if (type === "track") {
        const known = [playerStore.getState().currentTrack, ...playerStore.getState().queue, ...libraryStore.getState().tracks].find((track) => track.id === id);
        items = trackMenuItems({ id, title, liked: known?.liked ?? context?.dataset.favorite === "true", album: known?.album, artist: known?.artist });
      } else if (type === "album") {
        const source: PlaybackSource = { type: "album", albumId: id };
        items = [
          { id: "play", label: "播放专辑", icon: "play", onSelect: () => playerActions.playSource(source) },
          shuffleSourceItem(source),
          { id: "queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(source) },
          ...addSourceToPlaylistItems(source),
        ];
      } else if (type === "artist") {
        const source: PlaybackSource = { type: "artist", artistId: id };
        items = [
          { id: "play", label: "播放艺人", icon: "play", onSelect: () => playerActions.playSource(source) },
          shuffleSourceItem(source),
          { id: "queue", label: "加入队列", icon: "plus", onSelect: () => backend.queueAddContext(source) },
          ...addSourceToPlaylistItems(source),
        ];
      } else if (type === "playlist") {
        items = playlistMenuItems({ id, name: title });
      } else if (type === "queue") {
        const position = Number(context?.dataset.queuePosition);
        const player = playerStore.getState();
        const isCurrent = position === player.currentIndex;
        const nextPosition = Math.max(0, Math.min(player.currentIndex == null ? 0 : player.currentIndex + 1, player.queueTotal - 1));
        items = [
          { id: "play", label: isCurrent ? "正在播放" : "从这里播放", icon: "play", disabled: isCurrent, onSelect: () => backend.queuePlayIndex(position, player.queueRevision, id) },
          { id: "play-next", label: "移到下一首", icon: "playlist", disabled: isCurrent || position === nextPosition, onSelect: () => backend.queueMove(position, nextPosition, player.queueRevision, id) },
          { id: "remove", label: "从队列移除", icon: "x", danger: true, disabled: isCurrent, separatorBefore: true, onSelect: () => playerActions.removeQueueItem(position, id) },
        ];
      }
      setMenu(items.length > 0 ? { point: { x: event.clientX, y: event.clientY }, items, label: title || "Phoobarium" } : null);
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  const point = menu?.point;
  const items = useMemo(() => menu?.items ?? [], [menu]);
  return <MenuSurface ariaLabel={menu?.label ?? "Phoobarium"} items={items} onClose={() => setMenu(null)} open={Boolean(menu)} point={point} />;
}
