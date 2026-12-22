import React from 'react';
import { Play, Heart, Trash2 } from 'lucide-react';
import CoverImage from './CoverImage';

/**
 * Reusable PlaylistCard component for Library vault, Search results & Discovery grids.
 * Provides accessible button click areas, responsive layout and hover transitions.
 */
export default function PlaylistCard({
  title,
  subtitle,
  cover,
  tag,
  onClick,
  onPlay,
  onDelete,
  isLikedSongs = false,
  compactMobile = false,
}) {
  const handlePlayClick = (e) => {
    e.stopPropagation();
    if (onPlay) {
      onPlay();
    }
  };

  return (
    <article
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.();
        }
      }}
      aria-label={`Open playlist ${title}`}
      className={`sc-card sc-card-hover group cursor-pointer transition select-none flex ${
        compactMobile
          ? 'flex-row sm:flex-col items-center sm:items-stretch justify-between gap-3 sm:gap-0 px-3.5 py-3 sm:p-3.5 rounded-xl sm:rounded-2xl'
          : 'flex-col justify-between p-3.5 rounded-2xl'
      }`}
    >
      {/* Square Cover Art with Play Button Hover (hidden on mobile when compactMobile) */}
      <div
        className={`relative aspect-square rounded-xl overflow-hidden mb-3 border border-white/10 bg-black/40 ${
          compactMobile ? 'hidden sm:block' : ''
        }`}
      >
        {isLikedSongs ? (
          <div className="w-full h-full bg-[#17171A] flex items-center justify-center">
            <Heart className="w-12 h-12 text-[#1ED760] fill-current" aria-hidden="true" />
          </div>
        ) : (
          <CoverImage
            src={cover}
            alt=""
            iconSize="w-8 h-8"
            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
            loading="lazy"
          />
        )}
        {onDelete && !isLikedSongs && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            aria-label={`Delete playlist ${title}`}
            className="absolute top-2 right-2 w-7 h-7 rounded-full bg-white/10 hover:bg-[#FF5A5F] text-[#F4F4F2] hover:text-white border border-white/20 flex items-center justify-center transition opacity-100 md:opacity-0 md:group-hover:opacity-100 z-10 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
        <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition flex items-end justify-end p-2.5">
          <button
            onClick={handlePlayClick}
            aria-label={`Play ${title}`}
            className="w-10 h-10 rounded-full bg-[#1ED760] text-black flex items-center justify-center shadow-lg hover:scale-105 active:scale-95 transition cursor-pointer"
          >
            <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Meta Labels & Titles */}
      <div className="min-w-0 flex-1 sm:flex-none">
        {tag && (
          <span className="meta-label text-[9px] text-[#1ED760] block tracking-wider mb-0.5 sm:mb-1">
            {tag}
          </span>
        )}
        <h3 className="text-sm font-semibold text-[#F4F4F2] group-hover:text-[#1ED760] transition truncate">
          {title}
        </h3>
        {subtitle && (
          <p className="text-xs text-[#8A8A8E] truncate mt-0.5">
            {subtitle}
          </p>
        )}
      </div>

      {/* Compact Mobile-only Action Controls (no cover image needed) */}
      {compactMobile && (
        <div className="flex sm:hidden items-center gap-1.5 shrink-0">
          {onDelete && !isLikedSongs && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              aria-label={`Delete playlist ${title}`}
              className="shrink-0 min-w-[36px] min-h-[36px] rounded-full bg-white/5 hover:bg-[#FF5A5F] text-[#8A8A8E] hover:text-white border border-white/10 flex items-center justify-center transition cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            onClick={handlePlayClick}
            aria-label={`Play ${title}`}
            className="shrink-0 min-w-[36px] min-h-[36px] rounded-full bg-[#1ED760] text-[#0B0B0C] flex items-center justify-center shadow-md active:scale-95 transition cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </article>
  );
}
