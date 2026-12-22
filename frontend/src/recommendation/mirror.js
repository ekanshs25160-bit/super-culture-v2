/**
 * Cross-platform explicit state mirror for eviction protection.
 *
 * - Standalone Android (`Capacitor.isNativePlatform()`): `@capacitor/preferences`
 * - Desktop Web (browser main thread): `globalThis.localStorage`
 * - Web Workers / SSR / Node tests without `window`: safe no-op fallback
 */

export const MIRROR_STORAGE_KEY = 'superculture_rec_mirror_v1';
export const MIRROR_SCHEMA_VERSION = 1;
export const MAX_MIRRORED_FEEDBACK_EVENTS = 500;

export const DEFAULT_PREFERENCES = Object.freeze({
  autoplayRecsEnabled: true,
  moodTagLookupEnabled: false,
  abDayToggleEnabled: true,
});

/**
 * Checks whether a mirror/storage snapshot contains meaningful user taste,
 * explicit blocks/dislikes, seed artists, mood state, or non-default preferences.
 *
 * @param {object | null | undefined} snapshot
 * @returns {boolean}
 */
export function hasMeaningfulState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return false;
  }

  const explicit = snapshot.explicitState;
  if (explicit && typeof explicit === 'object') {
    if (Array.isArray(explicit.hiddenTrackIds) && explicit.hiddenTrackIds.length > 0) {
      return true;
    }
    if (Array.isArray(explicit.hiddenSongKeys) && explicit.hiddenSongKeys.length > 0) {
      return true;
    }
    if (Array.isArray(explicit.hiddenArtists) && explicit.hiddenArtists.length > 0) {
      return true;
    }
    if (explicit.moodBlockedSongs && typeof explicit.moodBlockedSongs === 'object') {
      for (const songs of Object.values(explicit.moodBlockedSongs)) {
        if (Array.isArray(songs) && songs.length > 0) {
          return true;
        }
      }
    }
  }

  if (Array.isArray(snapshot.seedArtists) && snapshot.seedArtists.length > 0) {
    return true;
  }

  if (
    Array.isArray(snapshot.explicitFeedbackEvents) &&
    snapshot.explicitFeedbackEvents.length > 0
  ) {
    return true;
  }

  if (
    snapshot.moodState &&
    typeof snapshot.moodState === 'object' &&
    typeof snapshot.moodState.mood === 'string' &&
    snapshot.moodState.mood.trim() !== '' &&
    snapshot.moodState.mood !== 'unspecified'
  ) {
    return true;
  }

  const prefs = snapshot.preferences;
  if (prefs && typeof prefs === 'object') {
    if (
      prefs.autoplayRecsEnabled !== undefined &&
      prefs.autoplayRecsEnabled !== DEFAULT_PREFERENCES.autoplayRecsEnabled
    ) {
      return true;
    }
    if (
      prefs.moodTagLookupEnabled !== undefined &&
      prefs.moodTagLookupEnabled !== DEFAULT_PREFERENCES.moodTagLookupEnabled
    ) {
      return true;
    }
    if (
      prefs.abDayToggleEnabled !== undefined &&
      prefs.abDayToggleEnabled !== DEFAULT_PREFERENCES.abDayToggleEnabled
    ) {
      return true;
    }
  }

  return false;
}

function sanitizeStringArray(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
      const clean = item.trim();
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function sanitizeMoodBlockedSongs(rawMap) {
  if (!rawMap || typeof rawMap !== 'object') return {};
  const result = {};
  for (const [mood, list] of Object.entries(rawMap)) {
    if (typeof mood === 'string' && mood.trim()) {
      const cleaned = sanitizeStringArray(list);
      if (cleaned.length > 0) {
        result[mood.trim()] = cleaned;
      }
    }
  }
  return result;
}

function compactFeedbackEvent(evt) {
  if (!evt || typeof evt !== 'object' || !evt.id || !evt.action) return null;
  return {
    id: String(evt.id),
    type: 'feedback',
    videoId: typeof evt.videoId === 'string' ? evt.videoId : '',
    songKey: typeof evt.songKey === 'string' ? evt.songKey : '',
    title: typeof evt.title === 'string' ? evt.title : '',
    artist: typeof evt.artist === 'string' ? evt.artist : '',
    canonicalArtist: typeof evt.canonicalArtist === 'string' ? evt.canonicalArtist : '',
    featuredArtists: sanitizeStringArray(evt.featuredArtists),
    scriptBucket: typeof evt.scriptBucket === 'string' ? evt.scriptBucket : 'other',
    durationMs: null,
    playedMs: null,
    ts: Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : 0,
    mood: typeof evt.mood === 'string' ? evt.mood : 'unspecified',
    timeBucket: typeof evt.timeBucket === 'string' ? evt.timeBucket : 'late_night',
    origin: typeof evt.origin === 'string' ? evt.origin : 'user_pick',
    outcome: null,
    action: String(evt.action),
    variant: typeof evt.variant === 'string' ? evt.variant : 'mood_blended',
    platform: typeof evt.platform === 'string' ? evt.platform : 'web',
  };
}

/**
 * Normalizes and compacts a mirror payload before serialization or after deserialization.
 *
 * @param {object} payload
 * @returns {object | null}
 */
export function normalizeMirrorPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.schemaVersion !== undefined && payload.schemaVersion !== MIRROR_SCHEMA_VERSION) {
    return null;
  }

  const rawExplicit = payload.explicitState && typeof payload.explicitState === 'object'
    ? payload.explicitState
    : {};

  const rawPrefs = payload.preferences && typeof payload.preferences === 'object'
    ? payload.preferences
    : {};

  const rawEvents = Array.isArray(payload.explicitFeedbackEvents)
    ? payload.explicitFeedbackEvents
    : [];

  const seenIds = new Set();
  const compactedEvents = [];
  for (const evt of rawEvents) {
    const clean = compactFeedbackEvent(evt);
    if (clean && !seenIds.has(clean.id)) {
      seenIds.add(clean.id);
      compactedEvents.push(clean);
    }
  }
  compactedEvents.sort((a, b) => a.ts - b.ts);
  const cappedEvents = compactedEvents.slice(-MAX_MIRRORED_FEEDBACK_EVENTS);

  const moodState =
    payload.moodState && typeof payload.moodState === 'object'
      ? {
          mood: typeof payload.moodState.mood === 'string' ? payload.moodState.mood : 'unspecified',
          setAt: Number.isFinite(Number(payload.moodState.setAt)) ? Number(payload.moodState.setAt) : 0,
          expiresAt:
            payload.moodState.expiresAt === null || payload.moodState.expiresAt === undefined
              ? null
              : Number.isFinite(Number(payload.moodState.expiresAt))
              ? Number(payload.moodState.expiresAt)
              : null,
          lastConfirmedAt: Number.isFinite(Number(payload.moodState.lastConfirmedAt))
            ? Number(payload.moodState.lastConfirmedAt)
            : 0,
          dismissedAt:
            payload.moodState.dismissedAt === null || payload.moodState.dismissedAt === undefined
              ? null
              : Number.isFinite(Number(payload.moodState.dismissedAt))
              ? Number(payload.moodState.dismissedAt)
              : null,
        }
      : null;

  return {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    updatedAt: Number.isFinite(Number(payload.updatedAt)) ? Number(payload.updatedAt) : 0,
    explicitState: {
      hiddenTrackIds: sanitizeStringArray(rawExplicit.hiddenTrackIds),
      hiddenSongKeys: sanitizeStringArray(rawExplicit.hiddenSongKeys),
      hiddenArtists: sanitizeStringArray(rawExplicit.hiddenArtists),
      moodBlockedSongs: sanitizeMoodBlockedSongs(rawExplicit.moodBlockedSongs),
    },
    seedArtists: sanitizeStringArray(payload.seedArtists),
    preferences: {
      autoplayRecsEnabled:
        typeof rawPrefs.autoplayRecsEnabled === 'boolean'
          ? rawPrefs.autoplayRecsEnabled
          : DEFAULT_PREFERENCES.autoplayRecsEnabled,
      moodTagLookupEnabled:
        typeof rawPrefs.moodTagLookupEnabled === 'boolean'
          ? rawPrefs.moodTagLookupEnabled
          : DEFAULT_PREFERENCES.moodTagLookupEnabled,
      abDayToggleEnabled:
        typeof rawPrefs.abDayToggleEnabled === 'boolean'
          ? rawPrefs.abDayToggleEnabled
          : DEFAULT_PREFERENCES.abDayToggleEnabled,
    },
    moodState,
    explicitFeedbackEvents: cappedEvents,
  };
}

/**
 * In-memory mirror backend for deterministic unit testing.
 */
export function createMemoryMirrorBackend() {
  let rawJson = null;
  return {
    kind: 'memory',
    async getItem() {
      return rawJson;
    },
    async setItem(value) {
      rawJson = typeof value === 'string' ? value : JSON.stringify(value);
    },
    async removeItem() {
      rawJson = null;
    },
  };
}

/**
 * Safe no-op mirror backend for Web Workers / SSR environments without main-thread storage.
 */
export function createNoopMirrorBackend() {
  return {
    kind: 'noop',
    async getItem() {
      return null;
    },
    async setItem() {},
    async removeItem() {},
  };
}

/**
 * Desktop Web `localStorage` mirror backend.
 */
export function createLocalStorageMirrorBackend(
  storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null,
  key = MIRROR_STORAGE_KEY
) {
  return {
    kind: 'localStorage',
    async getItem() {
      try {
        return storage ? storage.getItem(key) : null;
      } catch {
        return null;
      }
    },
    async setItem(value) {
      try {
        if (storage) {
          storage.setItem(key, value);
        }
      } catch {
        // Ignore quota or private-browsing storage errors
      }
    },
    async removeItem() {
      try {
        if (storage) {
          storage.removeItem(key);
        }
      } catch {
        // Ignore storage errors
      }
    },
  };
}

/**
 * Native Capacitor `@capacitor/preferences` mirror backend.
 */
export function createCapacitorPreferencesMirrorBackend(preferencesPlugin, key = MIRROR_STORAGE_KEY) {
  return {
    kind: 'capacitorPreferences',
    async getItem() {
      try {
        const res = await preferencesPlugin.get({ key });
        return res && typeof res.value === 'string' ? res.value : null;
      } catch {
        return null;
      }
    },
    async setItem(value) {
      try {
        await preferencesPlugin.set({ key, value });
      } catch {
        // Ignore native write errors
      }
    },
    async removeItem() {
      try {
        await preferencesPlugin.remove({ key });
      } catch {
        // Ignore native remove errors
      }
    },
  };
}

async function resolveDefaultPlatformBackend(key = MIRROR_STORAGE_KEY) {
  // Guard against Web Workers, SSR, or Node environments without `window`
  if (typeof globalThis === 'undefined' || typeof globalThis.window === 'undefined') {
    return createNoopMirrorBackend();
  }

  try {
    const coreMod = await import('@capacitor/core');
    if (coreMod?.Capacitor && typeof coreMod.Capacitor.isNativePlatform === 'function') {
      if (coreMod.Capacitor.isNativePlatform()) {
        const prefMod = await import('@capacitor/preferences');
        if (prefMod?.Preferences) {
          return createCapacitorPreferencesMirrorBackend(prefMod.Preferences, key);
        }
      }
    }
  } catch {
    // Fall through to localStorage on web or if Capacitor modules are unavailable
  }

  try {
    if (globalThis.localStorage && typeof globalThis.localStorage.getItem === 'function') {
      return createLocalStorageMirrorBackend(globalThis.localStorage, key);
    }
  } catch {
    // localStorage access blocked (e.g. strict sandboxed iframe)
  }

  return createNoopMirrorBackend();
}

/**
 * Creates the cross-platform explicit state mirror adapter.
 *
 * Accepts an optional `backend` (`{ getItem(), setItem(json), removeItem() }`)
 * for deterministic testing; otherwise lazily resolves `@capacitor/preferences`
 * on native Android, `globalThis.localStorage` on Desktop Web, or a safe no-op
 * when `window` is unavailable.
 *
 * @param {{ backend?: object, key?: string }} [options]
 */
export function createExplicitStateMirror({ backend = null, key = MIRROR_STORAGE_KEY } = {}) {
  let backendPromise = backend ? Promise.resolve(backend) : null;

  const getBackend = () => {
    if (!backendPromise) {
      backendPromise = resolveDefaultPlatformBackend(key);
    }
    return backendPromise;
  };

  return {
    async read() {
      try {
        const activeBackend = await getBackend();
        const raw = await activeBackend.getItem();
        if (!raw) return null;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return normalizeMirrorPayload(parsed);
      } catch {
        return null;
      }
    },

    async write(payload) {
      try {
        const normalized = normalizeMirrorPayload(payload);
        if (!normalized) return false;
        const activeBackend = await getBackend();
        await activeBackend.setItem(JSON.stringify(normalized));
        return true;
      } catch {
        return false;
      }
    },

    async clear() {
      try {
        const activeBackend = await getBackend();
        await activeBackend.removeItem();
        return true;
      } catch {
        return false;
      }
    },

    async getBackendKind() {
      const activeBackend = await getBackend();
      return activeBackend?.kind || 'custom';
    },
  };
}
