import { Bookmark, Clock, Trash2, X } from 'lucide-react';
import type { FavoriteEntry, HistoryEntry } from '../types';
import { formatCount, formatRelativeDate, formatSeconds } from '../utils';
import { VideoThumbnail } from './VideoCard';

interface LibraryViewProps {
  mode: 'history' | 'favorites';
  history: HistoryEntry[];
  favorites: FavoriteEntry[];
  onOpenVideo: (bvid: string, page?: number) => void;
  onRemoveHistory: (bvid: string) => void;
  onClearHistory: () => void;
  onRemoveFavorite: (bvid: string) => void;
  onClearFavorites: () => void;
  onGoHome: () => void;
}

export function LibraryView({
  mode,
  history,
  favorites,
  onOpenVideo,
  onRemoveHistory,
  onClearHistory,
  onRemoveFavorite,
  onClearFavorites,
  onGoHome,
}: LibraryViewProps) {
  const isHistory = mode === 'history';
  const count = isHistory ? history.length : favorites.length;

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E3E5E7] pb-4">
        <div className="flex items-center gap-2.5">
          {isHistory ? (
            <Clock className="h-5 w-5 text-[#00AEEC]" />
          ) : (
            <Bookmark className="h-5 w-5 text-[#FB7299]" />
          )}
          <h1 className="text-[20px] font-semibold text-[#18191C]">
            {isHistory ? '視聴履歴' : 'お気に入り'}
          </h1>
          <span className="text-[13px] text-[#9499A0] tabular-nums">{count} 件</span>
        </div>

        {count > 0 && (
          <button
            type="button"
            onClick={isHistory ? onClearHistory : onClearFavorites}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E3E5E7] px-3 py-1.5 text-[13px] font-medium text-[#61666D] hover:bg-[#F1F2F3] hover:text-[#18191C]"
          >
            <Trash2 className="h-4 w-4" />
            すべて削除
          </button>
        )}
      </div>

      {count === 0 ? (
        <div className="mt-10 flex flex-col items-center justify-center rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] px-6 py-16 text-center">
          {isHistory ? (
            <Clock className="h-10 w-10 text-[#9499A0]" />
          ) : (
            <Bookmark className="h-10 w-10 text-[#9499A0]" />
          )}
          <p className="mt-3 text-[15px] font-medium text-[#18191C]">
            {isHistory ? '視聴履歴はまだありません' : 'お気に入りはまだありません'}
          </p>
          <p className="mt-1 text-[13px] text-[#61666D]">
            動画を視聴・保存するとこの端末のブラウザに記録されます。
          </p>
          <button
            type="button"
            onClick={onGoHome}
            className="mt-5 rounded-lg bg-[#00AEEC] px-5 py-2 text-[13px] font-semibold text-white hover:bg-[#40C5F1]"
          >
            ホームへ戻る
          </button>
        </div>
      ) : isHistory ? (
        <div className="mt-5 divide-y divide-[#E3E5E7]">
          {history.map((item) => {
            const pct =
              item.duration > 0 ? Math.min(100, Math.round((item.progress / item.duration) * 100)) : 0;
            return (
              <div
                key={item.bvid}
                className="group flex items-center gap-4 py-3.5 transition-colors hover:bg-[#F6F7F8]/70 px-2 rounded-lg"
              >
                <button
                  type="button"
                  onClick={() => onOpenVideo(item.bvid, item.page)}
                  className="relative aspect-video w-40 shrink-0 overflow-hidden rounded-lg bg-[#F1F2F3]"
                >
                  <VideoThumbnail src={item.pic} alt={item.title} />
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white tabular-nums">
                    {formatSeconds(item.duration)}
                  </span>
                  {pct > 0 && (
                    <div className="absolute inset-x-0 bottom-0 h-1 bg-white/30">
                      <div className="h-full bg-[#FB7299]" style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </button>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => onOpenVideo(item.bvid, item.page)}
                    className="line-clamp-2 text-left text-[15px] font-medium text-[#18191C] hover:text-[#00AEEC]"
                  >
                    {item.title}
                  </button>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[#61666D] tabular-nums">
                    <span>{item.ownerName}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {formatSeconds(item.progress)} まで再生（P{item.page}）
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#9499A0]">
                      {formatRelativeDate(Math.floor(item.watchedAt / 1000))}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="履歴から削除"
                  onClick={() => onRemoveHistory(item.bvid)}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#9499A0] hover:bg-[#E3E5E7] hover:text-[#18191C]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
          {favorites.map((fav) => (
            <div key={fav.bvid} className="group flex flex-col">
              <div
                role="button"
                tabIndex={0}
                onClick={() => onOpenVideo(fav.bvid)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onOpenVideo(fav.bvid);
                }}
                className="relative aspect-video w-full overflow-hidden rounded-lg bg-[#F1F2F3]"
              >
                <VideoThumbnail src={fav.pic} alt={fav.title} />
                <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white tabular-nums">
                  {formatSeconds(fav.duration)}
                </span>
                <button
                  type="button"
                  aria-label="お気に入り解除"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveFavorite(fav.bvid);
                  }}
                  className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md bg-black/65 text-white hover:bg-[#FB7299]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <button
                type="button"
                onClick={() => onOpenVideo(fav.bvid)}
                className="mt-2 line-clamp-2 text-left text-[14px] font-medium text-[#18191C] hover:text-[#00AEEC]"
              >
                {fav.title}
              </button>
              <div className="mt-1 flex items-center gap-2 text-[12px] text-[#9499A0] tabular-nums">
                <span className="truncate">{fav.ownerName}</span>
                <span aria-hidden="true">·</span>
                <span className="shrink-0">{formatCount(fav.view)}回再生</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
