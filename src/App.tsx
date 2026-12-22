import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { Header } from './components/Header';
import { HeroCarousel } from './components/HeroCarousel';
import { LibraryView } from './components/LibraryView';
import { SearchView } from './components/SearchView';
import { VideoCard, VideoCardSkeleton } from './components/VideoCard';
import { WatchView } from './components/WatchView';
import type {
  DanmakuSettings,
  FavoriteEntry,
  HistoryEntry,
  HotwordItem,
  SearchResponse,
  VideoCardItem,
  VideoDetail,
} from './types';
import {
  CHANNELS,
  loadDanmakuSettings,
  loadFavorites,
  loadHistory,
  loadSearchHistory,
  loadStringSet,
  saveDanmakuSettings,
  saveFavorites,
  saveHistory,
  saveSearchHistory,
  saveStringSet,
} from './utils';

type ViewMode = 'home' | 'search' | 'watch' | 'history' | 'favorites';

export default function App() {
  const [view, setView] = useState<ViewMode>('home');
  const [activeRid, setActiveRid] = useState<number>(-1); // -1 = popular feed

  // Home Feed
  const [feedVideos, setFeedVideos] = useState<VideoCardItem[]>([]);
  const [feedPage, setFeedPage] = useState(1);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedLoading, setFeedLoading] = useState(true);
  const [feedLoadingMore, setFeedLoadingMore] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);

  // Hotwords
  const [hotwords, setHotwords] = useState<HotwordItem[]>([]);

  // Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOrder, setSearchOrder] = useState('totalrank');
  const [searchDuration, setSearchDuration] = useState(0);
  const [searchPage, setSearchPage] = useState(1);
  const [searchData, setSearchData] = useState<SearchResponse | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Watch
  const [activeBvid, setActiveBvid] = useState<string>('');
  const [activeCid, setActiveCid] = useState<number | undefined>(undefined);
  const [activePage, setActivePage] = useState<number>(1);
  const [activeFormatId, setActiveFormatId] = useState<string | undefined>(undefined);
  const prefetchedRef = useRef<Set<string>>(new Set());
  const prefetchTimerRef = useRef<number | null>(null);

  // Persisted Local State
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory());
  const [favorites, setFavorites] = useState<FavoriteEntry[]>(() => loadFavorites());
  const [likes, setLikes] = useState<string[]>(() => loadStringSet('likes'));
  const [coins, setCoins] = useState<string[]>(() => loadStringSet('coins'));
  const [follows, setFollows] = useState<string[]>(() => loadStringSet('follows'));
  const [searchHistory, setSearchHistory] = useState<string[]>(() => loadSearchHistory());
  const [dmSettings, setDmSettings] = useState<DanmakuSettings>(() => loadDanmakuSettings());

  const favoritesSet = useMemo(() => new Set(favorites.map((f) => f.bvid)), [favorites]);
  const likesSet = useMemo(() => new Set(likes), [likes]);
  const coinsSet = useMemo(() => new Set(coins), [coins]);
  const followsSet = useMemo(() => new Set(follows), [follows]);

  // Fetch hotwords once
  useEffect(() => {
    fetch('/api/hotwords')
      .then((r) => r.json())
      .then((json) => {
        if (Array.isArray(json?.list)) setHotwords(json.list);
      })
      .catch(() => {});
  }, []);

  // Fetch home feed / ranking
  const loadFeed = useCallback(async (rid: number, pn: number, append = false) => {
    if (append) {
      setFeedLoadingMore(true);
    } else {
      setFeedLoading(true);
      setFeedError(null);
    }
    try {
      if (rid === -1) {
        const res = await fetch(`/api/popular?pn=${pn}&ps=25`);
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || '動画一覧の取得に失敗しました。');
        const items: VideoCardItem[] = Array.isArray(json?.list) ? json.list : [];
        setFeedVideos((prev) => (append ? [...prev, ...items.filter((x) => !prev.some((p) => p.bvid === x.bvid))] : items));
        setFeedHasMore(!json?.noMore && items.length > 0);
        setFeedPage(pn);
      } else {
        const res = await fetch(`/api/ranking?rid=${rid}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || 'ランキングの取得に失敗しました。');
        const items: VideoCardItem[] = Array.isArray(json?.list) ? json.list : [];
        setFeedVideos(items);
        setFeedHasMore(false);
        setFeedPage(1);
      }
    } catch (err: any) {
      if (!append) setFeedError(err?.message || '読み込みに失敗しました。');
    } finally {
      setFeedLoading(false);
      setFeedLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    loadFeed(activeRid, 1, false);
  }, [activeRid, loadFeed]);

  // Execute search
  const runSearch = useCallback(
    async (keyword: string, order: string, duration: number, page: number) => {
      const q = keyword.trim();
      if (!q) return;
      setSearchLoading(true);
      setSearchError(null);
      try {
        const params = new URLSearchParams({
          keyword: q,
          order,
          duration: String(duration),
          page: String(page),
        });
        const res = await fetch(`/api/search?${params.toString()}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || '検索に失敗しました。');
        setSearchData(json as SearchResponse);
      } catch (err: any) {
        setSearchError(err?.message || '検索エラーが発生しました。');
      } finally {
        setSearchLoading(false);
      }
    },
    [],
  );

  // Navigation Handlers
  const handleGoHome = (rid?: number) => {
    setView('home');
    if (typeof rid === 'number') setActiveRid(rid);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSearch = (keyword: string) => {
    const q = keyword.trim();
    if (!q) return;
    setSearchQuery(q);
    setSearchOrder('totalrank');
    setSearchDuration(0);
    setSearchPage(1);
    setView('search');

    const nextHist = [q, ...searchHistory.filter((t) => t !== q)].slice(0, 12);
    setSearchHistory(nextHist);
    saveSearchHistory(nextHist);

    runSearch(q, 'totalrank', 0, 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenVideo = (bvid: string, page = 1, formatId?: string, cid?: number) => {
    setActiveBvid(bvid);
    setActiveCid(cid);
    setActivePage(page);
    setActiveFormatId(formatId);
    setView('watch');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handlePrefetchVideo = useCallback((bvid: string, cid?: number) => {
    if (!bvid || prefetchedRef.current.has(bvid)) return;
    if (prefetchTimerRef.current) window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = window.setTimeout(() => {
      if (prefetchedRef.current.has(bvid)) return;
      prefetchedRef.current.add(bvid);
      fetch('/api/hls/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bvid, p: 1, cid: cid && cid > 0 ? cid : undefined }),
      }).catch(() => {});
    }, 280);
  }, []);

  // Persistence Handlers
  const handleToggleFavorite = (video: VideoCardItem) => {
    setFavorites((prev) => {
      const exists = prev.some((f) => f.bvid === video.bvid);
      const next = exists
        ? prev.filter((f) => f.bvid !== video.bvid)
        : [
            {
              bvid: video.bvid,
              title: video.title,
              pic: video.pic,
              ownerName: video.owner.name,
              duration: video.duration,
              view: video.stat.view,
              danmaku: video.stat.danmaku,
              savedAt: Date.now(),
            },
            ...prev,
          ];
      saveFavorites(next);
      return next;
    });
  };

  const handleRecordHistory = useCallback((video: VideoDetail, page: number, progress: number) => {
    setHistory((prev) => {
      const existing = prev.find((h) => h.bvid === video.bvid);
      const entry: HistoryEntry = {
        bvid: video.bvid,
        title: video.title,
        pic: video.pic,
        ownerName: video.owner.name,
        duration: video.duration,
        progress: progress > 0 ? progress : existing?.progress || 0,
        page,
        watchedAt: Date.now(),
      };
      const next = [entry, ...prev.filter((h) => h.bvid !== video.bvid)].slice(0, 100);
      saveHistory(next);
      return next;
    });
  }, []);

  const handleToggleLike = (bvid: string) => {
    setLikes((prev) => {
      const next = prev.includes(bvid) ? prev.filter((x) => x !== bvid) : [...prev, bvid];
      saveStringSet('likes', next);
      return next;
    });
  };

  const handleToggleCoin = (bvid: string) => {
    setCoins((prev) => {
      const next = prev.includes(bvid) ? prev.filter((x) => x !== bvid) : [...prev, bvid];
      saveStringSet('coins', next);
      return next;
    });
  };

  const handleToggleFollow = (mid: string) => {
    setFollows((prev) => {
      const next = prev.includes(mid) ? prev.filter((x) => x !== mid) : [...prev, mid];
      saveStringSet('follows', next);
      return next;
    });
  };

  const handleUpdateDmSettings = (next: DanmakuSettings) => {
    setDmSettings(next);
    saveDanmakuSettings(next);
  };

  const heroSlides = feedVideos.slice(0, 5);
  const sideVideos = feedVideos.slice(5, 11);
  const gridVideos = activeRid === -1 && feedVideos.length > 11 ? feedVideos.slice(11) : feedVideos;

  return (
    <div className="min-h-screen bg-white text-[#18191C] flex flex-col">
      <Header
        activeView={view}
        searchQuery={searchQuery}
        hotwords={hotwords}
        searchHistory={searchHistory}
        onGoHome={handleGoHome}
        onSearch={handleSearch}
        onOpenVideo={(id) => handleOpenVideo(id, 1)}
        onOpenHistory={() => setView('history')}
        onOpenFavorites={() => setView('favorites')}
        onClearSearchHistory={() => {
          setSearchHistory([]);
          saveSearchHistory([]);
        }}
        onRemoveSearchHistoryItem={(term) => {
          const next = searchHistory.filter((t) => t !== term);
          setSearchHistory(next);
          saveSearchHistory(next);
        }}
      />

      <main className="flex-1">
        {view === 'home' && (
          <div className="mx-auto max-w-[1440px] px-4 pb-12 pt-4 sm:px-6">
            {/* Authentic Bilibili Channel Bar */}
            <div className="mb-5 flex items-center justify-between gap-4 border-b border-[#E3E5E7] pb-3.5">
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                {CHANNELS.map((ch) => {
                  const active = activeRid === ch.rid;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => setActiveRid(ch.rid)}
                      className={`rounded-lg px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                        active
                          ? 'bg-[#FB7299] text-white'
                          : 'bg-[#F6F7F8] text-[#61666D] hover:bg-[#E3E5E7] hover:text-[#18191C]'
                      }`}
                    >
                      {ch.label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => loadFeed(activeRid, 1, false)}
                title="更新"
                className="hidden sm:inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[#E3E5E7] px-3 text-[12px] font-medium text-[#61666D] hover:bg-[#F1F2F3] hover:text-[#18191C]"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${feedLoading ? 'animate-spin' : ''}`} />
                更新
              </button>
            </div>

            {feedLoading ? (
              <div className="space-y-8">
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className="aspect-video rounded-xl bg-[#F1F2F3] animate-pulse lg:col-span-5 lg:aspect-auto lg:min-h-[300px]" />
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:col-span-7">
                    {Array.from({ length: 6 }).map((_, i) => (
                      <VideoCardSkeleton key={i} />
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <VideoCardSkeleton key={i} />
                  ))}
                </div>
              </div>
            ) : feedError ? (
              <div className="my-12 rounded-xl border border-[#E3E5E7] bg-[#F6F7F8] px-6 py-16 text-center">
                <p className="text-[15px] font-medium text-[#18191C]">{feedError}</p>
                <button
                  type="button"
                  onClick={() => loadFeed(activeRid, 1, false)}
                  className="mt-4 rounded-lg bg-[#00AEEC] px-5 py-2 text-[13px] font-semibold text-white hover:bg-[#40C5F1]"
                >
                  再読み込み
                </button>
              </div>
            ) : (
              <div className="space-y-8">
                {/* Popular Feed Hero Carousel + 6 Side Cards */}
                {activeRid === -1 && heroSlides.length > 0 && sideVideos.length >= 6 && (
                  <HeroCarousel
                    slides={heroSlides}
                    sideVideos={sideVideos}
                    favoritesSet={favoritesSet}
                    onOpen={(id, cid) => handleOpenVideo(id, 1, undefined, cid)}
                    onPrefetch={handlePrefetchVideo}
                    onToggleFavorite={handleToggleFavorite}
                  />
                )}

                {/* Section Header */}
                <div className="flex items-baseline justify-between">
                  <h1 className="text-[19px] font-semibold text-[#18191C]">
                    {activeRid === -1
                      ? '人気の動画'
                      : `${CHANNELS.find((c) => c.rid === activeRid)?.label || 'ランキング'} ランキング`}
                  </h1>
                </div>

                {/* Dense Responsive Video Grid */}
                <div className="grid grid-cols-1 gap-x-4 gap-y-7 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                  {gridVideos.map((video) => (
                    <VideoCard
                      key={video.bvid}
                      video={video}
                      isFavorited={favoritesSet.has(video.bvid)}
                      onOpen={(id, cid) => handleOpenVideo(id, 1, undefined, cid)}
                      onPrefetch={handlePrefetchVideo}
                      onToggleFavorite={handleToggleFavorite}
                    />
                  ))}
                </div>

                {/* Load More */}
                {activeRid === -1 && feedHasMore && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      disabled={feedLoadingMore}
                      onClick={() => loadFeed(-1, feedPage + 1, true)}
                      className="inline-flex h-10 items-center gap-2 rounded-lg border border-[#E3E5E7] bg-white px-7 text-[14px] font-medium text-[#18191C] hover:border-[#00AEEC] hover:text-[#00AEEC] disabled:opacity-60"
                    >
                      {feedLoadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
                      さらに読み込む
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {view === 'search' && (
          <SearchView
            keyword={searchQuery}
            order={searchOrder}
            duration={searchDuration}
            page={searchPage}
            loading={searchLoading}
            error={searchError}
            data={searchData}
            favoritesSet={favoritesSet}
            onChangeOrder={(order) => {
              setSearchOrder(order);
              setSearchPage(1);
              runSearch(searchQuery, order, searchDuration, 1);
            }}
            onChangeDuration={(dur) => {
              setSearchDuration(dur);
              setSearchPage(1);
              runSearch(searchQuery, searchOrder, dur, 1);
            }}
            onChangePage={(p) => {
              setSearchPage(p);
              runSearch(searchQuery, searchOrder, searchDuration, p);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            onOpenVideo={(id) => handleOpenVideo(id, 1)}
            onToggleFavorite={handleToggleFavorite}
            onRetry={() => runSearch(searchQuery, searchOrder, searchDuration, searchPage)}
          />
        )}

        {view === 'watch' && activeBvid && (
          <WatchView
            bvid={activeBvid}
            initialCid={activeCid}
            initialPage={activePage}
            initialFormatId={activeFormatId}
            dmSettings={dmSettings}
            isLiked={likesSet.has(activeBvid)}
            isCoined={coinsSet.has(activeBvid)}
            isFavorited={favoritesSet.has(activeBvid)}
            followedMids={followsSet}
            onUpdateDmSettings={handleUpdateDmSettings}
            onToggleLike={handleToggleLike}
            onToggleCoin={handleToggleCoin}
            onToggleFavorite={handleToggleFavorite}
            onToggleFollow={handleToggleFollow}
            onOpenVideo={(id, p) => handleOpenVideo(id, p || 1)}
            onSearchTag={handleSearch}
            onRecordHistory={handleRecordHistory}
            onBack={() => setView('home')}
          />
        )}

        {(view === 'history' || view === 'favorites') && (
          <LibraryView
            mode={view}
            history={history}
            favorites={favorites}
            onOpenVideo={(id, p) => handleOpenVideo(id, p || 1)}
            onRemoveHistory={(bvid) => {
              const next = history.filter((h) => h.bvid !== bvid);
              setHistory(next);
              saveHistory(next);
            }}
            onClearHistory={() => {
              setHistory([]);
              saveHistory([]);
            }}
            onRemoveFavorite={(bvid) => {
              const next = favorites.filter((f) => f.bvid !== bvid);
              setFavorites(next);
              saveFavorites(next);
            }}
            onClearFavorites={() => {
              setFavorites([]);
              saveFavorites([]);
            }}
            onGoHome={() => handleGoHome(-1)}
          />
        )}
      </main>

      <footer className="mt-12 border-t border-[#E3E5E7] bg-[#F6F7F8] py-6">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-end gap-3 px-4 text-[12px] text-[#9499A0] sm:px-6">
          <span>お気に入り・視聴履歴・投稿弾幕はこのブラウザ内に保存されます</span>
        </div>
      </footer>
    </div>
  );
}
