import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Headphones,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RectangleHorizontal,
  Repeat,
  RotateCcw,
  RotateCw,
  Send,
  Settings2,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { DanmakuItem, DanmakuSettings, HlsJobResponse } from '../types';
import { formatSeconds } from '../utils';
import { DanmakuLayer } from './DanmakuLayer';
import { useBase64Image } from './VideoCard';

interface HlsPlayerProps {
  poster: string;
  job: HlsJobResponse | null;
  hlsLoading: boolean;
  hlsError: string | null;
  danmaku: DanmakuItem[];
  dmSettings: DanmakuSettings;
  theaterMode: boolean;
  onUpdateDmSettings: (next: DanmakuSettings) => void;
  onSendDanmaku: (text: string, color: string, mode: 1 | 4 | 5, time: number) => void;
  onSelectQuality: (formatId: string) => void;
  onToggleTheater: () => void;
  onRetryHls: () => void;
  onProgress?: (time: number) => void;
  seekRequest?: { time: number; nonce: number } | null;
}

const DM_COLORS = [
  '#FFFFFF',
  '#FE0302',
  '#FF7204',
  '#FFD302',
  '#A0EE00',
  '#00CD00',
  '#019899',
  '#00AEEC',
  '#FB7299',
  '#CC0273',
];

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function HlsPlayer({
  poster,
  job,
  hlsLoading,
  hlsError,
  danmaku,
  dmSettings,
  theaterMode,
  onUpdateDmSettings,
  onSendDanmaku,
  onSelectQuality,
  onToggleTheater,
  onRetryHls,
  onProgress,
  seekRequest,
}: HlsPlayerProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const skipTimerRef = useRef<number | null>(null);
  const [skipFeedback, setSkipFeedback] = useState<{ delta: number; nonce: number } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isCssFullscreen, setIsCssFullscreen] = useState(false);
  const isFullscreen = isNativeFullscreen || isCssFullscreen;
  const [showControls, setShowControls] = useState(true);
  const [buffering, setBuffering] = useState(false);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState(0);

  const [openMenu, setOpenMenu] = useState<'quality' | 'speed' | 'dm' | 'color' | null>(null);

  // Danmaku composer state
  const [dmInput, setDmInput] = useState('');
  const [dmColor, setDmColor] = useState('#FFFFFF');
  const [dmMode, setDmMode] = useState<1 | 4 | 5>(1);
  const [instantQueue, setInstantQueue] = useState<DanmakuItem[]>([]);
  const { dataUri: posterUri } = useBase64Image(poster, '960w_540h_1c.webp');

  const totalDuration = useMemo(() => {
    if (job?.duration && job.duration > 0) return Math.max(job.duration, duration);
    return duration;
  }, [job?.duration, duration]);

  // Load HLS playlist via hls.js or direct progressive MP4 fallback
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !job || job.status === 'preparing' || job.status === 'error') {
      return;
    }

    const resumeTime = currentTime > 1 && video.dataset.bvid === job.bvid ? currentTime : 0;
    video.dataset.bvid = job.bvid;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (job.engine === 'mp4-fallback' && job.mediaUrl) {
      video.src = job.mediaUrl;
      video.load();
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (resumeTime > 0) {
            try {
              video.currentTime = resumeTime;
            } catch {
              // ignore
            }
          }
          video.playbackRate = speed;
          video.play().catch(() => {});
        },
        { once: true },
      );
      return;
    }

    if (!job.playlistUrl) return;
    const playlistSrc = job.playlistUrl;

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        backBufferLength: 90,
        maxBufferLength: 24,
        liveDurationInfinity: false,
        manifestLoadingMaxRetry: 6,
        manifestLoadingRetryDelay: 300,
        levelLoadingMaxRetry: 6,
        fragLoadingMaxRetry: 6,
      });
      hlsRef.current = hls;

      hls.loadSource(playlistSrc);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (resumeTime > 0) {
          try {
            video.currentTime = resumeTime;
          } catch {
            // ignore
          }
        }
        video.playbackRate = speed;
        video.play().catch(() => {
          // autoplay may require click
        });
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          }
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlistSrc;
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (resumeTime > 0) video.currentTime = resumeTime;
          video.play().catch(() => {});
        },
        { once: true },
      );
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [job?.jobId, job?.status === 'preparing', job?.status === 'error']);

  // External seek request (e.g., clicking Danmaku timeline row)
  useEffect(() => {
    if (!seekRequest || !videoRef.current) return;
    videoRef.current.currentTime = seekRequest.time;
    videoRef.current.play().catch(() => {});
  }, [seekRequest]);

  // Sync volume & mute
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = muted ? 0 : volume;
      videoRef.current.muted = muted;
    }
  }, [volume, muted]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.loop = loop;
  }, [loop]);

  // Fullscreen listener (standard + WebKit)
  useEffect(() => {
    const onFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      setIsNativeFullscreen(active);
      if (active) setIsCssFullscreen(false);
    };
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  // Lock page scroll during CSS viewport fullscreen fallback
  useEffect(() => {
    if (!isCssFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isCssFullscreen]);

  // Periodic history progress report
  useEffect(() => {
    if (!onProgress || !isPlaying) return;
    const t = setInterval(() => {
      if (videoRef.current && videoRef.current.currentTime > 0) {
        onProgress(videoRef.current.currentTime);
      }
    }, 5000);
    return () => clearInterval(t);
  }, [isPlaying, onProgress]);

  const revealControls = useCallback(() => {
    setShowControls(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (playingRef.current) setShowControls(false);
    }, 2800);
  }, []);

  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;

  useEffect(() => {
    return () => {
      if (skipTimerRef.current) window.clearTimeout(skipTimerRef.current);
    };
  }, []);

  const skipBy = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      const maxDur = totalDuration || v.duration || 0;
      const rawNext = v.currentTime + delta;
      const next = maxDur > 0 ? Math.max(0, Math.min(maxDur, rawNext)) : Math.max(0, rawNext);
      v.currentTime = next;
      setCurrentTime(next);
      setSkipFeedback({ delta, nonce: Date.now() });
      if (skipTimerRef.current) window.clearTimeout(skipTimerRef.current);
      skipTimerRef.current = window.setTimeout(() => setSkipFeedback(null), 650);
      revealControls();
    },
    [totalDuration, revealControls],
  );

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
    revealControls();
  };

  const toggleFullscreen = useCallback(async () => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const w = wrapperRef.current as (HTMLDivElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    }) | null;
    if (!w) return;

    const nativeActive = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    if (nativeActive) {
      try {
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      } catch {
        setIsNativeFullscreen(false);
      }
      setIsCssFullscreen(false);
      revealControls();
      return;
    }

    if (isCssFullscreen) {
      setIsCssFullscreen(false);
      revealControls();
      return;
    }

    const docCheck = document as Document & { webkitFullscreenEnabled?: boolean };
    const nativeAllowed =
      docCheck.fullscreenEnabled !== false && docCheck.webkitFullscreenEnabled !== false;

    if (nativeAllowed) {
      try {
        if (w.requestFullscreen) {
          await w.requestFullscreen();
          revealControls();
          return;
        }
        if (w.webkitRequestFullscreen) {
          await w.webkitRequestFullscreen();
          revealControls();
          return;
        }
      } catch {
        // Blocked by iframe permissions or unsupported: fall through to CSS viewport fullscreen
      }
    }

    setIsCssFullscreen(true);
    revealControls();
  }, [isCssFullscreen, revealControls]);

  const togglePiP = async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await v.requestPictureInPicture();
      }
    } catch {
      // ignore
    }
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const v = videoRef.current;
      if (!v) return;
      switch (e.key) {
        case ' ':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowLeft':
        case 'j':
        case 'J':
          e.preventDefault();
          skipBy(-10);
          break;
        case 'ArrowRight':
        case 'l':
        case 'L':
          e.preventDefault();
          skipBy(10);
          break;
        case 'ArrowUp':
          e.preventDefault();
          setMuted(false);
          setVolume((prev) => Math.min(1, Number((prev + 0.1).toFixed(2))));
          break;
        case 'ArrowDown':
          e.preventDefault();
          setVolume((prev) => Math.max(0, Number((prev - 0.1).toFixed(2))));
          break;
        case 'm':
        case 'M':
          setMuted((prev) => !prev);
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        case 'Escape':
          if (isCssFullscreen) {
            setIsCssFullscreen(false);
            revealControls();
          }
          break;
        case 'd':
        case 'D':
          onUpdateDmSettings({ ...dmSettings, enabled: !dmSettings.enabled });
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [skipBy, dmSettings, onUpdateDmSettings, toggleFullscreen, isCssFullscreen, revealControls]);

  const handleSeekClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = progressRef.current;
    const v = videoRef.current;
    if (!bar || !v || totalDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    v.currentTime = pct * totalDuration;
    setCurrentTime(pct * totalDuration);
  };

  const handleSeekHover = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = progressRef.current;
    if (!bar || totalDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverX(pct * 100);
    setHoverTime(pct * totalDuration);
  };

  const submitDanmaku = (e: React.FormEvent) => {
    e.preventDefault();
    const text = dmInput.trim();
    if (!text) return;
    const t = videoRef.current?.currentTime || 0;
    const localItem: DanmakuItem = {
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      time: t,
      mode: dmMode,
      size: 25,
      color: dmColor,
      timestamp: Math.floor(Date.now() / 1000),
      text,
      isLocal: true,
    };
    setInstantQueue((prev) => [...prev, localItem]);
    onSendDanmaku(text, dmColor, dmMode, t);
    setDmInput('');
    setOpenMenu(null);
  };

  const pctPlayed = totalDuration > 0 ? Math.min(100, (currentTime / totalDuration) * 100) : 0;
  const pctBuffered = totalDuration > 0 ? Math.min(100, (bufferedEnd / totalDuration) * 100) : 0;

  const isPreparing = hlsLoading || job?.status === 'preparing';

  return (
    <div className="overflow-hidden rounded-xl border border-[#E3E5E7] bg-white shadow-xs">
      {/* Player Stage */}
      <div
        ref={wrapperRef}
        className={
          isCssFullscreen
            ? 'fixed inset-0 z-[9999] h-[100dvh] w-screen select-none bg-black overflow-hidden'
            : 'relative aspect-video w-full select-none bg-black overflow-hidden'
        }
        onMouseMove={revealControls}
        onMouseLeave={() => {
          setHoverTime(null);
          if (isPlaying && !openMenu) setShowControls(false);
        }}
      >
        <video
          ref={videoRef}
          poster={posterUri || undefined}
          playsInline
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onPlay={() => setIsPlaying(true)}
          onPause={() => {
            setIsPlaying(false);
            setShowControls(true);
          }}
          onWaiting={() => setBuffering(true)}
          onCanPlay={() => setBuffering(false)}
          onPlaying={() => setBuffering(false)}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setCurrentTime(v.currentTime);
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1));
            }
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          className="h-full w-full cursor-pointer object-contain"
        />

        {/* Synchronized Danmaku Overlay */}
        <DanmakuLayer
          items={danmaku}
          videoRef={videoRef}
          settings={dmSettings}
          isPlaying={isPlaying}
          instantQueue={instantQueue}
          onConsumeInstant={() => setInstantQueue([])}
        />

        {/* Audio-Only Mode Minimal Backdrop */}
        {job?.audioOnly && !isPreparing && !hlsError && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-[#18191C] via-[#1F2126] to-[#121316] text-white">
            <div className="flex h-20 w-20 items-center justify-center rounded-full bg-[#00AEEC]/15 ring-1 ring-[#00AEEC]/40">
              <Headphones className="h-9 w-9 text-[#00AEEC]" />
            </div>
            <p className="mt-4 text-[14px] font-semibold text-white/95">音声のみ再生中</p>
            {job.selectedAudio && (
              <p className="mt-1 font-mono text-[12px] text-white/65 tabular-nums">
                {job.selectedAudio.abr || job.selectedAudio.tbr
                  ? `AAC ${Math.round(job.selectedAudio.abr || job.selectedAudio.tbr || 0)} kbps`
                  : 'AAC'}
              </p>
            )}
          </div>
        )}

        {/* Loading / Buffering Overlay */}
        {(isPreparing || buffering) && !hlsError && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/45 text-white backdrop-blur-[1px]">
            <Loader2 className="h-9 w-9 animate-spin text-[#FB7299]" />
            <p className="mt-3 text-[14px] font-medium">
              {isPreparing ? '動画を読み込み中…' : 'バッファリング中…'}
            </p>
          </div>
        )}

        {/* Error Overlay */}
        {hlsError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 p-6 text-center text-white">
            <p className="max-w-md text-[14px] leading-relaxed text-white/95">{hlsError}</p>
            <button
              type="button"
              onClick={onRetryHls}
              className="mt-4 rounded-lg bg-[#FB7299] px-4 py-2 text-[13px] font-semibold text-white hover:bg-[#FC8BAB]"
            >
              再読み込み
            </button>
          </div>
        )}

        {/* Skip ±10s Feedback Indicator */}
        {skipFeedback && (
          <div
            key={skipFeedback.nonce}
            className={`pointer-events-none absolute top-1/2 -translate-y-1/2 rounded-full bg-black/70 px-4 py-2 text-[13px] font-semibold text-white backdrop-blur-xs tabular-nums ${
              skipFeedback.delta < 0 ? 'left-[18%] -translate-x-1/2' : 'right-[18%] translate-x-1/2'
            }`}
          >
            {skipFeedback.delta < 0 ? `${skipFeedback.delta}秒` : `+${skipFeedback.delta}秒`}
          </div>
        )}

        {/* Center Play indicator when paused */}
        {!isPlaying && !isPreparing && !hlsError && (
          <button
            type="button"
            aria-label="再生"
            onClick={togglePlay}
            className="absolute left-1/2 top-1/2 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition-transform hover:scale-105 hover:bg-[#FB7299]"
          >
            <Play className="h-7 w-7 translate-x-0.5 fill-white" />
          </button>
        )}

        {/* Bottom Controls Bar */}
        <div
          className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent px-3 pb-2.5 pt-10 transition-opacity duration-200 ${
            showControls || !isPlaying || openMenu ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {/* Seek Bar */}
          <div
            ref={progressRef}
            onClick={handleSeekClick}
            onMouseMove={handleSeekHover}
            onMouseLeave={() => setHoverTime(null)}
            className="group/bar relative mb-2 flex h-4 cursor-pointer items-center"
          >
            {hoverTime !== null && (
              <div
                className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-black/85 px-1.5 py-0.5 font-mono text-[11px] text-white tabular-nums"
                style={{ left: `${hoverX}%` }}
              >
                {formatSeconds(hoverTime)}
              </div>
            )}
            <div className="relative h-1 w-full rounded-full bg-white/30 transition-all group-hover/bar:h-1.5">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-white/45"
                style={{ width: `${pctBuffered}%` }}
              />
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-[#00AEEC]"
                style={{ width: `${pctPlayed}%` }}
              />
              <div
                className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00AEEC] ring-2 ring-white opacity-0 transition-opacity group-hover/bar:opacity-100"
                style={{ left: `${pctPlayed}%` }}
              />
            </div>
          </div>

          {/* Control Buttons Row */}
          <div className="flex items-center justify-between gap-2 text-white">
            <div className="flex items-center gap-1 sm:gap-2">
              <button
                type="button"
                aria-label="10秒戻す"
                title="10秒戻す (← / J)"
                onClick={(e) => {
                  e.stopPropagation();
                  skipBy(-10);
                }}
                className="relative flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
              >
                <RotateCcw className="h-4.5 w-4.5" />
                <span className="pointer-events-none absolute text-[8px] font-bold leading-none tabular-nums mt-[1px]">
                  10
                </span>
              </button>

              <button
                type="button"
                aria-label={isPlaying ? '一時停止' : '再生'}
                onClick={togglePlay}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
              >
                {isPlaying ? <Pause className="h-4.5 w-4.5" /> : <Play className="h-4.5 w-4.5 fill-white" />}
              </button>

              <button
                type="button"
                aria-label="10秒進める"
                title="10秒進める (→ / L)"
                onClick={(e) => {
                  e.stopPropagation();
                  skipBy(10);
                }}
                className="relative flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
              >
                <RotateCw className="h-4.5 w-4.5" />
                <span className="pointer-events-none absolute text-[8px] font-bold leading-none tabular-nums mt-[1px]">
                  10
                </span>
              </button>

              <span className="ml-1 font-mono text-[12px] text-white/95 tabular-nums whitespace-nowrap">
                {formatSeconds(currentTime)} <span className="text-white/55">/</span>{' '}
                {formatSeconds(totalDuration)}
              </span>
            </div>

            <div className="relative flex items-center gap-1 sm:gap-2">
              {/* Quality Switcher */}
              {job && job.videoQualities.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setOpenMenu((m) => (m === 'quality' ? null : 'quality'))}
                    className="h-7 rounded-md px-2 text-[12px] font-semibold hover:bg-white/15 whitespace-nowrap"
                  >
                    {job.audioOnly
                      ? '映像オフ'
                      : job.selectedVideo?.height
                        ? `${job.selectedVideo.height}P`
                        : '自動'}
                  </button>
                  {openMenu === 'quality' && (
                    <div className="absolute bottom-10 right-0 z-30 min-w-[124px] overflow-hidden rounded-lg border border-white/15 bg-[#18191C]/95 p-1 backdrop-blur-md">
                      {job.videoQualities.map((q) => {
                        const active = !job.audioOnly && job.selectedVideo?.formatId === q.formatId;
                        return (
                          <button
                            key={q.formatId}
                            type="button"
                            onClick={() => {
                              setOpenMenu(null);
                              if (!active) onSelectQuality(q.formatId);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[12px] whitespace-nowrap hover:bg-white/10 ${
                              active ? 'font-semibold text-[#00AEEC]' : 'text-white/90'
                            }`}
                          >
                            <span>{q.height ? `${q.height}P` : q.formatNote}</span>
                            {q.fps && q.fps >= 50 && (
                              <span className="text-[10px] text-white/60">{Math.round(q.fps)}fps</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Speed Switcher */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === 'speed' ? null : 'speed'))}
                  className="h-7 rounded-md px-2 text-[12px] font-medium hover:bg-white/15 whitespace-nowrap tabular-nums"
                >
                  {speed === 1 ? '倍速' : `${speed}x`}
                </button>
                {openMenu === 'speed' && (
                  <div className="absolute bottom-10 right-0 z-30 min-w-[78px] overflow-hidden rounded-lg border border-white/15 bg-[#18191C]/95 p-1 backdrop-blur-md">
                    {SPEEDS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => {
                          setSpeed(s);
                          setOpenMenu(null);
                        }}
                        className={`block w-full rounded-md px-2.5 py-1.5 text-center text-[12px] tabular-nums hover:bg-white/10 ${
                          speed === s ? 'font-semibold text-[#00AEEC]' : 'text-white/90'
                        }`}
                      >
                        {s}x
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Volume */}
              <div className="hidden sm:flex items-center gap-1 group/vol">
                <button
                  type="button"
                  aria-label={muted ? 'ミュート解除' : 'ミュート'}
                  onClick={() => setMuted((m) => !m)}
                  className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="h-4 w-4" />
                  ) : (
                    <Volume2 className="h-4 w-4" />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setVolume(val);
                    setMuted(val === 0);
                  }}
                  aria-label="音量"
                  className="h-1 w-16 accent-[#00AEEC] cursor-pointer"
                />
              </div>

              {/* Loop */}
              <button
                type="button"
                aria-label="ループ再生"
                title="ループ再生"
                onClick={() => setLoop((l) => !l)}
                className={`hidden sm:flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15 ${
                  loop ? 'text-[#00AEEC]' : 'text-white/85'
                }`}
              >
                <Repeat className="h-4 w-4" />
              </button>

              {/* PiP */}
              <button
                type="button"
                aria-label="ピクチャーインピクチャー"
                title="PiP"
                onClick={togglePiP}
                className="hidden sm:flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
              >
                <PictureInPicture2 className="h-4 w-4" />
              </button>

              {/* Theater Mode */}
              <button
                type="button"
                aria-label="ワイド画面切替"
                title="ワイド画面"
                onClick={onToggleTheater}
                className={`hidden lg:flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15 ${
                  theaterMode ? 'text-[#00AEEC]' : 'text-white/85'
                }`}
              >
                <RectangleHorizontal className="h-4 w-4" />
              </button>

              {/* Fullscreen */}
              <button
                type="button"
                aria-label={isFullscreen ? '全画面解除' : '全画面'}
                onClick={toggleFullscreen}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/15"
              >
                {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Signature Bilibili Danmaku Bar */}
      <div className="relative flex flex-wrap items-center justify-between gap-3 border-t border-[#E3E5E7] bg-white px-3.5 py-2.5">
        <div className="flex items-center gap-3 text-[12px] text-[#61666D] tabular-nums shrink-0">
          <span>
            <strong className="font-semibold text-[#18191C]">{danmaku.length}</strong> 件の弾幕
          </span>

          {/* Danmaku Toggle */}
          <button
            type="button"
            role="switch"
            aria-checked={dmSettings.enabled}
            onClick={() => onUpdateDmSettings({ ...dmSettings, enabled: !dmSettings.enabled })}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
              dmSettings.enabled ? 'bg-[#00AEEC]' : 'bg-[#C9CCD0]'
            }`}
          >
            <span
              className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white text-[9px] font-bold leading-[18px] text-center transition-transform ${
                dmSettings.enabled
                  ? 'translate-x-[22px] text-[#00AEEC]'
                  : 'translate-x-[3px] text-[#9499A0]'
              }`}
            >
              弾
            </span>
          </button>

          {/* Danmaku Settings Popover */}
          <div className="relative">
            <button
              type="button"
              aria-label="弾幕設定"
              onClick={() => setOpenMenu((m) => (m === 'dm' ? null : 'dm'))}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[#61666D] hover:bg-[#F1F2F3] hover:text-[#18191C]"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </button>
            {openMenu === 'dm' && (
              <div className="absolute bottom-9 left-0 z-30 w-64 rounded-xl border border-[#E3E5E7] bg-white p-3.5 shadow-xl text-[#18191C]">
                <h4 className="mb-3 text-[12px] font-semibold">弾幕の表示設定</h4>
                <div className="space-y-3 text-[12px]">
                  <label className="block">
                    <div className="mb-1 flex justify-between text-[#61666D]">
                      <span>不透明度</span>
                      <span className="tabular-nums">{Math.round(dmSettings.opacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.2}
                      max={1}
                      step={0.05}
                      value={dmSettings.opacity}
                      onChange={(e) =>
                        onUpdateDmSettings({ ...dmSettings, opacity: parseFloat(e.target.value) })
                      }
                      className="w-full accent-[#00AEEC]"
                    />
                  </label>
                  <label className="block">
                    <div className="mb-1 flex justify-between text-[#61666D]">
                      <span>表示エリア</span>
                      <span className="tabular-nums">{Math.round(dmSettings.area * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.25}
                      max={1}
                      step={0.25}
                      value={dmSettings.area}
                      onChange={(e) =>
                        onUpdateDmSettings({ ...dmSettings, area: parseFloat(e.target.value) })
                      }
                      className="w-full accent-[#00AEEC]"
                    />
                  </label>
                  <label className="block">
                    <div className="mb-1 flex justify-between text-[#61666D]">
                      <span>速度</span>
                      <span className="tabular-nums">{dmSettings.speed.toFixed(1)}x</span>
                    </div>
                    <input
                      type="range"
                      min={0.6}
                      max={1.8}
                      step={0.2}
                      value={dmSettings.speed}
                      onChange={(e) =>
                        onUpdateDmSettings({ ...dmSettings, speed: parseFloat(e.target.value) })
                      }
                      className="w-full accent-[#00AEEC]"
                    />
                  </label>
                  <label className="block">
                    <div className="mb-1 flex justify-between text-[#61666D]">
                      <span>文字サイズ</span>
                      <span className="tabular-nums">{dmSettings.fontSize}px</span>
                    </div>
                    <input
                      type="range"
                      min={14}
                      max={28}
                      step={2}
                      value={dmSettings.fontSize}
                      onChange={(e) =>
                        onUpdateDmSettings({ ...dmSettings, fontSize: parseInt(e.target.value, 10) })
                      }
                      className="w-full accent-[#00AEEC]"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Danmaku Input Form */}
        <form onSubmit={submitDanmaku} className="flex flex-1 items-center gap-1.5 min-w-[220px]">
          <div className="relative flex h-8 flex-1 items-center rounded-lg bg-[#F1F2F3] px-2">
            <div className="relative mr-1.5 shrink-0">
              <button
                type="button"
                aria-label="弾幕の色と位置"
                onClick={() => setOpenMenu((m) => (m === 'color' ? null : 'color'))}
                className="flex h-6 w-6 items-center justify-center rounded text-[#61666D] hover:bg-[#E3E5E7]"
              >
                <Settings2 className="h-3.5 w-3.5" />
              </button>
              {openMenu === 'color' && (
                <div className="absolute bottom-9 left-0 z-30 w-56 rounded-xl border border-[#E3E5E7] bg-white p-3 shadow-xl">
                  <div className="mb-2 text-[11px] font-semibold text-[#61666D]">表示位置</div>
                  <div className="mb-3 grid grid-cols-3 gap-1.5">
                    {([
                      { id: 1, label: 'スクロール' },
                      { id: 5, label: '上部固定' },
                      { id: 4, label: '下部固定' },
                    ] as const).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setDmMode(m.id)}
                        className={`rounded-md py-1 text-[11px] font-medium ${
                          dmMode === m.id
                            ? 'bg-[#00AEEC] text-white'
                            : 'bg-[#F1F2F3] text-[#61666D] hover:bg-[#E3E5E7]'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <div className="mb-2 text-[11px] font-semibold text-[#61666D]">カラー</div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {DM_COLORS.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        aria-label={hex}
                        onClick={() => setDmColor(hex)}
                        className={`h-6 w-full rounded border ${
                          dmColor === hex ? 'border-[#00AEEC] ring-2 ring-[#00AEEC]/40' : 'border-[#E3E5E7]'
                        }`}
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            <input
              type="text"
              value={dmInput}
              onChange={(e) => setDmInput(e.target.value)}
              maxLength={80}
              placeholder="弾幕を送信（このブラウザに保存）"
              className="w-full min-w-0 bg-transparent text-[13px] text-[#18191C] placeholder:text-[#9499A0] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={!dmInput.trim()}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#00AEEC] px-3.5 text-[12px] font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#40C5F1] disabled:bg-[#C9CCD0] disabled:cursor-not-allowed"
          >
            <Send className="h-3 w-3" />
            送信
          </button>
        </form>
      </div>
    </div>
  );
}
