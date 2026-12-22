import React, { useRef, useState } from 'react';
import { Sparkles, Users, Upload, CloudOff, RefreshCw } from 'lucide-react';
import { PageHeader } from '../components/shared';
import StaleMoodBanner from '../components/recommendation/StaleMoodBanner.jsx';
import ColdStartCard, {
  SeedArtistsPickerModal,
} from '../components/recommendation/ColdStartCard.jsx';
import RecommendationShelf from '../components/recommendation/RecommendationShelf.jsx';
import { useRecommendationFeed } from '../hooks/useRecommendationFeed.js';
import { useUiStore } from '../store/useUiStore.js';
import { useAudio } from '../hooks/useAudio.js';
import { MOOD_DISPLAY_META } from '../recommendation/uiHelpers.js';

const MOOD_PILLS = Object.values(MOOD_DISPLAY_META);

/**
 * Recommendations Page (repurposed from Magic Vibe; keeps `/magic-vibe` route
 * backwards-compatible across Desktop Web and Standalone Android).
 * Houses mood selector pills, stale-mood confirmation, cold-start onboarding,
 * primary "Made for you" shelf, and up to 2 "Because you liked <Track>" shelves.
 */
export default function MagicVibeView() {
  const moodPickerRef = useRef(null);
  const { showToast } = useAudio();
  const setMood = useUiStore((s) => s.setMood);
  const clearMood = useUiStore((s) => s.clearMood);
  const openCsvImport = useUiStore((s) => s.openCsvImport);

  const [isSeedModalOpen, setIsSeedModalOpen] = useState(false);

  const {
    effectiveMood,
    visibleMadeForYou,
    becauseYouLiked,
    upvotedKeys,
    profileSummary,
    diagnostics,
    seedArtists,
    loading,
    isRefreshing,
    error,
    refreshFeed,
    logShelfImpression,
    submitFeedback,
    saveSeedArtists,
  } = useRecommendationFeed();

  const handleSelectMoodPill = (slug) => {
    if (slug === 'unspecified' || effectiveMood === slug) {
      clearMood();
      showToast?.('Mood filter cleared');
    } else {
      setMood(slug);
      const label = MOOD_DISPLAY_META[slug]?.label || slug;
      showToast?.(`Mood set to ${label}`);
    }
    refreshFeed();
  };

  const scrollToMoodPicker = () => {
    moodPickerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const isOffline =
    typeof navigator !== 'undefined' && navigator.onLine === false;
  const hasRecommendations =
    visibleMadeForYou.length > 0 || becauseYouLiked.length > 0;
  const showEmptyFallback = !loading && !hasRecommendations;

  return (
    <div className="w-full h-full min-h-0 flex flex-col overflow-y-auto no-scrollbar px-1.5 sm:px-2 py-1 pb-36 sm:pb-36 md:pb-28 gap-3">
      <PageHeader
        title="Recommendations"
        meta="ON-DEVICE TASTE ENGINE"
        subtitle="Mood-aware picks learned privately on this device from your plays, likes, and feedback."
      />

      {/* 1. Mood Selector Pills (Desktop + Mobile horizontal scroll strip) */}
      <div
        ref={moodPickerRef}
        role="group"
        aria-label="Filter recommendations by mood"
        className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 shrink-0"
      >
        <button
          type="button"
          onClick={() => handleSelectMoodPill('unspecified')}
          aria-pressed={effectiveMood === 'unspecified'}
          className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-medium border transition cursor-pointer ${
            effectiveMood === 'unspecified'
              ? 'bg-[#F4F4F2] text-[#0B0B0C] border-[#F4F4F2] font-semibold'
              : 'bg-white/[0.04] text-[#8A8A8E] border-white/10 hover:text-[#F4F4F2] hover:bg-white/10'
          }`}
        >
          All Vibes
        </button>

        {MOOD_PILLS.map((m) => {
          const isActive = effectiveMood === m.slug;
          return (
            <button
              key={m.slug}
              type="button"
              onClick={() => handleSelectMoodPill(m.slug)}
              aria-pressed={isActive}
              className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-medium border flex items-center gap-1.5 transition cursor-pointer ${
                isActive
                  ? 'bg-[#22c55e]/20 text-[#F4F4F2] border-[#22c55e] font-semibold shadow-[0_0_12px_rgba(34,197,94,0.18)]'
                  : 'bg-white/[0.04] text-[#8A8A8E] border-white/10 hover:text-[#F4F4F2] hover:bg-white/10'
              }`}
            >
              <span aria-hidden="true">{m.emoji}</span>
              <span>{m.label}</span>
            </button>
          );
        })}
      </div>

      {/* 2. Non-blocking Stale Mood Confirmation Prompt */}
      <StaleMoodBanner
        onRefresh={() => refreshFeed()}
        onOpenMoodPicker={scrollToMoodPicker}
      />

      {/* 3. Cold-Start Artist Picker (Only when isColdStart === true and < 3 seed artists) */}
      <ColdStartCard
        profileSummary={profileSummary}
        seedArtists={seedArtists}
        onSaveSeeds={saveSeedArtists}
        showToast={showToast}
      />

      {/* 4. Primary "Made for you" / "Made for your <mood> mood" / "Radio from your favorites" Shelf */}
      <RecommendationShelf
        shelfId="made_for_you"
        isPrimary={true}
        items={visibleMadeForYou}
        effectiveMood={effectiveMood}
        profileSummary={profileSummary}
        usedStaleCache={Boolean(diagnostics?.usedStaleCache)}
        upvotedKeys={upvotedKeys}
        loading={loading}
        isRefreshing={isRefreshing}
        onRefresh={() => refreshFeed()}
        onFeedback={submitFeedback}
        onImpression={logShelfImpression}
      />

      {/* 5. Up to 2 "Because you liked <Track>" Single-Seed Shelves */}
      {becauseYouLiked.slice(0, 2).map((shelf) => (
        <RecommendationShelf
          key={shelf.shelfId}
          shelfId={shelf.shelfId}
          title={shelf.title}
          items={shelf.items}
          effectiveMood={effectiveMood}
          profileSummary={profileSummary}
          upvotedKeys={upvotedKeys}
          onFeedback={submitFeedback}
          onImpression={logShelfImpression}
        />
      ))}

      {/* 6. Minimalist Empty / Offline Fallback */}
      {showEmptyFallback && (
        <section
          aria-label="No recommendations available"
          className="sc-card p-5 sm:p-6 rounded-2xl border border-dashed border-white/15 bg-[#121316]/80 flex flex-col items-center text-center gap-3"
        >
          <div className="w-10 h-10 rounded-2xl bg-[#22c55e]/15 border border-[#22c55e]/30 flex items-center justify-center text-[#22c55e] shrink-0">
            {isOffline ? (
              <CloudOff className="w-5 h-5" aria-hidden="true" />
            ) : (
              <Sparkles className="w-5 h-5" aria-hidden="true" />
            )}
          </div>

          <div className="max-w-md min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-[#F4F4F2]">
              {isOffline
                ? "You're offline with no cached picks"
                : error
                ? 'Could not load recommendations'
                : 'No recommendations yet'}
            </h2>
            <p className="text-xs text-[#8A8A8E] mt-1 leading-relaxed">
              {isOffline
                ? 'Reconnect once to build your local recommendation cache. Cached picks stay available offline.'
                : error
                ? error
                : 'Play a few songs, pick starter artists, or import a Spotify CSV to tune your on-device feed.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => refreshFeed({ forceRefresh: !isOffline })}
              disabled={isRefreshing}
              className="shrink-0 min-h-[36px] px-4 py-1.5 rounded-full bg-[#22c55e] hover:bg-[#16a34a] text-[#0B0B0C] text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Retry</span>
            </button>

            <button
              type="button"
              onClick={() => setIsSeedModalOpen(true)}
              className="shrink-0 min-h-[36px] px-3.5 py-1.5 rounded-full bg-white/10 hover:bg-white/15 border border-white/10 text-xs font-medium text-[#F4F4F2] flex items-center gap-1.5 transition cursor-pointer"
            >
              <Users className="w-3.5 h-3.5 text-[#22c55e]" aria-hidden="true" />
              <span>Pick Seed Artists</span>
            </button>

            <button
              type="button"
              onClick={openCsvImport}
              className="shrink-0 min-h-[36px] px-3.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-[#F4F4F2] flex items-center gap-1.5 transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-[#22c55e]" aria-hidden="true" />
              <span>Import Spotify CSV</span>
            </button>
          </div>
        </section>
      )}

      <SeedArtistsPickerModal
        open={isSeedModalOpen}
        seedArtists={seedArtists}
        onSave={async (chosen) => {
          await saveSeedArtists(chosen);
          showToast?.(
            chosen.length > 0
              ? `Saved ${chosen.length} seed artist${chosen.length === 1 ? '' : 's'}`
              : 'Seed artists cleared'
          );
        }}
        onClose={() => setIsSeedModalOpen(false)}
      />
    </div>
  );
}
