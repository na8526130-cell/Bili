import type {
  DanmakuItem,
  DanmakuSettings,
  FavoriteEntry,
  HistoryEntry,
  ReplyItem,
} from './types';

export function formatCount(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 100000000) return `${(num / 100000000).toFixed(1).replace(/\.0$/, '')}億`;
  if (num >= 10000) return `${(num / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return num.toLocaleString('ja-JP');
}

export function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export function formatRelativeDate(unixSec: number): string {
  if (!unixSec) return '';
  const now = Math.floor(Date.now() / 1000);
  const diff = now - unixSec;
  if (diff < 60) return 'たった今';
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}日前`;
  const d = new Date(unixSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y === new Date().getFullYear() ? `${m}-${day}` : `${y}-${m}-${day}`;
}

export function formatFullDate(unixSec: number): string {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(
    2,
    '0',
  )}`;
}

export function extractBiliIdFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(trimmed)) return trimmed;
  if (/^av\d{1,12}$/i.test(trimmed)) return trimmed.toLowerCase();
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.hostname === 'www.bilibili.com' ||
      parsed.hostname === 'bilibili.com' ||
      parsed.hostname === 'm.bilibili.com'
    ) {
      const m = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d{1,12})/i);
      if (m) return m[1];
    }
  } catch {
    // not a URL
  }
  return null;
}

export function shortCodec(codec: string): string {
  if (!codec || codec === 'none') return '—';
  const low = codec.toLowerCase();
  if (low.startsWith('avc1')) return 'H.264';
  if (low.startsWith('hvc1') || low.startsWith('hev1')) return 'HEVC';
  if (low.startsWith('av01')) return 'AV1';
  if (low.startsWith('mp4a')) return 'AAC';
  if (low.startsWith('opus')) return 'Opus';
  return codec.split('.')[0];
}

// ---------- LocalStorage Helpers ----------

const KEYS = {
  history: 'bili_hls_history_v1',
  favorites: 'bili_hls_favorites_v1',
  likes: 'bili_hls_likes_v1',
  coins: 'bili_hls_coins_v1',
  follows: 'bili_hls_follows_v1',
  searchHistory: 'bili_hls_search_history_v1',
  danmakuSettings: 'bili_hls_dm_settings_v1',
  localDanmakuPrefix: 'bili_hls_local_dm_',
  localRepliesPrefix: 'bili_hls_local_reply_',
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson<T>(key: string, value: T): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // quota or unavailable
  }
}

export function loadHistory(): HistoryEntry[] {
  return readJson<HistoryEntry[]>(KEYS.history, []);
}

export function saveHistory(list: HistoryEntry[]): void {
  writeJson(KEYS.history, list.slice(0, 100));
}

export function loadFavorites(): FavoriteEntry[] {
  return readJson<FavoriteEntry[]>(KEYS.favorites, []);
}

export function saveFavorites(list: FavoriteEntry[]): void {
  writeJson(KEYS.favorites, list.slice(0, 200));
}

export function loadStringSet(keyName: 'likes' | 'coins' | 'follows'): string[] {
  return readJson<string[]>(KEYS[keyName], []);
}

export function saveStringSet(keyName: 'likes' | 'coins' | 'follows', list: string[]): void {
  writeJson(KEYS[keyName], Array.from(new Set(list)));
}

export function loadSearchHistory(): string[] {
  return readJson<string[]>(KEYS.searchHistory, []);
}

export function saveSearchHistory(list: string[]): void {
  writeJson(KEYS.searchHistory, list.slice(0, 12));
}

export const DEFAULT_DANMAKU_SETTINGS: DanmakuSettings = {
  enabled: true,
  opacity: 0.9,
  speed: 1,
  area: 0.75,
  fontSize: 20,
};

export function loadDanmakuSettings(): DanmakuSettings {
  return { ...DEFAULT_DANMAKU_SETTINGS, ...readJson<Partial<DanmakuSettings>>(KEYS.danmakuSettings, {}) };
}

export function saveDanmakuSettings(settings: DanmakuSettings): void {
  writeJson(KEYS.danmakuSettings, settings);
}

export function loadLocalDanmaku(bvid: string, page: number): DanmakuItem[] {
  return readJson<DanmakuItem[]>(`${KEYS.localDanmakuPrefix}${bvid}_p${page}`, []);
}

export function saveLocalDanmaku(bvid: string, page: number, items: DanmakuItem[]): void {
  writeJson(`${KEYS.localDanmakuPrefix}${bvid}_p${page}`, items.slice(-200));
}

export function loadLocalReplies(bvid: string): ReplyItem[] {
  return readJson<ReplyItem[]>(`${KEYS.localRepliesPrefix}${bvid}`, []);
}

export function saveLocalReplies(bvid: string, items: ReplyItem[]): void {
  writeJson(`${KEYS.localRepliesPrefix}${bvid}`, items.slice(0, 50));
}

export const CHANNELS: Array<{ id: string; label: string; rid: number }> = [
  { id: 'popular', label: '総合', rid: -1 },
  { id: 'all', label: 'ランキング', rid: 0 },
  { id: 'douga', label: 'アニメ', rid: 1 },
  { id: 'music', label: '音楽', rid: 3 },
  { id: 'dance', label: 'ダンス', rid: 129 },
  { id: 'game', label: 'ゲーム', rid: 4 },
  { id: 'knowledge', label: '知識', rid: 36 },
  { id: 'tech', label: 'テック', rid: 188 },
  { id: 'sports', label: 'スポーツ', rid: 234 },
  { id: 'food', label: 'グルメ', rid: 211 },
  { id: 'kichiku', label: '鬼畜・MAD', rid: 119 },
  { id: 'cine', label: '映画・ドラマ', rid: 181 },
];
