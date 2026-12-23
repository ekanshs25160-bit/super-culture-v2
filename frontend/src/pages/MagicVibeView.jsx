import React, { useRef, useState, useMemo } from 'react';
import {
  Sparkles,
  Users,
  Upload,
  CloudOff,
  RefreshCw,
  Play,
  Flame,
  ListMusic,
  Plus,
  Check,
  BookmarkPlus,
} from 'lucide-react';
import { PageHeader, AdaptiveButton, PlaylistHero } from '../components/shared';
import {
  getTrackDurationSeconds,
  formatPlaylistSummary,
} from '../components/shared/PlaylistHero';
import CoverImage from '../components/shared/CoverImage.jsx';
import StaleMoodBanner from '../components/recommendation/StaleMoodBanner.jsx';
import ColdStartCard, {
  SeedArtistsPickerModal,
} from '../components/recommendation/ColdStartCard.jsx';
import RecommendationShelf from '../components/recommendation/RecommendationShelf.jsx';
import { useRecommendationFeed } from '../hooks/useRecommendationFeed.js';
import { useUiStore } from '../store/useUiStore.js';
import { useLibraryStore } from '../store/useLibraryStore.js';
import { useAudio } from '../hooks/useAudio.js';
import {
  MOOD_DISPLAY_META,
  toPlayableTrack,
} from '../recommendation/uiHelpers.js';
import { MIN_MIX_TRACKS_TO_SHOW } from '../recommendation/clusters.js';

const MOOD_PILLS = Object.values(MOOD_DISPLAY_META);

/**
 * Recommendations Page (repurposed from Magic Vibe; keeps `/magic-vibe` route
 * backwards-compatible across Desktop Web and Standalone Android).
 * Houses mood selector pills, stale-mood confirmation, cold-start onboarding,
 * primary "Made for you" shelf, and up to 2 "Because you liked <Track>" shelves.
 */
export default function MagicVibeView() {
  const moodPickerRef = useRef(null);
  const {
    playTrack,
    enableShuffleForQueue,
    currentTrack,
    isPlaying,
    isShuffle,
    togglePlay,
    showToast,
    unlock,
  } = useAudio();
  const setMood = useUiStore((s) => s.setMood);
  const clearMood = useUiStore((s) => s.clearMood);
  const openCsvImport = useUiStore((s) => s.openCsvImport);
  const saveGeneratedMixAsPlaylist = useLibraryStore(
    (s) => s.saveGeneratedMixAsPlaylist
  );

  const [isSeedModalOpen, setIsSeedModalOpen] = useState(false);
  const [selectedMixId, setSelectedMixId] = useState(null);
  const [savingMixId, setSavingMixId] = useState(null);
  const [savedMixIds, setSavedMixIds] = useState(() => new Set());

  const {
    effectiveMood,
    visibleMadeForYou,
    becauseYouLiked,
    clusterMixes,
    mixDiagnostics,
    mixesLoading,
    extendingMixId,
    budgetExhausted,
    upvotedKeys,
    profileSummary,
    diagnostics,
    seedArtists,
    loading,
    isRefreshing,
    error,
    refreshFeed,
    extendMix,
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

  const isShowingMoodMostPlayed =
    effectiveMood !== 'unspecified' &&
    Array.isArray(profileSummary?.mostPlayedInActiveMood) &&
    profileSummary.mostPlayedInActiveMood.length > 0;

  const mostPlayedItems = useMemo(() => {
    if (isShowingMoodMostPlayed) {
      return profileSummary.mostPlayedInActiveMood;
    }
    return Array.isArray(profileSummary?.mostPlayedGlobal)
      ? profileSummary.mostPlayedGlobal
      : [];
  }, [isShowingMoodMostPlayed, profileSummary]);

  const playableMostPlayed = useMemo(
    () =>
      mostPlayedItems
        .map((item) => toPlayableTrack(item, { recOrigin: 'rec_shelf' }))
        .filter(Boolean),
    [mostPlayedItems]
  );

  const activeMoodLabel =
    effectiveMood !== 'unspecified'
      ? MOOD_DISPLAY_META[effectiveMood]?.label ||
        `${effectiveMood.charAt(0).toUpperCase()}${effectiveMood.slice(1)}`
      : '';

  const mostPlayedHeading = isShowingMoodMostPlayed
    ? `Most Played in ${activeMoodLabel}`
    : 'Your Most Played';

  const handlePlayMostPlayed = (playable) => {
    if (!playable) return;
    unlock?.();
    playTrack(playable, {
      origin: 'rec_shelf',
      queue: playableMostPlayed,
    });
  };

  const visibleMixes = useMemo(
    () =>
      (Array.isArray(clusterMixes) ? clusterMixes : []).filter(
        (m) => (m?.trackCount ?? m?.items?.length ?? 0) >= MIN_MIX_TRACKS_TO_SHOW
      ),
    [clusterMixes]
  );

  const selectedMix = useMemo(
    () =>
      selectedMixId
        ? clusterMixes.find((m) => m.id === selectedMixId) || null
        : null,
    [clusterMixes, selectedMixId]
  );

  const handlePlayMix = (mix, e) => {
    e?.stopPropagation?.();
    const playableList = (Array.isArray(mix?.items) ? mix.items : [])
      .map((item) => toPlayableTrack(item, { recOrigin: 'rec_shelf' }))
      .filter(Boolean);
    if (playableList.length === 0) return;
    unlock?.();
    const currentVid = currentTrack?.videoId || currentTrack?.id;
    const isThisMixPlaying =
      isPlaying && currentVid && playableList.some((t) => (t.videoId || t.id) === currentVid);
    if (isThisMixPlaying && !e) {
      togglePlay?.();
      return;
    }
    playTrack(playableList[0], {
      origin: 'rec_shelf',
      queue: playableList,
    });
  };

  const handleShuffleMix = (mix) => {
    const playableList = (Array.isArray(mix?.items) ? mix.items : [])
      .map((item) => toPlayableTrack(item, { recOrigin: 'rec_shelf' }))
      .filter(Boolean);
    if (playableList.length === 0) return;
    unlock?.();
    const randomIndex = Math.floor(Math.random() * playableList.length);
    enableShuffleForQueue?.(playableList[randomIndex], playableList, {
      magic: false,
      origin: 'rec_shelf',
    });
    showToast?.(`Shuffling ${mix.title}`);
  };

  const handleSaveMixAsPlaylist = async (mix) => {
    if (!mix || savingMixId) return;
    setSavingMixId(mix.id);
    try {
      const playlistName = `${mix.title} Mix`;
      const created = await saveGeneratedMixAsPlaylist({
        name: playlistName,
        tracks: Array.isArray(mix.items) ? mix.items : [],
        clusterId: mix.clusterId || '',
      });
      if (created) {
        setSavedMixIds((prev) => {
          const next = new Set(prev);
          next.add(mix.id);
          return next;
        });
        showToast?.(`Saved "${created.name}" to your library`);
      } else {
        showToast?.('Could not save mix as playlist');
      }
    } finally {
      setSavingMixId(null);
    }
  };

  const handleExtendMix = async (mix) => {
    if (!mix || extendingMixId || budgetExhausted) return;
    const res = await extendMix(mix.id, 15);
    if (res?.addedCount > 0) {
      showToast?.(`Added ${res.addedCount} more tracks to ${mix.title}`);
    } else if (res?.budgetExhausted) {
      showToast?.('Hourly YouTube budget reached — try again shortly');
    } else {
      showToast?.('No new tracks found for this mix right now');
    }
  };

  const isOffline =
    typeof navigator !== 'undefined' && navigator.onLine === false;
  const hasRecommendations =
    visibleMadeForYou.length > 0 ||
    becauseYouLiked.length > 0 ||
    visibleMixes.length > 0;
  const showEmptyFallback = !loading && !hasRecommendations;

  const indexedTracksCount =
    mixDiagnostics?.indexedTracksCount ?? profileSummary?.featureLibraryCount ?? 0;
  const resolvedSeedsCount = mixDiagnostics?.resolvedSeedsCount ?? 0;
  const clusterGroupsCount = mixDiagnostics?.clusterGroupsCount ?? 0;
  const partialMixTracksExist =
    visibleMixes.length === 0 &&
    clusterMixes.some((m) => (m?.trackCount ?? m?.items?.length ?? 0) > 0);

  const mixesEmptyMessage = (() => {
    if (mixDiagnostics?.inCooldown) {
      return 'YouTube rate-limit cooldown active — showing cached tracks shortly.';
    }
    if (budgetExhausted && resolvedSeedsCount === 0) {
      return 'Hourly YouTube request budget reached — retry shortly to resolve your mixes.';
    }
    if (indexedTracksCount === 0 && clusterGroupsCount === 0) {
      return 'Import Exportify CSVs to build your genre mixes (supports selecting multiple files at once).';
    }
    if (clusterGroupsCount > 0 && resolvedSeedsCount === 0) {
      return `Found ${clusterGroupsCount} genre clusters from ${indexedTracksCount} indexed tracks, but couldn't resolve seed tracks yet.`;
    }
    if (partialMixTracksExist) {
      return 'Your mixes are still warming up (fewer than 5 tracks resolved so far). Retry to gather more tracks.';
    }
    return 'No genre mixes ready yet. Import Exportify CSVs or play a few songs, then tap Retry.';
  })();

  return (
    <div className="w-full h-full min-h-0 flex flex-col overflow-y-auto overflow-x-hidden no-scrollbar px-1.5 sm:px-2 py-1 pb-[calc(7rem+env(safe-area-inset-bottom,0px))] lg:pb-28 gap-3">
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

      {/* 1b. Active Mood Acoustic Sound Signature (from imported Exportify CSV metadata) */}
      {effectiveMood !== 'unspecified' &&
        profileSummary?.activeMoodCentroid?.topMoodProfileLabel && (
          <p className="text-xs text-[#8A8A8E] px-1 truncate shrink-0">
            Your <span className="text-[#F4F4F2] font-medium">{activeMoodLabel}</span> vibe:{' '}
            <span className="text-[#22c55e]">
              {profileSummary.activeMoodCentroid.topMoodProfileLabel}
            </span>
          </p>
        )}

      {/* 2. Non-blocking Stale Mood Confirmation Prompt */}
      <StaleMoodBanner
        onRefresh={() => refreshFeed()}
        onOpenMoodPicker={scrollToMoodPicker}
      />

      {/* 3. Cold-Start Artist Picker (Only when truly cold-start: no CSV metadata & no mixes ready) */}
      {indexedTracksCount === 0 && visibleMixes.length === 0 && (
        <ColdStartCard
          profileSummary={profileSummary}
          seedArtists={seedArtists}
          onSaveSeeds={saveSeedArtists}
          showToast={showToast}
        />
      )}

      {/* 3b. Compact Most Played in Mood / Global Strip */}
      {playableMostPlayed.length > 0 && (
        <section
          aria-label={mostPlayedHeading}
          className="sc-card p-3 sm:p-4 rounded-2xl border border-white/10 flex flex-col gap-2.5 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <Flame className="w-4 h-4 text-[#22c55e] shrink-0" aria-hidden="true" />
              <h2 className="text-xs sm:text-sm font-bold text-[#F4F4F2] truncate">
                {mostPlayedHeading}
              </h2>
            </div>
            <span className="shrink-0 text-[10px] font-mono text-[#8A8A8E]">
              {playableMostPlayed.length} {playableMostPlayed.length === 1 ? 'track' : 'tracks'}
            </span>
          </div>

          <div className="flex items-stretch gap-2 overflow-x-auto no-scrollbar pb-0.5">
            {playableMostPlayed.map((playable, idx) => {
              const raw = mostPlayedItems[idx] || playable;
              const playCount = isShowingMoodMostPlayed
                ? raw.playsInMood ?? raw.totalPlays ?? 0
                : raw.totalPlays ?? 0;
              const topMoodSlug =
                raw.topMood && raw.topMood !== 'unspecified' ? raw.topMood : null;
              const topMoodMeta = topMoodSlug ? MOOD_DISPLAY_META[topMoodSlug] : null;
              const topMoodLabel =
                topMoodMeta?.label ||
                (topMoodSlug
                  ? `${topMoodSlug.charAt(0).toUpperCase()}${topMoodSlug.slice(1)}`
                  : '');

              return (
                <button
                  key={`${playable.videoId}-mp-${idx}`}
                  type="button"
                  onClick={() => handlePlayMostPlayed(playable)}
                  aria-label={`Play ${playable.title} by ${playable.artist} (${playCount} plays)`}
                  className="shrink-0 w-[205px] sm:w-[228px] p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] flex items-center gap-2.5 text-left transition cursor-pointer"
                >
                  <div className="relative w-10 h-10 rounded-lg overflow-hidden border border-white/10 bg-black/40 shrink-0">
                    <CoverImage
                      src={playable.cover}
                      alt=""
                      iconSize="w-3.5 h-3.5"
                      className="w-full h-full object-cover"
                      loading="lazy"
                    />
                    <div className="absolute inset-0 bg-black/30 flex items-center justify-center">
                      <Play className="w-3.5 h-3.5 text-white fill-current ml-0.5" aria-hidden="true" />
                    </div>
                  </div>

                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-[#F4F4F2] truncate">
                      {playable.title}
                    </p>
                    <p className="text-[10px] text-[#8A8A8E] truncate">
                      {playable.artist}
                    </p>
                    <div className="flex items-center gap-1 mt-0.5 min-w-0">
                      <span className="shrink-0 px-1.5 py-0.5 rounded-full bg-white/10 text-[9px] font-mono text-[#F4F4F2]">
                        {playCount} {playCount === 1 ? 'play' : 'plays'}
                      </span>
                      {!isShowingMoodMostPlayed && topMoodSlug && (
                        <span className="shrink-0 max-w-[92px] truncate px-1.5 py-0.5 rounded-full bg-[#22c55e]/15 border border-[#22c55e]/30 text-[9px] font-medium text-[#22c55e]">
                          {topMoodMeta?.emoji ? `${topMoodMeta.emoji} ` : ''}
                          {topMoodLabel}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 3c. Inline Genre-Cluster Mix Detail View OR "Your Mixes" Cards */}
      {selectedMix ? (
        <div
          aria-label={`${selectedMix.title} mix detail`}
          className="flex flex-col gap-3 shrink-0"
        >
          <PlaylistHero
            title={selectedMix.title}
            creatorLabel="Genre Mix"
            metaText={formatPlaylistSummary(
              selectedMix.trackCount ?? selectedMix.items?.length ?? 0,
              (Array.isArray(selectedMix.items) ? selectedMix.items : []).reduce(
                (sum, t) => sum + getTrackDurationSeconds(t),
                0
              )
            )}
            description={selectedMix.subtitle || ''}
            covers={(Array.isArray(selectedMix.items) ? selectedMix.items : [])
              .map((t) => t?.thumbnail || t?.cover || '')
              .filter(Boolean)}
            backLabel="Mixes"
            onBack={() => setSelectedMixId(null)}
            isPlaying={Boolean(
              isPlaying &&
                currentTrack &&
                (Array.isArray(selectedMix.items) ? selectedMix.items : []).some(
                  (t) =>
                    (t.videoId || t.id) === (currentTrack.videoId || currentTrack.id)
                )
            )}
            isShuffleActive={isShuffle}
            playDisabled={!selectedMix.items?.length}
            onPlay={() => handlePlayMix(selectedMix)}
            onShuffle={() => handleShuffleMix(selectedMix)}
            rightAction={{
              icon: savedMixIds.has(selectedMix.id) ? Check : Plus,
              label: savedMixIds.has(selectedMix.id)
                ? 'Saved to Library'
                : 'Save as Playlist',
              title: savedMixIds.has(selectedMix.id)
                ? 'Saved to Library'
                : 'Save as Playlist',
              active: savedMixIds.has(selectedMix.id),
              loading: savingMixId === selectedMix.id,
              onClick: () => handleSaveMixAsPlaylist(selectedMix),
            }}
            onCapsuleAdd={() => handleExtendMix(selectedMix)}
            capsuleAddLoading={extendingMixId === selectedMix.id}
            capsuleAddDisabled={budgetExhausted}
            capsuleAddLabel={budgetExhausted ? 'Hourly budget reached' : 'Add 15 more'}
            menuItems={[
              {
                id: 'extend-mix',
                label:
                  extendingMixId === selectedMix.id
                    ? 'Adding…'
                    : budgetExhausted
                    ? 'Budget reached'
                    : 'Add 15 more',
                icon: Plus,
                disabled: extendingMixId === selectedMix.id || budgetExhausted,
                onClick: () => handleExtendMix(selectedMix),
              },
              {
                id: 'save-mix',
                label: savedMixIds.has(selectedMix.id)
                  ? 'Saved as Playlist'
                  : 'Save as Playlist',
                icon: savedMixIds.has(selectedMix.id) ? Check : BookmarkPlus,
                active: savedMixIds.has(selectedMix.id),
                disabled: savingMixId === selectedMix.id,
                onClick: () => handleSaveMixAsPlaylist(selectedMix),
              },
            ]}
          />

          <RecommendationShelf
            shelfId={selectedMix.id}
            title={`${selectedMix.title} Tracks`}
            subtitle="Playable mix tuned to your listening history · feedback updates live"
            singleColumn={true}
            items={selectedMix.items}
            effectiveMood={effectiveMood}
            profileSummary={profileSummary}
            upvotedKeys={upvotedKeys}
            onFeedback={submitFeedback}
            onImpression={logShelfImpression}
          />
        </div>
      ) : (
        <section
          aria-label="Your Mixes"
          className="sc-card p-3 sm:p-4 rounded-2xl border border-white/10 flex flex-col gap-2.5 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <ListMusic className="w-4 h-4 text-[#22c55e] shrink-0" aria-hidden="true" />
              <h2 className="text-xs sm:text-sm font-bold text-[#F4F4F2] truncate">
                Your Mixes
              </h2>
            </div>
            <span className="shrink-0 text-[10px] font-mono text-[#8A8A8E]">
              {visibleMixes.length > 0
                ? `${visibleMixes.length} ${visibleMixes.length === 1 ? 'mix' : 'mixes'}`
                : indexedTracksCount > 0
                ? `${indexedTracksCount} indexed`
                : '0 mixes'}
            </span>
          </div>

          {visibleMixes.length === 0 && mixesLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className="h-24 rounded-xl bg-white/[0.04] border border-white/5 sc-shimmer"
                />
              ))}
            </div>
          ) : visibleMixes.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {visibleMixes.map((mix) => {
                const firstCover =
                  mix.items?.[0]?.thumbnail || mix.items?.[0]?.cover || '';
                return (
                  <div
                    key={mix.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedMixId(mix.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedMixId(mix.id);
                      }
                    }}
                    aria-label={`Open ${mix.title} (${mix.trackCount} tracks)`}
                    className="p-3 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] flex items-center gap-3 text-left transition cursor-pointer"
                  >
                    <div className="relative w-12 h-12 rounded-lg overflow-hidden border border-white/10 bg-black/40 shrink-0">
                      <CoverImage
                        src={firstCover}
                        alt=""
                        iconSize="w-4 h-4"
                        className="w-full h-full object-cover"
                        loading="lazy"
                      />
                    </div>

                    <div className="flex-1 min-w-0">
                      <p className="text-xs sm:text-sm font-semibold text-[#F4F4F2] truncate">
                        {mix.title}
                      </p>
                      <p className="text-[11px] text-[#8A8A8E] truncate">
                        {mix.subtitle}
                      </p>
                      <span className="inline-block mt-1 px-1.5 py-0.5 rounded-full bg-white/10 text-[9px] font-mono text-[#F4F4F2]">
                        {mix.trackCount} {mix.trackCount === 1 ? 'track' : 'tracks'}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => handlePlayMix(mix, e)}
                      aria-label={`Play ${mix.title}`}
                      className="shrink-0 min-w-[36px] min-h-[36px] rounded-full bg-[#22c55e] hover:bg-[#16a34a] text-[#0B0B0C] flex items-center justify-center transition cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              role="status"
              className="@container p-3.5 rounded-xl bg-white/[0.03] border border-dashed border-white/15 flex flex-col @md:flex-row @md:items-center justify-between gap-3"
            >
              <p className="text-xs text-[#8A8A8E] leading-relaxed flex-1 min-w-0">
                {mixesEmptyMessage}
              </p>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <AdaptiveButton
                  icon={Upload}
                  label="Import CSVs"
                  shortLabel="CSV"
                  expandAt="@sm"
                  variant="secondary"
                  iconClassName="text-[#22c55e]"
                  onClick={openCsvImport}
                />
                <AdaptiveButton
                  icon={RefreshCw}
                  loading={mixesLoading}
                  label="Retry"
                  shortLabel="Retry"
                  expandAt="@sm"
                  variant="primary"
                  disabled={isRefreshing}
                  onClick={() => refreshFeed({ forceRefresh: !isOffline })}
                />
              </div>
            </div>
          )}
        </section>
      )}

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
          className="sc-card @container p-5 sm:p-6 rounded-2xl border border-dashed border-white/15 bg-[#121316]/80 flex flex-col items-center text-center gap-3"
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
            <AdaptiveButton
              icon={RefreshCw}
              loading={isRefreshing}
              label="Retry"
              shortLabel="Retry"
              expandAt="@sm"
              variant="primary"
              onClick={() => refreshFeed({ forceRefresh: !isOffline })}
            />

            <AdaptiveButton
              icon={Users}
              label="Pick Seed Artists"
              shortLabel="Artists"
              expandAt="@sm"
              variant="secondary"
              iconClassName="text-[#22c55e]"
              onClick={() => setIsSeedModalOpen(true)}
            />

            <AdaptiveButton
              icon={Upload}
              label="Import Spotify CSV"
              shortLabel="CSV"
              expandAt="@sm"
              variant="ghost"
              iconClassName="text-[#22c55e]"
              onClick={openCsvImport}
            />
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
