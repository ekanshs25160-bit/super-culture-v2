/**
 * On-device taste profile builder with 30-day exponential decay, daily play credit
 * & logarithmic loop caps, signed max-abs normalization, and mood blending.
 *
 * Pure ES module with zero runtime or platform dependencies.
 */

import {
  SCRIPT_BUCKETS,
  TIME_BUCKETS,
  buildSongKey,
  normalizeArtist,
  normalizeMood,
  resolveTrackArtistDisplay,
  resolveTrackTitleDisplay,
} from './normalize.js';

import {
  BASE_WEIGHTS,
  AUTOPLAY_MULTIPLIERS,
  FEED_VARIANTS,
  getEventBaseWeight,
} from './events.js';

import {
  normalizeFeatureVector,
  computeTrackMoodFit,
  buildArtistFeatureCentroids,
  buildLearnedMoodCentroid,
} from './features.js';

export const HALF_LIFE_DAYS = 30;
export const MOOD_RAMP_THRESHOLD = 15;
export const MAX_MOOD_ALPHA = 0.85;
export const TIME_BUCKET_MIN_EVENTS = 5;
export const TIME_BUCKET_BLEND_WEIGHT = 0.2;
export const MAX_PLAY_CREDITS_PER_DAY = 2;
export const LOOP_SCORE_CAP = 4.0;
export const MAX_TOP_SEEDS = 8;
export const MAX_SEEDS_PER_ARTIST = 2;
export const MAX_TOP_ARTISTS = 10;
export const MAX_MOST_PLAYED = 10;
export const FREQUENCY_BONUS_CAP = 0.35;
export const FREQUENCY_BONUS_SCALE = 0.12;
export const FEATURED_ARTIST_SHARE = 0.4;
export const SEED_ARTIST_BASELINE_WEIGHT = 1.5;
export const DEFAULT_LIBRARY_FALLBACK_AGE_DAYS = 14;
export const DAY_MS = 86_400_000;

const POSITIVE_PLAY_OUTCOMES = new Set(['completed', 'replayed', 'partial']);
const COUNTED_PLAY_OUTCOMES = new Set(['completed', 'replayed']);

function extractThumbnailUrl(track) {
  if (!track || typeof track !== 'object') return '';
  if (typeof track.thumbnail === 'string' && track.thumbnail.trim()) {
    return track.thumbnail.trim();
  }
  if (typeof track.thumbnailUrl === 'string' && track.thumbnailUrl.trim()) {
    return track.thumbnailUrl.trim();
  }
  if (typeof track.thumbnail_url === 'string' && track.thumbnail_url.trim()) {
    return track.thumbnail_url.trim();
  }
  if (typeof track.cover === 'string' && track.cover.trim()) {
    return track.cover.trim();
  }
  if (typeof track.albumArt === 'string' && track.albumArt.trim()) {
    return track.albumArt.trim();
  }
  if (Array.isArray(track.thumbnails) && track.thumbnails.length > 0) {
    const last = track.thumbnails[track.thumbnails.length - 1];
    if (typeof last?.url === 'string') return last.url;
  }
  return '';
}

function computeFrequencyBonus(distinctDaysCount) {
  const safeDays = Number.isFinite(Number(distinctDaysCount))
    ? Math.max(0, Number(distinctDaysCount))
    : 0;
  return Math.min(FREQUENCY_BONUS_CAP, FREQUENCY_BONUS_SCALE * Math.log2(1 + safeDays));
}

function resolveTopMoodFromMap(playsByMoodMap) {
  let bestMood = 'unspecified';
  let bestPlays = 0;
  let bestPlayedMs = -1;
  let bestLastPlayedAt = -1;

  for (const [mood, stats] of playsByMoodMap.entries()) {
    if (!mood || mood === 'unspecified' || !stats || stats.plays <= 0) continue;
    const isBetter =
      stats.plays > bestPlays ||
      (stats.plays === bestPlays && stats.playedMs > bestPlayedMs) ||
      (stats.plays === bestPlays &&
        stats.playedMs === bestPlayedMs &&
        stats.lastPlayedAt > bestLastPlayedAt) ||
      (stats.plays === bestPlays &&
        stats.playedMs === bestPlayedMs &&
        stats.lastPlayedAt === bestLastPlayedAt &&
        mood < bestMood);

    if (isBetter) {
      bestMood = mood;
      bestPlays = stats.plays;
      bestPlayedMs = stats.playedMs;
      bestLastPlayedAt = stats.lastPlayedAt;
    }
  }

  let totalMoodTaggedPlays = 0;
  for (const [mood, stats] of playsByMoodMap.entries()) {
    if (mood && mood !== 'unspecified' && stats && stats.plays > 0) {
      totalMoodTaggedPlays += stats.plays;
    }
  }

  const moodShare =
    bestMood !== 'unspecified' && totalMoodTaggedPlays > 0
      ? bestPlays / totalMoodTaggedPlays
      : 0;

  return {
    topMood: bestMood,
    moodShare,
  };
}

/**
 * Exponential time-decay factor with a 30-day half-life.
 *
 * @param {number} ageDays
 * @returns {number}
 */
export function decayFactor(ageDays) {
  const safeAge = Number.isFinite(Number(ageDays)) ? Math.max(0, Number(ageDays)) : 0;
  return Math.pow(0.5, safeAge / HALF_LIFE_DAYS);
}

/**
 * Compresses positive play score sums logarithmically and caps at `LOOP_SCORE_CAP` (4.0)
 * so obsessively looping a single track cannot dominate the taste profile.
 *
 * @param {number} rawPositiveSum
 * @returns {number}
 */
export function capPositivePlaySum(rawPositiveSum) {
  const safe = Number.isFinite(Number(rawPositiveSum))
    ? Math.max(0, Number(rawPositiveSum))
    : 0;
  return Math.min(LOOP_SCORE_CAP, Math.log2(1 + safe));
}

/**
 * Normalizes a Map (or plain object) of signed scores onto `[-1, 1]` by dividing
 * by `max(|v|)`. Returns a zeroed Map if `maxAbs < epsilon` (never NaN or Infinity).
 *
 * @param {Map<string, number> | Record<string, number>} scoreMap
 * @param {number} [epsilon]
 * @returns {Map<string, number>}
 */
export function signedMaxAbsNormalize(scoreMap, epsilon = 1e-6) {
  const entries =
    scoreMap instanceof Map
      ? Array.from(scoreMap.entries())
      : scoreMap && typeof scoreMap === 'object'
      ? Object.entries(scoreMap)
      : [];

  let maxAbs = 0;
  for (const [, rawVal] of entries) {
    const val = Number(rawVal);
    if (Number.isFinite(val)) {
      const abs = Math.abs(val);
      if (abs > maxAbs) {
        maxAbs = abs;
      }
    }
  }

  const normalized = new Map();
  if (maxAbs < epsilon) {
    for (const [key] of entries) {
      normalized.set(key, 0);
    }
    return normalized;
  }

  for (const [key, rawVal] of entries) {
    const val = Number(rawVal);
    if (!Number.isFinite(val) || val === 0) {
      normalized.set(key, 0);
    } else {
      const ratio = Math.max(-1, Math.min(1, val / maxAbs));
      normalized.set(key, ratio === 0 ? 0 : ratio);
    }
  }

  return normalized;
}

function toUtcDayKey(ts) {
  const safeTs = Number.isFinite(Number(ts)) ? Number(ts) : 0;
  const d = new Date(safeTs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function ensureSongBucket(acc, songKey) {
  let bucket = acc.songs.get(songKey);
  if (!bucket) {
    bucket = {
      songKey,
      videoId: '',
      title: '',
      artist: '',
      canonicalArtist: '',
      featuredArtists: [],
      scriptBucket: 'other',
      thumbnail: '',
      lastTs: 0,
      totalPlays: 0,
      totalPlayedMs: 0,
      lastPlayedAt: 0,
      distinctDaysGlobal: new Set(),
      playsByMood: new Map(), // mood -> { plays, playedMs, distinctDays: Set, lastPlayedAt }
      positivePlays: [], // [{ weight, ts, mood, timeBucket }] (daily-credit capped)
      negativePlays: [], // [{ weight, ts, mood, timeBucket }] (uncapped skips)
      feedbackSignals: [], // [{ action, weight, ts, mood, timeBucket }] (uncapped explicit feedback)
      hasExplicitLikeSignal: false,
      latestLikeState: null, // 'like' | 'unlike' | null
      latestLikeTs: -1,
      hasExplicitPlaylistSignal: false,
    };
    acc.songs.set(songKey, bucket);
  }
  return bucket;
}

/**
 * Creates a mutable, incremental-ready profile accumulator that can be hydrated
 * once and patched in O(1) as new events arrive.
 */
export function createProfileAccumulator() {
  return {
    processedEventIds: new Set(),
    songs: new Map(), // songKey -> SongBucket
    artistDirectSignals: new Map(), // canonicalArtist -> Array<{ action, weight, ts, mood }>
    artistDisplayNames: new Map(), // canonicalArtist -> display string
    dailyPositivePlayCredits: new Map(), // `${utcDay}::${songKey}` -> count (max 2)
    recentPlayedSongKeys: new Map(), // songKey -> lastPlayTs
    eventsCountByMood: new Map(), // mood -> count of non-bounce meaningful events
    eventsCountByTimeBucket: new Map(), // timeBucket -> count
    hiddenTrackIds: new Set(),
    hiddenSongKeys: new Set(),
    hiddenArtists: new Set(),
    moodBlockedSongs: new Map(), // mood -> Set<songKey>
    likedVideoIds: new Set(),
    likedSongKeys: new Set(),
    unlikedSongKeys: new Set(),
    totalPlaySignals: 0,
  };
}

/**
 * Applies a single play or feedback event into an accumulator idempotently.
 *
 * @param {ReturnType<typeof createProfileAccumulator>} acc
 * @param {object} event
 * @returns {ReturnType<typeof createProfileAccumulator>}
 */
export function applyEventToAccumulator(acc, event) {
  if (!acc || !event || typeof event !== 'object') {
    return acc;
  }

  const eventId = typeof event.id === 'string' && event.id.trim() ? event.id.trim() : null;
  if (eventId) {
    if (acc.processedEventIds.has(eventId)) {
      return acc;
    }
    acc.processedEventIds.add(eventId);
  }

  const isFeedback =
    event.type === 'feedback' ||
    (typeof event.action === 'string' && event.action.trim() !== '');
  const isPlay = !isFeedback && (event.type === 'play' || Boolean(event.outcome));

  if (!isFeedback && !isPlay) {
    return acc;
  }

  // Skip accidental <2s bounces completely
  if (isPlay && event.outcome === 'bounce') {
    return acc;
  }

  const ts = Number.isFinite(Number(event.ts)) ? Number(event.ts) : 0;
  const mood = normalizeMood(event.mood);
  const timeBucket =
    typeof event.timeBucket === 'string' && TIME_BUCKETS.includes(event.timeBucket)
      ? event.timeBucket
      : null;

  const keyInfo =
    typeof event.songKey === 'string' && event.songKey.trim()
      ? {
          videoId: typeof event.videoId === 'string' ? event.videoId.trim() : '',
          songKey: event.songKey.trim(),
          canonicalArtist:
            typeof event.canonicalArtist === 'string'
              ? event.canonicalArtist.trim()
              : normalizeArtist(event.artist).canonicalArtist,
          featuredArtists: Array.isArray(event.featuredArtists)
            ? event.featuredArtists
            : [],
          scriptBucket:
            typeof event.scriptBucket === 'string' &&
            SCRIPT_BUCKETS.includes(event.scriptBucket)
              ? event.scriptBucket
              : 'other',
        }
      : buildSongKey(event);

  const { videoId, songKey, canonicalArtist, featuredArtists, scriptBucket } = keyInfo;
  const displayTitle = resolveTrackTitleDisplay(event);
  const displayArtist = resolveTrackArtistDisplay(event);

  if (canonicalArtist && displayArtist && !acc.artistDisplayNames.has(canonicalArtist)) {
    const primaryDisplay = normalizeArtist(displayArtist).primaryArtist || displayArtist;
    acc.artistDisplayNames.set(canonicalArtist, primaryDisplay);
  }

  // Count meaningful non-bounce event toward mood & time-bucket maturity
  if (mood !== 'unspecified') {
    acc.eventsCountByMood.set(mood, (acc.eventsCountByMood.get(mood) || 0) + 1);
  }
  if (timeBucket) {
    acc.eventsCountByTimeBucket.set(
      timeBucket,
      (acc.eventsCountByTimeBucket.get(timeBucket) || 0) + 1
    );
  }

  if (isPlay) {
    acc.totalPlaySignals += 1;
    if (songKey) {
      const prevTs = acc.recentPlayedSongKeys.get(songKey) ?? -Infinity;
      if (ts > prevTs) {
        acc.recentPlayedSongKeys.set(songKey, ts);
      }
    }
  }

  if (!songKey && !canonicalArtist) {
    return acc;
  }

  // Direct artist-level feedback (hide_artist / unhide_artist)
  if (isFeedback && event.action === 'hide_artist') {
    if (canonicalArtist) {
      acc.hiddenArtists.add(canonicalArtist);
      const list = acc.artistDirectSignals.get(canonicalArtist) || [];
      list.push({
        action: 'hide_artist',
        weight: getEventBaseWeight(event),
        ts,
        mood,
      });
      acc.artistDirectSignals.set(canonicalArtist, list);
    }
    return acc;
  }

  if (isFeedback && event.action === 'unhide_artist') {
    if (canonicalArtist) {
      acc.hiddenArtists.delete(canonicalArtist);
    }
    return acc;
  }

  if (!songKey) {
    return acc;
  }

  const bucket = ensureSongBucket(acc, songKey);
  const thumbnail = extractThumbnailUrl(event);
  if (ts >= bucket.lastTs) {
    bucket.lastTs = ts;
    if (videoId) bucket.videoId = videoId;
    if (displayTitle) bucket.title = displayTitle;
    if (displayArtist) bucket.artist = displayArtist;
    if (thumbnail) bucket.thumbnail = thumbnail;
  } else {
    if (!bucket.videoId && videoId) bucket.videoId = videoId;
    if (!bucket.title && displayTitle) bucket.title = displayTitle;
    if (!bucket.artist && displayArtist) bucket.artist = displayArtist;
    if (!bucket.thumbnail && thumbnail) bucket.thumbnail = thumbnail;
  }
  if (!bucket.canonicalArtist && canonicalArtist) {
    bucket.canonicalArtist = canonicalArtist;
  }
  if (featuredArtists.length > 0) {
    const mergedFeat = new Set([...bucket.featuredArtists, ...featuredArtists]);
    mergedFeat.delete(bucket.canonicalArtist);
    bucket.featuredArtists = Array.from(mergedFeat);
  }
  if (bucket.scriptBucket === 'other' && scriptBucket !== 'other') {
    bucket.scriptBucket = scriptBucket;
  }

  if (isPlay) {
    // Exact play counter (completed/replayed ONLY; uncapped by daily credit limit so UI counts stay exact)
    if (COUNTED_PLAY_OUTCOMES.has(event.outcome)) {
      const playedMs = Number.isFinite(Number(event.playedMs))
        ? Math.max(0, Number(event.playedMs))
        : 0;
      const utcDay = ts > 0 ? toUtcDayKey(ts) : '';

      bucket.totalPlays += 1;
      bucket.totalPlayedMs += playedMs;
      if (ts > bucket.lastPlayedAt) {
        bucket.lastPlayedAt = ts;
      }
      if (utcDay) {
        bucket.distinctDaysGlobal.add(utcDay);
      }

      let moodEntry = bucket.playsByMood.get(mood);
      if (!moodEntry) {
        moodEntry = {
          plays: 0,
          playedMs: 0,
          distinctDays: new Set(),
          lastPlayedAt: 0,
        };
        bucket.playsByMood.set(mood, moodEntry);
      }
      moodEntry.plays += 1;
      moodEntry.playedMs += playedMs;
      if (utcDay) {
        moodEntry.distinctDays.add(utcDay);
      }
      if (ts > moodEntry.lastPlayedAt) {
        moodEntry.lastPlayedAt = ts;
      }
    }

    const weight = getEventBaseWeight(event);
    if (POSITIVE_PLAY_OUTCOMES.has(event.outcome)) {
      if (weight > 0) {
        const dayCreditKey = `${toUtcDayKey(ts)}::${songKey}`;
        const usedCredits = acc.dailyPositivePlayCredits.get(dayCreditKey) || 0;
        if (usedCredits < MAX_PLAY_CREDITS_PER_DAY) {
          acc.dailyPositivePlayCredits.set(dayCreditKey, usedCredits + 1);
          bucket.positivePlays.push({ weight, ts, mood, timeBucket });
        }
      }
    } else if (weight < 0) {
      bucket.negativePlays.push({ weight, ts, mood, timeBucket });
    }
    return acc;
  }

  // Explicit feedback actions
  const action = event.action;
  const weight = getEventBaseWeight(event);

  if (action === 'hide_track') {
    if (videoId) acc.hiddenTrackIds.add(videoId);
    acc.hiddenSongKeys.add(songKey);
    bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
  } else if (action === 'unhide_track') {
    if (videoId) acc.hiddenTrackIds.delete(videoId);
    acc.hiddenSongKeys.delete(songKey);
  } else if (action === 'wrong_mood') {
    // Strictly mood-scoped: blocks and penalizes ONLY inside `mood`, never global or other moods
    if (mood !== 'unspecified') {
      let blockedSet = acc.moodBlockedSongs.get(mood);
      if (!blockedSet) {
        blockedSet = new Set();
        acc.moodBlockedSongs.set(mood, blockedSet);
      }
      blockedSet.add(songKey);
      bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
    }
  } else if (action === 'like') {
    bucket.hasExplicitLikeSignal = true;
    if (ts >= bucket.latestLikeTs) {
      bucket.latestLikeTs = ts;
      bucket.latestLikeState = 'like';
      if (videoId) acc.likedVideoIds.add(videoId);
      acc.likedSongKeys.add(songKey);
      acc.unlikedSongKeys.delete(songKey);
    }
    bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
  } else if (action === 'unlike') {
    bucket.hasExplicitLikeSignal = true;
    if (ts >= bucket.latestLikeTs) {
      bucket.latestLikeTs = ts;
      bucket.latestLikeState = 'unlike';
      if (videoId) acc.likedVideoIds.delete(videoId);
      acc.likedSongKeys.delete(songKey);
      acc.unlikedSongKeys.add(songKey);
    }
    bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
  } else if (action === 'add_to_playlist') {
    bucket.hasExplicitPlaylistSignal = true;
    bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
  } else {
    // thumbs_up, thumbs_down, etc.
    bucket.feedbackSignals.push({ action, weight, ts, mood, timeBucket });
  }

  return acc;
}

function addMapScore(map, key, delta) {
  if (!key || !Number.isFinite(delta) || delta === 0) return;
  map.set(key, (map.get(key) || 0) + delta);
}

/**
 * Builds a normalized, mood-blended user taste profile from raw events (or a pre-hydrated
 * accumulator), compacted monthly rollups, library likes/playlists, explicit blocks, and seed artists.
 */
export function buildTasteProfile({
  accumulator = null,
  events = [],
  rollups = [],
  likedTracks = [],
  playlistTracks = [],
  playlists = [],
  trackFeatures = [],
  explicitState = null,
  seedArtists = [],
  activeMood: rawActiveMood = 'unspecified',
  activeTimeBucket = null,
  variant: rawVariant = 'mood_blended',
  now = Date.now(),
} = {}) {
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const activeMood = normalizeMood(rawActiveMood);
  const variant =
    typeof rawVariant === 'string' && FEED_VARIANTS.includes(rawVariant)
      ? rawVariant
      : 'mood_blended';

  // Use provided accumulator (cloning sets we mutate locally) or hydrate a fresh one from `events`
  const acc = accumulator || createProfileAccumulator();
  if (!accumulator && Array.isArray(events) && events.length > 0) {
    const sortedEvents = [...events].sort((a, b) => (a?.ts || 0) - (b?.ts || 0));
    for (const evt of sortedEvents) {
      applyEventToAccumulator(acc, evt);
    }
  }

  const hiddenTrackIds = new Set(acc.hiddenTrackIds);
  const hiddenSongKeys = new Set(acc.hiddenSongKeys);
  const hiddenArtists = new Set(acc.hiddenArtists);
  const moodBlockedByMood = new Map();
  for (const [m, set] of acc.moodBlockedSongs.entries()) {
    moodBlockedByMood.set(m, new Set(set));
  }

  // Merge persisted explicitState (e.g. restored from Android eviction mirror)
  if (explicitState && typeof explicitState === 'object') {
    if (Array.isArray(explicitState.hiddenTrackIds)) {
      for (const id of explicitState.hiddenTrackIds) {
        if (typeof id === 'string' && id.trim()) hiddenTrackIds.add(id.trim());
      }
    }
    if (Array.isArray(explicitState.hiddenSongKeys)) {
      for (const sk of explicitState.hiddenSongKeys) {
        if (typeof sk === 'string' && sk.trim()) hiddenSongKeys.add(sk.trim());
      }
    }
    if (Array.isArray(explicitState.hiddenArtists)) {
      for (const art of explicitState.hiddenArtists) {
        if (typeof art === 'string' && art.trim()) hiddenArtists.add(art.trim());
      }
    }
    if (
      explicitState.moodBlockedSongs &&
      typeof explicitState.moodBlockedSongs === 'object'
    ) {
      for (const [rawM, list] of Object.entries(explicitState.moodBlockedSongs)) {
        const normM = normalizeMood(rawM);
        if (normM !== 'unspecified' && Array.isArray(list)) {
          let set = moodBlockedByMood.get(normM);
          if (!set) {
            set = new Set();
            moodBlockedByMood.set(normM, set);
          }
          for (const sk of list) {
            if (typeof sk === 'string' && sk.trim()) set.add(sk.trim());
          }
        }
      }
    }
  }

  const activeMoodBlockedSongs =
    activeMood !== 'unspecified' && moodBlockedByMood.has(activeMood)
      ? new Set(moodBlockedByMood.get(activeMood))
      : new Set();

  const likedVideoIds = new Set(acc.likedVideoIds);
  const likedSongKeys = new Set(acc.likedSongKeys);

  // Track metadata directory & per-song play-count directory (raw events + compacted rollups)
  const songMeta = new Map();
  const songPlayStats = new Map();

  const ensureSongPlayStats = (sk) => {
    let st = songPlayStats.get(sk);
    if (!st) {
      st = {
        totalPlays: 0,
        totalPlayedMs: 0,
        lastPlayedAt: 0,
        distinctDaysGlobal: new Set(),
        playsByMood: new Map(), // mood -> { plays, playedMs, distinctDays: Set, lastPlayedAt }
      };
      songPlayStats.set(sk, st);
    }
    return st;
  };

  for (const [songKey, b] of acc.songs.entries()) {
    songMeta.set(songKey, {
      videoId: b.videoId,
      songKey,
      title: b.title,
      artist: b.artist,
      canonicalArtist: b.canonicalArtist,
      featuredArtists: [...b.featuredArtists],
      scriptBucket: b.scriptBucket,
      thumbnail: b.thumbnail || '',
    });

    if (b.totalPlays > 0) {
      const clonedMoodMap = new Map();
      for (const [m, entry] of b.playsByMood.entries()) {
        clonedMoodMap.set(m, {
          plays: entry.plays,
          playedMs: entry.playedMs,
          distinctDays: new Set(entry.distinctDays),
          lastPlayedAt: entry.lastPlayedAt,
        });
      }
      songPlayStats.set(songKey, {
        totalPlays: b.totalPlays,
        totalPlayedMs: b.totalPlayedMs,
        lastPlayedAt: b.lastPlayedAt,
        distinctDaysGlobal: new Set(b.distinctDaysGlobal),
        playsByMood: clonedMoodMap,
      });
    }
  }

  const artistDisplayNames = new Map(acc.artistDisplayNames);
  const registerTrackMeta = (track) => {
    const info = buildSongKey(track);
    if (!info.songKey) return info;
    const title = resolveTrackTitleDisplay(track);
    const artist = resolveTrackArtistDisplay(track);
    const thumbnail = extractThumbnailUrl(track);
    if (info.canonicalArtist && artist && !artistDisplayNames.has(info.canonicalArtist)) {
      const primary = normalizeArtist(artist).primaryArtist || artist;
      artistDisplayNames.set(info.canonicalArtist, primary);
    }
    const existing = songMeta.get(info.songKey);
    if (!existing) {
      songMeta.set(info.songKey, {
        videoId: info.videoId,
        songKey: info.songKey,
        title,
        artist,
        canonicalArtist: info.canonicalArtist,
        featuredArtists: info.featuredArtists,
        scriptBucket: info.scriptBucket,
        thumbnail,
      });
    } else {
      if (!existing.videoId && info.videoId) existing.videoId = info.videoId;
      if (!existing.title && title) existing.title = title;
      if (!existing.artist && artist) existing.artist = artist;
      if (!existing.canonicalArtist && info.canonicalArtist) {
        existing.canonicalArtist = info.canonicalArtist;
      }
      if (!existing.thumbnail && thumbnail) existing.thumbnail = thumbnail;
      if (existing.scriptBucket === 'other' && info.scriptBucket !== 'other') {
        existing.scriptBucket = info.scriptBucket;
      }
    }
    return info;
  };

  // Separate positive-play accumulators per song so capPositivePlaySum applies per song
  // across BOTH raw events and compacted monthly rollups, without capping skips or feedback!
  const globalPosPlayBySong = new Map();
  const globalUncappedBySong = new Map();

  const moodPosPlayBySong = new Map();
  const moodUncappedBySong = new Map();

  const timePosPlayBySong = new Map();
  const timeUncappedBySong = new Map();

  const useTimeBucket =
    variant === 'mood_blended' &&
    activeMood === 'unspecified' &&
    typeof activeTimeBucket === 'string' &&
    TIME_BUCKETS.includes(activeTimeBucket);

  const computeDecay = (ts) => {
    const numTs = Number(ts);
    if (!Number.isFinite(numTs) || numTs <= 0) {
      return decayFactor(DEFAULT_LIBRARY_FALLBACK_AGE_DAYS);
    }
    const ageDays = Math.max(0, (safeNow - numTs) / DAY_MS);
    return decayFactor(ageDays);
  };

  // 1. Fold raw event accumulator buckets
  for (const [songKey, b] of acc.songs.entries()) {
    for (const p of b.positivePlays) {
      const decayed = p.weight * computeDecay(p.ts);
      addMapScore(globalPosPlayBySong, songKey, decayed);
      if (activeMood !== 'unspecified' && p.mood === activeMood) {
        addMapScore(moodPosPlayBySong, songKey, decayed);
      }
      if (useTimeBucket && p.timeBucket === activeTimeBucket) {
        addMapScore(timePosPlayBySong, songKey, decayed);
      }
    }

    for (const n of b.negativePlays) {
      const decayed = n.weight * computeDecay(n.ts);
      addMapScore(globalUncappedBySong, songKey, decayed);
      if (activeMood !== 'unspecified' && n.mood === activeMood) {
        addMapScore(moodUncappedBySong, songKey, decayed);
      }
      if (useTimeBucket && n.timeBucket === activeTimeBucket) {
        addMapScore(timeUncappedBySong, songKey, decayed);
      }
    }

    for (const fb of b.feedbackSignals) {
      const decayed = fb.weight * computeDecay(fb.ts);
      if (fb.action === 'wrong_mood') {
        // Strictly mood-scoped: ONLY applies when activeMood matches fb.mood
        if (activeMood !== 'unspecified' && fb.mood === activeMood) {
          addMapScore(moodUncappedBySong, songKey, decayed);
        }
        continue;
      }

      addMapScore(globalUncappedBySong, songKey, decayed);
      if (activeMood !== 'unspecified' && fb.mood === activeMood) {
        addMapScore(moodUncappedBySong, songKey, decayed);
      }
      if (useTimeBucket && fb.timeBucket === activeTimeBucket) {
        addMapScore(timeUncappedBySong, songKey, decayed);
      }
    }
  }

  // 2. Fold compacted monthly rollups (avoiding double-counting autoplay subsets)
  let rollupPlaySignals = 0;
  let rollupMoodEvents = 0;
  if (Array.isArray(rollups)) {
    for (const r of rollups) {
      if (!r || typeof r !== 'object' || !r.songKey) continue;
      const songKey = String(r.songKey).trim();
      if (!songKey) continue;

      const rollupMood = normalizeMood(r.mood);
      const decay = computeDecay(r.lastTs);

      const totalComp = Math.max(0, Number(r.completed) || 0);
      const autoComp = Math.min(totalComp, Math.max(0, Number(r.autoplayCompleted) || 0));
      const manualComp = totalComp - autoComp;

      const totalSkip = Math.max(0, Number(r.skipped) || 0);
      const autoSkip = Math.min(totalSkip, Math.max(0, Number(r.autoplaySkipped) || 0));
      const manualSkip = totalSkip - autoSkip;

      const replays = Math.max(0, Number(r.replayed) || 0);
      const partials = Math.max(0, Number(r.partial) || 0);

      const rollupCount = totalComp + totalSkip + replays + partials;
      rollupPlaySignals += rollupCount;
      if (activeMood !== 'unspecified' && rollupMood === activeMood) {
        rollupMoodEvents += rollupCount;
      }

      // Fold completed + replayed counts from monthly rollup into exact most-played stats
      const rollupCountedPlays = totalComp + replays;
      if (rollupCountedPlays > 0) {
        const st = ensureSongPlayStats(songKey);
        const rPlayedMs = Math.max(0, Number(r.playedMs) || 0);
        const rLastTs = Number.isFinite(Number(r.lastTs)) ? Number(r.lastTs) : 0;
        const rDayKey = rLastTs > 0 ? toUtcDayKey(rLastTs) : '';

        st.totalPlays += rollupCountedPlays;
        st.totalPlayedMs += rPlayedMs;
        if (rLastTs > st.lastPlayedAt) {
          st.lastPlayedAt = rLastTs;
        }
        if (rDayKey) {
          st.distinctDaysGlobal.add(rDayKey);
        }

        let moodEntry = st.playsByMood.get(rollupMood);
        if (!moodEntry) {
          moodEntry = {
            plays: 0,
            playedMs: 0,
            distinctDays: new Set(),
            lastPlayedAt: 0,
          };
          st.playsByMood.set(rollupMood, moodEntry);
        }
        moodEntry.plays += rollupCountedPlays;
        moodEntry.playedMs += rPlayedMs;
        if (rDayKey) {
          moodEntry.distinctDays.add(rDayKey);
        }
        if (rLastTs > moodEntry.lastPlayedAt) {
          moodEntry.lastPlayedAt = rLastTs;
        }
      }

      const rawPos =
        manualComp * BASE_WEIGHTS.completed +
        autoComp * BASE_WEIGHTS.completed * AUTOPLAY_MULTIPLIERS.completed +
        replays * BASE_WEIGHTS.replayed +
        partials * BASE_WEIGHTS.partial;

      const rawNeg =
        manualSkip * BASE_WEIGHTS.skipped +
        autoSkip * BASE_WEIGHTS.skipped * AUTOPLAY_MULTIPLIERS.skipped;

      if (rawPos > 0) {
        addMapScore(globalPosPlayBySong, songKey, rawPos * decay);
        if (activeMood !== 'unspecified' && rollupMood === activeMood) {
          addMapScore(moodPosPlayBySong, songKey, rawPos * decay);
        }
      }
      if (rawNeg < 0) {
        addMapScore(globalUncappedBySong, songKey, rawNeg * decay);
        if (activeMood !== 'unspecified' && rollupMood === activeMood) {
          addMapScore(moodUncappedBySong, songKey, rawNeg * decay);
        }
      }

      if (!songMeta.has(songKey)) {
        songMeta.set(songKey, {
          videoId: songKey.startsWith('id::') ? songKey.slice(4) : '',
          songKey,
          title: '',
          artist: r.canonicalArtist || '',
          canonicalArtist: r.canonicalArtist || '',
          featuredArtists: [],
          scriptBucket: 'other',
          thumbnail: '',
        });
      }
    }
  }

  // 3. Fold baseline library likedTracks (+3.0) without double-counting songs that already have like/unlike events
  const seenBaselineLikes = new Set();
  if (Array.isArray(likedTracks)) {
    for (const track of likedTracks) {
      if (!track || typeof track !== 'object') continue;
      const info = registerTrackMeta(track);
      if (!info.songKey) continue;

      if (!acc.unlikedSongKeys.has(info.songKey)) {
        if (info.videoId) likedVideoIds.add(info.videoId);
        likedSongKeys.add(info.songKey);
      }

      if (seenBaselineLikes.has(info.songKey)) continue;
      seenBaselineLikes.add(info.songKey);

      const songAcc = acc.songs.get(info.songKey);
      if (songAcc?.hasExplicitLikeSignal) {
        continue;
      }

      const d =
        track.addedAt !== undefined && track.addedAt !== null
          ? computeDecay(track.addedAt)
          : decayFactor(DEFAULT_LIBRARY_FALLBACK_AGE_DAYS);
      addMapScore(globalUncappedBySong, info.songKey, BASE_WEIGHTS.like * d);
    }
  }

  // 4. Fold baseline library playlistTracks (+2.0) without double-counting songs with add_to_playlist events.
  // Skip playlists flagged `isGeneratedMix: true` (and tracks tagged `isGeneratedMix: true`) to prevent feedback-loop pollution.
  const allBaselinePlaylistTracks = [
    ...(Array.isArray(playlistTracks) ? playlistTracks : []),
    ...(Array.isArray(playlists)
      ? playlists.flatMap((p) =>
          p && !p.isGeneratedMix && Array.isArray(p.tracks) ? p.tracks : []
        )
      : []),
  ];
  const seenBaselinePlaylistSongs = new Set();
  for (const track of allBaselinePlaylistTracks) {
    if (!track || typeof track !== 'object' || track.isGeneratedMix === true) continue;
    const info = registerTrackMeta(track);
    if (!info.songKey || seenBaselinePlaylistSongs.has(info.songKey)) continue;
    seenBaselinePlaylistSongs.add(info.songKey);

    const songAcc = acc.songs.get(info.songKey);
    if (songAcc?.hasExplicitPlaylistSignal) {
      continue;
    }

    const d =
      track.addedAt !== undefined && track.addedAt !== null
        ? computeDecay(track.addedAt)
        : decayFactor(DEFAULT_LIBRARY_FALLBACK_AGE_DAYS);
    addMapScore(globalUncappedBySong, info.songKey, BASE_WEIGHTS.add_to_playlist * d);
  }

  // 5. Combine loop-capped positive plays + uncapped negative/feedback into raw song & artist maps
  const allSongKeys = new Set([
    ...songMeta.keys(),
    ...globalPosPlayBySong.keys(),
    ...globalUncappedBySong.keys(),
    ...moodPosPlayBySong.keys(),
    ...moodUncappedBySong.keys(),
  ]);

  const rawGlobalSongScores = new Map();
  const rawMoodSongScores = new Map();
  const rawTimeSongScores = new Map();

  const rawGlobalArtistScores = new Map();
  const rawMoodArtistScores = new Map();
  const rawTimeArtistScores = new Map();

  const propagateSongToArtists = (artistMap, meta, score) => {
    if (!meta || !Number.isFinite(score) || score === 0) return;
    if (meta.canonicalArtist) {
      addMapScore(artistMap, meta.canonicalArtist, score);
    }
    if (Array.isArray(meta.featuredArtists)) {
      for (const feat of meta.featuredArtists) {
        if (feat && feat !== meta.canonicalArtist) {
          addMapScore(artistMap, feat, score * FEATURED_ARTIST_SHARE);
        }
      }
    }
  };

  for (const songKey of allSongKeys) {
    const meta = songMeta.get(songKey);

    const gScore =
      capPositivePlaySum(globalPosPlayBySong.get(songKey) || 0) +
      (globalUncappedBySong.get(songKey) || 0);
    if (gScore !== 0) {
      rawGlobalSongScores.set(songKey, gScore);
      propagateSongToArtists(rawGlobalArtistScores, meta, gScore);
    }

    if (activeMood !== 'unspecified') {
      const mPos = moodPosPlayBySong.get(songKey) || 0;
      const mUncapped = moodUncappedBySong.get(songKey) || 0;
      const mScore = capPositivePlaySum(mPos) + mUncapped;
      if (mScore !== 0) {
        rawMoodSongScores.set(songKey, mScore);
        propagateSongToArtists(rawMoodArtistScores, meta, mScore);
      }
    }

    if (useTimeBucket) {
      const tScore =
        capPositivePlaySum(timePosPlayBySong.get(songKey) || 0) +
        (timeUncappedBySong.get(songKey) || 0);
      if (tScore !== 0) {
        rawTimeSongScores.set(songKey, tScore);
        propagateSongToArtists(rawTimeArtistScores, meta, tScore);
      }
    }
  }

  // Apply direct artist-level feedback (e.g. hide_artist: -6.0)
  for (const [artistKey, signals] of acc.artistDirectSignals.entries()) {
    for (const sig of signals) {
      const decayed = sig.weight * computeDecay(sig.ts);
      addMapScore(rawGlobalArtistScores, artistKey, decayed);
      if (activeMood !== 'unspecified' && sig.mood === activeMood) {
        addMapScore(rawMoodArtistScores, artistKey, decayed);
      }
    }
  }

  // Apply cold-start seedArtists (+1.5 global baseline, gently tapering as history matures)
  const totalPlaySignals = acc.totalPlaySignals + rollupPlaySignals;
  if (Array.isArray(seedArtists) && seedArtists.length > 0) {
    const sparsityScale =
      totalPlaySignals < 15
        ? 1.0
        : Math.max(0.25, 1 - (totalPlaySignals - 15) / 85);

    for (const rawSeedArtist of seedArtists) {
      const parsed = normalizeArtist(rawSeedArtist);
      if (!parsed.canonicalArtist) continue;
      if (parsed.primaryArtist && !artistDisplayNames.has(parsed.canonicalArtist)) {
        artistDisplayNames.set(parsed.canonicalArtist, parsed.primaryArtist);
      }
      addMapScore(
        rawGlobalArtistScores,
        parsed.canonicalArtist,
        SEED_ARTIST_BASELINE_WEIGHT * sparsityScale
      );
    }
  }

  // 6. Signed Max-Abs Normalization onto [-1, 1] BEFORE mood/time blending
  const globalSongScores = signedMaxAbsNormalize(rawGlobalSongScores);
  const moodSongScores = signedMaxAbsNormalize(rawMoodSongScores);
  const timeSongScores = useTimeBucket
    ? signedMaxAbsNormalize(rawTimeSongScores)
    : new Map();

  const globalArtistScores = signedMaxAbsNormalize(rawGlobalArtistScores);
  const moodArtistScores = signedMaxAbsNormalize(rawMoodArtistScores);
  const timeArtistScores = useTimeBucket
    ? signedMaxAbsNormalize(rawTimeArtistScores)
    : new Map();

  const eventsInActiveMood =
    activeMood !== 'unspecified'
      ? (acc.eventsCountByMood.get(activeMood) || 0) + rollupMoodEvents
      : 0;

  const alpha =
    variant === 'global_only' || activeMood === 'unspecified'
      ? 0
      : Math.min(MAX_MOOD_ALPHA, eventsInActiveMood / MOOD_RAMP_THRESHOLD);

  const eventsInTimeBucket = useTimeBucket
    ? acc.eventsCountByTimeBucket.get(activeTimeBucket) || 0
    : 0;
  const applyLightTimeBlend =
    useTimeBucket && eventsInTimeBucket >= TIME_BUCKET_MIN_EVENTS;

  const unionSongKeys = new Set([
    ...globalSongScores.keys(),
    ...moodSongScores.keys(),
    ...timeSongScores.keys(),
  ]);
  const blendedSongScores = new Map();
  for (const sk of unionSongKeys) {
    const g = globalSongScores.get(sk) || 0;
    let blended;
    if (alpha > 0) {
      const m = moodSongScores.get(sk) || 0;
      blended = (1 - alpha) * g + alpha * m;
    } else if (applyLightTimeBlend) {
      const t = timeSongScores.get(sk) || 0;
      blended = (1 - TIME_BUCKET_BLEND_WEIGHT) * g + TIME_BUCKET_BLEND_WEIGHT * t;
    } else {
      blended = g;
    }
    blendedSongScores.set(sk, blended === 0 ? 0 : blended);
  }

  const unionArtistKeys = new Set([
    ...globalArtistScores.keys(),
    ...moodArtistScores.keys(),
    ...timeArtistScores.keys(),
  ]);
  const blendedArtistScores = new Map();
  for (const ak of unionArtistKeys) {
    const g = globalArtistScores.get(ak) || 0;
    let blended;
    if (alpha > 0) {
      const m = moodArtistScores.get(ak) || 0;
      blended = (1 - alpha) * g + alpha * m;
    } else if (applyLightTimeBlend) {
      const t = timeArtistScores.get(ak) || 0;
      blended = (1 - TIME_BUCKET_BLEND_WEIGHT) * g + TIME_BUCKET_BLEND_WEIGHT * t;
    } else {
      blended = g;
    }
    blendedArtistScores.set(ak, blended === 0 ? 0 : blended);
  }

  // 7. Compute proportional scriptWeights (summing strictly to 1)
  const rawScriptSums = {
    latin: 0,
    devanagari: 0,
    mixed: 0,
    other: 0,
  };
  for (const [sk, score] of blendedSongScores.entries()) {
    if (score <= 0) continue;
    if (hiddenSongKeys.has(sk) || activeMoodBlockedSongs.has(sk)) continue;
    const meta = songMeta.get(sk);
    if (meta?.canonicalArtist && hiddenArtists.has(meta.canonicalArtist)) continue;
    const bucket =
      meta?.scriptBucket && SCRIPT_BUCKETS.includes(meta.scriptBucket)
        ? meta.scriptBucket
        : 'other';
    rawScriptSums[bucket] += score;
  }

  const totalScriptMass =
    rawScriptSums.latin +
    rawScriptSums.devanagari +
    rawScriptSums.mixed +
    rawScriptSums.other;

  const scriptWeights =
    totalScriptMass > 1e-6
      ? {
          latin: rawScriptSums.latin / totalScriptMass,
          devanagari: rawScriptSums.devanagari / totalScriptMass,
          mixed: rawScriptSums.mixed / totalScriptMass,
          other: rawScriptSums.other / totalScriptMass,
        }
      : { latin: 1, devanagari: 0, mixed: 0, other: 0 };

  // 8. Top Artists (top 10 positive non-hidden canonicalArtists)
  const topArtists = [];
  for (const [canonicalArtist, score] of blendedArtistScores.entries()) {
    if (score <= 0 || hiddenArtists.has(canonicalArtist)) continue;
    topArtists.push({
      canonicalArtist,
      displayArtist: artistDisplayNames.get(canonicalArtist) || canonicalArtist,
      score,
    });
  }
  topArtists.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.canonicalArtist < b.canonicalArtist ? -1 : 1;
  });
  const slicedTopArtists = topArtists.slice(0, MAX_TOP_ARTISTS);

  // 9. Build Acoustic Feature Library & Learned Active-Mood Centroid (Exportify CSV metadata)
  const trackFeaturesBySongKey = new Map();
  if (trackFeatures instanceof Map) {
    for (const [k, rec] of trackFeatures.entries()) {
      if (!rec || typeof rec !== 'object') continue;
      const sk = String(rec.songKey || k || '').trim();
      if (!sk) continue;
      trackFeaturesBySongKey.set(sk, {
        ...rec,
        songKey: sk,
        canonicalArtist:
          typeof rec.canonicalArtist === 'string' && rec.canonicalArtist.trim()
            ? rec.canonicalArtist.trim().toLowerCase()
            : normalizeArtist(rec.artist).canonicalArtist,
        vector: normalizeFeatureVector(rec.vector || rec),
        genres: Array.isArray(rec.genres) ? rec.genres : [],
      });
    }
  } else if (Array.isArray(trackFeatures)) {
    for (const rec of trackFeatures) {
      if (!rec || typeof rec !== 'object') continue;
      const built = rec.songKey ? null : buildSongKey(rec);
      const sk = String(rec.songKey || built?.songKey || '').trim();
      if (!sk) continue;
      trackFeaturesBySongKey.set(sk, {
        ...rec,
        songKey: sk,
        canonicalArtist:
          typeof rec.canonicalArtist === 'string' && rec.canonicalArtist.trim()
            ? rec.canonicalArtist.trim().toLowerCase()
            : built?.canonicalArtist || normalizeArtist(rec.artist).canonicalArtist,
        vector: normalizeFeatureVector(rec.vector || rec),
        genres: Array.isArray(rec.genres) ? rec.genres : [],
      });
    }
  }

  const artistCentroids = buildArtistFeatureCentroids(trackFeaturesBySongKey);

  const moodPlaysForCentroid = [];
  if (activeMood !== 'unspecified') {
    for (const [sk, st] of songPlayStats.entries()) {
      const mStats = st?.playsByMood?.get(activeMood);
      if (!mStats || mStats.plays <= 0) continue;
      const meta = songMeta.get(sk) || {};
      const decay = computeDecay(mStats.lastPlayedAt);
      moodPlaysForCentroid.push({
        songKey: sk,
        canonicalArtist: meta.canonicalArtist || '',
        artist: meta.artist || '',
        plays: mStats.plays,
        weight: mStats.plays * Math.max(0.2, decay),
      });
    }
  }

  const activeMoodCentroid = buildLearnedMoodCentroid({
    mostPlayedEvents: moodPlaysForCentroid,
    trackFeaturesMap: trackFeaturesBySongKey,
    artistCentroids,
    activeMood,
  });

  // 10. Top Seeds Selection (max 8, at most 2 per canonicalArtist)
  const isSparseEventsForFavoritesRadio =
    acc.processedEventIds.size < 3 &&
    totalPlaySignals < 3 &&
    Array.isArray(likedTracks) &&
    likedTracks.length > 0;

  const seedPool = [];
  for (const [sk, score] of blendedSongScores.entries()) {
    if (score <= 0) continue;
    if (hiddenSongKeys.has(sk) || activeMoodBlockedSongs.has(sk)) continue;
    const meta = songMeta.get(sk);
    if (!meta) continue;
    if (meta.videoId && hiddenTrackIds.has(meta.videoId)) continue;
    if (meta.canonicalArtist && hiddenArtists.has(meta.canonicalArtist)) continue;

    const moodScore = moodSongScores.get(sk) || 0;
    const stats = songPlayStats.get(sk);
    const totalPlays = stats?.totalPlays || 0;
    const playsInMood =
      activeMood !== 'unspecified'
        ? stats?.playsByMood.get(activeMood)?.plays || 0
        : 0;
    const distinctDaysForBonus =
      activeMood !== 'unspecified'
        ? stats?.playsByMood.get(activeMood)?.distinctDays.size || 0
        : stats?.distinctDaysGlobal.size || 0;
    const frequencyBonus = computeFrequencyBonus(distinctDaysForBonus);
    let acousticSeedBoost = 0;
    if (activeMood !== 'unspecified') {
      const exactFeature = trackFeaturesBySongKey.get(sk);
      const artistFeature =
        !exactFeature && meta.canonicalArtist
          ? artistCentroids.get(meta.canonicalArtist)
          : null;
      const featSource = exactFeature || artistFeature;
      if (featSource) {
        const fit = computeTrackMoodFit(featSource, activeMood).score;
        const scale = eventsInActiveMood < MOOD_RAMP_THRESHOLD ? 0.5 : 0.25;
        acousticSeedBoost = Math.max(0, (fit - 0.5) * scale);
      }
    }
    const seedRankScore = score + frequencyBonus + acousticSeedBoost;
    const { topMood } = stats
      ? resolveTopMoodFromMap(stats.playsByMood)
      : { topMood: 'unspecified' };

    const reasonHint = isSparseEventsForFavoritesRadio
      ? 'favorites_radio'
      : alpha > 0.25 && moodScore > 0
      ? 'mood_seed'
      : 'taste_seed';

    seedPool.push({
      videoId: meta.videoId || '',
      songKey: sk,
      title: meta.title || sk.split('::')[1] || sk,
      artist:
        meta.artist ||
        artistDisplayNames.get(meta.canonicalArtist) ||
        meta.canonicalArtist ||
        '',
      canonicalArtist: meta.canonicalArtist || '',
      score,
      moodScore,
      frequencyBonus,
      seedRankScore,
      playsInMood,
      totalPlays,
      topMood,
      reasonHint,
    });
  }

  seedPool.sort((a, b) => {
    // Prefer seeds with positive mood evidence when alpha > 0.25, then score + multi-day frequency bonus
    if (alpha > 0.25) {
      const aHasMood = a.moodScore > 0 ? 1 : 0;
      const bHasMood = b.moodScore > 0 ? 1 : 0;
      if (bHasMood !== aHasMood) return bHasMood - aHasMood;
    }
    if (b.seedRankScore !== a.seedRankScore) return b.seedRankScore - a.seedRankScore;
    if (b.score !== a.score) return b.score - a.score;
    const aHasVid = a.videoId ? 1 : 0;
    const bHasVid = b.videoId ? 1 : 0;
    if (bHasVid !== aHasVid) return bHasVid - aHasVid;
    return a.songKey < b.songKey ? -1 : 1;
  });

  const topSeeds = [];
  const seedArtistCounts = new Map();
  for (const cand of seedPool) {
    if (topSeeds.length >= MAX_TOP_SEEDS) break;
    const artistKey = cand.canonicalArtist || cand.songKey;
    const used = seedArtistCounts.get(artistKey) || 0;
    if (used >= MAX_SEEDS_PER_ARTIST) continue;
    seedArtistCounts.set(artistKey, used + 1);
    topSeeds.push(cand);
  }

  // 10. Build Most-Played Lists (Global & Active Mood, JSON-safe plain objects)
  const mostPlayedEntries = [];
  const mostPlayedMoodEntries = [];

  for (const [sk, st] of songPlayStats.entries()) {
    if (!st || st.totalPlays <= 0) continue;
    const meta = songMeta.get(sk) || {};
    const { topMood, moodShare } = resolveTopMoodFromMap(st.playsByMood);
    const moodBreakdown = {};
    for (const [m, entry] of st.playsByMood.entries()) {
      if (m && m !== 'unspecified' && entry && entry.plays > 0) {
        moodBreakdown[m] = entry.plays;
      }
    }

    const baseRecord = {
      videoId: meta.videoId || (sk.startsWith('id::') ? sk.slice(4) : ''),
      songKey: sk,
      title: meta.title || sk.split('::')[1] || sk,
      artist:
        meta.artist ||
        artistDisplayNames.get(meta.canonicalArtist) ||
        meta.canonicalArtist ||
        '',
      canonicalArtist: meta.canonicalArtist || '',
      thumbnail: meta.thumbnail || '',
      totalPlays: st.totalPlays,
      totalPlayedMs: st.totalPlayedMs,
      topMood,
      moodShare,
      moodBreakdown,
      _lastPlayedAt: st.lastPlayedAt,
    };

    mostPlayedEntries.push(baseRecord);

    if (activeMood !== 'unspecified') {
      const activeMoodStats = st.playsByMood.get(activeMood);
      if (activeMoodStats && activeMoodStats.plays > 0) {
        mostPlayedMoodEntries.push({
          videoId: baseRecord.videoId,
          songKey: baseRecord.songKey,
          title: baseRecord.title,
          artist: baseRecord.artist,
          canonicalArtist: baseRecord.canonicalArtist,
          thumbnail: baseRecord.thumbnail,
          playsInMood: activeMoodStats.plays,
          totalPlays: baseRecord.totalPlays,
          totalPlayedMs: baseRecord.totalPlayedMs,
          topMood: baseRecord.topMood,
          moodShare: baseRecord.moodShare,
          _playedMsInMood: activeMoodStats.playedMs,
          _lastPlayedAtInMood: activeMoodStats.lastPlayedAt,
        });
      }
    }
  }

  mostPlayedEntries.sort((a, b) => {
    if (b.totalPlays !== a.totalPlays) return b.totalPlays - a.totalPlays;
    if (b.totalPlayedMs !== a.totalPlayedMs) return b.totalPlayedMs - a.totalPlayedMs;
    if (b._lastPlayedAt !== a._lastPlayedAt) return b._lastPlayedAt - a._lastPlayedAt;
    return a.songKey < b.songKey ? -1 : a.songKey > b.songKey ? 1 : 0;
  });

  const mostPlayedGlobal = mostPlayedEntries.slice(0, MAX_MOST_PLAYED).map((item) => ({
    videoId: item.videoId,
    songKey: item.songKey,
    title: item.title,
    artist: item.artist,
    canonicalArtist: item.canonicalArtist,
    thumbnail: item.thumbnail,
    totalPlays: item.totalPlays,
    totalPlayedMs: item.totalPlayedMs,
    topMood: item.topMood,
    moodShare: item.moodShare,
    moodBreakdown: item.moodBreakdown,
  }));

  mostPlayedMoodEntries.sort((a, b) => {
    if (b.playsInMood !== a.playsInMood) return b.playsInMood - a.playsInMood;
    if (b._playedMsInMood !== a._playedMsInMood) {
      return b._playedMsInMood - a._playedMsInMood;
    }
    if (b._lastPlayedAtInMood !== a._lastPlayedAtInMood) {
      return b._lastPlayedAtInMood - a._lastPlayedAtInMood;
    }
    return a.songKey < b.songKey ? -1 : a.songKey > b.songKey ? 1 : 0;
  });

  const mostPlayedInActiveMood =
    activeMood === 'unspecified'
      ? []
      : mostPlayedMoodEntries.slice(0, MAX_MOST_PLAYED).map((item) => ({
          videoId: item.videoId,
          songKey: item.songKey,
          title: item.title,
          artist: item.artist,
          canonicalArtist: item.canonicalArtist,
          thumbnail: item.thumbnail,
          playsInMood: item.playsInMood,
          totalPlays: item.totalPlays,
          totalPlayedMs: item.totalPlayedMs,
          topMood: item.topMood,
          moodShare: item.moodShare,
        }));

  const hasLikedBaseline =
    (Array.isArray(likedTracks) && likedTracks.length > 0) ||
    likedSongKeys.size > 0;
  const hasPlaylistBaseline = allBaselinePlaylistTracks.some(
    (t) => t && typeof t === 'object' && t.isGeneratedMix !== true
  );
  const isColdStart =
    totalPlaySignals < 3 && !hasLikedBaseline && !hasPlaylistBaseline;

  return {
    activeMood,
    variant,
    alpha,
    eventsInActiveMood,
    totalPlaySignals,
    blendedSongScores,
    blendedArtistScores,
    globalSongScores,
    moodSongScores,
    scriptWeights,
    topSeeds,
    topArtists: slicedTopArtists,
    mostPlayedGlobal,
    mostPlayedInActiveMood,
    activeMoodCentroid,
    trackFeaturesBySongKey,
    artistCentroids,
    featureLibraryCount: trackFeaturesBySongKey.size,
    likedVideoIds,
    likedSongKeys,
    recentPlayedSongKeys: new Map(acc.recentPlayedSongKeys),
    hiddenTrackIds,
    hiddenSongKeys,
    hiddenArtists,
    moodBlockedSongs: activeMoodBlockedSongs,
    isColdStart,
  };
}
