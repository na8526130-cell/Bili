export interface VideoOwner {
  mid: number;
  name: string;
  face: string;
}

export interface VideoStat {
  view: number;
  danmaku: number;
  reply: number;
  favorite: number;
  coin: number;
  share: number;
  like: number;
}

export interface VideoCardItem {
  bvid: string;
  aid: number;
  cid?: number;
  title: string;
  pic: string;
  desc: string;
  duration: number;
  durationText: string;
  pubdate: number;
  tname: string;
  owner: VideoOwner;
  stat: {
    view: number;
    danmaku: number;
    like?: number;
    favorite?: number;
  };
}

export interface VideoPageItem {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

export interface VideoDetail extends VideoCardItem {
  pages: VideoPageItem[];
  stat: VideoStat;
  tags: string[];
  copyright: number;
  related: VideoCardItem[];
}

export interface DanmakuItem {
  id: string;
  time: number;
  mode: 1 | 4 | 5; // 1: scroll, 4: bottom, 5: top
  size: number;
  color: string;
  timestamp: number;
  text: string;
  isLocal?: boolean;
}

export interface ReplyItem {
  rpid: number;
  member: {
    mid: number;
    uname: string;
    avatar: string;
    level: number;
  };
  message: string;
  like: number;
  ctime: number;
  rcount: number;
  replies: Array<{
    rpid: number;
    uname: string;
    message: string;
    like: number;
    ctime: number;
  }>;
  isLocal?: boolean;
}

export interface YtDlpFormat {
  formatId: string;
  ext: string;
  protocol: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  vcodec: string;
  acodec: string;
  tbr: number | null;
  vbr: number | null;
  abr: number | null;
  filesize: number | null;
  formatNote: string;
  isVideoOnly: boolean;
  isAudioOnly: boolean;
  isMuxed: boolean;
  isHlsCompatible: boolean;
}

export interface YtDlpInfoResponse {
  bvid: string;
  page: number;
  title: string;
  duration: number;
  uploader: string;
  thumbnail: string;
  isNativeHls: boolean;
  formats: YtDlpFormat[];
  videoQualities: YtDlpFormat[];
  bestAudio: YtDlpFormat | null;
  ytdlpCommand: string;
}

export type HlsEngine = 'pure-hls' | 'ffmpeg' | 'mp4-fallback';

export interface HlsJobResponse {
  jobId: string;
  bvid: string;
  page: number;
  engine: HlsEngine;
  extractor?: 'fast-dash' | 'yt-dlp' | 'playurl-mp4';
  ffmpegAvailable: boolean;
  status: 'preparing' | 'streaming' | 'ready' | 'error';
  playlistUrl: string;
  videoPlaylistUrl?: string;
  audioPlaylistUrl?: string;
  mediaUrl?: string;
  downloadUrl: string;
  segmentsReady: number;
  totalSegments?: number;
  duration: number;
  selectedVideo: YtDlpFormat | null;
  selectedAudio: YtDlpFormat | null;
  videoQualities: YtDlpFormat[];
  audioQualities?: YtDlpFormat[];
  audioOnly?: boolean;
  allFormats: YtDlpFormat[];
  ytdlpCommand: string;
  error?: string;
  isNativeHls?: boolean;
}

export interface SearchResponse {
  keyword: string;
  page: number;
  pageSize: number;
  numResults: number;
  numPages: number;
  results: VideoCardItem[];
}

export interface HotwordItem {
  keyword: string;
  showName: string;
}

export interface HistoryEntry {
  bvid: string;
  title: string;
  pic: string;
  ownerName: string;
  duration: number;
  progress: number;
  page: number;
  watchedAt: number;
}

export interface FavoriteEntry {
  bvid: string;
  title: string;
  pic: string;
  ownerName: string;
  duration: number;
  view: number;
  danmaku: number;
  savedAt: number;
}

export interface DanmakuSettings {
  enabled: boolean;
  opacity: number;
  speed: number;
  area: number; // 0.25, 0.5, 0.75, 1
  fontSize: number;
}
