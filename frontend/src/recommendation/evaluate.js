/**
 * Single-user evaluation helpers: local day-of-year A/B variant scheduling,
 * per-variant session telemetry metrics, and zero-leakage offline Recall@K holdout evaluation.
 *
 * Pure ES module with zero runtime or platform dependencies.
 */

import { buildSongKey } from './normalize.js';
import { buildTasteProfile } from './profile.js';
import { rankCandidates } from './rank.js';

export const MIN_MEANINGFUL_PLAYS_PER_VARIANT = 30;

/**
 * Computes the local day-of-year (`1..366`) in a DST-safe manner.
 *
 * @param {number | Date} [ts]
 * @returns {number}
 */
export function getLocalDayOfYear(ts = Date.now()) {
  const d =
    ts instanceof Date
      ? ts
      : new Date(Number.isFinite(Number(ts)) ? Number(ts) : Date.now());
  const startOfYearUtc = Date.UTC(d.getFullYear(), 0, 1);
  const currentLocalDayUtc = Date.UTC(
    d.getFullYear(),
    d.getMonth(),
    d.getDate()
  );
  return Math.floor((currentLocalDayUtc - startOfYearUtc) / 86_400_000) + 1;
}

/**
 * Resolves the daily feed variant (`'mood_blended' | 'global_only'`).
 * - When `abDayToggleEnabled` is `false`, always returns `'mood_blended'`.
 * - Otherwise uses local day-of-year (1..366): even -> `'mood_blended'`, odd -> `'global_only'`.
 *
 * @param {number | Date} [ts]
 * @param {boolean} [abDayToggleEnabled]
 * @returns {'mood_blended' | 'global_only'}
 */
export function getVariantForDate(ts = Date.now(), abDayToggleEnabled = true) {
  if (!abDayToggleEnabled) {
    return 'mood_blended';
  }
  const dayOfYear = getLocalDayOfYear(ts);
  return dayOfYear % 2 === 0 ? 'mood_blended' : 'global_only';
}

function summarizeMetricSlice(eventsSlice, impressionsSlice) {
  const safeEvents = Array.isArray(eventsSlice) ? eventsSlice : [];
  const safeImpressions = Array.isArray(impressionsSlice) ? impressionsSlice : [];

  const impressionBatches = safeImpressions.length;
  let impressionItems = 0;
  for (const batch of safeImpressions) {
    if (Array.isArray(batch?.items)) {
      impressionItems += batch.items.length;
    }
  }

  const plays = [];
  let recClicks = 0;
  let thumbsUp = 0;
  let thumbsDown = 0;
  let wrongMood = 0;

  for (const evt of safeEvents) {
    if (!evt || typeof evt !== 'object') continue;
    const isFeedback =
      evt.type === 'feedback' ||
      (typeof evt.action === 'string' && evt.action.trim() !== '');

    if (isFeedback) {
      if (evt.action === 'thumbs_up') thumbsUp += 1;
      else if (evt.action === 'thumbs_down') thumbsDown += 1;
      else if (evt.action === 'wrong_mood') wrongMood += 1;
      continue;
    }

    if (evt.type === 'play' && evt.outcome !== 'bounce') {
      plays.push(evt);
      if (evt.origin === 'rec_shelf') {
        recClicks += 1;
      }
    }
  }

  const playCount = plays.length;
  const ctr = impressionItems > 0 ? recClicks / impressionItems : null;

  let playsWithDuration = 0;
  let halfPlays = 0;
  let completions = 0;
  let skips = 0;

  for (const p of plays) {
    const dur = Number(p.durationMs);
    const played = Number(p.playedMs);
    if (Number.isFinite(dur) && dur > 0) {
      playsWithDuration += 1;
      if (Number.isFinite(played) && played >= 0.5 * dur) {
        halfPlays += 1;
      }
    }

    if (p.outcome === 'completed' || p.outcome === 'replayed') {
      completions += 1;
    } else if (p.outcome === 'skipped') {
      skips += 1;
    }
  }

  const halfPlayRate =
    playsWithDuration > 0 ? halfPlays / playsWithDuration : null;
  const completionRate = playCount > 0 ? completions / playCount : null;
  const skipRate = playCount > 0 ? skips / playCount : null;

  const feedbackDenom = thumbsUp + thumbsDown;
  const positiveFeedbackRatio =
    feedbackDenom > 0 ? thumbsUp / feedbackDenom : null;

  return {
    impressionBatches,
    impressionItems,
    recClicks,
    ctr,
    playCount,
    halfPlayRate,
    completionRate,
    skipRate,
    thumbsUp,
    thumbsDown,
    wrongMood,
    positiveFeedbackRatio,
  };
}

/**
 * Computes engagement and satisfaction metrics overall and split by feed variant
 * (`mood_blended` vs. `global_only`).
 *
 * @param {{ events?: Array<object>, impressions?: Array<object> }} [params]
 */
export function computeSessionMetrics({ events = [], impressions = [] } = {}) {
  const safeEvents = Array.isArray(events) ? events : [];
  const safeImpressions = Array.isArray(impressions) ? impressions : [];

  const overall = summarizeMetricSlice(safeEvents, safeImpressions);

  const moodBlended = summarizeMetricSlice(
    safeEvents.filter((e) => (e?.variant || 'mood_blended') === 'mood_blended'),
    safeImpressions.filter(
      (i) => (i?.variant || 'mood_blended') === 'mood_blended'
    )
  );

  const globalOnly = summarizeMetricSlice(
    safeEvents.filter((e) => e?.variant === 'global_only'),
    safeImpressions.filter((i) => i?.variant === 'global_only')
  );

  const lowSample =
    moodBlended.playCount < MIN_MEANINGFUL_PLAYS_PER_VARIANT ||
    globalOnly.playCount < MIN_MEANINGFUL_PLAYS_PER_VARIANT;

  return {
    overall,
    byVariant: {
      mood_blended: moodBlended,
      global_only: globalOnly,
    },
    lowSample,
    note:
      'Single-user daily variant alternation is noisy at small sample sizes (< 30 plays per variant). Interpret differences directionally.',
  };
}

function lookupSeedCandidates(candidatesBySeed, seed) {
  if (!candidatesBySeed || !seed) return [];
  if (candidatesBySeed instanceof Map) {
    return (
      candidatesBySeed.get(seed.songKey) ||
      candidatesBySeed.get(seed.videoId) ||
      []
    );
  }
  if (typeof candidatesBySeed === 'object') {
    return (
      candidatesBySeed[seed.songKey] ||
      candidatesBySeed[seed.videoId] ||
      []
    );
  }
  return [];
}

/**
 * Runs a zero-leakage chronological holdout Recall@K sanity check on a user's liked songs.
 * Holds out the newest `holdoutCount` likes, strips all held-out songs from training likes,
 * events, and rollups, seeds ONLY from `trainProfile.topSeeds`, and measures top-K recall.
 */
export function evaluateRecallAtK({
  likes = [],
  events = [],
  rollups = [],
  candidatesBySeed = {},
  k = 50,
  holdoutCount = 20,
  minLikes = 50,
  now = Date.now(),
} = {}) {
  const safeK = Math.max(1, Math.floor(Number(k) || 50));
  const safeMinLikes = Math.max(1, Math.floor(Number(minLikes) || 50));
  const safeHoldoutCount = Math.max(1, Math.floor(Number(holdoutCount) || 20));
  const safeLikes = Array.isArray(likes) ? likes.filter(Boolean) : [];

  if (safeLikes.length < safeMinLikes) {
    return {
      eligible: false,
      hitCount: 0,
      holdoutSize: 0,
      recallAtK: null,
      k: safeK,
      note: `Need at least ${safeMinLikes} likes for a meaningful Recall@${safeK} sanity check.`,
    };
  }

  // Sort likes newest-first by addedAt (falling back to ts, then reverse index for stable ordering)
  const indexedLikes = safeLikes.map((track, idx) => {
    const rawTs = track?.addedAt ?? track?.ts ?? 0;
    const addedAt = Number.isFinite(Number(rawTs)) ? Number(rawTs) : 0;
    const keyInfo = buildSongKey(track);
    return {
      track,
      idx,
      addedAt,
      songKey: keyInfo.songKey,
      videoId: keyInfo.videoId,
    };
  });

  indexedLikes.sort((a, b) => {
    if (b.addedAt !== a.addedAt) return b.addedAt - a.addedAt;
    return a.idx - b.idx;
  });

  // Select newest `holdoutCount` unique-songKey likes as holdout
  const holdoutSongKeys = new Set();
  const holdoutVideoIds = new Set();
  const trainLikes = [];

  for (const entry of indexedLikes) {
    if (!entry.songKey) continue;
    if (holdoutSongKeys.size < safeHoldoutCount) {
      holdoutSongKeys.add(entry.songKey);
      if (entry.videoId) holdoutVideoIds.add(entry.videoId);
    } else if (
      !holdoutSongKeys.has(entry.songKey) &&
      (!entry.videoId || !holdoutVideoIds.has(entry.videoId))
    ) {
      trainLikes.push(entry.track);
    }
  }

  const holdoutSize = holdoutSongKeys.size;
  if (holdoutSize === 0) {
    return {
      eligible: false,
      hitCount: 0,
      holdoutSize: 0,
      recallAtK: null,
      k: safeK,
      note: `Need at least ${safeMinLikes} likes for a meaningful Recall@${safeK} sanity check.`,
    };
  }

  // Zero-leakage filtering: strip ALL events & rollups referencing any held-out songKey or videoId
  const safeEvents = Array.isArray(events) ? events : [];
  const trainEvents = safeEvents.filter((evt) => {
    if (!evt || typeof evt !== 'object') return false;
    const sk =
      typeof evt.songKey === 'string' && evt.songKey.trim()
        ? evt.songKey.trim()
        : buildSongKey(evt).songKey;
    const vid = typeof evt.videoId === 'string' ? evt.videoId.trim() : '';
    if (sk && holdoutSongKeys.has(sk)) return false;
    if (vid && holdoutVideoIds.has(vid)) return false;
    return true;
  });

  const safeRollups = Array.isArray(rollups) ? rollups : [];
  const trainRollups = safeRollups.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    return !holdoutSongKeys.has(r.songKey);
  });

  const trainProfile = buildTasteProfile({
    events: trainEvents,
    rollups: trainRollups,
    likedTracks: trainLikes,
    activeMood: 'unspecified',
    variant: 'global_only',
    now,
  });

  // Gather candidates strictly from trainProfile.topSeeds (double-checking zero holdout seed leakage)
  const gatheredCandidates = [];
  for (const seed of trainProfile.topSeeds) {
    if (
      holdoutSongKeys.has(seed.songKey) ||
      (seed.videoId && holdoutVideoIds.has(seed.videoId))
    ) {
      continue;
    }

    const seedList = lookupSeedCandidates(candidatesBySeed, seed);
    if (!Array.isArray(seedList)) continue;

    for (let i = 0; i < seedList.length; i++) {
      const cand = seedList[i];
      if (!cand || typeof cand !== 'object') continue;
      gatheredCandidates.push({
        ...cand,
        seedVideoId: cand.seedVideoId ?? seed.videoId,
        seedSongKey: cand.seedSongKey ?? seed.songKey,
        seedTitle: cand.seedTitle ?? seed.title,
        seedArtist: cand.seedArtist ?? seed.artist,
        seedScore: cand.seedScore ?? seed.score,
        rankInSeed: cand.rankInSeed ?? i,
      });
    }
  }

  const ranked = rankCandidates({
    candidates: gatheredCandidates,
    profile: trainProfile,
    limit: safeK,
    allowLiked: false,
    rngSeed: 'eval_recall',
    now,
  });

  const matchedHoldouts = new Set();
  for (const item of ranked.slice(0, safeK)) {
    if (item?.songKey && holdoutSongKeys.has(item.songKey)) {
      matchedHoldouts.add(item.songKey);
    } else if (item?.videoId && holdoutVideoIds.has(item.videoId)) {
      const info = buildSongKey(item);
      if (holdoutSongKeys.has(info.songKey)) {
        matchedHoldouts.add(info.songKey);
      }
    }
  }

  const hitCount = matchedHoldouts.size;
  return {
    eligible: true,
    hitCount,
    holdoutSize,
    recallAtK: hitCount / holdoutSize,
    k: safeK,
    note: `Directional sanity check only (${holdoutSize}-track holdout has high variance).`,
  };
}
