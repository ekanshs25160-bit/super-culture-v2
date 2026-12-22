/**
 * Pure monotonic playback stopwatch and background-safe session telemetry
 * for Super Culture's on-device recommendation engine.
 *
 * Framework-agnostic ES module with zero runtime or platform dependencies.
 */

import { buildSongKey } from './normalize.js';
import {
  EVENT_ORIGINS,
  FEED_VARIANTS,
  createPlayEvent,
  resolveDurationMs,
} from './events.js';
import { getEffectiveMood } from './moodState.js';

export const REPLAY_WINDOW_MS = 30 * 60 * 1000;
export const PAGE_HIDE_MIN_PLAYED_MS = 5000;

/**
 * Creates a pure playback telemetry state machine using monotonic time deltas.
 * Never infers elapsed playback from media `currentTime` so scrubbing cannot spoof completion.
 *
 * @param {{
 *   onEvent?: (event: object) => void | Promise<void>,
 *   getMoodState?: () => object | null,
 *   getVariant?: (now: number) => string,
 *   getPlatform?: () => string,
 *   nowFn?: () => number,
 *   monoNowFn?: () => number
 * }} [options]
 */
export function createPlaybackTelemetry({
  onEvent,
  getMoodState,
  getVariant,
  getPlatform,
  nowFn = () => Date.now(),
  monoNowFn,
} = {}) {
  const readMono =
    typeof monoNowFn === 'function'
      ? monoNowFn
      : () =>
          typeof globalThis !== 'undefined' &&
          globalThis.performance &&
          typeof globalThis.performance.now === 'function'
            ? globalThis.performance.now()
            : nowFn();

  let activeSession = null;
  const recentSongEnds = new Map(); // songKey -> wall-clock timestampMs

  function pruneRecentSongEnds(currentWallTs) {
    for (const [key, endTs] of recentSongEnds.entries()) {
      if (currentWallTs - endTs > REPLAY_WINDOW_MS) {
        recentSongEnds.delete(key);
      }
    }
  }

  function isActivelyAccumulating(session) {
    return Boolean(
      session &&
        !session.flushed &&
        session.isPlaying &&
        !session.isBuffering &&
        !session.isSeeking
    );
  }

  function peekPlayedMs(session) {
    if (!session) return 0;
    if (session.activeSinceMonoMs === null) {
      return session.playedMs;
    }
    const delta = Math.max(0, readMono() - session.activeSinceMonoMs);
    return session.playedMs + delta;
  }

  function settleAccumulation(session) {
    if (!session || session.activeSinceMonoMs === null) return;
    const nowMono = readMono();
    const delta = Math.max(0, nowMono - session.activeSinceMonoMs);
    session.playedMs += delta;
    session.activeSinceMonoMs = null;
  }

  function updateStopwatchState(session, mutator) {
    if (!session || session.flushed) return;
    settleAccumulation(session);
    mutator(session);
    if (isActivelyAccumulating(session)) {
      session.activeSinceMonoMs = readMono();
    }
  }

  function emitSafely(event) {
    if (typeof onEvent !== 'function') return;
    try {
      const maybePromise = onEvent(event);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Never allow telemetry sinks to disrupt audio playback
    }
  }

  function flush({ endedNaturally = false, forceReplay = false } = {}) {
    if (!activeSession || activeSession.flushed) {
      return null;
    }

    settleAccumulation(activeSession);
    activeSession.flushed = true;

    const wallNow = nowFn();
    pruneRecentSongEnds(wallNow);

    const event = createPlayEvent({
      track: activeSession.track,
      playedMs: Math.round(activeSession.playedMs),
      durationMs: activeSession.durationMs,
      endedNaturally: Boolean(endedNaturally),
      isReplay: Boolean(forceReplay || activeSession.isReplayCandidate),
      ts: wallNow,
      mood: activeSession.mood,
      origin: activeSession.origin,
      variant: activeSession.variant,
      platform: activeSession.platform,
    });

    if (event.outcome !== 'bounce' && activeSession.songKey) {
      recentSongEnds.set(activeSession.songKey, wallNow);
    }

    emitSafely(event);
    return event;
  }

  function startSession(
    track,
    { origin = 'user_pick', durationMs, forceReplayCandidate = false } = {}
  ) {
    if (activeSession && !activeSession.flushed) {
      flush({ endedNaturally: false });
    }

    if (!track || typeof track !== 'object') {
      activeSession = null;
      return null;
    }

    const wallNow = nowFn();
    pruneRecentSongEnds(wallNow);

    const keyInfo = buildSongKey(track);
    const lastEndTs = keyInfo.songKey ? recentSongEnds.get(keyInfo.songKey) : undefined;
    const isRecentReplay =
      lastEndTs !== undefined && wallNow - lastEndTs <= REPLAY_WINDOW_MS;

    const currentMoodState =
      typeof getMoodState === 'function' ? getMoodState() : null;
    const mood = getEffectiveMood(currentMoodState, wallNow);

    const rawVariant =
      typeof getVariant === 'function' ? getVariant(wallNow) : 'mood_blended';
    const variant =
      typeof rawVariant === 'string' && FEED_VARIANTS.includes(rawVariant)
        ? rawVariant
        : 'mood_blended';

    const rawPlatform =
      typeof getPlatform === 'function' ? getPlatform() : 'web';
    const platform =
      typeof rawPlatform === 'string' && rawPlatform.trim()
        ? rawPlatform.trim().toLowerCase()
        : 'web';

    const safeOrigin =
      typeof origin === 'string' && EVENT_ORIGINS.includes(origin)
        ? origin
        : 'user_pick';

    const resolvedDurationMs = resolveDurationMs(durationMs, track, 0);

    activeSession = {
      track,
      songKey: keyInfo.songKey,
      videoId: keyInfo.videoId,
      durationMs: resolvedDurationMs,
      origin: safeOrigin,
      mood,
      variant,
      platform,
      startedAt: wallNow,
      playedMs: 0,
      isPlaying: false,
      isBuffering: false,
      isSeeking: false,
      activeSinceMonoMs: null,
      isReplayCandidate: Boolean(forceReplayCandidate || isRecentReplay),
      flushed: false,
    };

    return getActiveSessionSnapshot();
  }

  function setPlaying(playing) {
    updateStopwatchState(activeSession, (s) => {
      s.isPlaying = Boolean(playing);
    });
  }

  function setBuffering(buffering) {
    updateStopwatchState(activeSession, (s) => {
      s.isBuffering = Boolean(buffering);
    });
  }

  function setSeeking(seeking) {
    updateStopwatchState(activeSession, (s) => {
      s.isSeeking = Boolean(seeking);
    });
  }

  function setDurationMs(durationMs) {
    if (!activeSession || activeSession.flushed) return;
    const num = Number(durationMs);
    if (!Number.isFinite(num) || num <= 0) return;
    activeSession.durationMs = Math.round(num);
  }

  function onLoop() {
    if (!activeSession) return null;

    const prevTrack = activeSession.track;
    const prevOrigin = activeSession.origin;
    const prevDurationMs = activeSession.durationMs;

    const flushedEvent = flush({ endedNaturally: true, forceReplay: false });

    startSession(prevTrack, {
      origin: prevOrigin,
      durationMs: prevDurationMs,
      forceReplayCandidate: true,
    });
    setPlaying(true);

    return flushedEvent;
  }

  function onPageHide() {
    if (!activeSession || activeSession.flushed) {
      return null;
    }
    const currentPlayedMs = peekPlayedMs(activeSession);
    if (currentPlayedMs >= PAGE_HIDE_MIN_PLAYED_MS) {
      return flush({ endedNaturally: false });
    }
    return null;
  }

  function onVisibilityChange(isHidden) {
    // CRITICAL ANDROID LOCK-SCREEN GUARD:
    // Audio continues playing in the background via MediaPlaybackService / foreground notification.
    // Locking the phone or hiding the WebView while playing must never flush or alter playedMs.
    if (isHidden && activeSession && activeSession.isPlaying) {
      return null;
    }
    return null;
  }

  function getActiveSessionSnapshot() {
    if (!activeSession) return null;
    const livePlayedMs = Math.round(peekPlayedMs(activeSession));
    return {
      track: activeSession.track,
      songKey: activeSession.songKey,
      videoId: activeSession.videoId,
      durationMs: activeSession.durationMs,
      origin: activeSession.origin,
      mood: activeSession.mood,
      variant: activeSession.variant,
      platform: activeSession.platform,
      startedAt: activeSession.startedAt,
      playedMs: livePlayedMs,
      isPlaying: activeSession.isPlaying,
      isBuffering: activeSession.isBuffering,
      isSeeking: activeSession.isSeeking,
      activeSinceMonoMs: activeSession.activeSinceMonoMs,
      isReplayCandidate: activeSession.isReplayCandidate,
      flushed: activeSession.flushed,
    };
  }

  return {
    startSession,
    setPlaying,
    setBuffering,
    setSeeking,
    setDurationMs,
    flush,
    onLoop,
    onPageHide,
    onVisibilityChange,
    getActiveSessionSnapshot,
  };
}
