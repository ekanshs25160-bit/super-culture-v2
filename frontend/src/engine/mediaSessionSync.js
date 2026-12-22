/**
 * Pure drift/seek detection helper so MediaSession and Android Notification
 * updates fire ONLY on state changes (play/pause, track, duration) or actual
 * seeks (>= 2.5s drift from expected elapsed position), not every 4s during
 * continuous normal playback.
 */
export function shouldSyncMediaSessionState(last, next, nowMs = Date.now()) {
  const prev = last || {};
  const pos = Number.isFinite(next?.position) ? Math.max(0, next.position) : 0;
  const dur = Number.isFinite(next?.duration) && next.duration > 0 ? next.duration : 210;
  const isPlaying = Boolean(next?.isPlaying);
  const trackId = next?.trackId || null;

  const stateChanged =
    prev.isPlaying !== isPlaying ||
    prev.trackId !== trackId ||
    Math.abs((prev.duration || 0) - dur) > 1 ||
    !Number.isFinite(prev.syncedAtMs);

  const elapsedSec = prev.isPlaying && Number.isFinite(prev.syncedAtMs)
    ? Math.max(0, (nowMs - prev.syncedAtMs) / 1000)
    : 0;
  const expectedPos = (Number.isFinite(prev.position) ? prev.position : 0) + elapsedSec;
  const positionSeeked = Math.abs(pos - expectedPos) >= 2.5;

  return {
    shouldSync: stateChanged || positionSeeked,
    stateChanged,
    positionSeeked,
    nextState: {
      isPlaying,
      trackId,
      position: pos,
      duration: dur,
      syncedAtMs: nowMs,
    },
  };
}
