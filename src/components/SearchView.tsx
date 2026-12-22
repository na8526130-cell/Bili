import { ChevronLeft, ChevronRight, SearchX } from 'lucide-react';
import type { SearchResponse, VideoCardItem } from '../types';
import { VideoCard, VideoCardSkeleton } from './VideoCard';

interface SearchViewProps {
  keyword: string;
  order: string;
  duration: number;
  page: number;
  loading: boolean;
  error: string | null;
  data: SearchResponse | null;
  favoritesSet: Set<string>;
  onChangeOrder: (order: string) => void;
  onChangeDuration: (dur: number) => void;
  onChangePage: (page: number) => void;
  onOpenVideo: (bvid: string) => void;
  onToggleFavorite: (video: VideoCardItem) => void;
  onRetry: () => void;
}

const ORDER_TABS = [
  { id: 'totalrank', label: '総合順' },
  { id: 'click', label: '再生回数が多い' },
  { id: 'pubdate', label: '新着順' },
  { id: 'dm', label: '弾幕が多い' },
  { id: 'stow', label: 'お気に入りが多い' },
];

const DURATION_TABS = [
  { id: 0, label: 'すべて' },
  { id: 1, label: '10分未満' },
  { id: 2, label: '10〜30分' },
  { id: 3, label: '30〜60分' },
  { id: 4, label: '60分以上' },
];

export function SearchView({
  keyword,
  order,
  duration,
  page,
  loading,
  error,
  data,
  favoritesSet,
  onChangeOrder,
  onChangeDuration,
  onChangePage,
  onOpenVideo,
  onToggleFavorite,
  onRetry,
}: SearchViewProps) {
  const numPages = data?.numPages || 1;

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
      {/* Header Summary */}
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#E3E5E7] pb-4">
        <h1 className="text-[20px] font-semibold text-[#18191C]">
          「<span className="text-[#00AEEC]">{keyword}</span>」の検索結果
        </h1>
        {data && !loading && (
          <span className="text-[13px] text-[#9499A0] tabular-nums">
            約 {data.numResults.toLocaleString('ja-JP')} 件
          </span>
        )}
      </div>

      {/* Filter Bars */}
      <div className="mt-4 flex flex-col gap-3 border-b border-[#E3E5E7] pb-4">
        <div className="flex flex-wrap items-center gap-1.5">
          {ORDER_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onChangeOrder(t.id)}
              className={`rounded-lg px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                order === t.id
                  ? 'bg-[#00AEEC]/12 text-[#00AEEC]'
                  : 'text-[#61666D] hover:bg-[#F1F2F3] hover:text-[#18191C]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[12px] text-[#9499A0]">再生時間:</span>
          {DURATION_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onChangeDuration(t.id)}
              className={`rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap transition-colors ${
                duration === t.id
                  ? 'bg-[#18191C] text-white'
                  : 'bg-[#F6F7F8] text-[#61666D] hover:bg-[#E3E5E7] hover:text-[#18191C]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Results Grid */}
      {loading ? (
        <div className="mt-6 grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {Array.from({ length: 15 }).map((_, i) => (
            <VideoCardSkeleton key={i} />
          ))}
        </div>
      ) : error ? (
        <div className="mt-12 flex flex-col items-center justify-center rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] px-6 py-14 text-center">
          <SearchX className="h-10 w-10 text-[#9499A0]" />
          <p className="mt-3 text-[15px] font-medium text-[#18191C]">{error}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 rounded-lg bg-[#00AEEC] px-5 py-2 text-[13px] font-semibold text-white hover:bg-[#40C5F1]"
          >
            再試行
          </button>
        </div>
      ) : !data || data.results.length === 0 ? (
        <div className="mt-12 flex flex-col items-center justify-center rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] px-6 py-14 text-center">
          <SearchX className="h-10 w-10 text-[#9499A0]" />
          <p className="mt-3 text-[15px] font-medium text-[#18191C]">
            一致する動画が見つかりませんでした
          </p>
          <p className="mt-1 text-[13px] text-[#61666D]">
            別のキーワードを試すか、BV番号・URLを直接入力してください。
          </p>
        </div>
      ) : (
        <>
          <div className="mt-6 grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {data.results.map((video) => (
              <VideoCard
                key={video.bvid}
                video={video}
                isFavorited={favoritesSet.has(video.bvid)}
                onOpen={onOpenVideo}
                onToggleFavorite={onToggleFavorite}
              />
            ))}
          </div>

          {/* Pagination */}
          {numPages > 1 && (
            <div className="mt-10 flex items-center justify-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => onChangePage(page - 1)}
                className="inline-flex h-9 items-center gap-1 rounded-lg border border-[#E3E5E7] bg-white px-3 text-[13px] font-medium text-[#18191C] hover:bg-[#F1F2F3] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="h-4 w-4" />
                前へ
              </button>

              <span className="px-4 font-mono text-[13px] text-[#61666D] tabular-nums">
                {page} / {numPages}
              </span>

              <button
                type="button"
                disabled={page >= numPages}
                onClick={() => onChangePage(page + 1)}
                className="inline-flex h-9 items-center gap-1 rounded-lg border border-[#E3E5E7] bg-white px-3 text-[13px] font-medium text-[#18191C] hover:bg-[#F1F2F3] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                次へ
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
