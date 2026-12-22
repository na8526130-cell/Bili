import { useEffect, useState } from 'react';
import { Bookmark, BookmarkCheck, MessageSquareText, Play, Tv } from 'lucide-react';
import type { VideoCardItem } from '../types';
import { formatCount, formatRelativeDate } from '../utils';

interface VideoCardProps {
  video: VideoCardItem;
  isFavorited?: boolean;
  onOpen: (bvid: string, cid?: number) => void;
  onPrefetch?: (bvid: string, cid?: number) => void;
  onToggleFavorite?: (video: VideoCardItem) => void;
  compact?: boolean;
}

const b64Resolved = new Map<string, string>();
const b64InFlight = new Map<string, Promise<string>>();
let b64PendingQueue: Array<{
  key: string;
  url: string;
  spec: string;
  resolve: (uri: string) => void;
}> = [];
let b64FlushTimer: number | null = null;

function flushBase64Queue() {
  b64FlushTimer = null;
  const batch = b64PendingQueue.splice(0, 24);
  if (batch.length === 0) return;
  if (b64PendingQueue.length > 0) {
    b64FlushTimer = window.setTimeout(flushBase64Queue, 16);
  }

  const items = batch.map((b) => ({ url: b.url, spec: b.spec }));
  fetch('/api/images/base64', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  })
    .then((r) => (r.ok ? r.json() : { map: {} }))
    .then((json) => {
      const map: Record<string, string> = json?.map || {};
      for (const entry of batch) {
        const uri = map[entry.url] || '';
        if (uri) b64Resolved.set(entry.key, uri);
        b64InFlight.delete(entry.key);
        entry.resolve(uri);
      }
    })
    .catch(() => {
      for (const entry of batch) {
        b64InFlight.delete(entry.key);
        entry.resolve('');
      }
    });
}

function requestBase64Image(src: string, spec = '480w_270h_1c.webp'): Promise<string> {
  const key = `${spec}|${src}`;
  const cached = b64Resolved.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = b64InFlight.get(key);
  if (existing) return existing;

  const p = new Promise<string>((resolve) => {
    b64PendingQueue.push({ key, url: src, spec, resolve });
    if (b64FlushTimer === null) {
      b64FlushTimer = window.setTimeout(flushBase64Queue, 16);
    }
  });
  b64InFlight.set(key, p);
  return p;
}

export function useBase64Image(src: string, spec = '480w_270h_1c.webp'): {
  dataUri: string;
  failed: boolean;
} {
  const needsBatch = Boolean(src && src.startsWith('/api/image?url='));
  const key = needsBatch ? `${spec}|${src}` : src;
  const [state, setState] = useState<{ dataUri: string; failed: boolean }>(() => {
    if (!src) return { dataUri: '', failed: true };
    if (!needsBatch) return { dataUri: src, failed: false };
    const hit = b64Resolved.get(key);
    return hit ? { dataUri: hit, failed: false } : { dataUri: '', failed: false };
  });

  useEffect(() => {
    if (!src) {
      setState({ dataUri: '', failed: true });
      return;
    }
    if (!needsBatch) {
      setState({ dataUri: src, failed: false });
      return;
    }
    const hit = b64Resolved.get(key);
    if (hit) {
      setState({ dataUri: hit, failed: false });
      return;
    }
    let active = true;
    setState({ dataUri: '', failed: false });
    requestBase64Image(src, spec).then((uri) => {
      if (!active) return;
      if (uri) setState({ dataUri: uri, failed: false });
      else setState({ dataUri: '', failed: true });
    });
    return () => {
      active = false;
    };
  }, [src, spec, key, needsBatch]);

  return state;
}

export function VideoThumbnail({
  src,
  alt,
  className = '',
  spec = '480w_270h_1c.webp',
}: {
  src: string;
  alt: string;
  className?: string;
  spec?: '96w_96h_1c.webp' | '480w_270h_1c.webp' | '800w_450h_1c.webp' | '960w_540h_1c.webp';
}) {
  const { dataUri, failed } = useBase64Image(src, spec);
  const [imgErr, setImgErr] = useState(false);

  useEffect(() => {
    setImgErr(false);
  }, [dataUri]);

  if (!src || failed || imgErr || !dataUri) {
    return (
      <div
        className={`flex items-center justify-center bg-gradient-to-br from-[#F1F2F3] via-[#E9ECF0] to-[#F9E7EE] text-[#9499A0] ${className}`}
      >
        <Tv className="h-8 w-8 opacity-60" aria-hidden="true" />
      </div>
    );
  }

  return (
    <img
      src={dataUri}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setImgErr(true)}
      className={`h-full w-full object-cover ${className}`}
    />
  );
}

export function VideoCard({
  video,
  isFavorited = false,
  onOpen,
  onPrefetch,
  onToggleFavorite,
  compact = false,
}: VideoCardProps) {
  return (
    <article
      className="group flex flex-col"
      onMouseEnter={() => {
        if (onPrefetch) onPrefetch(video.bvid, video.cid);
      }}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(video.bvid, video.cid)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(video.bvid, video.cid);
          }
        }}
        className="relative aspect-video w-full overflow-hidden rounded-lg bg-[#F1F2F3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00AEEC]"
      >
        <VideoThumbnail
          src={video.pic}
          alt={video.title}
          className="transition-transform duration-300 ease-out group-hover:scale-[1.03]"
        />

        {/* Measured bottom scrim matching Bilibili video card */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/80 via-black/35 to-transparent px-2.5 pb-1.5 pt-6 text-[12px] font-medium text-white tabular-nums">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1">
              <Play className="h-3 w-3 fill-white/90 text-white" aria-hidden="true" />
              {formatCount(video.stat.view)}
            </span>
            {!compact && (
              <span className="inline-flex items-center gap-1">
                <MessageSquareText className="h-3 w-3 text-white/90" aria-hidden="true" />
                {formatCount(video.stat.danmaku)}
              </span>
            )}
          </div>
          <span className="font-mono text-[11px]">{video.durationText}</span>
        </div>

        {/* Hover quick-save button */}
        {onToggleFavorite && (
          <button
            type="button"
            title={isFavorited ? 'お気に入り解除' : '後で見る・お気に入り'}
            aria-label={isFavorited ? 'お気に入り解除' : 'お気に入りに追加'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleFavorite(video);
            }}
            className={`absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md bg-black/65 text-white backdrop-blur-xs transition-opacity duration-150 hover:bg-[#FB7299] ${
              isFavorited ? 'opacity-100 bg-[#FB7299]' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
            }`}
          >
            {isFavorited ? (
              <BookmarkCheck className="h-3.5 w-3.5" />
            ) : (
              <Bookmark className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      <div className={compact ? 'mt-1.5' : 'mt-2.5'}>
        <button
          type="button"
          onClick={() => onOpen(video.bvid, video.cid)}
          className={`line-clamp-2 w-full text-left font-medium text-[#18191C] transition-colors duration-150 hover:text-[#00AEEC] focus-visible:outline-none focus-visible:text-[#00AEEC] ${
            compact ? 'text-[13px] leading-[18px]' : 'text-[14px] leading-[20px]'
          }`}
          title={video.title}
        >
          {video.title}
        </button>

        <div className="mt-1 flex items-center gap-1.5 truncate text-[12px] text-[#9499A0]">
          <span className="inline-flex h-[14px] shrink-0 items-center rounded-[3px] border border-[#C9CCD0] px-1 text-[10px] leading-none font-medium text-[#61666D]">
            UP
          </span>
          <span className="truncate">{video.owner.name}</span>
          {video.pubdate > 0 && !compact && (
            <>
              <span aria-hidden="true">·</span>
              <span className="shrink-0 tabular-nums">{formatRelativeDate(video.pubdate)}</span>
            </>
          )}
        </div>
      </div>
    </article>
  );
}

export function VideoCardSkeleton() {
  return (
    <div className="flex flex-col animate-pulse">
      <div className="aspect-video w-full rounded-lg bg-[#F1F2F3]" />
      <div className="mt-2.5 h-4 w-[92%] rounded bg-[#F1F2F3]" />
      <div className="mt-1.5 h-4 w-[65%] rounded bg-[#F1F2F3]" />
      <div className="mt-2 h-3 w-[48%] rounded bg-[#F1F2F3]" />
    </div>
  );
}
