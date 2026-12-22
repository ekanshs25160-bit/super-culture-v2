/**
 * Main-thread cross-platform facade for Super Culture's recommendation engine.
 *
 * Bridges IndexedDB + @capacitor/preferences / localStorage persistence (`storage.js`, `mirror.js`, `runtime.js`)
 * with off-thread scoring, incremental patching, ranking, and evaluation in `recommendation.worker.js`,
 * seamlessly falling back to in-process `createRecommendationWorkerCore()` when Web Workers are unavailable.
 */

import {
  getTimeBucket,
  normalizeArtist,
  normalizeMood,
} from './normalize.js';
import { getEffectiveMood } from './moodState.js';
import { getVariantForDate } from './evaluate.js';
import { gatherCandidates } from './candidates.js';
import {
  createMusicBrainzTagAdapter,
  enrichCandidatesWithTags,
} from './tagAdapter.js';
import {
  createDefaultTagFetchJson,
  createDefaultYouTubeAdapters,
} from './adapters.js';
import {
  getRecStorage,
  initRecommendationRuntime,
  getCurrentFeedVariant,
  getRuntimeMoodState,
  onEventRecorded,
} from './runtime.js';
import {
  WORKER_MESSAGE_TYPES,
  createRecommendationWorkerCore,
} from './workerCore.js';

export const DEFAULT_WORKER_RPC_TIMEOUT_MS = 10_000;

function toStringArray(collection) {
  if (!collection) return [];
  if (collection instanceof Set) return Array.from(collection, String);
  if (Array.isArray(collection)) return collection.map(String);
  return [];
}

function normalizeSeedArtistList(artists) {
  if (!Array.isArray(artists)) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of artists) {
    const parsed = normalizeArtist(raw);
    const canonical = parsed.canonicalArtist;
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }
  return normalized;
}

/**
 * Creates a recommendation engine facade managing Worker RPCs, automatic in-process
 * fallback, storage/mirror coordination, and live runtime event patching.
 *
 * @param {{
 *   storage?: object,
 *   WorkerClass?: typeof Worker | null,
 *   nowFn?: () => number,
 *   rpcTimeoutMs?: number,
 *   subscribeToRuntime?: boolean
 * }} [options]
 */
export function createRecommendationEngine({
  storage: customStorage = null,
  WorkerClass: injectedWorkerClass,
  ytAdapters: injectedYtAdapters = null,
  tagAdapter: injectedTagAdapter = null,
  nowFn = () => Date.now(),
  sleepFn,
  randomFn,
  rpcTimeoutMs = DEFAULT_WORKER_RPC_TIMEOUT_MS,
  subscribeToRuntime = true,
} = {}) {
  let workerInstance = null;
  let fallbackCore = null;
  let useFallbackCore = false;
  let reqSeq = 0;
  const pendingRequests = new Map(); // reqId -> { type, payload, resolve, reject, timer }

  let isHydrated = false;
  let lifecycleEpoch = 0;
  let inFlightInitPromise = null;
  let fallbackRehydratePromise = null;
  let unsubscribeRuntimeEvents = null;

  let defaultYtAdapters = null;
  let defaultTagAdapter = null;
  const inFlightRecs = new Map();
  let lastRankedCandidates = [];
  let lastCandidatesBySeed = {};

  let latestLibrarySnapshot = {
    likedTracks: [],
    playlistTracks: [],
  };

  function getActiveStorage() {
    return customStorage || getRecStorage();
  }

  function getActiveYtAdapters() {
    if (injectedYtAdapters) return injectedYtAdapters;
    if (!defaultYtAdapters) {
      defaultYtAdapters = createDefaultYouTubeAdapters();
    }
    return defaultYtAdapters;
  }

  function getActiveTagAdapter() {
    if (injectedTagAdapter) return injectedTagAdapter;
    if (!defaultTagAdapter) {
      defaultTagAdapter = createMusicBrainzTagAdapter({
        fetchJson: createDefaultTagFetchJson(),
        storage: getActiveStorage(),
        sleepFn,
        nowFn,
      });
    }
    return defaultTagAdapter;
  }

  function ensureFallbackCore() {
    if (!fallbackCore) {
      fallbackCore = createRecommendationWorkerCore({ nowFn });
    }
    return fallbackCore;
  }

  async function buildInitPayloadFromStorage(overrides = {}) {
    const activeStorage = getActiveStorage();
    const [events, rollups, explicitState, seedArtists] = await Promise.all([
      activeStorage.getEvents(),
      activeStorage.getRollups(),
      activeStorage.getMeta('explicitState'),
      activeStorage.getMeta('seedArtists', []),
    ]);

    return {
      events,
      rollups,
      likedTracks: overrides.likedTracks ?? latestLibrarySnapshot.likedTracks,
      playlistTracks: overrides.playlistTracks ?? latestLibrarySnapshot.playlistTracks,
      explicitState,
      seedArtists,
      now: overrides.now ?? nowFn(),
    };
  }

  async function switchToFallbackAndRecover() {
    useFallbackCore = true;
    const core = ensureFallbackCore();

    if (workerInstance) {
      try {
        workerInstance.terminate();
      } catch {
        // Ignore terminate errors on broken worker
      }
      workerInstance = null;
    }

    // Snapshot pending requests before clearing map
    const interrupted = Array.from(pendingRequests.entries());
    pendingRequests.clear();
    for (const [, entry] of interrupted) {
      if (entry.timer) clearTimeout(entry.timer);
    }

    // If engine was already hydrated before the worker crashed, re-hydrate fallbackCore from storage
    if (isHydrated) {
      if (!fallbackRehydratePromise) {
        fallbackRehydratePromise = (async () => {
          try {
            const initPayload = await buildInitPayloadFromStorage();
            core.handleMessage({
              id: ++reqSeq,
              type: WORKER_MESSAGE_TYPES.INIT_STATE,
              payload: initPayload,
            });
          } finally {
            fallbackRehydratePromise = null;
          }
        })();
      }
      try {
        await fallbackRehydratePromise;
      } catch {
        // Continue best-effort recovery
      }
    }

    // Replay any interrupted RPC calls against fallbackCore transparently
    for (const [id, entry] of interrupted) {
      const resp = core.handleMessage({
        id,
        type: entry.type,
        payload: entry.payload,
      });
      if (resp?.ok) {
        entry.resolve(resp.result);
      } else {
        entry.reject(
          new Error(resp?.error?.message || 'Recommendation fallback execution error')
        );
      }
    }
  }

  function ensureTransport() {
    if (useFallbackCore) {
      return { mode: 'fallback', core: ensureFallbackCore() };
    }

    if (workerInstance) {
      return { mode: 'worker', worker: workerInstance };
    }

    const hasCustomWorkerCtor = injectedWorkerClass !== undefined;
    if (hasCustomWorkerCtor && typeof injectedWorkerClass !== 'function') {
      useFallbackCore = true;
      return { mode: 'fallback', core: ensureFallbackCore() };
    }
    if (
      !hasCustomWorkerCtor &&
      (typeof globalThis === 'undefined' || typeof globalThis.Worker !== 'function')
    ) {
      useFallbackCore = true;
      return { mode: 'fallback', core: ensureFallbackCore() };
    }

    try {
      // Literal `new Worker(new URL(..., import.meta.url), { type: 'module' })`
      // is required so Vite statically bundles the module worker chunk into dist/assets/.
      const worker = hasCustomWorkerCtor
        ? new injectedWorkerClass(
            new URL('./recommendation.worker.js', import.meta.url),
            { type: 'module' }
          )
        : new Worker(
            new URL('./recommendation.worker.js', import.meta.url),
            { type: 'module' }
          );

      worker.onmessage = (evt) => {
        const msg = evt?.data;
        if (!msg || msg.id === undefined || msg.id === null) return;
        const pending = pendingRequests.get(msg.id);
        if (!pending) return;

        pendingRequests.delete(msg.id);
        if (pending.timer) clearTimeout(pending.timer);

        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(
            new Error(msg.error?.message || 'Recommendation worker RPC error')
          );
        }
      };

      worker.onerror = () => {
        switchToFallbackAndRecover().catch(() => {});
      };

      workerInstance = worker;
      return { mode: 'worker', worker };
    } catch {
      useFallbackCore = true;
      workerInstance = null;
      return { mode: 'fallback', core: ensureFallbackCore() };
    }
  }

  async function sendRpc(type, payload = {}, callerEpoch = lifecycleEpoch) {
    if (callerEpoch !== lifecycleEpoch) {
      throw new Error('Recommendation engine worker terminated');
    }
    if (fallbackRehydratePromise) {
      await fallbackRehydratePromise;
    }
    if (callerEpoch !== lifecycleEpoch) {
      throw new Error('Recommendation engine worker terminated');
    }

    const id = ++reqSeq;
    const transport = ensureTransport();

    if (transport.mode === 'fallback') {
      const resp = transport.core.handleMessage({ id, type, payload });
      if (resp?.ok) {
        return resp.result;
      }
      throw new Error(resp?.error?.message || `Recommendation RPC "${type}" failed`);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingRequests.has(id)) return;
        pendingRequests.delete(id);
        reject(
          new Error(
            `Recommendation worker RPC "${type}" timed out after ${rpcTimeoutMs}ms`
          )
        );
      }, rpcTimeoutMs);

      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }

      pendingRequests.set(id, { type, payload, resolve, reject, timer });

      try {
        transport.worker.postMessage({ id, type, payload });
      } catch {
        // If postMessage throws synchronously, fall back to in-process core and replay
        switchToFallbackAndRecover().catch((err) => reject(err));
      }
    });
  }

  function ensureRuntimeSubscription() {
    if (!subscribeToRuntime || unsubscribeRuntimeEvents) return;
    unsubscribeRuntimeEvents = onEventRecorded((event) => {
      if (!isHydrated || !event) return;
      sendRpc(WORKER_MESSAGE_TYPES.APPLY_EVENT, {
        event,
        now: nowFn(),
      }).catch(() => {});
    });
  }

  async function hydrateWorkerState(overrides = {}, callerEpoch = lifecycleEpoch) {
    const initPayload = await buildInitPayloadFromStorage(overrides);
    if (callerEpoch !== lifecycleEpoch) {
      throw new Error('Recommendation engine worker terminated');
    }
    const result = await sendRpc(
      WORKER_MESSAGE_TYPES.INIT_STATE,
      initPayload,
      callerEpoch
    );
    if (callerEpoch !== lifecycleEpoch) {
      throw new Error('Recommendation engine worker terminated');
    }
    isHydrated = true;
    return result;
  }

  async function initEngine({
    likedTracks = [],
    playlistTracks = [],
  } = {}) {
    latestLibrarySnapshot = {
      likedTracks: Array.isArray(likedTracks) ? likedTracks : [],
      playlistTracks: Array.isArray(playlistTracks) ? playlistTracks : [],
    };

    if (inFlightInitPromise) {
      return inFlightInitPromise;
    }

    const startEpoch = lifecycleEpoch;
    inFlightInitPromise = (async () => {
      try {
        if (!customStorage) {
          await initRecommendationRuntime();
        } else if (typeof customStorage.reconcileWithMirror === 'function') {
          await customStorage.reconcileWithMirror();
        }

        if (startEpoch !== lifecycleEpoch) {
          throw new Error('Recommendation engine worker terminated');
        }

        ensureRuntimeSubscription();
        return await hydrateWorkerState({}, startEpoch);
      } finally {
        if (startEpoch === lifecycleEpoch) {
          inFlightInitPromise = null;
        }
      }
    })();

    return inFlightInitPromise;
  }

  async function ensureInitialized() {
    if (isHydrated) return;
    await initEngine(latestLibrarySnapshot);
  }

  async function recordEvent(event) {
    const activeStorage = getActiveStorage();
    const persisted = await activeStorage.recordEvent(event);
    if (isHydrated) {
      await sendRpc(WORKER_MESSAGE_TYPES.APPLY_EVENT, {
        event: persisted || event,
        now: nowFn(),
      });
    }
    return persisted;
  }

  async function recordImpressions(batch) {
    return getActiveStorage().recordImpression(batch);
  }

  async function syncLibrarySnapshot({ likedTracks, playlistTracks } = {}) {
    if (Array.isArray(likedTracks)) {
      latestLibrarySnapshot.likedTracks = likedTracks;
    }
    if (Array.isArray(playlistTracks)) {
      latestLibrarySnapshot.playlistTracks = playlistTracks;
    }
    if (!isHydrated) {
      return { updated: false };
    }
    return sendRpc(WORKER_MESSAGE_TYPES.UPDATE_LIBRARY, {
      likedTracks: Array.isArray(likedTracks) ? likedTracks : undefined,
      playlistTracks: Array.isArray(playlistTracks) ? playlistTracks : undefined,
      now: nowFn(),
    });
  }

  async function setSeedArtists(artists) {
    const normalized = normalizeSeedArtistList(artists);
    await getActiveStorage().setMeta('seedArtists', normalized);
    if (isHydrated) {
      await sendRpc(WORKER_MESSAGE_TYPES.UPDATE_LIBRARY, {
        seedArtists: normalized,
        now: nowFn(),
      });
    }
    return normalized;
  }

  function resolveMoodAndVariant({ activeMood, variant, now }) {
    const effectiveNow =
      typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const resolvedMood =
      activeMood !== undefined && activeMood !== null
        ? activeMood
        : getEffectiveMood(getRuntimeMoodState(), effectiveNow);
    const resolvedVariant =
      variant !== undefined && variant !== null
        ? variant
        : getCurrentFeedVariant(effectiveNow);
    return {
      effectiveNow,
      resolvedMood,
      resolvedVariant,
    };
  }

  async function getProfileSummary({
    activeMood,
    variant,
    activeTimeBucket = null,
    now,
  } = {}) {
    await ensureInitialized();
    const { effectiveNow, resolvedMood, resolvedVariant } = resolveMoodAndVariant({
      activeMood,
      variant,
      now,
    });
    return sendRpc(WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY, {
      activeMood: resolvedMood,
      variant: resolvedVariant,
      activeTimeBucket,
      now: effectiveNow,
    });
  }

  async function rankCandidatesRpc({
    candidates = [],
    activeMood,
    variant,
    activeTimeBucket = null,
    limit = 25,
    maxPerArtist = 2,
    explorationRatio = 0.2,
    feedEpoch = 0,
    localDate,
    rngSeed,
    allowLiked = false,
    maxShelves = 2,
    tracksPerShelf = 8,
    excludeVideoIds,
    excludeSongKeys,
    now,
  } = {}) {
    await ensureInitialized();
    const { effectiveNow, resolvedMood, resolvedVariant } = resolveMoodAndVariant({
      activeMood,
      variant,
      now,
    });
    return sendRpc(WORKER_MESSAGE_TYPES.RANK_CANDIDATES, {
      candidates,
      activeMood: resolvedMood,
      variant: resolvedVariant,
      activeTimeBucket,
      limit,
      maxPerArtist,
      explorationRatio,
      feedEpoch,
      localDate,
      rngSeed,
      allowLiked,
      maxShelves,
      tracksPerShelf,
      excludeVideoIds: excludeVideoIds ? toStringArray(excludeVideoIds) : undefined,
      excludeSongKeys: excludeSongKeys ? toStringArray(excludeSongKeys) : undefined,
      now: effectiveNow,
    });
  }

  async function getRecommendations({
    activeMood,
    activeTimeBucket,
    feedEpoch = 0,
    limit = 25,
    likedTracks,
    forceRefresh = false,
    isOffline = false,
  } = {}) {
    if (Array.isArray(likedTracks)) {
      const prevLiked = latestLibrarySnapshot.likedTracks;
      latestLibrarySnapshot.likedTracks = likedTracks;
      if (isHydrated && likedTracks !== prevLiked) {
        await syncLibrarySnapshot({ likedTracks });
      }
    }

    await ensureInitialized();

    const now = nowFn();
    const resolvedMood =
      activeMood !== undefined && activeMood !== null
        ? normalizeMood(activeMood)
        : getEffectiveMood(getRuntimeMoodState(), now);
    const resolvedTimeBucket = activeTimeBucket || getTimeBucket(now);
    const safeEpoch = Number.isFinite(Number(feedEpoch)) ? Number(feedEpoch) : 0;
    const flightKey = `${resolvedMood}::${safeEpoch}::${Boolean(forceRefresh)}`;

    if (inFlightRecs.has(flightKey)) {
      return inFlightRecs.get(flightKey);
    }

    const flightPromise = (async () => {
      const activeStorage = getActiveStorage();
      const [
        moodTagLookupEnabled,
        abDayToggleEnabled,
        seedArtists,
        userEvents,
      ] = await Promise.all([
        activeStorage.getMeta('moodTagLookupEnabled', false),
        activeStorage.getMeta('abDayToggleEnabled', true),
        activeStorage.getMeta('seedArtists', []),
        activeStorage.getEvents(),
      ]);

      const variant = getVariantForDate(
        now,
        typeof abDayToggleEnabled === 'boolean' ? abDayToggleEnabled : true
      );

      const profileSummary = await getProfileSummary({
        activeMood: resolvedMood,
        variant,
        activeTimeBucket: resolvedTimeBucket,
        now,
      });

      const yt = getActiveYtAdapters();
      const effectiveLikedTracks = Array.isArray(likedTracks)
        ? likedTracks
        : latestLibrarySnapshot.likedTracks;

      const gathered = await gatherCandidates({
        profileSummary,
        likedTracks: effectiveLikedTracks,
        seedArtists: Array.isArray(seedArtists) ? seedArtists : [],
        userEvents: Array.isArray(userEvents) ? userEvents : [],
        activeMood: resolvedMood,
        storage: activeStorage,
        fetchUpNext: yt?.fetchUpNext,
        searchMusic: yt?.searchMusic,
        forceRefresh: Boolean(forceRefresh),
        isOffline: Boolean(isOffline),
        nowFn,
        sleepFn,
        randomFn,
      });

      const enrichedCandidates = await enrichCandidatesWithTags({
        candidates: gathered.candidates,
        activeMood: resolvedMood,
        enabled: Boolean(moodTagLookupEnabled),
        maxUncachedLookups: 15,
        tagAdapter: moodTagLookupEnabled ? getActiveTagAdapter() : null,
        storage: activeStorage,
        nowFn,
      });

      const ranked = await rankCandidatesRpc({
        candidates: enrichedCandidates,
        activeMood: resolvedMood,
        variant,
        activeTimeBucket: resolvedTimeBucket,
        limit,
        feedEpoch: safeEpoch,
        now,
      });

      const madeForYou = Array.isArray(ranked?.madeForYou)
        ? ranked.madeForYou
        : [];
      const becauseYouLiked = Array.isArray(ranked?.becauseYouLiked)
        ? ranked.becauseYouLiked
        : [];

      lastRankedCandidates = madeForYou;
      lastCandidatesBySeed = gathered.candidatesBySeed || {};

      return {
        variant,
        activeMood: resolvedMood,
        profileSummary: ranked?.profileSummary || profileSummary,
        madeForYou,
        becauseYouLiked,
        diagnostics: gathered.diagnostics,
      };
    })().finally(() => {
      inFlightRecs.delete(flightKey);
    });

    inFlightRecs.set(flightKey, flightPromise);
    return flightPromise;
  }

  async function getAutoplayNext({
    rankedCandidates,
    excludeVideoIds = [],
    excludeSongKeys = [],
    recentArtists = [],
  } = {}) {
    await ensureInitialized();
    const effectiveRanked =
      Array.isArray(rankedCandidates) && rankedCandidates.length > 0
        ? rankedCandidates
        : lastRankedCandidates;
    const res = await sendRpc(WORKER_MESSAGE_TYPES.PICK_AUTOPLAY_NEXT, {
      rankedCandidates: effectiveRanked,
      excludeVideoIds: toStringArray(excludeVideoIds),
      excludeSongKeys: toStringArray(excludeSongKeys),
      recentArtists: Array.isArray(recentArtists) ? recentArtists : [],
    });
    return res?.nextTrack ?? null;
  }

  async function runEvaluation({
    likes,
    candidatesBySeed,
    k = 50,
    now,
  } = {}) {
    await ensureInitialized();
    const effectiveNow =
      typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const impressions = await getActiveStorage().getImpressions();
    const effectiveLikes = Array.isArray(likes)
      ? likes
      : latestLibrarySnapshot.likedTracks;
    const effectiveCandidatesBySeed =
      candidatesBySeed && Object.keys(candidatesBySeed).length > 0
        ? candidatesBySeed
        : lastCandidatesBySeed;

    return sendRpc(WORKER_MESSAGE_TYPES.RUN_EVAL, {
      likes: effectiveLikes,
      impressions,
      candidatesBySeed: effectiveCandidatesBySeed,
      k,
      now: effectiveNow,
    });
  }

  async function exportData({ includeImpressions = false } = {}) {
    return getActiveStorage().exportData({ includeImpressions });
  }

  async function importData(
    payload,
    { likedTracks, playlistTracks } = {}
  ) {
    const summary = await getActiveStorage().importData(payload);
    if (Array.isArray(likedTracks)) {
      latestLibrarySnapshot.likedTracks = likedTracks;
    }
    if (Array.isArray(playlistTracks)) {
      latestLibrarySnapshot.playlistTracks = playlistTracks;
    }
    // Force full INIT_STATE re-hydration so imported events, rollups, and blocks take effect immediately
    await hydrateWorkerState();
    return summary;
  }

  async function clearAllHistory({ keepPreferences = false } = {}) {
    const activeStorage = getActiveStorage();
    await activeStorage.clearAllHistory({ keepPreferences });

    inFlightRecs.clear();
    lastRankedCandidates = [];
    lastCandidatesBySeed = {};

    if (!keepPreferences) {
      latestLibrarySnapshot = { likedTracks: [], playlistTracks: [] };
    }

    const retainedSeeds = keepPreferences
      ? await activeStorage.getMeta('seedArtists', [])
      : [];

    if (isHydrated || workerInstance || fallbackCore) {
      await sendRpc(WORKER_MESSAGE_TYPES.RESET_STATE, {
        keepPreferences,
        seedArtists: retainedSeeds,
        now: nowFn(),
      });
    }
  }

  function isUsingWorker() {
    ensureTransport();
    return Boolean(workerInstance && !useFallbackCore);
  }

  function terminate() {
    lifecycleEpoch += 1;

    if (unsubscribeRuntimeEvents) {
      unsubscribeRuntimeEvents();
      unsubscribeRuntimeEvents = null;
    }

    for (const [, pending] of pendingRequests.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('Recommendation engine worker terminated'));
    }
    pendingRequests.clear();

    if (workerInstance) {
      try {
        workerInstance.terminate();
      } catch {
        // Ignore terminate errors
      }
      workerInstance = null;
    }

    fallbackCore = null;
    useFallbackCore = false;
    isHydrated = false;
    inFlightInitPromise = null;
    inFlightRecs.clear();
    lastRankedCandidates = [];
    lastCandidatesBySeed = {};
  }

  return {
    initEngine,
    recordEvent,
    recordImpressions,
    syncLibrarySnapshot,
    setSeedArtists,
    getProfileSummary,
    rankCandidates: rankCandidatesRpc,
    getRecommendations,
    getAutoplayNext,
    runEvaluation,
    exportData,
    importData,
    clearAllHistory,
    isUsingWorker,
    terminate,
  };
}

export const recommendationEngine = createRecommendationEngine();

export default recommendationEngine;
