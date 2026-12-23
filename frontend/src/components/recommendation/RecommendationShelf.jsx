import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  ThumbsUp,
  ThumbsDown,
  MoreHorizontal,
  RefreshCw,
  Play,
  Pause,
  Sparkles,
  ListPlus,
  EyeOff,
  UserX,
  CloudOff,
  SlidersHorizontal,
} from 'lucide-react';
import { useAudio } from '../../hooks/useAudio.js';
import CoverImage from '../shared/CoverImage.jsx';
import { buildSongKey, normalizeArtist } from '../../recommendation/normalize.js';
import {
  deriveMadeForYouTitle,
  toPlayableTrack,
  formatDurationMs,
  MOOD_DISPLAY_META,
} from '../../recommendation/uiHelpers.js';

/**
 * Reusable recommendation shelf used for both "Made for you" (with dynamic mood/favorites title)
 * and "Because you liked <Track>" shelves across Desktop Web and Standalone Android.
 */
export default function RecommendationShelf({
  shelfId,
  title: explicitTitle = '',
  subtitle = '',
  isPrimary = false,
  singleColumn = false,
  items = [],
  effectiveMood = 'unspecified',
  profileSummary = null,
  usedStaleCache = false,
  upvotedKeys = new Set(),
  loading = false,
  isRefreshing = false,
  onRefresh,
  onFeedback,
  onImpression,
}) {
  const {
    playTrack,
    addToQueue,
    currentTrack,
    isPlaying,
    togglePlay,
    showToast,
    unlock,
  } = useAudio();

  const [openMenuId, setOpenMenuId] = useState(null);
  const menuContainerRef = useRef(null);

  const playableItems = useMemo(
    () =>
      (Array.isArray(items) ? items : [])
        .map((item) => toPlayableTrack(item, { recOrigin: 'rec_shelf' }))
        .filter(Boolean),
    [items]
  );

  // Close overflow popover on outside click or Escape
  useEffect(() => {
    if (!openMenuId) return undefined;
    const handleOutside = (e) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target)
      ) {
        setOpenMenuId(null);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [openMenuId]);

  // Log shelf impression once per deduplicated render batch
  useEffect(() => {
    if (!shelfId || !Array.isArray(items) || items.length === 0) return;
    onImpression?.(shelfId, items);
  }, [shelfId, items, onImpression]);

  const resolvedTitle =
    explicitTitle ||
    deriveMadeForYouTitle({
      effectiveMood,
      profileSummary,
      items,
    });

  if (loading && playableItems.length === 0) {
    return (
      <section className="sc-card p-4 rounded-2xl border border-white/10">
        <div className="flex items-center justify-between mb-3">
          <div className="h-4 w-44 rounded bg-white/10 sc-shimmer" />
          <div className="h-8 w-8 rounded-full bg-white/5 sc-shimmer" />
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-16 rounded-xl bg-white/[0.04] border border-white/5 sc-shimmer"
            />
          ))}
        </div>
      </section>
    );
  }

  if (playableItems.length === 0) {
    return null;
  }

  const moodMeta =
    effectiveMood !== 'unspecified' ? MOOD_DISPLAY_META[effectiveMood] : null;

  const handlePlayItem = (playableTrack) => {
    if (typeof unlock === 'function') {
      unlock();
    }
    const isCurrent =
      currentTrack &&
      (currentTrack.videoId === playableTrack.videoId ||
        currentTrack.id === playableTrack.id);
    if (isCurrent) {
      togglePlay();
      return;
    }
    playTrack(playableTrack, {
      origin: 'rec_shelf',
      queue: playableItems,
    });
  };

  const handleFeedbackClick = (e, rawItem, action, toastText) => {
    e.stopPropagation();
    setOpenMenuId(null);
    onFeedback?.(rawItem, action);
    if (toastText) {
      showToast?.(toastText);
    }
  };

  return (
    <section
      aria-label={resolvedTitle}
      className="sc-card p-2.5 sm:p-4 rounded-2xl border border-white/10 flex flex-col gap-3"
    >
      {/* Shelf Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <Sparkles
            className="w-4 h-4 text-[#22c55e] shrink-0"
            aria-hidden="true"
          />
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-[#F4F4F2] truncate">
                {resolvedTitle}
              </h2>
              {isPrimary && moodMeta && (
                <span className="shrink-0 px-2 py-0.5 rounded-full bg-[#22c55e]/15 border border-[#22c55e]/30 text-[10px] font-medium text-[#22c55e]">
                  {moodMeta.emoji} {moodMeta.label}
                </span>
              )}
              {usedStaleCache && (
                <span
                  title="Showing cached recommendations while offline or rate-limited"
                  className="shrink-0 px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-[10px] font-mono text-[#8A8A8E] flex items-center gap-1"
                >
                  <CloudOff className="w-2.5 h-2.5" aria-hidden="true" />
                  <span>Offline cache</span>
                </span>
              )}
            </div>
            {subtitle && (
              <p className="text-[11px] text-[#8A8A8E] truncate mt-0.5">
                {subtitle}
              </p>
            )}
          </div>
        </div>

        {isPrimary && typeof onRefresh === 'function' && (
          <button
            type="button"
            onClick={() => onRefresh()}
            disabled={isRefreshing}
            aria-label="Refresh recommendations"
            title="Refresh recommendations"
            className="shrink-0 min-w-[36px] min-h-[36px] px-2.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-[#F4F4F2] text-xs font-medium flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-[#22c55e]' : ''}`}
              aria-hidden="true"
            />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        )}
      </div>

      {/* Shelf Items Grid */}
      <div className={singleColumn ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-1 xl:grid-cols-2 gap-2'}>
        {playableItems.map((playable, idx) => {
          const rawItem = items[idx] || playable;
          const identity = buildSongKey(rawItem);
          const voteKey = rawItem.songKey || identity.songKey || playable.videoId;
          const isUpvoted =
            upvotedKeys instanceof Set
              ? upvotedKeys.has(voteKey)
              : Array.isArray(upvotedKeys) && upvotedKeys.includes(voteKey);

          const isCurrent =
            currentTrack &&
            (currentTrack.videoId === playable.videoId ||
              currentTrack.id === playable.id);
          const isCurrentPlaying = isCurrent && isPlaying;
          const rowMenuKey = `${shelfId}::${playable.videoId}::${idx}`;
          const isMenuOpen = openMenuId === rowMenuKey;

          const artistDisplay =
            normalizeArtist(playable.artist).primaryArtist ||
            playable.artist ||
            'Unknown Artist';
          const durationLabel =
            playable.durationFormatted ||
            formatDurationMs(playable.durationMs);

          return (
            <div
              key={`${playable.videoId}-${idx}`}
              onClick={() => handlePlayItem(playable)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handlePlayItem(playable);
                }
              }}
              aria-label={`Play ${playable.title} by ${playable.artist}`}
              className={`relative rounded-xl p-2 sm:p-2.5 flex items-center justify-between gap-2 border transition cursor-pointer select-none ${
                isCurrent
                  ? 'bg-[#22c55e]/10 border-[#22c55e]/50 shadow-[0_0_16px_rgba(34,197,94,0.12)]'
                  : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/[0.06]'
              }`}
            >
              {/* Artwork + Text Metadata */}
              <div className="flex items-center gap-2.5 flex-1 min-w-0">
                <div className="relative w-11 h-11 rounded-lg overflow-hidden border border-white/10 bg-black/40 shrink-0">
                  <CoverImage
                    src={playable.cover}
                    alt=""
                    iconSize="w-4 h-4"
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                  <div className="absolute inset-0 bg-black/35 flex items-center justify-center opacity-90">
                    {isCurrentPlaying ? (
                      <Pause
                        className="w-4 h-4 text-[#22c55e] fill-current"
                        aria-hidden="true"
                      />
                    ) : (
                      <Play
                        className="w-4 h-4 text-white fill-current ml-0.5"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                </div>

                <div className="flex-1 min-w-0">
                  <p
                    className={`text-xs sm:text-sm font-semibold truncate ${
                      isCurrent ? 'text-[#22c55e]' : 'text-[#F4F4F2]'
                    }`}
                  >
                    {playable.title}
                  </p>
                  <p className="text-[11px] text-[#8A8A8E] truncate">
                    {playable.artist} · {durationLabel}
                  </p>
                  {rawItem.reason && (
                    <p
                      title={rawItem.reason}
                      className="text-[10px] text-[#22c55e]/85 truncate mt-0.5"
                    >
                      {rawItem.reason}
                    </p>
                  )}
                </div>
              </div>

              {/* Always-reachable feedback controls (never hidden behind hover) */}
              <div
                className="flex items-center gap-0.5 sm:gap-1 shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={(e) =>
                    handleFeedbackClick(
                      e,
                      rawItem,
                      'thumbs_up',
                      `More like "${playable.title}"`
                    )
                  }
                  aria-label={`More like ${playable.title}`}
                  aria-pressed={isUpvoted}
                  title="More like this"
                  className={`shrink-0 min-w-[34px] min-h-[34px] sm:min-w-[36px] sm:min-h-[36px] rounded-full flex items-center justify-center transition cursor-pointer ${
                    isUpvoted
                      ? 'bg-[#22c55e]/20 text-[#22c55e] border border-[#22c55e]/40'
                      : 'text-[#8A8A8E] hover:text-[#F4F4F2] hover:bg-white/10'
                  }`}
                >
                  <ThumbsUp
                    className={`w-3.5 h-3.5 ${isUpvoted ? 'fill-current' : ''}`}
                    aria-hidden="true"
                  />
                </button>

                <button
                  type="button"
                  onClick={(e) =>
                    handleFeedbackClick(
                      e,
                      rawItem,
                      'thumbs_down',
                      `Removed "${playable.title}"`
                    )
                  }
                  aria-label={`Less like ${playable.title}`}
                  title="Not for me"
                  className="shrink-0 min-w-[34px] min-h-[34px] sm:min-w-[36px] sm:min-h-[36px] rounded-full flex items-center justify-center text-[#8A8A8E] hover:text-rose-400 hover:bg-white/10 transition cursor-pointer"
                >
                  <ThumbsDown className="w-3.5 h-3.5" aria-hidden="true" />
                </button>

                <div
                  ref={isMenuOpen ? menuContainerRef : null}
                  className="relative shrink-0"
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenuId((prev) =>
                        prev === rowMenuKey ? null : rowMenuKey
                      );
                    }}
                    aria-label={`More recommendation options for ${playable.title}`}
                    aria-expanded={isMenuOpen}
                    className="shrink-0 min-w-[34px] min-h-[34px] sm:min-w-[36px] sm:min-h-[36px] rounded-full flex items-center justify-center text-[#8A8A8E] hover:text-[#F4F4F2] hover:bg-white/10 transition cursor-pointer"
                  >
                    <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
                  </button>

                  {isMenuOpen && (
                    <div
                      role="menu"
                      onClick={(e) => e.stopPropagation()}
                      className="absolute right-0 top-10 z-40 w-56 max-w-[calc(100vw-2rem)] rounded-2xl p-1.5 bg-[#16171A] border border-white/15 shadow-[0_18px_40px_rgba(0,0,0,0.85)] flex flex-col gap-0.5"
                    >
                      {effectiveMood !== 'unspecified' && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={(e) =>
                            handleFeedbackClick(
                              e,
                              rawItem,
                              'wrong_mood',
                              `Hidden from your ${effectiveMood} mood`
                            )
                          }
                          className="w-full min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2 transition cursor-pointer"
                        >
                          <SlidersHorizontal
                            className="w-3.5 h-3.5 text-amber-400 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="truncate">Not for this mood</span>
                        </button>
                      )}

                      <button
                        type="button"
                        role="menuitem"
                        onClick={(e) =>
                          handleFeedbackClick(
                            e,
                            rawItem,
                            'hide_track',
                            `Won't recommend "${playable.title}"`
                          )
                        }
                        className="w-full min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2 transition cursor-pointer"
                      >
                        <EyeOff
                          className="w-3.5 h-3.5 text-[#8A8A8E] shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate">Not interested in this track</span>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        onClick={(e) =>
                          handleFeedbackClick(
                            e,
                            rawItem,
                            'hide_artist',
                            `Won't recommend ${artistDisplay}`
                          )
                        }
                        className="w-full min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-rose-300 hover:bg-rose-500/15 flex items-center gap-2 transition cursor-pointer"
                      >
                        <UserX
                          className="w-3.5 h-3.5 text-rose-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate">
                          Don&apos;t recommend {artistDisplay}
                        </span>
                      </button>

                      {typeof addToQueue === 'function' && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuId(null);
                            addToQueue(playable);
                          }}
                          className="w-full min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2 transition cursor-pointer border-t border-white/10 mt-0.5 pt-2"
                        >
                          <ListPlus
                            className="w-3.5 h-3.5 text-[#22c55e] shrink-0"
                            aria-hidden="true"
                          />
                          <span className="truncate">Add to queue</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
