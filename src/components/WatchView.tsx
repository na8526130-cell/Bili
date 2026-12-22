import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  CircleDollarSign,
  Copy,
  ListVideo,
  Loader2,
  MessageSquareText,
  Play,
  Share2,
  ThumbsUp,
  UserCheck,
  UserPlus,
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

  // Reset page & related pagination when bvid changes
  useEffect(() => {
    setPage(initialPage);
    setExtraRelated([]);
    setRelatedPage(1);
    setRelatedHasMore(true);
    setRelatedLoading(false);
    relatedFetchingRef.current = false;
  }, [bvid, initialPage]);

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
            onSelectQuality={(formatId) => startHlsExtraction(formatId)}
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
