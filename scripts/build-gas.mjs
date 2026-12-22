import fs from 'fs';
import path from 'path';

const distDir = path.resolve('dist');
const outDir = path.resolve('gas');
fs.mkdirSync(outDir, { recursive: true });

let html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');

// Inline stylesheet(s) so gas/index.html is 100% self-contained
html = html.replace(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"[^>]*>/g, (match, href) => {
  if (/^https?:\/\//i.test(href)) return match;
  const rel = href.replace(/^\//, '');
  const cssPath = path.join(distDir, rel);
  if (!fs.existsSync(cssPath)) return match;
  const css = fs.readFileSync(cssPath, 'utf8').replace(/<\/style>/gi, '<\\/style>');
  return `<style>\n${css}\n</style>`;
});

// Inline module script(s) so gas/index.html runs directly inside HtmlService iframe
html = html.replace(/<script[^>]+type="module"[^>]+src="([^"]+)"[^>]*><\/script>/g, (match, src) => {
  if (/^https?:\/\//i.test(src)) return match;
  const rel = src.replace(/^\//, '');
  const jsPath = path.join(distDir, rel);
  if (!fs.existsSync(jsPath)) return match;
  const js = fs.readFileSync(jsPath, 'utf8').replace(/<\/script>/gi, '<\\/script>');
  return `<script type="module">\n${js}\n</script>`;
});

// Thin transparent transport shim (fetch + XHR for hls.js + img proxy + .m3u8 download)
// Zero wording, UI, feature, or design changes!
const gasShim = `<script>
(function () {
  var BACKEND_URL = "__GAS_BACKEND_URL__";
  if (BACKEND_URL === "__GAS_BACKEND_URL__") BACKEND_URL = "";
  window.__GAS_BACKEND_URL__ = BACKEND_URL;

  var origFetch = window.fetch.bind(window);
  var OrigXHR = window.XMLHttpRequest;
  var imgCache = new Map();
  var hlsJobs = new Map();
  var mp4Blobs = new Map();
  var CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks for reliable GAS RPC transfer
  var MAX_FALLBACK_MP4_BYTES = 64 * 1024 * 1024; // 64 MB safety cap for in-browser Blob proxy

  function jsonRes(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  function callGas(fnName) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
      if (!window.google || !google.script || !google.script.run) {
        reject(new Error("google.script.run unavailable"));
        return;
      }
      var runner = google.script.run
        .withSuccessHandler(resolve)
        .withFailureHandler(reject);
      runner[fnName].apply(runner, args);
    });
  }

  function b64ToUint8(b64) {
    var bin = atob(b64);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  function extractApiPath(urlStr) {
    if (!urlStr) return null;
    if (urlStr.indexOf("/api/") === 0) return urlStr;
    var am = urlStr.match(/^https?:\\/\\/[^\\/]+(\\/api\\/.*)$/i);
    if (am) return am[1];
    try {
      var u = new URL(urlStr, window.location.href);
      if (u.pathname.indexOf("/api/") === 0) return u.pathname + u.search;
    } catch (e) {}
    return null;
  }

  // Fetch an exact byte range from GAS (with in-memory init cache & automatic 2 MB chunking)
  function fetchHlsRange(jobId, track, start, end) {
    var bundle = hlsJobs.get(jobId);
    if (bundle) {
      if (track === "video" && bundle.videoInit && end < bundle.videoInit.length) {
        var slice = bundle.videoInit.slice(start, end + 1);
        return Promise.resolve({
          status: 206,
          start: start,
          end: end,
          total: bundle.videoTotal,
          contentType: "video/mp4",
          buffer: slice.buffer
        });
      }
      if (track === "audio" && bundle.audioInit && end < bundle.audioInit.length) {
        var aslice = bundle.audioInit.slice(start, end + 1);
        return Promise.resolve({
          status: 206,
          start: start,
          end: end,
          total: bundle.audioTotal,
          contentType: "audio/mp4",
          buffer: aslice.buffer
        });
      }
    }

    var totalLen = end - start + 1;
    if (totalLen <= CHUNK_SIZE) {
      return callGas("apiHlsRange", jobId, track, start, end).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || "Range error");
        var u8 = b64ToUint8(r.base64);
        return {
          status: r.status || 206,
          start: r.start,
          end: r.end,
          total: r.total,
          contentType: r.contentType,
          buffer: u8.buffer
        };
      });
    }

    // Sequential chunked Range fetch for large high-bitrate segments
    var parts = [];
    var cur = start;
    var finalTotal = 0;
    var finalType = track === "audio" ? "audio/mp4" : "video/mp4";
    function nextChunk() {
      if (cur > end) {
        var out = new Uint8Array(parts.reduce(function (s, p) { return s + p.length; }, 0));
        var off = 0;
        for (var i = 0; i < parts.length; i++) {
          out.set(parts[i], off);
          off += parts[i].length;
        }
        return Promise.resolve({
          status: 206,
          start: start,
          end: start + out.length - 1,
          total: finalTotal || (start + out.length),
          contentType: finalType,
          buffer: out.buffer
        });
      }
      var chunkEnd = Math.min(end, cur + CHUNK_SIZE - 1);
      return callGas("apiHlsRange", jobId, track, cur, chunkEnd).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || "Range error");
        parts.push(b64ToUint8(r.base64));
        finalTotal = r.total || finalTotal;
        finalType = r.contentType || finalType;
        cur = chunkEnd + 1;
        return nextChunk();
      });
    }
    return nextChunk();
  }

  // Proxy progressive MP4 fallback completely via GAS apiHlsRange (never direct CDN link)
  function fetchProxiedMp4Blob(jobId, knownTotal, signal) {
    var parts = [];
    var loaded = 0;
    var total = knownTotal > 0 ? knownTotal : 0;

    function checkAbort() {
      if (signal && signal.aborted) {
        return Promise.reject(new DOMException("Cancelled", "AbortError"));
      }
      return null;
    }

    function next() {
      var ab = checkAbort();
      if (ab) return ab;
      if (total > 0 && loaded >= total) {
        return Promise.resolve(new Blob(parts, { type: "video/mp4" }));
      }
      if (loaded >= MAX_FALLBACK_MP4_BYTES) {
        return Promise.reject(new Error("GAS単体プロキシの上限サイズ(64MB)を超えました。"));
      }
      var end = total > 0 ? Math.min(total - 1, loaded + CHUNK_SIZE - 1) : loaded + CHUNK_SIZE - 1;
      return callGas("apiHlsRange", jobId, "progressive", loaded, end).then(function (r) {
        var ab2 = checkAbort();
        if (ab2) return ab2;
        if (!r || !r.ok) throw new Error((r && r.error) || "MP4 proxy error");
        var u8 = b64ToUint8(r.base64);
        if (u8.length === 0) {
          return new Blob(parts, { type: "video/mp4" });
        }
        parts.push(u8);
        loaded += u8.length;
        if (r.total && r.total > 0) total = r.total;
        if (r.status === 200 || (total > 0 && loaded >= total)) {
          return new Blob(parts, { type: "video/mp4" });
        }
        return next();
      });
    }
    return next();
  }

  // Intercept XMLHttpRequest strictly for /api/hls/* so hls.js plays 100% standalone in GAS!
  if (!BACKEND_URL && OrigXHR) {
    function GasXHR() {
      var real = new OrigXHR();
      var intercepted = false;
      var reqMethod = "GET";
      var reqUrl = "";
      var reqHeaders = {};
      var aborted = false;
      var listeners = {};
      var proxy = {
        readyState: 0,
        status: 0,
        statusText: "",
        responseType: "",
        response: null,
        responseText: "",
        responseURL: "",
        timeout: 0,
        withCredentials: false,
        onreadystatechange: null,
        onload: null,
        onerror: null,
        onprogress: null,
        onloadend: null,
        onabort: null,
        ontimeout: null,
        _respHeaders: {},
        addEventListener: function (type, fn) {
          if (!intercepted) return real.addEventListener(type, fn);
          (listeners[type] = listeners[type] || []).push(fn);
        },
        removeEventListener: function (type, fn) {
          if (!intercepted) return real.removeEventListener(type, fn);
          if (!listeners[type]) return;
          listeners[type] = listeners[type].filter(function (x) { return x !== fn; });
        },
        dispatchEvent: function (ev) {
          ev.target = proxy;
          ev.currentTarget = proxy;
          var handler = proxy["on" + ev.type];
          if (typeof handler === "function") handler.call(proxy, ev);
          var list = listeners[ev.type] || [];
          for (var i = 0; i < list.length; i++) list[i].call(proxy, ev);
        },
        getResponseHeader: function (name) {
          if (!intercepted) return real.getResponseHeader(name);
          var k = String(name || "").toLowerCase();
          return proxy._respHeaders[k] || null;
        },
        getAllResponseHeaders: function () {
          if (!intercepted) return real.getAllResponseHeaders();
          return Object.keys(proxy._respHeaders).map(function (k) {
            return k + ": " + proxy._respHeaders[k];
          }).join("\\r\\n");
        },
        setRequestHeader: function (k, v) {
          reqHeaders[String(k).toLowerCase()] = String(v);
          if (!intercepted) real.setRequestHeader(k, v);
        },
        overrideMimeType: function (m) {
          if (!intercepted) real.overrideMimeType(m);
        },
        open: function (method, url, async) {
          reqMethod = method;
          reqUrl = String(url || "");
          var apiPath = extractApiPath(reqUrl);
          if (apiPath && apiPath.indexOf("/api/hls/") === 0) {
            intercepted = true;
            reqUrl = apiPath;
            proxy.readyState = 1;
            proxy.responseURL = apiPath;
            return;
          }
          intercepted = false;
          real.open(method, url, async !== false);
        },
        abort: function () {
          if (!intercepted) return real.abort();
          aborted = true;
          proxy.readyState = 0;
          proxy.dispatchEvent({ type: "abort" });
        },
        send: function (body) {
          if (!intercepted) {
            // Sync basic props/callbacks to real XHR
            real.responseType = proxy.responseType;
            real.timeout = proxy.timeout;
            real.withCredentials = proxy.withCredentials;
            real.onreadystatechange = proxy.onreadystatechange;
            real.onload = proxy.onload;
            real.onerror = proxy.onerror;
            real.onprogress = proxy.onprogress;
            real.onloadend = proxy.onloadend;
            real.onabort = proxy.onabort;
            real.ontimeout = proxy.ontimeout;
            return real.send(body);
          }

          var m = reqUrl.match(/^\\/api\\/hls\\/([a-zA-Z0-9_-]+)\\/([^?]+)/);
          if (!m) {
            fail(400, "Bad HLS URL");
            return;
          }
          var jobId = m[1];
          var file = m[2];
          var bundle = hlsJobs.get(jobId);

          function fail(code, msg) {
            if (aborted) return;
            proxy.readyState = 4;
            proxy.status = code;
            proxy.statusText = msg || "Error";
            proxy.dispatchEvent({ type: "readystatechange" });
            proxy.dispatchEvent({ type: "error" });
            proxy.dispatchEvent({ type: "loadend" });
          }

          function finishText(text, contentType) {
            if (aborted) return;
            proxy.readyState = 4;
            proxy.status = 200;
            proxy.statusText = "OK";
            proxy._respHeaders = { "content-type": contentType };
            proxy.responseText = text;
            proxy.response = text;
            var len = text.length;
            proxy.dispatchEvent({ type: "readystatechange" });
            proxy.dispatchEvent({ type: "progress", loaded: len, total: len, lengthComputable: true });
            proxy.dispatchEvent({ type: "load", loaded: len, total: len, lengthComputable: true });
            proxy.dispatchEvent({ type: "loadend", loaded: len, total: len, lengthComputable: true });
          }

          if (file === "playlist.m3u8" || file === "master.m3u8") {
            if (!bundle) return fail(404, "Playlist expired");
            return setTimeout(function () { finishText(bundle.masterM3u8, "application/vnd.apple.mpegurl"); }, 0);
          }
          if (file === "video.m3u8") {
            if (!bundle) return fail(404, "Video playlist expired");
            return setTimeout(function () { finishText(bundle.videoM3u8, "application/vnd.apple.mpegurl"); }, 0);
          }
          if (file === "audio.m3u8") {
            if (!bundle || !bundle.audioM3u8) return fail(404, "Audio playlist not found");
            return setTimeout(function () { finishText(bundle.audioM3u8, "application/vnd.apple.mpegurl"); }, 0);
          }

          if (file === "video.mp4" || file === "audio.m4a" || file === "progressive.mp4") {
            var track = file === "audio.m4a" ? "audio" : file === "progressive.mp4" ? "progressive" : "video";
            var rangeHdr = reqHeaders["range"] || "";
            var rm = rangeHdr.match(/bytes=(\\d+)-(\\d*)/);
            var start = rm ? parseInt(rm[1], 10) : 0;
            var end = rm && rm[2] ? parseInt(rm[2], 10) : start + CHUNK_SIZE - 1;
            fetchHlsRange(jobId, track, start, end).then(function (r) {
              if (aborted) return;
              proxy.readyState = 4;
              proxy.status = r.status;
              proxy.statusText = r.status === 206 ? "Partial Content" : "OK";
              proxy._respHeaders = {
                "content-type": r.contentType,
                "content-length": String(r.buffer.byteLength),
                "content-range": "bytes " + r.start + "-" + r.end + "/" + r.total,
                "accept-ranges": "bytes"
              };
              proxy.response = proxy.responseType === "arraybuffer" ? r.buffer : r.buffer;
              var len = r.buffer.byteLength;
              proxy.dispatchEvent({ type: "readystatechange" });
              proxy.dispatchEvent({ type: "progress", loaded: len, total: len, lengthComputable: true });
              proxy.dispatchEvent({ type: "load", loaded: len, total: len, lengthComputable: true });
              proxy.dispatchEvent({ type: "loadend", loaded: len, total: len, lengthComputable: true });
            }).catch(function () {
              fail(502, "Segment load failed");
            });
            return;
          }

          fail(404, "Not found");
        }
      };
      return proxy;
    }
    GasXHR.UNSENT = 0;
    GasXHR.OPENED = 1;
    GasXHR.HEADERS_RECEIVED = 2;
    GasXHR.LOADING = 3;
    GasXHR.DONE = 4;
    window.XMLHttpRequest = GasXHR;
  }

  function rewriteImgElement(img) {
    if (BACKEND_URL) {
      var s = img.getAttribute("src") || "";
      if (s.indexOf("/api/") === 0) img.setAttribute("src", BACKEND_URL + s);
      return;
    }
    var src = img.getAttribute("src") || "";
    if (src.indexOf("/api/image?url=") !== 0) return;
    if (img.dataset.gasProxied === src) return;
    img.dataset.gasProxied = src;
    var u = new URL(src, window.location.origin);
    var target = u.searchParams.get("url") || "";
    if (!target) return;
    if (imgCache.has(target)) {
      var cached = imgCache.get(target);
      if (cached) img.setAttribute("src", cached);
      return;
    }
    callGas("apiImage", target).then(function (dataUri) {
      imgCache.set(target, dataUri || "");
      if (dataUri) img.setAttribute("src", dataUri);
    }).catch(function () {});
  }

  // Handle .m3u8 download link clicks in standalone GAS mode via Blob
  if (!BACKEND_URL) {
    document.addEventListener("click", function (e) {
      var a = e.target && e.target.closest ? e.target.closest("a[href^='/api/hls/download/']") : null;
      if (!a) return;
      var href = a.getAttribute("href") || "";
      var jobId = href.slice("/api/hls/download/".length).split("?")[0];
      var bundle = hlsJobs.get(jobId);
      var mp4BlobUrl = mp4Blobs.get(jobId);
      if (!bundle && !mp4BlobUrl) return;
      e.preventDefault();
      if (bundle) {
        var blob = new Blob([bundle.masterM3u8], { type: "application/vnd.apple.mpegurl" });
        var url = URL.createObjectURL(blob);
        var tmp = document.createElement("a");
        tmp.href = url;
        tmp.download = a.getAttribute("download") || (jobId + ".m3u8");
        document.body.appendChild(tmp);
        tmp.click();
        tmp.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      } else if (mp4BlobUrl) {
        var tmpMp4 = document.createElement("a");
        tmpMp4.href = mp4BlobUrl;
        tmpMp4.download = a.getAttribute("download") || (jobId + ".mp4");
        document.body.appendChild(tmpMp4);
        tmpMp4.click();
        tmpMp4.remove();
      }
    }, true);
  }

  if (typeof MutationObserver !== "undefined") {
    var obs = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === "attributes" && m.target.tagName === "IMG") {
          rewriteImgElement(m.target);
        } else if (m.addedNodes) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.tagName === "IMG") rewriteImgElement(n);
            else if (n.querySelectorAll) {
              var imgs = n.querySelectorAll("img[src^='/api/']");
              for (var k = 0; k < imgs.length; k++) rewriteImgElement(imgs[k]);
            }
          }
        }
      }
    });
    document.addEventListener("DOMContentLoaded", function () {
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
      var imgs = document.querySelectorAll("img[src^='/api/']");
      for (var i = 0; i < imgs.length; i++) rewriteImgElement(imgs[i]);
    });
  }

  window.fetch = function (input, init) {
    var urlStr = typeof input === "string" ? input : (input && input.url ? input.url : "");
    var apiPath = extractApiPath(urlStr);
    if (apiPath) {
      if (BACKEND_URL) {
        return origFetch(BACKEND_URL + apiPath, init);
      }
      var parsed = new URL(apiPath, "https://gas.local");
      var p = parsed.pathname;
      var q = parsed.searchParams;
      var method = ((init && init.method) || "GET").toUpperCase();

      if (p === "/api/health") return callGas("apiHealth").then(function (r) { return jsonRes(r); });
      if (p === "/api/hotwords") return callGas("apiHotwords").then(function (r) { return jsonRes(r); });
      if (p === "/api/popular") return callGas("apiPopular", q.get("pn"), q.get("ps")).then(function (r) { return jsonRes(r); });
      if (p === "/api/ranking") return callGas("apiRanking", q.get("rid")).then(function (r) { return jsonRes(r); });
      if (p === "/api/search") {
        return callGas("apiSearch", q.get("keyword"), q.get("page"), q.get("order"), q.get("duration")).then(function (r) {
          return jsonRes(r, r && r.error ? (r.status || 400) : 200);
        });
      }
      if (p.indexOf("/api/video/") === 0) {
        var vid = decodeURIComponent(p.slice("/api/video/".length));
        return callGas("apiVideo", vid).then(function (r) {
          return jsonRes(r, r && r.error ? (r.status || 404) : 200);
        });
      }
      if (p === "/api/danmaku") return callGas("apiDanmaku", q.get("cid")).then(function (r) { return jsonRes(r); });
      if (p === "/api/replies") return callGas("apiReplies", q.get("aid"), q.get("sort"), q.get("pn")).then(function (r) { return jsonRes(r); });
      if (p === "/api/images/base64" && method === "POST") {
        var imgBody = {};
        try { imgBody = JSON.parse((init && init.body) || "{}"); } catch (e) {}
        return callGas("apiImagesBatch", imgBody.items || []).then(function (r) {
          return jsonRes(r || { map: {} });
        });
      }
      if (p === "/api/ytdlp/formats") {
        return callGas("apiYtDlpFormats", q.get("id"), q.get("p")).then(function (r) {
          return jsonRes(r, r && r.error ? (r.status || 400) : 200);
        });
      }
      if (p === "/api/hls/start" && method === "POST") {
        var body = {};
        try { body = JSON.parse((init && init.body) || "{}"); } catch (e) {}
        return callGas("apiHlsStart", body).then(function (r) {
          if (r && r._gasBundle) {
            var b = r._gasBundle;
            hlsJobs.set(r.jobId, {
              masterM3u8: b.masterM3u8,
              videoM3u8: b.videoM3u8,
              audioM3u8: b.audioM3u8,
              videoInit: b.videoInitBase64 ? b64ToUint8(b.videoInitBase64) : null,
              videoTotal: b.videoTotal,
              audioInit: b.audioInitBase64 ? b64ToUint8(b.audioInitBase64) : null,
              audioTotal: b.audioTotal
            });
            delete r._gasBundle;
          }
          if (r && r._gasMp4Fallback) {
            var knownTotal = Number(r._gasMp4Fallback.totalSize) || 0;
            delete r._gasMp4Fallback;
            return fetchProxiedMp4Blob(r.jobId, knownTotal).then(function (blob) {
              var blobUrl = URL.createObjectURL(blob);
              mp4Blobs.set(r.jobId, blobUrl);
              r.mediaUrl = blobUrl;
              return jsonRes(r, 200);
            }).catch(function (err) {
              return jsonRes({ error: (err && err.message) || "プロキシ経由のMP4取得に失敗しました。" }, 502);
            });
          }
          return jsonRes(r, r && r.error ? (r.status || 502) : 200);
        });
      }
      if (p.indexOf("/api/hls/status/") === 0) {
        var sid = p.slice("/api/hls/status/".length);
        if (hlsJobs.has(sid) || mp4Blobs.has(sid)) {
          return Promise.resolve(jsonRes({ jobId: sid, status: "ready" }));
        }
        return Promise.resolve(jsonRes({ status: "error", error: "Stream expired" }, 404));
      }
      if (p.indexOf("/api/download/progressive/") === 0) {
        var dlVid = decodeURIComponent(p.slice("/api/download/progressive/".length));
        var dlSignal = init && init.signal ? init.signal : null;
        return callGas("apiProgressiveDownloadInfo", dlVid, q.get("p"), q.get("cid")).then(function (info) {
          if (dlSignal && dlSignal.aborted) {
            return Promise.reject(new DOMException("Cancelled", "AbortError"));
          }
          if (!info || !info.ok || !info.jobId) {
            return jsonRes({ error: (info && info.error) || "互換MP4の取得に失敗しました。" }, (info && info.status) || 502);
          }
          return fetchProxiedMp4Blob(info.jobId, Number(info.totalSize) || 0, dlSignal).then(function (blob) {
            return new Response(blob, {
              status: 200,
              headers: {
                "Content-Type": "video/mp4",
                "Content-Length": String(blob.size)
              }
            });
          }).catch(function (err) {
            if (err && err.name === "AbortError") throw err;
            return jsonRes({ error: (err && err.message) || "プロキシ経由のMP4ダウンロードに失敗しました。" }, 502);
          });
        });
      }
    }
    return origFetch(input, init);
  };
})();
</script>`;

html = html.replace('</head>', `${gasShim}\n</head>`);
const outPath = path.join(outDir, 'index.html');
fs.writeFileSync(outPath, html, 'utf8');
console.log(`Generated ${outPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
