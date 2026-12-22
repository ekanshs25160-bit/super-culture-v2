/* eslint-disable react-refresh/only-export-components */
import { createContext, useEffect, useState, useRef, useCallback, useMemo } from 'react';
import playbackPersistence from '../services/playbackPersistence';
import { apiClient } from '../services/api';
import { useUiStore } from '../store/useUiStore';
import { useLibraryStore } from '../store/useLibraryStore';
import { prepareTrackSelection, parsePlayTrackArgs } from '../engine/trackTransitionSync';
import {
  shuffleTracksWithArtistSpacing,
  interleaveMagicShuffleTracks,
  stripMagicShuffleTracks,
} from '../engine/shuffle';
import {
  initRecommendationRuntime,
  getRecStorage,
  getTelemetry,
  recordLibraryFeedback,
} from '../recommendation/runtime';
import { buildSongKey } from '../recommendation/normalize';
import { recommendationEngine } from '../recommendation/index';
import {
  createAutoplayCoordinator,
  toPlayableTrack,
} from '../recommendation/uiHelpers';

export const AudioProgressContext = createContext({
  currentTime: 0,
  progress: 0,
  duration: 0,
});

export const AudioContext = createContext({
  currentTrack: null,
  currentTrackIndex: 0,
  queue: [],
  isPlaying: false,
  duration: 0,
  volume: 0.74,
  isShuffle: false,
  isMagicShuffle: false,
  isMagicShuffleLoading: false,
  isRepeat: false,
  repeatMode: 'off',
  autoplayRecsEnabled: true,
  isEmptyPlayer: false,
  toastMessage: null,
  isLiked: true,
  isAiDjActive: false,
  privacyMode: 'public',
  activeMood: { index: 0, name: 'Energetic' },
  unlock: () => {},
  playSelectedTrack: () => {},
  playTrack: () => {},
  addToQueue: () => {},
  setAutoplayRecsEnabled: () => {},
  skipTrack: () => {},
  togglePlay: () => {},
  skipNext: () => {},
  skipPrev: () => {},
  skipPrevious: () => {},
  seekTo: () => {},
  setVolumeLevel: () => {},
  toggleShuffle: () => {},
  toggleMagicShuffle: () => {},
  removeMagicShuffleTrack: () => {},
  toggleRepeat: () => {},
  toggleEmptyPlayer: () => {},
  toggleLikeTrack: () => {},
  toggleAiDj: () => {},
  setPrivacyMode: () => {},
  setMood: () => {},
  showToast: () => {},
  setPlayerRef: () => {},
  setPlayerReady: () => {},
  setIsPlaying: () => {},
});

export const AudioProvider = ({ children }) => {
  const initialState = playbackPersistence.load();

  // Initial state strictly defaults to empty queue and null track
  const defaultTrack = initialState.currentTrack || null;
  const defaultQueue = Array.isArray(initialState.queue) ? initialState.queue : [];

  const [currentTrack, setCurrentTrack] = useState(defaultTrack);
  const [currentTrackIndex, setCurrentTrackIndex] = useState(() => {
    if (!defaultTrack || defaultQueue.length === 0) return 0;
    const idx = defaultQueue.findIndex(
      (t) => (defaultTrack?.videoId && t.videoId === defaultTrack.videoId) || t.id === defaultTrack?.id
    );
    return idx !== -1 ? idx : 0;
  });
  const [queue, setQueue] = useState(defaultQueue);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(initialState.currentTime || 0);
  const [duration, setDuration] = useState(defaultTrack?.seconds || 0);
  const [volume, setVolume] = useState(typeof initialState.volume === 'number' ? initialState.volume : 0.74);
  const [isShuffle, setIsShuffle] = useState(Boolean(initialState.isShuffle || initialState.isMagicShuffle));
  const [isMagicShuffle, setIsMagicShuffle] = useState(Boolean(initialState.isMagicShuffle));
  const [isMagicShuffleLoading, setIsMagicShuffleLoading] = useState(false);
  const magicShuffleSeqRef = useRef(0);
  const initialRepeatMode = initialState.repeatMode || (initialState.isRepeat ? 'all' : 'off');
  const [repeatMode, setRepeatMode] = useState(initialRepeatMode);
  const [isRepeat, setIsRepeat] = useState(initialRepeatMode !== 'off');
  const [autoplayRecsEnabled, setAutoplayRecsEnabledState] = useState(true);
  const [isEmptyPlayer, setIsEmptyPlayer] = useState(!defaultTrack);
  const initialOriginalQueue =
    Array.isArray(initialState.originalQueue) && initialState.originalQueue.length > 0
      ? stripMagicShuffleTracks(initialState.originalQueue)
      : stripMagicShuffleTracks(defaultQueue);
  const [originalQueue, setOriginalQueue] = useState(initialOriginalQueue);
  const originalQueueRef = useRef(initialOriginalQueue);
  const uiMoodState = useUiStore((s) => s.moodState);

  // App-level interactive state
  const [isLiked, setIsLiked] = useState(true);
  const [isAiDjActive, setIsAiDjActive] = useState(false);
  const [privacyMode, setPrivacyModeState] = useState('public');
  const [activeMood, setActiveMood] = useState({ index: 0, name: 'Energetic' });
  const [toastMessage, setToastMessage] = useState(null);

  const [isPlayerReady, setIsPlayerReady] = useState(false);
  const [playerEpoch, setPlayerEpoch] = useState(0);
  const playerRef = useRef(null);
  // Next track chosen ahead of time (needed so shuffle skips land on the pre-resolved URL)
  const plannedNextRef = useRef({ fromVideoId: null, track: null });
  const [autoplayCoordinator] = useState(() =>
    createAutoplayCoordinator({
      engine: recommendationEngine,
      getEffectiveMoodFn: () => useUiStore.getState().getEffectiveMood(),
    })
  );
  const autoplayCoordinatorRef = useRef(autoplayCoordinator);
  useEffect(() => {
    autoplayCoordinator.setPreloadStreamFn((videoId) => {
      const player = playerRef.current;
      if (videoId && player && typeof player.preloadNextStreamUrl === 'function') {
        player.preloadNextStreamUrl(videoId);
      }
    });
  }, [autoplayCoordinator]);
  const progressIntervalRef = useRef(null);
  const toastTimeoutRef = useRef(null);

  // Ref to always access latest state in callbacks without re-attaching listeners
  const stateRef = useRef({
    currentTrack,
    currentTrackIndex,
    queue,
    originalQueue,
    isShuffle,
    isMagicShuffle,
    isRepeat,
    repeatMode,
    autoplayRecsEnabled,
    isPlaying,
    volume,
    currentTime,
    isEmptyPlayer,
  });

  useEffect(() => {
    stateRef.current = {
      currentTrack,
      currentTrackIndex,
      queue,
      originalQueue,
      isShuffle,
      isMagicShuffle,
      isRepeat,
      repeatMode,
      autoplayRecsEnabled,
      isPlaying,
      volume,
      currentTime,
      isEmptyPlayer,
    };
  }, [currentTrack, currentTrackIndex, queue, originalQueue, isShuffle, isMagicShuffle, isRepeat, repeatMode, autoplayRecsEnabled, isPlaying, volume, currentTime, isEmptyPlayer]);

  // Sync to body paused-eq class
  useEffect(() => {
    if (isPlaying) {
      document.body.classList.remove('paused-eq');
    } else {
      document.body.classList.add('paused-eq');
    }
  }, [isPlaying]);

  // Persist full state to localStorage only on actual state changes, pause, visibilitychange (hidden), pagehide, and beforeunload.
  // Never serialize the full queue on a 5-second interval.
  useEffect(() => {
    playbackPersistence.save({
      currentTrack,
      queue,
      originalQueue,
      volume,
      currentTime: stateRef.current.currentTime,
      isShuffle,
      isMagicShuffle,
      isRepeat,
      repeatMode,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack, queue, originalQueue, volume, isPlaying, isShuffle, isMagicShuffle, isRepeat, repeatMode]);

  // Lightweight 30-second position-only persistence while visible + pagehide / visibilitychange listeners
  useEffect(() => {
    const saveCurrentPlaybackState = () => {
      const cur = stateRef.current;
      playbackPersistence.save({
        currentTrack: cur.currentTrack,
        queue: cur.queue,
        originalQueue: cur.originalQueue,
        volume: cur.volume,
        currentTime: cur.currentTime,
        isShuffle: cur.isShuffle,
        isMagicShuffle: cur.isMagicShuffle,
        isRepeat: cur.isRepeat,
        repeatMode: cur.repeatMode,
      });
    };

    const posInterval = setInterval(() => {
      if (stateRef.current.isPlaying && document.visibilityState === 'visible') {
        playbackPersistence.savePosition(stateRef.current.currentTime);
      }
    }, 30000);

    const handlePageHide = () => {
      saveCurrentPlaybackState();
      getTelemetry().onPageHide();
    };

    const handleVisibilityChange = () => {
      const isHidden = document.visibilityState === 'hidden';
      document.body.classList.toggle('app-hidden', isHidden);
      getTelemetry().onVisibilityChange(isHidden);
      if (isHidden) {
        saveCurrentPlaybackState();
      }
    };

    // Sync initial class
    document.body.classList.toggle('app-hidden', document.visibilityState === 'hidden');

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(posInterval);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.body.classList.remove('app-hidden');
      saveCurrentPlaybackState();
    };
  }, []);

  // Initialize recommendation storage, Android mirror reconciliation, mood hydration, worker hydration & idle compaction
  useEffect(() => {
    initRecommendationRuntime()
      .then(async (persistedMoodState) => {
        if (persistedMoodState) {
          useUiStore.getState().hydrateMoodState(persistedMoodState);
        }
        const savedAutoplay = await getRecStorage()
          .getMeta('autoplayRecsEnabled', true)
          .catch(() => true);
        const boolAutoplay =
          typeof savedAutoplay === 'boolean' ? savedAutoplay : true;
        setAutoplayRecsEnabledState(boolAutoplay);
        stateRef.current.autoplayRecsEnabled = boolAutoplay;

        const libState = useLibraryStore.getState();
        const playlistTracks = Array.isArray(libState.playlists)
          ? libState.playlists
              .filter((p) => !p?.isGeneratedMix)
              .flatMap((p) => (Array.isArray(p?.tracks) ? p.tracks : []))
          : [];
        return recommendationEngine.initEngine({
          likedTracks: Array.isArray(libState.likedSongs) ? libState.likedSongs : [],
          playlistTracks,
        });
      })
      .catch((err) => {
        console.warn('[AudioContext] Recommendation runtime init warning:', err);
      });
  }, []);

  const setAutoplayRecsEnabled = useCallback((enabled) => {
    const next = Boolean(enabled);
    setAutoplayRecsEnabledState(next);
    stateRef.current = {
      ...stateRef.current,
      autoplayRecsEnabled: next,
    };
    if (!next) {
      autoplayCoordinatorRef.current?.clearPending();
    }
    getRecStorage()
      .setMeta('autoplayRecsEnabled', next)
      .catch(() => {});
  }, []);

  // Invalidate any pre-fetched autoplay track whenever active mood changes
  useEffect(() => {
    autoplayCoordinatorRef.current?.clearPending();
  }, [uiMoodState?.mood, uiMoodState?.expiresAt]);

  // Toast Trigger
  const showToast = useCallback((msg) => {
    if (!msg) return;
    setToastMessage(msg.toUpperCase());
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    toastTimeoutRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 2600);
  }, []);

  // Set Player Ref from YouTubePlayer component
  const setPlayerRef = useCallback((player) => {
    if (playerRef.current !== player) {
      playerRef.current = player;
      setPlayerEpoch((n) => n + 1);
    } else {
      playerRef.current = player;
    }
  }, []);

  const setPlayerReady = useCallback(() => {
    setIsPlayerReady(true);
  }, []);

  // Synchronously unlock audio inside user gesture
  const unlock = useCallback(() => {
    if (playerRef.current && typeof playerRef.current.unlock === 'function') {
      playerRef.current.unlock();
    }
  }, []);

  // Play a track and dynamically replace or update queue (supports optional { origin } without breaking legacy callers)
  const playSelectedTrack = useCallback(async (track, customQueueOrOptions = null, maybeOptions = null) => {
    if (!track) return;

    const { customQueue, origin, forceShuffle, forceMagicShuffle } = parsePlayTrackArgs(customQueueOrOptions, maybeOptions);

    const previousTrackVideoId = stateRef.current.currentTrack?.videoId || null;
    const { shouldLoadOnPlayerRef, isSameTrack } = prepareTrackSelection({
      track,
      currentTrackVideoId: previousTrackVideoId,
      playerRef,
      uiStore: useUiStore,
    });

    // Synchronously unlock audio on the native player inside user gesture BEFORE any await!
    if (playerRef.current && typeof playerRef.current.unlock === 'function') {
      playerRef.current.unlock();
    }

    if (isEmptyPlayer) {
      setIsEmptyPlayer(false);
    }

    let activeTrack = track;
    if (track.isPendingResolution || (track.videoId && String(track.videoId).startsWith('csv-'))) {
      try {
        const query = `${track.title} ${track.artist}`.trim();
        const searchRes = await apiClient.music.search(query, 1);
        const rawTracks = Array.isArray(searchRes?.tracks)
          ? searchRes.tracks
          : Array.isArray(searchRes?.data)
          ? searchRes.data
          : Array.isArray(searchRes?.data?.tracks)
          ? searchRes.data.tracks
          : Array.isArray(searchRes)
          ? searchRes
          : [];

        if (rawTracks.length > 0 && (rawTracks[0].videoId || rawTracks[0].id)) {
          const match = rawTracks[0];
          const realVid = match.videoId || match.id;
          activeTrack = {
            ...track,
            videoId: realVid,
            id: realVid,
            cover: match.thumbnailUrl || match.cover || track.cover,
            thumbnailUrl: match.thumbnailUrl || match.cover || track.thumbnailUrl,
            isPendingResolution: false,
          };
        }
      } catch (err) {
        console.warn('[AudioContext] Dynamic track resolution failed:', err);
      }
    }

    let effectiveQueue;
    let effectiveIndex;
    const requestedMagicShuffle =
      typeof forceMagicShuffle === 'boolean'
        ? forceMagicShuffle
        : stateRef.current.isMagicShuffle;
    const requestedShuffle =
      typeof forceShuffle === 'boolean'
        ? (forceShuffle || requestedMagicShuffle)
        : (requestedMagicShuffle ? true : stateRef.current.isShuffle);

    if (typeof forceShuffle === 'boolean' || typeof forceMagicShuffle === 'boolean') {
      setIsShuffle(requestedShuffle);
      setIsMagicShuffle(requestedMagicShuffle);
      stateRef.current = {
        ...stateRef.current,
        isShuffle: requestedShuffle,
        isMagicShuffle: requestedMagicShuffle,
      };
    }

    if (customQueue && Array.isArray(customQueue) && customQueue.length > 0) {
      if (origin !== 'autoplay') {
        autoplayCoordinatorRef.current?.clearPending();
      }
      const cleanCustomQueue = stripMagicShuffleTracks(customQueue);
      const baseQueueToStore = cleanCustomQueue.length > 0 ? cleanCustomQueue : customQueue;
      setOriginalQueue(baseQueueToStore);
      originalQueueRef.current = baseQueueToStore;

      const foundIdx = baseQueueToStore.findIndex(
        (t) => (activeTrack.videoId && t.videoId === activeTrack.videoId) || t.id === activeTrack.id || (t.title === activeTrack.title && t.artist === activeTrack.artist)
      );
      const queueTrack = foundIdx !== -1 ? { ...baseQueueToStore[foundIdx], ...activeTrack } : activeTrack;

      if (requestedShuffle && baseQueueToStore.length > 1) {
        effectiveQueue = shuffleTracksWithArtistSpacing(
          foundIdx !== -1
            ? baseQueueToStore.map((t, idx) => (idx === foundIdx ? queueTrack : t))
            : [queueTrack, ...baseQueueToStore],
          { anchorTrack: queueTrack }
        );
        effectiveIndex = 0;
      } else {
        effectiveQueue = foundIdx !== -1
          ? baseQueueToStore.map((t, idx) => (idx === foundIdx ? queueTrack : t))
          : baseQueueToStore;
        effectiveIndex = foundIdx !== -1 ? foundIdx : 0;
      }
      setQueue(effectiveQueue);
      setCurrentTrackIndex(effectiveIndex);
      stateRef.current = {
        ...stateRef.current,
        originalQueue: baseQueueToStore,
      };
    } else {
      const currentQueue = stateRef.current.queue;
      const existsIndex = currentQueue.findIndex(
        (t) => (activeTrack.videoId && t.videoId === activeTrack.videoId) || t.id === activeTrack.id || (t.title === activeTrack.title && t.artist === activeTrack.artist)
      );
      if (existsIndex !== -1) {
        effectiveQueue = currentQueue.map((t, idx) => (idx === existsIndex ? { ...t, ...activeTrack } : t));
        effectiveIndex = existsIndex;
        setQueue(effectiveQueue);
        setCurrentTrackIndex(existsIndex);
      } else {
        const updatedQueue = [...currentQueue, activeTrack];
        effectiveQueue = updatedQueue;
        effectiveIndex = updatedQueue.length - 1;
        setQueue(updatedQueue);
        setCurrentTrackIndex(effectiveIndex);
        const updatedOriginal = [...(originalQueueRef.current || []), activeTrack];
        setOriginalQueue(updatedOriginal);
        originalQueueRef.current = updatedOriginal;
      }
    }

    // Update stateRef synchronously so locked-screen transitions never read stale React state
    stateRef.current = {
      ...stateRef.current,
      currentTrack: activeTrack,
      currentTrackIndex: effectiveIndex,
      queue: effectiveQueue,
      isPlaying: true,
    };
    autoplayCoordinatorRef.current?.recordSessionTrackStart(activeTrack);

    // Immediately kick off next-track stream preload in the background
    if (Array.isArray(effectiveQueue) && effectiveQueue.length > 1) {
      let nextCandidate = null;
      const curRepeat = stateRef.current.repeatMode;
      if (curRepeat === 'one') {
        nextCandidate = null;
      } else if (effectiveIndex < effectiveQueue.length - 1) {
        nextCandidate = effectiveQueue[effectiveIndex + 1];
      } else if (curRepeat === 'all') {
        nextCandidate = effectiveQueue[0];
      }

      if (
        nextCandidate?.videoId &&
        nextCandidate.videoId !== activeTrack.videoId &&
        playerRef.current &&
        typeof playerRef.current.preloadNextStreamUrl === 'function'
      ) {
        plannedNextRef.current = { fromVideoId: activeTrack.videoId, track: nextCandidate };
        playerRef.current.preloadNextStreamUrl(nextCandidate.videoId);
      } else {
        plannedNextRef.current = { fromVideoId: activeTrack.videoId, track: null };
      }
    }

    setCurrentTrack(activeTrack);
    if (!isSameTrack) {
      setCurrentTime(0);
    }
    if (activeTrack.seconds) {
      setDuration(activeTrack.seconds);
    }

    const telemetry = getTelemetry();
    const activeTelemetrySession = telemetry.getActiveSessionSnapshot();
    if (!isSameTrack || !activeTelemetrySession || activeTelemetrySession.flushed) {
      telemetry.startSession(activeTrack, { origin });
    }

    if (isSameTrack) {
      if (playerRef.current && typeof playerRef.current.playVideo === 'function') {
        try {
          await playerRef.current.playVideo();
        } catch (err) {
          console.warn('[AudioContext] Could not resume same track:', err);
        }
      }
    } else if (shouldLoadOnPlayerRef && playerRef.current && activeTrack.videoId) {
      try {
        await playerRef.current.loadVideoById({
          videoId: activeTrack.videoId,
          startSeconds: 0,
        });
      } catch (err) {
        console.warn('[AudioContext] Could not load video:', err);
      }
    }

    setIsPlaying(true);
    showToast(`Playing: ${activeTrack.title} — ${activeTrack.artist}`);

    try {
      const stored = localStorage.getItem('super_culture_playback_history');
      const hist = stored ? JSON.parse(stored) : [];
      const id = activeTrack.videoId || activeTrack.id;
      const historyItem = { ...activeTrack, playedAt: Date.now() };
      const filtered = Array.isArray(hist) ? hist.filter((t) => (t.videoId || t.id) !== id) : [];
      localStorage.setItem('super_culture_playback_history', JSON.stringify([historyItem, ...filtered].slice(0, 50)));
      window.dispatchEvent(new Event('super_culture_history_updated'));
    } catch (e) {
      console.warn('[AudioContext] Could not save history:', e);
    }
  }, [isEmptyPlayer, showToast]);

  const playTrack = playSelectedTrack;

  const addToQueue = useCallback((track) => {
    const playable = toPlayableTrack(track, { recOrigin: 'queue' });
    if (!playable) return;

    const curQueue = stateRef.current.queue || [];
    const curTrack = stateRef.current.currentTrack;

    if (!curTrack || curQueue.length === 0) {
      playSelectedTrack(playable, [playable], { origin: 'queue' });
      return;
    }

    const exists = curQueue.some(
      (t) => (playable.videoId && t.videoId === playable.videoId) || t.id === playable.id
    );
    if (exists) {
      showToast(`Already in queue: ${playable.title}`);
      return;
    }

    autoplayCoordinatorRef.current?.clearPending();
    const updatedQueue = [...curQueue, playable];
    const updatedOriginal = [...(originalQueueRef.current || []), playable];
    setQueue(updatedQueue);
    setOriginalQueue(updatedOriginal);
    originalQueueRef.current = updatedOriginal;
    stateRef.current = {
      ...stateRef.current,
      queue: updatedQueue,
    };
    showToast(`Added to queue: ${playable.title}`);
  }, [playSelectedTrack, showToast]);

  // Toggle master Play / Pause
  const togglePlay = useCallback(() => {
    // Synchronously unlock audio inside user gesture
    if (playerRef.current && typeof playerRef.current.unlock === 'function') {
      playerRef.current.unlock();
    }

    if (isEmptyPlayer) {
      setIsEmptyPlayer(false);
    }

    if (!currentTrack) {
      if (queue.length > 0) {
        playSelectedTrack(queue[0], queue, { origin: 'queue' });
      } else {
        showToast('No track selected • Pick a song to play');
      }
      return;
    }

    if (playerRef.current && typeof playerRef.current.getPlayerState === 'function') {
      try {
        const actualState = playerRef.current.getPlayerState();
        // If actually playing (1) or buffering (3), pause; if cued (5), paused (2), or unstarted (-1), play
        const isActuallyPlaying = actualState === 1 || actualState === 3;
        if (isActuallyPlaying) {
          playerRef.current.pauseVideo();
          setIsPlaying(false);
        } else {
          playerRef.current.playVideo();
          setIsPlaying(true);
        }
      } catch (e) {
        console.warn('[AudioContext] Error toggling play state:', e);
        setIsPlaying(!isPlaying);
      }
    } else {
      setIsPlaying(!isPlaying);
    }
  }, [isEmptyPlayer, currentTrack, queue, isPlaying, playSelectedTrack, showToast]);

  // Pre-resolve the next track's stream URL while the current one plays, so the ended -> play() hand-off
  // (and lock-screen "Next" or Autoplay on the final queue track) needs no network await.
  useEffect(() => {
    if (!currentTrack?.videoId || !Array.isArray(queue) || queue.length === 0) {
      plannedNextRef.current = { fromVideoId: null, track: null };
      autoplayCoordinatorRef.current?.clearPending();
      return;
    }
    const currentIndex = queue.findIndex(
      (t) => t.id === currentTrack.id || t.videoId === currentTrack.videoId
    );
    if (currentIndex === -1) return;

    let nextTrack = null;
    if (repeatMode === 'one') {
      nextTrack = null;
    } else if (currentIndex < queue.length - 1) {
      nextTrack = queue[currentIndex + 1];
    } else if (repeatMode === 'all') {
      nextTrack = queue[0];
    }

    if (nextTrack?.videoId) {
      autoplayCoordinatorRef.current?.clearPending();
      plannedNextRef.current = { fromVideoId: currentTrack.videoId, track: nextTrack };
      const player = playerRef.current;
      if (player && typeof player.preloadNextStreamUrl === 'function') {
        player.preloadNextStreamUrl(nextTrack.videoId);
      }
      return;
    }

    plannedNextRef.current = { fromVideoId: currentTrack.videoId, track: null };

    // Last track in queue with repeatMode === 'off': pre-fetch & stream-preload Autoplay candidate
    if (
      currentIndex === queue.length - 1 &&
      repeatMode === 'off' &&
      autoplayRecsEnabled
    ) {
      const likedTracks = useLibraryStore.getState().likedSongs || [];
      autoplayCoordinatorRef.current
        ?.maybePrefetchForQueue({
          currentTrack,
          queue,
          repeatMode,
          autoplayRecsEnabled,
          likedTracks,
        })
        .then((candidate) => {
          if (
            candidate?.videoId &&
            stateRef.current.currentTrack?.videoId === currentTrack.videoId &&
            stateRef.current.repeatMode === 'off' &&
            stateRef.current.autoplayRecsEnabled
          ) {
            plannedNextRef.current = {
              fromVideoId: currentTrack.videoId,
              track: candidate,
            };
          }
        })
        .catch(() => {});
    } else {
      autoplayCoordinatorRef.current?.clearPending();
    }
  }, [
    currentTrack,
    currentTrackIndex,
    queue,
    isShuffle,
    repeatMode,
    autoplayRecsEnabled,
    uiMoodState?.mood,
    isPlaying,
    isPlayerReady,
    playerEpoch,
  ]);

  // Handle track reaching its end naturally
  const handleTrackEnded = useCallback(() => {
    const { queue: currentQueue, currentTrack: activeTrack, repeatMode: curRepeat } = stateRef.current;
    if (!currentQueue || currentQueue.length === 0) return;

    // 1. Repeat ONE: loop current track immediately
    if (curRepeat === 'one') {
      getTelemetry().onLoop();
      if (playerRef.current) {
        if (typeof playerRef.current.seekTo === 'function') {
          playerRef.current.seekTo(0);
        }
        if (typeof playerRef.current.playVideo === 'function') {
          playerRef.current.playVideo();
        }
      }
      return;
    }

    // Flush finished track with endedNaturally: true before loading next track or halting
    getTelemetry().flush({ endedNaturally: true });

    const currentIndex = currentQueue.findIndex(
      (t) => t.id === activeTrack?.id || (activeTrack?.videoId && t.videoId === activeTrack.videoId)
    );
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;

    // 2. Queue advance
    if (baseIndex < currentQueue.length - 1) {
      const nextTrack = currentQueue[baseIndex + 1];
      const nextOrigin = nextTrack?._recOrigin || 'queue';
      playSelectedTrack(nextTrack, currentQueue, { origin: nextOrigin });
    } else if (curRepeat === 'all') {
      // 3. Repeat ALL: wrap to start
      const nextTrack = currentQueue[0];
      const nextOrigin = nextTrack?._recOrigin || 'queue';
      playSelectedTrack(nextTrack, currentQueue, { origin: nextOrigin });
    } else if (stateRef.current.autoplayRecsEnabled) {
      // 4. Repeat OFF + Autoplay ON: synchronously advance to preloaded recommendation (Android lock-screen safe)
      const outcome = autoplayCoordinatorRef.current.consumeOnQueueEnd({
        repeatMode: curRepeat,
        autoplayRecsEnabled: stateRef.current.autoplayRecsEnabled,
        likedTracks: useLibraryStore.getState().likedSongs || [],
      });

      if (outcome.action === 'play_sync' && outcome.track) {
        const nextQueue = [...currentQueue, outcome.track];
        playSelectedTrack(outcome.track, nextQueue, { origin: 'autoplay' });
      } else if (outcome.action === 'play_async' && outcome.promise) {
        outcome.promise
          .then((resolvedTrack) => {
            if (
              resolvedTrack &&
              stateRef.current.autoplayRecsEnabled &&
              stateRef.current.repeatMode === 'off'
            ) {
              const latestQueue = [
                ...(stateRef.current.queue || []),
                resolvedTrack,
              ];
              playSelectedTrack(resolvedTrack, latestQueue, {
                origin: 'autoplay',
              });
            } else {
              setIsPlaying(false);
            }
          })
          .catch(() => {
            setIsPlaying(false);
          });
      } else {
        setIsPlaying(false);
      }
    } else {
      // 5. Repeat OFF + Autoplay OFF: reached end of playlist, halt
      setIsPlaying(false);
    }
  }, [playSelectedTrack]);

  // Skip track forward or backward with direction (+1 or -1)
  const skipTrack = useCallback((direction = 1) => {
    if (isEmptyPlayer) {
      setIsEmptyPlayer(false);
    }

    const { queue: currentQueue, currentTrack: activeTrack } = stateRef.current;
    if (!currentQueue || currentQueue.length === 0) return;

    const currentIndex = currentQueue.findIndex(
      (t) => t.id === activeTrack?.id || (activeTrack?.videoId && t.videoId === activeTrack.videoId)
    );
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;

    let nextIndex;
    if (direction === 1) {
      nextIndex = (baseIndex + 1) % currentQueue.length;
    } else {
      nextIndex = (baseIndex - 1 + currentQueue.length) % currentQueue.length;
    }

    const nextTrack = currentQueue[nextIndex];
    if (nextTrack) {
      const nextOrigin = nextTrack?._recOrigin || 'queue';
      playSelectedTrack(nextTrack, currentQueue, { origin: nextOrigin });
      showToast(`Now Playing: ${nextTrack.title}`);
    }
  }, [isEmptyPlayer, playSelectedTrack, showToast]);

  // Skip to next track
  const skipNext = useCallback(() => skipTrack(1), [skipTrack]);

  // Skip to previous track
  const skipPrev = useCallback(() => skipTrack(-1), [skipTrack]);

  // Seek playback to specific timestamp in seconds
  const seekTo = useCallback((seconds) => {
    if (isEmptyPlayer) return;
    const target = Math.max(0, Math.min(seconds, duration || 252));
    setCurrentTime(target);
    playbackPersistence.savePosition(target);

    if (playerRef.current && typeof playerRef.current.seekTo === 'function') {
      try {
        playerRef.current.seekTo(target, true);
      } catch (err) {
        console.warn('[AudioContext] seekTo error:', err);
      }
    }
  }, [isEmptyPlayer, duration]);

  // Volume control (accepts percentage 0-100 or fraction 0-1)
  const setVolumeLevel = useCallback((val) => {
    const fraction = val > 1 ? val / 100 : val;
    const clamped = Math.max(0, Math.min(1, fraction));
    setVolume(clamped);

    if (playerRef.current && typeof playerRef.current.setVolume === 'function') {
      try {
        playerRef.current.setVolume(Math.round(clamped * 100));
      } catch (err) {
        console.warn('[AudioContext] setVolume error:', err);
      }
    }
    showToast(`Output Volume: ${Math.round(clamped * 100)}%`);
  }, [showToast]);

  const toggleShuffle = useCallback(() => {
    const prevShuffle = stateRef.current.isShuffle;
    const prevMagic = stateRef.current.isMagicShuffle;
    const willBeShuffle = !prevShuffle;
    const curQueue = stateRef.current.queue || [];
    const curTrack = stateRef.current.currentTrack;

    const preloadAtIndex = (q, idx) => {
      const next = q[idx + 1];
      if (next?.videoId && next.videoId !== curTrack?.videoId) {
        playerRef.current?.preloadNextStreamUrl?.(next.videoId);
      }
    };

    if (willBeShuffle) {
      const cleanOriginal = stripMagicShuffleTracks(
        originalQueueRef.current?.length ? originalQueueRef.current : curQueue
      );
      setOriginalQueue(cleanOriginal);
      originalQueueRef.current = cleanOriginal;

      if (cleanOriginal.length > 1) {
        const shuffled = shuffleTracksWithArtistSpacing(cleanOriginal, {
          anchorTrack: curTrack,
        });
        setQueue(shuffled);
        setCurrentTrackIndex(0);
        setIsShuffle(true);
        stateRef.current = {
          ...stateRef.current,
          queue: shuffled,
          originalQueue: cleanOriginal,
          currentTrackIndex: 0,
          isShuffle: true,
        };
        preloadAtIndex(shuffled, 0);
      } else {
        setIsShuffle(true);
        stateRef.current = {
          ...stateRef.current,
          isShuffle: true,
        };
      }
      showToast('Shuffle Queue Enabled');
    } else {
      // Turning regular shuffle OFF also disables Magic Shuffle and strips injected tracks
      magicShuffleSeqRef.current += 1;
      setIsMagicShuffleLoading(false);
      if (prevMagic) {
        setIsMagicShuffle(false);
      }
      const restored = stripMagicShuffleTracks(
        originalQueueRef.current?.length ? originalQueueRef.current : curQueue
      );
      setQueue(restored);

      let restoredIndex = 0;
      if (curTrack) {
        const found = restored.findIndex(
          (t) => (curTrack.videoId && t.videoId === curTrack.videoId) || t.id === curTrack.id
        );
        if (found !== -1) restoredIndex = found;
      }
      setCurrentTrackIndex(restoredIndex);
      setIsShuffle(false);
      stateRef.current = {
        ...stateRef.current,
        queue: restored,
        originalQueue: restored,
        currentTrackIndex: restoredIndex,
        isShuffle: false,
        isMagicShuffle: false,
      };
      preloadAtIndex(restored, restoredIndex);
      showToast(prevMagic ? 'Shuffle & Magic Shuffle Disabled' : 'Shuffle Queue Disabled');
    }
  }, [showToast]);

  const enrichQueueWithMagicShuffle = useCallback(async (baseShuffled, curTrack) => {
    const seq = magicShuffleSeqRef.current + 1;
    magicShuffleSeqRef.current = seq;
    setIsMagicShuffleLoading(true);

    try {
      const cleanBase = stripMagicShuffleTracks(baseShuffled);
      const seedCandidates = curTrack
        ? [curTrack, ...cleanBase.filter((t) => (t.videoId || t.id) !== (curTrack.videoId || curTrack.id))]
        : cleanBase;
      const excludeVideoIds = cleanBase.map((t) => t.videoId || t.id).filter(Boolean);
      const excludeSongKeys = cleanBase.map((t) => t.songKey || buildSongKey(t)?.songKey).filter(Boolean);
      const activeMoodSlug = useUiStore.getState().getEffectiveMood();

      const discoveries = await recommendationEngine.getMagicShuffleCandidates({
        seedTracks: seedCandidates.slice(0, 8),
        excludeVideoIds,
        excludeSongKeys,
        activeMood: activeMoodSlug,
        limit: 8,
        isOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
      });

      // Ignore if Magic Shuffle was toggled off or superseded by another call
      if (magicShuffleSeqRef.current !== seq || !stateRef.current.isMagicShuffle) {
        return;
      }

      if (!Array.isArray(discoveries) || discoveries.length === 0) {
        showToast('Magic Shuffle active • No extra discoveries available yet');
        return;
      }

      const activeVid = stateRef.current.currentTrack?.videoId || stateRef.current.currentTrack?.id;
      const startIndex = Math.max(
        0,
        cleanBase.findIndex((t) => (t.videoId || t.id) === activeVid)
      );

      const interleaved = interleaveMagicShuffleTracks(cleanBase, discoveries, {
        interval: 5,
        startIndex,
      });

      const nextActiveIdx = Math.max(
        0,
        interleaved.findIndex((t) => (t.videoId || t.id) === activeVid)
      );

      setQueue(interleaved);
      setCurrentTrackIndex(nextActiveIdx);
      stateRef.current = {
        ...stateRef.current,
        queue: interleaved,
        currentTrackIndex: nextActiveIdx,
      };

      const nextTrack = interleaved[nextActiveIdx + 1];
      if (nextTrack?.videoId && nextTrack.videoId !== activeVid) {
        playerRef.current?.preloadNextStreamUrl?.(nextTrack.videoId);
      }

      const injectedCount = interleaved.length - cleanBase.length;
      if (injectedCount > 0) {
        showToast(`Magic Shuffle • Added ${injectedCount} discoveries`);
      }
    } catch (err) {
      console.warn('[AudioContext] Magic Shuffle enrichment error:', err);
    } finally {
      if (magicShuffleSeqRef.current === seq) {
        setIsMagicShuffleLoading(false);
      }
    }
  }, [showToast]);

  const toggleMagicShuffle = useCallback(() => {
    const prevMagic = stateRef.current.isMagicShuffle;
    const curQueue = stateRef.current.queue || [];
    const curTrack = stateRef.current.currentTrack;

    if (!prevMagic) {
      // Turning Magic Shuffle ON
      const cleanOriginal = stripMagicShuffleTracks(
        originalQueueRef.current?.length ? originalQueueRef.current : curQueue
      );
      setOriginalQueue(cleanOriginal);
      originalQueueRef.current = cleanOriginal;

      let baseShuffled = stripMagicShuffleTracks(curQueue);
      if (!stateRef.current.isShuffle && cleanOriginal.length > 1) {
        baseShuffled = shuffleTracksWithArtistSpacing(cleanOriginal, {
          anchorTrack: curTrack,
        });
      }

      const activeVid = curTrack?.videoId || curTrack?.id;
      const activeIdx = Math.max(
        0,
        baseShuffled.findIndex((t) => (t.videoId || t.id) === activeVid)
      );

      setQueue(baseShuffled);
      setCurrentTrackIndex(activeIdx);
      setIsShuffle(true);
      setIsMagicShuffle(true);
      stateRef.current = {
        ...stateRef.current,
        queue: baseShuffled,
        originalQueue: cleanOriginal,
        currentTrackIndex: activeIdx,
        isShuffle: true,
        isMagicShuffle: true,
      };

      if (baseShuffled.length > 0) {
        showToast('Magic Shuffle ON • Finding vibe matches...');
        enrichQueueWithMagicShuffle(baseShuffled, curTrack);
      } else {
        showToast('Magic Shuffle ON');
      }
    } else {
      // Turning Magic Shuffle OFF: strip injected tracks cleanly while preserving regular shuffle state
      magicShuffleSeqRef.current += 1;
      setIsMagicShuffleLoading(false);
      setIsMagicShuffle(false);

      const stripped = stripMagicShuffleTracks(curQueue);
      const fallbackBase =
        stripped.length > 0
          ? stripped
          : stripMagicShuffleTracks(originalQueueRef.current || []);

      let nextIdx = 0;
      const curVid = curTrack?.videoId || curTrack?.id;
      if (curVid) {
        const found = fallbackBase.findIndex((t) => (t.videoId || t.id) === curVid);
        if (found !== -1) {
          nextIdx = found;
        }
      }

      setQueue(fallbackBase);
      setCurrentTrackIndex(nextIdx);
      stateRef.current = {
        ...stateRef.current,
        queue: fallbackBase,
        currentTrackIndex: nextIdx,
        isMagicShuffle: false,
      };

      const nextTrack = fallbackBase[nextIdx + 1];
      if (nextTrack?.videoId && nextTrack.videoId !== curVid) {
        playerRef.current?.preloadNextStreamUrl?.(nextTrack.videoId);
      }
      showToast('Magic Shuffle OFF');
    }
  }, [enrichQueueWithMagicShuffle, showToast]);

  const removeMagicShuffleTrack = useCallback((videoId) => {
    if (!videoId) return;
    const curQueue = stateRef.current.queue || [];
    const target = curQueue.find((t) => (t.videoId || t.id) === videoId);
    if (target) {
      recordLibraryFeedback({
        track: target,
        action: 'thumbs_down',
        origin: 'magic_shuffle',
      }).catch(() => {});
    }

    const curTrack = stateRef.current.currentTrack;
    const isRemovingCurrent = curTrack && (curTrack.videoId || curTrack.id) === videoId;
    const nextQueue = curQueue.filter((t) => (t.videoId || t.id) !== videoId);
    const activeVid = curTrack?.videoId || curTrack?.id;
    const nextIdx = isRemovingCurrent
      ? 0
      : Math.max(0, nextQueue.findIndex((t) => (t.videoId || t.id) === activeVid));

    setQueue(nextQueue);
    setCurrentTrackIndex(nextIdx);
    stateRef.current = {
      ...stateRef.current,
      queue: nextQueue,
      currentTrackIndex: nextIdx,
    };

    if (isRemovingCurrent && nextQueue.length > 0) {
      playSelectedTrack(nextQueue[0], nextQueue, { origin: nextQueue[0]?._recOrigin || 'queue' });
    }
    showToast('Removed Magic Shuffle suggestion');
  }, [playSelectedTrack, showToast]);

  const enableShuffleForQueue = useCallback((track, customQueue, { magic = false, origin = 'playlist' } = {}) => {
    if (!Array.isArray(customQueue) || customQueue.length === 0) return;
    const cleanQueue = stripMagicShuffleTracks(customQueue);
    const chosenTrack = track || cleanQueue[Math.floor(Math.random() * cleanQueue.length)];
    const shuffled = shuffleTracksWithArtistSpacing(cleanQueue, { anchorTrack: chosenTrack });

    setOriginalQueue(cleanQueue);
    originalQueueRef.current = cleanQueue;
    setIsShuffle(true);
    setIsMagicShuffle(Boolean(magic));
    stateRef.current = {
      ...stateRef.current,
      originalQueue: cleanQueue,
      isShuffle: true,
      isMagicShuffle: Boolean(magic),
    };

    playSelectedTrack(chosenTrack, shuffled, {
      origin,
      forceShuffle: true,
      forceMagicShuffle: Boolean(magic),
    });

    if (magic) {
      enrichQueueWithMagicShuffle(shuffled, chosenTrack);
    }
  }, [enrichQueueWithMagicShuffle, playSelectedTrack]);

  const toggleRepeat = useCallback(() => {
    setRepeatMode((prev) => {
      let next;
      if (prev === 'off') {
        next = 'all';
        showToast('Repeat: All Tracks Active');
      } else if (prev === 'all') {
        next = 'one';
        showToast('Repeat: Current Track (1) Active');
      } else {
        next = 'off';
        showToast('Repeat Mode Off');
      }
      if (next !== 'off') {
        autoplayCoordinatorRef.current?.clearPending();
      }
      setIsRepeat(next !== 'off');
      stateRef.current = {
        ...stateRef.current,
        repeatMode: next,
        isRepeat: next !== 'off',
      };
      return next;
    });
  }, [showToast]);

  const toggleEmptyPlayer = useCallback((forceState) => {
    setIsEmptyPlayer((prev) => {
      const next = typeof forceState === 'boolean' ? forceState : !prev;
      if (next) {
        if (playerRef.current && typeof playerRef.current.pauseVideo === 'function') {
          playerRef.current.pauseVideo();
        }
        setIsPlaying(false);
        showToast('Player Empty State: NO TRACK / Select a track');
      } else {
        showToast('Player Active Track Restored');
      }
      return next;
    });
  }, [showToast]);

  const toggleLikeTrack = useCallback(() => {
    setIsLiked((prev) => {
      const next = !prev;
      showToast(next ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
      return next;
    });
  }, [showToast]);

  const toggleAiDj = useCallback(() => {
    setIsAiDjActive((prev) => {
      const next = !prev;
      if (next) {
        playTrack({
          id: 'ai-dj-xtal',
          title: 'AI DJ Transition • Xtal',
          artist: 'Aphex Twin (Super Culture Stem Mix)',
          cover: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?auto=format&fit=crop&w=300&q=80',
          duration: '4:52',
          seconds: 292,
          videoId: '2tOutF8B3f8',
        });
        showToast('AI DJ Active • Mixing Archive Cuts');
      } else {
        showToast('AI DJ Paused');
      }
      return next;
    });
  }, [playTrack, showToast]);

  const setPrivacyMode = useCallback((mode) => {
    setPrivacyModeState(mode);
    if (mode === 'public') {
      showToast('Public Listening Mode Enabled');
    } else {
      showToast('Private Mode Active • Activity Hidden');
    }
  }, [showToast]);

  const setMood = useCallback((indexOrMood, maybeName) => {
    const label =
      typeof maybeName === 'string'
        ? maybeName
        : typeof indexOrMood === 'string'
        ? indexOrMood
        : indexOrMood?.name || 'Energetic';
    const index = typeof indexOrMood === 'number' ? indexOrMood : 0;
    setActiveMood({ index, name: label });
    useUiStore.getState().setMood(label);
    showToast(`Mood Updated: I feel ${label} today`);
  }, [showToast]);

  // Polling playback time & duration while playing AND visible (paused immediately when hidden)
  useEffect(() => {
    const sampleOnce = () => {
      if (playerRef.current && typeof playerRef.current.getCurrentTime === 'function') {
        try {
          const time = playerRef.current.getCurrentTime();
          const dur = playerRef.current.getDuration();
          if (typeof time === 'number' && !isNaN(time)) {
            setCurrentTime(time);
          }
          if (typeof dur === 'number' && !isNaN(dur) && dur > 0) {
            setDuration(dur);
            getTelemetry().setDurationMs(Math.round(dur * 1000));
          }
        } catch {
          // Polling might occasionally throw if player is buffering or reloading
        }
      }
    };

    const stopPolling = () => {
      if (progressIntervalRef.current) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
      }
    };

    const startPolling = () => {
      stopPolling();
      if (isPlaying && isPlayerReady && document.visibilityState !== 'hidden') {
        progressIntervalRef.current = setInterval(sampleOnce, 500);
      }
    };

    const handleVis = () => {
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        sampleOnce();
        startPolling();
      }
    };

    startPolling();
    document.addEventListener('visibilitychange', handleVis);

    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVis);
    };
  }, [isPlaying, isPlayerReady]);

  const progressContextValue = useMemo(
    () => ({
      currentTime,
      progress: currentTime,
      duration,
    }),
    [currentTime, duration]
  );

  const audioContextValue = useMemo(
    () => ({
      currentTrack,
      currentTrackIndex,
      queue,
      isPlaying,
      duration,
      volume,
      isShuffle,
      isMagicShuffle,
      isMagicShuffleLoading,
      isRepeat,
      repeatMode,
      autoplayRecsEnabled,
      originalQueue,
      isEmptyPlayer,
      toastMessage,
      isLiked,
      isAiDjActive,
      privacyMode,
      activeMood,
      unlock,
      playSelectedTrack,
      playTrack,
      enableShuffleForQueue,
      addToQueue,
      setAutoplayRecsEnabled,
      skipTrack,
      handleTrackEnded,
      togglePlay,
      skipNext,
      skipPrev,
      skipPrevious: skipPrev,
      seekTo,
      setVolumeLevel,
      toggleShuffle,
      toggleMagicShuffle,
      removeMagicShuffleTrack,
      toggleRepeat,
      toggleEmptyPlayer,
      toggleLikeTrack,
      toggleAiDj,
      setPrivacyMode,
      setMood,
      showToast,
      setPlayerRef,
      setPlayerReady,
      setIsPlaying,
    }),
    [
      currentTrack,
      currentTrackIndex,
      queue,
      isPlaying,
      duration,
      volume,
      isShuffle,
      isMagicShuffle,
      isMagicShuffleLoading,
      isRepeat,
      repeatMode,
      autoplayRecsEnabled,
      originalQueue,
      isEmptyPlayer,
      toastMessage,
      isLiked,
      isAiDjActive,
      privacyMode,
      activeMood,
      unlock,
      playSelectedTrack,
      playTrack,
      enableShuffleForQueue,
      addToQueue,
      setAutoplayRecsEnabled,
      skipTrack,
      handleTrackEnded,
      togglePlay,
      skipNext,
      skipPrev,
      seekTo,
      setVolumeLevel,
      toggleShuffle,
      toggleMagicShuffle,
      removeMagicShuffleTrack,
      toggleRepeat,
      toggleEmptyPlayer,
      toggleLikeTrack,
      toggleAiDj,
      setPrivacyMode,
      setMood,
      showToast,
      setPlayerRef,
      setPlayerReady,
      setIsPlaying,
    ]
  );

  return (
    <AudioContext.Provider value={audioContextValue}>
      <AudioProgressContext.Provider value={progressContextValue}>
        {children}
      </AudioProgressContext.Provider>
    </AudioContext.Provider>
  );
};

export default AudioContext;
