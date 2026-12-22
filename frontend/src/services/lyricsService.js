/**
 * Cross-platform Lyrics Service with persistent IndexedDB caching (30d hits / 3d misses),
 * LRCLIB exact + search matching, YouTube Music plain-lyrics fallback, and True Offline Mode.
 */

import { scoreLrcLibCandidate, sanitizeLyricsTitle, sanitizeLyricsArtist } from '../utils/lyricsParser.js';

const DB_NAME = 'superculture_lyrics_db';
const DB_VERSION = 1;
const STORE_NAME = 'superculture_lyrics_cache';
const RECORD_SCHEMA_VERSION = 2;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MISS_TTL_MS = 10 * 60 * 1000; // 10 minutes (legit misses only)
const LRCLIB_COOLDOWN_MS = 5 * 60 * 1000;
const LRCLIB_UA = 'SuperCulture/3.0.2 (https://github.com/ekanshs25160-bit/super-culture-v2)';

let dbPromise = null;
const memoryCache = new Map();
let nativeLrclibCooldownUntil = 0;

function getIndexedDB() {
  if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

function openLyricsDB() {
  const idb = getIndexedDB();
  if (!idb) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'videoId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function readCacheRecord(videoId) {
  if (!videoId) return null;
  if (memoryCache.has(videoId)) return memoryCache.get(videoId);

  const db = await openLyricsDB();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(videoId);
      req.onsuccess = () => {
        const rec = req.result || null;
        if (rec) memoryCache.set(videoId, rec);
        resolve(rec);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCacheRecord(record) {
  if (!record?.videoId) return false;
  memoryCache.set(record.videoId, record);

  const db = await openLyricsDB();
  if (!db) return true;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function isCacheFresh(record, now = Date.now()) {
  if (!record || typeof record.cachedAt !== 'number') return false;
  const hasLyrics = Boolean(record.syncedLyrics || record.plainLyrics || record.instrumental);
  // Immediately invalidate legacy v1 poisoned `{ source: 'none' }` records written during 404s
  if (!hasLyrics && record.schemaVersion !== RECORD_SCHEMA_VERSION) return false;
  const ttl = hasLyrics ? HIT_TTL_MS : MISS_TTL_MS;
  return now - record.cachedAt < ttl;
}

function clampOffset(offsetMs) {
  const n = Number(offsetMs);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-10000, Math.min(10000, Math.round(n)));
}

/**
 * Clears in-memory cache (helpful for tests).
 */
export function clearLyricsMemoryCache() {
  memoryCache.clear();
  nativeLrclibCooldownUntil = 0;
}

/**
 * Fetches lyrics for a track using cache-first strategy with injected/default adapters.
 * Respects `offlineModeEnabled` — returns cached lyrics only and makes 0 network calls.
 */
export async function getLyricsForTrack(
  track,
  {
    offlineModeEnabled = false,
    forceRefresh = false,
    isNative = false,
    fetchWebLyrics = null,
    fetchNativeYtLyrics = null,
    httpGet = null,
    nowFn = Date.now,
  } = {}
) {
  const videoId = track?.videoId || track?.id;
  if (!videoId) {
    return {
      videoId: '',
      synced: false,
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: false,
      source: 'none',
      offsetMs: 0,
      cached: false,
    };
  }

  const now = nowFn();
  const cached = await readCacheRecord(videoId);
  if (!forceRefresh && cached && isCacheFresh(cached, now)) {
    return { ...cached, cached: true };
  }

  if (offlineModeEnabled) {
    if (cached) {
      return { ...cached, cached: true };
    }
    return {
      videoId,
      synced: false,
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: false,
      source: 'offline_miss',
      offsetMs: 0,
      cached: false,
    };
  }

  const title = sanitizeLyricsTitle(track?.title);
  const artist = sanitizeLyricsArtist(track?.artist);
  const album = String(track?.album || '').trim();
  const duration = Number(track?.seconds || track?.duration || 0) || 0;
  const existingOffset = cached?.offsetMs || 0;

  let fetched = null;
  // True when any provider failed due to network/server errors (result must not be cached as a miss)
  let hadError = false;

  const toFetched = (d) => {
    if (!d) return null;
    if (d.instrumental === true) {
      return { synced: false, syncedLyrics: null, plainLyrics: null, instrumental: true, source: 'lrclib' };
    }
    if (d.syncedLyrics || d.plainLyrics) {
      return {
        synced: Boolean(d.syncedLyrics),
        syncedLyrics: d.syncedLyrics || null,
        plainLyrics: d.plainLyrics || null,
        instrumental: false,
        source: 'lrclib',
      };
    }
    return null;
  };

  const pickBest = (list) => {
    let best = null;
    let bestScore = -Infinity;
    for (const cand of list) {
      const score = scoreLrcLibCandidate(cand, { title, artist, durationSec: duration });
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best ? toFetched(best) : null;
  };

  const lrclibHeaders = { 'User-Agent': LRCLIB_UA, Accept: 'application/json' };
  const safeGet = async (url) => {
    try {
      const res = await httpGet(url, lrclibHeaders);
      if (!res || res.status === 0) {
        hadError = true;
        nativeLrclibCooldownUntil = now + LRCLIB_COOLDOWN_MS;
      } else if (res.status >= 500 || res.status === 429) {
        hadError = true;
      }
      return res;
    } catch {
      hadError = true;
      nativeLrclibCooldownUntil = now + LRCLIB_COOLDOWN_MS;
      return null;
    }
  };

  if (isNative && typeof httpGet === 'function') {
    if (forceRefresh) {
      nativeLrclibCooldownUntil = 0;
    }
    let lrclibDown = !forceRefresh && now < nativeLrclibCooldownUntil;
    if (lrclibDown) {
      hadError = true;
    }

    // Step A: exact get whenever title & artist are present (attach duration only when > 0)
    if (!lrclibDown && title && artist) {
      const params = new URLSearchParams({
        track_name: title,
        artist_name: artist,
        ...(duration > 0 ? { duration: String(Math.round(duration)) } : {}),
      });
      const res = await safeGet(`https://lrclib.net/api/get?${params.toString()}`);
      if (!res || res.status === 0) lrclibDown = true;
      else if (res.status === 200) fetched = toFetched(res.data);
    }

    // Step B: structured search
    if (!fetched && !lrclibDown && title) {
      const params = new URLSearchParams({ track_name: title });
      if (artist) params.set('artist_name', artist);
      const res = await safeGet(`https://lrclib.net/api/search?${params.toString()}`);
      if (!res || res.status === 0) lrclibDown = true;
      else if (res.status === 200 && Array.isArray(res.data) && res.data.length > 0) {
        fetched = pickBest(res.data);
      }
    }

    // Step C: free-text search
    if (!fetched && !lrclibDown && (title || artist)) {
      const params = new URLSearchParams({ q: `${title} ${artist}`.trim() });
      const res = await safeGet(`https://lrclib.net/api/search?${params.toString()}`);
      if (res && res.status === 200 && Array.isArray(res.data) && res.data.length > 0) {
        fetched = pickBest(res.data);
      }
    }

    // YouTube Music plain-lyrics fallback
    if (!fetched && typeof fetchNativeYtLyrics === 'function') {
      try {
        const yt = await fetchNativeYtLyrics(videoId, { title, artist });
        if (yt?.plainLyrics) {
          fetched = {
            synced: false,
            syncedLyrics: null,
            plainLyrics: yt.plainLyrics,
            instrumental: false,
            source: 'ytmusic',
          };
        }
      } catch {
        hadError = true;
      }
    }
  } else if (typeof fetchWebLyrics === 'function') {
    try {
      const web = await fetchWebLyrics({
        videoId,
        title: track?.title || '',
        artist: track?.artist || '',
        album,
        duration,
        refresh: forceRefresh,
      });
      if (web && typeof web === 'object') {
        fetched = {
          synced: Boolean(web.synced && web.syncedLyrics),
          syncedLyrics: web.syncedLyrics || null,
          plainLyrics: web.plainLyrics || null,
          instrumental: Boolean(web.instrumental),
          source: web.source || 'none',
        };
      } else {
        hadError = true;
      }
    } catch {
      hadError = true;
    }
  }

  const hasLyrics = Boolean(fetched?.syncedLyrics || fetched?.plainLyrics || fetched?.instrumental);

  const record = {
    videoId,
    schemaVersion: RECORD_SCHEMA_VERSION,
    synced: Boolean(fetched?.synced && fetched?.syncedLyrics),
    syncedLyrics: fetched?.syncedLyrics || null,
    plainLyrics: fetched?.plainLyrics || null,
    instrumental: Boolean(fetched?.instrumental),
    source: fetched?.source || 'none',
    offsetMs: existingOffset,
    cachedAt: now,
  };

  // Never persist network/server failures as misses; legit misses are cached only briefly.
  if (hasLyrics || !hadError) {
    await writeCacheRecord(record);
  }
  return { ...record, cached: false, failed: !hasLyrics && hadError };
}

/**
 * Searches alternate LRCLIB matches for the "Wrong lyrics?" picker.
 */
export async function searchAlternateLyrics(query, { isNative = false, searchWebLyrics = null, httpGet = null } = {}) {
  const trimmed = String(query || '').trim();
  if (!trimmed) return [];

  if (isNative && typeof httpGet === 'function') {
    try {
      const res = await httpGet(
        `https://lrclib.net/api/search?q=${encodeURIComponent(trimmed)}`,
        { 'User-Agent': LRCLIB_UA, Accept: 'application/json' }
      );
      if (res?.status === 200 && Array.isArray(res?.data)) {
        return res.data.slice(0, 12).map((d) => ({
          id: d.id,
          trackName: d.trackName || d.name || '',
          artistName: d.artistName || '',
          albumName: d.albumName || '',
          duration: Number(d.duration) || 0,
          instrumental: Boolean(d.instrumental),
          synced: Boolean(d.syncedLyrics),
          syncedLyrics: d.syncedLyrics || null,
          plainLyrics: d.plainLyrics || null,
        }));
      }
      return [];
    } catch {
      return [];
    }
  }

  if (typeof searchWebLyrics === 'function') {
    try {
      const res = await searchWebLyrics(trimmed);
      return Array.isArray(res?.results) ? res.results : [];
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Binds a user-chosen alternate lyric record to `videoId`.
 */
export async function saveCustomLyricsForTrack(videoId, candidate, { nowFn = Date.now } = {}) {
  if (!videoId || !candidate) return null;
  const existing = await readCacheRecord(videoId);
  const record = {
    videoId,
    schemaVersion: RECORD_SCHEMA_VERSION,
    synced: Boolean(candidate.syncedLyrics),
    syncedLyrics: candidate.syncedLyrics || null,
    plainLyrics: candidate.plainLyrics || null,
    instrumental: Boolean(candidate.instrumental),
    source: 'lrclib',
    offsetMs: existing?.offsetMs || 0,
    cachedAt: nowFn(),
  };
  await writeCacheRecord(record);
  return record;
}

/**
 * Persists a per-track lyric sync offset (clamped to [-10000ms, +10000ms]).
 */
export async function saveLyricsOffset(videoId, offsetMs) {
  if (!videoId) return 0;
  const safeOffset = clampOffset(offsetMs);
  const existing = (await readCacheRecord(videoId)) || {
    videoId,
    schemaVersion: RECORD_SCHEMA_VERSION,
    synced: false,
    syncedLyrics: null,
    plainLyrics: null,
    instrumental: false,
    source: 'none',
    cachedAt: Date.now(),
  };
  await writeCacheRecord({ ...existing, schemaVersion: RECORD_SCHEMA_VERSION, offsetMs: safeOffset });
  return safeOffset;
}
