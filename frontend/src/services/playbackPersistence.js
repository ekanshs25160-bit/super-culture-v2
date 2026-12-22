/**
 * Service for local playback state persistence.
 * Serializes and deserializes the critical player state (queue, current track, volume, currentTime, etc.)
 */

import { stripMagicShuffleTracks } from '../engine/shuffle.js';

const STORAGE_KEY = 'superculture_playback_state';
const POSITION_KEY = 'superculture_playback_position';

const defaultState = {
  currentTrack: null,
  queue: [],
  originalQueue: [],
  volume: 0.74,
  currentTime: 0,
  isShuffle: false,
  isMagicShuffle: false,
  isRepeat: false,
  repeatMode: 'off',
};

const playbackPersistence = {
  save(state) {
    try {
      const queue = Array.isArray(state.queue) ? state.queue : [];
      const rawOriginal = Array.isArray(state.originalQueue) && state.originalQueue.length > 0
        ? state.originalQueue
        : queue;
      const cleanOriginal = stripMagicShuffleTracks(rawOriginal);
      const pos = typeof state.currentTime === 'number' ? state.currentTime : (state.progress || 0);

      const data = {
        currentTrack: state.currentTrack,
        queue,
        originalQueue: cleanOriginal,
        volume: typeof state.volume === 'number' ? state.volume : 0.74,
        currentTime: pos,
        isShuffle: Boolean(state.isShuffle),
        isMagicShuffle: Boolean(state.isMagicShuffle),
        isRepeat: Boolean(state.isRepeat),
        repeatMode: state.repeatMode || (state.isRepeat ? 'all' : 'off'),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      this.savePosition(pos);
    } catch (e) {
      console.warn('[Persistence] Failed to save playback state:', e);
    }
  },

  /**
   * Lightweight position-only persistence to avoid serializing the entire queue
   * to localStorage during playback.
   */
  savePosition(currentTime) {
    try {
      const pos = Number(currentTime);
      if (!Number.isFinite(pos) || pos < 0) return;
      localStorage.setItem(POSITION_KEY, String(Math.round(pos * 100) / 100));
    } catch {
      // Ignore quota/storage errors
    }
  },

  load() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return defaultState;

      const parsed = JSON.parse(saved);
      const queue = Array.isArray(parsed.queue) ? parsed.queue : [];
      const rawOriginal = Array.isArray(parsed.originalQueue) && parsed.originalQueue.length > 0
        ? parsed.originalQueue
        : queue;
      const rawPosKey = localStorage.getItem(POSITION_KEY);
      const posFromKey = rawPosKey !== null ? Number(rawPosKey) : NaN;
      const basePos = typeof parsed.currentTime === 'number' ? parsed.currentTime : (parsed.progress || 0);
      const currentTime = Number.isFinite(posFromKey) && posFromKey >= 0 ? posFromKey : basePos;

      return {
        ...defaultState,
        ...parsed,
        queue,
        originalQueue: stripMagicShuffleTracks(rawOriginal),
        isShuffle: Boolean(parsed.isShuffle),
        isMagicShuffle: Boolean(parsed.isMagicShuffle),
        currentTime,
        repeatMode: parsed.repeatMode || (parsed.isRepeat ? 'all' : 'off'),
      };
    } catch (e) {
      console.warn('[Persistence] Failed to load playback state:', e);
      return defaultState;
    }
  },

  clear() {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(POSITION_KEY);
  },
};

export default playbackPersistence;

