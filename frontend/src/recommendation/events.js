/**
 * Pure event schemas, outcome classification rules, scoring base weights,
 * and deterministic record factories for Super Culture's recommendation engine.
 *
 * Framework-agnostic ES module with zero runtime or platform dependencies.
 */

import {
  buildSongKey,
  normalizeMood,
  getTimeBucket,
  resolveTrackArtistDisplay,
  resolveTrackTitleDisplay,
} from './normalize.js';

function createFrozenEnumList(values) {
  const list = [...values];
  for (const val of values) {
    Object.defineProperty(list, val.toUpperCase(), {
      value: val,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(list);
}

export const EVENT_ORIGINS = createFrozenEnumList([
  'user_pick',
  'search',
  'library',
  'playlist',
  'queue',
  'rec_shelf',
  'autoplay',
]);

export const PLAY_OUTCOMES = createFrozenEnumList([
  'bounce',
  'skipped',
  'partial',
  'completed',
  'replayed',
]);

export const FEEDBACK_ACTIONS = createFrozenEnumList([
  'like',
  'unlike',
  'add_to_playlist',
  'thumbs_up',
  'thumbs_down',
  'wrong_mood',
  'hide_track',
  'hide_artist',
]);

export const FEED_VARIANTS = createFrozenEnumList([
  'mood_blended',
  'global_only',
]);

export const BASE_WEIGHTS = Object.freeze({
  // Play outcomes
  bounce: 0,
  skipped: -1.5,
  partial: 0.2,
  completed: 1.0,
  replayed: 1.5,
  // Feedback actions
  like: 3.0,
  unlike: -2.0,
  add_to_playlist: 2.0,
  thumbs_up: 2.5,
  thumbs_down: -3.0,
  wrong_mood: -4.0,
  hide_track: -4.0,
  hide_artist: -6.0,
});

export const AUTOPLAY_MULTIPLIERS = Object.freeze({
  completed: 0.5,
  replayed: 0.5,
  partial: 0.0,
  skipped: 1.2,
  bounce: 0.0,
});

let fallbackSeq = 0;

function nextDeterministicId(ts) {
  fallbackSeq += 1;
  return `evt_${ts}_${fallbackSeq}`;
}

function sanitizeNonNegativeMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num;
}

/**
 * Parses duration into milliseconds from explicit ms, seconds, "m:ss" / "h:mm:ss" strings,
 * or track metadata fields (`durationMs`, `lengthSeconds`, `seconds`, `duration`, `durationFormatted`).
 *
 * @param {number | string | null | undefined} rawDurationMs
 * @param {object} [track]
 * @param {number} [playedMs]
 * @returns {number}
 */
export function resolveDurationMs(rawDurationMs, track = {}, playedMs = 0) {
  const parseColonTime = (str) => {
    const parts = str
      .trim()
      .split(':')
      .map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
    if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
    return null;
  };

  const safePlayed = sanitizeNonNegativeMs(playedMs);

  const parseValue = (val, unitHint) => {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return null;
      if (trimmed.includes(':')) {
        return parseColonTime(trimmed);
      }
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) return null;
      return parseValue(num, unitHint);
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) return null;
      if (val === 0) return 0;

      if (unitHint === 'seconds') {
        return Math.round(val * 1000);
      }

      if (unitHint === 'ms') {
        // Values under 1000 (e.g. 210 passed into durationMs) are seconds unless tiny sub-second value isn't plausible for music
        if (val < 1000) {
          return Math.round(val * 1000);
        }
        if (val <= 10000 && safePlayed > val * 2) {
          return Math.round(val * 1000);
        }
        return Math.round(val);
      }

      // Auto unit detection (e.g. track.duration which is seconds on YT service or >10000 when in ms)
      if (val <= 10000) {
        return Math.round(val * 1000);
      }
      return Math.round(val);
    }
    return null;
  };

  if (rawDurationMs !== undefined && rawDurationMs !== null && rawDurationMs !== '') {
    const parsedExplicit = parseValue(rawDurationMs, 'ms');
    if (parsedExplicit !== null) return parsedExplicit;
  }

  const safeTrack = track && typeof track === 'object' ? track : {};

  const fromTrackMs = parseValue(safeTrack.durationMs, 'ms');
  if (fromTrackMs !== null && fromTrackMs > 0) return fromTrackMs;

  const fromLengthSeconds = parseValue(safeTrack.lengthSeconds, 'seconds');
  if (fromLengthSeconds !== null && fromLengthSeconds > 0) return fromLengthSeconds;

  const fromSeconds = parseValue(safeTrack.seconds, 'seconds');
  if (fromSeconds !== null && fromSeconds > 0) return fromSeconds;

  const fromFormatted = parseValue(safeTrack.durationFormatted ?? safeTrack.durationText, 'auto');
  if (fromFormatted !== null && fromFormatted > 0) return fromFormatted;

  const fromDuration = parseValue(safeTrack.duration, 'auto');
  if (fromDuration !== null && fromDuration > 0) return fromDuration;

  return 0;
}

/**
 * Classifies a track playback session into one of PLAY_OUTCOMES:
 * 'bounce', 'skipped', 'partial', 'completed', or 'replayed'.
 *
 * @param {{ playedMs?: number, durationMs?: number, endedNaturally?: boolean, isReplay?: boolean }} params
 * @returns {'bounce' | 'skipped' | 'partial' | 'completed' | 'replayed'}
 */
export function classifyOutcome({
  playedMs = 0,
  durationMs = 0,
  endedNaturally = false,
  isReplay = false,
} = {}) {
  const safePlayedMs = sanitizeNonNegativeMs(playedMs);
  const safeDurationMs = sanitizeNonNegativeMs(durationMs);
  const naturalEnd = Boolean(endedNaturally);
  const replay = Boolean(isReplay);

  if (safePlayedMs < 2000) {
    return 'bounce';
  }

  const skipThreshold =
    safeDurationMs > 0 ? Math.min(30000, safeDurationMs * 0.25) : 30000;

  if (!naturalEnd && safePlayedMs < skipThreshold) {
    return 'skipped';
  }

  const isCompleted =
    (naturalEnd && safePlayedMs >= 2000) ||
    (safeDurationMs >= 20000 && safePlayedMs >= safeDurationMs * 0.8);

  if (replay && (isCompleted || safePlayedMs >= skipThreshold)) {
    return 'replayed';
  }

  if (isCompleted) {
    return 'completed';
  }

  return 'partial';
}

/**
 * Computes the base scoring weight of a play or feedback event,
 * applying AUTOPLAY_MULTIPLIERS when `event.origin === 'autoplay'`.
 *
 * @param {{ action?: string | null, outcome?: string | null, origin?: string | null }} event
 * @returns {number}
 */
export function getEventBaseWeight(event) {
  if (!event || typeof event !== 'object') return 0;

  if (event.action !== null && event.action !== undefined && event.action !== '') {
    const actionWeight = Object.prototype.hasOwnProperty.call(BASE_WEIGHTS, event.action)
      ? BASE_WEIGHTS[event.action]
      : 0;
    return actionWeight === 0 ? 0 : actionWeight;
  }

  if (event.outcome !== null && event.outcome !== undefined && event.outcome !== '') {
    const base = Object.prototype.hasOwnProperty.call(BASE_WEIGHTS, event.outcome)
      ? BASE_WEIGHTS[event.outcome]
      : 0;
    const multiplier =
      event.origin === 'autoplay' &&
      Object.prototype.hasOwnProperty.call(AUTOPLAY_MULTIPLIERS, event.outcome)
        ? AUTOPLAY_MULTIPLIERS[event.outcome]
        : 1.0;

    const weighted = Math.round(base * multiplier * 1e6) / 1e6;
    return weighted === 0 ? 0 : weighted;
  }

  return 0;
}

function normalizeOrigin(origin) {
  return typeof origin === 'string' && EVENT_ORIGINS.includes(origin)
    ? origin
    : 'user_pick';
}

function normalizeVariant(variant) {
  return typeof variant === 'string' && FEED_VARIANTS.includes(variant)
    ? variant
    : 'mood_blended';
}

function normalizePlatform(platform) {
  return typeof platform === 'string' && platform.trim()
    ? platform.trim().toLowerCase()
    : 'web';
}

function normalizeTimestamp(ts) {
  const num = Number(ts);
  return ts !== null && ts !== undefined && ts !== '' && Number.isFinite(num)
    ? Math.round(num)
    : Date.now();
}

/**
 * Creates a normalized playback event record.
 *
 * @param {object} params
 * @returns {object}
 */
export function createPlayEvent({
  track,
  playedMs = 0,
  durationMs,
  endedNaturally = false,
  isReplay = false,
  ts,
  mood,
  origin,
  variant,
  platform,
  id,
  timezoneOffsetMinutes,
} = {}) {
  const safeTrack = track && typeof track === 'object' ? track : {};
  const safeTs = normalizeTimestamp(ts);
  const eventId =
    typeof id === 'string' && id.trim() ? id.trim() : nextDeterministicId(safeTs);

  const keyInfo = buildSongKey(safeTrack);
  const safePlayedMs = Math.round(sanitizeNonNegativeMs(playedMs));
  const safeDurationMs = resolveDurationMs(durationMs, safeTrack, safePlayedMs);
  const normalizedMood = normalizeMood(mood);
  const timeBucket = getTimeBucket(safeTs, timezoneOffsetMinutes);
  const safeOrigin = normalizeOrigin(origin);
  const safeVariant = normalizeVariant(variant);
  const safePlatform = normalizePlatform(platform);
  const outcome = classifyOutcome({
    playedMs: safePlayedMs,
    durationMs: safeDurationMs,
    endedNaturally,
    isReplay,
  });

  return {
    id: eventId,
    type: 'play',
    videoId: keyInfo.videoId,
    songKey: keyInfo.songKey,
    title: resolveTrackTitleDisplay(safeTrack),
    artist: resolveTrackArtistDisplay(safeTrack),
    canonicalArtist: keyInfo.canonicalArtist,
    featuredArtists: keyInfo.featuredArtists,
    scriptBucket: keyInfo.scriptBucket,
    durationMs: safeDurationMs,
    playedMs: safePlayedMs,
    ts: safeTs,
    mood: normalizedMood,
    timeBucket,
    origin: safeOrigin,
    outcome,
    action: null,
    variant: safeVariant,
    platform: safePlatform,
  };
}

/**
 * Creates a normalized explicit feedback event record.
 * Throws a descriptive Error if `action` is not a valid FEEDBACK_ACTIONS value.
 *
 * @param {object} params
 * @returns {object}
 */
export function createFeedbackEvent({
  track,
  action,
  ts,
  mood,
  origin,
  variant,
  platform,
  id,
  timezoneOffsetMinutes,
} = {}) {
  if (typeof action !== 'string' || !FEEDBACK_ACTIONS.includes(action)) {
    throw new Error(
      `Invalid feedback action "${String(action)}". Must be one of: ${FEEDBACK_ACTIONS.join(', ')}`
    );
  }

  const safeTrack = track && typeof track === 'object' ? track : {};
  const safeTs = normalizeTimestamp(ts);
  const eventId =
    typeof id === 'string' && id.trim() ? id.trim() : nextDeterministicId(safeTs);

  const keyInfo = buildSongKey(safeTrack);
  const normalizedMood = normalizeMood(mood);
  const timeBucket = getTimeBucket(safeTs, timezoneOffsetMinutes);
  const safeOrigin = normalizeOrigin(origin);
  const safeVariant = normalizeVariant(variant);
  const safePlatform = normalizePlatform(platform);

  return {
    id: eventId,
    type: 'feedback',
    videoId: keyInfo.videoId,
    songKey: keyInfo.songKey,
    title: resolveTrackTitleDisplay(safeTrack),
    artist: resolveTrackArtistDisplay(safeTrack),
    canonicalArtist: keyInfo.canonicalArtist,
    featuredArtists: keyInfo.featuredArtists,
    scriptBucket: keyInfo.scriptBucket,
    durationMs: null,
    playedMs: null,
    ts: safeTs,
    mood: normalizedMood,
    timeBucket,
    origin: safeOrigin,
    outcome: null,
    action,
    variant: safeVariant,
    platform: safePlatform,
  };
}

/**
 * Creates a normalized shelf impression batch record.
 *
 * @param {object} params
 * @returns {object}
 */
export function createImpressionBatch({
  shelfId,
  items,
  ts,
  mood,
  variant,
  platform,
  id,
} = {}) {
  const safeTs = normalizeTimestamp(ts);
  const batchId =
    typeof id === 'string' && id.trim() ? id.trim() : nextDeterministicId(safeTs);
  const safeShelfId =
    typeof shelfId === 'string' && shelfId.trim() ? shelfId.trim() : 'default';
  const normalizedMood = normalizeMood(mood);
  const safeVariant = normalizeVariant(variant);
  const safePlatform = normalizePlatform(platform);

  const rawItems = Array.isArray(items) ? items : [];
  const normalizedItems = rawItems.map((entry, idx) => {
    const safeEntry = entry && typeof entry === 'object' ? entry : {};
    const trackSource =
      safeEntry.track && typeof safeEntry.track === 'object'
        ? safeEntry.track
        : safeEntry;
    const keyInfo = buildSongKey(trackSource);

    const rawVid = safeEntry.videoId ?? keyInfo.videoId ?? '';
    const videoId =
      typeof rawVid === 'string' || typeof rawVid === 'number'
        ? String(rawVid).trim()
        : '';

    const songKey =
      typeof safeEntry.songKey === 'string' && safeEntry.songKey.trim()
        ? safeEntry.songKey.trim()
        : keyInfo.songKey;

    const rankNum = Number(safeEntry.rank);
    const rank =
      safeEntry.rank !== undefined && safeEntry.rank !== null && Number.isFinite(rankNum)
        ? rankNum
        : idx;

    const source =
      typeof safeEntry.source === 'string' && safeEntry.source.trim()
        ? safeEntry.source.trim()
        : 'unknown';

    const scoreNum = Number(safeEntry.score);
    const score =
      safeEntry.score !== undefined && safeEntry.score !== null && Number.isFinite(scoreNum)
        ? scoreNum
        : 0;

    return {
      videoId,
      songKey,
      rank,
      source,
      score,
    };
  });

  return {
    id: batchId,
    ts: safeTs,
    shelfId: safeShelfId,
    mood: normalizedMood,
    variant: safeVariant,
    platform: safePlatform,
    items: normalizedItems,
  };
}
