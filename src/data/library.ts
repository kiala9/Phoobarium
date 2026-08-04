import type { ArtistCredit } from "../lib/artistCredit";

export type PageId =
  | "home"
  | "albums"
  | "artists"
  | "songs"
  | "playlists"
  | "search"
  | "library"
  | "audio";

export type Track = {
  id: string;
  title: string;
  artist: string;
  artistCredit?: ArtistCredit;
  album: string;
  albumId?: string;
  albumArtworkTrackIds?: string[];
  duration: string;
  seconds: number;
  year: number;
  genre: string;
  hue: number;
  liked: boolean;
  artworkUrl?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
};
export type Album = {
  id: string;
  title: string;
  artist: string;
  year: number;
  hue: number;
  trackCount: number;
  description: string;
  artworkTrackId?: string;
  artworkTrackIds?: string[];
  artworkUrl?: string | null;
  trackIds?: string[];
};

export type Artist = {
  id: string;
  name: string;
  hue: number;
  listeners: string;
  caption: string;
  artworkTrackId?: string;
  artworkUrl?: string | null;
  trackIds?: string[];
};

export type Playlist = {
  id: string;
  name: string;
  subtitle: string;
  hue: number;
  count: number;
  artworkUrl?: string | null;
  artworkTrackId?: string | null;
  playCount?: number;
  systemView?: "favorites";
};

const artistNames = [
  "宇多田光",
  "陈绮贞",
  "Lamp",
  "坂本龙一",
  "椎名林檎",
  "落日飞车",
  "青葉市子",
  "Fishmans",
  "草东没有派对",
  "羊文学",
  "Cornelius",
  "孙燕姿",
  "The fin.",
  "甜约翰",
  "Deca Joins",
  "DAOKO",
];

const albumNames = [
  "薄明",
  "夏日余波",
  "午夜剧场",
  "白昼梦",
  "蓝色温室",
  "漂浮公路",
  "无人来信",
  "雨的形状",
  "未完成的春天",
  "城市呼吸",
  "Soft Landing",
  "潮汐手记",
];

const trackNames = [
  "在光抵达以前",
  "夏夜晚风",
  "温柔的岛",
  "月光信箱",
  "凌晨四点的海",
  "好梦留声机",
  "透明星期日",
  "穿过你的城市",
  "银河便利店",
  "雨后慢行",
  "再见，蓝色时刻",
  "白日焰火",
  "向南的列车",
  "失重花园",
  "安静地沸腾",
  "一万次黄昏",
  "云层以外",
  "睡前电影",
  "平行海岸",
  "未寄出的明信片",
];

const genres = ["另类流行", "City Pop", "独立摇滚", "氛围音乐", "电子", "民谣"];
const compoundArtistFixture = "*菜乃/ろん/こばと/F9/nayuta/のぞむ/nameless";

function demoArtistForTrack(index: number): string {
  if (index === 120) return compoundArtistFixture;
  if (index === 121) return "40mP";
  if (index === 122) return "40mP/GUMI";
  return artistNames[(index * 7 + 1) % artistNames.length];
}

export const albums: Album[] = Array.from({ length: 24 }, (_, index) => ({
  id: `album-${index}`,
  title: albumNames[index % albumNames.length],
  artist: artistNames[(index * 5 + 2) % artistNames.length],
  year: 2025 - (index % 14),
  hue: (218 + index * 29) % 360,
  trackCount: 8 + (index % 7),
  description: index % 3 === 0 ? "编辑精选 · 空间音频" : "无损音质",
}));

export const artists: Artist[] = artistNames.map((name, index) => ({
  id: `artist-${index}`,
  name,
  hue: (332 + index * 37) % 360,
  listeners: `${(18.2 + index * 7.7).toFixed(1)} 万听众`,
  caption: index % 2 === 0 ? "本月常听" : "来自你的资料库",
}));

export const tracks: Track[] = Array.from({ length: 5000 }, (_, index) => {
  const seconds = 182 + ((index * 17) % 155);
  return {
    id: `track-${index}`,
    title: `${trackNames[index % trackNames.length]}${index >= trackNames.length ? ` ${Math.floor(index / trackNames.length) + 1}` : ""}`,
    artist: demoArtistForTrack(index),
    album: albumNames[(index * 11 + 3) % albumNames.length],
    duration: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    seconds,
    year: 2025 - (index % 18),
    genre: genres[index % genres.length],
    hue: (194 + index * 23) % 360,
    liked: index % 11 === 0,
  };
});

export const playlists: Playlist[] = [
  { id: "daily", name: "今日私享", subtitle: "为你更新 · 50 首", hue: 244, count: 50 },
  { id: "night", name: "午夜仍未结束", subtitle: "独立流行与梦泡", hue: 278, count: 76 },
  { id: "city", name: "城市漫游指南", subtitle: "City Pop / Soul", hue: 16, count: 42 },
  { id: "focus", name: "透明工作室", subtitle: "专注与氛围", hue: 187, count: 94 },
  { id: "soft", name: "Soft Landing", subtitle: "安静降落", hue: 329, count: 38 },
  { id: "memory", name: "青春期留声机", subtitle: "2010—2016", hue: 43, count: 128 },
  { id: "road", name: "沿海公路", subtitle: "开车时听", hue: 204, count: 61 },
  { id: "rain", name: "下雨的星期日", subtitle: "慢一点也没关系", hue: 153, count: 55 },
];

export const dailyTracks = tracks.slice(0, 8);

export const lyrics = [
  { time: "00:00", line: "（前奏）" },
  { time: "00:18", line: "天亮以前，城市还没说话" },
  { time: "00:27", line: "我们沿着没有名字的路出发" },
  { time: "00:38", line: "风把昨天折成一封很轻的信" },
  { time: "00:49", line: "放进外套口袋，也不急着回答" },
  { time: "01:02", line: "你说海的尽头，也许只是另一片海" },
  { time: "01:15", line: "而我只想记住，此刻的月台" },
  { time: "01:28", line: "在光抵达以前，再陪我走一段吧" },
  { time: "01:43", line: "让沉默像雪一样，慢慢落下来" },
  { time: "02:01", line: "那些没能说出口的，也都不算遗憾" },
  { time: "02:17", line: "清晨会替我们，把影子轻轻展开" },
];

export const getTracksForAlbum = (album: Album) =>
  tracks.filter((track) => track.album === album.title).slice(0, album.trackCount);
