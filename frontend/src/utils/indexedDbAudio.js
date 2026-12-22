/**
 * IndexedDB Audio & Artwork Storage Utility (v2)
 * Provides persistent two-tier offline storage:
 * - `superculture_offline_audio`: Durable user downloads (never auto-evicted)
 * - `offline_artwork`: Cached cover art blobs for offline tracks
 * - `stream_cache`: Automatic LRU cache with configurable maxBytes cap
 */

const DB_NAME = 'superculture_offline_db';
const DB_VERSION = 2;
const STORE_NAME = 'superculture_offline_audio';
const ARTWORK_STORE_NAME = 'offline_artwork';
const STREAM_CACHE_STORE_NAME = 'stream_cache';

let dbPromise = null;

function getIndexedDB() {
  if (typeof window !== 'undefined' && window.indexedDB) {
    return window.indexedDB;
  }
  if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

export function resetAudioDBForTests() {
  dbPromise = null;
}

export function openAudioDB() {
  const idb = getIndexedDB();
  if (!idb) {
    return Promise.resolve(null);
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = idb.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'videoId' });
        }
        if (!db.objectStoreNames.contains(ARTWORK_STORE_NAME)) {
          db.createObjectStore(ARTWORK_STORE_NAME, { keyPath: 'videoId' });
        }
        if (!db.objectStoreNames.contains(STREAM_CACHE_STORE_NAME)) {
          const cacheStore = db.createObjectStore(STREAM_CACHE_STORE_NAME, { keyPath: 'videoId' });
          cacheStore.createIndex('by_lastAccessedAt', 'lastAccessedAt', { unique: false });
        }
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = (err) => {
        console.warn('[indexedDbAudio] openAudioDB error:', err);
        resolve(null);
      };
    } catch (err) {
      console.warn('[indexedDbAudio] openAudioDB failed:', err);
      resolve(null);
    }
  });

  return dbPromise;
}

export async function saveOfflineAudioBlob(videoId, blob, mimeType = 'audio/mp4') {
  if (!videoId || !blob) return false;
  try {
    const db = await openAudioDB();
    if (!db) return false;

    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record = {
        videoId,
        blob,
        mimeType: mimeType || blob.type || 'audio/mp4',
        size: blob.size || 0,
        timestamp: Date.now(),
      };
      const req = store.put(record);
      req.onsuccess = () => resolve(true);
      req.onerror = (err) => {
        console.warn(`[indexedDbAudio] save failed for ${videoId}:`, err);
        resolve(false);
      };
    });
  } catch (err) {
    console.warn(`[indexedDbAudio] saveOfflineAudioBlob error:`, err);
    return false;
  }
}

export async function getOfflineAudioBlob(videoId) {
  if (!videoId) return null;
  try {
    const db = await openAudioDB();
    if (!db) return null;

    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(videoId);
      req.onsuccess = () => {
        const res = req.result;
        if (res && res.blob) {
          resolve(res.blob);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function deleteOfflineAudioBlob(videoId) {
  if (!videoId) return false;
  try {
    const db = await openAudioDB();
    if (!db) return false;

    return new Promise((resolve) => {
      const stores = [STORE_NAME];
      if (db.objectStoreNames.contains(ARTWORK_STORE_NAME)) {
        stores.push(ARTWORK_STORE_NAME);
      }
      const tx = db.transaction(stores, 'readwrite');
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      const req = tx.objectStore(STORE_NAME).delete(videoId);
      if (stores.includes(ARTWORK_STORE_NAME)) {
        try {
          tx.objectStore(ARTWORK_STORE_NAME).delete(videoId);
        } catch {
          // ignore if mock does not expose secondary store
        }
      }
      if (req) {
        req.onsuccess = () => done(true);
        req.onerror = () => done(false);
      }
      tx.oncomplete = () => done(true);
      tx.onerror = () => done(false);
    });
  } catch {
    return false;
  }
}

export async function hasOfflineAudio(videoId) {
  if (!videoId) return false;
  const blob = await getOfflineAudioBlob(videoId);
  return Boolean(blob && (blob.size || 0) > 0);
}

export async function saveOfflineArtworkBlob(videoId, blob, mimeType = 'image/jpeg') {
  if (!videoId || !blob) return false;
  try {
    const db = await openAudioDB();
    if (!db || !db.objectStoreNames.contains(ARTWORK_STORE_NAME)) return false;

    return new Promise((resolve) => {
      const tx = db.transaction(ARTWORK_STORE_NAME, 'readwrite');
      const req = tx.objectStore(ARTWORK_STORE_NAME).put({
        videoId,
        blob,
        mimeType: mimeType || blob.type || 'image/jpeg',
        size: blob.size || 0,
        timestamp: Date.now(),
      });
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function getOfflineArtworkBlob(videoId) {
  if (!videoId) return null;
  try {
    const db = await openAudioDB();
    if (!db || !db.objectStoreNames.contains(ARTWORK_STORE_NAME)) return null;

    return new Promise((resolve) => {
      const tx = db.transaction(ARTWORK_STORE_NAME, 'readonly');
      const req = tx.objectStore(ARTWORK_STORE_NAME).get(videoId);
      req.onsuccess = () => resolve(req.result?.blob || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/**
 * Pure LRU eviction helper for stream cache entries.
 * Returns array of `videoId`s to delete so remaining total size <= `maxBytes`.
 */
export function selectLruEvictions(entries, maxBytes) {
  const safeMax = Math.max(0, Number(maxBytes) || 0);
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const sorted = [...entries].sort(
    (a, b) => (Number(a?.lastAccessedAt) || 0) - (Number(b?.lastAccessedAt) || 0)
  );
  let total = sorted.reduce((acc, item) => acc + Math.max(0, Number(item?.size) || 0), 0);
  const evictIds = [];
  for (const item of sorted) {
    if (total <= safeMax) break;
    if (item?.videoId) {
      evictIds.push(item.videoId);
      total -= Math.max(0, Number(item?.size) || 0);
    }
  }
  return evictIds;
}

export async function putStreamCacheBlob(videoId, blob, maxBytes = 256 * 1024 * 1024, now = Date.now()) {
  if (!videoId || !blob || maxBytes <= 0) return false;
  try {
    const db = await openAudioDB();
    if (!db || !db.objectStoreNames.contains(STREAM_CACHE_STORE_NAME)) return false;

    const record = {
      videoId,
      blob,
      size: blob.size || 0,
      lastAccessedAt: now,
    };

    return new Promise((resolve) => {
      const tx = db.transaction(STREAM_CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(STREAM_CACHE_STORE_NAME);
      store.put(record);

      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const all = Array.isArray(getAllReq.result) ? getAllReq.result : [];
        const evictIds = selectLruEvictions(all, maxBytes);
        for (const id of evictIds) {
          store.delete(id);
        }
      };

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function getStreamCacheBlob(videoId, now = Date.now()) {
  if (!videoId) return null;
  try {
    const db = await openAudioDB();
    if (!db || !db.objectStoreNames.contains(STREAM_CACHE_STORE_NAME)) return null;

    return new Promise((resolve) => {
      const tx = db.transaction(STREAM_CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(STREAM_CACHE_STORE_NAME);
      const req = store.get(videoId);
      req.onsuccess = () => {
        const entry = req.result;
        if (entry?.blob) {
          // Bump LRU access timestamp
          store.put({ ...entry, lastAccessedAt: now });
          resolve(entry.blob);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function clearStreamCache() {
  try {
    const db = await openAudioDB();
    if (!db || !db.objectStoreNames.contains(STREAM_CACHE_STORE_NAME)) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STREAM_CACHE_STORE_NAME, 'readwrite');
      const req = tx.objectStore(STREAM_CACHE_STORE_NAME).clear();
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function getOfflineStorageStats() {
  const empty = {
    downloadsBytes: 0,
    downloadsCount: 0,
    cacheBytes: 0,
    cacheCount: 0,
  };
  try {
    const db = await openAudioDB();
    if (!db) return empty;

    const readStoreStats = (storeName) =>
      new Promise((resolve) => {
        if (!db.objectStoreNames.contains(storeName)) {
          resolve({ bytes: 0, count: 0 });
          return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          const bytes = rows.reduce((sum, r) => sum + (Number(r?.size || r?.blob?.size) || 0), 0);
          resolve({ bytes, count: rows.length });
        };
        req.onerror = () => resolve({ bytes: 0, count: 0 });
      });

    const [downloads, cache] = await Promise.all([
      readStoreStats(STORE_NAME),
      readStoreStats(STREAM_CACHE_STORE_NAME),
    ]);

    return {
      downloadsBytes: downloads.bytes,
      downloadsCount: downloads.count,
      cacheBytes: cache.bytes,
      cacheCount: cache.count,
    };
  } catch {
    return empty;
  }
}

export async function clearOfflineAudioDB() {
  try {
    const db = await openAudioDB();
    if (!db) return false;

    return new Promise((resolve) => {
      const stores = [STORE_NAME];
      if (db.objectStoreNames.contains(ARTWORK_STORE_NAME)) stores.push(ARTWORK_STORE_NAME);
      const tx = db.transaction(stores, 'readwrite');
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      const req = tx.objectStore(STORE_NAME).clear();
      if (stores.includes(ARTWORK_STORE_NAME)) {
        try {
          tx.objectStore(ARTWORK_STORE_NAME).clear();
        } catch {
          // ignore if mock does not expose secondary store
        }
      }
      if (req) {
        req.onsuccess = () => done(true);
        req.onerror = () => done(false);
      }
      tx.oncomplete = () => done(true);
      tx.onerror = () => done(false);
    });
  } catch {
    return false;
  }
}
