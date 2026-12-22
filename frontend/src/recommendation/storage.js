/**
 * On-device persistence, retention/compaction, eviction reconciliation,
 * and portable JSON export/import for Super Culture's recommendation engine.
 *
 * Pure ES module safe for Web Workers (`globalThis.indexedDB` only) and Node unit tests.
 */

import { normalizeMood } from './normalize.js';

export const REC_DB_NAME = 'superculture_recs_v1';
export const REC_DB_VERSION = 2;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_SEED_FRESH_TTL_MS = 24 * HOUR_MS;
export const DEFAULT_SEED_STALE_TTL_MS = 7 * DAY_MS;
export const DEFAULT_TAG_TTL_MS = 30 * DAY_MS;
export const DEFAULT_PLAY_RETENTION_MS = 365 * DAY_MS;
export const DEFAULT_IMPRESSION_RETENTION_MS = 90 * DAY_MS;
export const DEFAULT_COMPACTION_INTERVAL_MS = 24 * HOUR_MS;
export const DEFAULT_MAX_PLAY_EVENTS = 10000;
export const DEFAULT_MAX_IMPRESSIONS = 2000;
export const MAX_MIRRORED_EVENTS = 500;

export const STORE_SCHEMAS = Object.freeze({
  events: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'by_ts', keyPath: 'ts' },
      { name: 'by_videoId', keyPath: 'videoId' },
      { name: 'by_songKey', keyPath: 'songKey' },
      { name: 'by_mood', keyPath: 'mood' },
      { name: 'by_type', keyPath: 'type' },
    ]),
  }),
  impressions: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'by_ts', keyPath: 'ts' },
      { name: 'by_shelfId', keyPath: 'shelfId' },
    ]),
  }),
  seed_cache: Object.freeze({
    keyPath: 'seedKey',
    indexes: Object.freeze([{ name: 'by_fetchedAt', keyPath: 'fetchedAt' }]),
  }),
  tag_cache: Object.freeze({
    keyPath: 'trackKey',
    indexes: Object.freeze([{ name: 'by_fetchedAt', keyPath: 'fetchedAt' }]),
  }),
  rollups: Object.freeze({
    keyPath: 'key',
    indexes: Object.freeze([]),
  }),
  meta: Object.freeze({
    keyPath: 'key',
    indexes: Object.freeze([]),
  }),
  track_features: Object.freeze({
    keyPath: 'songKey',
    indexes: Object.freeze([
      { name: 'by_isrc', keyPath: 'isrc' },
      { name: 'by_canonicalArtist', keyPath: 'canonicalArtist' },
    ]),
  }),
});

export const STORE_NAMES = Object.freeze(Object.keys(STORE_SCHEMAS));

const MIRRORED_META_KEYS = new Set([
  'seedArtists',
  'autoplayRecsEnabled',
  'moodTagLookupEnabled',
  'abDayToggleEnabled',
  'moodState',
  'explicitState',
]);

const MIRRORED_FEEDBACK_ACTIONS = new Set([
  'hide_track',
  'unhide_track',
  'hide_artist',
  'unhide_artist',
  'wrong_mood',
  'thumbs_down',
  'thumbs_up',
]);

const EXPLICIT_MUTATION_ACTIONS = new Set([
  'hide_track',
  'unhide_track',
  'hide_artist',
  'unhide_artist',
  'wrong_mood',
]);

function cloneValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  return JSON.parse(JSON.stringify(val));
}

export function createDefaultExplicitState(updatedAt = 0) {
  return {
    hiddenTrackIds: [],
    hiddenSongKeys: [],
    hiddenArtists: [],
    moodBlockedSongs: {},
    updatedAt,
  };
}

export function createDefaultYtBudgetState() {
  return {
    hourWindowStart: 0,
    requestCount: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
  };
}

const KNOWN_META_DEFAULTS = {
  seedArtists: () => [],
  autoplayRecsEnabled: () => true,
  moodTagLookupEnabled: () => false,
  abDayToggleEnabled: () => true,
  moodState: () => null,
  ytBudgetState: () => createDefaultYtBudgetState(),
  lastCompactionAt: () => 0,
  explicitState: () => createDefaultExplicitState(0),
};

function getDefaultForMetaKey(key, fallback) {
  if (fallback !== undefined) {
    return cloneValue(fallback);
  }
  if (Object.prototype.hasOwnProperty.call(KNOWN_META_DEFAULTS, key)) {
    return KNOWN_META_DEFAULTS[key]();
  }
  return undefined;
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

function normalizeExplicitStateShape(raw, fallbackUpdatedAt = 0) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const moodBlockedSongs = {};
  if (base.moodBlockedSongs && typeof base.moodBlockedSongs === 'object') {
    for (const [moodKey, list] of Object.entries(base.moodBlockedSongs)) {
      const cleanList = uniqueStrings(list);
      if (cleanList.length > 0) {
        moodBlockedSongs[moodKey] = cleanList;
      }
    }
  }
  return {
    hiddenTrackIds: uniqueStrings(base.hiddenTrackIds),
    hiddenSongKeys: uniqueStrings(base.hiddenSongKeys),
    hiddenArtists: uniqueStrings(base.hiddenArtists),
    moodBlockedSongs,
    updatedAt: Number.isFinite(Number(base.updatedAt))
      ? Number(base.updatedAt)
      : fallbackUpdatedAt,
  };
}

function mergeExplicitStates(stateA, stateB, mergedUpdatedAt) {
  const a = normalizeExplicitStateShape(stateA, 0);
  const b = normalizeExplicitStateShape(stateB, 0);
  const moodKeys = new Set([
    ...Object.keys(a.moodBlockedSongs),
    ...Object.keys(b.moodBlockedSongs),
  ]);
  const moodBlockedSongs = {};
  for (const mood of moodKeys) {
    const union = uniqueStrings([
      ...(a.moodBlockedSongs[mood] || []),
      ...(b.moodBlockedSongs[mood] || []),
    ]);
    if (union.length > 0) {
      moodBlockedSongs[mood] = union;
    }
  }
  return {
    hiddenTrackIds: uniqueStrings([...a.hiddenTrackIds, ...b.hiddenTrackIds]),
    hiddenSongKeys: uniqueStrings([...a.hiddenSongKeys, ...b.hiddenSongKeys]),
    hiddenArtists: uniqueStrings([...a.hiddenArtists, ...b.hiddenArtists]),
    moodBlockedSongs,
    updatedAt:
      mergedUpdatedAt !== undefined
        ? mergedUpdatedAt
        : Math.max(a.updatedAt || 0, b.updatedAt || 0),
  };
}

function applyFeedbackEventToExplicitState(currentState, event, nowTs) {
  const state = normalizeExplicitStateShape(currentState, 0);
  if (!event || typeof event !== 'object' || !EXPLICIT_MUTATION_ACTIONS.has(event.action)) {
    return { mutated: false, nextState: state };
  }

  let mutated = false;
  const action = event.action;
  const videoId = typeof event.videoId === 'string' ? event.videoId.trim() : '';
  const songKey = typeof event.songKey === 'string' ? event.songKey.trim() : '';
  const canonicalArtist =
    typeof event.canonicalArtist === 'string' ? event.canonicalArtist.trim() : '';

  if (action === 'hide_track') {
    if (videoId && !state.hiddenTrackIds.includes(videoId)) {
      state.hiddenTrackIds.push(videoId);
      mutated = true;
    }
    if (songKey && !state.hiddenSongKeys.includes(songKey)) {
      state.hiddenSongKeys.push(songKey);
      mutated = true;
    }
  } else if (action === 'unhide_track') {
    const prevTracksLen = state.hiddenTrackIds.length;
    const prevKeysLen = state.hiddenSongKeys.length;
    if (videoId) {
      state.hiddenTrackIds = state.hiddenTrackIds.filter((id) => id !== videoId);
    }
    if (songKey) {
      state.hiddenSongKeys = state.hiddenSongKeys.filter((k) => k !== songKey);
    }
    if (
      state.hiddenTrackIds.length !== prevTracksLen ||
      state.hiddenSongKeys.length !== prevKeysLen
    ) {
      mutated = true;
    }
  } else if (action === 'hide_artist') {
    if (canonicalArtist && !state.hiddenArtists.includes(canonicalArtist)) {
      state.hiddenArtists.push(canonicalArtist);
      mutated = true;
    }
  } else if (action === 'unhide_artist') {
    const prevLen = state.hiddenArtists.length;
    if (canonicalArtist) {
      state.hiddenArtists = state.hiddenArtists.filter((a) => a !== canonicalArtist);
    }
    if (state.hiddenArtists.length !== prevLen) {
      mutated = true;
    }
  } else if (action === 'wrong_mood') {
    const mood = normalizeMood(event.mood);
    if (mood !== 'unspecified' && songKey) {
      const existing = Array.isArray(state.moodBlockedSongs[mood])
        ? state.moodBlockedSongs[mood]
        : [];
      if (!existing.includes(songKey)) {
        state.moodBlockedSongs[mood] = [...existing, songKey];
        mutated = true;
      }
    }
  }

  if (mutated) {
    const evtTs = Number.isFinite(Number(event.ts)) ? Number(event.ts) : nowTs;
    state.updatedAt = Math.max(state.updatedAt || 0, evtTs, nowTs);
  }

  return { mutated, nextState: state };
}

/**
 * Pure check for whether a snapshot contains meaningful user taste,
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
      for (const list of Object.values(explicit.moodBlockedSongs)) {
        if (Array.isArray(list) && list.length > 0) {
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
    if (prefs.autoplayRecsEnabled !== undefined && prefs.autoplayRecsEnabled !== true) {
      return true;
    }
    if (prefs.moodTagLookupEnabled !== undefined && prefs.moodTagLookupEnabled !== false) {
      return true;
    }
    if (prefs.abDayToggleEnabled !== undefined && prefs.abDayToggleEnabled !== true) {
      return true;
    }
  }

  return false;
}

/**
 * Deterministic in-memory async driver implementing the exact IndexedDB store contract.
 */
export function createMemoryDriver() {
  const stores = new Map();
  for (const name of STORE_NAMES) {
    stores.set(name, new Map());
  }

  const getMap = (storeName) => {
    const map = stores.get(storeName);
    if (!map) {
      throw new Error(`Unknown recommendation store: "${storeName}"`);
    }
    return map;
  };

  return {
    kind: 'memory',

    async get(storeName, key) {
      const map = getMap(storeName);
      const val = map.get(key);
      return val === undefined ? undefined : cloneValue(val);
    },

    async put(storeName, record) {
      const schema = STORE_SCHEMAS[storeName];
      const map = getMap(storeName);
      const key = record?.[schema.keyPath];
      if (key === undefined || key === null || key === '') {
        throw new Error(`Missing keyPath "${schema.keyPath}" for store "${storeName}"`);
      }
      map.set(key, cloneValue(record));
    },

    async putMany(storeName, records) {
      if (!Array.isArray(records) || records.length === 0) return;
      const schema = STORE_SCHEMAS[storeName];
      const map = getMap(storeName);
      for (const record of records) {
        const key = record?.[schema.keyPath];
        if (key === undefined || key === null || key === '') {
          throw new Error(`Missing keyPath "${schema.keyPath}" for store "${storeName}"`);
        }
        map.set(key, cloneValue(record));
      }
    },

    async delete(storeName, key) {
      const map = getMap(storeName);
      map.delete(key);
    },

    async deleteMany(storeName, keys) {
      if (!Array.isArray(keys) || keys.length === 0) return;
      const map = getMap(storeName);
      for (const key of keys) {
        map.delete(key);
      }
    },

    async getAll(storeName) {
      const map = getMap(storeName);
      return Array.from(map.values(), (v) => cloneValue(v));
    },

    async count(storeName) {
      const map = getMap(storeName);
      return map.size;
    },

    async clear(storeName) {
      const map = getMap(storeName);
      map.clear();
    },

    async clearMany(storeNames) {
      for (const name of storeNames) {
        getMap(name).clear();
      }
    },

    async close() {},
  };
}

/**
 * IndexedDB driver using `globalThis.indexedDB` (safe inside main thread & Web Workers).
 */
export function createIndexedDbDriver({
  dbName = REC_DB_NAME,
  version = REC_DB_VERSION,
  indexedDB: injectedIdb,
} = {}) {
  let dbPromise = null;

  const resolveIdb = () => {
    if (injectedIdb) return injectedIdb;
    if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
    return null;
  };

  const openDb = () => {
    if (dbPromise) return dbPromise;
    const idb = resolveIdb();
    if (!idb) {
      return Promise.reject(new Error('IndexedDB is unavailable in this runtime environment'));
    }

    dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(dbName, version);

      req.onupgradeneeded = (evt) => {
        const db = evt.target.result;
        for (const [storeName, schema] of Object.entries(STORE_SCHEMAS)) {
          let store;
          if (!db.objectStoreNames.contains(storeName)) {
            store = db.createObjectStore(storeName, { keyPath: schema.keyPath });
          } else {
            store = req.transaction.objectStore(storeName);
          }
          for (const idx of schema.indexes) {
            if (!store.indexNames.contains(idx.name)) {
              store.createIndex(idx.name, idx.keyPath, { unique: false });
            }
          }
        }
      };

      req.onsuccess = () => {
        resolve(req.result);
      };

      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error(`Failed to open IndexedDB "${dbName}"`));
      };
    });

    return dbPromise;
  };

  return {
    kind: 'indexeddb',

    async get(storeName, key) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },

    async put(storeName, record) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        tx.objectStore(storeName).put(record);
      });
    },

    async putMany(storeName, records) {
      if (!Array.isArray(records) || records.length === 0) return;
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        const store = tx.objectStore(storeName);
        for (const rec of records) {
          store.put(rec);
        }
      });
    },

    async delete(storeName, key) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.objectStore(storeName).delete(key);
      });
    },

    async deleteMany(storeName, keys) {
      if (!Array.isArray(keys) || keys.length === 0) return;
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        const store = tx.objectStore(storeName);
        for (const key of keys) {
          store.delete(key);
        }
      });
    },

    async getAll(storeName) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error);
      });
    },

    async count(storeName) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).count();
        req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
        req.onerror = () => reject(req.error);
      });
    },

    async clear(storeName) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.objectStore(storeName).clear();
      });
    },

    async clearMany(storeNames) {
      if (!Array.isArray(storeNames) || storeNames.length === 0) return;
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        for (const name of storeNames) {
          tx.objectStore(name).clear();
        }
      });
    },

    async close() {
      if (!dbPromise) return;
      try {
        const db = await dbPromise;
        db.close();
      } catch {
        // Ignore close errors
      } finally {
        dbPromise = null;
      }
    },
  };
}

function isFeedbackEvent(evt) {
  if (!evt || typeof evt !== 'object') return false;
  return (
    evt.type === 'feedback' ||
    (typeof evt.action === 'string' && evt.action.trim() !== '')
  );
}

function toUtcMonthString(ts) {
  const safeTs = Number.isFinite(Number(ts)) ? Number(ts) : 0;
  const d = new Date(safeTs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function sortByTimestampAsc(a, b) {
  const tsA = Number.isFinite(Number(a?.ts)) ? Number(a.ts) : 0;
  const tsB = Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0;
  if (tsA !== tsB) return tsA - tsB;
  const idA = String(a?.id ?? '');
  const idB = String(b?.id ?? '');
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function mergeRollupRecords(existing, incoming) {
  if (!existing) return cloneValue(incoming);
  if (!incoming) return cloneValue(existing);

  const existingTs = Number.isFinite(Number(existing.lastTs)) ? Number(existing.lastTs) : 0;
  const incomingTs = Number.isFinite(Number(incoming.lastTs)) ? Number(incoming.lastTs) : 0;

  if (incomingTs > existingTs) {
    return {
      ...cloneValue(incoming),
      canonicalArtist: incoming.canonicalArtist || existing.canonicalArtist || '',
    };
  }

  if (existingTs > incomingTs) {
    return {
      ...cloneValue(existing),
      canonicalArtist: existing.canonicalArtist || incoming.canonicalArtist || '',
    };
  }

  // Equal lastTs (e.g. repeated import of identical export file): take per-field max, never double-count
  return {
    key: existing.key,
    month: existing.month,
    songKey: existing.songKey,
    canonicalArtist: existing.canonicalArtist || incoming.canonicalArtist || '',
    mood: existing.mood,
    completed: Math.max(existing.completed || 0, incoming.completed || 0),
    skipped: Math.max(existing.skipped || 0, incoming.skipped || 0),
    replayed: Math.max(existing.replayed || 0, incoming.replayed || 0),
    partial: Math.max(existing.partial || 0, incoming.partial || 0),
    playedMs: Math.max(existing.playedMs || 0, incoming.playedMs || 0),
    autoplayCompleted: Math.max(
      existing.autoplayCompleted || 0,
      incoming.autoplayCompleted || 0
    ),
    autoplaySkipped: Math.max(
      existing.autoplaySkipped || 0,
      incoming.autoplaySkipped || 0
    ),
    lastTs: existingTs,
  };
}

/**
 * Creates a recommendation storage instance backed by IndexedDB or an in-memory test driver,
 * optionally paired with a cross-platform explicit state mirror.
 *
 * @param {{
 *   driver?: object,
 *   mirror?: object | null,
 *   nowFn?: () => number,
 *   maxPlayEvents?: number,
 *   maxImpressions?: number
 * }} [options]
 */
export function createRecStorage({
  driver,
  mirror = null,
  nowFn = () => Date.now(),
  maxPlayEvents: defaultMaxPlayEvents = DEFAULT_MAX_PLAY_EVENTS,
  maxImpressions: defaultMaxImpressions = DEFAULT_MAX_IMPRESSIONS,
} = {}) {
  const activeDriver =
    driver ||
    (typeof globalThis !== 'undefined' && globalThis.indexedDB
      ? createIndexedDbDriver()
      : createMemoryDriver());

  async function readRawMetaRecord(key) {
    return activeDriver.get('meta', key);
  }

  async function writeRawMetaRecord(key, value, updatedAt = nowFn()) {
    await activeDriver.put('meta', {
      key,
      value: cloneValue(value),
      updatedAt,
    });
  }

  async function getMeta(key, defaultValue) {
    const rec = await readRawMetaRecord(key);
    if (!rec || rec.value === undefined) {
      return getDefaultForMetaKey(key, defaultValue);
    }
    return cloneValue(rec.value);
  }

  async function buildLocalMirrorSnapshot() {
    const allMetaRecords = await activeDriver.getAll('meta');
    const metaMap = new Map();
    let maxUpdatedAt = 0;

    for (const rec of allMetaRecords) {
      if (rec && typeof rec.key === 'string') {
        metaMap.set(rec.key, rec);
        if (
          MIRRORED_META_KEYS.has(rec.key) &&
          Number.isFinite(Number(rec.updatedAt))
        ) {
          maxUpdatedAt = Math.max(maxUpdatedAt, Number(rec.updatedAt));
        }
      }
    }

    const rawExplicit = metaMap.get('explicitState')?.value;
    const explicitState = normalizeExplicitStateShape(rawExplicit, 0);
    if (explicitState.updatedAt > maxUpdatedAt) {
      maxUpdatedAt = explicitState.updatedAt;
    }

    const seedArtists = uniqueStrings(metaMap.get('seedArtists')?.value);
    const autoplayRecsEnabled =
      typeof metaMap.get('autoplayRecsEnabled')?.value === 'boolean'
        ? metaMap.get('autoplayRecsEnabled').value
        : true;
    const moodTagLookupEnabled =
      typeof metaMap.get('moodTagLookupEnabled')?.value === 'boolean'
        ? metaMap.get('moodTagLookupEnabled').value
        : false;
    const abDayToggleEnabled =
      typeof metaMap.get('abDayToggleEnabled')?.value === 'boolean'
        ? metaMap.get('abDayToggleEnabled').value
        : true;
    const moodState = metaMap.get('moodState')?.value ?? null;

    const allEvents = await activeDriver.getAll('events');
    const mirroredEvents = allEvents
      .filter((e) => e && MIRRORED_FEEDBACK_ACTIONS.has(e.action))
      .sort(sortByTimestampAsc)
      .slice(-MAX_MIRRORED_EVENTS);

    for (const evt of mirroredEvents) {
      if (Number.isFinite(Number(evt.ts))) {
        maxUpdatedAt = Math.max(maxUpdatedAt, Number(evt.ts));
      }
    }

    return {
      schemaVersion: 1,
      updatedAt: maxUpdatedAt,
      explicitState: {
        hiddenTrackIds: explicitState.hiddenTrackIds,
        hiddenSongKeys: explicitState.hiddenSongKeys,
        hiddenArtists: explicitState.hiddenArtists,
        moodBlockedSongs: explicitState.moodBlockedSongs,
      },
      seedArtists,
      preferences: {
        autoplayRecsEnabled,
        moodTagLookupEnabled,
        abDayToggleEnabled,
      },
      moodState,
      explicitFeedbackEvents: mirroredEvents,
    };
  }

  async function syncToMirrorIfMeaningful() {
    if (!mirror) return false;
    const snapshot = await buildLocalMirrorSnapshot();
    const eventsCount = await activeDriver.count('events');
    // Empty-overwrite guard: never overwrite the mirror with empty state during normal operations
    if (!hasMeaningfulState(snapshot) && eventsCount === 0) {
      return false;
    }
    return mirror.write({
      ...snapshot,
      updatedAt: snapshot.updatedAt > 0 ? snapshot.updatedAt : nowFn(),
    });
  }

  async function setMeta(key, value) {
    const ts = nowFn();
    let normalizedValue = value;
    if (key === 'explicitState') {
      normalizedValue = normalizeExplicitStateShape(value, ts);
    } else if (key === 'seedArtists') {
      normalizedValue = uniqueStrings(value);
    }
    await writeRawMetaRecord(key, normalizedValue, ts);

    if (mirror && MIRRORED_META_KEYS.has(key)) {
      await syncToMirrorIfMeaningful();
    }
  }

  async function recordEvent(event) {
    if (!event || typeof event !== 'object' || !event.id) {
      throw new Error('Cannot record event without a valid string id');
    }

    const nowTs = nowFn();
    await activeDriver.put('events', event);

    let shouldSyncMirror = MIRRORED_FEEDBACK_ACTIONS.has(event.action);

    if (EXPLICIT_MUTATION_ACTIONS.has(event.action)) {
      const currentExplicit = await getMeta('explicitState');
      const { mutated, nextState } = applyFeedbackEventToExplicitState(
        currentExplicit,
        event,
        nowTs
      );
      if (mutated) {
        await writeRawMetaRecord('explicitState', nextState, nextState.updatedAt);
        shouldSyncMirror = true;
      }
    }

    if (mirror && shouldSyncMirror) {
      await syncToMirrorIfMeaningful();
    }

    return cloneValue(event);
  }

  async function recordEventsBatch(events) {
    if (!Array.isArray(events) || events.length === 0) return 0;

    const validEvents = events.filter((e) => e && typeof e === 'object' && e.id);
    if (validEvents.length === 0) return 0;

    await activeDriver.putMany('events', validEvents);

    const nowTs = nowFn();
    const sorted = [...validEvents].sort(sortByTimestampAsc);
    let currentExplicit = await getMeta('explicitState');
    let explicitMutated = false;
    let hasMirroredFeedback = false;

    for (const evt of sorted) {
      if (MIRRORED_FEEDBACK_ACTIONS.has(evt.action)) {
        hasMirroredFeedback = true;
      }
      if (EXPLICIT_MUTATION_ACTIONS.has(evt.action)) {
        const { mutated, nextState } = applyFeedbackEventToExplicitState(
          currentExplicit,
          evt,
          nowTs
        );
        if (mutated) {
          currentExplicit = nextState;
          explicitMutated = true;
        }
      }
    }

    if (explicitMutated) {
      await writeRawMetaRecord(
        'explicitState',
        currentExplicit,
        currentExplicit.updatedAt || nowTs
      );
    }

    if (mirror && (explicitMutated || hasMirroredFeedback)) {
      await syncToMirrorIfMeaningful();
    }

    return validEvents.length;
  }

  async function getEvents({ sinceTs, untilTs, mood, type, limit } = {}) {
    const all = await activeDriver.getAll('events');
    const targetMood =
      mood !== undefined && mood !== null ? normalizeMood(mood) : null;

    const filtered = all.filter((evt) => {
      if (!evt || typeof evt !== 'object') return false;
      if (sinceTs !== undefined && sinceTs !== null && evt.ts < sinceTs) {
        return false;
      }
      if (untilTs !== undefined && untilTs !== null && evt.ts > untilTs) {
        return false;
      }
      if (targetMood !== null && normalizeMood(evt.mood) !== targetMood) {
        return false;
      }
      if (type !== undefined && type !== null && evt.type !== type) {
        return false;
      }
      return true;
    });

    filtered.sort(sortByTimestampAsc);

    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      return filtered.slice(-Math.floor(limit));
    }

    return filtered;
  }

  async function recordImpression(batch) {
    if (!batch || typeof batch !== 'object' || !batch.id) {
      throw new Error('Cannot record impression batch without a valid id');
    }
    await activeDriver.put('impressions', batch);
    return cloneValue(batch);
  }

  async function getImpressions({ sinceTs, shelfId, limit } = {}) {
    const all = await activeDriver.getAll('impressions');
    const filtered = all.filter((imp) => {
      if (!imp || typeof imp !== 'object') return false;
      if (sinceTs !== undefined && sinceTs !== null && imp.ts < sinceTs) {
        return false;
      }
      if (shelfId !== undefined && shelfId !== null && imp.shelfId !== shelfId) {
        return false;
      }
      return true;
    });

    filtered.sort(sortByTimestampAsc);

    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      return filtered.slice(-Math.floor(limit));
    }

    return filtered;
  }

  async function setSeedCache(seedKey, items, source = 'unknown', now) {
    if (!seedKey || typeof seedKey !== 'string') {
      throw new Error('seedKey must be a non-empty string');
    }
    const fetchedAt = typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const record = {
      seedKey,
      fetchedAt,
      items: Array.isArray(items) ? items : [],
      source: typeof source === 'string' && source.trim() ? source.trim() : 'unknown',
    };
    await activeDriver.put('seed_cache', record);
    return cloneValue(record);
  }

  async function getSeedCache(
    seedKey,
    {
      freshTtlMs = DEFAULT_SEED_FRESH_TTL_MS,
      staleTtlMs = DEFAULT_SEED_STALE_TTL_MS,
      now,
    } = {}
  ) {
    if (!seedKey || typeof seedKey !== 'string') {
      return { status: 'miss', entry: null };
    }
    const entry = await activeDriver.get('seed_cache', seedKey);
    if (!entry) {
      return { status: 'miss', entry: null };
    }

    const currentNow = typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const age = Math.max(0, currentNow - (entry.fetchedAt || 0));

    if (age <= freshTtlMs) {
      return { status: 'fresh', entry };
    }
    if (age <= staleTtlMs) {
      return { status: 'stale', entry };
    }
    return { status: 'miss', entry: null };
  }

  async function setTagCache(trackKey, tags, source = 'unknown', now) {
    if (!trackKey || typeof trackKey !== 'string') {
      throw new Error('trackKey must be a non-empty string');
    }
    const fetchedAt = typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const record = {
      trackKey,
      fetchedAt,
      tags: Array.isArray(tags) ? tags : [],
      source: typeof source === 'string' && source.trim() ? source.trim() : 'unknown',
    };
    await activeDriver.put('tag_cache', record);
    return cloneValue(record);
  }

  async function getTagCache(
    trackKey,
    { ttlMs = DEFAULT_TAG_TTL_MS, now } = {}
  ) {
    if (!trackKey || typeof trackKey !== 'string') {
      return { status: 'miss', hit: false, entry: null };
    }
    const entry = await activeDriver.get('tag_cache', trackKey);
    if (!entry) {
      return { status: 'miss', hit: false, entry: null };
    }

    const currentNow = typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const age = Math.max(0, currentNow - (entry.fetchedAt || 0));

    if (age <= ttlMs) {
      return { status: 'hit', hit: true, entry };
    }
    return { status: 'miss', hit: false, entry: null };
  }

  async function getRollups() {
    const all = await activeDriver.getAll('rollups');
    all.sort((a, b) => {
      const kA = String(a?.key ?? '');
      const kB = String(b?.key ?? '');
      return kA < kB ? -1 : kA > kB ? 1 : 0;
    });
    return all;
  }

  async function upsertTrackFeaturesBatch(records) {
    if (!Array.isArray(records) || records.length === 0) return 0;

    const existingAll = await activeDriver.getAll('track_features');
    const bySongKey = new Map();
    for (const entry of existingAll) {
      if (entry && entry.songKey) {
        bySongKey.set(entry.songKey, entry);
      }
    }

    const numericKeys = [
      'danceability',
      'energy',
      'valence',
      'acousticness',
      'instrumentalness',
      'speechiness',
      'liveness',
      'loudness',
      'tempo',
      'mode',
      'key',
      'popularity',
    ];

    const dirtyKeys = new Set();
    const nowTs = nowFn();

    for (const raw of records) {
      if (!raw || typeof raw !== 'object') continue;
      const songKey = typeof raw.songKey === 'string' ? raw.songKey.trim() : '';
      if (!songKey) continue;

      const prev = bySongKey.get(songKey);
      const merged = prev
        ? cloneValue(prev)
        : {
            songKey,
            isrc: '',
            title: '',
            artist: '',
            canonicalArtist: '',
            releaseDate: '',
            popularity: null,
            genres: [],
            playlistNames: [],
            danceability: null,
            energy: null,
            valence: null,
            acousticness: null,
            instrumentalness: null,
            speechiness: null,
            liveness: null,
            loudness: null,
            tempo: null,
            mode: null,
            key: null,
            updatedAt: nowTs,
          };

      if (typeof raw.isrc === 'string' && raw.isrc.trim()) {
        merged.isrc = raw.isrc.trim();
      }
      if (typeof raw.title === 'string' && raw.title.trim() && !merged.title) {
        merged.title = raw.title.trim();
      }
      if (typeof raw.artist === 'string' && raw.artist.trim() && !merged.artist) {
        merged.artist = raw.artist.trim();
      }
      if (
        typeof raw.canonicalArtist === 'string' &&
        raw.canonicalArtist.trim() &&
        !merged.canonicalArtist
      ) {
        merged.canonicalArtist = raw.canonicalArtist.trim().toLowerCase();
      }
      if (typeof raw.releaseDate === 'string' && raw.releaseDate.trim()) {
        merged.releaseDate = raw.releaseDate.trim();
      }

      for (const field of numericKeys) {
        const rawVal = raw[field];
        if (rawVal !== null && rawVal !== undefined && rawVal !== '') {
          const num = Number(rawVal);
          if (Number.isFinite(num)) {
            merged[field] = num;
          }
        }
      }

      const incomingGenres = Array.isArray(raw.genres)
        ? raw.genres
            .filter((g) => typeof g === 'string')
            .map((g) => g.trim().toLowerCase())
            .filter(Boolean)
        : [];
      merged.genres = uniqueStrings([...(merged.genres || []), ...incomingGenres]);

      const incomingPlaylists = [
        ...(Array.isArray(raw.playlistNames) ? raw.playlistNames : []),
        ...(typeof raw.playlistName === 'string' && raw.playlistName.trim()
          ? [raw.playlistName.trim()]
          : []),
      ];
      merged.playlistNames = uniqueStrings([
        ...(merged.playlistNames || []),
        ...incomingPlaylists,
      ]);

      merged.updatedAt = nowTs;
      bySongKey.set(songKey, merged);
      dirtyKeys.add(songKey);
    }

    if (dirtyKeys.size === 0) return 0;
    const toPersist = Array.from(dirtyKeys, (k) => bySongKey.get(k));
    await activeDriver.putMany('track_features', toPersist);
    return toPersist.length;
  }

  async function getAllTrackFeatures() {
    const all = await activeDriver.getAll('track_features');
    all.sort((a, b) => {
      const kA = String(a?.songKey ?? '');
      const kB = String(b?.songKey ?? '');
      return kA < kB ? -1 : kA > kB ? 1 : 0;
    });
    return all;
  }

  async function getTrackFeature(songKey) {
    if (!songKey || typeof songKey !== 'string') return null;
    const found = await activeDriver.get('track_features', songKey.trim());
    return found || null;
  }

  async function getStorageStats() {
    const [
      allEvents,
      impressionsCount,
      rollupsCount,
      seedCacheCount,
      tagCacheCount,
      trackFeaturesCount,
      lastCompactionAt,
    ] = await Promise.all([
      activeDriver.getAll('events'),
      activeDriver.count('impressions'),
      activeDriver.count('rollups'),
      activeDriver.count('seed_cache'),
      activeDriver.count('tag_cache'),
      activeDriver.count('track_features'),
      getMeta('lastCompactionAt', 0),
    ]);

    let playEvents = 0;
    let feedbackEvents = 0;
    for (const evt of allEvents) {
      if (isFeedbackEvent(evt)) {
        feedbackEvents += 1;
      } else if (evt?.type === 'play') {
        playEvents += 1;
      }
    }

    return {
      totalEvents: allEvents.length,
      playEvents,
      feedbackEvents,
      impressionsCount,
      rollupsCount,
      seedCacheCount,
      tagCacheCount,
      trackFeaturesCount,
      lastCompactionAt,
    };
  }

  async function runCompaction({
    now,
    force = false,
    maxPlayEvents = defaultMaxPlayEvents,
    maxImpressions = defaultMaxImpressions,
    playRetentionMs = DEFAULT_PLAY_RETENTION_MS,
    impressionRetentionMs = DEFAULT_IMPRESSION_RETENTION_MS,
    seedCacheTtlMs = DEFAULT_SEED_STALE_TTL_MS,
    tagCacheTtlMs = DEFAULT_TAG_TTL_MS,
  } = {}) {
    const currentNow = typeof now === 'number' && Number.isFinite(now) ? now : nowFn();
    const lastCompactionAt = await getMeta('lastCompactionAt', 0);

    if (
      !force &&
      lastCompactionAt > 0 &&
      currentNow - lastCompactionAt < DEFAULT_COMPACTION_INTERVAL_MS
    ) {
      return {
        skipped: true,
        compactedPlays: 0,
        prunedImpressions: 0,
        prunedSeedCache: 0,
        prunedTagCache: 0,
      };
    }

    // 1 & 2. Partition play events vs PERMANENT feedback events
    const allEvents = await activeDriver.getAll('events');
    const playEvents = [];
    for (const evt of allEvents) {
      // Explicit feedback events are permanent and never touched
      if (isFeedbackEvent(evt)) continue;
      if (evt && evt.type === 'play') {
        playEvents.push(evt);
      }
    }

    playEvents.sort(sortByTimestampAsc);

    const playCutoffTs = currentNow - playRetentionMs;
    const toCompact = [];
    const recentPlays = [];

    for (const evt of playEvents) {
      if ((evt.ts || 0) < playCutoffTs) {
        toCompact.push(evt);
      } else {
        recentPlays.push(evt);
      }
    }

    const effectiveMaxPlays =
      typeof maxPlayEvents === 'number' && maxPlayEvents >= 0
        ? Math.floor(maxPlayEvents)
        : DEFAULT_MAX_PLAY_EVENTS;

    if (recentPlays.length > effectiveMaxPlays) {
      const overflowCount = recentPlays.length - effectiveMaxPlays;
      const overflowOldest = recentPlays.slice(0, overflowCount);
      toCompact.push(...overflowOldest);
    }

    if (toCompact.length > 0) {
      const existingRollups = await activeDriver.getAll('rollups');
      const rollupMap = new Map();
      for (const r of existingRollups) {
        if (r && r.key) {
          rollupMap.set(r.key, r);
        }
      }

      const dirtyRollupKeys = new Set();

      for (const evt of toCompact) {
        // Ignore bounce outcomes when folding into rollups
        if (!evt.outcome || evt.outcome === 'bounce') {
          continue;
        }

        const month = toUtcMonthString(evt.ts);
        const songKey =
          typeof evt.songKey === 'string' && evt.songKey.trim()
            ? evt.songKey.trim()
            : `id::${evt.videoId || 'unknown'}`;
        const mood = normalizeMood(evt.mood);
        const key = `${month}::${songKey}::${mood}`;

        let rollup = rollupMap.get(key);
        if (!rollup) {
          rollup = {
            key,
            month,
            songKey,
            canonicalArtist: evt.canonicalArtist || '',
            mood,
            completed: 0,
            skipped: 0,
            replayed: 0,
            partial: 0,
            playedMs: 0,
            autoplayCompleted: 0,
            autoplaySkipped: 0,
            lastTs: 0,
          };
          rollupMap.set(key, rollup);
        }

        if (!rollup.canonicalArtist && evt.canonicalArtist) {
          rollup.canonicalArtist = evt.canonicalArtist;
        }

        if (evt.outcome === 'completed') {
          rollup.completed += 1;
          if (evt.origin === 'autoplay') {
            rollup.autoplayCompleted += 1;
          }
        } else if (evt.outcome === 'skipped') {
          rollup.skipped += 1;
          if (evt.origin === 'autoplay') {
            rollup.autoplaySkipped += 1;
          }
        } else if (evt.outcome === 'replayed') {
          rollup.replayed += 1;
        } else if (evt.outcome === 'partial') {
          rollup.partial += 1;
        }

        const played = Number(evt.playedMs);
        if (Number.isFinite(played) && played > 0) {
          rollup.playedMs += Math.round(played);
        }

        const evtTs = Number(evt.ts);
        if (Number.isFinite(evtTs) && evtTs > rollup.lastTs) {
          rollup.lastTs = evtTs;
        }

        dirtyRollupKeys.add(key);
      }

      if (dirtyRollupKeys.size > 0) {
        const updatedRollups = Array.from(dirtyRollupKeys, (k) => rollupMap.get(k));
        await activeDriver.putMany('rollups', updatedRollups);
      }

      await activeDriver.deleteMany(
        'events',
        toCompact.map((e) => e.id)
      );
    }

    // 3. Impressions retention (90 days & 2,000 cap)
    const allImpressions = await activeDriver.getAll('impressions');
    allImpressions.sort(sortByTimestampAsc);

    const impCutoffTs = currentNow - impressionRetentionMs;
    const impIdsToDelete = [];
    const recentImpressions = [];

    for (const imp of allImpressions) {
      if ((imp.ts || 0) < impCutoffTs) {
        impIdsToDelete.push(imp.id);
      } else {
        recentImpressions.push(imp);
      }
    }

    const effectiveMaxImps =
      typeof maxImpressions === 'number' && maxImpressions >= 0
        ? Math.floor(maxImpressions)
        : DEFAULT_MAX_IMPRESSIONS;

    if (recentImpressions.length > effectiveMaxImps) {
      const overflowCount = recentImpressions.length - effectiveMaxImps;
      for (let i = 0; i < overflowCount; i++) {
        impIdsToDelete.push(recentImpressions[i].id);
      }
    }

    if (impIdsToDelete.length > 0) {
      await activeDriver.deleteMany('impressions', impIdsToDelete);
    }

    // 4. Prune seed_cache (>7 days) & tag_cache (>30 days)
    const [allSeedCache, allTagCache] = await Promise.all([
      activeDriver.getAll('seed_cache'),
      activeDriver.getAll('tag_cache'),
    ]);

    const seedCutoffTs = currentNow - seedCacheTtlMs;
    const seedKeysToDelete = allSeedCache
      .filter((entry) => (entry?.fetchedAt || 0) < seedCutoffTs)
      .map((entry) => entry.seedKey);

    if (seedKeysToDelete.length > 0) {
      await activeDriver.deleteMany('seed_cache', seedKeysToDelete);
    }

    const tagCutoffTs = currentNow - tagCacheTtlMs;
    const tagKeysToDelete = allTagCache
      .filter((entry) => (entry?.fetchedAt || 0) < tagCutoffTs)
      .map((entry) => entry.trackKey);

    if (tagKeysToDelete.length > 0) {
      await activeDriver.deleteMany('tag_cache', tagKeysToDelete);
    }

    // 5. Persist lastCompactionAt
    await writeRawMetaRecord('lastCompactionAt', currentNow, currentNow);

    return {
      skipped: false,
      compactedPlays: toCompact.length,
      prunedImpressions: impIdsToDelete.length,
      prunedSeedCache: seedKeysToDelete.length,
      prunedTagCache: tagKeysToDelete.length,
    };
  }

  async function reconcileWithMirror() {
    if (!mirror) {
      return { action: 'no_mirror' };
    }

    const [mirrorSnapshot, idbSnapshot, eventsCount] = await Promise.all([
      mirror.read(),
      buildLocalMirrorSnapshot(),
      activeDriver.count('events'),
    ]);

    const idbMeaningful = hasMeaningfulState(idbSnapshot);
    const mirrorMeaningful = hasMeaningfulState(mirrorSnapshot);

    // Case 1: Both empty -> no-op
    if (!idbMeaningful && eventsCount === 0 && !mirrorMeaningful) {
      return { action: 'noop' };
    }

    // Case 2: IndexedDB evicted/empty while mirror holds meaningful state -> RESTORE
    if (!idbMeaningful && eventsCount === 0 && mirrorMeaningful) {
      const restoreTs = mirrorSnapshot.updatedAt || nowFn();
      const restoredExplicit = normalizeExplicitStateShape(
        mirrorSnapshot.explicitState,
        restoreTs
      );

      await writeRawMetaRecord('explicitState', restoredExplicit, restoreTs);
      await writeRawMetaRecord(
        'seedArtists',
        uniqueStrings(mirrorSnapshot.seedArtists),
        restoreTs
      );

      if (mirrorSnapshot.preferences && typeof mirrorSnapshot.preferences === 'object') {
        if (typeof mirrorSnapshot.preferences.autoplayRecsEnabled === 'boolean') {
          await writeRawMetaRecord(
            'autoplayRecsEnabled',
            mirrorSnapshot.preferences.autoplayRecsEnabled,
            restoreTs
          );
        }
        if (typeof mirrorSnapshot.preferences.moodTagLookupEnabled === 'boolean') {
          await writeRawMetaRecord(
            'moodTagLookupEnabled',
            mirrorSnapshot.preferences.moodTagLookupEnabled,
            restoreTs
          );
        }
        if (typeof mirrorSnapshot.preferences.abDayToggleEnabled === 'boolean') {
          await writeRawMetaRecord(
            'abDayToggleEnabled',
            mirrorSnapshot.preferences.abDayToggleEnabled,
            restoreTs
          );
        }
      }

      if (mirrorSnapshot.moodState) {
        await writeRawMetaRecord('moodState', mirrorSnapshot.moodState, restoreTs);
      }

      if (
        Array.isArray(mirrorSnapshot.explicitFeedbackEvents) &&
        mirrorSnapshot.explicitFeedbackEvents.length > 0
      ) {
        await activeDriver.putMany('events', mirrorSnapshot.explicitFeedbackEvents);
      }

      return { action: 'restored_from_mirror' };
    }

    // Case 3: IndexedDB has state and is at least as recent as mirror -> sync to mirror
    const idbTs = idbSnapshot.updatedAt || 0;
    const mirrorTs = mirrorSnapshot?.updatedAt || 0;

    if (!mirrorMeaningful || idbTs >= mirrorTs) {
      await mirror.write({
        ...idbSnapshot,
        updatedAt: idbTs > 0 ? idbTs : nowFn(),
      });
      return { action: 'synced_to_mirror' };
    }

    // Case 4: Both have meaningful state and mirror is newer -> merge unions into IDB & sync back
    const mergedTs = Math.max(idbTs, mirrorTs, nowFn());
    const mergedExplicit = mergeExplicitStates(
      idbSnapshot.explicitState,
      mirrorSnapshot.explicitState,
      mergedTs
    );
    const mergedSeeds = uniqueStrings([
      ...(idbSnapshot.seedArtists || []),
      ...(mirrorSnapshot.seedArtists || []),
    ]);

    await writeRawMetaRecord('explicitState', mergedExplicit, mergedTs);
    await writeRawMetaRecord('seedArtists', mergedSeeds, mergedTs);

    if (mirrorSnapshot.preferences && typeof mirrorSnapshot.preferences === 'object') {
      await writeRawMetaRecord(
        'autoplayRecsEnabled',
        mirrorSnapshot.preferences.autoplayRecsEnabled,
        mergedTs
      );
      await writeRawMetaRecord(
        'moodTagLookupEnabled',
        mirrorSnapshot.preferences.moodTagLookupEnabled,
        mergedTs
      );
      await writeRawMetaRecord(
        'abDayToggleEnabled',
        mirrorSnapshot.preferences.abDayToggleEnabled,
        mergedTs
      );
    }

    if (mirrorSnapshot.moodState !== undefined) {
      await writeRawMetaRecord('moodState', mirrorSnapshot.moodState, mergedTs);
    }

    if (
      Array.isArray(mirrorSnapshot.explicitFeedbackEvents) &&
      mirrorSnapshot.explicitFeedbackEvents.length > 0
    ) {
      const existingEvents = await activeDriver.getAll('events');
      const existingIds = new Set(existingEvents.map((e) => e.id));
      const missingEvents = mirrorSnapshot.explicitFeedbackEvents.filter(
        (e) => e && e.id && !existingIds.has(e.id)
      );
      if (missingEvents.length > 0) {
        await activeDriver.putMany('events', missingEvents);
      }
    }

    const finalSnapshot = await buildLocalMirrorSnapshot();
    await mirror.write({
      ...finalSnapshot,
      updatedAt: mergedTs,
    });

    return { action: 'merged_with_mirror' };
  }

  async function exportData({ includeImpressions = false } = {}) {
    const [events, rollups, allMetaRecords, impressions, trackFeatures] = await Promise.all([
      getEvents(),
      getRollups(),
      activeDriver.getAll('meta'),
      includeImpressions ? getImpressions() : Promise.resolve([]),
      getAllTrackFeatures(),
    ]);

    const meta = {};
    for (const rec of allMetaRecords) {
      if (rec && typeof rec.key === 'string') {
        meta[rec.key] = cloneValue(rec.value);
      }
    }

    return {
      schemaVersion: 1,
      exportedAt: nowFn(),
      events,
      rollups,
      meta,
      impressions,
      trackFeatures,
    };
  }

  async function importData(rawPayload) {
    let payload = rawPayload;
    if (typeof rawPayload === 'string') {
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        throw new Error('Malformed JSON string in recommendation import payload');
      }
    }

    if (!payload || typeof payload !== 'object' || payload.schemaVersion !== 1) {
      throw new Error(
        `Unsupported or malformed recommendation payload: expected schemaVersion 1, got ${String(
          payload?.schemaVersion
        )}`
      );
    }

    if (payload.events !== undefined && !Array.isArray(payload.events)) {
      throw new Error('Malformed recommendation payload: "events" must be an array');
    }
    if (payload.rollups !== undefined && !Array.isArray(payload.rollups)) {
      throw new Error('Malformed recommendation payload: "rollups" must be an array');
    }
    if (payload.impressions !== undefined && !Array.isArray(payload.impressions)) {
      throw new Error('Malformed recommendation payload: "impressions" must be an array');
    }

    const importTs = nowFn();

    // 1. Idempotently merge events by id
    const incomingEvents = (payload.events || []).filter(
      (e) => e && typeof e === 'object' && typeof e.id === 'string' && e.id.trim()
    );
    if (incomingEvents.length > 0) {
      const existingEvents = await activeDriver.getAll('events');
      const existingEventIds = new Set(existingEvents.map((e) => e.id));
      const newEvents = [];
      const seenIncomingIds = new Set();

      for (const evt of incomingEvents) {
        if (!existingEventIds.has(evt.id) && !seenIncomingIds.has(evt.id)) {
          seenIncomingIds.add(evt.id);
          newEvents.push(evt);
        }
      }

      if (newEvents.length > 0) {
        await activeDriver.putMany('events', newEvents);
      }
    }

    // 2. Idempotently merge impressions by id
    const incomingImpressions = (payload.impressions || []).filter(
      (imp) => imp && typeof imp === 'object' && typeof imp.id === 'string' && imp.id.trim()
    );
    if (incomingImpressions.length > 0) {
      const existingImpressions = await activeDriver.getAll('impressions');
      const existingImpIds = new Set(existingImpressions.map((i) => i.id));
      const newImpressions = [];
      const seenImpIds = new Set();

      for (const imp of incomingImpressions) {
        if (!existingImpIds.has(imp.id) && !seenImpIds.has(imp.id)) {
          seenImpIds.add(imp.id);
          newImpressions.push(imp);
        }
      }

      if (newImpressions.length > 0) {
        await activeDriver.putMany('impressions', newImpressions);
      }
    }

    // 3. Idempotently merge rollups by key without double-counting repeated imports
    const incomingRollups = (payload.rollups || []).filter(
      (r) => r && typeof r === 'object' && typeof r.key === 'string' && r.key.trim()
    );
    if (incomingRollups.length > 0) {
      const existingRollups = await activeDriver.getAll('rollups');
      const rollupMap = new Map(existingRollups.map((r) => [r.key, r]));
      const mergedList = [];

      for (const inc of incomingRollups) {
        const merged = mergeRollupRecords(rollupMap.get(inc.key), inc);
        rollupMap.set(inc.key, merged);
        mergedList.push(merged);
      }

      if (mergedList.length > 0) {
        await activeDriver.putMany('rollups', mergedList);
      }
    }

    // 4. Optional trackFeatures (backwards-compatible with v1 exports omitting trackFeatures)
    let importedTrackFeatures = 0;
    if (Array.isArray(payload.trackFeatures) && payload.trackFeatures.length > 0) {
      importedTrackFeatures = await upsertTrackFeaturesBatch(payload.trackFeatures);
    }

    // 5. Merge meta entries (unioning set/array structures)
    const incomingMeta = {};
    if (Array.isArray(payload.meta)) {
      for (const entry of payload.meta) {
        if (entry && typeof entry.key === 'string') {
          incomingMeta[entry.key] = entry.value;
        }
      }
    } else if (payload.meta && typeof payload.meta === 'object') {
      for (const [k, v] of Object.entries(payload.meta)) {
        incomingMeta[k] = v;
      }
    }

    // Merge explicitState from current DB + incoming meta + any imported explicit feedback events
    let mergedExplicit = mergeExplicitStates(
      await getMeta('explicitState'),
      incomingMeta.explicitState,
      importTs
    );
    for (const evt of [...incomingEvents].sort(sortByTimestampAsc)) {
      if (EXPLICIT_MUTATION_ACTIONS.has(evt.action)) {
        const { nextState } = applyFeedbackEventToExplicitState(
          mergedExplicit,
          evt,
          importTs
        );
        mergedExplicit = nextState;
      }
    }
    if (
      hasMeaningfulState({ explicitState: mergedExplicit }) ||
      incomingMeta.explicitState !== undefined
    ) {
      await writeRawMetaRecord('explicitState', mergedExplicit, importTs);
    }

    if (incomingMeta.seedArtists !== undefined) {
      const currentSeeds = await getMeta('seedArtists', []);
      const unionSeeds = uniqueStrings([...currentSeeds, ...incomingMeta.seedArtists]);
      await writeRawMetaRecord('seedArtists', unionSeeds, importTs);
    }

    for (const [k, val] of Object.entries(incomingMeta)) {
      if (k === 'explicitState' || k === 'seedArtists') continue;
      await writeRawMetaRecord(k, val, importTs);
    }

    if (mirror) {
      await syncToMirrorIfMeaningful();
    }

    return {
      importedEvents: incomingEvents.length,
      importedRollups: incomingRollups.length,
      importedImpressions: incomingImpressions.length,
      importedTrackFeatures,
    };
  }

  async function clearAllHistory({ keepPreferences = false } = {}) {
    let retainedPrefs = null;
    if (keepPreferences) {
      const [
        autoplayRecsEnabled,
        moodTagLookupEnabled,
        abDayToggleEnabled,
        seedArtists,
      ] = await Promise.all([
        getMeta('autoplayRecsEnabled', true),
        getMeta('moodTagLookupEnabled', false),
        getMeta('abDayToggleEnabled', true),
        getMeta('seedArtists', []),
      ]);
      retainedPrefs = {
        autoplayRecsEnabled,
        moodTagLookupEnabled,
        abDayToggleEnabled,
        seedArtists: uniqueStrings(seedArtists),
      };
    }

    const storesToClear = [
      'events',
      'impressions',
      'seed_cache',
      'tag_cache',
      'rollups',
      'meta',
    ];
    if (!keepPreferences) {
      storesToClear.push('track_features');
    }
    await activeDriver.clearMany(storesToClear);

    if (!keepPreferences) {
      // Explicitly wipe mirror bypassing empty-overwrite guard so deleted history never resurrects
      if (mirror) {
        await mirror.clear();
      }
      return;
    }

    const ts = nowFn();
    await writeRawMetaRecord(
      'autoplayRecsEnabled',
      retainedPrefs.autoplayRecsEnabled,
      ts
    );
    await writeRawMetaRecord(
      'moodTagLookupEnabled',
      retainedPrefs.moodTagLookupEnabled,
      ts
    );
    await writeRawMetaRecord(
      'abDayToggleEnabled',
      retainedPrefs.abDayToggleEnabled,
      ts
    );
    await writeRawMetaRecord('seedArtists', retainedPrefs.seedArtists, ts);

    if (mirror) {
      const cleanSnapshot = await buildLocalMirrorSnapshot();
      if (hasMeaningfulState(cleanSnapshot)) {
        await mirror.write({ ...cleanSnapshot, updatedAt: ts });
      } else {
        await mirror.clear();
      }
    }
  }

  async function close() {
    await activeDriver.close();
  }

  return {
    driver: activeDriver,
    recordEvent,
    recordEventsBatch,
    getEvents,
    recordImpression,
    getImpressions,
    setSeedCache,
    getSeedCache,
    setTagCache,
    getTagCache,
    getRollups,
    upsertTrackFeaturesBatch,
    getAllTrackFeatures,
    getTrackFeature,
    getMeta,
    setMeta,
    getStorageStats,
    runCompaction,
    reconcileWithMirror,
    exportData,
    importData,
    clearAllHistory,
    close,
  };
}
