import type { Playlist } from "../data/library";

export const FAVORITES_PLAYLIST_ID = "system:favorites";

export function favoritesPlaylist(
  favoriteCount: number,
  artworkUrl: string | null = null,
  artworkTrackId: string | null = null,
  playCount = 0,
): Playlist {
  return {
    id: FAVORITES_PLAYLIST_ID,
    name: "我最喜欢的歌曲",
    subtitle: "所有点亮红心的歌曲",
    hue: 338,
    count: Math.max(0, favoriteCount),
    artworkUrl,
    artworkTrackId,
    playCount,
    systemView: "favorites",
  };
}
