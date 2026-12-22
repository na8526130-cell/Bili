// server.ts
import express2 from "express";
import path2 from "path";
import { createServer as createViteServer } from "vite";

// server/app.ts
import express from "express";
import { execFile, execFileSync, spawn } from "child_process";
import { Readable } from "stream";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import net from "net";
import dotenv from "dotenv";
dotenv.config();
var PORT = Number(process.env.PORT) || 3e3;
var APP_ROOT = process.cwd();
var YTDLP_BIN = fs.existsSync(path.join(APP_ROOT, "bin", "yt-dlp")) ? path.join(APP_ROOT, "bin", "yt-dlp") : "yt-dlp";
var HLS_ROOT = path.resolve("/tmp/bili-hls");
var DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
fs.mkdirSync(HLS_ROOT, { recursive: true });
var BVID_RE = /^BV[0-9A-Za-z]{10}$/;
var AID_RE = /^av(\d{1,12})$/i;
var NUMERIC_ID_RE = /^\d{1,16}$/;
var FORMAT_ID_RE = /^[0-9A-Za-z_-]{1,20}$/;
var JOB_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
var HLS_FILE_RE = /^(playlist\.m3u8|master\.m3u8|video\.m3u8|audio\.m3u8|video\.mp4|audio\.m4a|progressive\.mp4|seg_\d{3,6}\.ts)$/;
var RANGE_HEADER_RE = /^bytes=\d*-\d*$/;
function detectFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 3e3 });
    return true;
  } catch {
    return false;
  }
}
var FFMPEG_AVAILABLE = detectFfmpeg();
var ALLOWED_IMAGE_HOSTS = [
  ".hdslb.com",
  ".biliimg.com",
  ".bilibili.com"
];
var ALLOWED_MEDIA_HOST_SUFFIXES = [
  ".bilivideo.com",
  ".bilivideo.cn",
  ".bilivideo.net",
  ".akamaized.net",
  ".hdslb.com",
  ".biliapi.net",
  ".biliimg.com",
  ".mirroraliov.com",
  ".bilicdn1.com",
  ".bilicdn2.com",
  ".bilicdn3.com",
  ".bilicdn4.com"
];
var ALLOWED_RIDS = /* @__PURE__ */ new Set([0, 1, 3, 4, 5, 36, 119, 129, 155, 160, 181, 188, 211, 217, 223, 234]);
var ALLOWED_SEARCH_ORDERS = /* @__PURE__ */ new Set(["totalrank", "click", "pubdate", "dm", "stow"]);
var ALLOWED_DURATIONS = /* @__PURE__ */ new Set([0, 1, 2, 3, 4]);
function isPrivateOrLoopbackHost(hostname) {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".local") || lower === "metadata.google.internal") {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split(".").map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (ipType === 6) {
    return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
  }
  return false;
}
function validateImageUrl(raw) {
  try {
    const parsed = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    const host = parsed.hostname.toLowerCase();
    const ok = ALLOWED_IMAGE_HOSTS.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
    if (!ok) return null;
    parsed.protocol = "https:";
    return parsed;
  } catch {
    return null;
  }
}
function validateMediaUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    const host = parsed.hostname.toLowerCase();
    const ok = ALLOWED_MEDIA_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
    );
    if (!ok) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
function sanitizeHeaderValue(v) {
  return String(v).replace(/[\r\n]+/g, " ").trim();
}
function parseVideoId(input) {
  const trimmed = String(input || "").trim();
  if (!trimmed) return null;
  if (BVID_RE.test(trimmed)) {
    return { type: "bvid", value: trimmed, url: `https://www.bilibili.com/video/${trimmed}` };
  }
  const aidMatch = trimmed.match(AID_RE);
  if (aidMatch) {
    const val = `av${aidMatch[1]}`;
    return { type: "aid", value: val, url: `https://www.bilibili.com/video/${val}` };
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === "www.bilibili.com" || host === "bilibili.com" || host === "m.bilibili.com") {
      const m = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d{1,12})/i);
      if (m) {
        const id = m[1];
        if (BVID_RE.test(id)) {
          return { type: "bvid", value: id, url: `https://www.bilibili.com/video/${id}` };
        }
        if (AID_RE.test(id)) {
          const val = id.toLowerCase();
          return { type: "aid", value: val, url: `https://www.bilibili.com/video/${val}` };
        }
      }
    }
  } catch {
  }
  return null;
}
function stripHtmlTags(str) {
  return String(str || "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
function parseDurationText(dur) {
  if (typeof dur === "number" && Number.isFinite(dur)) {
    const total = Math.max(0, Math.floor(dur));
    const h = Math.floor(total / 3600);
    const m = Math.floor(total % 3600 / 60);
    const s = total % 60;
    const text = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return { seconds: total, text };
  }
  const str = String(dur || "0:00").trim();
  const parts = str.split(":").map((n) => parseInt(n, 10) || 0);
  if (parts.length === 3) {
    const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
    return {
      seconds: total,
      text: `${parts[0]}:${String(parts[1]).padStart(2, "0")}:${String(parts[2]).padStart(2, "0")}`
    };
  }
  if (parts.length === 2) {
    const total = parts[0] * 60 + parts[1];
    return {
      seconds: total,
      text: `${String(parts[0]).padStart(2, "0")}:${String(parts[1]).padStart(2, "0")}`
    };
  }
  return parseDurationText(parts[0] || 0);
}
function normalizePic(pic) {
  if (!pic) return "";
  if (pic.startsWith("//")) return `https:${pic}`;
  if (pic.startsWith("http://")) return `https://${pic.slice(7)}`;
  return pic;
}
function proxyImageUrl(pic) {
  const normalized = normalizePic(pic);
  if (!normalized) return "";
  return `/api/image?url=${encodeURIComponent(normalized)}`;
}
var cookieCache = null;
var bvidCidCache = /* @__PURE__ */ new Map();
async function getBilibiliCookie(forceRefresh = false) {
  if (!forceRefresh && cookieCache && Date.now() < cookieCache.expiresAt) {
    return cookieCache.header;
  }
  try {
    const res = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
      headers: {
        "User-Agent": DEFAULT_UA,
        Referer: "https://www.bilibili.com/"
      },
      signal: AbortSignal.timeout(8e3)
    });
    if (res.ok) {
      const json = await res.json();
      const b3 = json?.data?.b_3;
      const b4 = json?.data?.b_4;
      if (b3 && b4) {
        const header = `buvid3=${b3}; buvid4=${b4}`;
        cookieCache = { header, expiresAt: Date.now() + 6 * 60 * 60 * 1e3 };
        return header;
      }
    }
  } catch {
  }
  return "";
}
getBilibiliCookie().catch(() => {
});
async function fetchBiliJson(url, referer = "https://www.bilibili.com/", useCookie = false) {
  const headers = {
    "User-Agent": DEFAULT_UA,
    Referer: referer,
    Accept: "application/json, text/plain, */*"
  };
  if (useCookie) {
    const cookie = await getBilibiliCookie();
    if (cookie) headers.Cookie = cookie;
  }
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(1e4) });
  let text = await res.text();
  if (useCookie && (!res.ok || text.trim().startsWith("<"))) {
    const freshCookie = await getBilibiliCookie(true);
    if (freshCookie) {
      headers.Cookie = freshCookie;
      res = await fetch(url, { headers, signal: AbortSignal.timeout(1e4) });
      text = await res.text();
    }
  }
  if (!res.ok) {
    throw new Error(`Bilibili API HTTP ${res.status}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON response from Bilibili");
  }
}
function normalizeArchiveItem(item) {
  const dur = parseDurationText(item.duration ?? 0);
  return {
    bvid: String(item.bvid || ""),
    aid: Number(item.aid || 0),
    cid: item.cid ? Number(item.cid) : void 0,
    title: stripHtmlTags(item.title || ""),
    pic: proxyImageUrl(item.pic || ""),
    desc: stripHtmlTags(item.desc || ""),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.ctime || 0),
    tname: String(item.tname || item.tname_v2 || ""),
    owner: {
      mid: Number(item.owner?.mid || 0),
      name: String(item.owner?.name || ""),
      face: proxyImageUrl(item.owner?.face || "")
    },
    stat: {
      view: Number(item.stat?.view || 0),
      danmaku: Number(item.stat?.danmaku || 0),
      like: Number(item.stat?.like || 0),
      favorite: Number(item.stat?.favorite || 0)
    }
  };
}
function normalizeSearchItem(item) {
  const dur = parseDurationText(item.duration ?? 0);
  return {
    bvid: String(item.bvid || ""),
    aid: Number(item.aid || 0),
    title: stripHtmlTags(item.title || ""),
    pic: proxyImageUrl(item.pic || ""),
    desc: stripHtmlTags(item.description || ""),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.senddate || 0),
    tname: String(item.typename || ""),
    owner: {
      mid: Number(item.mid || 0),
      name: String(item.author || ""),
      face: proxyImageUrl(item.upic || "")
    },
    stat: {
      view: Number(item.play || 0),
      danmaku: Number(item.video_review ?? item.danmaku ?? 0),
      like: Number(item.like || 0),
      favorite: Number(item.favorites || 0)
    }
  };
}
var ytdlpCache = /* @__PURE__ */ new Map();
var ytdlpInFlight = /* @__PURE__ */ new Map();
function isCodecHlsCompatible(vcodec) {
  const c = (vcodec || "").toLowerCase();
  return c.startsWith("avc1") || c.startsWith("h264");
}
function toCleanFormat(f) {
  const vcodec = f.vcodec || "none";
  const acodec = f.acodec || "none";
  const hasVideo = vcodec !== "none";
  const hasAudio = acodec !== "none";
  const isM3u8 = (f.protocol || "").includes("m3u8");
  return {
    formatId: String(f.format_id || ""),
    ext: String(f.ext || ""),
    protocol: String(f.protocol || ""),
    width: typeof f.width === "number" ? f.width : null,
    height: typeof f.height === "number" ? f.height : null,
    fps: typeof f.fps === "number" ? f.fps : null,
    vcodec,
    acodec,
    tbr: typeof f.tbr === "number" ? Math.round(f.tbr * 10) / 10 : null,
    vbr: typeof f.vbr === "number" ? Math.round(f.vbr * 10) / 10 : null,
    abr: typeof f.abr === "number" ? Math.round(f.abr * 10) / 10 : null,
    filesize: typeof f.filesize === "number" ? f.filesize : typeof f.filesize_approx === "number" ? f.filesize_approx : null,
    formatNote: String(f.format_note || (f.height ? `${f.height}p` : "")),
    isVideoOnly: hasVideo && !hasAudio,
    isAudioOnly: !hasVideo && hasAudio,
    isMuxed: hasVideo && hasAudio,
    isHlsCompatible: hasVideo ? isCodecHlsCompatible(vcodec) || isM3u8 : acodec.toLowerCase().startsWith("mp4a")
  };
}
function buildTargetUrl(idInfo, page) {
  return page > 1 ? `${idInfo.url}?p=${page}` : idInfo.url;
}
async function runYtDlpExtract(idInfo, page, forceYtDlp = false) {
  const cacheKey = `${idInfo.value}_p${page}`;
  const cached = ytdlpCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt && (!forceYtDlp || cached.extractor !== "fast-dash")) {
    return cached;
  }
  const existingPromise = ytdlpInFlight.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }
  const targetUrl = buildTargetUrl(idInfo, page);
  const promise = new Promise((resolve, reject) => {
    const args = [
      "--no-playlist",
      "--no-warnings",
      "--dump-single-json",
      "--socket-timeout",
      "15",
      targetUrl
    ];
    execFile(YTDLP_BIN, args, { timeout: 3e4, maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      ytdlpInFlight.delete(cacheKey);
      if (err) {
        const msg = String(stderr || err.message || "yt-dlp failed");
        if (/vip|premium|paid|member|drm|region|geo|copyright|unavailable|404/i.test(msg)) {
          reject(new Error("\u3053\u306E\u52D5\u753B\u306F\u6709\u6599\u30FB\u5730\u57DF\u5236\u9650\u30FB\u307E\u305F\u306F\u975E\u516C\u958B\u306E\u305F\u3081\u3001\u516C\u958B\u30B9\u30C8\u30EA\u30FC\u30E0\u3092\u62BD\u51FA\u3067\u304D\u307E\u305B\u3093\u3002"));
        } else {
          reject(new Error(`yt-dlp\u3067\u306E\u60C5\u5831\u62BD\u51FA\u306B\u5931\u6557\u3057\u307E\u3057\u305F: ${msg.split("\n")[0].slice(0, 140)}`));
        }
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const rawFormats = Array.isArray(info.formats) ? info.formats : [];
        const cleanFormats = rawFormats.map(toCleanFormat).filter((f) => f.formatId);
        const byHeight = /* @__PURE__ */ new Map();
        for (const f of cleanFormats) {
          if (f.isAudioOnly || !f.height) continue;
          const prev = byHeight.get(f.height);
          if (!prev) {
            byHeight.set(f.height, f);
            continue;
          }
          const score = (x) => (x.isHlsCompatible ? 1e5 : 0) + (x.isMuxed ? 5e3 : 0) + (x.vbr || x.tbr || 0);
          if (score(f) > score(prev)) {
            byHeight.set(f.height, f);
          }
        }
        const videoQualities = Array.from(byHeight.values()).sort((a, b) => (b.height || 0) - (a.height || 0));
        const audioEntries = rawFormats.map((raw) => ({ raw, clean: toCleanFormat(raw) })).filter((x) => x.clean.isAudioOnly && x.raw.url).sort((a, b) => (b.clean.abr || b.clean.tbr || 0) - (a.clean.abr || a.clean.tbr || 0));
        const bestAudioObj = audioEntries[0] || null;
        const isNativeHls = cleanFormats.some((f) => f.protocol.includes("m3u8"));
        const result = {
          bvid: idInfo.value,
          page,
          title: String(info.title || idInfo.value),
          duration: Number(info.duration || 0),
          uploader: String(info.uploader || ""),
          thumbnail: proxyImageUrl(info.thumbnail || ""),
          rawFormats,
          cleanFormats,
          videoQualities,
          bestAudio: bestAudioObj ? bestAudioObj.clean : null,
          bestAudioRaw: bestAudioObj ? bestAudioObj.raw : null,
          isNativeHls,
          ytdlpCommand: `yt-dlp -f "bestvideo[vcodec^=avc1]+bestaudio/best" --hls-prefer-ffmpeg "${targetUrl}"`,
          expiresAt: Date.now() + 20 * 60 * 1e3
        };
        ytdlpCache.set(cacheKey, result);
        resolve(result);
      } catch {
        reject(new Error("yt-dlp\u306E\u51FA\u529BJSON\u3092\u89E3\u6790\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002"));
      }
    });
  });
  ytdlpInFlight.set(cacheKey, promise);
  return promise;
}
async function runFastDashExtract(idInfo, page, knownCid) {
  const cacheKey = `${idInfo.value}_p${page}`;
  const cached = ytdlpCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached;
  }
  try {
    const queryParam = idInfo.type === "bvid" ? `bvid=${encodeURIComponent(idInfo.value)}` : `aid=${encodeURIComponent(idInfo.value.slice(2))}`;
    let cid = knownCid && Number.isFinite(knownCid) && knownCid > 0 ? Math.floor(knownCid) : 0;
    let title = idInfo.value;
    let duration = 0;
    let uploader = "";
    let thumbnail = "";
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
        "https://www.bilibili.com/",
        true
      );
      if (viewJson?.code !== 0 || !viewJson?.data) return null;
      const d = viewJson.data;
      const pages = Array.isArray(d.pages) ? d.pages : [];
      const ep = pages.find((p) => Number(p.page) === page) || pages[0];
      cid = Number(ep?.cid || d.cid || 0);
      duration = Number(ep?.duration || d.duration || 0);
      title = stripHtmlTags(d.title || idInfo.value);
      uploader = String(d.owner?.name || "");
      thumbnail = proxyImageUrl(d.pic || "");
      if (cid > 0) {
        bvidCidCache.set(cacheKey, { cid, duration, expiresAt: Date.now() + 30 * 60 * 1e3 });
      }
    }
    if (!cid) return null;
    const playJson = await fetchBiliJson(
      `https://api.bilibili.com/x/player/wbi/playurl?${queryParam}&cid=${cid}&qn=80&fnval=4048&fnver=0&fourk=0`,
      "https://www.bilibili.com/",
      true
    );
    const dash = playJson?.data?.dash;
    if (playJson?.code !== 0 || !dash || !Array.isArray(dash.video) || dash.video.length === 0) {
      return null;
    }
    if (!duration && typeof dash.duration === "number") {
      duration = dash.duration;
    }
    const baseHeaders = {
      "User-Agent": DEFAULT_UA,
      Referer: "https://www.bilibili.com/"
    };
    const rawFormats = [];
    for (const a of Array.isArray(dash.audio) ? dash.audio : []) {
      const url = a.baseUrl || a.base_url;
      if (!url) continue;
      const abr = a.bandwidth ? Math.round(a.bandwidth / 1e3 * 10) / 10 : null;
      rawFormats.push({
        format_id: String(a.id),
        ext: "m4a",
        protocol: "https",
        url,
        width: null,
        height: null,
        fps: null,
        vcodec: "none",
        acodec: String(a.codecs || "mp4a.40.2"),
        tbr: abr,
        abr,
        filesize: duration && a.bandwidth ? Math.round(duration * a.bandwidth / 8) : null,
        format_note: "audio only",
        http_headers: baseHeaders,
        segment_base: a.segment_base || a.SegmentBase
      });
    }
    for (const v of dash.video) {
      const url = v.baseUrl || v.base_url;
      if (!url) continue;
      const vbr = v.bandwidth ? Math.round(v.bandwidth / 1e3 * 10) / 10 : null;
      const fps = parseFloat(String(v.frameRate || v.frame_rate || "")) || null;
      rawFormats.push({
        format_id: String(v.id),
        ext: "mp4",
        protocol: "https",
        url,
        width: typeof v.width === "number" ? v.width : null,
        height: typeof v.height === "number" ? v.height : null,
        fps,
        vcodec: String(v.codecs || "avc1"),
        acodec: "none",
        tbr: vbr,
        vbr,
        filesize: duration && v.bandwidth ? Math.round(duration * v.bandwidth / 8) : null,
        format_note: v.height ? `${v.height}p` : "",
        http_headers: baseHeaders,
        segment_base: v.segment_base || v.SegmentBase
      });
    }
    const cleanFormats = rawFormats.map(toCleanFormat).filter((f) => f.formatId);
    const byHeight = /* @__PURE__ */ new Map();
    for (const f of cleanFormats) {
      if (f.isAudioOnly || !f.height) continue;
      const prev = byHeight.get(f.height);
      if (!prev) {
        byHeight.set(f.height, f);
        continue;
      }
      const score = (x) => (x.isHlsCompatible ? 1e5 : 0) + (x.vbr || x.tbr || 0);
      if (score(f) > score(prev)) {
        byHeight.set(f.height, f);
      }
    }
    const videoQualities = Array.from(byHeight.values()).sort(
      (a, b) => (b.height || 0) - (a.height || 0)
    );
    const audioEntries = rawFormats.map((raw) => ({ raw, clean: toCleanFormat(raw) })).filter((x) => x.clean.isAudioOnly && x.raw.url).sort((a, b) => (b.clean.abr || b.clean.tbr || 0) - (a.clean.abr || a.clean.tbr || 0));
    const bestAudioObj = audioEntries[0] || null;
    const targetUrl = buildTargetUrl(idInfo, page);
    const result = {
      bvid: idInfo.value,
      page,
      title,
      duration,
      uploader,
      thumbnail,
      rawFormats,
      cleanFormats,
      videoQualities,
      bestAudio: bestAudioObj ? bestAudioObj.clean : null,
      bestAudioRaw: bestAudioObj ? bestAudioObj.raw : null,
      isNativeHls: false,
      ytdlpCommand: `yt-dlp -f "bestvideo[vcodec^=avc1]+bestaudio/best" --hls-prefer-ffmpeg "${targetUrl}"`,
      extractor: "fast-dash",
      expiresAt: Date.now() + 20 * 60 * 1e3
    };
    ytdlpCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}
function parseSidxBox(buf, sidxOffset, sidxSize) {
  if (sidxOffset + 16 > buf.length || sidxOffset + sidxSize > buf.length) return null;
  let pos = sidxOffset + 8;
  const version = buf.readUInt8(pos);
  pos += 4;
  pos += 4;
  const timescale = buf.readUInt32BE(pos);
  pos += 4;
  if (!timescale) return null;
  let firstOffset = 0;
  if (version === 0) {
    if (pos + 8 > buf.length) return null;
    pos += 4;
    firstOffset = buf.readUInt32BE(pos);
    pos += 4;
  } else {
    if (pos + 16 > buf.length) return null;
    pos += 8;
    firstOffset = Number(buf.readBigUInt64BE(pos));
    pos += 8;
  }
  if (pos + 4 > buf.length) return null;
  pos += 2;
  const refCount = buf.readUInt16BE(pos);
  pos += 2;
  if (refCount === 0 || pos + refCount * 12 > sidxOffset + sidxSize) return null;
  let dataOffset = sidxOffset + sidxSize + firstOffset;
  const segments = [];
  for (let i = 0; i < refCount; i++) {
    const ref = buf.readUInt32BE(pos);
    pos += 4;
    const size = ref & 2147483647;
    const subDur = buf.readUInt32BE(pos);
    pos += 4;
    pos += 4;
    if (size <= 0) return null;
    segments.push({ offset: dataOffset, size, duration: subDur / timescale });
    dataOffset += size;
  }
  return segments;
}
function buildFetchHeaders(rawHeaders, range) {
  const headers = {
    "User-Agent": DEFAULT_UA,
    Referer: "https://www.bilibili.com/"
  };
  if (rawHeaders) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k && v && !k.toLowerCase().startsWith("accept-encoding") && k.toLowerCase() !== "range") {
        headers[sanitizeHeaderValue(k)] = sanitizeHeaderValue(v);
      }
    }
  }
  if (range) headers.Range = range;
  return headers;
}
async function fetchFmp4Index(url, rawHeaders, segmentBase) {
  const probeRanges = [];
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
      signal: AbortSignal.timeout(1e4)
    });
    if (!res.ok && res.status !== 206) return null;
    const contentRange = res.headers.get("content-range") || "";
    const totalMatch = contentRange.match(/\/(\d+)$/);
    const totalSize = totalMatch ? Number(totalMatch[1]) : Number(res.headers.get("content-length") || 0);
    const buf = Buffer.from(await res.arrayBuffer());
    let off = 0;
    let initEnd = 0;
    let needMore = false;
    while (off + 8 <= buf.length) {
      const size = buf.readUInt32BE(off);
      const type = buf.toString("ascii", off + 4, off + 8);
      if (size === 0 || size === 1) break;
      if (type === "moov") {
        if (off + size > buf.length) {
          needMore = true;
          break;
        }
        initEnd = off + size;
      } else if (type === "sidx") {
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
          initBuf: Buffer.from(buf.subarray(0, initEnd))
        };
      } else if (type === "moof" || type === "mdat") {
        return null;
      }
      off += size;
    }
    if (!needMore) return null;
  }
  return null;
}
function buildFmp4MediaPlaylist(mediaUri, index) {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${index.targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-MAP:URI="${mediaUri}",BYTERANGE="${index.initEnd}@0"`
  ];
  for (const seg of index.segments) {
    lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
    lines.push(`#EXT-X-BYTERANGE:${seg.size}@${seg.offset}`);
    lines.push(mediaUri);
  }
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}
function buildFmp4MasterPlaylist(video, audio, videoPlaylistUri, audioPlaylistUri) {
  const codecs = [];
  if (video.vcodec && video.vcodec !== "none") codecs.push(video.vcodec);
  if (audio && audio.acodec && audio.acodec !== "none") codecs.push(audio.acodec);
  const bandwidth = Math.round(((video.vbr || video.tbr || 1200) + (audio?.abr || audio?.tbr || 128)) * 1e3);
  const resolution = video.width && video.height ? `,RESOLUTION=${video.width}x${video.height}` : "";
  const frameRate = video.fps ? `,FRAME-RATE=${video.fps.toFixed(3)}` : "";
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7"];
  if (audio) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${audioPlaylistUri}"`
    );
  }
  lines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${resolution}${frameRate},CODECS="${codecs.join(",")}"${audio ? ',AUDIO="audio"' : ""}`
  );
  lines.push(videoPlaylistUri);
  return lines.join("\n") + "\n";
}
var hlsJobs = /* @__PURE__ */ new Map();
var MAX_HLS_JOBS = 12;
var JOB_TTL_MS = 20 * 60 * 1e3;
function countReadySegments(job) {
  if (job.engine === "pure-hls") {
    return job.videoIndex?.segments.length || 0;
  }
  if (job.engine === "mp4-fallback") {
    return 1;
  }
  try {
    return fs.readdirSync(job.dir).filter((f) => f.endsWith(".ts")).length;
  } catch {
    return 0;
  }
}
function destroyHlsJob(jobId) {
  const job = hlsJobs.get(jobId);
  if (!job) return;
  if (job.process && !job.process.killed) {
    try {
      job.process.kill("SIGTERM");
    } catch {
    }
  }
  if (job.engine === "ffmpeg" && job.dir) {
    try {
      fs.rmSync(job.dir, { recursive: true, force: true });
    } catch {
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
}, 60 * 1e3).unref();
function buildFfmpegHeaders(rawHeaders) {
  return Object.entries(buildFetchHeaders(rawHeaders)).map(([k, v]) => `${k}: ${v}\r
`).join("");
}
function selectVideoFormat(extraction, requestedFormatId, requestedHeight) {
  const candidates = extraction.rawFormats.filter((f) => f.url && f.vcodec && f.vcodec !== "none");
  if (candidates.length === 0) return null;
  if (requestedFormatId && FORMAT_ID_RE.test(requestedFormatId)) {
    const exact = candidates.find((f) => String(f.format_id) === requestedFormatId);
    if (exact) return exact;
  }
  if (requestedHeight && Number.isFinite(requestedHeight)) {
    const matchingHeight = candidates.filter((f) => f.height === requestedHeight);
    const avcMatch = matchingHeight.find((f) => isCodecHlsCompatible(f.vcodec || ""));
    if (avcMatch) return avcMatch;
    if (matchingHeight[0]) return matchingHeight[0];
  }
  const avcFormats = candidates.filter((f) => isCodecHlsCompatible(f.vcodec || "")).sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0));
  const preferred = avcFormats.find((f) => (f.height || 0) <= 1080) || avcFormats[0];
  if (preferred) return preferred;
  return candidates.sort((a, b) => (b.height || 0) - (a.height || 0))[0] || null;
}
function serializeJob(job) {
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
    videoPlaylistUrl: job.engine === "pure-hls" ? `/api/hls/${job.jobId}/video.m3u8` : void 0,
    audioPlaylistUrl: job.engine === "pure-hls" && job.audioM3u8 ? `/api/hls/${job.jobId}/audio.m3u8` : void 0,
    mediaUrl: job.engine === "mp4-fallback" ? `/api/hls/${job.jobId}/progressive.mp4` : void 0,
    downloadUrl: `/api/hls/download/${job.jobId}`,
    segmentsReady: readyCount,
    totalSegments: job.engine === "pure-hls" ? readyCount : void 0,
    duration: job.duration,
    selectedVideo: job.selectedVideo,
    selectedAudio: job.selectedAudio,
    videoQualities: job.videoQualities,
    allFormats: job.allFormats,
    ytdlpCommand: job.ytdlpCommand,
    error: job.error
  };
}
async function fetchProgressiveMp4Url(bvid, page) {
  try {
    const queryParam = BVID_RE.test(bvid) ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(bvid.slice(2))}`;
    const viewJson = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/wbi/view?${queryParam}`,
      "https://www.bilibili.com/",
      true
    );
    const pages = Array.isArray(viewJson?.data?.pages) ? viewJson.data.pages : [];
    const targetPage = pages.find((p) => Number(p.page) === page) || pages[0];
    const cid = targetPage?.cid || viewJson?.data?.cid;
    if (!cid) return null;
    const playJson = await fetchBiliJson(
      `https://api.bilibili.com/x/player/playurl?${queryParam}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
      "https://www.bilibili.com/",
      true
    );
    const url = playJson?.data?.durl?.[0]?.url;
    if (typeof url === "string") {
      return validateMediaUrl(url);
    }
  } catch {
  }
  return null;
}
async function streamUpstreamMedia(req, res, targetUrl, rawHeaders, contentType, cachedInit) {
  const reqRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
  const safeRange = reqRange && RANGE_HEADER_RE.test(reqRange) ? reqRange : void 0;
  if (cachedInit && safeRange) {
    const m = safeRange.match(/^bytes=(\d+)-(\d+)$/);
    if (m) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start >= 0 && end >= start && end < cachedInit.initBuf.length) {
        const slice = cachedInit.initBuf.subarray(start, end + 1);
        res.status(206);
        res.setHeader("Content-Type", contentType);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Range", `bytes ${start}-${end}/${cachedInit.totalSize}`);
        res.setHeader("Content-Length", String(slice.length));
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.end(slice);
        return;
      }
    }
  }
  const safeUrl = validateMediaUrl(targetUrl);
  if (!safeUrl) {
    res.status(403).send("Disallowed upstream media URL");
    return;
  }
  const controller = new AbortController();
  req.on("close", () => controller.abort());
  try {
    const upstream = await fetch(safeUrl, {
      headers: buildFetchHeaders(rawHeaders, safeRange),
      signal: controller.signal
    });
    if (!upstream.ok && upstream.status !== 206) {
      res.status(upstream.status).send("Upstream media error");
      return;
    }
    res.status(upstream.status === 206 ? 206 : 200);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=3600");
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) res.setHeader("Content-Range", contentRange);
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    if (!upstream.body) {
      res.end();
      return;
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      if (err?.name === "AbortError") {
        res.end();
      } else {
        res.status(502).send("Media proxy error");
      }
    }
  }
}
var app = express();
app.use(express.json({ limit: "64kb" }));
app.use("/api", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    ytdlpAvailable: fs.existsSync(YTDLP_BIN),
    ffmpegAvailable: FFMPEG_AVAILABLE,
    defaultEngine: "pure-hls"
  });
});
app.get("/api/hotwords", async (_req, res) => {
  try {
    const json = await fetchBiliJson("https://s.search.bilibili.com/main/hotword");
    const list = Array.isArray(json?.list) ? json.list.slice(0, 10).map((item) => ({
      keyword: String(item.keyword || item.show_name || ""),
      showName: String(item.show_name || item.keyword || "")
    })) : [];
    res.json({ list });
  } catch {
    res.json({ list: [] });
  }
});
app.get("/api/popular", async (req, res) => {
  try {
    const pn = Math.min(20, Math.max(1, parseInt(String(req.query.pn || "1"), 10) || 1));
    const ps = Math.min(40, Math.max(1, parseInt(String(req.query.ps || "20"), 10) || 20));
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/popular?pn=${pn}&ps=${ps}`
    );
    const list = Array.isArray(json?.data?.list) ? json.data.list.map(normalizeArchiveItem) : [];
    res.json({ list, noMore: Boolean(json?.data?.no_more) });
  } catch (err) {
    res.status(502).json({ error: err?.message || "Failed to load popular videos" });
  }
});
app.get("/api/ranking", async (req, res) => {
  try {
    const rawRid = parseInt(String(req.query.rid || "0"), 10);
    const rid = ALLOWED_RIDS.has(rawRid) ? rawRid : 0;
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/ranking/v2?rid=${rid}&type=all`
    );
    const list = Array.isArray(json?.data?.list) ? json.data.list.slice(0, 40).map(normalizeArchiveItem) : [];
    res.json({ list, rid });
  } catch (err) {
    res.status(502).json({ error: err?.message || "Failed to load ranking" });
  }
});
app.get("/api/search", async (req, res) => {
  try {
    const keyword = String(req.query.keyword || "").trim().slice(0, 100);
    if (!keyword) {
      res.status(400).json({ error: "\u691C\u7D22\u30AD\u30FC\u30EF\u30FC\u30C9\u3092\u5165\u529B\u3057\u3066\u304F\u3060\u3055\u3044\u3002" });
      return;
    }
    const page = Math.min(50, Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1));
    const rawOrder = String(req.query.order || "totalrank");
    const order = ALLOWED_SEARCH_ORDERS.has(rawOrder) ? rawOrder : "totalrank";
    const rawDur = parseInt(String(req.query.duration || "0"), 10);
    const duration = ALLOWED_DURATIONS.has(rawDur) ? rawDur : 0;
    const params = new URLSearchParams({
      search_type: "video",
      keyword,
      page: String(page),
      order,
      duration: String(duration)
    });
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/search/type?${params.toString()}`,
      "https://search.bilibili.com/",
      true
    );
    if (json?.code !== 0) {
      throw new Error(json?.message || "Search API returned error");
    }
    const rawResults = Array.isArray(json?.data?.result) ? json.data.result : [];
    const results = rawResults.filter((item) => item.bvid && BVID_RE.test(item.bvid)).map(normalizeSearchItem);
    res.json({
      keyword,
      page: Number(json?.data?.page || page),
      pageSize: Number(json?.data?.pagesize || 20),
      numResults: Number(json?.data?.numResults || results.length),
      numPages: Math.min(50, Number(json?.data?.numPages || 1)),
      results
    });
  } catch (err) {
    res.status(502).json({ error: err?.message || "\u691C\u7D22\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002" });
  }
});
app.get("/api/video/:id", async (req, res) => {
  const idInfo = parseVideoId(String(req.params.id || ""));
  if (!idInfo) {
    res.status(400).json({ error: "\u7121\u52B9\u306A\u52D5\u753BID\u3067\u3059\uFF08BV\u756A\u53F7\u307E\u305F\u306Fav\u756A\u53F7\u3092\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044\uFF09\u3002" });
    return;
  }
  try {
    const queryParam = idInfo.type === "bvid" ? `bvid=${encodeURIComponent(idInfo.value)}` : `aid=${encodeURIComponent(idInfo.value.slice(2))}`;
    const [viewJson, relatedJson, tagsJson] = await Promise.all([
      fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/wbi/view?${queryParam}`,
        "https://www.bilibili.com/",
        true
      ).catch(
        () => fetchBiliJson(
          `https://api.bilibili.com/x/web-interface/view?${queryParam}`,
          "https://www.bilibili.com/",
          true
        ).catch(() => null)
      ),
      fetchBiliJson(
        `https://api.bilibili.com/x/web-interface/archive/related?${queryParam}`,
        "https://www.bilibili.com/",
        true
      ).catch(() => ({ data: [] })),
      fetchBiliJson(
        `https://api.bilibili.com/x/tag/archive/tags?${queryParam}`,
        "https://www.bilibili.com/",
        true
      ).catch(() => ({ data: [] }))
    ]);
    const related = Array.isArray(relatedJson?.data) ? relatedJson.data.slice(0, 20).map(normalizeArchiveItem) : [];
    if (!viewJson || viewJson?.code !== 0 || !viewJson?.data) {
      try {
        const ytdlpData = await runYtDlpExtract(idInfo, 1);
        const dur2 = parseDurationText(ytdlpData.duration || 0);
        res.json({
          bvid: ytdlpData.bvid,
          aid: 0,
          cid: 0,
          title: ytdlpData.title,
          pic: ytdlpData.thumbnail,
          desc: "",
          duration: dur2.seconds,
          durationText: dur2.text,
          pubdate: Math.floor(Date.now() / 1e3),
          tname: "",
          copyright: 1,
          owner: {
            mid: 0,
            name: ytdlpData.uploader || "UP\u4E3B",
            face: ""
          },
          stat: {
            view: 0,
            danmaku: 0,
            reply: 0,
            favorite: 0,
            coin: 0,
            share: 0,
            like: 0
          },
          pages: [{ cid: 0, page: 1, part: "P1", duration: dur2.seconds }],
          tags: [],
          related
        });
        return;
      } catch {
        res.status(404).json({ error: "\u52D5\u753B\u60C5\u5831\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3067\u3057\u305F\u3002" });
        return;
      }
    }
    const d = viewJson.data;
    const dur = parseDurationText(d.duration || 0);
    const pages = Array.isArray(d.pages) ? d.pages.map((p) => ({
      cid: Number(p.cid),
      page: Number(p.page),
      part: String(p.part || `P${p.page}`),
      duration: Number(p.duration || 0)
    })) : [{ cid: Number(d.cid), page: 1, part: "P1", duration: dur.seconds }];
    for (const ep of pages) {
      if (ep.cid > 0) {
        bvidCidCache.set(`${String(d.bvid || idInfo.value)}_p${ep.page}`, {
          cid: ep.cid,
          duration: ep.duration || dur.seconds,
          expiresAt: Date.now() + 30 * 60 * 1e3
        });
      }
    }
    const tags = Array.isArray(tagsJson?.data) ? tagsJson.data.map((t) => String(t.tag_name || "")).filter(Boolean).slice(0, 15) : [];
    res.json({
      bvid: String(d.bvid || idInfo.value),
      aid: Number(d.aid || 0),
      cid: Number(d.cid || pages[0]?.cid || 0),
      title: stripHtmlTags(d.title || ""),
      pic: proxyImageUrl(d.pic || ""),
      desc: String(d.desc || ""),
      duration: dur.seconds,
      durationText: dur.text,
      pubdate: Number(d.pubdate || d.ctime || 0),
      tname: String(d.tname || d.tname_v2 || ""),
      copyright: Number(d.copyright || 1),
      owner: {
        mid: Number(d.owner?.mid || 0),
        name: String(d.owner?.name || ""),
        face: proxyImageUrl(d.owner?.face || "")
      },
      stat: {
        view: Number(d.stat?.view || 0),
        danmaku: Number(d.stat?.danmaku || 0),
        reply: Number(d.stat?.reply || 0),
        favorite: Number(d.stat?.favorite || 0),
        coin: Number(d.stat?.coin || 0),
        share: Number(d.stat?.share || 0),
        like: Number(d.stat?.like || 0)
      },
      pages,
      tags,
      related
    });
  } catch (err) {
    res.status(502).json({ error: err?.message || "\u52D5\u753B\u60C5\u5831\u306E\u53D6\u5F97\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002" });
  }
});
function decodeXmlEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
app.get("/api/danmaku", async (req, res) => {
  const cid = String(req.query.cid || "").trim();
  if (!NUMERIC_ID_RE.test(cid)) {
    res.status(400).json({ error: "Invalid cid" });
    return;
  }
  try {
    const upstream = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`, {
      headers: {
        "User-Agent": DEFAULT_UA,
        Referer: "https://www.bilibili.com/"
      },
      signal: AbortSignal.timeout(1e4)
    });
    if (!upstream.ok) {
      res.json({ list: [] });
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    let xml = buf.toString("utf8");
    if (!xml.includes("<d ")) {
      try {
        xml = zlib.inflateRawSync(buf).toString("utf8");
      } catch {
        try {
          xml = zlib.inflateSync(buf).toString("utf8");
        } catch {
          xml = "";
        }
      }
    }
    const items = [];
    const regex = /<d p="([^"]+)">([^<]*)<\/d>/g;
    let match;
    while ((match = regex.exec(xml)) !== null && items.length < 1500) {
      const attrs = match[1].split(",");
      const time = parseFloat(attrs[0]);
      const rawMode = parseInt(attrs[1], 10);
      const size = parseInt(attrs[2], 10) || 25;
      const colorInt = parseInt(attrs[3], 10);
      const timestamp = parseInt(attrs[4], 10) || 0;
      const dmid = attrs[7] || `${items.length}`;
      const text = decodeXmlEntities(match[2]).trim();
      if (!text || !Number.isFinite(time)) continue;
      const mode = rawMode === 4 ? 4 : rawMode === 5 ? 5 : 1;
      const hex = Number.isFinite(colorInt) ? `#${(colorInt & 16777215).toString(16).padStart(6, "0")}` : "#ffffff";
      items.push({ id: dmid, time, mode, size, color: hex, timestamp, text });
    }
    items.sort((a, b) => a.time - b.time);
    res.json({ list: items });
  } catch {
    res.json({ list: [] });
  }
});
app.get("/api/replies", async (req, res) => {
  const aid = String(req.query.aid || "").trim();
  if (!NUMERIC_ID_RE.test(aid)) {
    res.status(400).json({ error: "Invalid aid" });
    return;
  }
  const sort = String(req.query.sort || "2") === "0" ? "0" : "2";
  const pn = Math.min(20, Math.max(1, parseInt(String(req.query.pn || "1"), 10) || 1));
  try {
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=${sort}&ps=20&pn=${pn}`
    );
    const rawReplies = Array.isArray(json?.data?.replies) ? json.data.replies : [];
    const list = rawReplies.map((r) => ({
      rpid: Number(r.rpid || 0),
      member: {
        mid: Number(r.member?.mid || 0),
        uname: String(r.member?.uname || ""),
        avatar: proxyImageUrl(r.member?.avatar || ""),
        level: Number(r.member?.level_info?.current_level || 0)
      },
      message: String(r.content?.message || ""),
      like: Number(r.like || 0),
      ctime: Number(r.ctime || 0),
      rcount: Number(r.rcount || 0),
      replies: Array.isArray(r.replies) ? r.replies.slice(0, 3).map((sub) => ({
        rpid: Number(sub.rpid || 0),
        uname: String(sub.member?.uname || ""),
        message: String(sub.content?.message || ""),
        like: Number(sub.like || 0),
        ctime: Number(sub.ctime || 0)
      })) : []
    }));
    res.json({
      total: Number(json?.data?.page?.count || list.length),
      page: pn,
      list
    });
  } catch {
    res.json({ total: 0, page: pn, list: [] });
  }
});
app.get("/api/image", async (req, res) => {
  const raw = String(req.query.url || "");
  const parsed = validateImageUrl(raw);
  if (!parsed) {
    res.status(400).send("Invalid image URL");
    return;
  }
  try {
    const upstream = await fetch(parsed.toString(), {
      headers: {
        "User-Agent": DEFAULT_UA,
        Referer: "https://www.bilibili.com/"
      },
      signal: AbortSignal.timeout(8e3)
    });
    if (!upstream.ok) {
      res.status(upstream.status).send("Image fetch failed");
      return;
    }
    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.startsWith("image/")) {
      res.status(415).send("Unsupported media type");
      return;
    }
    const contentLength = parseInt(upstream.headers.get("content-length") || "0", 10);
    if (contentLength > 8 * 1024 * 1024) {
      res.status(413).send("Image too large");
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) {
      res.status(413).send("Image too large");
      return;
    }
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(buf);
  } catch {
    res.status(502).send("Image proxy error");
  }
});
app.get("/api/ytdlp/formats", async (req, res) => {
  const idInfo = parseVideoId(String(req.query.id || ""));
  if (!idInfo) {
    res.status(400).json({ error: "\u7121\u52B9\u306A\u52D5\u753BID\u3067\u3059\uFF08BV\u756A\u53F7 / av\u756A\u53F7 / bilibili\u52D5\u753BURL\uFF09\u3002" });
    return;
  }
  const page = Math.min(500, Math.max(1, parseInt(String(req.query.p || "1"), 10) || 1));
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
      ytdlpCommand: data.ytdlpCommand
    });
  } catch (err) {
    res.status(502).json({ error: err?.message || "yt-dlp\u62BD\u51FA\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002" });
  }
});
app.post("/api/hls/start", async (req, res) => {
  const idInfo = parseVideoId(String(req.body?.id || ""));
  if (!idInfo) {
    res.status(400).json({ error: "\u7121\u52B9\u306A\u52D5\u753BID\u3067\u3059\uFF08BV\u756A\u53F7 / av\u756A\u53F7 / bilibili\u52D5\u753BURL\uFF09\u3002" });
    return;
  }
  const page = Math.min(500, Math.max(1, parseInt(String(req.body?.p || "1"), 10) || 1));
  const requestedFormatId = typeof req.body?.formatId === "string" && FORMAT_ID_RE.test(req.body.formatId) ? req.body.formatId : void 0;
  const requestedHeight = typeof req.body?.quality === "number" && Number.isFinite(req.body.quality) ? req.body.quality : void 0;
  const requestedEngine = req.body?.engine === "ffmpeg" && FFMPEG_AVAILABLE ? "ffmpeg" : "pure-hls";
  const requestedCid = typeof req.body?.cid === "number" && Number.isFinite(req.body.cid) && req.body.cid > 0 ? Math.floor(req.body.cid) : void 0;
  const forceYtDlp = req.body?.extractor === "ytdlp";
  try {
    let extraction = null;
    if (!forceYtDlp) {
      extraction = await runFastDashExtract(idInfo, page, requestedCid);
    }
    if (!extraction) {
      extraction = await runYtDlpExtract(idInfo, page, forceYtDlp);
    }
    const usedExtractor = extraction.extractor === "fast-dash" ? "fast-dash" : "yt-dlp";
    const selectedVideoRaw = selectVideoFormat(extraction, requestedFormatId, requestedHeight);
    if (!selectedVideoRaw || !selectedVideoRaw.url) {
      res.status(404).json({ error: "\u518D\u751F\u53EF\u80FD\u306A\u52D5\u753B\u30B9\u30C8\u30EA\u30FC\u30E0\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3067\u3057\u305F\u3002" });
      return;
    }
    const videoUrl = validateMediaUrl(selectedVideoRaw.url);
    if (!videoUrl) {
      res.status(403).json({
        error: "\u62BD\u51FA\u3055\u308C\u305F\u30B9\u30C8\u30EA\u30FC\u30E0URL\u306F\u8A31\u53EF\u3055\u308C\u305FCDN\u30C9\u30E1\u30A4\u30F3\u5916\u306E\u305F\u3081\u30D6\u30ED\u30C3\u30AF\u3055\u308C\u307E\u3057\u305F\u3002"
      });
      return;
    }
    const isMuxed = selectedVideoRaw.vcodec !== "none" && selectedVideoRaw.acodec && selectedVideoRaw.acodec !== "none";
    let audioUrl = null;
    let selectedAudioClean = null;
    if (!isMuxed && extraction.bestAudioRaw?.url) {
      audioUrl = validateMediaUrl(extraction.bestAudioRaw.url);
      if (audioUrl) {
        selectedAudioClean = extraction.bestAudio;
      }
    }
    const selectedVideoClean = toCleanFormat(selectedVideoRaw);
    const jobKey = `${idInfo.value}_p${page}_f${selectedVideoClean.formatId}_${requestedEngine}`;
    for (const existing of hlsJobs.values()) {
      if (existing.key === jobKey && existing.status !== "error") {
        existing.lastAccessedAt = Date.now();
        res.json(serializeJob(existing));
        return;
      }
    }
    pruneHlsJobs();
    if (requestedEngine === "pure-hls") {
      const videoHeaders2 = selectedVideoRaw.http_headers;
      const audioHeaders2 = extraction.bestAudioRaw?.http_headers || selectedVideoRaw.http_headers;
      const [videoIndex, audioIndex] = await Promise.all([
        fetchFmp4Index(videoUrl, videoHeaders2, selectedVideoRaw.segment_base).catch(() => null),
        audioUrl ? fetchFmp4Index(audioUrl, audioHeaders2, extraction.bestAudioRaw?.segment_base).catch(
          () => null
        ) : Promise.resolve(null)
      ]);
      if (videoIndex && (!audioUrl || audioIndex)) {
        const jobId2 = `${idInfo.value}_p${page}_${selectedVideoClean.formatId}_${crypto.randomBytes(4).toString("hex")}`;
        const videoM3u8 = buildFmp4MediaPlaylist("video.mp4", videoIndex);
        const audioM3u8 = audioUrl && audioIndex ? buildFmp4MediaPlaylist("audio.m4a", audioIndex) : void 0;
        const masterM3u8 = buildFmp4MasterPlaylist(
          selectedVideoClean,
          audioM3u8 ? selectedAudioClean : null,
          "video.m3u8",
          "audio.m3u8"
        );
        const job2 = {
          jobId: jobId2,
          key: jobKey,
          bvid: idInfo.value,
          page,
          engine: "pure-hls",
          extractor: usedExtractor,
          dir: "",
          status: "ready",
          selectedVideo: selectedVideoClean,
          selectedAudio: audioM3u8 ? selectedAudioClean : null,
          videoQualities: extraction.videoQualities,
          allFormats: extraction.cleanFormats,
          duration: extraction.duration,
          ytdlpCommand: extraction.ytdlpCommand,
          process: null,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          videoUrl,
          videoHeaders: videoHeaders2,
          videoIndex,
          audioUrl: audioUrl || void 0,
          audioHeaders: audioHeaders2,
          audioIndex: audioIndex || void 0,
          masterM3u8,
          videoM3u8,
          audioM3u8
        };
        hlsJobs.set(jobId2, job2);
        res.json(serializeJob(job2));
        return;
      }
      if (!FFMPEG_AVAILABLE) {
        const progressiveUrl = isMuxed ? videoUrl : await fetchProgressiveMp4Url(idInfo.value, page);
        if (!progressiveUrl) {
          res.status(502).json({
            error: "\u3053\u306E\u52D5\u753B\u306Fffmpeg\u306A\u3057\u306E\u74B0\u5883\u3067\u76F4\u63A5\u30B9\u30C8\u30EA\u30FC\u30DF\u30F3\u30B0\u3067\u304D\u308BMP4/fMP4\u5F62\u5F0F\u3092\u63D0\u4F9B\u3057\u3066\u3044\u307E\u305B\u3093\u3002"
          });
          return;
        }
        const jobId2 = `${idInfo.value}_p${page}_mp4_${crypto.randomBytes(4).toString("hex")}`;
        const job2 = {
          jobId: jobId2,
          key: jobKey,
          bvid: idInfo.value,
          page,
          engine: "mp4-fallback",
          extractor: "playurl-mp4",
          dir: "",
          status: "ready",
          selectedVideo: selectedVideoClean,
          selectedAudio: null,
          videoQualities: extraction.videoQualities,
          allFormats: extraction.cleanFormats,
          duration: extraction.duration,
          ytdlpCommand: extraction.ytdlpCommand,
          process: null,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          progressiveUrl,
          progressiveHeaders: videoHeaders2
        };
        hlsJobs.set(jobId2, job2);
        res.json(serializeJob(job2));
        return;
      }
    }
    const jobId = `${idInfo.value}_p${page}_${selectedVideoClean.formatId}_ts_${crypto.randomBytes(4).toString("hex")}`;
    const jobDir = path.resolve(HLS_ROOT, jobId);
    if (!jobDir.startsWith(HLS_ROOT + path.sep)) {
      res.status(400).json({ error: "Invalid job path" });
      return;
    }
    fs.mkdirSync(jobDir, { recursive: true });
    const videoHeaders = buildFfmpegHeaders(selectedVideoRaw.http_headers);
    const audioHeaders = buildFfmpegHeaders(
      extraction.bestAudioRaw?.http_headers || selectedVideoRaw.http_headers
    );
    const ffmpegArgs = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-headers",
      videoHeaders,
      "-i",
      videoUrl
    ];
    if (audioUrl) {
      ffmpegArgs.push("-headers", audioHeaders, "-i", audioUrl, "-map", "0:v:0", "-map", "1:a:0");
    } else {
      ffmpegArgs.push("-map", "0:v:0", "-map", "0:a:0?");
    }
    const playlistPath = path.join(jobDir, "playlist.m3u8");
    const segPattern = path.join(jobDir, "seg_%03d.ts");
    const vcodecLower = (selectedVideoRaw.vcodec || "").toLowerCase();
    const canCopyVideo = vcodecLower.startsWith("avc1") || vcodecLower.startsWith("h264");
    ffmpegArgs.push(
      "-c:v",
      canCopyVideo ? "copy" : "libx264",
      ...canCopyVideo ? [] : ["-preset", "veryfast", "-crf", "23"],
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-f",
      "hls",
      "-hls_time",
      "4",
      "-hls_list_size",
      "0",
      "-hls_playlist_type",
      "event",
      "-hls_flags",
      "independent_segments",
      "-hls_segment_filename",
      segPattern,
      playlistPath
    );
    const job = {
      jobId,
      key: jobKey,
      bvid: idInfo.value,
      page,
      engine: "ffmpeg",
      extractor: usedExtractor,
      dir: jobDir,
      status: "preparing",
      selectedVideo: selectedVideoClean,
      selectedAudio: selectedAudioClean,
      videoQualities: extraction.videoQualities,
      allFormats: extraction.cleanFormats,
      duration: extraction.duration,
      ytdlpCommand: extraction.ytdlpCommand,
      process: null,
      createdAt: Date.now(),
      lastAccessedAt: Date.now()
    };
    hlsJobs.set(jobId, job);
    const proc = spawn("ffmpeg", ffmpegArgs, { stdio: ["ignore", "ignore", "pipe"] });
    job.process = proc;
    let stderrBuf = "";
    proc.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 2e3) stderrBuf += chunk.toString("utf8");
    });
    const readinessCheck = setInterval(() => {
      if (!hlsJobs.has(jobId)) {
        clearInterval(readinessCheck);
        return;
      }
      if (job.status === "preparing" && fs.existsSync(playlistPath) && countReadySegments(job) >= 1) {
        job.status = "streaming";
      }
    }, 300);
    proc.on("close", (code) => {
      clearInterval(readinessCheck);
      job.process = null;
      if (code === 0 && fs.existsSync(playlistPath) && countReadySegments(job) >= 1) {
        job.status = "ready";
      } else if (job.status !== "ready") {
        job.status = "error";
        job.error = stderrBuf.trim().split("\n").slice(-1)[0] || `ffmpeg exited with code ${code}`;
      }
    });
    proc.on("error", (err) => {
      clearInterval(readinessCheck);
      job.process = null;
      job.status = "error";
      job.error = err.message;
    });
    const startWait = Date.now();
    while (Date.now() - startWait < 8e3) {
      if (job.status === "error") break;
      if (fs.existsSync(playlistPath) && countReadySegments(job) >= 1) {
        if (job.status === "preparing") job.status = "streaming";
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    res.json(serializeJob(job));
  } catch (err) {
    res.status(502).json({ error: err?.message || "HLS\u30B9\u30C8\u30EA\u30FC\u30E0\u306E\u62BD\u51FA\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002" });
  }
});
app.get("/api/hls/status/:jobId", (req, res) => {
  const jobId = String(req.params.jobId || "");
  if (!JOB_ID_RE.test(jobId)) {
    res.status(400).json({ error: "Invalid jobId" });
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).json({ error: "HLS\u30B8\u30E7\u30D6\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\uFF08\u671F\u9650\u5207\u308C\uFF09\u3002" });
    return;
  }
  job.lastAccessedAt = Date.now();
  res.json(serializeJob(job));
});
app.get("/api/hls/download/:jobId", (req, res) => {
  const jobId = String(req.params.jobId || "");
  if (!JOB_ID_RE.test(jobId)) {
    res.status(400).send("Invalid jobId");
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).send("Not found");
    return;
  }
  job.lastAccessedAt = Date.now();
  const protocol = req.headers["x-forwarded-proto"] === "https" ? "https" : req.protocol;
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  const origin = `${protocol}://${String(host).split(",")[0].trim()}`;
  if (job.engine === "pure-hls") {
    const track = String(req.query.track || "master");
    if (track === "video" && job.videoM3u8) {
      const rewritten2 = job.videoM3u8.replace(/"video\.mp4"/g, `"${origin}/api/hls/${jobId}/video.mp4"`).replace(/^video\.mp4$/gm, `${origin}/api/hls/${jobId}/video.mp4`);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Content-Disposition", `attachment; filename="${job.bvid}_p${job.page}_video.m3u8"`);
      res.send(rewritten2);
      return;
    }
    if (track === "audio" && job.audioM3u8) {
      const rewritten2 = job.audioM3u8.replace(/"audio\.m4a"/g, `"${origin}/api/hls/${jobId}/audio.m4a"`).replace(/^audio\.m4a$/gm, `${origin}/api/hls/${jobId}/audio.m4a`);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Content-Disposition", `attachment; filename="${job.bvid}_p${job.page}_audio.m3u8"`);
      res.send(rewritten2);
      return;
    }
    const rewrittenMaster = (job.masterM3u8 || "").replace(/URI="audio\.m3u8"/g, `URI="${origin}/api/hls/${jobId}/audio.m3u8"`).replace(/^video\.m3u8$/gm, `${origin}/api/hls/${jobId}/video.m3u8`);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Content-Disposition", `attachment; filename="${job.bvid}_p${job.page}.m3u8"`);
    res.send(rewrittenMaster);
    return;
  }
  if (job.engine === "mp4-fallback") {
    res.redirect(302, `/api/hls/${jobId}/progressive.mp4`);
    return;
  }
  const playlistPath = path.resolve(job.dir, "playlist.m3u8");
  if (!playlistPath.startsWith(HLS_ROOT + path.sep) || !fs.existsSync(playlistPath)) {
    res.status(404).send("Playlist not ready");
    return;
  }
  const raw = fs.readFileSync(playlistPath, "utf8");
  const rewritten = raw.replace(/^(seg_\d{3,6}\.ts)$/gm, `${origin}/api/hls/${jobId}/$1`);
  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Content-Disposition", `attachment; filename="${job.bvid}_p${job.page}.m3u8"`);
  res.send(rewritten);
});
app.get("/api/hls/:jobId/:file", async (req, res) => {
  const jobId = String(req.params.jobId || "");
  const file = String(req.params.file || "");
  if (!JOB_ID_RE.test(jobId) || !HLS_FILE_RE.test(file)) {
    res.status(400).send("Invalid HLS request");
    return;
  }
  const job = hlsJobs.get(jobId);
  if (!job) {
    res.status(404).send("Stream expired");
    return;
  }
  job.lastAccessedAt = Date.now();
  if (job.engine === "pure-hls") {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (file === "playlist.m3u8" || file === "master.m3u8") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.send(job.masterM3u8 || "");
      return;
    }
    if (file === "video.m3u8" && job.videoM3u8) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.send(job.videoM3u8);
      return;
    }
    if (file === "audio.m3u8" && job.audioM3u8) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.send(job.audioM3u8);
      return;
    }
    if (file === "video.mp4" && job.videoUrl) {
      await streamUpstreamMedia(
        req,
        res,
        job.videoUrl,
        job.videoHeaders,
        "video/mp4",
        job.videoIndex ? { initBuf: job.videoIndex.initBuf, totalSize: job.videoIndex.totalSize } : void 0
      );
      return;
    }
    if (file === "audio.m4a" && job.audioUrl) {
      await streamUpstreamMedia(
        req,
        res,
        job.audioUrl,
        job.audioHeaders,
        "audio/mp4",
        job.audioIndex ? { initBuf: job.audioIndex.initBuf, totalSize: job.audioIndex.totalSize } : void 0
      );
      return;
    }
    res.status(404).send("Not found");
    return;
  }
  if (job.engine === "mp4-fallback") {
    if (file === "progressive.mp4" && job.progressiveUrl) {
      await streamUpstreamMedia(req, res, job.progressiveUrl, job.progressiveHeaders, "video/mp4");
      return;
    }
    res.status(404).send("Not found");
    return;
  }
  const filePath = path.resolve(job.dir, file);
  if (!filePath.startsWith(HLS_ROOT + path.sep) || !filePath.startsWith(job.dir + path.sep)) {
    res.status(403).send("Forbidden");
    return;
  }
  if (!fs.existsSync(filePath)) {
    res.status(404).send("Segment not found");
    return;
  }
  if (file.endsWith(".m3u8")) {
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  } else {
    res.setHeader("Content-Type", "video/MP2T");
    res.setHeader("Cache-Control", "public, max-age=3600");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(filePath);
});

// server.ts
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path2.resolve(APP_ROOT, "dist");
    app.use(express2.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path2.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`bilibili HLS Player server listening on http://0.0.0.0:${PORT}`);
  });
}
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
