/**
 * bilibili HLS Player - Google Apps Script Backend（GAS単体で完全動作）
 *
 * デフォルト（BACKEND_URL = ''）のまま GAS 単体で以下すべて動作します：
 *   ・ホーム / 人気 / カテゴリランキング / 急上昇ワード
 *   ・検索（並び替え / 時間フィルター / ページ送り）
 *   ・動画詳細 / 関連動画 / タグ / 複数パート(P)
 *   ・弾幕（XML解析）/ コメント（人気順・新着順）
 *   ・画像プロキシ（Base64 WebP 遅延バッチ読込）
 *   ・HLS v7 fMP4 プレイリスト生成（sidx解析）＋ Range セグメント配信（UrlFetchApp）
 *   ・音声ストリーム切替 / 音声のみ再生
 *   ・ffmpeg不要の動画（MP4）・互換MP4・音声（M4A）プロキシ経由ダウンロード
 *
 * 【任意】Render / Vercel にデプロイしたバックエンドURLを指定した場合のみ、そちらへ転送します。
 */
var BACKEND_URL = '';

var DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var BVID_RE = /^BV[0-9A-Za-z]{10}$/;
var AID_RE = /^av(\d{1,12})$/i;
var NUMERIC_ID_RE = /^\d{1,16}$/;
var FORMAT_ID_RE = /^[0-9A-Za-z_-]{1,20}$/;
var JOB_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
var ALLOWED_RIDS = [0, 1, 3, 4, 5, 36, 119, 129, 155, 160, 181, 188, 211, 217, 223, 234];
var ALLOWED_SEARCH_ORDERS = ['totalrank', 'click', 'pubdate', 'dm', 'stow'];
var ALLOWED_DURATIONS = [0, 1, 2, 3, 4];
var ALLOWED_IMAGE_HOSTS = ['.hdslb.com', '.biliimg.com', '.bilibili.com'];
var ALLOWED_MEDIA_HOST_SUFFIXES = [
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

var MAX_RANGE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap per RPC call

function doGet() {
  var safeUrl = BACKEND_URL ? String(BACKEND_URL).replace(/\/+$/, '') : '';
  var rawHtml = HtmlService.createHtmlOutputFromFile('index').getContent();
  var html = rawHtml.replace('__GAS_BACKEND_URL__', safeUrl.replace(/["'\\]/g, ''));
  return HtmlService.createHtmlOutput(html)
    .setTitle('bilibili HLS Player — 検索・弾幕・yt-dlp HLS抽出')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ---------- Validation & Helpers ----------

function isPrivateHost_(hostname) {
  var low = String(hostname || '').toLowerCase();
  if (
    low === 'localhost' ||
    low.slice(-6) === '.local' ||
    low === 'metadata.google.internal'
  ) {
    return true;
  }
  if (/^(127|10|0)\./.test(low)) return true;
  if (/^169\.254\./.test(low)) return true;
  if (/^192\.168\./.test(low)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(low)) return true;
  return false;
}

function getHostname_(urlStr) {
  var m = String(urlStr || '').match(/^https?:\/\/([^\/:?#]+)/i);
  return m ? m[1].toLowerCase() : '';
}

function isAllowedHost_(urlStr, suffixes) {
  if (!/^https:\/\//i.test(String(urlStr || ''))) return false;
  var host = getHostname_(urlStr);
  if (!host || isPrivateHost_(host)) return false;
  for (var i = 0; i < suffixes.length; i++) {
    var s = suffixes[i];
    if (host === s.slice(1) || host.slice(-s.length) === s) return true;
  }
  return false;
}

function parseVideoId_(input) {
  var trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (BVID_RE.test(trimmed)) {
    return { type: 'bvid', value: trimmed, url: 'https://www.bilibili.com/video/' + trimmed };
  }
  var aidM = trimmed.match(AID_RE);
  if (aidM) {
    var val = 'av' + aidM[1];
    return { type: 'aid', value: val, url: 'https://www.bilibili.com/video/' + val };
  }
  var urlM = trimmed.match(
    /^https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]{10}|av\d{1,12})/i,
  );
  if (urlM) {
    var id = urlM[1];
    if (BVID_RE.test(id)) {
      return { type: 'bvid', value: id, url: 'https://www.bilibili.com/video/' + id };
    }
    if (AID_RE.test(id)) {
      var av = id.toLowerCase();
      return { type: 'aid', value: av, url: 'https://www.bilibili.com/video/' + av };
    }
  }
  return null;
}

function stripHtml_(str) {
  return String(str || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function parseDuration_(dur) {
  if (typeof dur === 'number' && isFinite(dur)) {
    var total = Math.max(0, Math.floor(dur));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var text =
      h > 0
        ? h + ':' + ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2)
        : ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
    return { seconds: total, text: text };
  }
  var parts = String(dur || '0:00')
    .trim()
    .split(':')
    .map(function (n) {
      return parseInt(n, 10) || 0;
    });
  if (parts.length === 3) {
    return parseDuration_(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  }
  if (parts.length === 2) {
    return parseDuration_(parts[0] * 60 + parts[1]);
  }
  return parseDuration_(parts[0] || 0);
}

function normalizePic_(pic) {
  if (!pic) return '';
  var s = String(pic);
  if (s.indexOf('//') === 0) return 'https:' + s;
  if (s.indexOf('http://') === 0) return 'https://' + s.slice(7);
  return s;
}

function proxyImageUrl_(pic) {
  var n = normalizePic_(pic);
  return n ? '/api/image?url=' + encodeURIComponent(n) : '';
}

var MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
var ALLOWED_THUMB_SPECS = [
  '96w_96h_1c.webp',
  '480w_270h_1c.webp',
  '800w_450h_1c.webp',
  '960w_540h_1c.webp',
];

function extractRawPicUrl_(pic) {
  var s = String(pic || '');
  if (!s || s.indexOf('data:') === 0) return '';
  if (s.indexOf('/api/image?url=') === 0) {
    try {
      return normalizePic_(decodeURIComponent(s.slice('/api/image?url='.length).split('&')[0]));
    } catch (e) {
      return '';
    }
  }
  return normalizePic_(s);
}

function withThumbSuffix_(normalized, spec) {
  if (!spec || !normalized) return normalized;
  var host = getHostname_(normalized);
  if (
    host &&
    host.slice(-10) === '.hdslb.com' &&
    normalized.indexOf('@') === -1 &&
    normalized.indexOf('?') === -1
  ) {
    return normalized + '@' + spec;
  }
  return normalized;
}

function fetchBatchImagesBase64_(urlList) {
  var result = {};
  var reqs = [];
  var keys = [];
  for (var i = 0; i < urlList.length; i++) {
    var u = urlList[i];
    if (!u || result[u] !== undefined) continue;
    if (!isAllowedHost_(u, ALLOWED_IMAGE_HOSTS)) continue;
    result[u] = '';
    keys.push(u);
    reqs.push({
      url: u,
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' },
      muteHttpExceptions: true,
    });
  }
  var BATCH = 20;
  for (var b = 0; b < reqs.length; b += BATCH) {
    var sliceReqs = reqs.slice(b, b + BATCH);
    var sliceKeys = keys.slice(b, b + BATCH);
    try {
      var resps = UrlFetchApp.fetchAll(sliceReqs);
      for (var j = 0; j < resps.length; j++) {
        try {
          var r = resps[j];
          if (r.getResponseCode() !== 200) continue;
          var blob = r.getBlob();
          var ct = String(blob.getContentType() || 'image/webp').split(';')[0].trim().toLowerCase();
          if (ct.indexOf('image/') !== 0) continue;
          var bytes = blob.getBytes();
          if (!bytes || bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) continue;
          result[sliceKeys[j]] = 'data:' + ct + ';base64,' + Utilities.base64Encode(bytes);
        } catch (e) {}
      }
    } catch (e) {}
  }
  return result;
}

function inlineArchiveImages_(list, heroCount) {
  var urls = [];
  var mapped = [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    var rawPic = extractRawPicUrl_(item.pic);
    var spec = i < (heroCount || 0) ? '800w_450h_1c.webp' : '480w_270h_1c.webp';
    var picUrl = withThumbSuffix_(rawPic, spec);
    var rawFace = item.owner ? extractRawPicUrl_(item.owner.face) : '';
    var faceUrl = rawFace ? withThumbSuffix_(rawFace, '96w_96h_1c.webp') : '';
    if (picUrl) urls.push(picUrl);
    if (faceUrl) urls.push(faceUrl);
    mapped.push({ item: item, picUrl: picUrl, faceUrl: faceUrl });
  }
  var dataMap = fetchBatchImagesBase64_(urls);
  return mapped.map(function (m) {
    var it = m.item;
    if (m.picUrl && dataMap[m.picUrl]) it.pic = dataMap[m.picUrl];
    if (it.owner && m.faceUrl && dataMap[m.faceUrl]) it.owner.face = dataMap[m.faceUrl];
    return it;
  });
}

function getBiliCookie_(forceRefresh) {
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var cached = cache.get('bili_buvid_cookie');
    if (cached) return cached;
  }
  try {
    var res = UrlFetchApp.fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() === 200) {
      var json = JSON.parse(res.getContentText());
      var b3 = json && json.data && json.data.b_3;
      var b4 = json && json.data && json.data.b_4;
      if (b3 && b4) {
        var hdr = 'buvid3=' + b3 + '; buvid4=' + b4;
        cache.put('bili_buvid_cookie', hdr, 21600);
        return hdr;
      }
    }
  } catch (e) {}
  return '';
}

function fetchBiliJson_(url, referer, useCookie) {
  var headers = {
    'User-Agent': DEFAULT_UA,
    Referer: referer || 'https://www.bilibili.com/',
    Accept: 'application/json, text/plain, */*',
  };
  if (useCookie) {
    var c = getBiliCookie_(false);
    if (c) headers.Cookie = c;
  }
  var res = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true });
  var text = res.getContentText();
  if (useCookie && (res.getResponseCode() !== 200 || text.trim().charAt(0) === '<')) {
    var fresh = getBiliCookie_(true);
    if (fresh) {
      headers.Cookie = fresh;
      res = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true });
      text = res.getContentText();
    }
  }
  if (res.getResponseCode() !== 200) {
    throw new Error('Bilibili API HTTP ' + res.getResponseCode());
  }
  return JSON.parse(text);
}

function getHeaderCI_(headers, name) {
  if (!headers) return '';
  var target = name.toLowerCase();
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === target) return String(headers[keys[i]]);
  }
  return '';
}

function signedBytesToUint8_(bytes) {
  var u8 = new Uint8Array(bytes.length);
  for (var i = 0; i < bytes.length; i++) {
    u8[i] = bytes[i] & 0xff;
  }
  return u8;
}

function asciiAt_(u8, start, len) {
  var out = '';
  for (var i = 0; i < len; i++) out += String.fromCharCode(u8[start + i]);
  return out;
}

function normalizeArchive_(item) {
  var dur = parseDuration_(item.duration || 0);
  return {
    bvid: String(item.bvid || ''),
    aid: Number(item.aid || 0),
    cid: item.cid ? Number(item.cid) : undefined,
    title: stripHtml_(item.title || ''),
    pic: proxyImageUrl_(item.pic || ''),
    desc: stripHtml_(item.desc || ''),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.ctime || 0),
    tname: String(item.tname || item.tname_v2 || ''),
    owner: {
      mid: Number((item.owner && item.owner.mid) || 0),
      name: String((item.owner && item.owner.name) || ''),
      face: proxyImageUrl_((item.owner && item.owner.face) || ''),
    },
    stat: {
      view: Number((item.stat && item.stat.view) || 0),
      danmaku: Number((item.stat && item.stat.danmaku) || 0),
      like: Number((item.stat && item.stat.like) || 0),
      favorite: Number((item.stat && item.stat.favorite) || 0),
    },
  };
}

function normalizeSearch_(item) {
  var dur = parseDuration_(item.duration || 0);
  return {
    bvid: String(item.bvid || ''),
    aid: Number(item.aid || 0),
    title: stripHtml_(item.title || ''),
    pic: proxyImageUrl_(item.pic || ''),
    desc: stripHtml_(item.description || ''),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(item.pubdate || item.senddate || 0),
    tname: String(item.typename || ''),
    owner: {
      mid: Number(item.mid || 0),
      name: String(item.author || ''),
      face: proxyImageUrl_(item.upic || ''),
    },
    stat: {
      view: Number(item.play || 0),
      danmaku: Number(item.video_review != null ? item.video_review : item.danmaku || 0),
      like: Number(item.like || 0),
      favorite: Number(item.favorites || 0),
    },
  };
}

// ---------- Pure-JS ISO-BMFF (sidx) -> HLS v7 Generator ----------

function parseSidxBox_(u8, dv, sidxOffset, sidxSize) {
  if (sidxOffset + 16 > u8.length || sidxOffset + sidxSize > u8.length) return null;
  var pos = sidxOffset + 8; // skip size + 'sidx'
  var version = dv.getUint8(pos);
  pos += 4; // version + flags
  pos += 4; // reference_ID
  var timescale = dv.getUint32(pos, false);
  pos += 4;
  if (!timescale) return null;

  var firstOffset = 0;
  if (version === 0) {
    if (pos + 8 > u8.length) return null;
    pos += 4; // earliest_presentation_time
    firstOffset = dv.getUint32(pos, false);
    pos += 4;
  } else {
    if (pos + 16 > u8.length) return null;
    pos += 8; // earliest_presentation_time (64-bit)
    var hi = dv.getUint32(pos, false);
    var lo = dv.getUint32(pos + 4, false);
    firstOffset = hi * 4294967296 + lo;
    pos += 8;
  }

  if (pos + 4 > u8.length) return null;
  pos += 2; // reserved
  var refCount = dv.getUint16(pos, false);
  pos += 2;
  if (refCount === 0 || pos + refCount * 12 > sidxOffset + sidxSize) return null;

  var dataOffset = sidxOffset + sidxSize + firstOffset;
  var segments = [];
  for (var i = 0; i < refCount; i++) {
    var ref = dv.getUint32(pos, false);
    pos += 4;
    var size = ref & 0x7fffffff;
    var subDur = dv.getUint32(pos, false);
    pos += 4;
    pos += 4; // SAP flags
    if (size <= 0) return null;
    segments.push({ offset: dataOffset, size: size, duration: subDur / timescale });
    dataOffset += size;
  }
  return segments;
}

function fetchFmp4Index_(url, segmentBase) {
  if (!isAllowedHost_(url, ALLOWED_MEDIA_HOST_SUFFIXES)) return null;
  var probeRanges = [];
  if (segmentBase && segmentBase.index_range) {
    var m = String(segmentBase.index_range).match(/^(\d+)-(\d+)$/);
    if (m) {
      var end = Number(m[2]);
      if (isFinite(end) && end > 0 && end < 512 * 1024) probeRanges.push(end);
    }
  }
  probeRanges.push(65535, 262143);

  for (var p = 0; p < probeRanges.length; p++) {
    var res = UrlFetchApp.fetch(url, {
      headers: {
        'User-Agent': DEFAULT_UA,
        Referer: 'https://www.bilibili.com/',
        Range: 'bytes=0-' + probeRanges[p],
      },
      muteHttpExceptions: true,
    });
    var code = res.getResponseCode();
    if (code !== 200 && code !== 206) return null;

    var headers = res.getHeaders();
    var contentRange = getHeaderCI_(headers, 'Content-Range');
    var totalM = contentRange.match(/\/(\d+)$/);
    var totalSize = totalM
      ? Number(totalM[1])
      : Number(getHeaderCI_(headers, 'Content-Length') || 0);

    var signed = res.getContent();
    var u8 = signedBytesToUint8_(signed);
    var dv = new DataView(u8.buffer);

    var off = 0;
    var initEnd = 0;
    var needMore = false;
    while (off + 8 <= u8.length) {
      var size = dv.getUint32(off, false);
      var type = asciiAt_(u8, off + 4, 4);
      if (size === 0 || size === 1) break;
      if (type === 'moov') {
        if (off + size > u8.length) {
          needMore = true;
          break;
        }
        initEnd = off + size;
      } else if (type === 'sidx') {
        if (off + size > u8.length) {
          needMore = true;
          break;
        }
        var segments = parseSidxBox_(u8, dv, off, size);
        if (!segments || initEnd <= 0) return null;
        var maxDur = 1;
        for (var k = 0; k < segments.length; k++) {
          if (segments[k].duration > maxDur) maxDur = segments[k].duration;
        }
        var initSigned = signed.slice(0, initEnd);
        return {
          totalSize: totalSize,
          initEnd: initEnd,
          targetDuration: Math.ceil(maxDur),
          segments: segments,
          initBase64: Utilities.base64Encode(initSigned),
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

function buildFmp4MediaPlaylist_(mediaUri, index) {
  var lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:' + index.targetDuration,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-MAP:URI="' + mediaUri + '",BYTERANGE="' + index.initEnd + '@0"',
  ];
  for (var i = 0; i < index.segments.length; i++) {
    var seg = index.segments[i];
    lines.push('#EXTINF:' + seg.duration.toFixed(6) + ',');
    lines.push('#EXT-X-BYTERANGE:' + seg.size + '@' + seg.offset);
    lines.push(mediaUri);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function buildFmp4MasterPlaylist_(video, audio, videoUri, audioUri) {
  var codecs = [];
  if (video.vcodec && video.vcodec !== 'none') codecs.push(video.vcodec);
  if (audio && audio.acodec && audio.acodec !== 'none') codecs.push(audio.acodec);
  var bw = Math.round(((video.vbr || video.tbr || 1200) + ((audio && (audio.abr || audio.tbr)) || 128)) * 1000);
  var res = video.width && video.height ? ',RESOLUTION=' + video.width + 'x' + video.height : '';
  var fps = video.fps ? ',FRAME-RATE=' + Number(video.fps).toFixed(3) : '';
  var lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  if (audio) {
    lines.push(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="' +
        audioUri +
        '"',
    );
  }
  lines.push(
    '#EXT-X-STREAM-INF:BANDWIDTH=' +
      bw +
      res +
      fps +
      ',CODECS="' +
      codecs.join(',') +
      '"' +
      (audio ? ',AUDIO="audio"' : ''),
  );
  lines.push(videoUri);
  return lines.join('\n') + '\n';
}

// ---------- Public RPC Handlers (invoked via google.script.run) ----------

function apiHealth() {
  return {
    ok: true,
    ytdlpAvailable: false,
    ffmpegAvailable: false,
    defaultEngine: 'pure-hls',
    runtime: 'gas',
    backendConfigured: Boolean(BACKEND_URL),
  };
}

function apiHotwords() {
  try {
    var json = fetchBiliJson_('https://s.search.bilibili.com/main/hotword');
    var list = Array.isArray(json.list)
      ? json.list.slice(0, 10).map(function (item) {
          return {
            keyword: String(item.keyword || item.show_name || ''),
            showName: String(item.show_name || item.keyword || ''),
          };
        })
      : [];
    return { list: list };
  } catch (e) {
    return { list: [] };
  }
}

function apiPopular(pn, ps) {
  var page = Math.min(20, Math.max(1, parseInt(pn, 10) || 1));
  var size = Math.min(40, Math.max(1, parseInt(ps, 10) || 20));
  var json = fetchBiliJson_(
    'https://api.bilibili.com/x/web-interface/popular?pn=' + page + '&ps=' + size,
  );
  var raw = json && json.data && Array.isArray(json.data.list) ? json.data.list : [];
  return {
    list: raw.map(normalizeArchive_),
    noMore: Boolean(json && json.data && json.data.no_more),
  };
}

function apiRanking(rid) {
  var n = parseInt(rid, 10);
  var safeRid = ALLOWED_RIDS.indexOf(n) !== -1 ? n : 0;
  var json = fetchBiliJson_(
    'https://api.bilibili.com/x/web-interface/ranking/v2?rid=' + safeRid + '&type=all',
  );
  var raw = json && json.data && Array.isArray(json.data.list) ? json.data.list : [];
  return { list: raw.slice(0, 40).map(normalizeArchive_), rid: safeRid };
}

function apiSearch(keyword, page, order, duration) {
  var kw = String(keyword || '').trim().slice(0, 100);
  if (!kw) return { error: '検索キーワードを入力してください。', status: 400 };
  var pg = Math.min(50, Math.max(1, parseInt(page, 10) || 1));
  var ord =
    ALLOWED_SEARCH_ORDERS.indexOf(String(order || 'totalrank')) !== -1
      ? String(order)
      : 'totalrank';
  var d = parseInt(duration, 10);
  var dur = ALLOWED_DURATIONS.indexOf(d) !== -1 ? d : 0;

  var url =
    'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' +
    encodeURIComponent(kw) +
    '&page=' +
    pg +
    '&order=' +
    encodeURIComponent(ord) +
    '&duration=' +
    dur;

  var json = fetchBiliJson_(url, 'https://search.bilibili.com/', true);
  if (json.code !== 0) {
    return { error: json.message || '検索に失敗しました。', status: 502 };
  }
  var raw = json.data && Array.isArray(json.data.result) ? json.data.result : [];
  var results = raw
    .filter(function (item) {
      return item.bvid && BVID_RE.test(item.bvid);
    })
    .map(normalizeSearch_);

  return {
    keyword: kw,
    page: Number((json.data && json.data.page) || pg),
    pageSize: Number((json.data && json.data.pagesize) || 20),
    numResults: Number((json.data && json.data.numResults) || results.length),
    numPages: Math.min(50, Number((json.data && json.data.numPages) || 1)),
    results: results,
  };
}

function apiVideo(id) {
  var idInfo = parseVideoId_(id);
  if (!idInfo) {
    return { error: '無効な動画IDです（BV番号またはav番号を指定してください）。', status: 400 };
  }
  var q =
    idInfo.type === 'bvid'
      ? 'bvid=' + encodeURIComponent(idInfo.value)
      : 'aid=' + encodeURIComponent(idInfo.value.slice(2));

  var viewJson = null;
  try {
    viewJson = fetchBiliJson_(
      'https://api.bilibili.com/x/web-interface/wbi/view?' + q,
      'https://www.bilibili.com/',
      true,
    );
  } catch (e) {
    viewJson = fetchBiliJson_(
      'https://api.bilibili.com/x/web-interface/view?' + q,
      'https://www.bilibili.com/',
      true,
    );
  }
  if (!viewJson || viewJson.code !== 0 || !viewJson.data) {
    return { error: '動画情報が見つかりませんでした。', status: 404 };
  }

  var related = [];
  try {
    var relJson = fetchBiliJson_(
      'https://api.bilibili.com/x/web-interface/archive/related?' + q,
      'https://www.bilibili.com/',
      true,
    );
    if (relJson && Array.isArray(relJson.data)) {
      related = relJson.data.slice(0, 20).map(normalizeArchive_);
    }
  } catch (e) {}

  var tags = [];
  try {
    var tagJson = fetchBiliJson_(
      'https://api.bilibili.com/x/tag/archive/tags?' + q,
      'https://www.bilibili.com/',
      true,
    );
    if (tagJson && Array.isArray(tagJson.data)) {
      tags = tagJson.data
        .map(function (t) {
          return String(t.tag_name || '');
        })
        .filter(Boolean)
        .slice(0, 15);
    }
  } catch (e) {}

  var d = viewJson.data;
  var dur = parseDuration_(d.duration || 0);
  var pages = Array.isArray(d.pages)
    ? d.pages.map(function (p) {
        return {
          cid: Number(p.cid),
          page: Number(p.page),
          part: String(p.part || 'P' + p.page),
          duration: Number(p.duration || 0),
        };
      })
    : [{ cid: Number(d.cid), page: 1, part: 'P1', duration: dur.seconds }];

  // Cache cid per page for faster playback start
  var cache = CacheService.getScriptCache();
  var bvidVal = String(d.bvid || idInfo.value);
  pages.forEach(function (ep) {
    if (ep.cid > 0) {
      try {
        cache.put('cid_' + bvidVal + '_p' + ep.page, String(ep.cid), 1800);
      } catch (e) {}
    }
  });

  return {
    bvid: bvidVal,
    aid: Number(d.aid || 0),
    cid: Number(d.cid || (pages[0] && pages[0].cid) || 0),
    title: stripHtml_(d.title || ''),
    pic: proxyImageUrl_(d.pic || ''),
    desc: String(d.desc || ''),
    duration: dur.seconds,
    durationText: dur.text,
    pubdate: Number(d.pubdate || d.ctime || 0),
    tname: String(d.tname || d.tname_v2 || ''),
    copyright: Number(d.copyright || 1),
    owner: {
      mid: Number((d.owner && d.owner.mid) || 0),
      name: String((d.owner && d.owner.name) || ''),
      face: proxyImageUrl_((d.owner && d.owner.face) || ''),
    },
    stat: {
      view: Number((d.stat && d.stat.view) || 0),
      danmaku: Number((d.stat && d.stat.danmaku) || 0),
      reply: Number((d.stat && d.stat.reply) || 0),
      favorite: Number((d.stat && d.stat.favorite) || 0),
      coin: Number((d.stat && d.stat.coin) || 0),
      share: Number((d.stat && d.stat.share) || 0),
      like: Number((d.stat && d.stat.like) || 0),
    },
    pages: pages,
    tags: tags,
    related: related,
  };
}

function apiDanmaku(cid) {
  var c = String(cid || '').trim();
  if (!NUMERIC_ID_RE.test(c)) return { list: [] };
  try {
    var res = UrlFetchApp.fetch('https://api.bilibili.com/x/v1/dm/list.so?oid=' + c, {
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) return { list: [] };
    var xml = res.getContentText('UTF-8');
    if (xml.indexOf('<d ') === -1) {
      try {
        xml = Utilities.ungzip(res.getBlob()).getDataAsString('UTF-8');
      } catch (e) {}
    }
    var items = [];
    var re = /<d p="([^"]+)">([^<]*)<\/d>/g;
    var m;
    while ((m = re.exec(xml)) !== null && items.length < 1500) {
      var attrs = m[1].split(',');
      var time = parseFloat(attrs[0]);
      var rawMode = parseInt(attrs[1], 10);
      var size = parseInt(attrs[2], 10) || 25;
      var colorInt = parseInt(attrs[3], 10);
      var timestamp = parseInt(attrs[4], 10) || 0;
      var dmid = attrs[7] || String(items.length);
      var text = stripHtml_(m[2]).trim();
      if (!text || !isFinite(time)) continue;
      var mode = rawMode === 4 ? 4 : rawMode === 5 ? 5 : 1;
      var hex = isFinite(colorInt)
        ? '#' + ('000000' + (colorInt & 0xffffff).toString(16)).slice(-6)
        : '#ffffff';
      items.push({
        id: dmid,
        time: time,
        mode: mode,
        size: size,
        color: hex,
        timestamp: timestamp,
        text: text,
      });
    }
    items.sort(function (a, b) {
      return a.time - b.time;
    });
    return { list: items };
  } catch (e) {
    return { list: [] };
  }
}

function apiReplies(aid, sort, pn) {
  var a = String(aid || '').trim();
  if (!NUMERIC_ID_RE.test(a)) return { total: 0, page: 1, list: [] };
  var s = String(sort || '2') === '0' ? '0' : '2';
  var pg = Math.min(20, Math.max(1, parseInt(pn, 10) || 1));
  try {
    var json = fetchBiliJson_(
      'https://api.bilibili.com/x/v2/reply?type=1&oid=' + a + '&sort=' + s + '&ps=20&pn=' + pg,
      'https://www.bilibili.com/',
      true,
    );
    var raw = json.data && Array.isArray(json.data.replies) ? json.data.replies : [];
    var list = raw.map(function (r) {
      return {
        rpid: Number(r.rpid || 0),
        member: {
          mid: Number((r.member && r.member.mid) || 0),
          uname: String((r.member && r.member.uname) || ''),
          avatar: proxyImageUrl_((r.member && r.member.avatar) || ''),
          level: Number((r.member && r.member.level_info && r.member.level_info.current_level) || 0),
        },
        message: String((r.content && r.content.message) || ''),
        like: Number(r.like || 0),
        ctime: Number(r.ctime || 0),
        rcount: Number(r.rcount || 0),
        replies: Array.isArray(r.replies)
          ? r.replies.slice(0, 3).map(function (sub) {
              return {
                rpid: Number(sub.rpid || 0),
                uname: String((sub.member && sub.member.uname) || ''),
                message: String((sub.content && sub.content.message) || ''),
                like: Number(sub.like || 0),
                ctime: Number(sub.ctime || 0),
              };
            })
          : [],
      };
    });
    return {
      total: Number((json.data && json.data.page && json.data.page.count) || list.length),
      page: pg,
      list: list,
    };
  } catch (e) {
    return { total: 0, page: pg, list: [] };
  }
}

function apiImagesBatch(items) {
  var list = Array.isArray(items) ? items.slice(0, 40) : [];
  if (list.length === 0) return { map: {} };
  var urls = [];
  var pairs = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var entry = list[i];
    var key = typeof entry === 'string' ? entry : String((entry && entry.url) || '');
    if (!key || seen[key]) continue;
    var rawSpec =
      typeof entry === 'object' && entry && entry.spec ? String(entry.spec) : '480w_270h_1c.webp';
    var spec = ALLOWED_THUMB_SPECS.indexOf(rawSpec) !== -1 ? rawSpec : '480w_270h_1c.webp';
    var raw = extractRawPicUrl_(key);
    if (!raw || !isAllowedHost_(raw, ALLOWED_IMAGE_HOSTS)) continue;
    var sized = withThumbSuffix_(raw, spec);
    seen[key] = true;
    urls.push(sized);
    pairs.push({ key: key, sized: sized });
  }
  var dataMap = fetchBatchImagesBase64_(urls);
  var out = {};
  for (var j = 0; j < pairs.length; j++) {
    var uri = dataMap[pairs[j].sized];
    if (uri) out[pairs[j].key] = uri;
  }
  return { map: out };
}

function apiImage(url) {
  var raw = String(url || '').trim();
  if (raw.indexOf('//') === 0) raw = 'https:' + raw;
  if (raw.indexOf('http://') === 0) raw = 'https://' + raw.slice(7);
  if (!isAllowedHost_(raw, ALLOWED_IMAGE_HOSTS)) return null;
  var sized = withThumbSuffix_(raw, '480w_270h_1c.webp');
  try {
    var res = UrlFetchApp.fetch(sized, {
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200 && sized !== raw) {
      res = UrlFetchApp.fetch(raw, {
        headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' },
        muteHttpExceptions: true,
      });
    }
    if (res.getResponseCode() !== 200) return null;
    var blob = res.getBlob();
    var ct = String(blob.getContentType() || 'image/webp').split(';')[0].trim().toLowerCase();
    if (ct.indexOf('image/') !== 0) return null;
    var bytes = blob.getBytes();
    if (!bytes || bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) return null;
    return 'data:' + ct + ';base64,' + Utilities.base64Encode(bytes);
  } catch (e) {
    return null;
  }
}

function extractDashFormats_(idInfo, page, knownCid) {
  var q =
    idInfo.type === 'bvid'
      ? 'bvid=' + encodeURIComponent(idInfo.value)
      : 'aid=' + encodeURIComponent(idInfo.value.slice(2));
  var cid = knownCid && Number(knownCid) > 0 ? Math.floor(Number(knownCid)) : 0;
  var title = idInfo.value;
  var duration = 0;
  var uploader = '';
  var thumbnail = '';

  if (!cid) {
    var cachedCid = CacheService.getScriptCache().get('cid_' + idInfo.value + '_p' + page);
    if (cachedCid) cid = Number(cachedCid) || 0;
  }

  if (!cid) {
    var vj = fetchBiliJson_(
      'https://api.bilibili.com/x/web-interface/wbi/view?' + q,
      'https://www.bilibili.com/',
      true,
    );
    if (!vj || vj.code !== 0 || !vj.data) return null;
    var d = vj.data;
    var pages = Array.isArray(d.pages) ? d.pages : [];
    var ep =
      pages.filter(function (p) {
        return Number(p.page) === page;
      })[0] || pages[0];
    cid = Number((ep && ep.cid) || d.cid || 0);
    duration = Number((ep && ep.duration) || d.duration || 0);
    title = stripHtml_(d.title || idInfo.value);
    uploader = String((d.owner && d.owner.name) || '');
    thumbnail = proxyImageUrl_(d.pic || '');
    if (cid > 0) {
      try {
        CacheService.getScriptCache().put('cid_' + idInfo.value + '_p' + page, String(cid), 1800);
      } catch (e) {}
    }
  }
  if (!cid) return null;

  var pj = fetchBiliJson_(
    'https://api.bilibili.com/x/player/wbi/playurl?' +
      q +
      '&cid=' +
      cid +
      '&qn=80&fnval=4048&fnver=0&fourk=0',
    'https://www.bilibili.com/',
    true,
  );
  var dash = pj && pj.data && pj.data.dash;
  if (!dash || !Array.isArray(dash.video) || dash.video.length === 0) return null;
  if (!duration && dash.duration) duration = Number(dash.duration);

  var cleanFormats = [];
  var rawAudio = [];
  var rawVideo = [];
  var videoQualitiesMap = {};
  var bestAudio = null;
  var bestAudioRaw = null;

  (Array.isArray(dash.audio) ? dash.audio : []).forEach(function (a) {
    var url = a.baseUrl || a.base_url;
    if (!url || !isAllowedHost_(url, ALLOWED_MEDIA_HOST_SUFFIXES)) return;
    var abr = a.bandwidth ? Math.round((a.bandwidth / 1000) * 10) / 10 : null;
    var clean = {
      formatId: String(a.id),
      ext: 'm4a',
      protocol: 'https',
      width: null,
      height: null,
      fps: null,
      vcodec: 'none',
      acodec: String(a.codecs || 'mp4a.40.2'),
      tbr: abr,
      vbr: null,
      abr: abr,
      filesize: duration && a.bandwidth ? Math.round((duration * a.bandwidth) / 8) : null,
      formatNote: 'audio only',
      isVideoOnly: false,
      isAudioOnly: true,
      isMuxed: false,
      isHlsCompatible: true,
    };
    cleanFormats.push(clean);
    var rec = { clean: clean, url: url, segmentBase: a.segment_base || a.SegmentBase };
    rawAudio.push(rec);
    if (!bestAudio || (clean.abr || 0) > (bestAudio.abr || 0)) {
      bestAudio = clean;
      bestAudioRaw = rec;
    }
  });

  dash.video.forEach(function (v) {
    var url = v.baseUrl || v.base_url;
    if (!url || !isAllowedHost_(url, ALLOWED_MEDIA_HOST_SUFFIXES)) return;
    var vbr = v.bandwidth ? Math.round((v.bandwidth / 1000) * 10) / 10 : null;
    var vc = String(v.codecs || 'avc1');
    var hlsOk = vc.toLowerCase().indexOf('avc1') === 0 || vc.toLowerCase().indexOf('h264') === 0;
    var clean = {
      formatId: String(v.id),
      ext: 'mp4',
      protocol: 'https',
      width: v.width || null,
      height: v.height || null,
      fps: parseFloat(v.frameRate || v.frame_rate || '') || null,
      vcodec: vc,
      acodec: 'none',
      tbr: vbr,
      vbr: vbr,
      abr: null,
      filesize: duration && v.bandwidth ? Math.round((duration * v.bandwidth) / 8) : null,
      formatNote: v.height ? v.height + 'p' : '',
      isVideoOnly: true,
      isAudioOnly: false,
      isMuxed: false,
      isHlsCompatible: hlsOk,
    };
    cleanFormats.push(clean);
    rawVideo.push({ clean: clean, url: url, segmentBase: v.segment_base || v.SegmentBase });
    if (clean.height) {
      var prev = videoQualitiesMap[clean.height];
      var score = (hlsOk ? 100000 : 0) + (vbr || 0);
      var prevScore = prev ? (prev.isHlsCompatible ? 100000 : 0) + (prev.vbr || 0) : -1;
      if (score > prevScore) videoQualitiesMap[clean.height] = clean;
    }
  });

  var videoQualities = Object.keys(videoQualitiesMap)
    .map(function (k) {
      return videoQualitiesMap[k];
    })
    .sort(function (a, b) {
      return (b.height || 0) - (a.height || 0);
    });

  var audioQualities = rawAudio
    .map(function (r) {
      return r.clean;
    })
    .sort(function (a, b) {
      return (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0);
    });

  return {
    bvid: idInfo.value,
    cid: cid,
    page: page,
    title: title,
    duration: duration,
    uploader: uploader,
    thumbnail: thumbnail,
    isNativeHls: false,
    formats: cleanFormats,
    videoQualities: videoQualities,
    audioQualities: audioQualities,
    bestAudio: bestAudio,
    _bestAudioRaw: bestAudioRaw,
    _rawAudio: rawAudio,
    _rawVideo: rawVideo,
    ytdlpCommand:
      'yt-dlp -f "bestvideo[vcodec^=avc1]+bestaudio/best" --hls-prefer-ffmpeg "' +
      idInfo.url +
      (page > 1 ? '?p=' + page : '') +
      '"',
  };
}

function apiYtDlpFormats(id, p) {
  var idInfo = parseVideoId_(id);
  if (!idInfo) {
    return { error: '無効な動画IDです（BV番号 / av番号 / bilibili動画URL）。', status: 400 };
  }
  var page = Math.min(500, Math.max(1, parseInt(p, 10) || 1));
  var data = extractDashFormats_(idInfo, page, 0);
  if (!data) return { error: 'フォーマット情報の取得に失敗しました。', status: 502 };
  delete data._rawVideo;
  delete data._rawAudio;
  delete data._bestAudioRaw;
  return data;
}

function apiHlsStart(body) {
  var idInfo = parseVideoId_(body && body.id);
  if (!idInfo) return { error: '無効な動画IDです。', status: 400 };
  var page = Math.min(500, Math.max(1, parseInt((body && body.p) || 1, 10) || 1));
  var reqFormatId =
    body && typeof body.formatId === 'string' && FORMAT_ID_RE.test(body.formatId)
      ? body.formatId
      : '';

  var reqAudioId =
    body && typeof body.audioFormatId === 'string' && FORMAT_ID_RE.test(body.audioFormatId)
      ? body.audioFormatId
      : '';
  var audioOnly = Boolean(body && body.audioOnly);

  var data = extractDashFormats_(idInfo, page, body && body.cid);
  if (!data || (data._rawVideo.length === 0 && (!audioOnly || data._rawAudio.length === 0))) {
    return { error: '再生可能な公開ストリームが見つかりませんでした。', status: 502 };
  }

  // Pick requested audio stream or best audio
  var audioRec = data._bestAudioRaw;
  if (reqAudioId && data._rawAudio && data._rawAudio.length > 0) {
    for (var ai = 0; ai < data._rawAudio.length; ai++) {
      if (data._rawAudio[ai].clean.formatId === reqAudioId) {
        audioRec = data._rawAudio[ai];
        break;
      }
    }
  }

  // Audio-only pure HLS v7 fast path in GAS standalone
  if (audioOnly && audioRec) {
    var onlyAudioIndex = fetchFmp4Index_(audioRec.url, audioRec.segmentBase);
    if (onlyAudioIndex) {
      var aJobId =
        idInfo.value +
        '_p' +
        page +
        '_a' +
        audioRec.clean.formatId +
        '_' +
        Math.random().toString(36).slice(2, 10);
      var onlyAudioM3u8 = buildFmp4MediaPlaylist_('/api/hls/' + aJobId + '/audio.m4a', onlyAudioIndex);
      var abw = Math.round(((audioRec.clean.abr || audioRec.clean.tbr) || 128) * 1000);
      var acodec =
        audioRec.clean.acodec && audioRec.clean.acodec !== 'none'
          ? audioRec.clean.acodec
          : 'mp4a.40.2';
      var onlyMasterM3u8 =
        [
          '#EXTM3U',
          '#EXT-X-VERSION:7',
          '#EXT-X-STREAM-INF:BANDWIDTH=' + abw + ',CODECS="' + acodec + '"',
          '/api/hls/' + aJobId + '/audio.m3u8',
        ].join('\n') + '\n';
      CacheService.getScriptCache().put(
        'hls_' + aJobId,
        JSON.stringify({
          videoUrl: '',
          videoTotal: 0,
          audioUrl: audioRec.url,
          audioTotal: onlyAudioIndex.totalSize,
        }),
        21600,
      );
      return {
        jobId: aJobId,
        bvid: idInfo.value,
        page: page,
        engine: 'pure-hls',
        extractor: 'fast-dash',
        ffmpegAvailable: false,
        status: 'ready',
        playlistUrl: '/api/hls/' + aJobId + '/playlist.m3u8',
        audioPlaylistUrl: '/api/hls/' + aJobId + '/audio.m3u8',
        downloadUrl: '/api/hls/download/' + aJobId,
        segmentsReady: onlyAudioIndex.segments.length,
        totalSegments: onlyAudioIndex.segments.length,
        duration: data.duration,
        selectedVideo: null,
        selectedAudio: audioRec.clean,
        videoQualities: data.videoQualities,
        audioQualities: data.audioQualities,
        audioOnly: true,
        allFormats: data.formats,
        ytdlpCommand: data.ytdlpCommand,
        _gasBundle: {
          masterM3u8: onlyMasterM3u8,
          videoM3u8: '',
          audioM3u8: onlyAudioM3u8,
          videoInitBase64: '',
          videoInitEnd: 0,
          videoTotal: 0,
          audioInitBase64: onlyAudioIndex.initBase64,
          audioInitEnd: onlyAudioIndex.initEnd,
          audioTotal: onlyAudioIndex.totalSize,
        },
      };
    }
  }

  // Pick requested format or best H.264 stream
  var selectedRec = null;
  if (reqFormatId) {
    for (var i = 0; i < data._rawVideo.length; i++) {
      if (data._rawVideo[i].clean.formatId === reqFormatId) {
        selectedRec = data._rawVideo[i];
        break;
      }
    }
  }
  if (!selectedRec) {
    var avc = data._rawVideo
      .filter(function (r) {
        return r.clean.isHlsCompatible;
      })
      .sort(function (a, b) {
        return (b.clean.height || 0) - (a.clean.height || 0) || (b.clean.vbr || 0) - (a.clean.vbr || 0);
      });
    selectedRec = avc[0] || data._rawVideo[0];
  }

  var videoIndex = fetchFmp4Index_(selectedRec.url, selectedRec.segmentBase);
  var audioIndex = audioRec ? fetchFmp4Index_(audioRec.url, audioRec.segmentBase) : null;

  var jobId =
    idInfo.value +
    '_p' +
    page +
    '_' +
    selectedRec.clean.formatId +
    '_' +
    Math.random().toString(36).slice(2, 10);

  if (videoIndex && (!audioRec || audioIndex)) {
    var videoM3u8 = buildFmp4MediaPlaylist_('/api/hls/' + jobId + '/video.mp4', videoIndex);
    var audioM3u8 =
      audioRec && audioIndex
        ? buildFmp4MediaPlaylist_('/api/hls/' + jobId + '/audio.m4a', audioIndex)
        : '';
    var masterM3u8 = buildFmp4MasterPlaylist_(
      selectedRec.clean,
      audioM3u8 ? audioRec.clean : null,
      '/api/hls/' + jobId + '/video.m3u8',
      '/api/hls/' + jobId + '/audio.m3u8',
    );

    // Store ONLY compact CDN URLs in CacheService (stays tiny, < 2 KB vs 100 KB limit!)
    var cachePayload = JSON.stringify({
      videoUrl: selectedRec.url,
      videoTotal: videoIndex.totalSize,
      audioUrl: audioRec ? audioRec.url : '',
      audioTotal: audioIndex ? audioIndex.totalSize : 0,
    });
    CacheService.getScriptCache().put('hls_' + jobId, cachePayload, 21600);

    return {
      jobId: jobId,
      bvid: idInfo.value,
      page: page,
      engine: 'pure-hls',
      extractor: 'fast-dash',
      ffmpegAvailable: false,
      status: 'ready',
      playlistUrl: '/api/hls/' + jobId + '/playlist.m3u8',
      videoPlaylistUrl: '/api/hls/' + jobId + '/video.m3u8',
      audioPlaylistUrl: audioM3u8 ? '/api/hls/' + jobId + '/audio.m3u8' : undefined,
      downloadUrl: '/api/hls/download/' + jobId,
      segmentsReady: videoIndex.segments.length,
      totalSegments: videoIndex.segments.length,
      duration: data.duration,
      selectedVideo: selectedRec.clean,
      selectedAudio: audioM3u8 ? audioRec.clean : null,
      videoQualities: data.videoQualities,
      audioQualities: data.audioQualities,
      audioOnly: false,
      allFormats: data.formats,
      ytdlpCommand: data.ytdlpCommand,
      // Pre-bundled for 0ms client-side XHR shim serving!
      _gasBundle: {
        masterM3u8: masterM3u8,
        videoM3u8: videoM3u8,
        audioM3u8: audioM3u8,
        videoInitBase64: videoIndex.initBase64,
        videoInitEnd: videoIndex.initEnd,
        videoTotal: videoIndex.totalSize,
        audioInitBase64: audioIndex ? audioIndex.initBase64 : '',
        audioInitEnd: audioIndex ? audioIndex.initEnd : 0,
        audioTotal: audioIndex ? audioIndex.totalSize : 0,
      },
    };
  }

  // Fallback: direct muxed MP4 URL via playurl fnval=1
  try {
    var q =
      idInfo.type === 'bvid'
        ? 'bvid=' + encodeURIComponent(idInfo.value)
        : 'aid=' + encodeURIComponent(idInfo.value.slice(2));
    var mp4Json = fetchBiliJson_(
      'https://api.bilibili.com/x/player/playurl?' +
        q +
        '&cid=' +
        data.cid +
        '&qn=80&fnval=1&platform=html5&high_quality=1',
      'https://www.bilibili.com/',
      true,
    );
    var durl0 = mp4Json && mp4Json.data && mp4Json.data.durl && mp4Json.data.durl[0];
    var mp4Url = durl0 && durl0.url;
    var mp4Size = durl0 && Number(durl0.size) > 0 ? Number(durl0.size) : 0;
    if (mp4Url && isAllowedHost_(mp4Url, ALLOWED_MEDIA_HOST_SUFFIXES)) {
      CacheService.getScriptCache().put(
        'hls_' + jobId,
        JSON.stringify({ videoUrl: mp4Url, videoTotal: mp4Size, audioUrl: '', audioTotal: 0 }),
        21600,
      );
      return {
        jobId: jobId,
        bvid: idInfo.value,
        page: page,
        engine: 'mp4-fallback',
        extractor: 'playurl-mp4',
        ffmpegAvailable: false,
        status: 'ready',
        playlistUrl: '',
        mediaUrl: '/api/hls/' + jobId + '/progressive.mp4',
        downloadUrl: '/api/hls/download/' + jobId,
        segmentsReady: 1,
        duration: data.duration,
        selectedVideo: selectedRec.clean,
        selectedAudio: null,
        videoQualities: data.videoQualities,
        audioQualities: [],
        audioOnly: false,
        allFormats: data.formats,
        ytdlpCommand: data.ytdlpCommand,
        _gasMp4Fallback: { totalSize: mp4Size },
      };
    }
  } catch (e) {}

  return { error: 'この動画はGAS単体で再生できるfMP4/MP4形式を取得できませんでした。', status: 502 };
}

function apiHlsRange(jobId, track, start, end) {
  if (!JOB_ID_RE.test(String(jobId || ''))) {
    return { error: 'Invalid jobId', status: 400 };
  }
  var t = String(track || '');
  if (t !== 'video' && t !== 'audio' && t !== 'progressive') {
    return { error: 'Invalid track', status: 400 };
  }
  var s = Math.max(0, Math.floor(Number(start) || 0));
  var e = Math.floor(Number(end));
  if (!isFinite(e) || e < s || e - s >= MAX_RANGE_BYTES) {
    return { error: 'Invalid range', status: 400 };
  }

  var rawCache = CacheService.getScriptCache().get('hls_' + jobId);
  if (!rawCache) {
    return { error: 'Stream expired', status: 404 };
  }
  var meta = JSON.parse(rawCache);
  var url = t === 'audio' ? meta.audioUrl : meta.videoUrl;
  if (!url || !isAllowedHost_(url, ALLOWED_MEDIA_HOST_SUFFIXES)) {
    return { error: 'Disallowed upstream URL', status: 403 };
  }

  var res = UrlFetchApp.fetch(url, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Referer: 'https://www.bilibili.com/',
      Range: 'bytes=' + s + '-' + e,
    },
    muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  if (code !== 200 && code !== 206) {
    return { error: 'Upstream HTTP ' + code, status: code };
  }

  var headers = res.getHeaders();
  var cr = getHeaderCI_(headers, 'Content-Range');
  var totalM = cr.match(/\/(\d+)$/);
  var cl = Number(getHeaderCI_(headers, 'Content-Length') || 0);
  var total = totalM
    ? Number(totalM[1])
    : code === 200 && cl > 0
      ? cl
      : t === 'audio'
        ? meta.audioTotal
        : meta.videoTotal;
  var bytes = res.getContent();

  var endByte = bytes.length > 0 ? s + bytes.length - 1 : s;
  return {
    ok: true,
    status: code,
    start: s,
    end: endByte,
    total: total || s + bytes.length,
    contentType: t === 'audio' ? 'audio/mp4' : 'video/mp4',
    base64: Utilities.base64Encode(bytes),
  };
}

function apiProgressiveDownloadInfo(id, p, knownCid) {
  var idInfo = parseVideoId_(id);
  if (!idInfo) {
    return { ok: false, error: '無効な動画IDです。', status: 400 };
  }
  var page = Math.min(500, Math.max(1, parseInt(p, 10) || 1));
  var q =
    idInfo.type === 'bvid'
      ? 'bvid=' + encodeURIComponent(idInfo.value)
      : 'aid=' + encodeURIComponent(idInfo.value.slice(2));
  var cid = knownCid && Number(knownCid) > 0 ? Math.floor(Number(knownCid)) : 0;
  var cache = CacheService.getScriptCache();
  if (!cid) {
    var cachedCid = cache.get('cid_' + idInfo.value + '_p' + page);
    if (cachedCid) cid = Number(cachedCid) || 0;
  }
  if (!cid) {
    try {
      var vj = fetchBiliJson_(
        'https://api.bilibili.com/x/web-interface/wbi/view?' + q,
        'https://www.bilibili.com/',
        true,
      );
      var pages = vj && vj.data && Array.isArray(vj.data.pages) ? vj.data.pages : [];
      var ep =
        pages.filter(function (x) {
          return Number(x.page) === page;
        })[0] || pages[0];
      cid = Number((ep && ep.cid) || (vj && vj.data && vj.data.cid) || 0);
      if (cid > 0) {
        try {
          cache.put('cid_' + idInfo.value + '_p' + page, String(cid), 1800);
        } catch (e) {}
      }
    } catch (e) {}
  }
  if (!cid) {
    return { ok: false, error: '互換MP4の情報を取得できませんでした。', status: 502 };
  }
  try {
    var mp4Json = fetchBiliJson_(
      'https://api.bilibili.com/x/player/playurl?' +
        q +
        '&cid=' +
        cid +
        '&qn=80&fnval=1&platform=html5&high_quality=1',
      'https://www.bilibili.com/',
      true,
    );
    var durl0 = mp4Json && mp4Json.data && mp4Json.data.durl && mp4Json.data.durl[0];
    var mp4Url = durl0 && durl0.url;
    var mp4Size = durl0 && Number(durl0.size) > 0 ? Number(durl0.size) : 0;
    if (!mp4Url || !isAllowedHost_(mp4Url, ALLOWED_MEDIA_HOST_SUFFIXES)) {
      return { ok: false, error: '互換MP4ストリームを取得できませんでした。', status: 404 };
    }
    var dlJobId = 'dl_' + idInfo.value + '_p' + page + '_' + Math.random().toString(36).slice(2, 8);
    cache.put(
      'hls_' + dlJobId,
      JSON.stringify({ videoUrl: mp4Url, videoTotal: mp4Size, audioUrl: '', audioTotal: 0 }),
      3600,
    );
    return { ok: true, jobId: dlJobId, totalSize: mp4Size };
  } catch (e) {
    return { ok: false, error: '互換MP4ストリームの取得に失敗しました。', status: 502 };
  }
}
