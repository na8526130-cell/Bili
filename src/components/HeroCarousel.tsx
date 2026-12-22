import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageSquareText, Play } from 'lucide-react';
import type { VideoCardItem } from '../types';
import { formatCount } from '../utils';
import { VideoCard, VideoThumbnail } from './VideoCard';

interface HeroCarouselProps {
  slides: VideoCardItem[];
  sideVideos: VideoCardItem[];
  favoritesSet: Set<string>;
  onOpen: (bvid: string, cid?: number) => void;
  onPrefetch?: (bvid: string, cid?: number) => void;
  onToggleFavorite: (video: VideoCardItem) => void;
}

export function HeroCarousel({
  slides,
  sideVideos,
  favoritesSet,
  onOpen,
  onPrefetch,
  onToggleFavorite,
}: HeroCarouselProps) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  const count = slides.length;

  useEffect(() => {
    if (count <= 1 || paused) return;
    const timer = setInterval(() => {
      setIndex((prev) => (prev + 1) % count);
    }, 5500);
    return () => clearInterval(timer);
  }, [count, paused]);

  if (count === 0) return null;
  const active = slides[index % count];

  return (
    <section className="grid grid-cols-1 gap-4 lg:grid-cols-12 items-stretch">
      {/* Left: Classic Bilibili Carousel */}
      <div
        className="group relative aspect-video overflow-hidden rounded-xl bg-[#18191C] lg:col-span-5 lg:aspect-auto lg:min-h-[300px]"
        onMouseEnter={() => {
          setPaused(true);
          if (onPrefetch) onPrefetch(active.bvid, active.cid);
        }}
        onMouseLeave={() => setPaused(false)}
      >
        <button
          type="button"
          onClick={() => onOpen(active.bvid, active.cid)}
          className="relative block h-full w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00AEEC]"
        >
          <VideoThumbnail
            src={active.pic}
            alt={active.title}
            className="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.02]"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-transparent" />
          <div className="absolute inset-x-0 bottom-0 p-4 pb-9 sm:p-5 sm:pb-10 text-white">
            <h2 className="line-clamp-2 text-[17px] sm:text-[19px] font-semibold leading-snug tracking-tight">
              {active.title}
            </h2>
            <div className="mt-2 flex items-center gap-3 text-[12px] text-white/85 tabular-nums">
              <span className="truncate max-w-[160px]">{active.owner.name}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 shrink-0">
                <Play className="h-3 w-3 fill-white/90" aria-hidden="true" />
                {formatCount(active.stat.view)}
              </span>
              <span className="inline-flex items-center gap-1 shrink-0">
                <MessageSquareText className="h-3 w-3" aria-hidden="true" />
                {formatCount(active.stat.danmaku)}
              </span>
            </div>
          </div>
        </button>

        {/* Carousel Controls */}
        {count > 1 && (
          <>
            <button
              type="button"
              aria-label="前のスライド"
              onClick={(e) => {
                e.stopPropagation();
                setIndex((prev) => (prev - 1 + count) % count);
              }}
              className="absolute left-3 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg bg-black/45 text-white opacity-0 backdrop-blur-xs transition-opacity hover:bg-black/70 group-hover:opacity-100 focus-visible:opacity-100"
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button
              type="button"
              aria-label="次のスライド"
              onClick={(e) => {
                e.stopPropagation();
                setIndex((prev) => (prev + 1) % count);
              }}
              className="absolute right-3 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg bg-black/45 text-white opacity-0 backdrop-blur-xs transition-opacity hover:bg-black/70 group-hover:opacity-100 focus-visible:opacity-100"
            >
              <ChevronRight className="h-5 w-5" />
            </button>
            <div className="absolute bottom-3.5 left-5 flex items-center gap-2">
              {slides.map((s, i) => (
                <button
                  key={s.bvid}
                  type="button"
                  aria-label={`スライド ${i + 1}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIndex(i);
                  }}
                  className={`h-2 rounded-full transition-all duration-200 ${
                    i === index ? 'w-5 bg-white' : 'w-2 bg-white/45 hover:bg-white/75'
                  }`}
                />
              ))}
            </div>
          </>
        )}
      </div>

      {/* Right: 6-card Quick Trending Grid (2x3) */}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:col-span-7">
        {sideVideos.slice(0, 6).map((v) => (
          <VideoCard
            key={v.bvid}
            video={v}
            compact
            isFavorited={favoritesSet.has(v.bvid)}
            onOpen={onOpen}
            onPrefetch={onPrefetch}
            onToggleFavorite={onToggleFavorite}
          />
        ))}
      </div>
    </section>
  );
}
