/**
 * Main-thread cross-platform singleton bridge connecting recommendation storage,
 * Android/Web eviction mirror, mood state hydration, A/B day variant routing,
 * playback telemetry, and explicit library feedback logging.
 */

import { Capacitor } from '@capacitor/core';
import { createFeedbackEvent } from './events.js';
import {
  createRecStorage,
  createIndexedDbDriver,
  createMemoryDriver,
} from './storage.js';
import { createExplicitStateMirror } from './mirror.js';
import { getEffectiveMood } from './moodState.js';
import { createPlaybackTelemetry } from './telemetry.js';
import { getVariantForDate } from './evaluate.js';

let storageInstance = null;
let telemetryInstance = null;
let initPromise = null;

let cachedMoodState = null;
let cachedAbDayToggleEnabled = true;
let isMetaHydrated = false;
let runtimeNowFn = () => Date.now();
let runtimeMonoNowFn = null;
const recordedEventListeners = new Set();

/**
 * Registers a non-blocking listener notified whenever telemetry or explicit library
 * feedback records a new event into RecStorage. Used by the worker facade for O(1)
 * incremental patching without circular module imports.
 *
 * @param {(event: object) => void | Promise<void>} listener
 * @returns {() => void} Unsubscribe callback
 */
export function onEventRecorded(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  recordedEventListeners.add(listener);
  return () => {
    recordedEventListeners.delete(listener);
  };
}

function notifyEventRecorded(event) {
  if (!event || recordedEventListeners.size === 0) return;
  for (const listener of recordedEventListeners) {
    try {
      const maybePromise = listener(event);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Never allow background worker sync to disrupt playback or UI interactions
    }
  }
}

/**
 * Detects runtime platform consistently across Desktop Web and Standalone Android.
 *
 * @returns {'android' | 'web'}
 */
export function getPlatform() {
  try {
    if (
      typeof Capacitor !== 'undefined' &&
      typeof Capacitor.isNativePlatform === 'function' &&
      Capacitor.isNativePlatform()
    ) {
      return 'android';
    }
  } catch {
    // Fallback to 'web' in non-Capacitor / test environments
  }
  return 'web';
}

/**
 * Returns the singleton RecStorage instance, lazily creating an IndexedDB-backed
 * store (with automatic memory fallback in headless Node tests) paired with the platform mirror.
 */
export function getRecStorage() {
  if (!storageInstance) {
    const hasIdb =
      typeof globalThis !== 'undefined' && Boolean(globalThis.indexedDB);
    storageInstance = createRecStorage({
      driver: hasIdb ? createIndexedDbDriver() : createMemoryDriver(),
      mirror: createExplicitStateMirror(),
    });
  }
  return storageInstance;
}

/**
 * Computes the active feed variant ('mood_blended' | 'global_only').
 * Defaults safely to `'mood_blended'` synchronously until meta hydration finishes,
 * or whenever `abDayToggleEnabled` is disabled.
 *
 * @param {number} [now]
 * @returns {'mood_blended' | 'global_only'}
 */
export function getCurrentFeedVariant(now = runtimeNowFn()) {
  if (!isMetaHydrated || !cachedAbDayToggleEnabled) {
    return 'mood_blended';
  }
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : runtimeNowFn();
  return getVariantForDate(safeNow, cachedAbDayToggleEnabled);
}

/**
 * Updates in-memory moodState synchronously and persists it to RecStorage asynchronously.
 *
 * @param {object | null} nextMoodState
 * @param {{ persist?: boolean }} [options]
 */
export function syncRuntimeMoodState(nextMoodState, { persist = true } = {}) {
  cachedMoodState = nextMoodState;
  if (persist) {
    try {
      getRecStorage()
        .setMeta('moodState', nextMoodState)
        .catch(() => {});
    } catch {
      // Non-fatal in non-persistent environments
    }
  }
}

export function getRuntimeMoodState() {
  return cachedMoodState;
}

export function syncRuntimeAbDayToggle(enabled, { persist = true } = {}) {
  cachedAbDayToggleEnabled = Boolean(enabled);
  if (persist) {
    try {
      getRecStorage()
        .setMeta('abDayToggleEnabled', cachedAbDayToggleEnabled)
        .catch(() => {});
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Returns the singleton playback telemetry engine wired directly into `RecStorage.recordEvent`.
 */
export function getTelemetry() {
  if (!telemetryInstance) {
    telemetryInstance = createPlaybackTelemetry({
      onEvent: async (event) => {
        const saved = await getRecStorage().recordEvent(event);
        notifyEventRecorded(saved || event);
        return saved;
      },
      getMoodState: () => cachedMoodState,
      getVariant: (now) => getCurrentFeedVariant(now),
      getPlatform,
      nowFn: () => runtimeNowFn(),
      monoNowFn: runtimeMonoNowFn || undefined,
    });
  }
  return telemetryInstance;
}

function scheduleIdleCompaction(storage) {
  const run = () => {
    storage.runCompaction().catch(() => {});
  };

  if (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.requestIdleCallback === 'function'
  ) {
    globalThis.requestIdleCallback(run, { timeout: 5000 });
    return;
  }

  const timer = setTimeout(run, 3000);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

/**
 * Initializes recommendation persistence on app startup:
 * 1. Reconciles IndexedDB with the eviction-safe mirror (`@capacitor/preferences` / `localStorage`)
 * 2. Hydrates persisted `moodState` and `abDayToggleEnabled`
 * 3. Schedules non-blocking idle compaction
 *
 * @returns {Promise<object | null>} Hydrated `moodState`
 */
export function initRecommendationRuntime() {
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    const storage = getRecStorage();

    try {
      await storage.reconcileWithMirror();
    } catch {
      // Continue safely even if mirror backend is restricted
    }

    const [persistedMoodState, persistedAbToggle] = await Promise.all([
      storage.getMeta('moodState', null).catch(() => null),
      storage.getMeta('abDayToggleEnabled', true).catch(() => true),
    ]);

    // Preserve any fresh mood selection made while hydration was in flight
    if (persistedMoodState && cachedMoodState === null) {
      cachedMoodState = persistedMoodState;
    }

    cachedAbDayToggleEnabled =
      typeof persistedAbToggle === 'boolean' ? persistedAbToggle : true;
    isMetaHydrated = true;

    scheduleIdleCompaction(storage);

    return cachedMoodState;
  })();

  return initPromise;
}

/**
 * Records an explicit user library feedback signal (`like`, `unlike`, `add_to_playlist`, etc.)
 * stamped with current effective mood, feed variant, and platform.
 *
 * @param {{ track: object, action: string, origin?: string, ts?: number }} params
 * @returns {Promise<object | null>}
 */
export async function recordLibraryFeedback({
  track,
  action,
  origin = 'library',
  ts,
} = {}) {
  if (!track || typeof track !== 'object') {
    return null;
  }

  const now =
    typeof ts === 'number' && Number.isFinite(ts) ? ts : runtimeNowFn();
  const mood = getEffectiveMood(cachedMoodState, now);
  const variant = getCurrentFeedVariant(now);
  const platform = getPlatform();

  const event = createFeedbackEvent({
    track,
    action,
    ts: now,
    mood,
    origin,
    variant,
    platform,
  });

  await getRecStorage().recordEvent(event);
  notifyEventRecorded(event);
  return event;
}

/**
 * Test seam to reset or inject a custom RecStorage instance between unit tests.
 */
export function resetRecommendationRuntimeForTesting({
  storage = null,
  nowFn = () => Date.now(),
  monoNowFn = null,
  clearListeners = true,
} = {}) {
  storageInstance = storage;
  telemetryInstance = null;
  initPromise = null;
  cachedMoodState = null;
  cachedAbDayToggleEnabled = true;
  isMetaHydrated = false;
  runtimeNowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
  runtimeMonoNowFn = typeof monoNowFn === 'function' ? monoNowFn : null;
  if (clearListeners) {
    recordedEventListeners.clear();
  }
}
