import React, { useState, useEffect } from 'react';
import { Sparkles, Plus, Check, Upload, X } from 'lucide-react';
import { useUiStore } from '../../store/useUiStore.js';
import { normalizeArtist } from '../../recommendation/normalize.js';
import {
  STARTER_SEED_ARTISTS,
  MAX_SEED_ARTISTS_SELECTION,
  shouldShowColdStartCard,
} from '../../recommendation/uiHelpers.js';

function toCanonical(name) {
  return normalizeArtist(name).canonicalArtist || String(name || '').trim().toLowerCase();
}

function SeedArtistsSelector({
  initialArtists = [],
  onSave,
  onCancel,
  onImportCsv,
  submitLabel = 'Tune My Feed',
  allowEmptySave = false,
}) {
  const [selected, setSelected] = useState(() => {
    const initial = Array.isArray(initialArtists) ? initialArtists : [];
    return initial.slice(0, MAX_SEED_ARTISTS_SELECTION);
  });
  const [customInput, setCustomInput] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const selectedCanonicals = new Set(selected.map(toCanonical));

  // Merge starter chips with any custom artists already saved by the user
  const chipOptions = [...STARTER_SEED_ARTISTS];
  for (const item of selected) {
    const canon = toCanonical(item);
    if (canon && !chipOptions.some((c) => toCanonical(c) === canon)) {
      chipOptions.unshift(item);
    }
  }

  const toggleArtist = (artistLabel) => {
    const canon = toCanonical(artistLabel);
    if (!canon) return;

    setSelected((prev) => {
      const exists = prev.some((item) => toCanonical(item) === canon);
      if (exists) {
        return prev.filter((item) => toCanonical(item) !== canon);
      }
      if (prev.length >= MAX_SEED_ARTISTS_SELECTION) {
        return prev;
      }
      return [...prev, artistLabel];
    });
  };

  const handleAddCustom = (e) => {
    e.preventDefault();
    const trimmed = customInput.trim();
    if (!trimmed) return;
    const parsed = normalizeArtist(trimmed);
    const label = parsed.primaryArtist || trimmed;
    const canon = toCanonical(label);
    if (!canon) return;

    if (!selectedCanonicals.has(canon) && selected.length < MAX_SEED_ARTISTS_SELECTION) {
      setSelected((prev) => [...prev, label]);
    }
    setCustomInput('');
  };

  const handleSave = async () => {
    if (!allowEmptySave && selected.length === 0) return;
    setIsSaving(true);
    try {
      await onSave?.(selected);
    } finally {
      setIsSaving(false);
    }
  };

  const atLimit = selected.length >= MAX_SEED_ARTISTS_SELECTION;

  return (
    <div className="flex flex-col gap-3">
      {/* Custom artist input */}
      <form onSubmit={handleAddCustom} className="flex items-center gap-2">
        <input
          type="text"
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          disabled={atLimit}
          placeholder={
            atLimit
              ? 'Maximum 5 artists selected'
              : 'Add any artist (e.g. Nusrat Fateh Ali Khan, Burial)...'
          }
          aria-label="Add custom seed artist"
          className="flex-1 min-w-0 min-h-[36px] px-3 py-1.5 rounded-xl bg-white/5 border border-white/10 text-xs text-[#F4F4F2] placeholder-[#8A8A8E] focus:outline-none focus:border-[#22c55e] disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={atLimit || !customInput.trim()}
          aria-label="Add custom artist"
          className="shrink-0 min-h-[36px] min-w-[36px] px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-xs font-medium text-[#F4F4F2] flex items-center gap-1 transition cursor-pointer disabled:opacity-40"
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Add</span>
        </button>
      </form>

      {/* Starter & custom artist chips */}
      <div className="flex flex-wrap gap-1.5">
        {chipOptions.map((artist) => {
          const canon = toCanonical(artist);
          const isSelected = selectedCanonicals.has(canon);
          const isDisabled = !isSelected && atLimit;
          return (
            <button
              key={canon}
              type="button"
              disabled={isDisabled}
              onClick={() => toggleArtist(artist)}
              aria-pressed={isSelected}
              className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-medium border flex items-center gap-1.5 transition cursor-pointer ${
                isSelected
                  ? 'bg-[#22c55e]/20 border-[#22c55e] text-[#F4F4F2]'
                  : 'bg-white/[0.04] border-white/10 text-[#8A8A8E] hover:text-[#F4F4F2] hover:bg-white/10 disabled:opacity-40'
              }`}
            >
              {isSelected && (
                <Check className="w-3 h-3 text-[#22c55e] shrink-0" aria-hidden="true" />
              )}
              <span className="truncate max-w-[160px]">{artist}</span>
            </button>
          );
        })}
      </div>

      {/* Footer actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
        <span className="text-[11px] font-mono text-[#8A8A8E]">
          {selected.length} / {MAX_SEED_ARTISTS_SELECTION} selected
        </span>

        <div className="flex flex-wrap items-center gap-2">
          {typeof onImportCsv === 'function' && (
            <button
              type="button"
              onClick={onImportCsv}
              className="shrink-0 min-h-[36px] px-3.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-[#F4F4F2] flex items-center gap-1.5 transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-[#22c55e]" aria-hidden="true" />
              <span>Import Spotify CSV</span>
            </button>
          )}

          {typeof onCancel === 'function' && (
            <button
              type="button"
              onClick={onCancel}
              className="shrink-0 min-h-[36px] px-3.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 text-xs font-medium text-[#8A8A8E] hover:text-[#F4F4F2] transition cursor-pointer"
            >
              Cancel
            </button>
          )}

          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving || (!allowEmptySave && selected.length === 0)}
            className="shrink-0 min-h-[36px] px-4 py-1.5 rounded-full bg-[#22c55e] hover:bg-[#16a34a] disabled:opacity-40 text-[#0B0B0C] text-xs font-bold flex items-center gap-1.5 transition cursor-pointer shadow-md"
          >
            <span>{isSaving ? 'Saving…' : submitLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Reusable modal picker opened from Settings -> "Edit Seed Artists".
 */
export function SeedArtistsPickerModal({
  open,
  seedArtists = [],
  onSave,
  onClose,
}) {
  useEffect(() => {
    if (!open) return undefined;
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="seed-artists-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="sc-card w-[min(100%,32rem)] max-h-[90dvh] overflow-y-auto rounded-3xl p-5 sm:p-6 border border-white/15 bg-[#121215] shadow-2xl flex flex-col gap-4"
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex-1 min-w-0">
            <span className="meta-label text-[10px] text-[#22c55e] font-semibold tracking-wider">
              TASTE SEEDS
            </span>
            <h2
              id="seed-artists-modal-title"
              className="text-base sm:text-lg font-bold text-[#F4F4F2] truncate mt-0.5"
            >
              Edit Seed Artists
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close seed artists picker"
            className="shrink-0 min-w-[36px] min-h-[36px] rounded-full bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-[#8A8A8E] hover:text-white transition cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <p className="text-xs text-[#8A8A8E] leading-relaxed">
          Pick up to 5 favorite artists to anchor recommendations when listening history is sparse. Stored locally on your device.
        </p>

        <SeedArtistsSelector
          initialArtists={seedArtists}
          allowEmptySave={true}
          submitLabel="Save Seed Artists"
          onCancel={onClose}
          onSave={async (next) => {
            await onSave?.(next);
            onClose?.();
          }}
        />
      </div>
    </div>
  );
}

/**
 * Cold-start onboarding card shown in Recommendations ONLY when `profileSummary.isColdStart === true`,
 * `< 3` seed artists are saved, and the user has not dismissed it this session.
 */
export default function ColdStartCard({
  profileSummary,
  seedArtists = [],
  onSaveSeeds,
  showToast,
}) {
  const openCsvImport = useUiStore((s) => s.openCsvImport);
  const [dismissedThisSession, setDismissedThisSession] = useState(false);

  const visible = shouldShowColdStartCard({
    profileSummary,
    seedArtists,
    dismissedThisSession,
  });

  if (!visible) return null;

  return (
    <section
      aria-label="Personalize your recommendations"
      className="sc-card p-4 sm:p-5 rounded-2xl border border-white/15 bg-[#121316]/95 flex flex-col gap-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 flex-1 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#22c55e]/15 border border-[#22c55e]/30 flex items-center justify-center text-[#22c55e] shrink-0 mt-0.5">
            <Sparkles className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="flex-1 min-w-0">
            <span className="meta-label text-[10px] text-[#22c55e] font-semibold tracking-wider">
              ON-DEVICE TASTE ENGINE
            </span>
            <h2 className="text-sm sm:text-base font-bold text-[#F4F4F2] truncate">
              Pick up to 5 artists to start your feed
            </h2>
            <p className="text-xs text-[#8A8A8E] mt-0.5">
              Everything stays private on your device. Choose 1–5 artists or import a playlist CSV.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setDismissedThisSession(true)}
          aria-label="Dismiss starter artist picker"
          className="shrink-0 min-w-[36px] min-h-[36px] rounded-full bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-[#8A8A8E] hover:text-white transition cursor-pointer"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <SeedArtistsSelector
        key={Array.isArray(seedArtists) ? seedArtists.join('|') : 'empty'}
        initialArtists={seedArtists}
        submitLabel="Start My Feed"
        onImportCsv={openCsvImport}
        onSave={async (chosen) => {
          await onSaveSeeds?.(chosen);
          showToast?.(`Saved ${chosen.length} starter artist${chosen.length === 1 ? '' : 's'}`);
        }}
      />
    </section>
  );
}
