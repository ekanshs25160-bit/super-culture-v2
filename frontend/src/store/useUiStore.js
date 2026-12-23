import { create } from 'zustand';
import {
  createMoodState,
  confirmMoodState,
  dismissStaleMoodState,
  clearMoodState,
  getEffectiveMood as computeEffectiveMood,
  isMoodStale as computeIsMoodStale,
} from '../recommendation/moodState.js';
import { syncRuntimeMoodState } from '../recommendation/runtime.js';

let toastTimer = null;
const ENGINE_STORAGE_KEY = 'super_culture_playback_engine';
const ALLOW_MOBILE_COMPAT_KEY = 'super_culture_allow_mobile_compat_fallback';
const OFFLINE_MODE_KEY = 'super_culture_offline_mode';
const AUDIO_CACHE_MAX_BYTES_KEY = 'super_culture_audio_cache_max_bytes';
const DEFAULT_AUDIO_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MB

function readStoredBoolean(key, fallback = false) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === 'true';
  } catch {
    return fallback;
  }
}

function readStoredNumber(key, fallback) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export const useUiStore = create((set, get) => ({
  toastMessage: null,
  isNotificationsOpen: false,
  isSettingsOpen: false,
  isAiDjLive: false,
  addToPlaylistTrack: null,
  isMobileMenuOpen: false,
  isCsvImportOpen: false,
  featuresVersion: 0,
  offlineModeEnabled: readStoredBoolean(OFFLINE_MODE_KEY, false),
  audioCacheMaxBytes: readStoredNumber(AUDIO_CACHE_MAX_BYTES_KEY, DEFAULT_AUDIO_CACHE_MAX_BYTES),

  setOfflineModeEnabled: (enabled) => {
    const next = Boolean(enabled);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(OFFLINE_MODE_KEY, String(next));
      }
    } catch {
      // ignore storage errors
    }
    set({ offlineModeEnabled: next });
  },

  setAudioCacheMaxBytes: (bytes) => {
    const safe = Math.max(0, Number(bytes) || 0);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(AUDIO_CACHE_MAX_BYTES_KEY, String(safe));
      }
    } catch {
      // ignore storage errors
    }
    set({ audioCacheMaxBytes: safe });
  },

  // Mood TTL state hydrated from recommendation runtime
  moodState: createMoodState('unspecified'),
  mood: 'unspecified',

  hydrateMoodState: (persistedMoodState, now = Date.now()) => {
    if (!persistedMoodState || typeof persistedMoodState !== 'object') return;
    syncRuntimeMoodState(persistedMoodState, { persist: false });
    set({
      moodState: persistedMoodState,
      mood: computeEffectiveMood(persistedMoodState, now),
    });
  },

  setMood: (rawMood, now = Date.now()) => {
    const nextMoodState = createMoodState(rawMood, now);
    syncRuntimeMoodState(nextMoodState, { persist: true });
    set({
      moodState: nextMoodState,
      mood: computeEffectiveMood(nextMoodState, now),
    });
    return nextMoodState;
  },

  confirmMood: (now = Date.now()) => {
    const nextMoodState = confirmMoodState(get().moodState, now);
    syncRuntimeMoodState(nextMoodState, { persist: true });
    set({
      moodState: nextMoodState,
      mood: computeEffectiveMood(nextMoodState, now),
    });
    return nextMoodState;
  },

  dismissStaleMood: (now = Date.now()) => {
    const nextMoodState = dismissStaleMoodState(get().moodState, now);
    syncRuntimeMoodState(nextMoodState, { persist: true });
    set({
      moodState: nextMoodState,
      mood: computeEffectiveMood(nextMoodState, now),
    });
    return nextMoodState;
  },

  clearMood: (now = Date.now()) => {
    const nextMoodState = clearMoodState(now);
    syncRuntimeMoodState(nextMoodState, { persist: true });
    set({
      moodState: nextMoodState,
      mood: 'unspecified',
    });
    return nextMoodState;
  },

  getEffectiveMood: (now = Date.now()) => computeEffectiveMood(get().moodState, now),
  isMoodStale: (now = Date.now()) => computeIsMoodStale(get().moodState, now),

  // Mobile / Background Engine Preferences: 'Auto' | 'Audio stream' | 'YouTube player'
  playbackEngine: (typeof localStorage !== 'undefined' && localStorage.getItem(ENGINE_STORAGE_KEY)) || 'Auto',
  allowMobileCompatFallback: readStoredBoolean(ALLOW_MOBILE_COMPAT_KEY, false),
  temporaryEngineOverride: null,
  // Set when the audio stream fails mid-track and playback is handed to the YouTube IFrame:
  // { videoId, seconds } so the iframe can resume at the same offset.
  compatFallback: null,
  activeEngine: 'audio',
  lastFallbackReason: null,
  isAutoplayBlocked: false,

  setActiveEngine: (engine) => set({ activeEngine: engine }),
  setLastFallbackReason: (reason) => set({ lastFallbackReason: reason }),

  setPlaybackEngine: (engine) => {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ENGINE_STORAGE_KEY, engine);
    }
    set({ playbackEngine: engine, temporaryEngineOverride: null, compatFallback: null });
  },

  setAllowMobileCompatFallback: (enabled) => {
    const next = Boolean(enabled);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(ALLOW_MOBILE_COMPAT_KEY, String(next));
      }
    } catch {
      // ignore storage errors
    }
    set({ allowMobileCompatFallback: next });
  },

  setTemporaryEngineOverride: (override) => set({ temporaryEngineOverride: override }),
  setCompatFallback: (fallback) => set({ compatFallback: fallback }),
  clearCompatFallback: () => set({ temporaryEngineOverride: null, compatFallback: null }),
  setAutoplayBlocked: (blocked) => set({ isAutoplayBlocked: blocked }),

  showToast: (message, duration = 3000) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: message });
    toastTimer = setTimeout(() => {
      set({ toastMessage: null });
      toastTimer = null;
    }, duration);
  },

  openAddToPlaylist: (track) => set({ addToPlaylistTrack: track }),
  closeAddToPlaylist: () => set({ addToPlaylistTrack: null }),

  openCsvImport: () => set({ isCsvImportOpen: true }),
  closeCsvImport: () => set({ isCsvImportOpen: false }),
  bumpFeaturesVersion: () =>
    set((state) => ({ featuresVersion: (state.featuresVersion || 0) + 1 })),

  setNotificationsOpen: (open) => set({ isNotificationsOpen: open }),
  setSettingsOpen: (open) => set({ isSettingsOpen: open }),
  toggleNotifications: () => set((state) => ({ isNotificationsOpen: !state.isNotificationsOpen, isSettingsOpen: false })),
  toggleSettings: () => set((state) => ({ isSettingsOpen: !state.isSettingsOpen, isNotificationsOpen: false })),
  closePopovers: () => set({ isNotificationsOpen: false, isSettingsOpen: false }),

  setAiDjLive: (isLive) => set({ isAiDjLive: isLive }),
  toggleAiDj: () => set((state) => ({ isAiDjLive: !state.isAiDjLive })),

  toggleMobileMenu: () => set((s) => ({ isMobileMenuOpen: !s.isMobileMenuOpen })),
  closeMobileMenu: () => set({ isMobileMenuOpen: false }),
}));
