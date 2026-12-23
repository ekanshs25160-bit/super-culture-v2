import React, { useState, useEffect, useRef } from 'react';
import {
  ChevronLeft,
  Search,
  Download,
  MoreHorizontal,
  Shuffle,
  Play,
  Pause,
  Heart,
  Check,
  Plus,
  Loader2,
  X,
} from 'lucide-react';
import { extractDominantColor } from '../../utils/colorExtractor';
import CoverImage from './CoverImage';

export const DEFAULT_PLAYLIST_SORT_OPTIONS = [
  { key: 'custom', label: 'Playlist Order' },
  { key: 'date_desc', label: 'Date Added (Newest)' },
  { key: 'date_asc', label: 'Date Added (Oldest)' },
  { key: 'title_asc', label: 'Title (A–Z)' },
  { key: 'artist_asc', label: 'Artist (A–Z)' },
  { key: 'duration_asc', label: 'Duration (Shortest)' },
];

/**
 * Safely derives a track's duration in whole seconds across all metadata shapes.
 */
export function getTrackDurationSeconds(track) {
  if (!track) return 0;
  if (typeof track.seconds === 'number' && Number.isFinite(track.seconds) && track.seconds > 0) {
    return Math.round(track.seconds);
  }
  if (typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0) {
    return Math.round(track.durationMs / 1000);
  }
  if (typeof track.duration === 'number' && Number.isFinite(track.duration) && track.duration > 0) {
    return Math.round(track.duration > 36000 ? track.duration / 1000 : track.duration);
  }
  if (typeof track.duration === 'string' && track.duration.includes(':')) {
    const parts = track.duration.trim().split(':').map(Number);
    if (parts.every((n) => Number.isFinite(n))) {
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
  }
  return 0;
}

/**
 * Formats total track count and duration for hero metadata ("42 songs · 2h 18m")
 * or long summary footer ("42 songs, 2 hours 18 minutes").
 */
export function formatPlaylistSummary(trackCount, totalSeconds, { long = false } = {}) {
  const count = Math.max(0, Number(trackCount) || 0);
  const songLabel = `${count} ${count === 1 ? 'song' : 'songs'}`;
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (secs <= 0) return songLabel;

  const hours = Math.floor(secs / 3600);
  const mins = Math.max(hours > 0 ? 0 : 1, Math.floor((secs % 3600) / 60));

  if (long) {
    const parts = [];
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hour' : 'hours'}`);
    if (mins > 0) parts.push(`${mins} ${mins === 1 ? 'minute' : 'minutes'}`);
    return parts.length > 0 ? `${songLabel}, ${parts.join(' ')}` : songLabel;
  }

  if (hours > 0) {
    return mins > 0 ? `${songLabel} · ${hours}h ${mins}m` : `${songLabel} · ${hours}h`;
  }
  return `${songLabel} · ${mins}m`;
}

/**
 * PlaylistHero
 * Apple-Music-inspired, `@container`-aware hero header with dynamic dominant-color
 * gradient wash, floating utility capsule, responsive centered/split artwork layout,
 * signature 3-button action row, and collapsible description with inline MORE/LESS.
 *
 * Avoids heavy backdrop-filter blur passes on mobile/Android WebView.
 */
export default function PlaylistHero({
  title,
  creatorLabel = 'Your Playlist',
  metaText = '',
  description = '',
  covers = [],
  isLikedSongs = false,
  backLabel = 'Library',
  onBack,
  // Playback controls (signature 3-button row)
  isPlaying = false,
  isShuffleActive = false,
  playDisabled = false,
  onPlay,
  onShuffle,
  rightAction, // { icon, label, title, active, loading, disabled, onClick }
  // Top-right capsule controls
  showSearchToggle = false,
  isSearchOpen = false,
  onToggleSearch,
  onDownload,
  downloadLoadingCount = 0,
  downloadDisabled = false,
  onCapsuleAdd,
  capsuleAddLoading = false,
  capsuleAddDisabled = false,
  capsuleAddLabel = 'Add 15 more',
  // Overflow menu
  sortOptions = null,
  sortKey = 'custom',
  onSortChange = null,
  menuItems = [], // [{ id, label, icon, badge, danger, active, disabled, onClick }]
  // Inline editing (custom playlists)
  isEditingName = false,
  editName = '',
  onEditNameChange,
  onSaveName,
  onCancelEditName,
  onStartEditName,
  isEditingDescription = false,
  editDescription = '',
  onEditDescriptionChange,
  onSaveDescription,
  onCancelEditDescription,
  // Optional extra content directly below hero (e.g. collapsible search input)
  children,
}) {
  const uniqueCovers = [];
  const seen = new Set();
  for (const url of Array.isArray(covers) ? covers : []) {
    if (url && !seen.has(url)) {
      seen.add(url);
      uniqueCovers.push(url);
      if (uniqueCovers.length >= 4) break;
    }
  }
  const primaryCover = uniqueCovers[0] || '';
  const hasCollage = !isLikedSongs && uniqueCovers.length >= 4;

  const fallbackRgb = isLikedSongs
    ? '30, 215, 96'
    : primaryCover
    ? '70, 90, 100'
    : '70, 90, 100';

  const [ambientRgb, setAmbientRgb] = useState(fallbackRgb);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isDescExpanded, setIsDescExpanded] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    setIsDescExpanded(false);
  }, [description, title]);

  useEffect(() => {
    let active = true;
    if (isLikedSongs) {
      setAmbientRgb('30, 215, 96');
      return () => {
        active = false;
      };
    }
    if (!primaryCover) {
      setAmbientRgb('70, 90, 100');
      return () => {
        active = false;
      };
    }

    extractDominantColor(primaryCover)
      .then((rgb) => {
        if (active) setAmbientRgb(rgb || '70, 90, 100');
      })
      .catch(() => {
        if (active) setAmbientRgb('70, 90, 100');
      });

    return () => {
      active = false;
    };
  }, [primaryCover, isLikedSongs]);

  useEffect(() => {
    if (!isMenuOpen) return undefined;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setIsMenuOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setIsMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isMenuOpen]);

  const hasMenu =
    (Array.isArray(sortOptions) && sortOptions.length > 0 && typeof onSortChange === 'function') ||
    (Array.isArray(menuItems) && menuItems.length > 0);

  const activeSortLabel =
    sortKey && sortKey !== 'custom' && Array.isArray(sortOptions)
      ? sortOptions.find((opt) => opt.key === sortKey)?.label || ''
      : '';

  const showDescToggle = typeof description === 'string' && description.trim().length > 90;
  const RightIcon = rightAction?.icon || Plus;

  const renderMenuContent = (closeAfter = true) => (
    <div className="flex flex-col gap-0.5">
      {Array.isArray(sortOptions) && sortOptions.length > 0 && typeof onSortChange === 'function' && (
        <div className="pb-1.5 mb-1 border-b border-white/10">
          <span className="meta-label text-[9px] text-[#8A8A8E] px-3 py-1 block">
            SORT BY
          </span>
          {sortOptions.map((opt) => {
            const selected = sortKey === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => {
                  onSortChange(opt.key);
                  if (closeAfter) setIsMenuOpen(false);
                }}
                className={`w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs flex items-center justify-between gap-2 transition cursor-pointer ${
                  selected
                    ? 'bg-[#1ED760]/15 text-[#1ED760] font-semibold'
                    : 'text-[#F4F4F2] hover:bg-white/10'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {selected && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}

      {menuItems.map((item, idx) => {
        if (item.divider) {
          return <div key={`div-${idx}`} className="my-1 border-t border-white/10" />;
        }
        const ItemIcon = item.icon;
        return (
          <button
            key={item.id || item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              if (closeAfter) setIsMenuOpen(false);
              item.onClick?.();
            }}
            className={`w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              item.danger
                ? 'text-[#FF5A5F] hover:bg-[#FF5A5F]/15'
                : item.active
                ? 'text-[#1ED760] bg-[#1ED760]/10 font-semibold'
                : 'text-[#F4F4F2] hover:bg-white/10'
            }`}
          >
            <span className="flex items-center gap-2.5 min-w-0 flex-1">
              {ItemIcon && (
                <ItemIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{item.label}</span>
            </span>
            {item.badge !== undefined && item.badge !== null && item.badge !== 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-[#1ED760]/20 text-[#1ED760] text-[10px] font-mono shrink-0">
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <section
      aria-label={`${title} header`}
      style={{
        background: `linear-gradient(180deg, rgba(${ambientRgb}, 0.42) 0%, rgba(${ambientRgb}, 0.16) 38%, rgba(11, 11, 12, 0.96) 100%)`,
      }}
      className="@container relative w-full rounded-3xl px-4 pt-3.5 pb-5 sm:px-6 sm:pt-4 sm:pb-6 mb-3 border border-white/[0.06] overflow-visible"
    >
      {/* Top Floating Utility Row */}
      <div className="flex items-center justify-between gap-2 mb-5 sm:mb-6">
        {/* Left: Circular Back Button */}
        <button
          type="button"
          onClick={onBack}
          aria-label={`Back to ${backLabel}`}
          title={`Back to ${backLabel}`}
          className="w-10 h-10 shrink-0 rounded-full bg-white/[0.12] hover:bg-white/[0.20] border border-white/15 flex items-center justify-center text-[#F4F4F2] transition cursor-pointer active:scale-95"
        >
          <ChevronLeft className="w-5 h-5" aria-hidden="true" />
        </button>

        {/* Right: Single Grouped Glass Capsule */}
        <div className="inline-flex items-center rounded-full bg-white/[0.12] border border-white/15 p-1 gap-0.5 shrink-0 relative">
          {showSearchToggle && typeof onToggleSearch === 'function' && (
            <button
              type="button"
              onClick={onToggleSearch}
              aria-label={isSearchOpen ? 'Close playlist filter' : 'Search in playlist'}
              title={isSearchOpen ? 'Close filter' : 'Search in playlist'}
              aria-pressed={isSearchOpen}
              className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition cursor-pointer ${
                isSearchOpen
                  ? 'bg-[#1ED760]/20 text-[#1ED760]'
                  : 'text-[#F4F4F2] hover:bg-white/[0.12]'
              }`}
            >
              <Search className="w-4 h-4" aria-hidden="true" />
            </button>
          )}

          {typeof onCapsuleAdd === 'function' && (
            <button
              type="button"
              onClick={onCapsuleAdd}
              disabled={capsuleAddDisabled || capsuleAddLoading}
              aria-label={capsuleAddLabel}
              title={capsuleAddLabel}
              className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-[#F4F4F2] hover:bg-white/[0.12] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
            >
              {capsuleAddLoading ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#1ED760]" aria-hidden="true" />
              ) : (
                <Plus className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          )}

          {typeof onDownload === 'function' && (
            <button
              type="button"
              onClick={onDownload}
              disabled={downloadDisabled}
              aria-label={`Download ${title} for offline listening`}
              title={
                downloadLoadingCount > 0
                  ? `Saving (${downloadLoadingCount})...`
                  : `Download ${title}`
              }
              className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-[#F4F4F2] hover:bg-white/[0.12] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
            >
              {downloadLoadingCount > 0 ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#1ED760]" aria-hidden="true" />
              ) : (
                <Download className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          )}

          {hasMenu && (
            <div ref={menuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setIsMenuOpen((prev) => !prev)}
                aria-label="More playlist options"
                title="More options"
                aria-expanded={isMenuOpen}
                aria-haspopup="menu"
                className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-[#F4F4F2] hover:bg-white/[0.12] transition cursor-pointer"
              >
                <MoreHorizontal className="w-5 h-5" aria-hidden="true" />
              </button>

              {/* Desktop Popover */}
              {isMenuOpen && (
                <div
                  role="menu"
                  aria-label="Playlist options"
                  className="hidden md:block absolute right-0 top-12 w-60 max-h-[75dvh] overflow-y-auto no-scrollbar rounded-2xl bg-[#16171a]/95 border border-white/15 shadow-2xl p-1.5 z-40"
                >
                  {renderMenuContent(true)}
                </div>
              )}

              {/* Mobile Bottom Sheet */}
              {isMenuOpen && (
                <div
                  onClick={() => setIsMenuOpen(false)}
                  className="fixed inset-0 z-50 bg-black/70 flex items-end md:hidden"
                >
                  <div
                    role="menu"
                    aria-label="Playlist options"
                    onClick={(e) => e.stopPropagation()}
                    className="w-full max-h-[80dvh] overflow-y-auto no-scrollbar rounded-t-3xl bg-[#16171a] border-t border-white/15 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] shadow-2xl"
                  >
                    <div className="flex items-center justify-between pb-3 mb-2 border-b border-white/10">
                      <span className="text-sm font-semibold text-[#F4F4F2] truncate pr-2">
                        {title}
                      </span>
                      <button
                        type="button"
                        onClick={() => setIsMenuOpen(false)}
                        aria-label="Close menu"
                        title="Close menu"
                        className="w-10 h-10 shrink-0 rounded-full bg-white/10 flex items-center justify-center text-[#F4F4F2] cursor-pointer"
                      >
                        <X className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </div>
                    {renderMenuContent(true)}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Responsive Hero Body */}
      <div className="flex flex-col @md:flex-row items-center @md:items-end gap-5 @md:gap-6">
        {/* Artwork */}
        <div className="w-[min(64vw,240px)] @md:w-44 @md:h-44 @lg:w-52 @lg:h-52 aspect-square rounded-2xl shadow-[0_24px_50px_rgba(0,0,0,0.55)] border border-white/15 overflow-hidden shrink-0 bg-[#17171A]">
          {isLikedSongs ? (
            <div className="w-full h-full bg-[#17171A] flex items-center justify-center">
              <Heart
                className="w-16 h-16 @md:w-20 @md:h-20 text-[#1ED760] fill-current drop-shadow-[0_0_24px_rgba(30,215,96,0.4)]"
                aria-hidden="true"
              />
            </div>
          ) : hasCollage ? (
            <div className="grid grid-cols-2 grid-rows-2 w-full h-full">
              {uniqueCovers.slice(0, 4).map((src, i) => (
                <CoverImage
                  key={`${src}-${i}`}
                  src={src}
                  alt=""
                  iconSize="w-6 h-6"
                  className="w-full h-full object-cover"
                />
              ))}
            </div>
          ) : (
            <CoverImage
              src={primaryCover}
              alt={title}
              iconSize="w-12 h-12"
              className="w-full h-full object-cover"
            />
          )}
        </div>

        {/* Title, Meta, Signature 3-Button Row & Collapsible Description */}
        <div className="flex-1 min-w-0 w-full text-center @md:text-left flex flex-col">
          {isEditingName ? (
            <input
              type="text"
              autoFocus
              value={editName}
              onChange={(e) => onEditNameChange?.(e.target.value)}
              onBlur={() => onSaveName?.()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSaveName?.();
                if (e.key === 'Escape') onCancelEditName?.();
              }}
              aria-label="Playlist name"
              className="bg-black/50 border border-white/25 text-xl @sm:text-2xl @lg:text-3xl font-bold text-[#F4F4F2] px-3 py-1.5 rounded-xl outline-none focus:border-[#1ED760] w-full max-w-md mx-auto @md:mx-0"
            />
          ) : (
            <h1
              onClick={() => onStartEditName?.()}
              title={onStartEditName ? 'Click to rename' : undefined}
              className={`text-xl @sm:text-2xl @lg:text-3xl font-bold tracking-tight text-[#F4F4F2] line-clamp-2 ${
                onStartEditName ? 'cursor-pointer hover:text-[#1ED760] transition-colors' : ''
              }`}
            >
              {title}
            </h1>
          )}

          {creatorLabel && (
            <p className="text-sm font-semibold text-[#F4F4F2]/85 mt-1 truncate">
              {creatorLabel}
            </p>
          )}

          {(metaText || activeSortLabel) && (
            <div className="text-xs text-[#F4F4F2]/65 font-medium mt-1 flex flex-wrap items-center justify-center @md:justify-start gap-1.5">
              {metaText && <span>{metaText}</span>}
              {activeSortLabel && (
                <span className="px-2 py-0.5 rounded-full bg-white/[0.12] border border-white/15 text-[10px] text-[#F4F4F2]">
                  Sorted: {activeSortLabel}
                </span>
              )}
            </div>
          )}

          {/* Signature 3-Button Action Row */}
          <div className="flex items-center justify-center @md:justify-start gap-3 w-full max-w-[340px] @md:max-w-[360px] mx-auto @md:mx-0 mt-4">
            {/* Left Circle: Shuffle */}
            <button
              type="button"
              onClick={onShuffle}
              disabled={playDisabled}
              aria-label={`Shuffle ${title}`}
              title="Shuffle"
              className={`w-12 h-12 rounded-full border flex items-center justify-center shrink-0 transition cursor-pointer active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${
                isShuffleActive
                  ? 'bg-[#1ED760]/20 border-[#1ED760]/45 text-[#1ED760]'
                  : 'bg-white/[0.14] hover:bg-white/[0.22] border-white/10 text-[#F4F4F2]'
              }`}
            >
              <Shuffle className="w-5 h-5" aria-hidden="true" />
            </button>

            {/* Center Wide Pill: Play / Pause */}
            <button
              type="button"
              onClick={onPlay}
              disabled={playDisabled}
              aria-label={isPlaying ? `Pause ${title}` : `Play ${title}`}
              title={isPlaying ? 'Pause' : 'Play'}
              className="flex-1 min-w-[140px] h-12 rounded-full bg-[#F4F4F2] hover:bg-white text-[#0B0B0C] font-semibold text-sm flex items-center justify-center gap-2 shadow-lg transition cursor-pointer active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {isPlaying ? (
                <>
                  <Pause className="w-4 h-4 fill-current" aria-hidden="true" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
                  <span>Play</span>
                </>
              )}
            </button>

            {/* Right Circle: Magic Shuffle (Playlists) or + Save as Playlist (Mixes) */}
            {rightAction && (
              <button
                type="button"
                onClick={rightAction.onClick}
                disabled={rightAction.disabled || rightAction.loading}
                aria-label={rightAction.label}
                title={rightAction.title || rightAction.label}
                className={`w-12 h-12 rounded-full border flex items-center justify-center shrink-0 transition cursor-pointer active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${
                  rightAction.active
                    ? 'bg-[#1ED760]/20 border-[#1ED760]/45 text-[#1ED760]'
                    : 'bg-white/[0.14] hover:bg-white/[0.22] border-white/10 text-[#F4F4F2]'
                }`}
              >
                {rightAction.loading ? (
                  <Loader2 className="w-5 h-5 animate-spin text-[#1ED760]" aria-hidden="true" />
                ) : (
                  <RightIcon className="w-5 h-5" aria-hidden="true" />
                )}
              </button>
            )}
          </div>

          {/* Collapsible Description With Inline MORE / LESS */}
          {isEditingDescription ? (
            <div className="mt-3.5 max-w-xl mx-auto @md:mx-0 w-full flex flex-col gap-2">
              <textarea
                rows={3}
                autoFocus
                maxLength={500}
                value={editDescription}
                onChange={(e) => onEditDescriptionChange?.(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') onCancelEditDescription?.();
                }}
                placeholder="Add a description..."
                aria-label="Playlist description"
                className="w-full bg-black/50 border border-white/20 rounded-xl px-3 py-2 text-xs sm:text-sm text-[#F4F4F2] outline-none focus:border-[#1ED760] resize-none"
              />
              <div className="flex items-center justify-center @md:justify-start gap-2">
                <button
                  type="button"
                  onClick={() => onSaveDescription?.()}
                  className="px-3.5 py-1.5 rounded-full bg-[#1ED760] text-[#0B0B0C] text-xs font-semibold cursor-pointer"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => onCancelEditDescription?.()}
                  className="px-3.5 py-1.5 rounded-full bg-white/10 text-[#F4F4F2] text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            description && (
              <div className="mt-3.5 max-w-xl mx-auto @md:mx-0">
                <p
                  className={`text-xs sm:text-sm text-[#F4F4F2]/75 leading-relaxed ${
                    isDescExpanded ? '' : 'line-clamp-2'
                  }`}
                >
                  {description}
                </p>
                {showDescToggle && (
                  <button
                    type="button"
                    onClick={() => setIsDescExpanded((prev) => !prev)}
                    className="mt-1 text-[11px] font-bold tracking-wide text-[#F4F4F2] hover:text-[#1ED760] uppercase cursor-pointer transition"
                  >
                    {isDescExpanded ? 'LESS' : 'MORE'}
                  </button>
                )}
              </div>
            )
          )}
        </div>
      </div>

      {children}
    </section>
  );
}
