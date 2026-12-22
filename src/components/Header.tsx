import { useEffect, useRef, useState } from 'react';
import { Bookmark, Clock, Flame, Link2, Search, Trash2, X } from 'lucide-react';
import type { HotwordItem } from '../types';
import { extractBiliIdFromInput } from '../utils';

interface HeaderProps {
  activeView: 'home' | 'search' | 'watch' | 'history' | 'favorites';
  searchQuery: string;
  hotwords: HotwordItem[];
  searchHistory: string[];
  onGoHome: (rid?: number) => void;
  onSearch: (keyword: string) => void;
  onOpenVideo: (bvid: string) => void;
  onOpenHistory: () => void;
  onOpenFavorites: () => void;
  onClearSearchHistory: () => void;
  onRemoveSearchHistoryItem: (term: string) => void;
}

function BiliLogoMark() {
  return (
    <svg
      width="26"
      height="24"
      viewBox="0 0 28 26"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M8.5 2L11.8 5.5M19.5 2L16.2 5.5"
        stroke="#FB7299"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <rect
        x="2"
        y="6"
        width="24"
        height="17"
        rx="4.5"
        stroke="#FB7299"
        strokeWidth="2.4"
        fill="#FB7299"
        fillOpacity="0.1"
      />
      <path d="M9.5 13L11.5 11.5M18.5 13L16.5 11.5" stroke="#FB7299" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M11.5 17C12.3 18 15.7 18 16.5 17" stroke="#FB7299" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function Header({
  activeView,
  searchQuery,
  hotwords,
  searchHistory,
  onGoHome,
  onSearch,
  onOpenVideo,
  onOpenHistory,
  onOpenFavorites,
  onClearSearchHistory,
  onRemoveSearchHistoryItem,
}: HeaderProps) {
  const [input, setInput] = useState(searchQuery);
  const [focused, setFocused] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setInput(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setFocused(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const submitQuery = (raw: string) => {
    const val = raw.trim();
    if (!val) return;
    setFocused(false);
    const directId = extractBiliIdFromInput(val);
    if (directId) {
      onOpenVideo(directId);
      return;
    }
    onSearch(val);
  };

  return (
    <header className="sticky top-0 z-40 h-16 w-full border-b border-[#E3E5E7] bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-6 lg:gap-8">
        {/* Zone 1: Brand + Primary Nav Links */}
        <div className="flex items-center gap-6 shrink-0">
          <button
            type="button"
            onClick={() => onGoHome(-1)}
            className="flex items-center gap-2 whitespace-nowrap shrink-0 text-[20px] font-bold tracking-tight text-[#FB7299] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00AEEC] rounded-md"
          >
            <BiliLogoMark />
            <span>bilibili</span>
          </button>

          <nav className="hidden xl:flex items-center gap-5 text-[14px] font-medium text-[#18191C]">
            <button
              type="button"
              onClick={() => onGoHome(-1)}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-[#00AEEC] ${
                activeView === 'home' ? 'text-[#00AEEC]' : ''
              }`}
            >
              ホーム
            </button>
            <button
              type="button"
              onClick={() => onGoHome(0)}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-[#00AEEC]"
            >
              ランキング
            </button>
            <button
              type="button"
              onClick={() => onGoHome(1)}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-[#00AEEC]"
            >
              アニメ
            </button>
            <button
              type="button"
              onClick={() => onGoHome(3)}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-[#00AEEC]"
            >
              音楽
            </button>
            <button
              type="button"
              onClick={() => onGoHome(4)}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-[#00AEEC]"
            >
              ゲーム
            </button>
          </nav>
        </div>

        {/* Zone 2: Signature Bilibili Search Bar */}
        <div ref={boxRef} className="relative flex-1 max-w-[520px] min-w-0">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitQuery(input);
            }}
            className={`flex h-10 w-full items-center rounded-lg border transition-colors ${
              focused
                ? 'border-[#C9CCD0] bg-white shadow-sm'
                : 'border-[#E3E5E7] bg-[#F1F2F3] hover:bg-white'
            }`}
          >
            <input
              type="text"
              value={input}
              onFocus={() => setFocused(true)}
              onChange={(e) => setInput(e.target.value)}
              placeholder="キーワード / BV番号 / 動画URLを入力"
              aria-label="bilibili動画を検索"
              className="h-full w-full min-w-0 bg-transparent pl-3.5 pr-2 text-[14px] text-[#18191C] placeholder:text-[#9499A0] focus:outline-none"
            />
            {input && (
              <button
                type="button"
                aria-label="クリア"
                onClick={() => setInput('')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[#9499A0] hover:bg-[#F1F2F3] hover:text-[#18191C]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="submit"
              aria-label="検索"
              className="mr-1 flex h-8 w-9 shrink-0 items-center justify-center rounded-md text-[#18191C] transition-colors hover:bg-[#E3E5E7] hover:text-[#00AEEC]"
            >
              <Search className="h-4 w-4" />
            </button>
          </form>

          {/* Dropdown: Direct BV Hint / History / Hot Search */}
          {focused && (
            <div className="absolute left-0 right-0 top-[46px] z-50 rounded-xl border border-[#E3E5E7] bg-white p-3 shadow-lg">
              {extractBiliIdFromInput(input) && (
                <button
                  type="button"
                  onClick={() => submitQuery(input)}
                  className="mb-2 flex w-full items-center gap-2 rounded-lg bg-[#00AEEC]/10 px-3 py-2 text-left text-[13px] font-medium text-[#00AEEC] hover:bg-[#00AEEC]/15"
                >
                  <Link2 className="h-4 w-4 shrink-0" />
                  <span className="truncate">
                    {extractBiliIdFromInput(input)} を直接開く
                  </span>
                </button>
              )}

              {searchHistory.length > 0 && (
                <div className="mb-3">
                  <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-[#61666D]">
                    <span>検索履歴</span>
                    <button
                      type="button"
                      onClick={onClearSearchHistory}
                      className="inline-flex items-center gap-1 text-[#9499A0] hover:text-[#18191C]"
                    >
                      <Trash2 className="h-3 w-3" />
                      クリア
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {searchHistory.map((term) => (
                      <div
                        key={term}
                        className="inline-flex items-center rounded-md bg-[#F1F2F3] text-[12px] text-[#18191C] hover:bg-[#E3E5E7]"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setInput(term);
                            submitQuery(term);
                          }}
                          className="px-2.5 py-1 hover:text-[#00AEEC]"
                        >
                          {term}
                        </button>
                        <button
                          type="button"
                          aria-label={`${term}を削除`}
                          onClick={() => onRemoveSearchHistoryItem(term)}
                          className="pr-1.5 text-[#9499A0] hover:text-[#18191C]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {hotwords.length > 0 && (
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[#61666D]">
                    <Flame className="h-3.5 w-3.5 text-[#FB7299]" aria-hidden="true" />
                    <span>急上昇ワード</span>
                  </div>
                  <div className="grid grid-cols-1 gap-0.5 sm:grid-cols-2">
                    {hotwords.slice(0, 10).map((hw, i) => (
                      <button
                        key={hw.keyword}
                        type="button"
                        onClick={() => {
                          setInput(hw.keyword);
                          submitQuery(hw.keyword);
                        }}
                        className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-[#18191C] transition-colors hover:bg-[#F1F2F3]"
                      >
                        <span
                          className={`w-4 shrink-0 text-center font-mono text-[12px] font-semibold tabular-nums ${
                            i < 3 ? 'text-[#FB7299]' : 'text-[#9499A0]'
                          }`}
                        >
                          {i + 1}
                        </span>
                        <span className="truncate">{hw.showName}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Zone 3: Quick Actions */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={onOpenFavorites}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors hover:bg-[#F1F2F3] ${
              activeView === 'favorites' ? 'text-[#FB7299]' : 'text-[#18191C]'
            }`}
          >
            <Bookmark className="h-4 w-4" aria-hidden="true" />
            <span className="hidden md:inline">お気に入り</span>
          </button>

          <button
            type="button"
            onClick={onOpenHistory}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors hover:bg-[#F1F2F3] ${
              activeView === 'history' ? 'text-[#00AEEC]' : 'text-[#18191C]'
            }`}
          >
            <Clock className="h-4 w-4" aria-hidden="true" />
            <span className="hidden md:inline">履歴</span>
          </button>
        </div>
      </div>
    </header>
  );
}
