/**
 * Step 7 UI state helpers, impression deduplication, optimistic feedback backfill,
 * lock-screen-safe Autoplay coordinator, and Settings portability/diagnostics helpers.
 *
 * Pure ES module (.js, zero JSX) so both React components/hooks and Node unit tests
 * execute the exact same logic across Desktop Web and Standalone Android.
 */

import {
  buildSongKey,
  normalizeArtist,
  normalizeMood,
} from './normalize.js';
import { createImpressionBatch } from './events.js';
import { isMoodStale } from './moodState.js';
import { getVariantForDate } from './evaluate.js';

export const VISIBLE_MADE_FOR_YOU_COUNT = 12;
export const RECOMMENDATION_FETCH_LIMIT = 35;
export const MAX_RECENT_AUTOPLAY_ARTISTS = 5;
export const MAX_SEED_ARTISTS_SELECTION = 5;

export const DEFAULT_TRACK_COVER =
  'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=544&h=544&fit=crop';

export const STARTER_SEED_ARTISTS = Object.freeze([
  'Seedhe Maut',
  'Prateek Kuhad',
  'A.R. Rahman',
  'Arijit Singh',
  'Anuv Jain',
  'The Weeknd',
  'Kendrick Lamar',
  'Tame Impala',
  'Daft Punk',
  'Frank Ocean',
  'Karan Aujla',
  'Shreya Ghoshal',
  'Diljit Dosanjh',
  'Radiohead',
  'Fred again..',
  'Aphex Twin',
]);

export const MOOD_DISPLAY_META = Object.freeze({
  energetic: Object.freeze({ slug: 'energetic', label: 'Energetic', emoji: '⚡' }),
  calm: Object.freeze({ slug: 'calm', label: 'Calm', emoji: '☕' }),
  happy: Object.freeze({ slug: 'happy', label: 'Happy', emoji: '☀️' }),
  sad: Object.freeze({ slug: 'sad', label: 'Melancholic', emoji: '🌧️' }),
  focus: Object.freeze({ slug: 'focus', label: 'Focus', emoji: '🎯' }),
  party: Object.freeze({ slug: 'party', label: 'Party', emoji: '🪩' }),
  romantic: Object.freeze({ slug: 'romantic', label: 'Romantic', emoji: '🌙' }),
});

export function formatDurationMs(durationMs) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) {
    return '3:30';
  }
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

/**
 * Converts a ranked candidate into a normalized Super Culture playable track object
 * compatible with `AudioContext.playTrack`, `PlayerBar`, `NowPlayingSheet`, and `CoverImage`.
 *
 * @param {object} item
 * @param {{ recOrigin?: string }} [options]
 * @returns {object | null}
 */
export function toPlayableTrack(item, { recOrigin } = {}) {
  if (!item || typeof item !== 'object') return null;
  const videoId = String(item.videoId || item.id || '').trim();
  if (!videoId) return null;

  const cover =
    item.thumbnail ||
    item.cover ||
    item.thumbnailUrl ||
    item.thumbnail_url ||
    item.albumArt ||
    DEFAULT_TRACK_COVER;

  const durationMs = Number(item.durationMs) || 0;
  const seconds =
    durationMs > 0
      ? Math.round(durationMs / 1000)
      : Number(item.seconds || item.duration) > 0
      ? Math.round(Number(item.seconds || item.duration))
      : 210;
  const durationFormatted =
    item.durationFormatted ||
    (typeof item.duration === 'string' && item.duration.includes(':')
      ? item.duration
      : formatDurationMs(durationMs || seconds * 1000));

  const out = {
    ...item,
    id: videoId,
    videoId,
    title: item.title || 'Untitled Track',
    artist: item.artist || 'Unknown Artist',
    cover,
    thumbnail: cover,
    thumbnailUrl: cover,
    seconds,
    duration: durationFormatted,
    durationFormatted,
    durationMs: durationMs || seconds * 1000,
  };

  if (recOrigin) {
    out._recOrigin = recOrigin;
  }

  return out;
}

/**
 * Splits a ranked `madeForYou` array (up to 35 items) into visible items (top 12)
 * and a hidden reserve pool (items 13..35) for instant zero-network dismissal backfill.
 */
export function splitMadeForYouPool(
  madeForYou = [],
  visibleCount = VISIBLE_MADE_FOR_YOU_COUNT
) {
  const safeList = Array.isArray(madeForYou) ? madeForYou : [];
  const cap = Math.max(1, Math.floor(Number(visibleCount) || VISIBLE_MADE_FOR_YOU_COUNT));
  return {
    visibleMadeForYou: safeList.slice(0, cap),
    reservePool: safeList.slice(cap),
  };
}

function getTrackIdentity(track) {
  if (!track || typeof track !== 'object') {
    return { videoId: '', songKey: '', canonicalArtist: '' };
  }
  const built = buildSongKey(track);
  const videoId = String(track.videoId || track.id || built.videoId || '').trim();
  const songKey = String(track.songKey || built.songKey || '').trim();
  const canonicalArtist = String(
    track.canonicalArtist ||
      built.canonicalArtist ||
      normalizeArtist(track.artist).canonicalArtist ||
      ''
  ).trim();
  return { videoId, songKey, canonicalArtist };
}

/**
 * Pure state reducer for optimistic shelf feedback (`thumbs_up`, `thumbs_down`,
 * `wrong_mood`, `hide_track`, `hide_artist`) with instant reserve-pool backfill.
 */
export function applyOptimisticFeedback(
  state,
  { track, action, visibleCount = VISIBLE_MADE_FOR_YOU_COUNT } = {}
) {
  const currentVisible = Array.isArray(state?.visibleMadeForYou)
    ? state.visibleMadeForYou
    : [];
  const currentReserve = Array.isArray(state?.reservePool)
    ? state.reservePool
    : [];
  const currentBecause = Array.isArray(state?.becauseYouLiked)
    ? state.becauseYouLiked
    : [];
  const currentUpvoted = new Set(
    state?.upvotedKeys instanceof Set
      ? state.upvotedKeys
      : Array.isArray(state?.upvotedKeys)
      ? state.upvotedKeys
      : []
  );

  if (!track || !action) {
    return {
      visibleMadeForYou: currentVisible,
      reservePool: currentReserve,
      becauseYouLiked: currentBecause,
      upvotedKeys: currentUpvoted,
    };
  }

  const target = getTrackIdentity(track);
  const voteKey = target.songKey || target.videoId;

  if (action === 'thumbs_up') {
    if (voteKey) {
      currentUpvoted.add(voteKey);
    }
    return {
      visibleMadeForYou: currentVisible,
      reservePool: currentReserve,
      becauseYouLiked: currentBecause,
      upvotedKeys: currentUpvoted,
    };
  }

  const isDismissTrack =
    action === 'thumbs_down' ||
    action === 'wrong_mood' ||
    action === 'hide_track';
  const isDismissArtist = action === 'hide_artist';

  if (!isDismissTrack && !isDismissArtist) {
    return {
      visibleMadeForYou: currentVisible,
      reservePool: currentReserve,
      becauseYouLiked: currentBecause,
      upvotedKeys: currentUpvoted,
    };
  }

  const shouldRemove = (item) => {
    const id = getTrackIdentity(item);
    if (isDismissArtist) {
      return Boolean(
        target.canonicalArtist && id.canonicalArtist === target.canonicalArtist
      );
    }
    if (target.videoId && id.videoId === target.videoId) return true;
    if (target.songKey && id.songKey === target.songKey) return true;
    return false;
  };

  if (voteKey) {
    currentUpvoted.delete(voteKey);
  }

  const survivingVisible = currentVisible.filter((item) => !shouldRemove(item));
  const survivingReserve = currentReserve.filter((item) => !shouldRemove(item));

  // Backfill removed visible slots immediately from survivingReserve without duplicates
  const existingKeys = new Set(
    survivingVisible.map((item) => {
      const id = getTrackIdentity(item);
      return id.songKey || id.videoId;
    })
  );

  const nextVisible = [...survivingVisible];
  const nextReserve = [];
  const cap = Math.max(1, Math.floor(Number(visibleCount) || VISIBLE_MADE_FOR_YOU_COUNT));

  for (const candidate of survivingReserve) {
    const id = getTrackIdentity(candidate);
    const key = id.songKey || id.videoId;
    if (nextVisible.length < cap && (!key || !existingKeys.has(key))) {
      if (key) existingKeys.add(key);
      nextVisible.push(candidate);
    } else {
      nextReserve.push(candidate);
    }
  }

  const nextBecause = currentBecause
    .map((shelf) => {
      if (!shelf || !Array.isArray(shelf.items)) return null;
      const filteredItems = shelf.items.filter((item) => !shouldRemove(item));
      if (filteredItems.length === 0) return null;
      return {
        ...shelf,
        items: filteredItems,
      };
    })
    .filter(Boolean);

  return {
    visibleMadeForYou: nextVisible,
    reservePool: nextReserve,
    becauseYouLiked: nextBecause,
    upvotedKeys: currentUpvoted,
  };
}

/**
 * Deduplicates shelf impression batches in memory across React re-renders and route switches.
 * Key format: `"${shelfId}::${effectiveMood}::${variant}::${feedEpoch}::${first5Ids}"`.
 */
export function createImpressionTracker({
  recordImpressions,
  getPlatformFn = () => 'web',
  nowFn = () => Date.now(),
} = {}) {
  const loggedKeys = new Set();

  function buildKey({ shelfId, mood, variant, feedEpoch = 0, items = [] }) {
    const safeMood = normalizeMood(mood);
    const safeVariant = variant || 'mood_blended';
    const first5Ids = items
      .slice(0, 5)
      .map((item) => item?.videoId || item?.id || item?.songKey || '')
      .filter(Boolean)
      .join(',');
    return `${shelfId}::${safeMood}::${safeVariant}::${feedEpoch}::${first5Ids}`;
  }

  async function logShelfImpression({
    shelfId,
    items = [],
    mood = 'unspecified',
    variant = 'mood_blended',
    feedEpoch = 0,
    ts,
  } = {}) {
    if (!shelfId || !Array.isArray(items) || items.length === 0) {
      return { logged: false, key: null, batch: null };
    }

    const key = buildKey({ shelfId, mood, variant, feedEpoch, items });
    if (loggedKeys.has(key)) {
      return { logged: false, key, batch: null };
    }

    loggedKeys.add(key);

    const batch = createImpressionBatch({
      shelfId,
      items: items.map((item, idx) => ({
        ...item,
        rank: typeof item.rank === 'number' ? item.rank : idx,
        source: item.source || 'up_next',
        score: typeof item.score === 'number' ? item.score : 0,
      })),
      ts: typeof ts === 'number' ? ts : nowFn(),
      mood: normalizeMood(mood),
      variant: variant || 'mood_blended',
      platform: getPlatformFn(),
    });

    if (typeof recordImpressions === 'function') {
      await recordImpressions(batch);
    }

    return { logged: true, key, batch };
  }

  return {
    logShelfImpression,
    buildKey,
    hasLoggedKey: (key) => loggedKeys.has(key),
    getLoggedCount: () => loggedKeys.size,
    reset: () => loggedKeys.clear(),
  };
}

/**
 * Computes presentation state for `StaleMoodBanner.jsx`.
 */
export function getStaleMoodBannerModel(moodState, now = Date.now()) {
  const stale = isMoodStale(moodState, now);
  if (!stale || !moodState?.mood || moodState.mood === 'unspecified') {
    return {
      visible: false,
      moodSlug: 'unspecified',
      moodLabel: '',
      promptText: '',
    };
  }
  const slug = normalizeMood(moodState.mood);
  const meta = MOOD_DISPLAY_META[slug];
  const moodLabel =
    meta?.label || slug.charAt(0).toUpperCase() + slug.slice(1);

  return {
    visible: true,
    moodSlug: slug,
    moodLabel,
    emoji: meta?.emoji || '✨',
    promptText: `Still feeling ${moodLabel}?`,
  };
}

/**
 * Determines whether `ColdStartCard.jsx` should render on Home.
 */
export function shouldShowColdStartCard({
  profileSummary,
  seedArtists = [],
  dismissedThisSession = false,
} = {}) {
  if (dismissedThisSession) return false;
  if (!profileSummary || profileSummary.isColdStart !== true) return false;
  const savedCount = Array.isArray(seedArtists) ? seedArtists.length : 0;
  return savedCount < 3;
}

/**
 * Derives the dynamic header title for the primary Home recommendation shelf.
 */
export function deriveMadeForYouTitle({
  effectiveMood = 'unspecified',
  profileSummary = null,
  items = [],
} = {}) {
  if (
    Array.isArray(items) &&
    items.length > 0 &&
    items.every((item) => item?.source === 'favorites_radio')
  ) {
    return 'Radio from your favorites';
  }

  const mood = normalizeMood(effectiveMood);
  const alpha = Number(profileSummary?.alpha) || 0;
  if (mood !== 'unspecified' && alpha > 0) {
    const label = (MOOD_DISPLAY_META[mood]?.label || mood).toLowerCase();
    return `Made for your ${label} mood`;
  }

  return 'Made for you';
}

/**
 * Lock-screen-safe Autoplay coordinator used by `AudioContext.jsx`.
 * Pre-fetches the next recommendation and pre-warms its direct audio stream URL
 * while the final queue track is playing so `ended` transitions synchronously.
 */
export function createAutoplayCoordinator({
  engine,
  getEffectiveMoodFn = () => 'unspecified',
  preloadStreamFn: initialPreloadStreamFn = null,
} = {}) {
  let preloadStreamFn = initialPreloadStreamFn;
  const sessionPlayedVideoIds = new Set();
  const sessionPlayedSongKeys = new Set();
  let recentArtists = [];
  let pendingTrack = null;
  let prefetchEpoch = 0;
  let inFlightPrefetch = null;

  function recordSessionTrackStart(track) {
    if (!track || typeof track !== 'object') return;
    const { videoId, songKey, canonicalArtist } = getTrackIdentity(track);
    if (videoId) sessionPlayedVideoIds.add(videoId);
    if (songKey) sessionPlayedSongKeys.add(songKey);
    if (canonicalArtist) {
      recentArtists = [
        canonicalArtist,
        ...recentArtists.filter((a) => a !== canonicalArtist),
      ].slice(0, MAX_RECENT_AUTOPLAY_ARTISTS);
    }

    // If the user just started playing the pending track manually, clear it
    if (
      pendingTrack &&
      ((videoId && pendingTrack.videoId === videoId) ||
        (songKey && pendingTrack.songKey === songKey))
    ) {
      pendingTrack = null;
    }
  }

  function clearPending() {
    prefetchEpoch += 1;
    pendingTrack = null;
    inFlightPrefetch = null;
  }

  function isEligibleForAutoplay({ currentTrack, queue, repeatMode, autoplayRecsEnabled }) {
    if (!autoplayRecsEnabled) return false;
    if (repeatMode && repeatMode !== 'off') return false;
    if (!Array.isArray(queue) || queue.length === 0 || !currentTrack) return false;

    const curId = currentTrack.videoId || currentTrack.id;
    const idx = queue.findIndex(
      (t) => (curId && (t.videoId === curId || t.id === curId))
    );
    return idx === queue.length - 1;
  }

  async function resolveNextCandidate({ likedTracks = [] } = {}) {
    if (!engine) return null;

    // Seed session exclusions with current history
    const excludeVideoIds = Array.from(sessionPlayedVideoIds);
    const excludeSongKeys = Array.from(sessionPlayedSongKeys);

    let candidate = await engine.getAutoplayNext({
      excludeVideoIds,
      excludeSongKeys,
      recentArtists,
    });

    if (!candidate && typeof engine.getRecommendations === 'function') {
      const recs = await engine.getRecommendations({
        activeMood: getEffectiveMoodFn(),
        likedTracks,
      });
      candidate = await engine.getAutoplayNext({
        rankedCandidates: recs?.madeForYou || [],
        excludeVideoIds,
        excludeSongKeys,
        recentArtists,
      });
    }

    return candidate ? toPlayableTrack(candidate, { recOrigin: 'autoplay' }) : null;
  }

  async function maybePrefetchForQueue({
    currentTrack,
    queue,
    repeatMode = 'off',
    autoplayRecsEnabled = true,
    likedTracks = [],
  } = {}) {
    // Make sure currentTrack & existing queue items are excluded from autoplay duplicates
    if (Array.isArray(queue)) {
      for (const qTrack of queue) {
        const id = getTrackIdentity(qTrack);
        if (id.videoId) sessionPlayedVideoIds.add(id.videoId);
        if (id.songKey) sessionPlayedSongKeys.add(id.songKey);
      }
    }
    if (currentTrack) {
      recordSessionTrackStart(currentTrack);
    }

    if (
      !isEligibleForAutoplay({
        currentTrack,
        queue,
        repeatMode,
        autoplayRecsEnabled,
      })
    ) {
      clearPending();
      return null;
    }

    if (
      pendingTrack &&
      !sessionPlayedVideoIds.has(pendingTrack.videoId) &&
      (!pendingTrack.songKey || !sessionPlayedSongKeys.has(pendingTrack.songKey))
    ) {
      if (typeof preloadStreamFn === 'function' && pendingTrack.videoId) {
        preloadStreamFn(pendingTrack.videoId);
      }
      return pendingTrack;
    }

    if (inFlightPrefetch) {
      return inFlightPrefetch;
    }

    const myEpoch = ++prefetchEpoch;
    inFlightPrefetch = (async () => {
      try {
        const nextPlayable = await resolveNextCandidate({ likedTracks });
        if (myEpoch !== prefetchEpoch || !nextPlayable) {
          return null;
        }
        pendingTrack = nextPlayable;
        if (typeof preloadStreamFn === 'function' && nextPlayable.videoId) {
          preloadStreamFn(nextPlayable.videoId);
        }
        return nextPlayable;
      } catch {
        return null;
      } finally {
        if (myEpoch === prefetchEpoch) {
          inFlightPrefetch = null;
        }
      }
    })();

    return inFlightPrefetch;
  }

  /**
   * Consumes the pre-warmed autoplay candidate synchronously on `ended` (zero `await`
   * before `playSelectedTrack` so Android lock-screen audio continues uninterrupted),
   * falling back cleanly to async resolution if no candidate was pre-fetched yet.
   */
  function consumeOnQueueEnd({
    repeatMode = 'off',
    autoplayRecsEnabled = true,
    likedTracks = [],
  } = {}) {
    if (!autoplayRecsEnabled || (repeatMode && repeatMode !== 'off')) {
      return { action: 'none', track: null, origin: null, promise: null };
    }

    if (
      pendingTrack &&
      !sessionPlayedVideoIds.has(pendingTrack.videoId) &&
      (!pendingTrack.songKey || !sessionPlayedSongKeys.has(pendingTrack.songKey))
    ) {
      const readyTrack = pendingTrack;
      pendingTrack = null;
      prefetchEpoch += 1;
      recordSessionTrackStart(readyTrack);
      return {
        action: 'play_sync',
        track: readyTrack,
        origin: 'autoplay',
        promise: null,
      };
    }

    const fallbackEpoch = ++prefetchEpoch;
    const promise = (async () => {
      const resolved = await resolveNextCandidate({ likedTracks });
      if (fallbackEpoch !== prefetchEpoch || !resolved) {
        return null;
      }
      recordSessionTrackStart(resolved);
      return resolved;
    })();

    return {
      action: 'play_async',
      track: null,
      origin: 'autoplay',
      promise,
    };
  }

  return {
    setPreloadStreamFn: (fn) => {
      preloadStreamFn = typeof fn === 'function' ? fn : null;
    },
    recordSessionTrackStart,
    clearPending,
    isEligibleForAutoplay,
    maybePrefetchForQueue,
    consumeOnQueueEnd,
    getPendingTrack: () => pendingTrack,
    getSessionStateSnapshot: () => ({
      playedVideoIds: Array.from(sessionPlayedVideoIds),
      playedSongKeys: Array.from(sessionPlayedSongKeys),
      recentArtists: [...recentArtists],
      pendingVideoId: pendingTrack?.videoId || null,
    }),
  };
}

/**
 * Serializes recommendation history & preferences for JSON file export.
 */
export async function serializeExportPayload(
  engine,
  { includeImpressions = true, nowFn = () => Date.now() } = {}
) {
  const payload = await engine.exportData({ includeImpressions });
  const d = new Date(nowFn());
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const fileName = `super-culture-recs-${yyyy}-${mm}-${dd}.json`;
  const jsonText = JSON.stringify(payload, null, 2);

  return {
    fileName,
    payload,
    jsonText,
  };
}

/**
 * Validates and imports a recommendation JSON backup string into the engine.
 */
export async function parseAndImportRecBackup(
  rawJsonText,
  engine,
  { likedTracks = [], playlistTracks = [] } = {}
) {
  if (typeof rawJsonText !== 'string' || !rawJsonText.trim()) {
    throw new Error('Backup file is empty.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    throw new Error('Invalid JSON format in backup file.');
  }

  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
    throw new Error(
      `Unsupported backup schemaVersion (expected 1, received ${
        parsed?.schemaVersion ?? 'missing'
      }).`
    );
  }

  return engine.importData(parsed, { likedTracks, playlistTracks });
}

/**
 * Computes human-readable Settings overview stats from storage + active profile summary.
 */
export function buildRecOverviewStats({
  storageStats = null,
  events = [],
  profileSummary = null,
  abDayToggleEnabled = true,
  now = Date.now(),
} = {}) {
  const perMoodCounts = {};
  if (Array.isArray(events)) {
    for (const evt of events) {
      if (!evt || (evt.type === 'play' && evt.outcome === 'bounce')) continue;
      const m = normalizeMood(evt.mood);
      if (m !== 'unspecified') {
        perMoodCounts[m] = (perMoodCounts[m] || 0) + 1;
      }
    }
  }

  const moodBadges = Object.entries(MOOD_DISPLAY_META)
    .map(([slug, meta]) => ({
      slug,
      label: meta.label,
      emoji: meta.emoji,
      count: perMoodCounts[slug] || 0,
    }))
    .filter((b) => b.count > 0)
    .sort((a, b) => b.count - a.count);

  const variant =
    profileSummary?.variant || getVariantForDate(now, abDayToggleEnabled);
  const alpha = Number(profileSummary?.alpha) || 0;

  return {
    totalEvents: Number(storageStats?.totalEvents ?? events.length) || 0,
    playEvents: Number(storageStats?.playEvents) || 0,
    feedbackEvents: Number(storageStats?.feedbackEvents) || 0,
    rollupsCount: Number(storageStats?.rollupsCount) || 0,
    seedCacheCount: Number(storageStats?.seedCacheCount) || 0,
    lastCompactionAt: storageStats?.lastCompactionAt || null,
    variant,
    feedModeLabel: variant === 'global_only' ? 'Global Only' : 'Mood Blended',
    abActive: Boolean(abDayToggleEnabled),
    alphaPct: Math.round(alpha * 100),
    moodBadges,
  };
}
