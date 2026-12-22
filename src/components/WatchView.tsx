import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  CircleDollarSign,
  Copy,
  Download,
  Film,
  Headphones,
  ListVideo,
  Loader2,
  MessageSquareText,
  Play,
  Share2,
  ThumbsUp,
  UserCheck,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  DanmakuItem,
  DanmakuSettings,
  HlsEngine,
  HlsJobResponse,
  ReplyItem,
  VideoCardItem,
  VideoDetail,
} from '../types';
import {
  formatCount,
  formatFullDate,
  formatRelativeDate,
  formatSeconds,
  loadLocalDanmaku,
  loadLocalReplies,
  saveLocalDanmaku,
  saveLocalReplies,
} from '../utils';
import { HlsPlayer } from './HlsPlayer';
import { VideoThumbnail } from './VideoCard';
import {
  downloadAudioM4a,
  downloadMuxedMp4,
  sanitizeDownloadFilename,
  triggerBlobDownload,
  type DownloadProgress,
} from '../fmp4Mux';

interface WatchViewProps {
  bvid: string;
  initialCid?: number;
  initialPage?: number;
  initialFormatId?: string;
  dmSettings: DanmakuSettings;
  isLiked: boolean;
  isCoined: boolean;
  isFavorited: boolean;
  followedMids: Set<string>;
  onUpdateDmSettings: (next: DanmakuSettings) => void;
  onToggleLike: (bvid: string) => void;
  onToggleCoin: (bvid: string) => void;
  onToggleFavorite: (video: VideoCardItem) => void;
  onToggleFollow: (mid: string) => void;
  onOpenVideo: (bvid: string, page?: number) => void;
  onSearchTag: (tag: string) => void;
  onRecordHistory: (video: VideoDetail, page: number, progress: number) => void;
  onBack: () => void;
}

export function WatchView({
  bvid,
  initialCid,
  initialPage = 1,
  initialFormatId,
  dmSettings,
  isLiked,
  isCoined,
  isFavorited,
  followedMids,
  onUpdateDmSettings,
  onToggleLike,
  onToggleCoin,
  onToggleFavorite,
  onToggleFollow,
  onOpenVideo,
  onSearchTag,
  onRecordHistory,
  onBack,
}: WatchViewProps) {
  const [video, setVideo] = useState<VideoDetail | null>(null);
  const [videoLoading, setVideoLoading] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);

  const [page, setPage] = useState(initialPage);
  const [theaterMode, setTheaterMode] = useState(false);

  // HLS extraction job state
  const [hlsJob, setHlsJob] = useState<HlsJobResponse | null>(null);
  const [hlsLoading, setHlsLoading] = useState(true);
  const [hlsError, setHlsError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Danmaku
  const [remoteDanmaku, setRemoteDanmaku] = useState<DanmakuItem[]>([]);
  const [localDanmaku, setLocalDanmaku] = useState<DanmakuItem[]>([]);
  const [dmListOpen, setDmListOpen] = useState(false);
  const [seekRequest, setSeekRequest] = useState<{ time: number; nonce: number } | null>(null);

  // Description & Comments
  const [descExpanded, setDescExpanded] = useState(false);
  const [replySort, setReplySort] = useState<'2' | '0'>('2');
  const [remoteReplies, setRemoteReplies] = useState<ReplyItem[]>([]);
  const [totalReplies, setTotalReplies] = useState(0);
  const [localReplies, setLocalReplies] = useState<ReplyItem[]>([]);
  const [replyInput, setReplyInput] = useState('');

  // Auto-loading related videos
  const [extraRelated, setExtraRelated] = useState<VideoCardItem[]>([]);
  const [relatedPage, setRelatedPage] = useState(1);
  const [relatedHasMore, setRelatedHasMore] = useState(true);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const relatedSentinelRef = useRef<HTMLDivElement>(null);
  const relatedFetchingRef = useRef(false);

  // Download menu & progress state (zero ffmpeg required)
  const [dlMenuOpen, setDlMenuOpen] = useState(false);
  const [dlActiveKind, setDlActiveKind] = useState<'video' | 'compat' | 'audio' | null>(null);
  const [dlProgress, setDlProgress] = useState<DownloadProgress | null>(null);
  const [dlError, setDlError] = useState<string | null>(null);
  const [dlDoneMsg, setDlDoneMsg] = useState<string | null>(null);
  const dlAbortRef = useRef<AbortController | null>(null);
  const dlMenuRef = useRef<HTMLDivElement>(null);

  // Audio stream switcher menu below video player
  const [audioMenuOpen, setAudioMenuOpen] = useState(false);
  const audioMenuRef = useRef<HTMLDivElement>(null);

  // Reset page & related pagination when bvid changes
  useEffect(() => {
    setPage(initialPage);
    setExtraRelated([]);
    setRelatedPage(1);
    setRelatedHasMore(true);
    setRelatedLoading(false);
    relatedFetchingRef.current = false;
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    setDlActiveKind(null);
    setDlProgress(null);
    setDlError(null);
    setDlDoneMsg(null);
    setDlMenuOpen(false);
    setAudioMenuOpen(false);
  }, [bvid, initialPage]);

  useEffect(() => {
    if (!dlMenuOpen && !audioMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (dlMenuOpen && dlMenuRef.current && !dlMenuRef.current.contains(target)) {
        setDlMenuOpen(false);
      }
      if (audioMenuOpen && audioMenuRef.current && !audioMenuRef.current.contains(target)) {
        setAudioMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [dlMenuOpen, audioMenuOpen]);

  useEffect(() => {
    return () => {
      dlAbortRef.current?.abort();
    };
  }, []);

  // 1. Fetch video detail
  useEffect(() => {
    let active = true;
    setVideoLoading(true);
    setVideoError(null);
    setVideo(null);
    setDescExpanded(false);
    setLocalReplies(loadLocalReplies(bvid));

    fetch(`/api/video/${encodeURIComponent(bvid)}`)
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || '動画情報の取得に失敗しました。');
        return json as VideoDetail;
      })
      .then((data) => {
        if (!active) return;
        setVideo(data);
        onRecordHistory(data, initialPage, 0);
      })
      .catch((err) => {
        if (!active) return;
        setVideoError(err?.message || '読み込みエラー');
      })
      .finally(() => {
        if (active) setVideoLoading(false);
      });

    return () => {
      active = false;
    };
  }, [bvid]);

  // 2. Fetch danmaku for active page cid
  useEffect(() => {
    if (!video) return;
    const currentPage = video.pages.find((p) => p.page === page) || video.pages[0];
    const cid = currentPage?.cid || video.cid;
    if (!cid) return;

    setLocalDanmaku(loadLocalDanmaku(video.bvid, page));
    let active = true;
    fetch(`/api/danmaku?cid=${cid}`)
      .then((r) => r.json())
      .then((json) => {
        if (active && Array.isArray(json?.list)) {
          setRemoteDanmaku(json.list);
        }
      })
      .catch(() => {
        if (active) setRemoteDanmaku([]);
      });
    return () => {
      active = false;
    };
  }, [video?.bvid, page]);

  // 3. Fetch comments
  useEffect(() => {
    if (!video?.aid) return;
    let active = true;
    fetch(`/api/replies?aid=${video.aid}&sort=${replySort}&pn=1`)
      .then((r) => r.json())
      .then((json) => {
        if (!active) return;
        if (Array.isArray(json?.list)) setRemoteReplies(json.list);
        setTotalReplies(Number(json?.total || 0));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [video?.aid, replySort]);

  // 4. Start HLS extraction (fast-dash by default with yt-dlp fallback, optional forced yt-dlp)
  const startHlsExtraction = (
    targetFormatId?: string,
    engine: HlsEngine = 'pure-hls',
    extractor?: 'fast-dash' | 'ytdlp',
    opts?: { audioFormatId?: string; audioOnly?: boolean },
  ) => {
    setHlsLoading(true);
    setHlsError(null);
    const activeEpCid =
      video?.pages.find((p) => p.page === page)?.cid || (page === initialPage ? initialCid : undefined);
    fetch('/api/hls/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: bvid,
        p: page,
        cid: activeEpCid && activeEpCid > 0 ? activeEpCid : undefined,
        formatId: targetFormatId,
        audioFormatId: opts?.audioFormatId,
        audioOnly: Boolean(opts?.audioOnly),
        engine: engine === 'ffmpeg' ? 'ffmpeg' : 'pure-hls',
        extractor,
      }),
    })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || '動画の読み込みに失敗しました。');
        return json as HlsJobResponse;
      })
      .then((job) => {
        setHlsJob(job);
        if (job.status === 'error') {
          setHlsError(job.error || '動画の読み込みに失敗しました。');
        }
      })
      .catch((err) => {
        setHlsError(err?.message || '動画の読み込みに失敗しました。');
      })
      .finally(() => {
        setHlsLoading(false);
      });
  };

  useEffect(() => {
    startHlsExtraction(initialFormatId);
  }, [bvid, page, initialFormatId]);

  // Poll HLS status while preparing or streaming segments
  useEffect(() => {
    if (!hlsJob || hlsJob.status === 'ready' || hlsJob.status === 'error') return;
    const timer = window.setInterval(() => {
      fetch(`/api/hls/status/${encodeURIComponent(hlsJob.jobId)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((updated: HlsJobResponse | null) => {
          if (!updated) return;
          setHlsJob(updated);
          if (updated.status === 'error') {
            setHlsError(updated.error || 'HLS生成エラー');
          }
        })
        .catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [hlsJob?.jobId, hlsJob?.status]);

  const mergedDanmaku = useMemo(() => {
    return [...remoteDanmaku, ...localDanmaku].sort((a, b) => a.time - b.time);
  }, [remoteDanmaku, localDanmaku]);

  const mergedReplies = useMemo(() => {
    return [...localReplies, ...remoteReplies];
  }, [localReplies, remoteReplies]);

  const allRelated = useMemo(() => {
    if (!video) return [];
    const seen = new Set<string>([video.bvid]);
    const merged: VideoCardItem[] = [];
    for (const item of [...video.related, ...extraRelated]) {
      if (!item.bvid || seen.has(item.bvid)) continue;
      seen.add(item.bvid);
      merged.push(item);
    }
    return merged;
  }, [video, extraRelated]);

  const loadMoreRelated = useCallback(async () => {
    if (!video || !relatedHasMore || relatedFetchingRef.current || relatedPage > 20) return;
    relatedFetchingRef.current = true;
    setRelatedLoading(true);
    const targetBvid = video.bvid;
    try {
      const res = await fetch(`/api/popular?pn=${relatedPage}&ps=20`);
      const json = await res.json();
      if (targetBvid !== bvid) return;
      const incoming = Array.isArray(json?.list) ? (json.list as VideoCardItem[]) : [];
      if (incoming.length === 0) {
        setRelatedHasMore(false);
      } else {
        setExtraRelated((prev) => [...prev, ...incoming]);
        setRelatedPage((p) => p + 1);
        if (json?.noMore || relatedPage >= 20) {
          setRelatedHasMore(false);
        }
      }
    } catch {
      // keep existing items; user can scroll again to retry
    } finally {
      relatedFetchingRef.current = false;
      setRelatedLoading(false);
    }
  }, [video, bvid, relatedHasMore, relatedPage]);

  useEffect(() => {
    const el = relatedSentinelRef.current;
    if (!el || !video || !relatedHasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMoreRelated();
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [video, relatedHasMore, loadMoreRelated]);

  const handleSendDanmaku = (text: string, color: string, mode: 1 | 4 | 5, time: number) => {
    const newItem: DanmakuItem = {
      id: `local_${Date.now()}`,
      time,
      mode,
      size: 25,
      color,
      timestamp: Math.floor(Date.now() / 1000),
      text,
      isLocal: true,
    };
    const next = [...localDanmaku, newItem];
    setLocalDanmaku(next);
    saveLocalDanmaku(bvid, page, next);
  };

  const handlePostReply = (e: React.FormEvent) => {
    e.preventDefault();
    const message = replyInput.trim();
    if (!message) return;
    const newReply: ReplyItem = {
      rpid: Date.now(),
      member: {
        mid: 0,
        uname: 'ローカルユーザー',
        avatar: '',
        level: 6,
      },
      message,
      like: 0,
      ctime: Math.floor(Date.now() / 1000),
      rcount: 0,
      replies: [],
      isLocal: true,
    };
    const next = [newReply, ...localReplies];
    setLocalReplies(next);
    saveLocalReplies(bvid, next);
    setReplyInput('');
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // ignore
    }
  };

  const cancelDownload = () => {
    dlAbortRef.current?.abort();
    dlAbortRef.current = null;
    setDlActiveKind(null);
    setDlProgress(null);
    setDlError(null);
  };

  const handleDownload = async (kind: 'video' | 'compat' | 'audio') => {
    if (!video || dlActiveKind) return;
    const ctrl = new AbortController();
    dlAbortRef.current = ctrl;
    setDlActiveKind(kind);
    setDlError(null);
    setDlDoneMsg(null);
    setDlProgress({ phase: 'preparing', loadedBytes: 0, totalBytes: 0, percent: 0 });

    const activeEpCid =
      video.pages.find((p) => p.page === page)?.cid || (page === initialPage ? initialCid : undefined);
    const pageTag = page > 1 ? `p${page}` : '';

    try {
      if (kind === 'compat') {
        const qs = new URLSearchParams({ p: String(page) });
        if (activeEpCid && activeEpCid > 0) qs.set('cid', String(activeEpCid));
        const res = await fetch(`/api/download/progressive/${encodeURIComponent(bvid)}?${qs.toString()}`, {
          signal: ctrl.signal,
        });
        if (!res.ok) {
          let errMsg = '互換MP4のダウンロードに失敗しました。';
          try {
            const j = await res.json();
            if (j?.error) errMsg = j.error;
          } catch {
            // ignore
          }
          throw new Error(errMsg);
        }
        const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
        let blob: Blob;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks: BlobPart[] = [];
          let loaded = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value as BlobPart);
              loaded += value.byteLength;
              const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
              setDlProgress({ phase: 'downloading', loadedBytes: loaded, totalBytes: total, percent: pct });
            }
          }
          blob = new Blob(chunks, { type: 'video/mp4' });
        } else {
          blob = await res.blob();
        }
        const filename = sanitizeDownloadFilename(video.title, video.bvid, 'mp4', pageTag || 'std');
        triggerBlobDownload(blob, filename);
        setDlProgress({ phase: 'done', loadedBytes: blob.size, totalBytes: blob.size, percent: 100 });
        setDlDoneMsg('保存を開始しました');
      } else if (kind === 'audio') {
        const requestFreshAudioJob = async (): Promise<{ url: string; label: string }> => {
          const res = await fetch('/api/hls/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: JSON.stringify({
              id: bvid,
              p: page,
              cid: activeEpCid && activeEpCid > 0 ? activeEpCid : undefined,
              audioFormatId: hlsJob?.selectedAudio?.formatId,
              audioOnly: true,
              engine: 'pure-hls',
            }),
          });
          const j = (await res.json()) as HlsJobResponse;
          if (!res.ok || !j?.audioPlaylistUrl) {
            throw new Error(j?.error || '音声ストリームを取得できませんでした。');
          }
          const lbl = j.selectedAudio
            ? `${Math.round(j.selectedAudio.abr || j.selectedAudio.tbr || 0)}k`
            : '';
          return { url: j.audioPlaylistUrl, label: lbl };
        };

        let usedCached = Boolean(hlsJob?.audioPlaylistUrl);
        let audioPlaylistUrl = hlsJob?.audioPlaylistUrl || '';
        let audioFormatLabel = hlsJob?.selectedAudio
          ? `${Math.round(hlsJob.selectedAudio.abr || hlsJob.selectedAudio.tbr || 0)}k`
          : '';

        if (!audioPlaylistUrl) {
          const fresh = await requestFreshAudioJob();
          audioPlaylistUrl = fresh.url;
          audioFormatLabel = fresh.label;
          usedCached = false;
        }

        const buildAudioName = (lbl: string) => {
          const suffix = [pageTag, lbl && lbl !== '0k' ? lbl : ''].filter(Boolean).join('_');
          return sanitizeDownloadFilename(video.title, video.bvid, 'm4a', suffix || 'audio');
        };

        try {
          await downloadAudioM4a({
            audioPlaylistUrl,
            filename: buildAudioName(audioFormatLabel),
            signal: ctrl.signal,
            onProgress: (p) => setDlProgress(p),
          });
        } catch (dlErr: any) {
          if (usedCached && dlErr?.status === 404 && !ctrl.signal.aborted) {
            const fresh = await requestFreshAudioJob();
            await downloadAudioM4a({
              audioPlaylistUrl: fresh.url,
              filename: buildAudioName(fresh.label),
              signal: ctrl.signal,
              onProgress: (p) => setDlProgress(p),
            });
          } else {
            throw dlErr;
          }
        }
        setDlDoneMsg('音声を保存しました');
      } else {
        // Full video + audio muxed MP4 without ffmpeg
        const requestFreshVideoJob = async (): Promise<HlsJobResponse> => {
          const res = await fetch('/api/hls/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: JSON.stringify({
              id: bvid,
              p: page,
              cid: activeEpCid && activeEpCid > 0 ? activeEpCid : undefined,
              formatId: hlsJob?.selectedVideo?.formatId,
              audioFormatId: hlsJob?.selectedAudio?.formatId,
              audioOnly: false,
              engine: 'pure-hls',
            }),
          });
          const j = (await res.json()) as HlsJobResponse;
          if (!res.ok) {
            throw new Error(j?.error || '動画ストリームを取得できませんでした。');
          }
          return j;
        };

        const runVideoDownloadFromJob = async (
          vUrl: string,
          aUrl: string | undefined,
          hLabel: string,
        ) => {
          const suffix = [pageTag, hLabel].filter(Boolean).join('_');
          const filename = sanitizeDownloadFilename(video.title, video.bvid, 'mp4', suffix || undefined);
          await downloadMuxedMp4({
            videoPlaylistUrl: vUrl,
            audioPlaylistUrl: aUrl,
            filename,
            signal: ctrl.signal,
            onProgress: (p) => setDlProgress(p),
          });
        };

        const hasCachedVideo = Boolean(
          hlsJob?.engine === 'pure-hls' && !hlsJob.audioOnly && hlsJob.videoPlaylistUrl,
        );
        let usedCached = hasCachedVideo;
        let videoPlaylistUrl = hasCachedVideo ? hlsJob!.videoPlaylistUrl : undefined;
        let audioPlaylistUrl = hasCachedVideo ? hlsJob!.audioPlaylistUrl : undefined;
        let heightLabel = hlsJob?.selectedVideo?.height ? `${hlsJob.selectedVideo.height}p` : '';

        if (!videoPlaylistUrl) {
          usedCached = false;
          const j = await requestFreshVideoJob();
          if (j.engine === 'mp4-fallback' && j.mediaUrl) {
            const mp4Res = await fetch(j.mediaUrl, { signal: ctrl.signal });
            if (!mp4Res.ok) throw new Error('動画ファイルの取得に失敗しました。');
            const blob = await mp4Res.blob();
            const filename = sanitizeDownloadFilename(video.title, video.bvid, 'mp4', pageTag || undefined);
            triggerBlobDownload(blob, filename);
            setDlDoneMsg('動画を保存しました');
            return;
          }
          if (!j.videoPlaylistUrl) {
            throw new Error('動画ストリームを取得できませんでした。');
          }
          videoPlaylistUrl = j.videoPlaylistUrl;
          audioPlaylistUrl = j.audioPlaylistUrl;
          heightLabel = j.selectedVideo?.height ? `${j.selectedVideo.height}p` : '';
        }

        try {
          await runVideoDownloadFromJob(videoPlaylistUrl, audioPlaylistUrl, heightLabel);
        } catch (dlErr: any) {
          if (usedCached && dlErr?.status === 404 && !ctrl.signal.aborted) {
            const j = await requestFreshVideoJob();
            if (j.engine === 'mp4-fallback' && j.mediaUrl) {
              const mp4Res = await fetch(j.mediaUrl, { signal: ctrl.signal });
              if (!mp4Res.ok) throw new Error('動画ファイルの取得に失敗しました。');
              const blob = await mp4Res.blob();
              const filename = sanitizeDownloadFilename(video.title, video.bvid, 'mp4', pageTag || undefined);
              triggerBlobDownload(blob, filename);
              setDlDoneMsg('動画を保存しました');
              return;
            }
            if (!j.videoPlaylistUrl) {
              throw new Error('動画ストリームを取得できませんでした。');
            }
            await runVideoDownloadFromJob(
              j.videoPlaylistUrl,
              j.audioPlaylistUrl,
              j.selectedVideo?.height ? `${j.selectedVideo.height}p` : '',
            );
          } else {
            throw dlErr;
          }
        }
        setDlDoneMsg('動画を保存しました');
      }
      window.setTimeout(() => setDlDoneMsg(null), 2600);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setDlError(null);
      } else {
        setDlError(err?.message || 'ダウンロードに失敗しました。');
      }
    } finally {
      if (dlAbortRef.current === ctrl) {
        dlAbortRef.current = null;
      }
      setDlActiveKind(null);
      setDlProgress(null);
    }
  };

  if (videoLoading) {
    return (
      <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6 animate-pulse">
        <div className="h-7 w-2/3 rounded bg-[#F1F2F3]" />
        <div className="mt-2 h-4 w-1/3 rounded bg-[#F1F2F3]" />
        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-8">
            <div className="aspect-video w-full rounded-xl bg-[#F1F2F3]" />
          </div>
          <div className="space-y-3 lg:col-span-4">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="h-20 rounded-lg bg-[#F1F2F3]" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (videoError || !video) {
    return (
      <div className="mx-auto max-w-[1440px] px-4 py-16 text-center sm:px-6">
        <p className="text-[16px] font-medium text-[#18191C]">
          {videoError || '動画を読み込めませんでした'}
        </p>
        <button
          type="button"
          onClick={onBack}
          className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-[#00AEEC] px-5 py-2 text-[13px] font-semibold text-white hover:bg-[#40C5F1]"
        >
          <ArrowLeft className="h-4 w-4" />
          戻る
        </button>
      </div>
    );
  }

  const isFollowing = followedMids.has(String(video.owner.mid));
  const likeCount = video.stat.like + (isLiked ? 1 : 0);
  const coinCount = video.stat.coin + (isCoined ? 1 : 0);
  const favCount = video.stat.favorite + (isFavorited ? 1 : 0);

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6">
      {/* Main Grid (collapses sidebar below player in Theater Mode) */}
      <div
        className={`grid grid-cols-1 gap-6 ${theaterMode ? '' : 'lg:grid-cols-12'}`}
      >
        {/* Left Main Column */}
        <div className={theaterMode ? 'w-full' : 'lg:col-span-8 min-w-0'}>
          {/* Title & Meta */}
          <div className="mb-3.5">
            <h1 className="text-[20px] sm:text-[22px] font-semibold leading-snug text-[#18191C]">
              {video.title}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[#9499A0] tabular-nums">
              <span className="inline-flex items-center gap-1">
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                {formatCount(video.stat.view)} 回再生
              </span>
              <span className="inline-flex items-center gap-1">
                <MessageSquareText className="h-3.5 w-3.5" aria-hidden="true" />
                {formatCount(video.stat.danmaku)} 弾幕
              </span>
              <span>{formatFullDate(video.pubdate)}</span>
              <button
                type="button"
                onClick={() => copyText('bvid', video.bvid)}
                className="inline-flex items-center gap-1 font-mono text-[12px] text-[#61666D] hover:text-[#00AEEC]"
              >
                {video.bvid}
                {copiedKey === 'bvid' ? (
                  <Check className="h-3 w-3 text-[#00AEEC]" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </button>
            </div>
          </div>

          {/* HLS + Danmaku Video Player */}
          <HlsPlayer
            poster={video.pic}
            job={hlsJob}
            hlsLoading={hlsLoading}
            hlsError={hlsError}
            danmaku={mergedDanmaku}
            dmSettings={dmSettings}
            theaterMode={theaterMode}
            onUpdateDmSettings={onUpdateDmSettings}
            onSendDanmaku={handleSendDanmaku}
            onSelectQuality={(formatId) =>
              startHlsExtraction(formatId, 'pure-hls', undefined, {
                audioFormatId: hlsJob?.selectedAudio?.formatId,
                audioOnly: false,
              })
            }
            onToggleTheater={() => setTheaterMode((t) => !t)}
            onRetryHls={() => startHlsExtraction()}
            onProgress={(sec) => onRecordHistory(video, page, sec)}
            seekRequest={seekRequest}
          />

          {/* Action Bar (三連 + 共有) */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#E3E5E7] pb-4">
            <div className="flex flex-wrap items-center gap-5 sm:gap-7">
              <button
                type="button"
                onClick={() => onToggleLike(video.bvid)}
                className={`inline-flex items-center gap-2 text-[14px] font-medium tabular-nums transition-colors ${
                  isLiked ? 'text-[#00AEEC]' : 'text-[#61666D] hover:text-[#00AEEC]'
                }`}
              >
                <ThumbsUp className={`h-5 w-5 ${isLiked ? 'fill-[#00AEEC]' : ''}`} />
                {formatCount(likeCount)}
              </button>

              <button
                type="button"
                onClick={() => onToggleCoin(video.bvid)}
                className={`inline-flex items-center gap-2 text-[14px] font-medium tabular-nums transition-colors ${
                  isCoined ? 'text-[#FB7299]' : 'text-[#61666D] hover:text-[#FB7299]'
                }`}
              >
                <CircleDollarSign className="h-5 w-5" />
                {formatCount(coinCount)}
              </button>

              <button
                type="button"
                onClick={() => onToggleFavorite(video)}
                className={`inline-flex items-center gap-2 text-[14px] font-medium tabular-nums transition-colors ${
                  isFavorited ? 'text-[#FB7299]' : 'text-[#61666D] hover:text-[#FB7299]'
                }`}
              >
                <Bookmark className={`h-5 w-5 ${isFavorited ? 'fill-[#FB7299]' : ''}`} />
                {formatCount(favCount)}
              </button>

              <button
                type="button"
                onClick={() =>
                  copyText('share', `https://www.bilibili.com/video/${video.bvid}`)
                }
                className="inline-flex items-center gap-1.5 text-[14px] font-medium text-[#61666D] hover:text-[#00AEEC]"
              >
                {copiedKey === 'share' ? (
                  <Check className="h-5 w-5 text-[#00AEEC]" />
                ) : (
                  <Share2 className="h-5 w-5" />
                )}
                {copiedKey === 'share' ? 'コピー済' : '共有'}
              </button>

              {/* Download Menu (Video MP4 / Compatible MP4 / Audio M4A — no ffmpeg needed) */}
              <div ref={dlMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setDlMenuOpen((o) => !o);
                    if (!dlMenuOpen) setDlError(null);
                  }}
                  className={`inline-flex items-center gap-1.5 text-[14px] font-medium transition-colors ${
                    dlActiveKind
                      ? 'text-[#00AEEC]'
                      : 'text-[#61666D] hover:text-[#00AEEC]'
                  }`}
                >
                  {dlActiveKind ? (
                    <Loader2 className="h-5 w-5 animate-spin text-[#00AEEC]" />
                  ) : (
                    <Download className="h-5 w-5" />
                  )}
                  <span className="tabular-nums">
                    {dlActiveKind
                      ? dlProgress && dlProgress.percent > 0
                        ? `保存中 ${dlProgress.percent}%`
                        : '準備中…'
                      : 'ダウンロード'}
                  </span>
                </button>

                {dlMenuOpen && (
                  <div className="absolute left-0 top-9 z-40 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-[#E3E5E7] bg-white p-2 shadow-xl">
                    {dlActiveKind ? (
                      <div className="p-2">
                        <div className="flex items-center justify-between text-[12px] font-semibold text-[#18191C]">
                          <span>
                            {dlActiveKind === 'audio'
                              ? '音声を取得中…'
                              : dlActiveKind === 'compat'
                                ? '互換MP4を取得中…'
                                : dlProgress?.phase === 'muxing'
                                  ? 'MP4を作成中…'
                                  : '動画・音声を取得中…'}
                          </span>
                          <span className="font-mono text-[#00AEEC] tabular-nums">
                            {dlProgress?.percent ?? 0}%
                          </span>
                        </div>
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#F1F2F3]">
                          <div
                            className="h-full rounded-full bg-[#00AEEC] transition-all duration-200"
                            style={{ width: `${Math.max(4, dlProgress?.percent ?? 0)}%` }}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={cancelDownload}
                          className="mt-3 inline-flex w-full items-center justify-center gap-1 rounded-lg border border-[#E3E5E7] py-1.5 text-[12px] font-medium text-[#61666D] hover:bg-[#F6F7F8] hover:text-[#18191C]"
                        >
                          <X className="h-3.5 w-3.5" />
                          キャンセル
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <button
                          type="button"
                          onClick={() => handleDownload('video')}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F6F7F8]"
                        >
                          <Film className="h-4 w-4 shrink-0 text-[#00AEEC]" />
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-[#18191C]">
                              動画（MP4）
                            </div>
                            <div className="truncate text-[11px] text-[#9499A0] tabular-nums">
                              {hlsJob?.selectedVideo?.height
                                ? `${hlsJob.selectedVideo.height}P`
                                : '選択画質'}
                              {hlsJob?.selectedAudio
                                ? ` · AAC ${Math.round(hlsJob.selectedAudio.abr || hlsJob.selectedAudio.tbr || 0)}kbps`
                                : ''}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDownload('compat')}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F6F7F8]"
                        >
                          <Download className="h-4 w-4 shrink-0 text-[#61666D]" />
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-[#18191C]">
                              互換MP4（標準）
                            </div>
                            <div className="text-[11px] text-[#9499A0]">
                              音声付き・幅広い端末で再生可能
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDownload('audio')}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[#F6F7F8]"
                        >
                          <Headphones className="h-4 w-4 shrink-0 text-[#FB7299]" />
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-[#18191C]">
                              音声のみ（M4A）
                            </div>
                            <div className="truncate text-[11px] text-[#9499A0] tabular-nums">
                              {hlsJob?.selectedAudio
                                ? `AAC ${Math.round(hlsJob.selectedAudio.abr || hlsJob.selectedAudio.tbr || 0)}kbps`
                                : 'AAC 音声トラック'}
                            </div>
                          </div>
                        </button>
                      </div>
                    )}

                    {dlError && (
                      <p className="mt-2 rounded-lg bg-[#FB7299]/10 px-2.5 py-1.5 text-[11px] leading-snug text-[#D64572]">
                        {dlError}
                      </p>
                    )}
                    {dlDoneMsg && !dlError && (
                      <p className="mt-2 rounded-lg bg-[#00AEEC]/10 px-2.5 py-1.5 text-[11px] font-medium text-[#00AEEC]">
                        {dlDoneMsg}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Audio Stream Switcher (placed below video player) */}
              {hlsJob && hlsJob.audioQualities && hlsJob.audioQualities.length > 0 && (
                <div ref={audioMenuRef} className="relative">
                  <button
                    type="button"
                    aria-label="音声ストリーム切替"
                    onClick={() => setAudioMenuOpen((o) => !o)}
                    className={`inline-flex items-center gap-1.5 text-[14px] font-medium transition-colors whitespace-nowrap ${
                      hlsJob.audioOnly
                        ? 'text-[#00AEEC]'
                        : 'text-[#61666D] hover:text-[#00AEEC]'
                    }`}
                  >
                    <Headphones className="h-5 w-5" />
                    <span className="tabular-nums">
                      {hlsJob.audioOnly
                        ? '音声のみ'
                        : hlsJob.selectedAudio
                          ? `音声 ${Math.round(hlsJob.selectedAudio.abr || hlsJob.selectedAudio.tbr || 0)}k`
                          : '音声'}
                    </span>
                  </button>

                  {audioMenuOpen && (
                    <div className="absolute left-0 top-9 z-40 w-48 rounded-xl border border-[#E3E5E7] bg-white p-1.5 shadow-xl">
                      <button
                        type="button"
                        onClick={() => {
                          setAudioMenuOpen(false);
                          startHlsExtraction(hlsJob.selectedVideo?.formatId, 'pure-hls', undefined, {
                            audioFormatId: hlsJob.selectedAudio?.formatId,
                            audioOnly: !hlsJob.audioOnly,
                          });
                        }}
                        className={`mb-1 flex w-full items-center justify-between gap-2 rounded-lg border-b border-[#E3E5E7] px-2.5 py-2 text-[13px] transition-colors hover:bg-[#F6F7F8] ${
                          hlsJob.audioOnly ? 'font-semibold text-[#00AEEC]' : 'text-[#18191C]'
                        }`}
                      >
                        <span>音声のみ再生</span>
                        <span className="text-[11px] text-[#9499A0]">
                          {hlsJob.audioOnly ? 'ON' : 'OFF'}
                        </span>
                      </button>

                      {hlsJob.audioQualities.map((a) => {
                        const active = hlsJob.selectedAudio?.formatId === a.formatId;
                        const kbps = Math.round(a.abr || a.tbr || 0);
                        return (
                          <button
                            key={a.formatId}
                            type="button"
                            onClick={() => {
                              setAudioMenuOpen(false);
                              if (!active) {
                                startHlsExtraction(hlsJob.selectedVideo?.formatId, 'pure-hls', undefined, {
                                  audioFormatId: a.formatId,
                                  audioOnly: Boolean(hlsJob.audioOnly),
                                });
                              }
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-[13px] tabular-nums transition-colors hover:bg-[#F6F7F8] ${
                              active ? 'font-semibold text-[#00AEEC]' : 'text-[#18191C]'
                            }`}
                          >
                            <span>{kbps > 0 ? `${kbps} kbps` : a.formatId}</span>
                            <span className="text-[11px] text-[#9499A0]">AAC</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Uploader Bar */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#E3E5E7] pb-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="h-11 w-11 shrink-0 overflow-hidden rounded-full bg-[#F1F2F3]">
                <VideoThumbnail src={video.owner.face} alt={video.owner.name} />
              </div>
              <div className="min-w-0">
                <div className="truncate text-[15px] font-semibold text-[#18191C]">
                  {video.owner.name}
                </div>
                <div className="text-[12px] text-[#9499A0]">
                  {video.tname ? `${video.tname} · ` : ''}
                  UP主
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => onToggleFollow(String(video.owner.mid))}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg px-5 text-[13px] font-semibold transition-colors ${
                isFollowing
                  ? 'bg-[#E3E5E7] text-[#61666D] hover:bg-[#D7DADC]'
                  : 'bg-[#00AEEC] text-white hover:bg-[#40C5F1]'
              }`}
            >
              {isFollowing ? (
                <>
                  <UserCheck className="h-4 w-4" />
                  フォロー中
                </>
              ) : (
                <>
                  <UserPlus className="h-4 w-4" />
                  フォロー
                </>
              )}
            </button>
          </div>

          {/* Description & Tags */}
          <div className="mt-4 border-b border-[#E3E5E7] pb-5">
            {video.desc && (
              <div>
                <p
                  className={`whitespace-pre-line text-[14px] leading-relaxed text-[#18191C] ${
                    descExpanded ? '' : 'line-clamp-3'
                  }`}
                >
                  {video.desc}
                </p>
                {video.desc.length > 100 && (
                  <button
                    type="button"
                    onClick={() => setDescExpanded((e) => !e)}
                    className="mt-1.5 text-[13px] font-medium text-[#61666D] hover:text-[#00AEEC]"
                  >
                    {descExpanded ? '折りたたむ' : 'もっと見る'}
                  </button>
                )}
              </div>
            )}

            {video.tags.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-2">
                {video.tags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => onSearchTag(tag)}
                    className="rounded-md bg-[#F1F2F3] px-3 py-1 text-[12px] text-[#61666D] transition-colors hover:bg-[#00AEEC]/10 hover:text-[#00AEEC]"
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Comments Section */}
          <section className="mt-6">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-baseline gap-2">
                <h2 className="text-[18px] font-semibold text-[#18191C]">コメント</h2>
                <span className="text-[13px] text-[#9499A0] tabular-nums">
                  {formatCount(totalReplies + localReplies.length)}
                </span>
              </div>

              <div className="flex items-center gap-2 text-[13px]">
                <button
                  type="button"
                  onClick={() => setReplySort('2')}
                  className={
                    replySort === '2'
                      ? 'font-semibold text-[#18191C]'
                      : 'text-[#9499A0] hover:text-[#18191C]'
                  }
                >
                  人気順
                </button>
                <span className="text-[#E3E5E7]">|</span>
                <button
                  type="button"
                  onClick={() => setReplySort('0')}
                  className={
                    replySort === '0'
                      ? 'font-semibold text-[#18191C]'
                      : 'text-[#9499A0] hover:text-[#18191C]'
                  }
                >
                  新着順
                </button>
              </div>
            </div>

            {/* Local Comment Composer */}
            <form onSubmit={handlePostReply} className="mt-4 flex gap-3">
              <textarea
                rows={2}
                value={replyInput}
                onChange={(e) => setReplyInput(e.target.value)}
                placeholder="コメントをメモとして残す（このブラウザに保存）"
                className="flex-1 resize-none rounded-lg border border-[#E3E5E7] bg-[#F6F7F8] p-2.5 text-[14px] text-[#18191C] placeholder:text-[#9499A0] focus:border-[#00AEEC] focus:bg-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={!replyInput.trim()}
                className="h-auto shrink-0 rounded-lg bg-[#00AEEC] px-5 text-[13px] font-semibold text-white hover:bg-[#40C5F1] disabled:bg-[#C9CCD0] disabled:cursor-not-allowed"
              >
                投稿
              </button>
            </form>

            {/* Replies List */}
            <div className="mt-6 divide-y divide-[#E3E5E7]">
              {mergedReplies.length === 0 ? (
                <p className="py-8 text-center text-[13px] text-[#9499A0]">
                  表示できるコメントがありません
                </p>
              ) : (
                mergedReplies.map((r) => (
                  <div key={r.rpid} className="flex gap-3 py-4">
                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[#F1F2F3] flex items-center justify-center text-[13px] font-semibold text-[#61666D]">
                      {r.member.avatar ? (
                        <VideoThumbnail src={r.member.avatar} alt={r.member.uname} />
                      ) : (
                        r.member.uname.slice(0, 1)
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-[13px]">
                        <span className="font-semibold text-[#61666D]">{r.member.uname}</span>
                        <span className="text-[11px] text-[#9499A0]">
                          Lv.{r.member.level}
                        </span>
                        {r.isLocal && (
                          <span className="text-[11px] text-[#00AEEC]">ローカル</span>
                        )}
                      </div>
                      <p className="mt-1 whitespace-pre-line text-[14px] leading-relaxed text-[#18191C]">
                        {r.message}
                      </p>
                      <div className="mt-2 flex items-center gap-4 text-[12px] text-[#9499A0] tabular-nums">
                        <span>{formatRelativeDate(r.ctime)}</span>
                        <span className="inline-flex items-center gap-1">
                          <ThumbsUp className="h-3.5 w-3.5" aria-hidden="true" />
                          {formatCount(r.like)}
                        </span>
                      </div>

                      {r.replies.length > 0 && (
                        <div className="mt-3 space-y-2 rounded-lg bg-[#F6F7F8] p-3 text-[13px]">
                          {r.replies.map((sub) => (
                            <div key={sub.rpid}>
                              <span className="font-medium text-[#61666D]">{sub.uname}: </span>
                              <span className="text-[#18191C]">{sub.message}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        {/* Right Sidebar */}
        <aside className={theaterMode ? 'w-full' : 'lg:col-span-4 space-y-4 min-w-0'}>
          {/* Multi-part Episode List */}
          {video.pages.length > 1 && (
            <div className="rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] p-3.5">
              <div className="mb-2.5 flex items-center justify-between text-[14px] font-semibold text-[#18191C]">
                <span className="inline-flex items-center gap-1.5">
                  <ListVideo className="h-4 w-4 text-[#00AEEC]" />
                  パート一覧
                </span>
                <span className="text-[12px] font-normal text-[#9499A0] tabular-nums">
                  {page} / {video.pages.length}
                </span>
              </div>
              <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
                {video.pages.map((ep) => {
                  const active = ep.page === page;
                  return (
                    <button
                      key={ep.cid}
                      type="button"
                      onClick={() => setPage(ep.page)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors ${
                        active
                          ? 'bg-white font-semibold text-[#00AEEC] shadow-xs'
                          : 'text-[#18191C] hover:bg-white/80'
                      }`}
                    >
                      <span className="truncate">
                        <span className="mr-1.5 font-mono text-[12px] text-[#9499A0]">
                          P{ep.page}
                        </span>
                        {ep.part}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-[#9499A0] tabular-nums">
                        {formatSeconds(ep.duration)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Collapsible Danmaku Timeline List */}
          <div className="overflow-hidden rounded-xl border border-[#E3E5E7] bg-white">
            <button
              type="button"
              onClick={() => setDmListOpen((o) => !o)}
              className="flex w-full items-center justify-between bg-[#F6F7F8] px-3.5 py-3 text-[14px] font-semibold text-[#18191C] hover:bg-[#F1F2F3]"
            >
              <span>弾幕リスト ({mergedDanmaku.length})</span>
              {dmListOpen ? (
                <ChevronUp className="h-4 w-4 text-[#61666D]" />
              ) : (
                <ChevronDown className="h-4 w-4 text-[#61666D]" />
              )}
            </button>
            {dmListOpen && (
              <div className="max-h-72 overflow-y-auto divide-y divide-[#F1F2F3] text-[12px]">
                {mergedDanmaku.length === 0 ? (
                  <p className="p-4 text-center text-[#9499A0]">弾幕はありません</p>
                ) : (
                  mergedDanmaku.slice(0, 300).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => setSeekRequest({ time: d.time, nonce: Date.now() })}
                      className="flex w-full items-center gap-3 px-3.5 py-1.5 text-left hover:bg-[#F6F7F8]"
                    >
                      <span className="w-11 shrink-0 font-mono text-[#9499A0] tabular-nums">
                        {formatSeconds(d.time)}
                      </span>
                      <span className="truncate text-[#18191C]">{d.text}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Related Videos */}
          <div>
            <h2 className="mb-3 text-[15px] font-semibold text-[#18191C]">関連動画</h2>
            <div
              className={
                theaterMode
                  ? 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4'
                  : 'space-y-3'
              }
            >
              {allRelated.map((item) => (
                <div key={item.bvid} className="group flex gap-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenVideo(item.bvid)}
                    className="relative aspect-video w-36 shrink-0 overflow-hidden rounded-lg bg-[#F1F2F3]"
                  >
                    <VideoThumbnail
                      src={item.pic}
                      alt={item.title}
                      className="transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                    <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 py-0.5 font-mono text-[10px] text-white tabular-nums">
                      {item.durationText}
                    </span>
                  </button>
                  <div className="min-w-0 flex-1 flex flex-col justify-between py-0.5">
                    <button
                      type="button"
                      onClick={() => onOpenVideo(item.bvid)}
                      className="line-clamp-2 text-left text-[13px] font-medium leading-snug text-[#18191C] hover:text-[#00AEEC]"
                    >
                      {item.title}
                    </button>
                    <div className="text-[11px] text-[#9499A0] tabular-nums">
                      <div className="truncate">{item.owner.name}</div>
                      <div className="mt-0.5 flex items-center gap-2">
                        <span>{formatCount(item.stat.view)}回</span>
                        <span>{formatCount(item.stat.danmaku)}弾幕</span>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {relatedHasMore && (
              <div
                ref={relatedSentinelRef}
                className="flex items-center justify-center py-5 text-[12px] text-[#9499A0]"
              >
                {relatedLoading && (
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="h-4 w-4 animate-spin text-[#FB7299]" />
                    読み込み中…
                  </span>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
