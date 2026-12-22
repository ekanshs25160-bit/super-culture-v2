/**
 * Main-thread cross-platform facade for Super Culture's recommendation engine.
 *
 * Bridges IndexedDB + @capacitor/preferences / localStorage persistence (`storage.js`, `mirror.js`, `runtime.js`)
 * with off-thread scoring, incremental patching, ranking, and evaluation in `recommendation.worker.js`,
 * seamlessly falling back to in-process `createRecommendationWorkerCore()` when Web Workers are unavailable.
 */

import {
  buildSongKey,
  getTimeBucket,
  normalizeArtist,
  normalizeMood,
} from './normalize.js';
import { getEffectiveMood } from './moodState.js';
import { getVariantForDate } from './evaluate.js';
import {
  gatherCandidates,
  createYtBudgetManager,
  MAX_UPNEXT_JOBS_PER_REFRESH,
  SEED_CACHE_FRESH_TTL_MS,
  SEED_CACHE_STALE_TTL_MS,
} from './candidates.js';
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
  const inFlightClusterMixes = new Map();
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
    const [events, rollups, explicitState, seedArtists, trackFeatures] = await Promise.all([
      activeStorage.getEvents(),
      activeStorage.getRollups(),
      activeStorage.getMeta('explicitState'),
      activeStorage.getMeta('seedArtists', []),
      typeof activeStorage.getAllTrackFeatures === 'function'
        ? activeStorage.getAllTrackFeatures()
        : Promise.resolve([]),
    ]);

    return {
      events,
      rollups,
      likedTracks: overrides.likedTracks ?? latestLibrarySnapshot.likedTracks,
      playlistTracks: overrides.playlistTracks ?? latestLibrarySnapshot.playlistTracks,
      trackFeatures,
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

  async function ingestCsvMetadata(parsedTracks, { playlistName = '' } = {}) {
    if (!Array.isArray(parsedTracks) || parsedTracks.length === 0) {
      return { upserted: 0, featureLibraryCount: 0 };
    }

    const records = [];
    const cleanPlaylistName = typeof playlistName === 'string' ? playlistName.trim() : '';

    for (const row of parsedTracks) {
      if (!row || typeof row !== 'object') continue;
      const keyInfo = buildSongKey(row);
      if (!keyInfo.songKey) continue;

      const hasUsefulMeta =
        Boolean(row.isrc) ||
        Boolean(row.releaseDate) ||
        (Array.isArray(row.genres) && row.genres.length > 0) ||
        [
          row.danceability,
          row.energy,
          row.valence,
          row.acousticness,
          row.instrumentalness,
          row.speechiness,
          row.liveness,
          row.loudness,
          row.tempo,
          row.mode,
          row.key,
          row.popularity,
        ].some((v) => v !== null && v !== undefined && v !== '');

      if (!hasUsefulMeta) continue;

      records.push({
        songKey: keyInfo.songKey,
        isrc: typeof row.isrc === 'string' ? row.isrc.trim() : '',
        title: typeof row.title === 'string' ? row.title.trim() : '',
        artist: typeof row.artist === 'string' ? row.artist.trim() : '',
        canonicalArtist: keyInfo.canonicalArtist || '',
        releaseDate: typeof row.releaseDate === 'string' ? row.releaseDate.trim() : '',
        popularity: row.popularity ?? null,
        genres: Array.isArray(row.genres) ? row.genres : [],
        playlistNames: cleanPlaylistName ? [cleanPlaylistName] : [],
        danceability: row.danceability ?? null,
        energy: row.energy ?? null,
        valence: row.valence ?? null,
        acousticness: row.acousticness ?? null,
        instrumentalness: row.instrumentalness ?? null,
        speechiness: row.speechiness ?? null,
        liveness: row.liveness ?? null,
        loudness: row.loudness ?? null,
        tempo: row.tempo ?? null,
        mode: row.mode ?? null,
        key: row.key ?? null,
      });
    }

    if (records.length === 0) {
      return { upserted: 0, featureLibraryCount: 0 };
    }

    const activeStorage = getActiveStorage();
    let upserted = 0;
    if (typeof activeStorage.upsertTrackFeaturesBatch === 'function') {
      upserted = await activeStorage.upsertTrackFeaturesBatch(records);
    }

    let featureLibraryCount = upserted;
    if (isHydrated) {
      const rpcRes = await sendRpc(WORKER_MESSAGE_TYPES.UPSERT_TRACK_FEATURES, {
        trackFeatures: records,
      });
      if (typeof rpcRes?.featureLibraryCount === 'number') {
        featureLibraryCount = rpcRes.featureLibraryCount;
      }
    }

    return { upserted, featureLibraryCount };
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

  async function getClusterMixes({
    activeMood,
    activeTimeBucket,
    feedEpoch = 0,
    tracksPerMix = 40,
    maxClusters = 4,
    seedsPerCluster = 4,
    maxPerArtist = 4,
    forceRefresh = false,
    isOffline = false,
  } = {}) {
    await ensureInitialized();

    const now = nowFn();
    const resolvedMood =
      activeMood !== undefined && activeMood !== null
        ? normalizeMood(activeMood)
        : getEffectiveMood(getRuntimeMoodState(), now);
    const resolvedTimeBucket = activeTimeBucket || getTimeBucket(now);
    const safeEpoch = Number.isFinite(Number(feedEpoch)) ? Number(feedEpoch) : 0;
    const flightKey = `${resolvedMood}::${safeEpoch}::${tracksPerMix}::${Boolean(forceRefresh)}`;

    if (inFlightClusterMixes.has(flightKey)) {
      return inFlightClusterMixes.get(flightKey);
    }

    const flightPromise = (async () => {
      const activeStorage = getActiveStorage();
    const [abDayToggleEnabled, userEvents] = await Promise.all([
      activeStorage.getMeta('abDayToggleEnabled', true),
      activeStorage.getEvents(),
    ]);

    const variant = getVariantForDate(
      now,
      typeof abDayToggleEnabled === 'boolean' ? abDayToggleEnabled : true
    );

    const seedRes = await sendRpc(WORKER_MESSAGE_TYPES.GET_CLUSTER_SEED_GROUPS, {
      activeMood: resolvedMood,
      variant,
      activeTimeBucket: resolvedTimeBucket,
      maxClusters,
      seedsPerCluster,
      now,
    });

    const clusterGroups = Array.isArray(seedRes?.clusterGroups)
      ? seedRes.clusterGroups
      : [];
    const profileSummary = seedRes?.profileSummary || null;
    const indexedTracksCount = Number(profileSummary?.featureLibraryCount) || 0;

    if (clusterGroups.length === 0) {
      const budgetManager = createYtBudgetManager({
        storage: activeStorage,
        nowFn,
        sleepFn,
        randomFn,
      });
      await budgetManager.ensureHydrated();
      const snap = budgetManager.getStatusSnapshot();
      return {
        clusterMixes: [],
        clusterGroups: [],
        diagnostics: {
          freshCacheHits: 0,
          staleCacheHits: 0,
          usedStaleCache: false,
          networkCalls: 0,
          budgetRemaining: snap.budgetRemaining,
          inCooldown: snap.inCooldown,
          cooldownUntil: snap.cooldownUntil,
          filteredOutCount: 0,
          indexedTracksCount,
          clusterGroupsCount: 0,
          resolvedSeedsCount: 0,
          unresolvedSeedsCount: 0,
        },
        budgetExhausted: snap.budgetRemaining <= 0 || snap.inCooldown,
      };
    }

    const yt = getActiveYtAdapters();
    const budgetManager = createYtBudgetManager({
      storage: activeStorage,
      nowFn,
      sleepFn,
      randomFn,
    });
    await budgetManager.ensureHydrated();

    // Round-robin pick up to MAX_UPNEXT_JOBS_PER_REFRESH (8) seeds across all clusters.
    // Playable seeds (with videoId) go straight to up_next; metadata-only seeds (`needsResolve: true`,
    // max 2 per cluster) are resolved once via cached `searchMusic(query)` within the shared YT budget.
    const candidateSeeds = [];
    const seenSeedKeys = new Set();
    const maxSeedSlots = Math.max(
      ...clusterGroups.map((g) => (Array.isArray(g?.seeds) ? g.seeds.length : 0)),
      0
    );
    const unresolvedPerCluster = new Map();

    for (let slot = 0; slot < maxSeedSlots; slot++) {
      if (candidateSeeds.length >= MAX_UPNEXT_JOBS_PER_REFRESH) break;
      for (const group of clusterGroups) {
        if (candidateSeeds.length >= MAX_UPNEXT_JOBS_PER_REFRESH) break;
        const seed = Array.isArray(group?.seeds) ? group.seeds[slot] : null;
        if (!seed) continue;
        const dedupeKey = seed.videoId || seed.songKey || seed.query;
        if (!dedupeKey || seenSeedKeys.has(dedupeKey)) continue;

        if (!seed.videoId) {
          if (!seed.needsResolve || !seed.query) continue;
          const usedUnresolved = unresolvedPerCluster.get(group.clusterId) || 0;
          if (usedUnresolved >= 2) continue;
          unresolvedPerCluster.set(group.clusterId, usedUnresolved + 1);
        }

        seenSeedKeys.add(dedupeKey);
        candidateSeeds.push({
          ...seed,
          clusterId: group.clusterId,
        });
      }
    }

    const extractFirstResolvedTrack = (rawRes) => {
      const list = Array.isArray(rawRes)
        ? rawRes
        : Array.isArray(rawRes?.tracks)
        ? rawRes.tracks
        : Array.isArray(rawRes?.items)
        ? rawRes.items
        : Array.isArray(rawRes?.results)
        ? rawRes.results
        : Array.isArray(rawRes?.data)
        ? rawRes.data
        : Array.isArray(rawRes?.data?.tracks)
        ? rawRes.data.tracks
        : [];
      for (const item of list) {
        const vid = String(item?.videoId ?? item?.video_id ?? item?.id ?? '').trim();
        if (vid && !vid.startsWith('csv-')) {
          return { videoId: vid, raw: item };
        }
      }
      return null;
    };

    const prioritizedSeeds = [];
    const seenVideoIds = new Set();
    let resolveFreshHits = 0;
    let resolveStaleHits = 0;
    let unresolvedSeedsCount = 0;

    for (const seed of candidateSeeds) {
      if (seed.videoId && !String(seed.videoId).startsWith('csv-')) {
        if (!seenVideoIds.has(seed.videoId)) {
          seenVideoIds.add(seed.videoId);
          prioritizedSeeds.push(seed);
        }
        continue;
      }

      if (!seed.query) {
        unresolvedSeedsCount += 1;
        continue;
      }

      const resolveKey = `resolve::${seed.songKey || seed.query.toLowerCase()}`;
      const cacheLookup =
        typeof activeStorage.getSeedCache === 'function'
          ? await activeStorage.getSeedCache(resolveKey, {
              freshTtlMs: SEED_CACHE_FRESH_TTL_MS,
              staleTtlMs: SEED_CACHE_STALE_TTL_MS,
              now: nowFn(),
            })
          : { status: 'miss', entry: null };

      let resolved = null;
      if (cacheLookup.status === 'fresh' && !forceRefresh && cacheLookup.entry) {
        resolved = extractFirstResolvedTrack(cacheLookup.entry.items);
        if (resolved) resolveFreshHits += 1;
      } else if (
        !isOffline &&
        typeof yt?.searchMusic === 'function' &&
        (await budgetManager.canSpend())
      ) {
        const execRes = await budgetManager.execute(async () =>
          yt.searchMusic(seed.query)
        );
        if (execRes?.ok) {
          resolved = extractFirstResolvedTrack(execRes.data);
          if (resolved && typeof activeStorage.setSeedCache === 'function') {
            try {
              await activeStorage.setSeedCache(
                resolveKey,
                [resolved.raw],
                'cluster_resolve',
                nowFn()
              );
            } catch {
              // non-fatal cache write error
            }
          }
        }
      }

      if (!resolved && cacheLookup.entry) {
        resolved = extractFirstResolvedTrack(cacheLookup.entry.items);
        if (resolved) resolveStaleHits += 1;
      }

      if (resolved?.videoId && !seenVideoIds.has(resolved.videoId)) {
        seenVideoIds.add(resolved.videoId);
        prioritizedSeeds.push({
          ...seed,
          videoId: resolved.videoId,
          needsResolve: false,
        });
      } else if (!resolved?.videoId) {
        unresolvedSeedsCount += 1;
      }
    }

    const updatedGroups = clusterGroups.map((group) => ({
      ...group,
      seeds: (Array.isArray(group?.seeds) ? group.seeds : []).map((s) => {
        const matched = prioritizedSeeds.find((ps) => ps.songKey === s.songKey);
        return matched ? { ...s, videoId: matched.videoId, needsResolve: false } : s;
      }),
    }));

    const gathered = await gatherCandidates({
      profileSummary: {
        ...(profileSummary || {}),
        topSeeds: prioritizedSeeds,
        topArtists: [],
        isColdStart: false,
      },
      likedTracks: latestLibrarySnapshot.likedTracks,
      seedArtists: [],
      userEvents: Array.isArray(userEvents) ? userEvents : [],
      activeMood: 'unspecified',
      includeSearchJobs: false,
      storage: activeStorage,
      fetchUpNext: yt?.fetchUpNext,
      searchMusic: null,
      forceRefresh: Boolean(forceRefresh),
      isOffline: Boolean(isOffline),
      budgetManager,
      nowFn,
      sleepFn,
      randomFn,
    });

    const mixRes = await sendRpc(WORKER_MESSAGE_TYPES.GET_CLUSTER_MIXES, {
      clusterGroups: updatedGroups,
      candidates: gathered.candidates,
      activeMood: resolvedMood,
      variant,
      activeTimeBucket: resolvedTimeBucket,
      tracksPerMix,
      maxPerArtist,
      feedEpoch: safeEpoch,
      now,
    });

    const rawDiag = gathered.diagnostics || {};
    const snapAfter = budgetManager.getStatusSnapshot();
    const diagnostics = {
      ...rawDiag,
      freshCacheHits: (rawDiag.freshCacheHits || 0) + resolveFreshHits,
      staleCacheHits: (rawDiag.staleCacheHits || 0) + resolveStaleHits,
      usedStaleCache: Boolean(rawDiag.usedStaleCache || resolveStaleHits > 0),
      networkCalls: snapAfter.networkCallsThisRun,
      budgetRemaining: snapAfter.budgetRemaining,
      inCooldown: snapAfter.inCooldown,
      cooldownUntil: snapAfter.cooldownUntil,
      indexedTracksCount,
      clusterGroupsCount: updatedGroups.length,
      resolvedSeedsCount: prioritizedSeeds.length,
      unresolvedSeedsCount,
    };

    const budgetExhausted =
      (typeof diagnostics.budgetRemaining === 'number' &&
        diagnostics.budgetRemaining <= 0) ||
      Boolean(diagnostics.inCooldown);

    return {
      clusterMixes: Array.isArray(mixRes?.clusterMixes) ? mixRes.clusterMixes : [],
      clusterGroups: Array.isArray(mixRes?.clusterGroups)
        ? mixRes.clusterGroups
        : updatedGroups,
      diagnostics,
      budgetExhausted,
    };
    })().finally(() => {
      inFlightClusterMixes.delete(flightKey);
    });

    inFlightClusterMixes.set(flightKey, flightPromise);
    return flightPromise;
  }

  async function extendClusterMix({
    mix,
    count = 15,
    activeMood = 'unspecified',
    isOffline = false,
  } = {}) {
    await ensureInitialized();

    const items = Array.isArray(mix?.items) ? mix.items : [];
    const safeCount = Math.max(1, Math.floor(Number(count) || 15));
    const usedSeedKeys = new Set([
      ...(Array.isArray(mix?.seedSongKeys) ? mix.seedSongKeys : []),
      ...(Array.isArray(mix?.expandedSeedSongKeys) ? mix.expandedSeedSongKeys : []),
    ]);

    const existingVideoIds = new Set();
    const existingSongKeys = new Set();
    for (const item of items) {
      if (item?.videoId) existingVideoIds.add(String(item.videoId));
      if (item?.songKey) existingSongKeys.add(String(item.songKey));
    }

    // Pick 2 top-scoring tracks already inside `mix.items` that have not been used as seeds yet,
    // preferring distinct artists when possible for broader 2-hop expansion.
    const sortedCandidates = [...items]
      .filter((item) => {
        if (!item || !item.videoId) return false;
        const sk = item.songKey || `id::${item.videoId}`;
        return !usedSeedKeys.has(sk) && !usedSeedKeys.has(String(item.videoId));
      })
      .sort((a, b) => (Number(b.score ?? b.finalScore) || 0) - (Number(a.score ?? a.finalScore) || 0));

    const chosenSeeds = [];
    const chosenArtists = new Set();
    for (const cand of sortedCandidates) {
      if (chosenSeeds.length >= 2) break;
      const aKey = cand.canonicalArtist || cand.songKey || cand.videoId;
      if (chosenArtists.has(aKey)) continue;
      chosenArtists.add(aKey);
      chosenSeeds.push({
        videoId: String(cand.videoId),
        songKey: cand.songKey || `id::${cand.videoId}`,
        title: cand.title || '',
        artist: cand.artist || '',
        canonicalArtist: cand.canonicalArtist || '',
        score: Number(cand.score ?? cand.finalScore) || 0.7,
        reasonHint: 'mix_expansion',
        clusterId: mix?.clusterId || '',
      });
    }
    if (chosenSeeds.length < 2) {
      for (const cand of sortedCandidates) {
        if (chosenSeeds.length >= 2) break;
        if (chosenSeeds.some((s) => s.videoId === String(cand.videoId))) continue;
        chosenSeeds.push({
          videoId: String(cand.videoId),
          songKey: cand.songKey || `id::${cand.videoId}`,
          title: cand.title || '',
          artist: cand.artist || '',
          canonicalArtist: cand.canonicalArtist || '',
          score: Number(cand.score ?? cand.finalScore) || 0.7,
          reasonHint: 'mix_expansion',
          clusterId: mix?.clusterId || '',
        });
      }
    }

    if (chosenSeeds.length === 0) {
      return {
        tracks: [],
        addedCount: 0,
        expandedSeedSongKeys: [],
        diagnostics: {
          freshCacheHits: 0,
          staleCacheHits: 0,
          usedStaleCache: false,
          networkCalls: 0,
          budgetRemaining: 0,
          inCooldown: false,
          cooldownUntil: 0,
          filteredOutCount: 0,
        },
        budgetExhausted: false,
      };
    }

    const activeStorage = getActiveStorage();
    const userEvents = await activeStorage.getEvents();
    const yt = getActiveYtAdapters();

    const gathered = await gatherCandidates({
      profileSummary: {
        topSeeds: chosenSeeds,
        topArtists: [],
        scriptWeights: {},
        isColdStart: false,
      },
      likedTracks: latestLibrarySnapshot.likedTracks,
      seedArtists: [],
      userEvents: Array.isArray(userEvents) ? userEvents : [],
      activeMood: 'unspecified',
      includeSearchJobs: false,
      storage: activeStorage,
      fetchUpNext: yt?.fetchUpNext,
      searchMusic: null,
      forceRefresh: false,
      isOffline: Boolean(isOffline),
      nowFn,
      sleepFn,
      randomFn,
    });

    const diagnostics = gathered.diagnostics || {};
    const budgetExhausted =
      (typeof diagnostics.budgetRemaining === 'number' &&
        diagnostics.budgetRemaining <= 0) ||
      Boolean(diagnostics.inCooldown);

    if (!Array.isArray(gathered.candidates) || gathered.candidates.length === 0) {
      return {
        tracks: [],
        addedCount: 0,
        expandedSeedSongKeys: chosenSeeds.map((s) => s.songKey),
        diagnostics,
        budgetExhausted,
      };
    }

    const ranked = await rankCandidatesRpc({
      candidates: gathered.candidates,
      activeMood: normalizeMood(activeMood),
      limit: safeCount,
      maxPerArtist: 4,
      explorationRatio: 0.15,
      allowLiked: false,
      excludeVideoIds: Array.from(existingVideoIds),
      excludeSongKeys: Array.from(existingSongKeys),
      now: nowFn(),
    });

    const newTracks = Array.isArray(ranked?.madeForYou) ? ranked.madeForYou : [];

    return {
      tracks: newTracks,
      addedCount: newTracks.length,
      expandedSeedSongKeys: chosenSeeds.map((s) => s.songKey),
      diagnostics,
      budgetExhausted,
    };
  }

  async function getMagicShuffleCandidates({
    seedTracks = [],
    excludeVideoIds = [],
    excludeSongKeys = [],
    activeMood = 'unspecified',
    limit = 10,
    isOffline = false,
  } = {}) {
    await ensureInitialized();
    const activeStorage = getActiveStorage();
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 10)));
    const resolvedMood = normalizeMood(activeMood);

    const excludeVidSet = new Set(toStringArray(excludeVideoIds));
    const excludeKeySet = new Set(toStringArray(excludeSongKeys));

    // Pick up to 3 distinct-artist playable seeds from seedTracks
    const chosenSeeds = [];
    const usedArtists = new Set();
    const usedSeedIds = new Set();

    for (const track of Array.isArray(seedTracks) ? seedTracks : []) {
      if (!track || chosenSeeds.length >= 3) break;
      const vid = track.videoId || track.id;
      if (!vid || typeof vid !== 'string' || vid.startsWith('csv-')) continue;
      if (usedSeedIds.has(vid)) continue;
      const built = buildSongKey(track);
      const artistKey = built?.canonicalArtist || '';
      if (artistKey && usedArtists.has(artistKey)) continue;
      usedSeedIds.add(vid);
      if (artistKey) usedArtists.add(artistKey);
      chosenSeeds.push({
        videoId: vid,
        songKey: built?.songKey || `id::${vid}`,
        title: track.title || 'Unknown Title',
        artist: track.artist || 'Unknown Artist',
        canonicalArtist: artistKey,
      });
    }

    // Backfill if fewer than 3 distinct artists
    if (chosenSeeds.length < 3) {
      for (const track of Array.isArray(seedTracks) ? seedTracks : []) {
        if (!track || chosenSeeds.length >= 3) break;
        const vid = track.videoId || track.id;
        if (!vid || typeof vid !== 'string' || vid.startsWith('csv-')) continue;
        if (usedSeedIds.has(vid)) continue;
        const built = buildSongKey(track);
        usedSeedIds.add(vid);
        chosenSeeds.push({
          videoId: vid,
          songKey: built?.songKey || `id::${vid}`,
          title: track.title || 'Unknown Title',
          artist: track.artist || 'Unknown Artist',
          canonicalArtist: built?.canonicalArtist || '',
        });
      }
    }

    if (chosenSeeds.length === 0) {
      return [];
    }

    const yt = getActiveYtAdapters();
    const userEvents = await activeStorage.getEvents({ type: 'play' }).catch(() => []);
    const gathered = await gatherCandidates({
      profileSummary: {
        topSeeds: chosenSeeds,
        topArtists: [],
        scriptWeights: {},
        isColdStart: false,
      },
      likedTracks: latestLibrarySnapshot.likedTracks,
      seedArtists: [],
      userEvents: Array.isArray(userEvents) ? userEvents : [],
      activeMood: resolvedMood,
      includeSearchJobs: false,
      storage: activeStorage,
      fetchUpNext: yt?.fetchUpNext,
      searchMusic: null,
      forceRefresh: false,
      isOffline: Boolean(isOffline),
      nowFn,
      sleepFn,
      randomFn,
    });

    const filteredCandidates = (Array.isArray(gathered.candidates) ? gathered.candidates : []).filter((c) => {
      const vid = c?.videoId || c?.id;
      const key = c?.songKey || buildSongKey(c)?.songKey || '';
      if (vid && excludeVidSet.has(String(vid))) return false;
      if (key && excludeKeySet.has(key)) return false;
      return true;
    });

    if (filteredCandidates.length === 0) {
      return [];
    }

    const ranked = await rankCandidatesRpc({
      candidates: filteredCandidates,
      activeMood: resolvedMood,
      limit: safeLimit,
      maxPerArtist: 2,
      explorationRatio: 0.25,
      allowLiked: false,
      excludeVideoIds: Array.from(excludeVidSet),
      excludeSongKeys: Array.from(excludeKeySet),
      now: nowFn(),
    });

    const items = Array.isArray(ranked?.madeForYou) ? ranked.madeForYou : [];
    return items.slice(0, safeLimit).map((item) => ({
      ...item,
      _isMagicShuffle: true,
      _recOrigin: 'magic_shuffle',
    }));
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
    inFlightClusterMixes.clear();
    lastRankedCandidates = [];
    lastCandidatesBySeed = {};

    const retainedSeeds = keepPreferences
      ? await activeStorage.getMeta('seedArtists', [])
      : [];

    if (isHydrated || workerInstance || fallbackCore) {
      await sendRpc(WORKER_MESSAGE_TYPES.RESET_STATE, {
        keepPreferences,
        seedArtists: retainedSeeds,
        likedTracks: latestLibrarySnapshot.likedTracks,
        playlistTracks: latestLibrarySnapshot.playlistTracks,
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
    inFlightClusterMixes.clear();
    lastRankedCandidates = [];
    lastCandidatesBySeed = {};
  }

  return {
    initEngine,
    recordEvent,
    recordImpressions,
    syncLibrarySnapshot,
    setSeedArtists,
    ingestCsvMetadata,
    getProfileSummary,
    rankCandidates: rankCandidatesRpc,
    getRecommendations,
    getClusterMixes,
    extendClusterMix,
    getMagicShuffleCandidates,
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
