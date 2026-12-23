import React, { useState } from 'react';
import { Clock, Check, RefreshCw, X } from 'lucide-react';
import { useUiStore } from '../../store/useUiStore.js';
import {
  getStaleMoodBannerModel,
  MOOD_DISPLAY_META,
} from '../../recommendation/uiHelpers.js';

const MOOD_LIST = Object.values(MOOD_DISPLAY_META);

/**
 * Non-blocking inline banner shown in Recommendations when a previously selected
 * mood has passed its 4-hour TTL or rolled over across local midnight.
 */
export default function StaleMoodBanner({ onRefresh, onOpenMoodPicker }) {
  const moodState = useUiStore((s) => s.moodState);
  const confirmMood = useUiStore((s) => s.confirmMood);
  const clearMood = useUiStore((s) => s.clearMood);
  const setMood = useUiStore((s) => s.setMood);

  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false);

  const model = getStaleMoodBannerModel(moodState);

  if (!model.visible && !isSwitcherOpen) {
    return null;
  }

  const handleConfirm = () => {
    confirmMood();
    setIsSwitcherOpen(false);
    onRefresh?.();
  };

  const handleClear = () => {
    clearMood();
    setIsSwitcherOpen(false);
    onRefresh?.();
  };

  const handleSwitchClick = () => {
    if (typeof onOpenMoodPicker === 'function') {
      onOpenMoodPicker();
      return;
    }
    setIsSwitcherOpen((prev) => !prev);
  };

  const handlePickNewMood = (slug) => {
    setMood(slug);
    setIsSwitcherOpen(false);
    onRefresh?.();
  };

  return (
    <section
      aria-label="Mood confirmation prompt"
      className="sc-card p-3 sm:px-4 rounded-2xl border border-[#22c55e]/25 bg-[#121316]/95 flex flex-col gap-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 flex-1 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[#22c55e]/15 border border-[#22c55e]/30 flex items-center justify-center text-[#22c55e] shrink-0">
            <Clock className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs sm:text-sm font-semibold text-[#F4F4F2] truncate">
              {model.promptText || 'Pick your current vibe'}
            </p>
            <p className="text-[11px] text-[#8A8A8E] truncate">
              Confirm to keep mood-tuned picks, or reset to all-time taste.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {model.visible && (
            <button
              type="button"
              onClick={handleConfirm}
              aria-label={`Confirm still feeling ${model.moodLabel}`}
              className="shrink-0 min-h-[34px] px-3 py-1.5 rounded-full bg-[#22c55e] hover:bg-[#16a34a] text-[#0B0B0C] text-xs font-semibold flex items-center gap-1 transition cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Yes</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleSwitchClick}
            aria-expanded={isSwitcherOpen}
            aria-label="Switch active mood"
            className="shrink-0 min-h-[34px] px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/15 border border-white/10 text-[#F4F4F2] text-xs font-medium flex items-center gap-1 transition cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            <span>Switch</span>
          </button>

          <button
            type="button"
            onClick={handleClear}
            aria-label="Clear active mood"
            className="shrink-0 min-h-[34px] min-w-[34px] px-2.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-[#8A8A8E] hover:text-[#F4F4F2] text-xs font-medium flex items-center justify-center gap-1 transition cursor-pointer"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {isSwitcherOpen && (
        <div className="pt-2 border-t border-white/10 flex flex-wrap items-center gap-1.5">
          {MOOD_LIST.map((item) => (
            <button
              key={item.slug}
              type="button"
              onClick={() => handlePickNewMood(item.slug)}
              className="shrink-0 min-h-[34px] px-3 py-1 rounded-full bg-white/5 hover:bg-[#22c55e]/20 hover:border-[#22c55e]/40 border border-white/10 text-xs text-[#F4F4F2] flex items-center gap-1.5 transition cursor-pointer"
            >
              <span aria-hidden="true">{item.emoji}</span>
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
