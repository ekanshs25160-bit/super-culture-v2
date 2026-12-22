/**
 * Pure mood TTL (4-hour expiration + local calendar-day rollover) state machine
 * for Super Culture's on-device recommendation engine.
 *
 * Framework-agnostic ES module with zero runtime or platform dependencies.
 */

import { normalizeMood } from './normalize.js';

export const MOOD_TTL_MS = 4 * 60 * 60 * 1000;

function toEpochMs(ts, fallback = Date.now()) {
  if (ts instanceof Date) {
    const time = ts.getTime();
    return Number.isFinite(time) ? time : fallback;
  }
  const num = Number(ts);
  return ts !== null && ts !== undefined && ts !== '' && Number.isFinite(num)
    ? num
    : fallback;
}

/**
 * Returns "YYYY-MM-DD" in local calendar time for a timestamp or Date instance.
 *
 * @param {number | Date} [ts]
 * @returns {string}
 */
export function getLocalDateKey(ts = Date.now()) {
  const date = ts instanceof Date ? ts : new Date(toEpochMs(ts));
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Creates a normalized mood state object with 4-hour TTL metadata.
 *
 * @param {string | object | null | undefined} rawMood
 * @param {number} [now]
 * @returns {{
 *   mood: string,
 *   setAt: number,
 *   expiresAt: number,
 *   lastConfirmedAt: number,
 *   dismissedAt: number | null
 * }}
 */
export function createMoodState(rawMood, now = Date.now()) {
  const safeNow = toEpochMs(now);
  const mood = normalizeMood(rawMood);

  if (mood === 'unspecified') {
    return {
      mood: 'unspecified',
      setAt: safeNow,
      expiresAt: safeNow,
      lastConfirmedAt: safeNow,
      dismissedAt: null,
    };
  }

  return {
    mood,
    setAt: safeNow,
    expiresAt: safeNow + MOOD_TTL_MS,
    lastConfirmedAt: safeNow,
    dismissedAt: null,
  };
}

/**
 * Checks whether a moodState is unspecified, past its 4-hour TTL,
 * or crossed a local calendar-day boundary since it was set/confirmed.
 *
 * @param {object | null | undefined} moodState
 * @param {number} [now]
 * @returns {boolean}
 */
export function isMoodExpired(moodState, now = Date.now()) {
  if (!moodState || typeof moodState !== 'object') {
    return true;
  }

  const mood =
    typeof moodState.mood === 'string'
      ? normalizeMood(moodState.mood)
      : 'unspecified';

  if (mood === 'unspecified') {
    return true;
  }

  const safeNow = toEpochMs(now);
  const expiresAt = Number(moodState.expiresAt);
  if (!Number.isFinite(expiresAt) || safeNow >= expiresAt) {
    return true;
  }

  const anchorRaw = moodState.lastConfirmedAt ?? moodState.setAt;
  const anchorTs = Number(anchorRaw);
  if (!Number.isFinite(anchorTs)) {
    return true;
  }

  if (getLocalDateKey(safeNow) !== getLocalDateKey(anchorTs)) {
    return true;
  }

  return false;
}

/**
 * Resolves the effective mood at `now`.
 * Hard rule: expired or stale moods always resolve to `'unspecified'`
 * so forgotten moods never pollute event history.
 *
 * @param {object | null | undefined} moodState
 * @param {number} [now]
 * @returns {string}
 */
export function getEffectiveMood(moodState, now = Date.now()) {
  if (isMoodExpired(moodState, now)) {
    return 'unspecified';
  }
  return normalizeMood(moodState.mood);
}

/**
 * True only when a previously chosen mood has expired and the user
 * has not yet confirmed or dismissed the stale mood prompt.
 *
 * @param {object | null | undefined} moodState
 * @param {number} [now]
 * @returns {boolean}
 */
export function isMoodStale(moodState, now = Date.now()) {
  if (!moodState || typeof moodState !== 'object') {
    return false;
  }
  const mood =
    typeof moodState.mood === 'string'
      ? normalizeMood(moodState.mood)
      : 'unspecified';
  if (mood === 'unspecified') {
    return false;
  }
  if (moodState.dismissedAt !== null && moodState.dismissedAt !== undefined) {
    return false;
  }
  return isMoodExpired(moodState, now);
}

/**
 * Re-confirms an active or stale mood, extending its TTL by `MOOD_TTL_MS` from `now`.
 *
 * @param {object | null | undefined} moodState
 * @param {number} [now]
 * @returns {object}
 */
export function confirmMoodState(moodState, now = Date.now()) {
  const safeNow = toEpochMs(now);
  if (!moodState || typeof moodState !== 'object') {
    return createMoodState('unspecified', safeNow);
  }

  const mood =
    typeof moodState.mood === 'string'
      ? normalizeMood(moodState.mood)
      : 'unspecified';

  if (mood === 'unspecified') {
    return createMoodState('unspecified', safeNow);
  }

  const setAt = Number.isFinite(Number(moodState.setAt))
    ? Number(moodState.setAt)
    : safeNow;

  return {
    mood,
    setAt,
    expiresAt: safeNow + MOOD_TTL_MS,
    lastConfirmedAt: safeNow,
    dismissedAt: null,
  };
}

/**
 * Dismisses a stale mood prompt without re-activating the expired mood,
 * ensuring `isMoodStale` becomes `false` while `getEffectiveMood` remains `'unspecified'`.
 *
 * @param {object | null | undefined} moodState
 * @param {number} [now]
 * @returns {object}
 */
export function dismissStaleMoodState(moodState, now = Date.now()) {
  const safeNow = toEpochMs(now);
  if (!moodState || typeof moodState !== 'object') {
    return createMoodState('unspecified', safeNow);
  }

  const mood =
    typeof moodState.mood === 'string'
      ? normalizeMood(moodState.mood)
      : 'unspecified';

  if (mood === 'unspecified') {
    return createMoodState('unspecified', safeNow);
  }

  const existingExpires = Number(moodState.expiresAt);
  const clampedExpires = Number.isFinite(existingExpires)
    ? Math.min(existingExpires, safeNow)
    : safeNow;

  return {
    mood,
    setAt: Number.isFinite(Number(moodState.setAt)) ? Number(moodState.setAt) : safeNow,
    expiresAt: clampedExpires,
    lastConfirmedAt: Number.isFinite(Number(moodState.lastConfirmedAt))
      ? Number(moodState.lastConfirmedAt)
      : safeNow,
    dismissedAt: safeNow,
  };
}

/**
 * Resets mood state back to `'unspecified'`.
 *
 * @param {number} [now]
 * @returns {object}
 */
export function clearMoodState(now = Date.now()) {
  return createMoodState('unspecified', now);
}
