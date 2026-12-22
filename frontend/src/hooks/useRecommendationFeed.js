import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { recommendationEngine } from '../recommendation/index.js';
import {
  getRecStorage,
  getPlatform,
  recordLibraryFeedback,
} from '../recommendation/runtime.js';
import { getTimeBucket } from '../recommendation/normalize.js';
import { getEffectiveMood } from '../recommendation/moodState.js';
import {
  VISIBLE_MADE_FOR_YOU_COUNT,
  RECOMMENDATION_FETCH_LIMIT,
  splitMadeForYouPool,
  applyOptimisticFeedback,
  createImpressionTracker,
} from '../recommendation/uiHelpers.js';
import { useUiStore } from '../store/useUiStore.js';
import { useLibraryStore } from '../store/useLibraryStore.js';

const RECS_REFRESH_EVENT = 'superculture:recs-refresh';

// Module-scoped tracker for the singleton engine so route switches between
// Recommendations and other pages never re-log identical impression batches.
const defaultImpressionTracker = createImpressionTracker({
  recordImpressions: (batch) => recommendationEngine.recordImpressions(batch),
  getPlatformFn: getPlatform,
});

/**
 * Broadcasts a global refresh signal so any mounted recommendation shelves
 * re-query the worker after Settings imports/clears data, edits seed artists,
 * or toggles MusicBrainz / daily comparison flags.
 */
export function notifyRecommendationFeedRefresh({ forceNetwork = false } = {}) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(RECS_REFRESH_EVENT, {
        detail: { forceNetwork: Boolean(forceNetwork) },
      })
    );
  }
}

/**
 * Central recommendation feed hook shared across Desktop Web and Standalone Android.
 * Handles engine initialization, debounced library sync, 12+23 reserve-pool instant backfill,
 * deduplicated impression logging, and optimistic feedback persistence.
 */
export function useRecommendationFeed({
  engine = recommendationEngine,
  storage = null,
} = {}) {
  const moodState = useUiStore((s) => s.moodState);
  const featuresVersion = useUiStore((s) => s.featuresVersion);
  const likedSongs = useLibraryStore((s) => s.likedSongs);
  const playlists = useLibraryStore((s) => s.playlists);

  const effectiveMood = getEffectiveMood(moodState);

  const [feedEpoch, setFeedEpoch] = useState(0);
  const [visibleMadeForYou, setVisibleMadeForYou] = useState([]);
  const [reservePool, setReservePool] = useState([]);
  const [becauseYouLiked, setBecauseYouLiked] = useState([]);
  const [clusterMixes, setClusterMixes] = useState([]);
  const [mixDiagnostics, setMixDiagnostics] = useState(null);
  const [mixesLoading, setMixesLoading] = useState(false);
  const [extendingMixId, setExtendingMixId] = useState(null);
  const [budgetExhausted, setBudgetExhausted] = useState(false);
  const [upvotedKeys, setUpvotedKeys] = useState(() => new Set());
  const [profileSummary, setProfileSummary] = useState(null);
  const [diagnostics, setDiagnostics] = useState(null);
  const [variant, setVariant] = useState('mood_blended');
  const [seedArtists, setSeedArtistsState] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState(null);

  const forceNextRefreshRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);
  const requestIdRef = useRef(0);

  const playlistTracks = useMemo(() => {
    if (!Array.isArray(playlists)) return [];
    return playlists
      .filter((p) => !p?.isGeneratedMix)
      .flatMap((p) => (Array.isArray(p?.tracks) ? p.tracks : []));
  }, [playlists]);

  const [impressionTracker] = useState(() =>
    engine === recommendationEngine
      ? defaultImpressionTracker
      : createImpressionTracker({
          recordImpressions: (batch) => engine.recordImpressions(batch),
          getPlatformFn: getPlatform,
        })
  );
  const impressionTrackerRef = useRef(impressionTracker);

  // 1. Engine hydration & debounced library snapshot sync
  useEffect(() => {
    const timer = setTimeout(() => {
      engine
        .initEngine({
          likedTracks: Array.isArray(likedSongs) ? likedSongs : [],
          playlistTracks,
        })
        .then(() =>
          engine.syncLibrarySnapshot({
            likedTracks: Array.isArray(likedSongs) ? likedSongs : [],
            playlistTracks,
          })
        )
        .catch(() => {});
    }, 180);

    return () => clearTimeout(timer);
  }, [engine, likedSongs, playlistTracks]);

  // 2. Fetch recommendations whenever mood or feedEpoch changes
  const fetchRecommendations = useCallback(
    async ({ epoch, forceRefresh = false } = {}) => {
      const reqId = ++requestIdRef.current;
      const isInitial = !hasLoadedOnceRef.current;
      if (isInitial) {
        setLoading(true);
      } else {
        setIsRefreshing(true);
      }
      setError(null);

      const isOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;

      try {
        const activeStorage = storage || getRecStorage();
        const savedSeeds = await activeStorage
          .getMeta('seedArtists', [])
          .catch(() => []);
        if (reqId !== requestIdRef.current) return;
        setSeedArtistsState(Array.isArray(savedSeeds) ? savedSeeds : []);

        const res = await engine.getRecommendations({
          activeMood: effectiveMood,
          activeTimeBucket: getTimeBucket(Date.now()),
          feedEpoch: epoch,
          limit: RECOMMENDATION_FETCH_LIMIT,
          likedTracks: Array.isArray(likedSongs) ? likedSongs : [],
          forceRefresh,
          isOffline,
        });
        if (reqId !== requestIdRef.current) return;

        const split = splitMadeForYouPool(
          res?.madeForYou || [],
          VISIBLE_MADE_FOR_YOU_COUNT
        );

        setVisibleMadeForYou(split.visibleMadeForYou);
        setReservePool(split.reservePool);
        setBecauseYouLiked(
          Array.isArray(res?.becauseYouLiked) ? res.becauseYouLiked : []
        );
        setProfileSummary(res?.profileSummary || null);
        setDiagnostics(res?.diagnostics || null);
        setVariant(res?.variant || 'mood_blended');
        hasLoadedOnceRef.current = true;
      } catch (err) {
        if (reqId === requestIdRef.current) {
          setError(err?.message || 'Unable to load recommendations');
        }
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setIsRefreshing(false);
        }
      }

      if (reqId !== requestIdRef.current) return;

      if (typeof engine.getClusterMixes === 'function') {
        setMixesLoading(true);
        try {
          const mixRes = await engine.getClusterMixes({
            activeMood: effectiveMood,
            activeTimeBucket: getTimeBucket(Date.now()),
            feedEpoch: epoch,
            tracksPerMix: 40,
            forceRefresh,
            isOffline,
          });
          if (reqId !== requestIdRef.current) return;
          setClusterMixes(
            Array.isArray(mixRes?.clusterMixes) ? mixRes.clusterMixes : []
          );
          setMixDiagnostics(mixRes?.diagnostics || null);
          setBudgetExhausted(Boolean(mixRes?.budgetExhausted));
        } catch {
          // Keep existing mixes cleanly if cluster refresh fails
        } finally {
          if (reqId === requestIdRef.current) {
            setMixesLoading(false);
          }
        }
      }
    },
    [effectiveMood, engine, likedSongs, storage]
  );

  useEffect(() => {
    let cancelled = false;
    const shouldForce = forceNextRefreshRef.current;
    forceNextRefreshRef.current = false;

    (async () => {
      if (cancelled) return;
      await fetchRecommendations({
        epoch: feedEpoch,
        forceRefresh: shouldForce,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [feedEpoch, effectiveMood, featuresVersion, likedSongs.length, playlists.length, fetchRecommendations]);

  // Listen for cross-screen Settings / modal invalidation events
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleExternalRefresh = (evt) => {
      forceNextRefreshRef.current = Boolean(evt?.detail?.forceNetwork);
      setFeedEpoch((n) => n + 1);
    };
    window.addEventListener(RECS_REFRESH_EVENT, handleExternalRefresh);
    return () =>
      window.removeEventListener(RECS_REFRESH_EVENT, handleExternalRefresh);
  }, []);

  const refreshFeed = useCallback(({ forceRefresh = false } = {}) => {
    forceNextRefreshRef.current = Boolean(forceRefresh);
    setFeedEpoch((n) => n + 1);
  }, []);

  // 3. Deduplicated impression logging
  const logShelfImpression = useCallback(
    (shelfId, items) => {
      if (!impressionTrackerRef.current) return Promise.resolve({ logged: false });
      return impressionTrackerRef.current
        .logShelfImpression({
          shelfId,
          items,
          mood: effectiveMood,
          variant,
          feedEpoch,
        })
        .catch(() => ({ logged: false }));
    },
    [effectiveMood, variant, feedEpoch]
  );

  // 4. Optimistic feedback actions with instant reserve-pool backfill
  const submitFeedback = useCallback(
    async (track, action) => {
      if (!track || !action) return;

      // Apply optimistic UI transition immediately
      const next = applyOptimisticFeedback(
        {
          visibleMadeForYou,
          reservePool,
          becauseYouLiked,
          upvotedKeys,
        },
        {
          track,
          action,
          visibleCount: VISIBLE_MADE_FOR_YOU_COUNT,
        }
      );

      setVisibleMadeForYou(next.visibleMadeForYou);
      setReservePool(next.reservePool);
      setBecauseYouLiked(next.becauseYouLiked);
      setUpvotedKeys(next.upvotedKeys);

      // Keep open/loaded cluster mixes consistent with explicit negative feedback
      if (
        action === 'thumbs_down' ||
        action === 'wrong_mood' ||
        action === 'hide_track' ||
        action === 'hide_artist'
      ) {
        const targetVid = String(track.videoId || track.id || '').trim();
        const targetKey = String(track.songKey || '').trim();
        const targetArtist = String(track.canonicalArtist || '').trim().toLowerCase();
        setClusterMixes((prevMixes) =>
          prevMixes.map((mix) => {
            const filteredItems = (Array.isArray(mix?.items) ? mix.items : []).filter(
              (item) => {
                if (!item) return false;
                if (action === 'hide_artist' && targetArtist) {
                  return String(item.canonicalArtist || '').trim().toLowerCase() !== targetArtist;
                }
                if (targetVid && String(item.videoId || item.id || '') === targetVid) {
                  return false;
                }
                if (targetKey && String(item.songKey || '') === targetKey) {
                  return false;
                }
                return true;
              }
            );
            return {
              ...mix,
              items: filteredItems,
              trackCount: filteredItems.length,
            };
          })
        );
      }

      try {
        await recordLibraryFeedback({
          track,
          action,
          origin: 'rec_shelf',
        });
      } catch (err) {
        console.warn('[useRecommendationFeed] Feedback persistence warning:', err);
      }
    },
    [visibleMadeForYou, reservePool, becauseYouLiked, upvotedKeys]
  );

  const extendMix = useCallback(
    async (mixId, count = 15) => {
      if (!mixId || typeof engine.extendClusterMix !== 'function') {
        return { addedCount: 0, budgetExhausted: false };
      }
      const targetMix = clusterMixes.find((m) => m.id === mixId);
      if (!targetMix) {
        return { addedCount: 0, budgetExhausted };
      }

      setExtendingMixId(mixId);
      try {
        const isOffline =
          typeof navigator !== 'undefined' && navigator.onLine === false;
        const res = await engine.extendClusterMix({
          mix: targetMix,
          count,
          activeMood: effectiveMood,
          isOffline,
        });

        const addedTracks = Array.isArray(res?.tracks) ? res.tracks : [];
        const newExpandedKeys = Array.isArray(res?.expandedSeedSongKeys)
          ? res.expandedSeedSongKeys
          : [];

        setBudgetExhausted(Boolean(res?.budgetExhausted));
        if (res?.diagnostics) {
          setMixDiagnostics(res.diagnostics);
        }

        if (addedTracks.length > 0 || newExpandedKeys.length > 0) {
          setClusterMixes((prev) =>
            prev.map((m) => {
              if (m.id !== mixId) return m;
              const existingItems = Array.isArray(m.items) ? m.items : [];
              const seenVids = new Set(
                existingItems.map((it) => String(it?.videoId || '')).filter(Boolean)
              );
              const seenKeys = new Set(
                existingItems.map((it) => String(it?.songKey || '')).filter(Boolean)
              );
              const merged = [...existingItems];
              for (const t of addedTracks) {
                const vid = String(t?.videoId || '');
                const sk = String(t?.songKey || '');
                if ((vid && seenVids.has(vid)) || (sk && seenKeys.has(sk))) continue;
                if (vid) seenVids.add(vid);
                if (sk) seenKeys.add(sk);
                merged.push(t);
              }
              return {
                ...m,
                items: merged,
                trackCount: merged.length,
                expandedSeedSongKeys: Array.from(
                  new Set([
                    ...(Array.isArray(m.expandedSeedSongKeys)
                      ? m.expandedSeedSongKeys
                      : []),
                    ...newExpandedKeys,
                  ])
                ),
              };
            })
          );
        }

        return {
          addedCount: addedTracks.length,
          budgetExhausted: Boolean(res?.budgetExhausted),
        };
      } finally {
        setExtendingMixId(null);
      }
    },
    [clusterMixes, budgetExhausted, effectiveMood, engine]
  );

  const saveSeedArtists = useCallback(
    async (artists) => {
      const saved = await engine.setSeedArtists(artists);
      setSeedArtistsState(saved);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        notifyRecommendationFeedRefresh({ forceNetwork: false });
      } else {
        forceNextRefreshRef.current = false;
        setFeedEpoch((n) => n + 1);
      }
      return saved;
    },
    [engine]
  );

  return {
    effectiveMood,
    variant,
    feedEpoch,
    visibleMadeForYou,
    reservePool,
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
  };
}

export default useRecommendationFeed;
