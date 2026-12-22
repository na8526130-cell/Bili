// Pure-JS lossless fMP4 muxer & proxied media downloader (zero ffmpeg required).
// Fetches exclusively via same-origin /api/hls/* endpoints using XMLHttpRequest
// so it works identically on both Express Web and standalone GAS (GasXHR shim).

export interface DownloadProgress {
  phase: 'preparing' | 'downloading' | 'muxing' | 'done';
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

interface BoxInfo {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  dataStart: number;
  end: number;
}

interface ParsedSegment {
  offset: number;
  size: number;
  duration: number;
  startTime: number;
}

interface ParsedPlaylist {
  mediaUrl: string;
  initOffset: number;
  initSize: number;
  segments: ParsedSegment[];
  totalSegmentBytes: number;
}

const MAX_BLOB_BYTES = 256 * 1024 * 1024; // 256 MB client-side safety cap
const RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB chunk size (safe for GAS RPC limits)

export function sanitizeDownloadFilename(
  title: string,
  bvid: string,
  ext: 'mp4' | 'm4a',
  suffix?: string,
): string {
  const safeTitle = String(title || bvid)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  const safeId = String(bvid || 'video').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 24) || 'video';
  const safeSuffix = suffix ? `_${suffix.replace(/[^0-9A-Za-z_-]/g, '').slice(0, 16)}` : '';
  const base = safeTitle ? `${safeTitle} [${safeId}]${safeSuffix}` : `${safeId}${safeSuffix}`;
  return `${base}.${ext}`;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function readBoxes(u8: Uint8Array, start = 0, end = u8.length): BoxInfo[] {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out: BoxInfo[] = [];
  let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off, false);
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      const hi = dv.getUint32(off + 8, false);
      const lo = dv.getUint32(off + 12, false);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) break;
    out.push({ type, offset: off, size, headerSize, dataStart: off + headerSize, end: off + size });
    off += size;
  }
  return out;
}

function makeBox(type: string, children: Uint8Array[]): Uint8Array {
  let total = 8;
  for (const c of children) total += c.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, total, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const c of children) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function getMovieHeaderTimescaleAndDur(mvhd: Uint8Array): { timescale: number; duration: number } {
  const dv = new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.byteLength);
  const ver = dv.getUint8(8);
  if (ver === 1) {
    const timescale = dv.getUint32(8 + 20, false);
    const hi = dv.getUint32(8 + 24, false);
    const lo = dv.getUint32(8 + 28, false);
    return { timescale: timescale || 1000, duration: hi * 4294967296 + lo };
  }
  const timescale = dv.getUint32(8 + 12, false);
  const duration = dv.getUint32(8 + 16, false);
  return { timescale: timescale || 1000, duration };
}

function patchTrackIdInTrak(trakBytes: Uint8Array, newTrackId: number): Uint8Array {
  const copy = new Uint8Array(trakBytes);
  const dv = new DataView(copy.buffer);
  for (const b of readBoxes(copy, 8, copy.length)) {
    if (b.type === 'tkhd') {
      const ver = dv.getUint8(b.dataStart);
      const idOff = b.dataStart + (ver === 1 ? 20 : 12);
      if (idOff + 4 <= b.end) {
        dv.setUint32(idOff, newTrackId, false);
      }
    }
  }
  return copy;
}

function patchTrexTrackId(trexBytes: Uint8Array, newTrackId: number): Uint8Array {
  const copy = new Uint8Array(trexBytes);
  const dv = new DataView(copy.buffer);
  if (copy.length >= 16) {
    dv.setUint32(12, newTrackId, false);
  }
  return copy;
}

function getMehdDuration(mehd: Uint8Array): number {
  const dv = new DataView(mehd.buffer, mehd.byteOffset, mehd.byteLength);
  const ver = dv.getUint8(8);
  if (ver === 1 && mehd.length >= 20) {
    const hi = dv.getUint32(12, false);
    const lo = dv.getUint32(16, false);
    return hi * 4294967296 + lo;
  }
  if (mehd.length >= 16) {
    return dv.getUint32(12, false);
  }
  return 0;
}

function mergeFmp4Init(videoInit: Uint8Array, audioInit: Uint8Array): Uint8Array {
  const vTop = readBoxes(videoInit);
  const aTop = readBoxes(audioInit);
  const ftypBox = vTop.find((b) => b.type === 'ftyp');
  const vMoov = vTop.find((b) => b.type === 'moov');
  const aMoov = aTop.find((b) => b.type === 'moov');
  if (!ftypBox || !vMoov || !aMoov) {
    throw new Error('動画ヘッダー形式が対応していません。');
  }

  const ftyp = videoInit.slice(ftypBox.offset, ftypBox.end);
  const vChildren = readBoxes(videoInit, vMoov.dataStart, vMoov.end);
  const aChildren = readBoxes(audioInit, aMoov.dataStart, aMoov.end);

  const mvhdBox = vChildren.find((b) => b.type === 'mvhd');
  const aMvhdBox = aChildren.find((b) => b.type === 'mvhd');
  const vTrakBox = vChildren.find((b) => b.type === 'trak');
  const aTrakBox = aChildren.find((b) => b.type === 'trak');
  const vMvexBox = vChildren.find((b) => b.type === 'mvex');
  const aMvexBox = aChildren.find((b) => b.type === 'mvex');
  if (!mvhdBox || !vTrakBox || !aTrakBox || !vMvexBox || !aMvexBox) {
    throw new Error('動画メタデータの結合に失敗しました。');
  }

  const mvhd = new Uint8Array(videoInit.slice(mvhdBox.offset, mvhdBox.end));
  const mvhdDv = new DataView(mvhd.buffer);
  const vInfo = getMovieHeaderTimescaleAndDur(mvhd);
  let maxDur = vInfo.duration;
  if (aMvhdBox) {
    const aInfo = getMovieHeaderTimescaleAndDur(audioInit.slice(aMvhdBox.offset, aMvhdBox.end));
    const aScaled = Math.round((aInfo.duration / aInfo.timescale) * vInfo.timescale);
    if (aScaled > maxDur) maxDur = aScaled;
  }
  const mvhdVer = mvhdDv.getUint8(8);
  if (mvhdVer === 0 && maxDur < 0xffffffff) {
    mvhdDv.setUint32(8 + 16, maxDur, false);
  }
  mvhdDv.setUint32(mvhd.length - 4, 3, false); // next_track_ID = 3

  const vTrak = patchTrackIdInTrak(videoInit.slice(vTrakBox.offset, vTrakBox.end), 1);
  const aTrak = patchTrackIdInTrak(audioInit.slice(aTrakBox.offset, aTrakBox.end), 2);

  const vMvexChildren = readBoxes(videoInit, vMvexBox.dataStart, vMvexBox.end);
  const aMvexChildren = readBoxes(audioInit, aMvexBox.dataStart, aMvexBox.end);
  const vTrexBox = vMvexChildren.find((b) => b.type === 'trex');
  const aTrexBox = aMvexChildren.find((b) => b.type === 'trex');
  if (!vTrexBox || !aTrexBox) {
    throw new Error('フラグメント情報が見つかりませんでした。');
  }

  const mvexParts: Uint8Array[] = [];
  const vMehdBox = vMvexChildren.find((b) => b.type === 'mehd');
  const aMehdBox = aMvexChildren.find((b) => b.type === 'mehd');
  if (vMehdBox || aMehdBox) {
    const vMehdDur = vMehdBox ? getMehdDuration(videoInit.slice(vMehdBox.offset, vMehdBox.end)) : 0;
    const aMehdDur = aMehdBox ? getMehdDuration(audioInit.slice(aMehdBox.offset, aMehdBox.end)) : 0;
    const mehdMax = Math.max(vMehdDur, aMehdDur, maxDur);
    if (mehdMax > 0 && mehdMax < 0xffffffff) {
      const mehd = new Uint8Array(16);
      const mdv = new DataView(mehd.buffer);
      mdv.setUint32(0, 16, false);
      mehd[4] = 0x6d; // m
      mehd[5] = 0x65; // e
      mehd[6] = 0x68; // h
      mehd[7] = 0x64; // d
      mdv.setUint32(8, 0, false); // version 0, flags 0
      mdv.setUint32(12, mehdMax, false);
      mvexParts.push(mehd);
    }
  }
  mvexParts.push(patchTrexTrackId(videoInit.slice(vTrexBox.offset, vTrexBox.end), 1));
  mvexParts.push(patchTrexTrackId(audioInit.slice(aTrexBox.offset, aTrexBox.end), 2));
  const mvex = makeBox('mvex', mvexParts);

  const moov = makeBox('moov', [mvhd, vTrak, aTrak, mvex]);
  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  return out;
}

function patchFmp4Fragment(segBytes: Uint8Array, trackId: number, seqNum: number): Uint8Array {
  const copy = new Uint8Array(segBytes);
  const dv = new DataView(copy.buffer);
  const topBoxes = readBoxes(copy);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < topBoxes.length; i++) {
    const box = topBoxes[i];
    if (box.type === 'sidx' || box.type === 'free') continue;
    if (box.type === 'moof') {
      for (const mc of readBoxes(copy, box.dataStart, box.end)) {
        if (mc.type === 'mfhd' && mc.dataStart + 8 <= mc.end) {
          dv.setUint32(mc.dataStart + 4, seqNum, false);
        } else if (mc.type === 'traf') {
          for (const tc of readBoxes(copy, mc.dataStart, mc.end)) {
            if (tc.type === 'tfhd' && tc.dataStart + 8 <= tc.end) {
              dv.setUint32(tc.dataStart + 4, trackId, false);
            } else if (tc.type === 'trun' && tc.dataStart + 12 <= tc.end) {
              const flags = dv.getUint32(tc.dataStart, false) & 0xffffff;
              if (flags & 0x000001) {
                dv.setInt32(tc.dataStart + 8, box.size + 8, false);
              }
            }
          }
        }
      }
    }
    parts.push(copy.slice(box.offset, box.end));
  }
  if (parts.length === 1 && parts[0].byteLength === copy.byteLength) return copy;
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function resolvePlaylistUri(uri: string, playlistUrl: string): string {
  if (/^\/api\//i.test(uri)) return uri;
  try {
    const resolved = new URL(uri, new URL(playlistUrl, window.location.origin));
    return resolved.pathname + resolved.search;
  } catch {
    return uri;
  }
}

function xhrRequest(
  url: string,
  responseType: 'text' | 'arraybuffer',
  range?: string,
  signal?: AbortSignal,
): Promise<{ status: number; data: string | ArrayBuffer; contentType: string; contentRange: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelled', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = responseType;
    if (range) xhr.setRequestHeader('Range', range);

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({
          status: xhr.status,
          data: responseType === 'text' ? xhr.responseText : (xhr.response as ArrayBuffer),
          contentType: xhr.getResponseHeader('content-type') || '',
          contentRange: xhr.getResponseHeader('content-range') || '',
        });
      } else {
        const err = new Error(`データの取得に失敗しました (HTTP ${xhr.status})`) as Error & {
          status?: number;
        };
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error('ネットワークエラーが発生しました。'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    xhr.send();
  });
}

async function fetchRangeChunked(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
  onChunk?: (byteCount: number) => void,
): Promise<Uint8Array> {
  const totalLen = end - start + 1;
  if (totalLen <= RANGE_CHUNK_BYTES) {
    const res = await xhrRequest(url, 'arraybuffer', `bytes=${start}-${end}`, signal);
    const u8 = new Uint8Array(res.data as ArrayBuffer);
    onChunk?.(u8.byteLength);
    return u8;
  }

  const parts: Uint8Array[] = [];
  let cur = start;
  while (cur <= end) {
    const chunkEnd = Math.min(end, cur + RANGE_CHUNK_BYTES - 1);
    const res = await xhrRequest(url, 'arraybuffer', `bytes=${cur}-${chunkEnd}`, signal);
    const u8 = new Uint8Array(res.data as ArrayBuffer);
    if (u8.byteLength === 0) break;
    parts.push(u8);
    onChunk?.(u8.byteLength);
    cur += u8.byteLength;
  }
  const len = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

async function fetchParsedPlaylist(playlistUrl: string, signal?: AbortSignal): Promise<ParsedPlaylist> {
  const res = await xhrRequest(playlistUrl, 'text', undefined, signal);
  const text = String(res.data || '');
  const lines = text.split(/\r?\n/);

  let mediaUrl = '';
  let initOffset = 0;
  let initSize = 0;
  const segments: ParsedSegment[] = [];
  let pendingDur = 0;
  let pendingOffset = 0;
  let pendingSize = 0;
  let curTime = 0;
  let totalSegmentBytes = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const uriM = line.match(/URI="([^"]+)"/);
      const brM = line.match(/BYTERANGE="(\d+)@(\d+)"/);
      if (uriM) mediaUrl = resolvePlaylistUri(uriM[1], playlistUrl);
      if (brM) {
        initSize = Number(brM[1]);
        initOffset = Number(brM[2]);
      }
    } else if (line.startsWith('#EXTINF:')) {
      const dm = line.match(/#EXTINF:([0-9.]+)/);
      pendingDur = dm ? parseFloat(dm[1]) || 0 : 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const bm = line.match(/#EXT-X-BYTERANGE:(\d+)@(\d+)/);
      if (bm) {
        pendingSize = Number(bm[1]);
        pendingOffset = Number(bm[2]);
      }
    } else if (!line.startsWith('#')) {
      if (!mediaUrl) mediaUrl = resolvePlaylistUri(line, playlistUrl);
      if (pendingSize > 0) {
        segments.push({
          offset: pendingOffset,
          size: pendingSize,
          duration: pendingDur,
          startTime: curTime,
        });
        curTime += pendingDur;
        totalSegmentBytes += pendingSize;
        pendingSize = 0;
      }
    }
  }

  if (!mediaUrl || initSize <= 0 || segments.length === 0) {
    throw new Error('プレイリスト情報の解析に失敗しました。');
  }
  return { mediaUrl, initOffset, initSize, segments, totalSegmentBytes };
}

export async function downloadMuxedMp4(opts: {
  videoPlaylistUrl: string;
  audioPlaylistUrl?: string;
  filename: string;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<void> {
  const { videoPlaylistUrl, audioPlaylistUrl, filename, signal, onProgress } = opts;
  onProgress?.({ phase: 'preparing', loadedBytes: 0, totalBytes: 0, percent: 0 });

  const vPl = await fetchParsedPlaylist(videoPlaylistUrl, signal);
  const aPl = audioPlaylistUrl ? await fetchParsedPlaylist(audioPlaylistUrl, signal) : null;

  const totalBytes = vPl.initSize + vPl.totalSegmentBytes + (aPl ? aPl.initSize + aPl.totalSegmentBytes : 0);
  if (totalBytes > MAX_BLOB_BYTES) {
    throw new Error('ファイルサイズが上限（256MB）を超えています。低画質を選択してください。');
  }

  let loadedBytes = 0;
  const report = (phase: DownloadProgress['phase']) => {
    const pct = totalBytes > 0 ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100)) : 0;
    onProgress?.({ phase, loadedBytes, totalBytes, percent: phase === 'done' ? 100 : pct });
  };
  const onChunk = (n: number) => {
    loadedBytes += n;
    report('downloading');
  };

  const vInit = await fetchRangeChunked(vPl.mediaUrl, vPl.initOffset, vPl.initOffset + vPl.initSize - 1, signal, onChunk);
  const aInit = aPl
    ? await fetchRangeChunked(aPl.mediaUrl, aPl.initOffset, aPl.initOffset + aPl.initSize - 1, signal, onChunk)
    : null;

  const outputParts: BlobPart[] = [];
  if (aInit) {
    outputParts.push(mergeFmp4Init(vInit, aInit) as BlobPart);
  } else {
    outputParts.push(vInit as BlobPart);
  }

  // Build chronological interleaved segment queue across video & audio
  const queue: Array<{ kind: 'video' | 'audio'; startTime: number; offset: number; size: number }> = [];
  for (const seg of vPl.segments) {
    queue.push({ kind: 'video', startTime: seg.startTime, offset: seg.offset, size: seg.size });
  }
  if (aPl) {
    for (const seg of aPl.segments) {
      queue.push({ kind: 'audio', startTime: seg.startTime, offset: seg.offset, size: seg.size });
    }
  }
  queue.sort((a, b) => a.startTime - b.startTime || (a.kind === 'video' ? -1 : 1));

  let seq = 1;
  for (const item of queue) {
    const url = item.kind === 'video' ? vPl.mediaUrl : aPl!.mediaUrl;
    const raw = await fetchRangeChunked(url, item.offset, item.offset + item.size - 1, signal, onChunk);
    if (aInit) {
      const trackId = item.kind === 'video' ? 1 : 2;
      outputParts.push(patchFmp4Fragment(raw, trackId, seq++) as BlobPart);
    } else {
      outputParts.push(raw as BlobPart);
    }
  }

  report('muxing');
  const blob = new Blob(outputParts, { type: 'video/mp4' });
  triggerBlobDownload(blob, filename);
  onProgress?.({ phase: 'done', loadedBytes: totalBytes, totalBytes, percent: 100 });
}

export async function downloadAudioM4a(opts: {
  audioPlaylistUrl: string;
  filename: string;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<void> {
  const { audioPlaylistUrl, filename, signal, onProgress } = opts;
  onProgress?.({ phase: 'preparing', loadedBytes: 0, totalBytes: 0, percent: 0 });

  const aPl = await fetchParsedPlaylist(audioPlaylistUrl, signal);
  const totalBytes = aPl.initSize + aPl.totalSegmentBytes;
  if (totalBytes > MAX_BLOB_BYTES) {
    throw new Error('音声ファイルサイズが上限（256MB）を超えています。');
  }

  let loadedBytes = 0;
  const onChunk = (n: number) => {
    loadedBytes += n;
    const pct = totalBytes > 0 ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100)) : 0;
    onProgress?.({ phase: 'downloading', loadedBytes, totalBytes, percent: pct });
  };

  const parts: BlobPart[] = [];
  const init = await fetchRangeChunked(
    aPl.mediaUrl,
    aPl.initOffset,
    aPl.initOffset + aPl.initSize - 1,
    signal,
    onChunk,
  );
  parts.push(init as BlobPart);

  for (const seg of aPl.segments) {
    const raw = await fetchRangeChunked(
      aPl.mediaUrl,
      seg.offset,
      seg.offset + seg.size - 1,
      signal,
      onChunk,
    );
    parts.push(raw as BlobPart);
  }

  const blob = new Blob(parts, { type: 'audio/mp4' });
  triggerBlobDownload(blob, filename);
  onProgress?.({ phase: 'done', loadedBytes: totalBytes, totalBytes, percent: 100 });
}
