/**
 * Pure stateful recommendation RPC engine supporting one-time hydration,
 * O(1) incremental event patching, local calendar-day decay rollover,
 * profile caching, multi-seed ranking, autoplay selection, and evaluation.
 *
 * Framework-agnostic ES module with zero Worker global, DOM, React, or Capacitor references.
 */

import { normalizeMood, normalizeArtist } from './normalize.js';
import { FEED_VARIANTS } from './events.js';
import { getLocalDateKey } from './moodState.js';
import {
  createProfileAccumulator,
  applyEventToAccumulator,
  buildTasteProfile,
} from './profile.js';
import {
  rankCandidates,
  buildBecauseYouLikedShelves,
  pickAutoplayNext,
} from './rank.js';
import {
  computeSessionMetrics,
  evaluateRecallAtK,
} from './evaluate.js';
import {
  buildClusterSeedGroups,
  buildGenreClusterMixes,
} from './clusters.js';

export const WORKER_MESSAGE_TYPES = Object.freeze({
  INIT_STATE: 'INIT_STATE',
  APPLY_EVENT: 'APPLY_EVENT',
  UPDATE_LIBRARY: 'UPDATE_LIBRARY',
  UPSERT_TRACK_FEATURES: 'UPSERT_TRACK_FEATURES',
  GET_PROFILE_SUMMARY: 'GET_PROFILE_SUMMARY',
  RANK_CANDIDATES: 'RANK_CANDIDATES',
  GET_CLUSTER_SEED_GROUPS: 'GET_CLUSTER_SEED_GROUPS',
  GET_CLUSTER_MIXES: 'GET_CLUSTER_MIXES',
  PICK_AUTOPLAY_NEXT: 'PICK_AUTOPLAY_NEXT',
  RUN_EVAL: 'RUN_EVAL',
  RESET_STATE: 'RESET_STATE',
});

function createEmptyExplicitState(updatedAt = 0) {
  return {
    hiddenTrackIds: [],
    hiddenSongKeys: [],
    hiddenArtists: [],
    moodBlockedSongs: {},
    updatedAt,
  };
}

function uniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      const clean = item.trim();
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function cloneExplicitState(raw) {
  if (!raw || typeof raw !== 'object') {
    return createEmptyExplicitState(0);
  }
  const moodBlockedSongs = {};
  if (raw.moodBlockedSongs && typeof raw.moodBlockedSongs === 'object') {
    for (const [m, songs] of Object.entries(raw.moodBlockedSongs)) {
      const normM = normalizeMood(m);
      if (normM !== 'unspecified') {
        const clean = uniqueStrings(songs);
        if (clean.length > 0) {
          moodBlockedSongs[normM] = clean;
        }
      }
    }
  }
  return {
    hiddenTrackIds: uniqueStrings(raw.hiddenTrackIds),
    hiddenSongKeys: uniqueStrings(raw.hiddenSongKeys),
    hiddenArtists: uniqueStrings(raw.hiddenArtists),
    moodBlockedSongs,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  };
}

/**
 * Recursively converts any value into a plain structured-clone & JSON-safe representation
 * (converting Maps to plain objects, Sets to Arrays, normalizing -0 to 0, and dropping functions).
 */
export function toPlainSerializable(value) {
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const converted = toPlainSerializable(item);
      return converted === undefined ? null : converted;
    });
  }
  if (value instanceof Set) {
    return Array.from(value, (item) => toPlainSerializable(item));
  }
  if (value instanceof Map) {
    const obj = {};
    for (const [k, v] of value.entries()) {
      const converted = toPlainSerializable(v);
      if (converted !== undefined) {
        obj[String(k)] = converted;
      }
    }
    return obj;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
        continue;
      }
      const converted = toPlainSerializable(v);
      if (converted !== undefined) {
        out[k] = converted;
      }
    }
    return out;
  }
  return null;
}

function serializeProfileSummary(profile, hydratedDateKey) {
  const uniqueHiddenTracks = Math.max(
    profile.hiddenSongKeys instanceof Set ? profile.hiddenSongKeys.size : 0,
    profile.hiddenTrackIds instanceof Set ? profile.hiddenTrackIds.size : 0
  );
  const hiddenArtistsCount =
    profile.hiddenArtists instanceof Set ? profile.hiddenArtists.size : 0;
  const moodBlockedCount =
    profile.moodBlockedSongs instanceof Set ? profile.moodBlockedSongs.size : 0;

  return toPlainSerializable({
    activeMood: profile.activeMood,
    variant: profile.variant,
    alpha: profile.alpha,
    eventsInActiveMood: profile.eventsInActiveMood,
    totalPlaySignals: profile.totalPlaySignals,
    isColdStart: profile.isColdStart,
    topSeeds: profile.topSeeds,
    topArtists: profile.topArtists,
    mostPlayedGlobal: Array.isArray(profile.mostPlayedGlobal)
      ? profile.mostPlayedGlobal
      : [],
    mostPlayedInActiveMood: Array.isArray(profile.mostPlayedInActiveMood)
      ? profile.mostPlayedInActiveMood
      : [],
    activeMoodCentroid: profile.activeMoodCentroid || null,
    featureLibraryCount: Number(profile.featureLibraryCount) || 0,
    scriptWeights: profile.scriptWeights,
    hiddenCount: uniqueHiddenTracks + hiddenArtistsCount,
    hiddenTracksCount: uniqueHiddenTracks,
    hiddenArtistsCount,
    moodBlockedCount,
    hydratedDateKey,
  });
}

/**
 * Creates the pure stateful recommendation worker core and RPC dispatcher.
 *
 * @param {{ nowFn?: () => number }} [options]
 */
export function createRecommendationWorkerCore({
  nowFn = () => Date.now(),
} = {}) {
  let accumulator = createProfileAccumulator();
  let rawEvents = [];
  let rawEventIds = new Set();
  let lastAppliedEventTs = -Infinity;

  let rollups = [];
  let likedTracks = [];
  let playlistTracks = [];
  let trackFeaturesMap = new Map();
  let explicitState = createEmptyExplicitState(0);
  let seedArtists = [];
  let hydratedDateKey = getLocalDateKey(nowFn());

  // Cache key: `${activeMood}::${variant}::${activeTimeBucket || ''}` -> { profile, computedDateKey }
  const profileCache = new Map();

  function resolveNow(overrideNow) {
    const num = Number(overrideNow);
    return overrideNow !== undefined &&
      overrideNow !== null &&
      overrideNow !== '' &&
      Number.isFinite(num)
      ? num
      : nowFn();
  }

  function rebuildAccumulatorFromRawEvents(currentNow) {
    const freshAcc = createProfileAccumulator();
    const sorted = [...rawEvents].sort((a, b) => (a?.ts || 0) - (b?.ts || 0));
    lastAppliedEventTs = -Infinity;
    for (const evt of sorted) {
      applyEventToAccumulator(freshAcc, evt);
      const ts = Number(evt?.ts);
      if (Number.isFinite(ts) && ts > lastAppliedEventTs) {
        lastAppliedEventTs = ts;
      }
    }
    accumulator = freshAcc;
    hydratedDateKey = getLocalDateKey(currentNow);
    profileCache.clear();
  }

  function ensureFreshDecay(currentNow) {
    const currentDateKey = getLocalDateKey(currentNow);
    if (currentDateKey !== hydratedDateKey) {
      rebuildAccumulatorFromRawEvents(currentNow);
      return true;
    }
    return false;
  }

  function syncExplicitStateFromEvent(event, currentNow) {
    if (!event || typeof event !== 'object' || !event.action) return;
    const action = event.action;
    const videoId = typeof event.videoId === 'string' ? event.videoId.trim() : '';
    const songKey = typeof event.songKey === 'string' ? event.songKey.trim() : '';
    const canonicalArtist =
      typeof event.canonicalArtist === 'string' && event.canonicalArtist.trim()
        ? event.canonicalArtist.trim()
        : normalizeArtist(event.artist).canonicalArtist;

    if (action === 'hide_track') {
      if (videoId && !explicitState.hiddenTrackIds.includes(videoId)) {
        explicitState.hiddenTrackIds.push(videoId);
      }
      if (songKey && !explicitState.hiddenSongKeys.includes(songKey)) {
        explicitState.hiddenSongKeys.push(songKey);
      }
      explicitState.updatedAt = Math.max(explicitState.updatedAt || 0, currentNow);
    } else if (action === 'unhide_track') {
      if (videoId) {
        explicitState.hiddenTrackIds = explicitState.hiddenTrackIds.filter(
          (id) => id !== videoId
        );
      }
      if (songKey) {
        explicitState.hiddenSongKeys = explicitState.hiddenSongKeys.filter(
          (k) => k !== songKey
        );
      }
      explicitState.updatedAt = Math.max(explicitState.updatedAt || 0, currentNow);
    } else if (action === 'hide_artist') {
      if (canonicalArtist && !explicitState.hiddenArtists.includes(canonicalArtist)) {
        explicitState.hiddenArtists.push(canonicalArtist);
      }
      explicitState.updatedAt = Math.max(explicitState.updatedAt || 0, currentNow);
    } else if (action === 'unhide_artist') {
      if (canonicalArtist) {
        explicitState.hiddenArtists = explicitState.hiddenArtists.filter(
          (a) => a !== canonicalArtist
        );
      }
      explicitState.updatedAt = Math.max(explicitState.updatedAt || 0, currentNow);
    } else if (action === 'wrong_mood') {
      const mood = normalizeMood(event.mood);
      if (mood !== 'unspecified' && songKey) {
        const list = Array.isArray(explicitState.moodBlockedSongs[mood])
          ? explicitState.moodBlockedSongs[mood]
          : [];
        if (!list.includes(songKey)) {
          explicitState.moodBlockedSongs[mood] = [...list, songKey];
        }
        explicitState.updatedAt = Math.max(explicitState.updatedAt || 0, currentNow);
      }
    }
  }

  function invalidateProfileCacheForEvent(event) {
    if (!event || typeof event !== 'object') return;
    // Bounces do not alter any profile scores or blocklists
    if (event.type === 'play' && event.outcome === 'bounce' && !event.action) {
      return;
    }
    // wrong_mood is strictly mood-scoped: invalidate only cached entries for that mood
    if (event.action === 'wrong_mood') {
      const targetMood = normalizeMood(event.mood);
      for (const key of Array.from(profileCache.keys())) {
        if (key.startsWith(`${targetMood}::`)) {
          profileCache.delete(key);
        }
      }
      return;
    }
    // Global score or blocklist changed -> clear all cached blended profiles
    profileCache.clear();
  }

  function upsertFeaturesIntoMap(records) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    let count = 0;
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      const sk = typeof rec.songKey === 'string' ? rec.songKey.trim() : '';
      if (!sk) continue;
      const prev = trackFeaturesMap.get(sk);
      const mergedGenres = uniqueStrings([
        ...(Array.isArray(prev?.genres) ? prev.genres : []),
        ...(Array.isArray(rec.genres) ? rec.genres : []),
      ]);
      const mergedPlaylists = uniqueStrings([
        ...(Array.isArray(prev?.playlistNames) ? prev.playlistNames : []),
        ...(Array.isArray(rec.playlistNames) ? rec.playlistNames : []),
        ...(typeof rec.playlistName === 'string' && rec.playlistName.trim()
          ? [rec.playlistName.trim()]
          : []),
      ]);
      trackFeaturesMap.set(sk, {
        ...(prev || {}),
        ...rec,
        songKey: sk,
        genres: mergedGenres,
        playlistNames: mergedPlaylists,
      });
      count += 1;
    }
    return count;
  }

  function getOrBuildProfile({
    activeMood: rawMood = 'unspecified',
    variant: rawVariant = 'mood_blended',
    activeTimeBucket = null,
    now,
    hasExplicitNow = false,
  } = {}) {
    const currentNow = resolveNow(now);
    ensureFreshDecay(currentNow);

    const activeMood = normalizeMood(rawMood);
    const variant =
      typeof rawVariant === 'string' && FEED_VARIANTS.includes(rawVariant)
        ? rawVariant
        : 'mood_blended';
    const timeKey = typeof activeTimeBucket === 'string' ? activeTimeBucket : '';
    const cacheKey = `${activeMood}::${variant}::${timeKey}`;

    const cached = profileCache.get(cacheKey);
    if (cached && (!hasExplicitNow || cached.computedAt === currentNow)) {
      return cached.profile;
    }

    const profile = buildTasteProfile({
      accumulator,
      rollups,
      likedTracks,
      playlistTracks,
      trackFeatures: Array.from(trackFeaturesMap.values()),
      explicitState,
      seedArtists,
      activeMood,
      activeTimeBucket: timeKey || null,
      variant,
      now: currentNow,
    });

    profileCache.set(cacheKey, {
      profile,
      computedAt: currentNow,
    });

    return profile;
  }

  function handleInitState(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const incomingEvents = Array.isArray(payload.events) ? payload.events : [];

    rawEvents = [];
    rawEventIds = new Set();
    for (const evt of incomingEvents) {
      if (!evt || typeof evt !== 'object') continue;
      if (typeof evt.id === 'string' && evt.id.trim()) {
        const cleanId = evt.id.trim();
        if (rawEventIds.has(cleanId)) continue;
        rawEventIds.add(cleanId);
      }
      rawEvents.push(evt);
    }

    rollups = Array.isArray(payload.rollups) ? [...payload.rollups] : [];
    likedTracks = Array.isArray(payload.likedTracks) ? [...payload.likedTracks] : [];
    playlistTracks = Array.isArray(payload.playlistTracks)
      ? [...payload.playlistTracks]
      : [];
    trackFeaturesMap = new Map();
    if (Array.isArray(payload.trackFeatures) && payload.trackFeatures.length > 0) {
      upsertFeaturesIntoMap(payload.trackFeatures);
    }
    explicitState = cloneExplicitState(payload.explicitState);
    seedArtists = uniqueStrings(payload.seedArtists);

    rebuildAccumulatorFromRawEvents(currentNow);

    const baseProfile = getOrBuildProfile({
      activeMood: 'unspecified',
      variant: 'mood_blended',
      now: currentNow,
      hasExplicitNow: payload.now !== undefined,
    });

    return {
      hydrated: true,
      totalEvents: rawEvents.length,
      totalPlaySignals: baseProfile.totalPlaySignals,
      isColdStart: baseProfile.isColdStart,
      hydratedDateKey,
    };
  }

  function handleApplyEvent(payload = {}) {
    const event = payload?.event;
    if (!event || typeof event !== 'object' || typeof event.id !== 'string' || !event.id.trim()) {
      throw new Error('APPLY_EVENT requires an event object with a non-empty string id');
    }

    const currentNow = resolveNow(payload.now);
    const rolledOver = ensureFreshDecay(currentNow);

    const cleanId = event.id.trim();
    if (rawEventIds.has(cleanId)) {
      return {
        applied: false,
        duplicate: true,
        eventId: cleanId,
        totalEvents: rawEvents.length,
        hydratedDateKey,
      };
    }

    rawEventIds.add(cleanId);
    rawEvents.push(event);
    syncExplicitStateFromEvent(event, currentNow);

    const evtTs = Number.isFinite(Number(event.ts)) ? Number(event.ts) : currentNow;

    if (!rolledOver && evtTs < lastAppliedEventTs) {
      // Out-of-order backdated event: sort-rebuild so daily play credit caps match batch order 100%
      rebuildAccumulatorFromRawEvents(currentNow);
    } else {
      // Standard O(1) incremental patch
      applyEventToAccumulator(accumulator, event);
      if (evtTs > lastAppliedEventTs) {
        lastAppliedEventTs = evtTs;
      }
      invalidateProfileCacheForEvent(event);
    }

    return {
      applied: true,
      duplicate: false,
      eventId: cleanId,
      totalEvents: rawEvents.length,
      hydratedDateKey,
    };
  }

  function handleUpdateLibrary(payload = {}) {
    const currentNow = resolveNow(payload.now);
    ensureFreshDecay(currentNow);

    if (payload.likedTracks !== undefined) {
      likedTracks = Array.isArray(payload.likedTracks)
        ? [...payload.likedTracks]
        : [];
    }
    if (payload.playlistTracks !== undefined) {
      playlistTracks = Array.isArray(payload.playlistTracks)
        ? [...payload.playlistTracks]
        : [];
    }
    if (payload.seedArtists !== undefined) {
      seedArtists = uniqueStrings(payload.seedArtists);
    }
    if (payload.explicitState !== undefined) {
      explicitState = cloneExplicitState(payload.explicitState);
    }

    profileCache.clear();

    return {
      updated: true,
      hydratedDateKey,
    };
  }

  function handleUpsertTrackFeatures(payload = {}) {
    const incoming = Array.isArray(payload.trackFeatures)
      ? payload.trackFeatures
      : Array.isArray(payload.records)
      ? payload.records
      : [];
    const upserted = upsertFeaturesIntoMap(incoming);
    if (upserted > 0) {
      profileCache.clear();
    }
    return {
      upserted,
      featureLibraryCount: trackFeaturesMap.size,
      hydratedDateKey,
    };
  }

  function handleGetProfileSummary(payload = {}) {
    const profile = getOrBuildProfile({
      activeMood: payload.activeMood,
      variant: payload.variant,
      activeTimeBucket: payload.activeTimeBucket,
      now: payload.now,
      hasExplicitNow: payload.now !== undefined,
    });
    return serializeProfileSummary(profile, hydratedDateKey);
  }

  function handleRankCandidates(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const profile = getOrBuildProfile({
      activeMood: payload.activeMood,
      variant: payload.variant,
      activeTimeBucket: payload.activeTimeBucket,
      now: currentNow,
      hasExplicitNow: payload.now !== undefined,
    });

    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];

    const madeForYou = rankCandidates({
      candidates,
      profile,
      limit: payload.limit ?? 25,
      maxPerArtist: payload.maxPerArtist ?? 2,
      explorationRatio: payload.explorationRatio ?? 0.2,
      feedEpoch: payload.feedEpoch ?? 0,
      localDate: payload.localDate,
      rngSeed: payload.rngSeed,
      allowLiked: Boolean(payload.allowLiked),
      excludeVideoIds: payload.excludeVideoIds,
      excludeSongKeys: payload.excludeSongKeys,
      now: currentNow,
    });

    const madeForYouKeys = new Set(
      madeForYou.slice(0, 5).map((item) => item.songKey).filter(Boolean)
    );

    const becauseYouLiked = buildBecauseYouLikedShelves({
      candidates,
      profile,
      maxShelves: payload.maxShelves ?? 2,
      tracksPerShelf: payload.tracksPerShelf ?? 8,
      excludeSongKeys: madeForYouKeys,
      now: currentNow,
    });

    return toPlainSerializable({
      profileSummary: serializeProfileSummary(profile, hydratedDateKey),
      madeForYou,
      becauseYouLiked,
    });
  }

  function buildClusterExtraTracks() {
    return [
      ...(Array.isArray(likedTracks) ? likedTracks : []),
      ...(Array.isArray(playlistTracks)
        ? playlistTracks.filter((t) => t && t.isGeneratedMix !== true)
        : []),
      ...rawEvents
        .filter((e) => e && e.type === 'play' && e.videoId && !String(e.videoId).startsWith('csv-'))
        .slice(-200),
    ];
  }

  function handleGetClusterSeedGroups(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const profile = getOrBuildProfile({
      activeMood: payload.activeMood,
      variant: payload.variant,
      activeTimeBucket: payload.activeTimeBucket,
      now: currentNow,
      hasExplicitNow: payload.now !== undefined,
    });

    const clusterGroups = buildClusterSeedGroups({
      profile,
      trackFeaturesMap,
      artistCentroids: profile.artistCentroids,
      extraTracks: buildClusterExtraTracks(),
      maxClusters: payload.maxClusters ?? 4,
      seedsPerCluster: payload.seedsPerCluster ?? 4,
    });

    return toPlainSerializable({
      profileSummary: serializeProfileSummary(profile, hydratedDateKey),
      clusterGroups,
    });
  }

  function handleGetClusterMixes(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const profile = getOrBuildProfile({
      activeMood: payload.activeMood,
      variant: payload.variant,
      activeTimeBucket: payload.activeTimeBucket,
      now: currentNow,
      hasExplicitNow: payload.now !== undefined,
    });

    const clusterGroups =
      Array.isArray(payload.clusterGroups) && payload.clusterGroups.length > 0
        ? payload.clusterGroups
        : buildClusterSeedGroups({
            profile,
            trackFeaturesMap,
            artistCentroids: profile.artistCentroids,
            extraTracks: buildClusterExtraTracks(),
            maxClusters: payload.maxClusters ?? 4,
            seedsPerCluster: payload.seedsPerCluster ?? 4,
          });

    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];

    const clusterMixes = buildGenreClusterMixes({
      clusterGroups,
      candidates,
      profile,
      activeMood: profile.activeMood,
      tracksPerMix: payload.tracksPerMix ?? 40,
      maxPerArtist: payload.maxPerArtist ?? 4,
      localDate: payload.localDate,
      feedEpoch: payload.feedEpoch ?? 0,
      now: currentNow,
    });

    return toPlainSerializable({
      clusterMixes,
      clusterGroups,
    });
  }

  function handlePickAutoplayNext(payload = {}) {
    const rankedCandidates = Array.isArray(payload.rankedCandidates)
      ? payload.rankedCandidates
      : [];
    const excludeVideoIds = new Set(
      Array.isArray(payload.excludeVideoIds) ? payload.excludeVideoIds : []
    );
    const excludeSongKeys = new Set(
      Array.isArray(payload.excludeSongKeys) ? payload.excludeSongKeys : []
    );
    const recentArtists = Array.isArray(payload.recentArtists)
      ? payload.recentArtists
      : [];

    const nextTrack = pickAutoplayNext({
      rankedCandidates,
      excludeVideoIds,
      excludeSongKeys,
      recentArtists,
    });

    return toPlainSerializable({
      nextTrack: nextTrack || null,
    });
  }

  function handleRunEval(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const likes = Array.isArray(payload.likes) ? payload.likes : likedTracks;
    const impressions = Array.isArray(payload.impressions)
      ? payload.impressions
      : [];
    const candidatesBySeed =
      payload.candidatesBySeed && typeof payload.candidatesBySeed === 'object'
        ? payload.candidatesBySeed
        : {};
    const k = payload.k ?? 50;

    const sessionMetrics = computeSessionMetrics({
      events: rawEvents,
      impressions,
    });

    const recall = evaluateRecallAtK({
      likes,
      events: rawEvents,
      rollups,
      candidatesBySeed,
      k,
      now: currentNow,
    });

    return toPlainSerializable({
      sessionMetrics,
      recall,
    });
  }

  function handleResetState(payload = {}) {
    const currentNow = resolveNow(payload.now);
    const keepPreferences = Boolean(payload.keepPreferences);

    accumulator = createProfileAccumulator();
    rawEvents = [];
    rawEventIds = new Set();
    lastAppliedEventTs = -Infinity;
    rollups = [];
    explicitState = createEmptyExplicitState(0);
    profileCache.clear();
    hydratedDateKey = getLocalDateKey(currentNow);

    if (Array.isArray(payload.likedTracks)) {
      likedTracks = [...payload.likedTracks];
    } else if (!keepPreferences) {
      likedTracks = [];
    }

    if (Array.isArray(payload.playlistTracks)) {
      playlistTracks = [...payload.playlistTracks];
    } else if (!keepPreferences) {
      playlistTracks = [];
    }

    if (!keepPreferences) {
      seedArtists = [];
      trackFeaturesMap = new Map();
    } else if (Array.isArray(payload.seedArtists)) {
      seedArtists = uniqueStrings(payload.seedArtists);
    }

    return {
      reset: true,
      hydratedDateKey,
    };
  }

  /**
   * Processes an RPC message `{ id, type, payload }` and returns a structured-clone-safe
   * response `{ id, ok: true, result }` or `{ id, ok: false, error: { message, code } }`.
   */
  function handleMessage(request) {
    const id = request?.id ?? null;
    const type = request?.type;
    const payload = request?.payload || {};

    try {
      if (!type || typeof type !== 'string') {
        return {
          id,
          ok: false,
          error: {
            code: 'INVALID_REQUEST',
            message: 'Worker request must specify a valid string "type"',
          },
        };
      }

      let result;
      switch (type) {
        case WORKER_MESSAGE_TYPES.INIT_STATE:
          result = handleInitState(payload);
          break;
        case WORKER_MESSAGE_TYPES.APPLY_EVENT:
          result = handleApplyEvent(payload);
          break;
        case WORKER_MESSAGE_TYPES.UPDATE_LIBRARY:
          result = handleUpdateLibrary(payload);
          break;
        case WORKER_MESSAGE_TYPES.UPSERT_TRACK_FEATURES:
          result = handleUpsertTrackFeatures(payload);
          break;
        case WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY:
          result = handleGetProfileSummary(payload);
          break;
        case WORKER_MESSAGE_TYPES.RANK_CANDIDATES:
          result = handleRankCandidates(payload);
          break;
        case WORKER_MESSAGE_TYPES.GET_CLUSTER_SEED_GROUPS:
          result = handleGetClusterSeedGroups(payload);
          break;
        case WORKER_MESSAGE_TYPES.GET_CLUSTER_MIXES:
          result = handleGetClusterMixes(payload);
          break;
        case WORKER_MESSAGE_TYPES.PICK_AUTOPLAY_NEXT:
          result = handlePickAutoplayNext(payload);
          break;
        case WORKER_MESSAGE_TYPES.RUN_EVAL:
          result = handleRunEval(payload);
          break;
        case WORKER_MESSAGE_TYPES.RESET_STATE:
          result = handleResetState(payload);
          break;
        default:
          return {
            id,
            ok: false,
            error: {
              code: 'UNKNOWN_MESSAGE_TYPE',
              message: `Unsupported recommendation worker message type: "${type}"`,
            },
          };
      }

      return {
        id,
        ok: true,
        result: toPlainSerializable(result),
      };
    } catch (err) {
      return {
        id,
        ok: false,
        error: {
          code: 'WORKER_EXECUTION_ERROR',
          message: err?.message ? String(err.message) : 'Unknown worker error',
        },
      };
    }
  }

  return {
    handleMessage,
    getHydratedDateKey: () => hydratedDateKey,
  };
}
