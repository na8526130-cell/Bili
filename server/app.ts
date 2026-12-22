import express, { Request, Response } from 'express';
import { execFile, execFileSync, spawn, ChildProcess } from 'child_process';
import { Readable } from 'stream';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import net from 'net';
import dotenv from 'dotenv';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const APP_ROOT = process.cwd();
const YTDLP_BIN = fs.existsSync(path.join(APP_ROOT, 'bin', 'yt-dlp'))
  ? path.join(APP_ROOT, 'bin', 'yt-dlp')
  : 'yt-dlp';
const HLS_ROOT = path.resolve('/tmp/bili-hls');
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

fs.mkdirSync(HLS_ROOT, { recursive: true });

// ---------- Security & Validation Helpers ----------

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const AID_RE = /^av(\d{1,12})$/i;
const NUMERIC_ID_RE = /^\d{1,16}$/;
const FORMAT_ID_RE = /^[0-9A-Za-z_-]{1,20}$/;
const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const HLS_FILE_RE =
  /^(playlist\.m3u8|master\.m3u8|video\.m3u8|audio\.m3u8|video\.mp4|audio\.m4a|progressive\.mp4|seg_\d{3,6}\.ts)$/;
const RANGE_HEADER_RE = /^bytes=\d*-\d*$/;

function detectFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

const FFMPEG_AVAILABLE = detectFfmpeg();

const ALLOWED_IMAGE_HOSTS = [
  '.hdslb.com',
  '.biliimg.com',
  '.bilibili.com',
];

const ALLOWED_MEDIA_HOST_SUFFIXES = [
  '.bilivideo.com',
  '.bilivideo.cn',
  '.bilivideo.net',
  '.akamaized.net',
  '.hdslb.com',
  '.biliapi.net',
  '.biliimg.com',
  '.mirroraliov.com',
  '.bilicdn1.com',
  '.bilicdn2.com',
  '.bilicdn3.com',
  '.bilicdn4.com',
];

const ALLOWED_RIDS = new Set([0, 1, 3, 4, 5, 36, 119, 129, 155, 160, 181, 188, 211, 217, 223, 234]);
const ALLOWED_SEARCH_ORDERS = new Set(['totalrank', 'click', 'pubdate', 'dm', 'stow']);
const ALLOWED_DURATIONS = new Set([0, 1, 2, 3, 4]);

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === 'metadata.google.internal') {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (ipType === 6) {
    return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
  }
  return false;
}

function validateImageUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    const host = parsed.hostname.toLowerCase();
    const ok = ALLOWED_IMAGE_HOSTS.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
    if (!ok) return null;
    parsed.protocol = 'https:';
    return parsed;
  } catch {
    return null;
  }
}

function validateMediaUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    const host = parsed.hostname.toLowerCase();
    const ok = ALLOWED_MEDIA_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
    if (!ok) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeHeaderValue(v: string): string {
  return String(v).replace(/[\r\n]+/g, ' ').trim();
}

function parseVideoId(input: string): { type: 'bvid' | 'aid'; value: string; url: string } | null {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;

  if (BVID_RE.test(trimmed)) {
    return { type: 'bvid', value: trimmed, url: `https://www.bilibili.com/video/${trimmed}` };
  }
  const aidMatch = trimmed.match(AID_RE);
  if (aidMatch) {
    const val = `av${aidMatch[1]}`;
    return { type: 'aid', value: val, url: `https://www.bilibili.com/video/${val}` };
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === 'www.bilibili.com' || host === 'bilibili.com' || host === 'm.bilibili.com') {
      const m = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d{1,12})/i);
      if (m) {
        const id = m[1];
        if (BVID_RE.test(id)) {
          return { type: 'bvid', value: id, url: `https://www.bilibili.com/video/${id}` };
        }
        if (AID_RE.test(id)) {
          const val = id.toLowerCase();
          return { type: 'aid', value: val, url: `https://www.bilibili.com/video/${val}` };
        }
      }
    }
  } catch {
    // not a URL
  }
  return null;
}

function stripHtmlTags(str: string): string {
  return String(str || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function parseDurationText(dur: string | number): { seconds: number; text: string } {
  if (typeof dur === 'number' && Number.isFinite(dur)) {
    const total = Math.max(0, Math.floor(dur));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const text =
      h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return { seconds: total, text };
  }
  const str = String(dur || '0:00').trim();
  const parts = str.split(':').map((n) => parseInt(n, 10) || 0);
  if (parts.length === 3) {
    const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
    return {
      seconds: total,
      text: `${parts[0]}:${String(parts[1]).padStart(2, '0')}:${String(parts[2]).padStart(2, '0')}`,
    };
  }
  if (parts.length === 2) {
    const total = parts[0] * 60 + parts[1];
    return {
      seconds: total,
      text: `${String(parts[0]).padStart(2, '0')}:${String(parts[1]).padStart(2, '0')}`,
    };
  }
  return parseDurationText(parts[0] || 0);
}

function normalizePic(pic: string): string {
  if (!pic) return '';
  if (pic.startsWith('//')) return `https:${pic}`;
  if (pic.startsWith('http://')) return `https://${pic.slice(7)}`;
  return pic;
}

function proxyImageUrl(pic: string): string {
  const normalized = normalizePic(pic);
  if (!normalized) return '';
  return `/api/image?url=${encodeURIComponent(normalized)}`;
}

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_CACHE_SIZE = 400;
const ALLOWED_THUMB_SPECS = new Set([
  '96w_96h_1c.webp',
  '480w_270h_1c.webp',
  '800w_450h_1c.webp',
  '960w_540h_1c.webp',
]);
const imageDataUriCache = new Map<string, { uri: string; expiresAt: number }>();

function extractRawPicUrl(pic: string): string {
  if (!pic || pic.startsWith('data:')) return '';
  if (pic.startsWith('/api/image?url=')) {
    try {
      const u = new URL(pic, 'http://local');
      return normalizePic(u.searchParams.get('url') || '');
    } catch {
      return '';
    }
  }
  return normalizePic(pic);
}

function withThumbSuffix(normalized: string, spec: string): string {
  if (!spec || !normalized) return normalized;
  try {
    const u = new URL(normalized);
    if (
      u.hostname.toLowerCase().endsWith('.hdslb.com') &&
      !u.pathname.includes('@') &&
      !u.search
    ) {
      return `${normalized}@${spec}`;
    }
  } catch {
    // ignore
  }
  return normalized;
}

async function fetchOneImageDataUri(targetUrl: string): Promise<string | null> {
  const parsed = validateImageUrl(targetUrl);
  if (!parsed) return null;
  const upstream = await fetch(parsed.toString(), {
    headers: {
      'User-Agent': DEFAULT_UA,
      Referer: 'https://www.bilibili.com/',
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!upstream.ok) return null;
  const ct = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ct.startsWith('image/')) return null;
  const cl = parseInt(upstream.headers.get('content-length') || '0', 10);
  if (cl > MAX_INLINE_IMAGE_BYTES) return null;
  const buf = Buffer.from(await upstream.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_INLINE_IMAGE_BYTES) return null;
  return `data:${ct};base64,${buf.toString('base64')}`;
}

async function picToBase64(pic: string, spec = '480w_270h_1c.webp'): Promise<string> {
  if (!pic) return '';
  if (pic.startsWith('data:')) return pic;
  const normalized = extractRawPicUrl(pic);
  if (!normalized || !validateImageUrl(normalized)) return pic;

  const sizedUrl = withThumbSuffix(normalized, spec);
  const now = Date.now();
  const cached = imageDataUriCache.get(sizedUrl);
  if (cached && now < cached.expiresAt) return cached.uri;

  try {
    let uri = await fetchOneImageDataUri(sizedUrl);
    if (!uri && sizedUrl !== normalized) {
      uri = await fetchOneImageDataUri(normalized);
    }
    if (uri) {
      if (imageDataUriCache.size >= MAX_IMAGE_CACHE_SIZE) {
        const oldest = imageDataUriCache.keys().next().value;
        if (oldest) imageDataUriCache.delete(oldest);
      }
      imageDataUriCache.set(sizedUrl, { uri, expiresAt: now + 30 * 60 * 1000 });
      return uri;
    }
  } catch {
    // fall back to /api/image proxy
  }
  return proxyImageUrl(normalized);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= items.length) break;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function inlineArchiveListImages<T extends { pic: string; owner?: { face: string } }>(
  list: T[],
  heroCount = 0,
): Promise<T[]> {
  return mapWithConcurrency(list, 10, async (item, idx) => {
    const thumbSpec = idx < heroCount ? '800w_450h_1c.webp' : '480w_270h_1c.webp';
    const pic = await picToBase64(item.pic, thumbSpec);
    if (item.owner) {
      const face = await picToBase64(item.owner.face, '96w_96h_1c.webp');
      return { ...item, pic, owner: { ...item.owner, face } };
    }
    return { ...item, pic };
  });
}

// ---------- Guest buvid Cookie Cache ----------

let cookieCache: { header: string; expiresAt: number } | null = null;
const bvidCidCache = new Map<string, { cid: number; duration: number; expiresAt: number }>();

async function getBilibiliCookie(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cookieCache && Date.now() < cookieCache.expiresAt) {
    return cookieCache.header;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: {
        'User-Agent': DEFAULT_UA,
        Referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: { b_3?: string; b_4?: string } };
      const b3 = json?.data?.b_3;
      const b4 = json?.data?.b_4;
      if (b3 && b4) {
        const header = `buvid3=${b3}; buvid4=${b4}`;
        cookieCache = { header, expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
        return header;
      }
    }
  } catch {
    // fallback empty cookie
  }
  return '';
}

// Pre-warm guest cookie in background at boot so first search/view avoids roundtrip
getBilibiliCookie().catch(() => {});

async function fetchBiliJson(url: string, referer = 'https://www.bilibili.com/', useCookie = false) {
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Referer: referer,
    Accept: 'application/json, text/plain, */*',
  };
  if (useCookie) {
    const cookie = await getBilibiliCookie();
    if (cookie) headers.Cookie = cookie;
  }
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  let text = await res.text();
  if (useCookie && (!res.ok || text.trim().startsWith('<'))) {
    const freshCookie = await getBilibiliCookie(true);
    if (freshCookie) {
      headers.Cookie = freshCookie;
      res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      text = await res.text();
    }
  }
  if (!res.ok) {
    throw new Error(`Bilibili API HTTP ${res.status}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON response from Bilibili');
  }
}

// ---------- Normalizers ----------

function normalizeArchiveItem(item: any) {
  const dur = parseDurationText(item.duration ?? 0);
  return {
    bvid: String(item.bvid || ''),
    aid: Number(item.aid || 0),
    cid: item.cid ? Number(item.cid) : undefined,
    title: stripHtmlTags(item.title || ''),
    pic: proxyImageUrl(item.pic || ''),
    desc: stripHtmlTags(item.desc || ''),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.ctime || 0),
    tname: String(item.tname || item.tname_v2 || ''),
    owner: {
      mid: Number(item.owner?.mid || 0),
      name: String(item.owner?.name || ''),
      face: proxyImageUrl(item.owner?.face || ''),
    },
    stat: {
      view: Number(item.stat?.view || 0),
      danmaku: Number(item.stat?.danmaku || 0),
      like: Number(item.stat?.like || 0),
      favorite: Number(item.stat?.favorite || 0),
    },
  };
}

function normalizeSearchItem(item: any) {
  const dur = parseDurationText(item.duration ?? 0);
  return {
    bvid: String(item.bvid || ''),
    aid: Number(item.aid || 0),
    title: stripHtmlTags(item.title || ''),
    pic: proxyImageUrl(item.pic || ''),
    desc: stripHtmlTags(item.description || ''),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.senddate || 0),
    tname: String(item.typename || ''),
    owner: {
      mid: Number(item.mid || 0),
      name: String(item.author || ''),
      face: proxyImageUrl(item.upic || ''),
    },
    stat: {
      view: Number(item.play || 0),
      danmaku: Number(item.video_review ?? item.danmaku ?? 0),
      like: Number(item.like || 0),
      favorite: Number(item.favorites || 0),
    },
  };
}

// ---------- yt-dlp Extraction Cache & Helpers ----------

interface RawYtDlpFormat {
  format_id?: string;
  ext?: string;
  protocol?: string;
  url?: string;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
  tbr?: number | null;
  vbr?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  format_note?: string;
  http_headers?: Record<string, string>;
  segment_base?: {
    initialization?: string;
    index_range?: string;
  };
}

interface CleanYtDlpFormat {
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

interface CachedYtDlpExtraction {
  bvid: string;
  page: number;
  title: string;
  duration: number;
  uploader: string;
  thumbnail: string;
  rawFormats: RawYtDlpFormat[];
  cleanFormats: CleanYtDlpFormat[];
  videoQualities: CleanYtDlpFormat[];
  audioQualities: CleanYtDlpFormat[];
  audioRawList: RawYtDlpFormat[];
  bestAudio: CleanYtDlpFormat | null;
  bestAudioRaw: RawYtDlpFormat | null;
  isNativeHls: boolean;
  ytdlpCommand: string;
  extractor?: 'fast-dash' | 'yt-dlp';
  expiresAt: number;
}

const ytdlpCache = new Map<string, CachedYtDlpExtraction>();
const ytdlpInFlight = new Map<string, Promise<CachedYtDlpExtraction>>();

function isCodecHlsCompatible(vcodec: string): boolean {
  const c = (vcodec || '').toLowerCase();
  return c.startsWith('avc1') || c.startsWith('h264');
}

function toCleanFormat(f: RawYtDlpFormat): CleanYtDlpFormat {
  const vcodec = f.vcodec || 'none';
  const acodec = f.acodec || 'none';
  const hasVideo = vcodec !== 'none';
  const hasAudio = acodec !== 'none';
  const isM3u8 = (f.protocol || '').includes('m3u8');
  return {
    formatId: String(f.format_id || ''),
    ext: String(f.ext || ''),
    protocol: String(f.protocol || ''),
    width: typeof f.width === 'number' ? f.width : null,
    height: typeof f.height === 'number' ? f.height : null,
    fps: typeof f.fps === 'number' ? f.fps : null,
    vcodec,
    acodec,
    tbr: typeof f.tbr === 'number' ? Math.round(f.tbr * 10) / 10 : null,
    vbr: typeof f.vbr === 'number' ? Math.round(f.vbr * 10) / 10 : null,
    abr: typeof f.abr === 'number' ? Math.round(f.abr * 10) / 10 : null,
    filesize: typeof f.filesize === 'number' ? f.filesize : typeof f.filesize_approx === 'number' ? f.filesize_approx : null,
    formatNote: String(f.format_note || (f.height ? `${f.height}p` : '')),
    isVideoOnly: hasVideo && !hasAudio,
    isAudioOnly: !hasVideo && hasAudio,
    isMuxed: hasVideo && hasAudio,
    isHlsCompatible: hasVideo ? isCodecHlsCompatible(vcodec) || isM3u8 : acodec.toLowerCase().startsWith('mp4a'),
  };
}

function buildTargetUrl(idInfo: { type: 'bvid' | 'aid'; value: string; url: string }, page: number): string {
  return page > 1 ? `${idInfo.url}?p=${page}` : idInfo.url;
}

async function runYtDlpExtract(
  idInfo: { type: 'bvid' | 'aid'; value: string; url: string },
  page: number,
  forceYtDlp = false,
): Promise<CachedYtDlpExtraction> {
  const cacheKey = `${idInfo.value}_p${page}`;
  const cached = ytdlpCache.get(cacheKey);
  if (
    cached &&
    Date.now() < cached.expiresAt &&
    (!forceYtDlp || cached.extractor !== 'fast-dash')
  ) {
    return cached;
  }
  const existingPromise = ytdlpInFlight.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const targetUrl = buildTargetUrl(idInfo, page);
  const promise = new Promise<CachedYtDlpExtraction>((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--dump-single-json',
      '--socket-timeout',
      '15',
      targetUrl,
    ];
    execFile(YTDLP_BIN, args, { timeout: 30000, maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      ytdlpInFlight.delete(cacheKey);
      if (err) {
        const msg = String(stderr || err.message || 'yt-dlp failed');
        if (/vip|premium|paid|member|drm|region|geo|copyright|unavailable|404/i.test(msg)) {
          reject(new Error('この動画は有料・地域制限・または非公開のため、公開ストリームを抽出できません。'));
        } else {
          reject(new Error(`yt-dlpでの情報抽出に失敗しました: ${msg.split('\n')[0].slice(0, 140)}`));
        }
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const rawFormats: RawYtDlpFormat[] = Array.isArray(info.formats) ? info.formats : [];
        const cleanFormats = rawFormats.map(toCleanFormat).filter((f) => f.formatId);

        // Deduplicate best video per height (preferring H.264 / avc1 for universal HLS MPEG-TS playback)
        const byHeight = new Map<number, CleanYtDlpFormat>();
        for (const f of cleanFormats) {
          if (f.isAudioOnly || !f.height) continue;
          const prev = byHeight.get(f.height);
          if (!prev) {
            byHeight.set(f.height, f);
            continue;
          }
          const score = (x: CleanYtDlpFormat) =>
            (x.isHlsCompatible ? 100000 : 0) + (x.isMuxed ? 5000 : 0) + (x.vbr || x.tbr || 0);
          if (score(f) > score(prev)) {
            byHeight.set(f.height, f);
          }
        }
        const videoQualities = Array.from(byHeight.values()).sort((a, b) => (b.height || 0) - (a.height || 0));

        const audioEntries = rawFormats
          .map((raw) => ({ raw, clean: toCleanFormat(raw) }))
          .filter((x) => x.clean.isAudioOnly && x.raw.url)
          .sort((a, b) => (b.clean.abr || b.clean.tbr || 0) - (a.clean.abr || a.clean.tbr || 0));

        const bestAudioObj = audioEntries[0] || null;
        const isNativeHls = cleanFormats.some((f) => f.protocol.includes('m3u8'));

        const result: CachedYtDlpExtraction = {
          bvid: idInfo.value,
          page,
          title: String(info.title || idInfo.value),
          duration: Number(info.duration || 0),
          uploader: String(info.uploader || ''),
          thumbnail: proxyImageUrl(info.thumbnail || ''),
          rawFormats,
          cleanFormats,
          videoQualities,
          audioQualities: audioEntries.map((x) => x.clean),
          audioRawList: audioEntries.map((x) => x.raw),
          bestAudio: bestAudioObj ? bestAudioObj.clean : null,
          bestAudioRaw: bestAudioObj ? bestAudioObj.raw : null,
          isNativeHls,
          ytdlpCommand: `yt-dlp -f "bestvideo[vcodec^=avc1]+bestaudio/best" --hls-prefer-ffmpeg "${targetUrl}"`,
          expiresAt: Date.now() + 20 * 60 * 1000,
        };
        ytdlpCache.set(cacheKey, result);
        resolve(result);
      } catch {
        reject(new Error('yt-dlpの出力JSONを解析できませんでした。'));
      }
    });
  });

  ytdlpInFlight.set(cacheKey, promise);
  return promise;
}

// Fast direct Bilibili DASH extractor (~0.3s vs ~2.7s Python yt-dlp startup)
async function runFastDashExtract(
  idInfo: { type: 'bvid' | 'aid'; value: string; url: string },
  page: number,
  knownCid?: number,
): Promise<CachedYtDlpExtraction | null> {
  const cacheKey = `${idInfo.value}_p${page}`;
  const cached = ytdlpCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached;
  }

  try {
    const queryParam =
      idInfo.type === 'bvid'
        ? `bvid=${encodeURIComponent(idInfo.value)}`
        : `aid=${encodeURIComponent(idInfo.value.slice(2))}`;

    let cid = knownCid && Number.isFinite(knownCid) && knownCid > 0 ? Math.floor(knownCid) : 0;
    let title = idInfo.value;
    let duration = 0;
    let uploader = '';
    let thumbnail = '';

    if (!cid) {
      const memCid = bvidCidCache.get(cacheKey);
      if (memCid && Date.now() < memCid.expiresAt) {
        cid = memCid.cid;
        duration = memCid.duration;
      }
    }

    if (!cid) {
      const viewJson = await fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/wbi/view?${queryParam}`,
        'https://www.bilibili.com/',
        true,
      );
      if (viewJson?.code !== 0 || !viewJson?.data) return null;
      const d = viewJson.data;
      const pages: any[] = Array.isArray(d.pages) ? d.pages : [];
      const ep = pages.find((p) => Number(p.page) === page) || pages[0];
      cid = Number(ep?.cid || d.cid || 0);
      duration = Number(ep?.duration || d.duration || 0);
      title = stripHtmlTags(d.title || idInfo.value);
      uploader = String(d.owner?.name || '');
      thumbnail = proxyImageUrl(d.pic || '');
      if (cid > 0) {
        bvidCidCache.set(cacheKey, { cid, duration, expiresAt: Date.now() + 30 * 60 * 1000 });
      }
    }

    if (!cid) return null;

    const playJson = await fetchBiliJson(
      `https://api.bilibili.com/x/player/wbi/playurl?${queryParam}&cid=${cid}&qn=80&fnval=4048&fnver=0&fourk=0`,
      'https://www.bilibili.com/',
      true,
    );
    const dash = playJson?.data?.dash;
    if (playJson?.code !== 0 || !dash || !Array.isArray(dash.video) || dash.video.length === 0) {
      return null;
    }

    if (!duration && typeof dash.duration === 'number') {
      duration = dash.duration;
    }

    const baseHeaders: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      Referer: 'https://www.bilibili.com/',
    };

    const rawFormats: RawYtDlpFormat[] = [];

    for (const a of Array.isArray(dash.audio) ? dash.audio : []) {
      const url = a.baseUrl || a.base_url;
      if (!url) continue;
      const abr = a.bandwidth ? Math.round((a.bandwidth / 1000) * 10) / 10 : null;
      rawFormats.push({
        format_id: String(a.id),
        ext: 'm4a',
        protocol: 'https',
        url,
        width: null,
        height: null,
        fps: null,
        vcodec: 'none',
        acodec: String(a.codecs || 'mp4a.40.2'),
        tbr: abr,
        abr,
        filesize: duration && a.bandwidth ? Math.round((duration * a.bandwidth) / 8) : null,
        format_note: 'audio only',
        http_headers: baseHeaders,
        segment_base: a.segment_base || a.SegmentBase,
      });
    }

    for (const v of dash.video) {
      const url = v.baseUrl || v.base_url;
      if (!url) continue;
      const vbr = v.bandwidth ? Math.round((v.bandwidth / 1000) * 10) / 10 : null;
      const fps = parseFloat(String(v.frameRate || v.frame_rate || '')) || null;
      rawFormats.push({
        format_id: String(v.id),
        ext: 'mp4',
        protocol: 'https',
        url,
        width: typeof v.width === 'number' ? v.width : null,
        height: typeof v.height === 'number' ? v.height : null,
        fps,
        vcodec: String(v.codecs || 'avc1'),
        acodec: 'none',
        tbr: vbr,
        vbr,
        filesize: duration && v.bandwidth ? Math.round((duration * v.bandwidth) / 8) : null,
        format_note: v.height ? `${v.height}p` : '',
        http_headers: baseHeaders,
        segment_base: v.segment_base || v.SegmentBase,
      });
    }

    const cleanFormats = rawFormats.map(toCleanFormat).filter((f) => f.formatId);

    const byHeight = new Map<number, CleanYtDlpFormat>();
    for (const f of cleanFormats) {
      if (f.isAudioOnly || !f.height) continue;
      const prev = byHeight.get(f.height);
      if (!prev) {
        byHeight.set(f.height, f);
        continue;
      }
      const score = (x: CleanYtDlpFormat) =>
        (x.isHlsCompatible ? 100000 : 0) + (x.vbr || x.tbr || 0);
      if (score(f) > score(prev)) {
        byHeight.set(f.height, f);
      }
    }
    const videoQualities = Array.from(byHeight.values()).sort(
      (a, b) => (b.height || 0) - (a.height || 0),
    );

    const audioEntries = rawFormats
      .map((raw) => ({ raw, clean: toCleanFormat(raw) }))
      .filter((x) => x.clean.isAudioOnly && x.raw.url)
      .sort((a, b) => (b.clean.abr || b.clean.tbr || 0) - (a.clean.abr || a.clean.tbr || 0));

    const bestAudioObj = audioEntries[0] || null;
    const targetUrl = buildTargetUrl(idInfo, page);

    const result: CachedYtDlpExtraction = {
      bvid: idInfo.value,
      page,
      title,
      duration,
      uploader,
      thumbnail,
      rawFormats,
      cleanFormats,
      videoQualities,
      audioQualities: audioEntries.map((x) => x.clean),
      audioRawList: audioEntries.map((x) => x.raw),
      bestAudio: bestAudioObj ? bestAudioObj.clean : null,
      bestAudioRaw: bestAudioObj ? bestAudioObj.raw : null,
      isNativeHls: false,
      ytdlpCommand: `yt-dlp -f "bestvideo[vcodec^=avc1]+bestaudio/best" --hls-prefer-ffmpeg "${targetUrl}"`,
      extractor: 'fast-dash',
      expiresAt: Date.now() + 20 * 60 * 1000,
    };
    ytdlpCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

// ---------- Pure Node.js fMP4 (sidx) -> HLS v7 (No ffmpeg needed!) ----------

interface Fmp4Segment {
  offset: number;
  size: number;
  duration: number;
}

interface Fmp4Index {
  totalSize: number;
  initEnd: number;
  targetDuration: number;
  segments: Fmp4Segment[];
  initBuf: Buffer; // cached ftyp+moov (~900B) for instant 1ms Range response!
}

function parseSidxBox(buf: Buffer, sidxOffset: number, sidxSize: number): Fmp4Segment[] | null {
  if (sidxOffset + 16 > buf.length || sidxOffset + sidxSize > buf.length) return null;
  let pos = sidxOffset + 8; // skip size + 'sidx'
  const version = buf.readUInt8(pos);
  pos += 4; // version (1) + flags (3)
  pos += 4; // reference_ID
  const timescale = buf.readUInt32BE(pos);
  pos += 4;
  if (!timescale) return null;

  let firstOffset = 0;
  if (version === 0) {
    if (pos + 8 > buf.length) return null;
    pos += 4; // earliest_presentation_time
    firstOffset = buf.readUInt32BE(pos);
    pos += 4;
  } else {
    if (pos + 16 > buf.length) return null;
    pos += 8; // earliest_presentation_time (64-bit)
    firstOffset = Number(buf.readBigUInt64BE(pos));
    pos += 8;
  }
  if (pos + 4 > buf.length) return null;
  pos += 2; // reserved
  const refCount = buf.readUInt16BE(pos);
  pos += 2;

  if (refCount === 0 || pos + refCount * 12 > sidxOffset + sidxSize) return null;

  let dataOffset = sidxOffset + sidxSize + firstOffset;
  const segments: Fmp4Segment[] = [];
  for (let i = 0; i < refCount; i++) {
    const ref = buf.readUInt32BE(pos);
    pos += 4;
    const size = ref & 0x7fffffff;
    const subDur = buf.readUInt32BE(pos);
    pos += 4;
    pos += 4; // SAP flags
    if (size <= 0) return null;
    segments.push({ offset: dataOffset, size, duration: subDur / timescale });
    dataOffset += size;
  }
  return segments;
}

function buildFetchHeaders(rawHeaders?: Record<string, string>, range?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Referer: 'https://www.bilibili.com/',
  };
  if (rawHeaders) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k && v && !k.toLowerCase().startsWith('accept-encoding') && k.toLowerCase() !== 'range') {
        headers[sanitizeHeaderValue(k)] = sanitizeHeaderValue(v);
      }
    }
  }
  if (range) headers.Range = range;
  return headers;
}

async function fetchFmp4Index(
  url: string,
  rawHeaders?: Record<string, string>,
  segmentBase?: { initialization?: string; index_range?: string },
): Promise<Fmp4Index | null> {
  // Fast path: exact SegmentBase range (usually ~1.4 KB in a single roundtrip!)
  const probeRanges: number[] = [];
  if (segmentBase?.index_range) {
    const m = segmentBase.index_range.match(/^(\d+)-(\d+)$/);
    if (m) {
      const end = Number(m[2]);
      if (Number.isFinite(end) && end > 0 && end < 512 * 1024) {
        probeRanges.push(end);
      }
    }
  }
  probeRanges.push(65535, 262143);

  for (const probeEnd of probeRanges) {
    const res = await fetch(url, {
      headers: buildFetchHeaders(rawHeaders, `bytes=0-${probeEnd}`),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok && res.status !== 206) return null;
    const contentRange = res.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)$/);
    const totalSize = totalMatch
      ? Number(totalMatch[1])
      : Number(res.headers.get('content-length') || 0);
    const buf = Buffer.from(await res.arrayBuffer());

    let off = 0;
    let initEnd = 0;
    let needMore = false;
    while (off + 8 <= buf.length) {
      const size = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      if (size === 0 || size === 1) break;
      if (type === 'moov') {
        if (off + size > buf.length) {
          needMore = true;
          break;
        }
        initEnd = off + size;
      } else if (type === 'sidx') {
        if (off + size > buf.length) {
          needMore = true;
          break;
        }
        const segments = parseSidxBox(buf, off, size);
        if (!segments || initEnd <= 0) return null;
        const maxDur = Math.max(...segments.map((s) => s.duration), 1);
        return {
          totalSize,
          initEnd,
          targetDuration: Math.ceil(maxDur),
          segments,
          initBuf: Buffer.from(buf.subarray(0, initEnd)),
        };
      } else if (type === 'moof' || type === 'mdat') {
        return null;
      }
      off += size;
    }
    if (!needMore) return null;
  }
  return null;
}

function buildFmp4MediaPlaylist(mediaUri: string, index: Fmp4Index): string {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${index.targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MAP:URI="${mediaUri}",BYTERANGE="${index.initEnd}@0"`,
  ];
  for (const seg of index.segments) {
    lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
    lines.push(`#EXT-X-BYTERANGE:${seg.size}@${seg.offset}`);
    lines.push(mediaUri);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function buildFmp4MasterPlaylist(
  video: CleanYtDlpFormat,
  audio: CleanYtDlpFormat | null,
  videoPlaylistUri: string,
  audioPlaylistUri: string,
): string {
  const codecs: string[] = [];
  if (video.vcodec && video.vcodec !== 'none') codecs.push(video.vcodec);
  if (audio && audio.acodec && audio.acodec !== 'none') codecs.push(audio.acodec);
  const bandwidth = Math.round(((video.vbr || video.tbr || 1200) + (audio?.abr || audio?.tbr || 128)) * 1000);
  const resolution =
    video.width && video.height ? `,RESOLUTION=${video.width}x${video.height}` : '';
  const frameRate = video.fps ? `,FRAME-RATE=${video.fps.toFixed(3)}` : '';

  const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  if (audio) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${audioPlaylistUri}"`,
    );
  }
  lines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${resolution}${frameRate},CODECS="${codecs.join(',')}"${
      audio ? ',AUDIO="audio"' : ''
    }`,
  );
  lines.push(videoPlaylistUri);
  return lines.join('\n') + '\n';
}

// ---------- HLS Job Manager (supports pure-hls, mp4-fallback, and optional ffmpeg) ----------

type HlsEngine = 'pure-hls' | 'ffmpeg' | 'mp4-fallback';

interface HlsJob {
  jobId: string;
  key: string;
  bvid: string;
  page: number;
  engine: HlsEngine;
  extractor: 'fast-dash' | 'yt-dlp' | 'playurl-mp4';
  dir: string;
  status: 'preparing' | 'streaming' | 'ready' | 'error';
  selectedVideo: CleanYtDlpFormat | null;
  selectedAudio: CleanYtDlpFormat | null;
  videoQualities: CleanYtDlpFormat[];
  audioQualities: CleanYtDlpFormat[];
  audioOnly?: boolean;
  allFormats: CleanYtDlpFormat[];
  duration: number;
  ytdlpCommand: string;
  error?: string;
  process: ChildProcess | null;
  createdAt: number;
  lastAccessedAt: number;
  // Pure HLS / Range proxy fields (zero disk usage)
  videoUrl?: string;
  videoHeaders?: Record<string, string>;
  videoIndex?: Fmp4Index;
  audioUrl?: string;
  audioHeaders?: Record<string, string>;
  audioIndex?: Fmp4Index;
  masterM3u8?: string;
  videoM3u8?: string;
  audioM3u8?: string;
  progressiveUrl?: string;
  progressiveHeaders?: Record<string, string>;
}

const hlsJobs = new Map<string, HlsJob>();
const MAX_HLS_JOBS = 12;
const JOB_TTL_MS = 20 * 60 * 1000;

function countReadySegments(job: HlsJob): number {
  if (job.engine === 'pure-hls') {
    return job.audioOnly
      ? job.audioIndex?.segments.length || 0
      : job.videoIndex?.segments.length || 0;
  }
  if (job.engine === 'mp4-fallback') {
    return 1;
  }
  try {
    return fs.readdirSync(job.dir).filter((f) => f.endsWith('.ts')).length;
  } catch {
    return 0;
  }
}

function destroyHlsJob(jobId: string) {
  const job = hlsJobs.get(jobId);
  if (!job) return;
  if (job.process && !job.process.killed) {
    try {
      job.process.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  if (job.engine === 'ffmpeg' && job.dir) {
    try {
      fs.rmSync(job.dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  hlsJobs.delete(jobId);
}

function pruneHlsJobs() {
  const now = Date.now();
  for (const [id, job] of hlsJobs.entries()) {
    if (now - job.lastAccessedAt > JOB_TTL_MS) {
      destroyHlsJob(id);
    }
  }
  while (hlsJobs.size >= MAX_HLS_JOBS) {
    const oldest = Array.from(hlsJobs.values()).sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)[0];
    if (oldest) {
      destroyHlsJob(oldest.jobId);
    } else {
      break;
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of hlsJobs.entries()) {
    if (now - job.lastAccessedAt > JOB_TTL_MS) {
      destroyHlsJob(id);
    }
  }
}, 60 * 1000).unref();

function buildFfmpegHeaders(rawHeaders?: Record<string, string>): string {
  return Object.entries(buildFetchHeaders(rawHeaders))
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
}

function selectVideoFormat(
  extraction: CachedYtDlpExtraction,
  requestedFormatId?: string,
  requestedHeight?: number,
): RawYtDlpFormat | null {
  const candidates = extraction.rawFormats.filter((f) => f.url && f.vcodec && f.vcodec !== 'none');
  if (candidates.length === 0) return null;

  if (requestedFormatId && FORMAT_ID_RE.test(requestedFormatId)) {
    const exact = candidates.find((f) => String(f.format_id) === requestedFormatId);
    if (exact) return exact;
  }

  if (requestedHeight && Number.isFinite(requestedHeight)) {
    const matchingHeight = candidates.filter((f) => f.height === requestedHeight);
    const avcMatch = matchingHeight.find((f) => isCodecHlsCompatible(f.vcodec || ''));
    if (avcMatch) return avcMatch;
    if (matchingHeight[0]) return matchingHeight[0];
  }

  const avcFormats = candidates
    .filter((f) => isCodecHlsCompatible(f.vcodec || ''))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0));

  const preferred = avcFormats.find((f) => (f.height || 0) <= 1080) || avcFormats[0];
  if (preferred) return preferred;

  return candidates.sort((a, b) => (b.height || 0) - (a.height || 0))[0] || null;
}

function serializeJob(job: HlsJob) {
  const readyCount = countReadySegments(job);
  return {
    jobId: job.jobId,
    bvid: job.bvid,
    page: job.page,
    engine: job.engine,
    extractor: job.extractor,
    ffmpegAvailable: FFMPEG_AVAILABLE,
    status: job.status,
    playlistUrl: `/api/hls/${job.jobId}/playlist.m3u8`,
    videoPlaylistUrl:
      job.engine === 'pure-hls' && job.videoM3u8 ? `/api/hls/${job.jobId}/video.m3u8` : undefined,
    audioPlaylistUrl:
      job.engine === 'pure-hls' && job.audioM3u8 ? `/api/hls/${job.jobId}/audio.m3u8` : undefined,
    mediaUrl:
      job.engine === 'mp4-fallback' ? `/api/hls/${job.jobId}/progressive.mp4` : undefined,
    downloadUrl: `/api/hls/download/${job.jobId}`,
    segmentsReady: readyCount,
    totalSegments: job.engine === 'pure-hls' ? readyCount : undefined,
    duration: job.duration,
    selectedVideo: job.selectedVideo,
    selectedAudio: job.selectedAudio,
    videoQualities: job.videoQualities,
    audioQualities: job.audioQualities,
    audioOnly: Boolean(job.audioOnly),
    allFormats: job.allFormats,
    ytdlpCommand: job.ytdlpCommand,
    error: job.error,
  };
}

function buildAttachmentHeader(filename: string): string {
  const cleaned = String(filename || 'video.mp4')
    .replace(/[\r\n\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 96) || 'video.mp4';
  const asciiFallback = cleaned.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}

async function fetchProgressiveMp4Url(
  bvid: string,
  page: number,
  knownCid?: number,
): Promise<{ url: string; size: number } | null> {
  try {
    const queryParam = BVID_RE.test(bvid)
      ? `bvid=${encodeURIComponent(bvid)}`
      : `aid=${encodeURIComponent(bvid.slice(2))}`;
    let cid = knownCid && Number.isFinite(knownCid) && knownCid > 0 ? Math.floor(knownCid) : 0;
    if (!cid) {
      const cachedCid = bvidCidCache.get(`${bvid}_p${page}`);
      if (cachedCid && Date.now() < cachedCid.expiresAt) cid = cachedCid.cid;
    }
    if (!cid) {
      const viewJson = await fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/wbi/view?${queryParam}`,
        'https://www.bilibili.com/',
        true,
      );
      const pages: any[] = Array.isArray(viewJson?.data?.pages) ? viewJson.data.pages : [];
      const targetPage = pages.find((p) => Number(p.page) === page) || pages[0];
      cid = Number(targetPage?.cid || viewJson?.data?.cid || 0);
      if (cid > 0) {
        bvidCidCache.set(`${bvid}_p${page}`, {
          cid,
          duration: Number(targetPage?.duration || viewJson?.data?.duration || 0),
          expiresAt: Date.now() + 30 * 60 * 1000,
        });
      }
    }
    if (!cid) return null;

    const playJson = await fetchBiliJson(
      `https://api.bilibili.com/x/player/playurl?${queryParam}&cid=${cid}&qn=80&fnval=1&platform=html5&high_quality=1`,
      'https://www.bilibili.com/',
      true,
    );
    const durl0 = playJson?.data?.durl?.[0];
    if (typeof durl0?.url === 'string') {
      const safe = validateMediaUrl(durl0.url);
      if (safe) {
        return { url: safe, size: Number(durl0.size) > 0 ? Number(durl0.size) : 0 };
      }
    }
  } catch {
    // ignore fallback errors
  }
  return null;
}

function pipeWebStreamToRes(
  body: ReadableStream<Uint8Array> | any,
  res: Response,
  req: Request,
  controller: AbortController,
) {
  const stream = Readable.fromWeb(body);
  const cleanup = () => {
    try {
      controller.abort();
    } catch {
      // ignore
    }
    if (!stream.destroyed) {
      stream.destroy();
    }
  };
  req.on('aborted', cleanup);
  res.on('close', () => {
    if (!res.writableEnded) cleanup();
  });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(502).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  stream.pipe(res);
}

async function streamUpstreamMedia(
  req: Request,
  res: Response,
  targetUrl: string,
  rawHeaders: Record<string, string> | undefined,
  contentType: string,
  cachedInit?: { initBuf: Buffer; totalSize: number },
) {
  const reqRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const safeRange = reqRange && RANGE_HEADER_RE.test(reqRange) ? reqRange : undefined;

  // Serve tiny fMP4 init segment directly from memory (~1ms instead of ~120ms CDN roundtrip)
  if (cachedInit && safeRange) {
    const m = safeRange.match(/^bytes=(\d+)-(\d+)$/);
    if (m) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start >= 0 && end >= start && end < cachedInit.initBuf.length) {
        const slice = cachedInit.initBuf.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes ${start}-${end}/${cachedInit.totalSize}`);
        res.setHeader('Content-Length', String(slice.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.end(slice);
        return;
      }
    }
  }

  const safeUrl = validateMediaUrl(targetUrl);
  if (!safeUrl) {
    res.status(403).send('Disallowed upstream media URL');
    return;
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const upstream = await fetch(safeUrl, {
      headers: buildFetchHeaders(rawHeaders, safeRange),
      signal: controller.signal,
    });

    if (!upstream.ok && upstream.status !== 206) {
      res.status(upstream.status).send('Upstream media error');
      return;
    }

    res.status(upstream.status === 206 ? 206 : 200);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);

    if (!upstream.body) {
      res.end();
      return;
    }
    pipeWebStreamToRes(upstream.body, res, req, controller);
  } catch (err: any) {
    if (!res.headersSent) {
      if (err?.name === 'AbortError') {
        res.end();
      } else {
        res.status(502).send('Media proxy error');
      }
    }
  }
}

// ---------- Express App ----------

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use('/api', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    ytdlpAvailable: fs.existsSync(YTDLP_BIN),
    ffmpegAvailable: FFMPEG_AVAILABLE,
    defaultEngine: 'pure-hls',
  });
});

app.get('/api/hotwords', async (_req: Request, res: Response) => {
  try {
    const json = await fetchBiliJson('https://s.search.bilibili.com/main/hotword');
    const list = Array.isArray(json?.list)
      ? json.list.slice(0, 10).map((item: any) => ({
          keyword: String(item.keyword || item.show_name || ''),
          showName: String(item.show_name || item.keyword || ''),
        }))
      : [];
    res.json({ list });
  } catch {
    res.json({ list: [] });
  }
});

app.get('/api/popular', async (req: Request, res: Response) => {
  try {
    const pn = Math.min(20, Math.max(1, parseInt(String(req.query.pn || '1'), 10) || 1));
    const ps = Math.min(40, Math.max(1, parseInt(String(req.query.ps || '20'), 10) || 20));
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/popular?pn=${pn}&ps=${ps}`,
    );
    const list = Array.isArray(json?.data?.list) ? json.data.list.map(normalizeArchiveItem) : [];
    res.json({ list, noMore: Boolean(json?.data?.no_more) });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Failed to load popular videos' });
  }
});

app.get('/api/ranking', async (req: Request, res: Response) => {
  try {
    const rawRid = parseInt(String(req.query.rid || '0'), 10);
    const rid = ALLOWED_RIDS.has(rawRid) ? rawRid : 0;
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/ranking/v2?rid=${rid}&type=all`,
    );
    const list = Array.isArray(json?.data?.list)
      ? json.data.list.slice(0, 40).map(normalizeArchiveItem)
      : [];
    res.json({ list, rid });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Failed to load ranking' });
  }
});

app.get('/api/search', async (req: Request, res: Response) => {
  try {
    const keyword = String(req.query.keyword || '').trim().slice(0, 100);
    if (!keyword) {
      res.status(400).json({ error: '検索キーワードを入力してください。' });
      return;
    }
    const page = Math.min(50, Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1));
    const rawOrder = String(req.query.order || 'totalrank');
    const order = ALLOWED_SEARCH_ORDERS.has(rawOrder) ? rawOrder : 'totalrank';
    const rawDur = parseInt(String(req.query.duration || '0'), 10);
    const duration = ALLOWED_DURATIONS.has(rawDur) ? rawDur : 0;

    const params = new URLSearchParams({
      search_type: 'video',
      keyword,
      page: String(page),
      order,
      duration: String(duration),
    });

    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/search/type?${params.toString()}`,
      'https://search.bilibili.com/',
      true,
    );

    if (json?.code !== 0) {
      throw new Error(json?.message || 'Search API returned error');
    }

    const rawResults = Array.isArray(json?.data?.result) ? json.data.result : [];
    const results = rawResults
      .filter((item: any) => item.bvid && BVID_RE.test(item.bvid))
      .map(normalizeSearchItem);

    res.json({
      keyword,
      page: Number(json?.data?.page || page),
      pageSize: Number(json?.data?.pagesize || 20),
      numResults: Number(json?.data?.numResults || results.length),
      numPages: Math.min(50, Number(json?.data?.numPages || 1)),
      results,
    });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || '検索に失敗しました。' });
  }
});

app.get('/api/video/:id', async (req: Request, res: Response) => {
  const idInfo = parseVideoId(String(req.params.id || ''));
  if (!idInfo) {
    res.status(400).json({ error: '無効な動画IDです（BV番号またはav番号を指定してください）。' });
    return;
  }

  try {
    const queryParam =
      idInfo.type === 'bvid'
        ? `bvid=${encodeURIComponent(idInfo.value)}`
        : `aid=${encodeURIComponent(idInfo.value.slice(2))}`;

    const [viewJson, relatedJson, tagsJson] = await Promise.all([
      fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/wbi/view?${queryParam}`,
        'https://www.bilibili.com/',
        true,
      ).catch(() =>
        fetchBiliJson(
          `https://api.bilibili.com/x/web-interface/view?${queryParam}`,
          'https://www.bilibili.com/',
          true,
        ).catch(() => null),
      ),
      fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/archive/related?${queryParam}`,
        'https://www.bilibili.com/',
        true,
      ).catch(() => ({ data: [] })),
      fetchBiliJson(
        `https://api.bilibili.com/x/tag/archive/tags?${queryParam}`,
        'https://www.bilibili.com/',
        true,
      ).catch(() => ({ data: [] })),
    ]);

    const related = Array.isArray(relatedJson?.data)
      ? relatedJson.data.slice(0, 20).map(normalizeArchiveItem)
      : [];

    if (!viewJson || viewJson?.code !== 0 || !viewJson?.data) {
      // Fallback to yt-dlp metadata when Bilibili view API returns 412
      try {
        const ytdlpData = await runYtDlpExtract(idInfo, 1);
        const dur = parseDurationText(ytdlpData.duration || 0);
        res.json({
          bvid: ytdlpData.bvid,
          aid: 0,
          cid: 0,
          title: ytdlpData.title,
          pic: ytdlpData.thumbnail,
          desc: '',
          duration: dur.seconds,
          durationText: dur.text,
          pubdate: Math.floor(Date.now() / 1000),
          tname: '',
          copyright: 1,
          owner: {
            mid: 0,
            name: ytdlpData.uploader || 'UP主',
            face: '',
          },
          stat: {
            view: 0,
            danmaku: 0,
            reply: 0,
            favorite: 0,
            coin: 0,
            share: 0,
            like: 0,
          },
          pages: [{ cid: 0, page: 1, part: 'P1', duration: dur.seconds }],
          tags: [],
          related,
        });
        return;
      } catch {
        res.status(404).json({ error: '動画情報が見つかりませんでした。' });
        return;
      }
    }

    const d = viewJson.data;
    const dur = parseDurationText(d.duration || 0);
    const pages = Array.isArray(d.pages)
      ? d.pages.map((p: any) => ({
          cid: Number(p.cid),
          page: Number(p.page),
          part: String(p.part || `P${p.page}`),
          duration: Number(p.duration || 0),
        }))
      : [{ cid: Number(d.cid), page: 1, part: 'P1', duration: dur.seconds }];

    // Cache cid per page so /api/hls/start skips /wbi/view!
    for (const ep of pages) {
      if (ep.cid > 0) {
        bvidCidCache.set(`${String(d.bvid || idInfo.value)}_p${ep.page}`, {
          cid: ep.cid,
          duration: ep.duration || dur.seconds,
          expiresAt: Date.now() + 30 * 60 * 1000,
        });
      }
    }

    const tags = Array.isArray(tagsJson?.data)
      ? tagsJson.data.map((t: any) => String(t.tag_name || '')).filter(Boolean).slice(0, 15)
      : [];

    res.json({
      bvid: String(d.bvid || idInfo.value),
      aid: Number(d.aid || 0),
      cid: Number(d.cid || pages[0]?.cid || 0),
      title: stripHtmlTags(d.title || ''),
      pic: proxyImageUrl(d.pic || ''),
      desc: String(d.desc || ''),
      duration: dur.seconds,
      durationText: dur.text,
      pubdate: Number(d.pubdate || d.ctime || 0),
      tname: String(d.tname || d.tname_v2 || ''),
      copyright: Number(d.copyright || 1),
      owner: {
        mid: Number(d.owner?.mid || 0),
        name: String(d.owner?.name || ''),
        face: proxyImageUrl(d.owner?.face || ''),
      },
      stat: {
        view: Number(d.stat?.view || 0),
        danmaku: Number(d.stat?.danmaku || 0),
        reply: Number(d.stat?.reply || 0),
        favorite: Number(d.stat?.favorite || 0),
        coin: Number(d.stat?.coin || 0),
        share: Number(d.stat?.share || 0),
        like: Number(d.stat?.like || 0),
      },
      pages,
      tags,
      related,
    });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || '動画情報の取得に失敗しました。' });
  }
});

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

app.get('/api/danmaku', async (req: Request, res: Response) => {
  const cid = String(req.query.cid || '').trim();
  if (!NUMERIC_ID_RE.test(cid)) {
    res.status(400).json({ error: 'Invalid cid' });
    return;
  }

  try {
    const upstream = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`, {
      headers: {
        'User-Agent': DEFAULT_UA,
        Referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!upstream.ok) {
      res.json({ list: [] });
      return;
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    let xml = buf.toString('utf8');
    if (!xml.includes('<d ')) {
      try {
        xml = zlib.inflateRawSync(buf).toString('utf8');
      } catch {
        try {
          xml = zlib.inflateSync(buf).toString('utf8');
        } catch {
          xml = '';
        }
      }
    }

    const items: Array<{
      id: string;
      time: number;
      mode: 1 | 4 | 5;
      size: number;
      color: string;
      timestamp: number;
      text: string;
    }> = [];

    const regex = /<d p="([^"]+)">([^<]*)<\/d>/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(xml)) !== null && items.length < 1500) {
      const attrs = match[1].split(',');
      const time = parseFloat(attrs[0]);
      const rawMode = parseInt(attrs[1], 10);
      const size = parseInt(attrs[2], 10) || 25;
      const colorInt = parseInt(attrs[3], 10);
      const timestamp = parseInt(attrs[4], 10) || 0;
      const dmid = attrs[7] || `${items.length}`;
      const text = decodeXmlEntities(match[2]).trim();

      if (!text || !Number.isFinite(time)) continue;
      const mode: 1 | 4 | 5 = rawMode === 4 ? 4 : rawMode === 5 ? 5 : 1;
      const hex = Number.isFinite(colorInt)
        ? `#${(colorInt & 0xffffff).toString(16).padStart(6, '0')}`
        : '#ffffff';

      items.push({ id: dmid, time, mode, size, color: hex, timestamp, text });
    }

    items.sort((a, b) => a.time - b.time);
    res.json({ list: items });
  } catch {
    res.json({ list: [] });
  }
});

app.get('/api/replies', async (req: Request, res: Response) => {
  const aid = String(req.query.aid || '').trim();
  if (!NUMERIC_ID_RE.test(aid)) {
    res.status(400).json({ error: 'Invalid aid' });
    return;
  }
  const sort = String(req.query.sort || '2') === '0' ? '0' : '2';
  const pn = Math.min(20, Math.max(1, parseInt(String(req.query.pn || '1'), 10) || 1));

  try {
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=${sort}&ps=20&pn=${pn}`,
    );
    const rawReplies = Array.isArray(json?.data?.replies) ? json.data.replies : [];
    const list = rawReplies.map((r: any) => ({
      rpid: Number(r.rpid || 0),
      member: {
        mid: Number(r.member?.mid || 0),
        uname: String(r.member?.uname || ''),
        avatar: proxyImageUrl(r.member?.avatar || ''),
        level: Number(r.member?.level_info?.current_level || 0),
      },
      message: String(r.content?.message || ''),
      like: Number(r.like || 0),
      ctime: Number(r.ctime || 0),
      rcount: Number(r.rcount || 0),
      replies: Array.isArray(r.replies)
        ? r.replies.slice(0, 3).map((sub: any) => ({
            rpid: Number(sub.rpid || 0),
            uname: String(sub.member?.uname || ''),
            message: String(sub.content?.message || ''),
            like: Number(sub.like || 0),
            ctime: Number(sub.ctime || 0),
          }))
        : [],
    }));
    res.json({
      total: Number(json?.data?.page?.count || list.length),
      page: pn,
      list,
    });
  } catch {
    res.json({ total: 0, page: pn, list: [] });
  }
});

// Deferred batch Base64 thumbnail loader (keeps video/list APIs non-blocking)
app.post('/api/images/base64', async (req: Request, res: Response) => {
  const rawItems = Array.isArray(req.body?.items) ? req.body.items.slice(0, 40) : [];
  if (rawItems.length === 0) {
    res.json({ map: {} });
    return;
  }
  const normalizedEntries: Array<{ key: string; spec: string }> = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const key = typeof item === 'string' ? item : String(item?.url || '');
    if (!key || seen.has(key)) continue;
    const rawSpec = typeof item === 'object' && item?.spec ? String(item.spec) : '480w_270h_1c.webp';
    const spec = ALLOWED_THUMB_SPECS.has(rawSpec) ? rawSpec : '480w_270h_1c.webp';
    const extracted = extractRawPicUrl(key);
    if (!extracted || !validateImageUrl(extracted)) continue;
    seen.add(key);
    normalizedEntries.push({ key, spec });
  }
  const map: Record<string, string> = {};
  await mapWithConcurrency(normalizedEntries, 10, async ({ key, spec }) => {
    const uri = await picToBase64(key, spec);
    if (uri && uri.startsWith('data:image/')) {
      map[key] = uri;
    }
  });
  res.json({ map });
});

app.get('/api/image', async (req: Request, res: Response) => {
  const raw = String(req.query.url || '');
  const parsed = validateImageUrl(raw);
  if (!parsed) {
    res.status(400).send('Invalid image URL');
    return;
  }

  try {
    const upstream = await fetch(parsed.toString(), {
      headers: {
        'User-Agent': DEFAULT_UA,
        Referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!upstream.ok) {
      res.status(upstream.status).send('Image fetch failed');
      return;
    }

    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) {
      res.status(415).send('Unsupported media type');
      return;
    }

    const contentLength = parseInt(upstream.headers.get('content-length') || '0', 10);
    if (contentLength > 8 * 1024 * 1024) {
      res.status(413).send('Image too large');
      return;
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) {
      res.status(413).send('Image too large');
      return;
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  } catch {
    res.status(502).send('Image proxy error');
  }
});

app.get('/api/ytdlp/formats', async (req: Request, res: Response) => {
  const idInfo = parseVideoId(String(req.query.id || ''));
  if (!idInfo) {
    res.status(400).json({ error: '無効な動画IDです（BV番号 / av番号 / bilibili動画URL）。' });
    return;
  }
  const page = Math.min(500, Math.max(1, parseInt(String(req.query.p || '1'), 10) || 1));

  try {
    const data = await runYtDlpExtract(idInfo, page);
    res.json({
      bvid: data.bvid,
      page: data.page,
      title: data.title,
      duration: data.duration,
      uploader: data.uploader,
      thumbnail: data.thumbnail,
      isNativeHls: data.isNativeHls,
      formats: data.cleanFormats,
      videoQualities: data.videoQualities,
      bestAudio: data.bestAudio,
      ytdlpCommand: data.ytdlpCommand,
    });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'yt-dlp抽出に失敗しました。' });
  }
});

app.post('/api/hls/start', async (req: Request, res: Response) => {
  const idInfo = parseVideoId(String(req.body?.id || ''));
  if (!idInfo) {
    res.status(400).json({ error: '無効な動画IDです（BV番号 / av番号 / bilibili動画URL）。' });
    return;
  }
  const page = Math.min(500, Math.max(1, parseInt(String(req.body?.p || '1'), 10) || 1));
  const requestedFormatId =
    typeof req.body?.formatId === 'string' && FORMAT_ID_RE.test(req.body.formatId)
      ? req.body.formatId
      : undefined;
  const requestedHeight =
    typeof req.body?.quality === 'number' && Number.isFinite(req.body.quality)
      ? req.body.quality
      : undefined;
  const requestedAudioFormatId =
    typeof req.body?.audioFormatId === 'string' && FORMAT_ID_RE.test(req.body.audioFormatId)
      ? req.body.audioFormatId
      : undefined;
  const audioOnly = Boolean(req.body?.audioOnly);
  const requestedEngine: HlsEngine =
    !audioOnly && req.body?.engine === 'ffmpeg' && FFMPEG_AVAILABLE ? 'ffmpeg' : 'pure-hls';
  const requestedCid =
    typeof req.body?.cid === 'number' && Number.isFinite(req.body.cid) && req.body.cid > 0
      ? Math.floor(req.body.cid)
      : undefined;
  const forceYtDlp = req.body?.extractor === 'ytdlp';

  try {
    // Fast path: direct Bilibili wbi/playurl DASH (~0.3s) with automatic yt-dlp fallback
    let extraction: CachedYtDlpExtraction | null = null;
    if (!forceYtDlp) {
      extraction = await runFastDashExtract(idInfo, page, requestedCid);
    }
    if (!extraction) {
      extraction = await runYtDlpExtract(idInfo, page, forceYtDlp);
    }
    const usedExtractor: 'fast-dash' | 'yt-dlp' =
      extraction.extractor === 'fast-dash' ? 'fast-dash' : 'yt-dlp';

    // Select requested audio stream (or best audio)
    let selectedAudioRaw: RawYtDlpFormat | null = extraction.bestAudioRaw;
    if (requestedAudioFormatId && extraction.audioRawList.length > 0) {
      const matched = extraction.audioRawList.find(
        (a) => String(a.format_id || '') === requestedAudioFormatId,
      );
      if (matched) selectedAudioRaw = matched;
    }

    // Audio-only pure HLS v7 fast path (downloads zero video bytes)
    if (audioOnly && selectedAudioRaw?.url) {
      const onlyAudioUrl = validateMediaUrl(selectedAudioRaw.url);
      if (onlyAudioUrl) {
        const audioClean = toCleanFormat(selectedAudioRaw);
        const audioKey = `${idInfo.value}_p${page}_a${audioClean.formatId}_audioOnly`;
        for (const existing of hlsJobs.values()) {
          if (existing.key === audioKey && existing.status !== 'error') {
            existing.lastAccessedAt = Date.now();
            res.json(serializeJob(existing));
            return;
          }
        }
        pruneHlsJobs();
        const audioHeaders = selectedAudioRaw.http_headers;
        const audioIndex = await fetchFmp4Index(
          onlyAudioUrl,
          audioHeaders,
          selectedAudioRaw.segment_base,
        ).catch(() => null);
        if (audioIndex) {
          const jobId = `${idInfo.value}_p${page}_a${audioClean.formatId}_${crypto
            .randomBytes(4)
            .toString('hex')}`;
          const audioM3u8 = buildFmp4MediaPlaylist('audio.m4a', audioIndex);
          const bw = Math.round(((audioClean.abr || audioClean.tbr) || 128) * 1000);
          const codec = audioClean.acodec && audioClean.acodec !== 'none' ? audioClean.acodec : 'mp4a.40.2';
          const masterM3u8 = [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            `#EXT-X-STREAM-INF:BANDWIDTH=${bw},CODECS="${codec}"`,
            'audio.m3u8',
          ].join('\n') + '\n';
          const job: HlsJob = {
            jobId,
            key: audioKey,
            bvid: idInfo.value,
            page,
            engine: 'pure-hls',
            extractor: usedExtractor,
            dir: '',
            status: 'ready',
            selectedVideo: null,
            selectedAudio: audioClean,
            videoQualities: extraction.videoQualities,
            audioQualities: extraction.audioQualities,
            audioOnly: true,
            allFormats: extraction.cleanFormats,
            duration: extraction.duration,
            ytdlpCommand: extraction.ytdlpCommand,
            process: null,
            createdAt: Date.now(),
            lastAccessedAt: Date.now(),
            audioUrl: onlyAudioUrl,
            audioHeaders,
            audioIndex,
            masterM3u8,
            audioM3u8,
          };
          hlsJobs.set(jobId, job);
          res.json(serializeJob(job));
          return;
        }
      }
    }

    const selectedVideoRaw = selectVideoFormat(extraction, requestedFormatId, requestedHeight);
    if (!selectedVideoRaw || !selectedVideoRaw.url) {
      res.status(404).json({ error: '再生可能な動画ストリームが見つかりませんでした。' });
      return;
    }

    const videoUrl = validateMediaUrl(selectedVideoRaw.url);
    if (!videoUrl) {
      res.status(403).json({
        error: '抽出されたストリームURLは許可されたCDNドメイン外のためブロックされました。',
      });
      return;
    }

    const isMuxed =
      selectedVideoRaw.vcodec !== 'none' &&
      selectedVideoRaw.acodec &&
      selectedVideoRaw.acodec !== 'none';

    let audioUrl: string | null = null;
    let selectedAudioClean: CleanYtDlpFormat | null = null;
    if (!isMuxed && selectedAudioRaw?.url) {
      audioUrl = validateMediaUrl(selectedAudioRaw.url);
      if (audioUrl) {
        selectedAudioClean = toCleanFormat(selectedAudioRaw);
      }
    }

    const selectedVideoClean = toCleanFormat(selectedVideoRaw);
    const jobKey = `${idInfo.value}_p${page}_f${selectedVideoClean.formatId}_a${
      selectedAudioClean?.formatId || 'none'
    }_${requestedEngine}`;

    // Reuse existing job if still active or ready
    for (const existing of hlsJobs.values()) {
      if (existing.key === jobKey && existing.status !== 'error') {
        existing.lastAccessedAt = Date.now();
        res.json(serializeJob(existing));
        return;
      }
    }

    pruneHlsJobs();

    // ---------- Engine 1 (Default): Pure Node.js fMP4 sidx -> HLS v7 (No ffmpeg!) ----------
    if (requestedEngine === 'pure-hls') {
      const videoHeaders = selectedVideoRaw.http_headers;
      const audioHeaders = selectedAudioRaw?.http_headers || selectedVideoRaw.http_headers;

      const [videoIndex, audioIndex] = await Promise.all([
        fetchFmp4Index(videoUrl, videoHeaders, selectedVideoRaw.segment_base).catch(() => null),
        audioUrl
          ? fetchFmp4Index(audioUrl, audioHeaders, selectedAudioRaw?.segment_base).catch(
              () => null,
            )
          : Promise.resolve(null),
      ]);

      if (videoIndex && (!audioUrl || audioIndex)) {
        const jobId = `${idInfo.value}_p${page}_${selectedVideoClean.formatId}_${crypto
          .randomBytes(4)
          .toString('hex')}`;
        const videoM3u8 = buildFmp4MediaPlaylist('video.mp4', videoIndex);
        const audioM3u8 =
          audioUrl && audioIndex ? buildFmp4MediaPlaylist('audio.m4a', audioIndex) : undefined;
        const masterM3u8 = buildFmp4MasterPlaylist(
          selectedVideoClean,
          audioM3u8 ? selectedAudioClean : null,
          'video.m3u8',
          'audio.m3u8',
        );

        const job: HlsJob = {
          jobId,
          key: jobKey,
          bvid: idInfo.value,
          page,
          engine: 'pure-hls',
          extractor: usedExtractor,
          dir: '',
          status: 'ready',
          selectedVideo: selectedVideoClean,
          selectedAudio: audioM3u8 ? selectedAudioClean : null,
          videoQualities: extraction.videoQualities,
          audioQualities: extraction.audioQualities,
          audioOnly: false,
          allFormats: extraction.cleanFormats,
          duration: extraction.duration,
          ytdlpCommand: extraction.ytdlpCommand,
          process: null,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          videoUrl,
          videoHeaders,
          videoIndex,
          audioUrl: audioUrl || undefined,
          audioHeaders,
          audioIndex: audioIndex || undefined,
          masterM3u8,
          videoM3u8,
          audioM3u8,
        };
        hlsJobs.set(jobId, job);
        res.json(serializeJob(job));
        return;
      }

      // If ffmpeg is unavailable and video lacks sidx box, fall back to direct muxed MP4 Range proxy
      if (!FFMPEG_AVAILABLE) {
        const progressiveInfo = isMuxed
          ? { url: videoUrl, size: 0 }
          : await fetchProgressiveMp4Url(idInfo.value, page, requestedCid);
        if (!progressiveInfo) {
          res.status(502).json({
            error: 'この動画はffmpegなしの環境で直接ストリーミングできるMP4/fMP4形式を提供していません。',
          });
          return;
        }
        const progressiveUrl = progressiveInfo.url;
        const jobId = `${idInfo.value}_p${page}_mp4_${crypto.randomBytes(4).toString('hex')}`;
        const job: HlsJob = {
          jobId,
          key: jobKey,
          bvid: idInfo.value,
          page,
          engine: 'mp4-fallback',
          extractor: 'playurl-mp4',
          dir: '',
          status: 'ready',
          selectedVideo: selectedVideoClean,
          selectedAudio: null,
          videoQualities: extraction.videoQualities,
          audioQualities: [],
          allFormats: extraction.cleanFormats,
          duration: extraction.duration,
          ytdlpCommand: extraction.ytdlpCommand,
          process: null,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          progressiveUrl,
          progressiveHeaders: videoHeaders,
        };
        hlsJobs.set(jobId, job);
        res.json(serializeJob(job));
        return;
      }
    }

    // ---------- Engine 2 (Optional): ffmpeg MPEG-TS HLS remux ----------
    const jobId = `${idInfo.value}_p${page}_${selectedVideoClean.formatId}_ts_${crypto
      .randomBytes(4)
      .toString('hex')}`;
    const jobDir = path.resolve(HLS_ROOT, jobId);
    if (!jobDir.startsWith(HLS_ROOT + path.sep)) {
      res.status(400).json({ error: 'Invalid job path' });
      return;
    }
    fs.mkdirSync(jobDir, { recursive: true });

    const videoHeaders = buildFfmpegHeaders(selectedVideoRaw.http_headers);
    const audioHeaders = buildFfmpegHeaders(
      extraction.bestAudioRaw?.http_headers || selectedVideoRaw.http_headers,
    );

    const ffmpegArgs: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-headers',
      videoHeaders,
      '-i',
      videoUrl,
    ];

    if (audioUrl) {
      ffmpegArgs.push('-headers', audioHeaders, '-i', audioUrl, '-map', '0:v:0', '-map', '1:a:0');
    } else {
      ffmpegArgs.push('-map', '0:v:0', '-map', '0:a:0?');
    }

    const playlistPath = path.join(jobDir, 'playlist.m3u8');
    const segPattern = path.join(jobDir, 'seg_%03d.ts');

    const vcodecLower = (selectedVideoRaw.vcodec || '').toLowerCase();
    const canCopyVideo = vcodecLower.startsWith('avc1') || vcodecLower.startsWith('h264');

    ffmpegArgs.push(
      '-c:v',
      canCopyVideo ? 'copy' : 'libx264',
      ...(canCopyVideo ? [] : ['-preset', 'veryfast', '-crf', '23']),
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-f',
      'hls',
      '-hls_time',
      '4',
      '-hls_list_size',
      '0',
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      'independent_segments',
      '-hls_segment_filename',
      segPattern,
      playlistPath,
    );

    const job: HlsJob = {
      jobId,
      key: jobKey,
      bvid: idInfo.value,
      page,
      engine: 'ffmpeg',
      extractor: usedExtractor,
      dir: jobDir,
      status: 'preparing',
      selectedVideo: selectedVideoClean,
      selectedAudio: selectedAudioClean,
      videoQualities: extraction.videoQualities,
      audioQualities: extraction.audioQualities,
      allFormats: extraction.cleanFormats,
      duration: extraction.duration,
      ytdlpCommand: extraction.ytdlpCommand,
      process: null,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    };

    hlsJobs.set(jobId, job);

    const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.process = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk.toString('utf8');
    });

    const readinessCheck = setInterval(() => {
      if (!hlsJobs.has(jobId)) {
        clearInterval(readinessCheck);
        return;
      }
      if (
        job.status === 'preparing' &&
        fs.existsSync(playlistPath) &&
        countReadySegments(job) >= 1
      ) {
        job.status = 'streaming';
      }
    }, 300);

    proc.on('close', (code) => {
      clearInterval(readinessCheck);
      job.process = null;
      if (code === 0 && fs.existsSync(playlistPath) && countReadySegments(job) >= 1) {
        job.status = 'ready';
      } else if (job.status !== 'ready') {
        job.status = 'error';
        job.error = stderrBuf.trim().split('\n').slice(-1)[0] || `ffmpeg exited with code ${code}`;
      }
    });

    proc.on('error', (err) => {
      clearInterval(readinessCheck);
      job.process = null;
      job.status = 'error';
      job.error = err.message;
    });

    const startWait = Date.now();
    while (Date.now() - startWait < 8000) {
      if (job.status === 'error') break;
      if (fs.existsSync(playlistPath) && countReadySegments(job) >= 1) {
        if (job.status === 'preparing') job.status = 'streaming';
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    res.json(serializeJob(job));
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'HLSストリームの抽出に失敗しました。' });
  }
});

app.get('/api/hls/status/:jobId', (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '');
  if (!JOB_ID_RE.test(jobId)) {
    res.status(400).json({ error: 'Invalid jobId' });
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).json({ error: 'HLSジョブが見つかりません（期限切れ）。' });
    return;
  }
  job.lastAccessedAt = Date.now();
  res.json(serializeJob(job));
});

app.get('/api/hls/download/:jobId', (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '');
  if (!JOB_ID_RE.test(jobId)) {
    res.status(400).send('Invalid jobId');
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).send('Not found');
    return;
  }
  job.lastAccessedAt = Date.now();

  const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'https' : req.protocol;
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  const origin = `${protocol}://${String(host).split(',')[0].trim()}`;

  if (job.engine === 'pure-hls') {
    const track = String(req.query.track || 'master');
    if (track === 'video' && job.videoM3u8) {
      const rewritten = job.videoM3u8.replace(/"video\.mp4"/g, `"${origin}/api/hls/${jobId}/video.mp4"`).replace(/^video\.mp4$/gm, `${origin}/api/hls/${jobId}/video.mp4`);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Content-Disposition', `attachment; filename="${job.bvid}_p${job.page}_video.m3u8"`);
      res.send(rewritten);
      return;
    }
    if (track === 'audio' && job.audioM3u8) {
      const rewritten = job.audioM3u8.replace(/"audio\.m4a"/g, `"${origin}/api/hls/${jobId}/audio.m4a"`).replace(/^audio\.m4a$/gm, `${origin}/api/hls/${jobId}/audio.m4a`);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Content-Disposition', `attachment; filename="${job.bvid}_p${job.page}_audio.m3u8"`);
      res.send(rewritten);
      return;
    }
    const rewrittenMaster = (job.masterM3u8 || '')
      .replace(/URI="audio\.m3u8"/g, `URI="${origin}/api/hls/${jobId}/audio.m3u8"`)
      .replace(/^video\.m3u8$/gm, `${origin}/api/hls/${jobId}/video.m3u8`);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Disposition', `attachment; filename="${job.bvid}_p${job.page}.m3u8"`);
    res.send(rewrittenMaster);
    return;
  }

  if (job.engine === 'mp4-fallback') {
    res.redirect(302, `/api/hls/${jobId}/progressive.mp4`);
    return;
  }

  const playlistPath = path.resolve(job.dir, 'playlist.m3u8');
  if (!playlistPath.startsWith(HLS_ROOT + path.sep) || !fs.existsSync(playlistPath)) {
    res.status(404).send('Playlist not ready');
    return;
  }
  const raw = fs.readFileSync(playlistPath, 'utf8');
  const rewritten = raw.replace(/^(seg_\d{3,6}\.ts)$/gm, `${origin}/api/hls/${jobId}/$1`);

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Content-Disposition', `attachment; filename="${job.bvid}_p${job.page}.m3u8"`);
  res.send(rewritten);
});

// Direct proxied progressive MP4 download (muxed H.264 + AAC, no ffmpeg required)
app.get('/api/download/progressive/:id', async (req: Request, res: Response) => {
  const idInfo = parseVideoId(String(req.params.id || ''));
  if (!idInfo) {
    res.status(400).json({ error: '無効な動画IDです。' });
    return;
  }
  const page = Math.min(500, Math.max(1, parseInt(String(req.query.p || '1'), 10) || 1));
  const rawCid = parseInt(String(req.query.cid || '0'), 10);
  const knownCid = Number.isFinite(rawCid) && rawCid > 0 ? rawCid : undefined;
  const info = await fetchProgressiveMp4Url(idInfo.value, page, knownCid);
  if (!info) {
    res.status(404).json({ error: '互換MP4ストリームを取得できませんでした。' });
    return;
  }
  const safeUrl = validateMediaUrl(info.url);
  if (!safeUrl) {
    res.status(403).send('Disallowed upstream media URL');
    return;
  }
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const upstream = await fetch(safeUrl, {
      headers: buildFetchHeaders(undefined),
      signal: controller.signal,
    });
    if (!upstream.ok) {
      res.status(upstream.status).send('Upstream media error');
      return;
    }
    const suffix = page > 1 ? `_p${page}` : '';
    const dlName = `${idInfo.value}${suffix}.mp4`;
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', buildAttachmentHeader(dlName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    if (!upstream.body) {
      res.end();
      return;
    }
    pipeWebStreamToRes(upstream.body, res, req, controller);
  } catch (err: any) {
    if (!res.headersSent) {
      if (err?.name === 'AbortError') res.end();
      else res.status(502).send('Download proxy error');
    }
  }
});

// Direct proxied audio/video track download from an active HLS job (no ffmpeg required)
app.get('/api/hls/download-media/:jobId', async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '');
  const track = String(req.query.track || 'audio');
  if (!JOB_ID_RE.test(jobId) || (track !== 'audio' && track !== 'video' && track !== 'progressive')) {
    res.status(400).send('Invalid download request');
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).send('Stream expired');
    return;
  }
  job.lastAccessedAt = Date.now();
  const targetUrl =
    track === 'audio' ? job.audioUrl : track === 'progressive' ? job.progressiveUrl : job.videoUrl;
  const rawHeaders =
    track === 'audio'
      ? job.audioHeaders
      : track === 'progressive'
        ? job.progressiveHeaders
        : job.videoHeaders;
  if (!targetUrl) {
    res.status(404).send('Track not available');
    return;
  }
  const safeUrl = validateMediaUrl(targetUrl);
  if (!safeUrl) {
    res.status(403).send('Disallowed upstream media URL');
    return;
  }
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  const trackTotalSize =
    track === 'audio'
      ? job.audioIndex?.totalSize || 0
      : track === 'video'
        ? job.videoIndex?.totalSize || 0
        : 0;
  const boundedRange =
    track !== 'progressive' && trackTotalSize > 0
      ? `bytes=0-${trackTotalSize - 1}`
      : undefined;
  try {
    const upstream = await fetch(safeUrl, {
      headers: buildFetchHeaders(rawHeaders, boundedRange),
      signal: controller.signal,
    });
    if (!upstream.ok && upstream.status !== 206) {
      res.status(upstream.status).send('Upstream media error');
      return;
    }
    const ext = track === 'audio' ? 'm4a' : 'mp4';
    const suffix = job.page > 1 ? `_p${job.page}` : '';
    const dlName = `${job.bvid}${suffix}_${track}.${ext}`;
    res.setHeader('Content-Type', track === 'audio' ? 'audio/mp4' : 'video/mp4');
    res.setHeader('Content-Disposition', buildAttachmentHeader(dlName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    if (!upstream.body) {
      res.end();
      return;
    }
    pipeWebStreamToRes(upstream.body, res, req, controller);
  } catch (err: any) {
    if (!res.headersSent) {
      if (err?.name === 'AbortError') res.end();
      else res.status(502).send('Download proxy error');
    }
  }
});

app.get('/api/hls/:jobId/:file', async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId || '');
  const file = String(req.params.file || '');
  if (!JOB_ID_RE.test(jobId) || !HLS_FILE_RE.test(file)) {
    res.status(400).send('Invalid HLS request');
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).send('Stream expired');
    return;
  }
  job.lastAccessedAt = Date.now();

  if (job.engine === 'pure-hls') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (file === 'playlist.m3u8' || file === 'master.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(job.masterM3u8 || '');
      return;
    }
    if (file === 'video.m3u8' && job.videoM3u8) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(job.videoM3u8);
      return;
    }
    if (file === 'audio.m3u8' && job.audioM3u8) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(job.audioM3u8);
      return;
    }
    if (file === 'video.mp4' && job.videoUrl) {
      await streamUpstreamMedia(
        req,
        res,
        job.videoUrl,
        job.videoHeaders,
        'video/mp4',
        job.videoIndex ? { initBuf: job.videoIndex.initBuf, totalSize: job.videoIndex.totalSize } : undefined,
      );
      return;
    }
    if (file === 'audio.m4a' && job.audioUrl) {
      await streamUpstreamMedia(
        req,
        res,
        job.audioUrl,
        job.audioHeaders,
        'audio/mp4',
        job.audioIndex ? { initBuf: job.audioIndex.initBuf, totalSize: job.audioIndex.totalSize } : undefined,
      );
      return;
    }
    res.status(404).send('Not found');
    return;
  }

  if (job.engine === 'mp4-fallback') {
    if (file === 'progressive.mp4' && job.progressiveUrl) {
      await streamUpstreamMedia(req, res, job.progressiveUrl, job.progressiveHeaders, 'video/mp4');
      return;
    }
    res.status(404).send('Not found');
    return;
  }

  const filePath = path.resolve(job.dir, file);
  if (!filePath.startsWith(HLS_ROOT + path.sep) || !filePath.startsWith(job.dir + path.sep)) {
    res.status(403).send('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath)) {
    res.status(404).send('Segment not found');
    return;
  }

  if (file.endsWith('.m3u8')) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else {
    res.setHeader('Content-Type', 'video/MP2T');
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(filePath);
});


export { app, APP_ROOT, PORT };
export default app;
