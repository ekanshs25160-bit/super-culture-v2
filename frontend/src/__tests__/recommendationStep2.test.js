import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createPlayEvent,
  createFeedbackEvent,
  createImpressionBatch,
} from '../recommendation/events.js';

import {
  REC_DB_NAME,
  REC_DB_VERSION,
  HOUR_MS,
  DAY_MS,
  STORE_SCHEMAS,
  createMemoryDriver,
  createIndexedDbDriver,
  createRecStorage,
  hasMeaningfulState,
} from '../recommendation/storage.js';

import {
  MIRROR_STORAGE_KEY,
  createExplicitStateMirror,
  createMemoryMirrorBackend,
  createLocalStorageMirrorBackend,
  createCapacitorPreferencesMirrorBackend,
} from '../recommendation/mirror.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Minimal deterministic Fake IndexedDB implementation to verify `createIndexedDbDriver`
 * schema upgrade (all 6 stores + indexes) and read/write transaction flows in Node.
 */
function createFakeIndexedDB() {
  const databases = new Map();

  return {
    databases,
    open(name, version) {
      const req = {
        result: null,
        error: null,
        transaction: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      queueMicrotask(() => {
        let dbRecord = databases.get(name);
        const isUpgrade = !dbRecord || version > dbRecord.version;

        if (!dbRecord) {
          const stores = new Map();
          const db = {
            name,
            version,
            stores,
            closed: false,
            objectStoreNames: {
              contains: (s) => stores.has(s),
            },
            createObjectStore(storeName, { keyPath }) {
              const indexNamesSet = new Set();
              const indexes = new Map();
              const data = new Map();
              const storeObj = {
                name: storeName,
                keyPath,
                data,
                indexes,
                indexNames: {
                  contains: (idxName) => indexNamesSet.has(idxName),
                },
                createIndex(idxName, idxKeyPath, opts) {
                  indexNamesSet.add(idxName);
                  indexes.set(idxName, { name: idxName, keyPath: idxKeyPath, ...opts });
                },
              };
              stores.set(storeName, storeObj);
              return storeObj;
            },
            transaction(storeNames) {
              const names = Array.isArray(storeNames) ? storeNames : [storeNames];
              let pendingOps = 0;
              let finished = false;
              const tx = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                _maybeComplete() {
                  if (!finished && pendingOps === 0) {
                    finished = true;
                    queueMicrotask(() => {
                      if (typeof tx.oncomplete === 'function') tx.oncomplete();
                    });
                  }
                },
                objectStore(sName) {
                  const s = stores.get(sName);
                  if (!names.includes(sName) || !s) {
                    throw new Error(`Store ${sName} not in transaction`);
                  }
                  const runOp = (fn) => {
                    pendingOps += 1;
                    const opReq = { result: undefined, error: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      try {
                        opReq.result = fn();
                        if (typeof opReq.onsuccess === 'function') opReq.onsuccess();
                      } catch (err) {
                        opReq.error = err;
                        if (typeof opReq.onerror === 'function') opReq.onerror();
                        if (typeof tx.onerror === 'function') tx.onerror();
                      } finally {
                        pendingOps -= 1;
                        tx._maybeComplete();
                      }
                    });
                    return opReq;
                  };
                  return {
                    indexNames: s.indexNames,
                    createIndex: s.createIndex.bind(s),
                    get: (k) => runOp(() => (s.data.has(k) ? structuredClone(s.data.get(k)) : undefined)),
                    put: (rec) =>
                      runOp(() => {
                        s.data.set(rec[s.keyPath], structuredClone(rec));
                      }),
                    delete: (k) => runOp(() => s.data.delete(k)),
                    getAll: () => runOp(() => Array.from(s.data.values(), (v) => structuredClone(v))),
                    count: () => runOp(() => s.data.size),
                    clear: () => runOp(() => s.data.clear()),
                  };
                },
              };
              queueMicrotask(() => tx._maybeComplete());
              return tx;
            },
            close() {
              db.closed = true;
            },
          };
          dbRecord = { version, db };
          databases.set(name, dbRecord);
        }

        req.result = dbRecord.db;
        if (isUpgrade && typeof req.onupgradeneeded === 'function') {
          req.transaction = {
            objectStore: (sName) => dbRecord.db.stores.get(sName),
          };
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') {
          req.onsuccess({ target: req });
        }
      });

      return req;
    },
  };
}

describe('Recommendation Engine Step 2 — Storage, Compaction, Eviction Mirror & Portability', () => {
  describe('1. CRUD, Querying & IndexedDB Schema', () => {
    it('records and queries play/feedback events by sinceTs, untilTs, mood, type, and limit, plus impressions and stats', async () => {
      let now = Date.UTC(2026, 6, 1, 10, 0, 0);
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => now,
      });

      const e1 = createPlayEvent({
        id: 'evt_1',
        track: { videoId: 'v1', title: 'Nanchaku (Official Audio)', artist: 'Seedhe Maut - Topic' },
        playedMs: 185000,
        durationMs: 200000,
        endedNaturally: true,
        ts: 1000,
        mood: 'Energetic',
        origin: 'user_pick',
        platform: 'web',
      });
      const e2 = createPlayEvent({
        id: 'evt_2',
        track: { videoId: 'v2', title: 'Veridis Quo', artist: 'Daft Punk' },
        playedMs: 9000,
        durationMs: 345000,
        endedNaturally: false,
        ts: 2000,
        mood: 'Chill',
        origin: 'autoplay',
        platform: 'android',
      });
      const e3 = createFeedbackEvent({
        id: 'evt_3',
        track: { videoId: 'v1', title: 'Nanchaku', artist: 'Seedhe Maut' },
        action: 'like',
        ts: 3000,
        mood: 'Energetic',
        origin: 'library',
        platform: 'android',
      });

      await storage.recordEvent(e1);
      await storage.recordEventsBatch([e2, e3]);

      const all = await storage.getEvents();
      assert.deepEqual(
        all.map((e) => e.id),
        ['evt_1', 'evt_2', 'evt_3']
      );

      const since2000 = await storage.getEvents({ sinceTs: 2000 });
      assert.deepEqual(
        since2000.map((e) => e.id),
        ['evt_2', 'evt_3']
      );

      const until2000 = await storage.getEvents({ untilTs: 2000 });
      assert.deepEqual(
        until2000.map((e) => e.id),
        ['evt_1', 'evt_2']
      );

      // Querying with app display mood 'Chill' matches canonical 'calm'
      const calmOnly = await storage.getEvents({ mood: 'Chill' });
      assert.deepEqual(
        calmOnly.map((e) => e.id),
        ['evt_2']
      );

      const feedbackOnly = await storage.getEvents({ type: 'feedback' });
      assert.deepEqual(
        feedbackOnly.map((e) => e.id),
        ['evt_3']
      );

      const latestTwo = await storage.getEvents({ limit: 2 });
      assert.deepEqual(
        latestTwo.map((e) => e.id),
        ['evt_2', 'evt_3']
      );

      // Impressions CRUD & filtering
      const imp1 = createImpressionBatch({
        id: 'imp_1',
        shelfId: 'heavy_rotation',
        ts: 1500,
        mood: 'Chill',
        items: [{ videoId: 'v1', title: 'Nanchaku', artist: 'Seedhe Maut', score: 3.1 }],
      });
      const imp2 = createImpressionBatch({
        id: 'imp_2',
        shelfId: 'mood_picks',
        ts: 2500,
        mood: 'Energetic',
        items: [{ videoId: 'v2', title: 'Veridis Quo', artist: 'Daft Punk', score: 2.4 }],
      });

      await storage.recordImpression(imp1);
      await storage.recordImpression(imp2);

      const moodShelfImps = await storage.getImpressions({ shelfId: 'mood_picks' });
      assert.equal(moodShelfImps.length, 1);
      assert.equal(moodShelfImps[0].id, 'imp_2');

      const recentImps = await storage.getImpressions({ sinceTs: 2000 });
      assert.equal(recentImps.length, 1);
      assert.equal(recentImps[0].id, 'imp_2');

      // Default meta getters
      assert.equal(await storage.getMeta('autoplayRecsEnabled'), true);
      assert.equal(await storage.getMeta('moodTagLookupEnabled'), false);
      assert.equal(await storage.getMeta('abDayToggleEnabled'), true);
      assert.deepEqual(await storage.getMeta('seedArtists'), []);

      const stats = await storage.getStorageStats();
      assert.equal(stats.totalEvents, 3);
      assert.equal(stats.playEvents, 2);
      assert.equal(stats.feedbackEvents, 1);
      assert.equal(stats.impressionsCount, 2);
      assert.equal(stats.rollupsCount, 0);
    });

    it('creates all 6 object stores and expected indexes in createIndexedDbDriver', async () => {
      const fakeIdb = createFakeIndexedDB();
      const idbDriver = createIndexedDbDriver({ indexedDB: fakeIdb });
      const storage = createRecStorage({ driver: idbDriver });

      await storage.setMeta('seedArtists', ['seedhe maut']);
      assert.deepEqual(await storage.getMeta('seedArtists'), ['seedhe maut']);

      const createdDb = fakeIdb.databases.get(REC_DB_NAME);
      assert.ok(createdDb, 'Database superculture_recs_v1 should be created');
      assert.equal(createdDb.version, REC_DB_VERSION);

      for (const [storeName, schema] of Object.entries(STORE_SCHEMAS)) {
        const store = createdDb.db.stores.get(storeName);
        assert.ok(store, `Object store "${storeName}" must exist`);
        assert.equal(store.keyPath, schema.keyPath);
        for (const idx of schema.indexes) {
          assert.equal(
            store.indexes.has(idx.name),
            true,
            `Index "${idx.name}" on "${storeName}" must exist`
          );
        }
      }

      await storage.close();
    });
  });

  describe('2. Seed Cache & Tag Cache (Fresh vs. Stale Fallback)', () => {
    it('returns fresh at 12h, stale at 36h, and miss past 7 days for seed_cache', async () => {
      const t0 = Date.UTC(2026, 6, 1, 0, 0, 0);
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => t0,
      });

      const candidates = [{ videoId: 'MV_3Dpw-BRY', title: 'Nightcall', artist: 'Kavinsky' }];
      await storage.setSeedCache('artist::kavinsky', candidates, 'yt_up_next', t0);

      // 12 hours later -> fresh
      const at12h = await storage.getSeedCache('artist::kavinsky', {
        now: t0 + 12 * HOUR_MS,
      });
      assert.equal(at12h.status, 'fresh');
      assert.equal(at12h.entry.items.length, 1);
      assert.equal(at12h.entry.source, 'yt_up_next');

      // 36 hours later -> stale (still returns cached entry for offline/budget fallback)
      const at36h = await storage.getSeedCache('artist::kavinsky', {
        now: t0 + 36 * HOUR_MS,
      });
      assert.equal(at36h.status, 'stale');
      assert.equal(at36h.entry.items[0].videoId, 'MV_3Dpw-BRY');

      // Past 7 days (e.g. 7d + 1h) -> miss
      const past7d = await storage.getSeedCache('artist::kavinsky', {
        now: t0 + 7 * DAY_MS + HOUR_MS,
      });
      assert.equal(past7d.status, 'miss');
      assert.equal(past7d.entry, null);
    });

    it('caches empty misses ([]) in tag_cache, returning hit within 30 days and miss past 30 days', async () => {
      const t0 = Date.UTC(2026, 6, 1, 0, 0, 0);
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => t0,
      });

      // Cache an empty tag lookup miss ([]) so we do not re-query external APIs repeatedly
      await storage.setTagCache('unknown artist::obscure id', [], 'lastfm', t0);

      const within30d = await storage.getTagCache('unknown artist::obscure id', {
        now: t0 + 15 * DAY_MS,
      });
      assert.equal(within30d.status, 'hit');
      assert.equal(within30d.hit, true);
      assert.deepEqual(within30d.entry.tags, []);
      assert.equal(within30d.entry.source, 'lastfm');

      const past30d = await storage.getTagCache('unknown artist::obscure id', {
        now: t0 + 30 * DAY_MS + 1,
      });
      assert.equal(past30d.status, 'miss');
      assert.equal(past30d.hit, false);
      assert.equal(past30d.entry, null);
    });
  });

  describe('3. Retention & Compaction (runCompaction)', () => {
    it('folds >365d plays and >maxPlayEvents overflow into monthly rollups, preserves all feedback events forever, prunes >90d impressions & expired caches, and respects 24h throttle', async () => {
      const now = Date.UTC(2026, 6, 15, 12, 0, 0); // 2026-07-15
      const oldMay2025 = Date.UTC(2025, 4, 10, 18, 0, 0); // 2025-05-10 (>365d ago)

      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => now,
        maxPlayEvents: 5,
      });

      const trackSm = { videoId: 'sm1', title: 'Nanchaku', artist: 'Seedhe Maut' };

      // 1. Old (>365d) play events covering completed, autoplay completed, autoplay skipped, replayed, partial, and bounce
      const oldPlays = [
        createPlayEvent({
          id: 'old_comp',
          track: trackSm,
          playedMs: 190000,
          durationMs: 200000,
          endedNaturally: true,
          ts: oldMay2025,
          mood: 'Energetic',
          origin: 'user_pick',
        }),
        createPlayEvent({
          id: 'old_auto_comp',
          track: trackSm,
          playedMs: 195000,
          durationMs: 200000,
          endedNaturally: true,
          ts: oldMay2025 + 1000,
          mood: 'Energetic',
          origin: 'autoplay',
        }),
        createPlayEvent({
          id: 'old_auto_skip',
          track: trackSm,
          playedMs: 5000,
          durationMs: 200000,
          endedNaturally: false,
          ts: oldMay2025 + 2000,
          mood: 'Energetic',
          origin: 'autoplay',
        }),
        createPlayEvent({
          id: 'old_replay',
          track: trackSm,
          playedMs: 180000,
          durationMs: 200000,
          endedNaturally: true,
          isReplay: true,
          ts: oldMay2025 + 3000,
          mood: 'Energetic',
          origin: 'user_pick',
        }),
        createPlayEvent({
          id: 'old_partial',
          track: trackSm,
          playedMs: 70000,
          durationMs: 200000,
          endedNaturally: false,
          ts: oldMay2025 + 4000,
          mood: 'Energetic',
          origin: 'user_pick',
        }),
        createPlayEvent({
          id: 'old_bounce',
          track: trackSm,
          playedMs: 800,
          durationMs: 200000,
          endedNaturally: false,
          ts: oldMay2025 + 5000,
          mood: 'Energetic',
          origin: 'user_pick',
        }),
      ];

      // 2. Old (>365d) explicit feedback events — MUST NEVER BE DELETED
      const oldLike = createFeedbackEvent({
        id: 'old_fb_like',
        track: trackSm,
        action: 'like',
        ts: oldMay2025 - 50000,
        mood: 'Energetic',
      });
      const oldHide = createFeedbackEvent({
        id: 'old_fb_hide',
        track: { videoId: 'bad1', title: 'Spam Song', artist: 'Spam Artist' },
        action: 'hide_track',
        ts: oldMay2025 - 40000,
        mood: 'Energetic',
      });

      // 3. 7 recent play events (within 365 days, in 2026-07) — with maxPlayEvents=5, oldest 2 must compact!
      const recentBaseTs = Date.UTC(2026, 6, 10, 12, 0, 0); // 2026-07-10
      const recentPlays = [];
      for (let i = 1; i <= 7; i++) {
        recentPlays.push(
          createPlayEvent({
            id: `recent_play_${i}`,
            track: { videoId: 'dp1', title: 'Veridis Quo', artist: 'Daft Punk' },
            playedMs: 300000,
            durationMs: 345000,
            endedNaturally: true,
            ts: recentBaseTs + i * 10000,
            mood: 'Chill',
            origin: 'user_pick',
          })
        );
      }

      await storage.recordEventsBatch([...oldPlays, oldLike, oldHide, ...recentPlays]);

      // 4. Impressions: one >90d old, one recent
      await storage.recordImpression(
        createImpressionBatch({
          id: 'imp_old',
          shelfId: 'home',
          ts: now - 95 * DAY_MS,
          items: [],
        })
      );
      await storage.recordImpression(
        createImpressionBatch({
          id: 'imp_recent',
          shelfId: 'home',
          ts: now - 5 * DAY_MS,
          items: [],
        })
      );

      // 5. Seed cache (>7d vs recent) & Tag cache (>30d vs recent)
      await storage.setSeedCache('seed_expired', [], 'yt', now - 8 * DAY_MS);
      await storage.setSeedCache('seed_alive', [], 'yt', now - 2 * DAY_MS);
      await storage.setTagCache('tag_expired', ['ambient'], 'lfm', now - 31 * DAY_MS);
      await storage.setTagCache('tag_alive', ['electronic'], 'lfm', now - 10 * DAY_MS);

      const summary = await storage.runCompaction({ now });
      assert.equal(summary.skipped, false);
      // 6 old plays (>365d) + 2 overflow recent plays (7 - 5) = 8 compacted plays
      assert.equal(summary.compactedPlays, 8);
      assert.equal(summary.prunedImpressions, 1);
      assert.equal(summary.prunedSeedCache, 1);
      assert.equal(summary.prunedTagCache, 1);

      // Verify remaining events: 2 permanent old feedback events + 5 newest recent plays = 7
      const remainingEvents = await storage.getEvents();
      assert.deepEqual(
        remainingEvents.map((e) => e.id),
        [
          'old_fb_like',
          'old_fb_hide',
          'recent_play_3',
          'recent_play_4',
          'recent_play_5',
          'recent_play_6',
          'recent_play_7',
        ]
      );

      // Verify monthly rollups accuracy (bounce ignored!)
      const rollups = await storage.getRollups();
      assert.equal(rollups.length, 2);

      const may2025Rollup = rollups.find(
        (r) => r.key === '2025-05::seedhe maut::nanchaku::energetic'
      );
      assert.ok(may2025Rollup);
      assert.equal(may2025Rollup.canonicalArtist, 'seedhe maut');
      assert.equal(may2025Rollup.completed, 2);
      assert.equal(may2025Rollup.autoplayCompleted, 1);
      assert.equal(may2025Rollup.skipped, 1);
      assert.equal(may2025Rollup.autoplaySkipped, 1);
      assert.equal(may2025Rollup.replayed, 1);
      assert.equal(may2025Rollup.partial, 1);
      // playedMs sum excludes the 800ms bounce: 190000 + 195000 + 5000 + 180000 + 70000 = 640000
      assert.equal(may2025Rollup.playedMs, 640000);
      assert.equal(may2025Rollup.lastTs, oldMay2025 + 4000);

      const jul2026Rollup = rollups.find(
        (r) => r.key === '2026-07::daft punk::veridis quo::calm'
      );
      assert.ok(jul2026Rollup);
      assert.equal(jul2026Rollup.completed, 2);
      assert.equal(jul2026Rollup.playedMs, 600000);

      // Verify pruned impressions & caches
      const remainingImps = await storage.getImpressions();
      assert.deepEqual(
        remainingImps.map((i) => i.id),
        ['imp_recent']
      );
      const statsAfter = await storage.getStorageStats();
      assert.equal(statsAfter.seedCacheCount, 1);
      assert.equal(statsAfter.tagCacheCount, 1);

      // Running compaction again 2 hours later without force: true is a no-op
      const secondRun = await storage.runCompaction({ now: now + 2 * HOUR_MS });
      assert.equal(secondRun.skipped, true);
      assert.equal(secondRun.compactedPlays, 0);
    });
  });

  describe('4. Android Eviction Recovery (Empty-Overwrite Guard) & Platform Mirror Backends', () => {
    it('mirrors explicit hides/blocks/seedArtists, restores into an evicted empty DB without wiping the mirror, and wipes cleanly on clearAllHistory', async () => {
      let now = 1765000000000;
      const mirrorBackend = createMemoryMirrorBackend();
      const mirror = createExplicitStateMirror({ backend: mirrorBackend });

      const primaryStorage = createRecStorage({
        driver: createMemoryDriver(),
        mirror,
        nowFn: () => ++now,
      });

      await primaryStorage.setMeta('seedArtists', ['seedhe maut', 'burial']);
      await primaryStorage.recordEvent(
        createFeedbackEvent({
          id: 'fb_hide_track_1',
          track: { videoId: 'annoying_v1', title: 'Bad Track', artist: 'Some Guy' },
          action: 'hide_track',
          ts: ++now,
          mood: 'Energetic',
        })
      );
      await primaryStorage.recordEvent(
        createFeedbackEvent({
          id: 'fb_hide_artist_1',
          track: { videoId: 'spam_v2', title: 'Another', artist: 'Blocked Artist - Topic' },
          action: 'hide_artist',
          ts: ++now,
          mood: 'Energetic',
        })
      );
      await primaryStorage.recordEvent(
        createFeedbackEvent({
          id: 'fb_wrong_mood_1',
          track: { videoId: 'loud_v3', title: 'Heavy Metal Screamer', artist: 'Loud Band' },
          action: 'wrong_mood',
          ts: ++now,
          mood: 'Chill',
        })
      );

      // Confirm mirror is populated
      const mirroredSnapshot = await mirror.read();
      assert.ok(mirroredSnapshot);
      assert.equal(hasMeaningfulState(mirroredSnapshot), true);
      assert.deepEqual(mirroredSnapshot.seedArtists, ['seedhe maut', 'burial']);
      assert.deepEqual(mirroredSnapshot.explicitState.hiddenTrackIds, ['annoying_v1']);
      assert.deepEqual(mirroredSnapshot.explicitState.hiddenSongKeys, ['some guy::bad track']);
      assert.deepEqual(mirroredSnapshot.explicitState.hiddenArtists, ['blocked artist']);
      assert.deepEqual(mirroredSnapshot.explicitState.moodBlockedSongs, {
        calm: ['loud band::heavy metal screamer'],
      });
      assert.equal(mirroredSnapshot.explicitFeedbackEvents.length, 3);

      // Simulate Android WebView wiping IndexedDB: new empty driver attached to the SAME mirror
      const evictedStorage = createRecStorage({
        driver: createMemoryDriver(),
        mirror,
        nowFn: () => ++now,
      });

      const reconcileRes = await evictedStorage.reconcileWithMirror();
      assert.equal(reconcileRes.action, 'restored_from_mirror');

      // Confirm all explicit blocks, seed artists, and explicit feedback events are restored into IndexedDB
      const restoredExplicit = await evictedStorage.getMeta('explicitState');
      assert.deepEqual(restoredExplicit.hiddenTrackIds, ['annoying_v1']);
      assert.deepEqual(restoredExplicit.hiddenSongKeys, ['some guy::bad track']);
      assert.deepEqual(restoredExplicit.hiddenArtists, ['blocked artist']);
      assert.deepEqual(restoredExplicit.moodBlockedSongs, {
        calm: ['loud band::heavy metal screamer'],
      });
      assert.deepEqual(await evictedStorage.getMeta('seedArtists'), ['seedhe maut', 'burial']);

      const restoredEvents = await evictedStorage.getEvents({ type: 'feedback' });
      assert.equal(restoredEvents.length, 3);

      // Confirm mirror was NOT wiped
      const mirrorStillIntact = await mirror.read();
      assert.equal(hasMeaningfulState(mirrorStillIntact), true);

      // User intentionally calls clearAllHistory({ keepPreferences: false }) -> wipes BOTH IndexedDB and mirror
      await evictedStorage.clearAllHistory({ keepPreferences: false });
      assert.equal(await mirror.read(), null);
      assert.equal((await evictedStorage.getEvents()).length, 0);
      assert.deepEqual(await evictedStorage.getMeta('seedArtists'), []);

      // Subsequent startup does NOT resurrect deleted data
      const afterClearReconcile = await evictedStorage.reconcileWithMirror();
      assert.equal(afterClearReconcile.action, 'noop');
      assert.equal((await evictedStorage.getEvents()).length, 0);

      // Verify merged_with_mirror when both IDB and mirror have meaningful state and mirror is newer
      await evictedStorage.setMeta('seedArtists', ['burial']);
      await mirror.write({
        schemaVersion: 1,
        updatedAt: now + 999999,
        seedArtists: ['four tet'],
        explicitState: {
          hiddenTrackIds: ['merged_hide_1'],
          hiddenSongKeys: [],
          hiddenArtists: [],
          moodBlockedSongs: {},
        },
        explicitFeedbackEvents: [],
      });
      const mergedRes = await evictedStorage.reconcileWithMirror();
      assert.equal(mergedRes.action, 'merged_with_mirror');
      assert.deepEqual(await evictedStorage.getMeta('seedArtists'), ['burial', 'four tet']);
      assert.deepEqual((await evictedStorage.getMeta('explicitState')).hiddenTrackIds, [
        'merged_hide_1',
      ]);
    });

    it('supports keepPreferences: true during clearAllHistory and supports Capacitor Preferences & localStorage mirror adapters + Worker no-op', async () => {
      // 1. Mock @capacitor/preferences plugin adapter
      const nativePrefsMap = new Map();
      const mockCapPreferences = {
        async get({ key }) {
          return { value: nativePrefsMap.has(key) ? nativePrefsMap.get(key) : null };
        },
        async set({ key, value }) {
          nativePrefsMap.set(key, value);
        },
        async remove({ key }) {
          nativePrefsMap.delete(key);
        },
      };

      const capMirror = createExplicitStateMirror({
        backend: createCapacitorPreferencesMirrorBackend(mockCapPreferences),
      });

      const storage = createRecStorage({
        driver: createMemoryDriver(),
        mirror: capMirror,
      });

      await storage.setMeta('autoplayRecsEnabled', false);
      await storage.setMeta('seedArtists', ['aphex twin']);
      await storage.recordEvent(
        createFeedbackEvent({
          id: 'hide_tmp',
          track: { videoId: 'x1', title: 'Skip Me', artist: 'Someone' },
          action: 'hide_track',
          ts: 5000,
        })
      );

      assert.equal(nativePrefsMap.has(MIRROR_STORAGE_KEY), true);

      await storage.clearAllHistory({ keepPreferences: true });
      assert.equal((await storage.getEvents()).length, 0);
      assert.deepEqual((await storage.getMeta('explicitState')).hiddenTrackIds, []);
      assert.equal(await storage.getMeta('autoplayRecsEnabled'), false);
      assert.deepEqual(await storage.getMeta('seedArtists'), ['aphex twin']);

      const afterKeepPrefsMirror = await capMirror.read();
      assert.deepEqual(afterKeepPrefsMirror.seedArtists, ['aphex twin']);
      assert.equal(afterKeepPrefsMirror.preferences.autoplayRecsEnabled, false);
      assert.deepEqual(afterKeepPrefsMirror.explicitState.hiddenTrackIds, []);
      assert.deepEqual(afterKeepPrefsMirror.explicitFeedbackEvents, []);

      // 2. Mock localStorage adapter
      const webMap = new Map();
      const mockLocalStorage = {
        getItem: (k) => (webMap.has(k) ? webMap.get(k) : null),
        setItem: (k, v) => webMap.set(k, v),
        removeItem: (k) => webMap.delete(k),
      };
      const webMirror = createExplicitStateMirror({
        backend: createLocalStorageMirrorBackend(mockLocalStorage),
      });
      await webMirror.write({
        schemaVersion: 1,
        updatedAt: 123,
        seedArtists: ['joji'],
      });
      assert.deepEqual((await webMirror.read()).seedArtists, ['joji']);

      // 3. Default mirror in Node (no `window`) degrades safely to 'noop' without throwing
      const workerMirror = createExplicitStateMirror();
      assert.equal(await workerMirror.getBackendKind(), 'noop');
      assert.equal(await workerMirror.read(), null);
      assert.equal(await workerMirror.write({ schemaVersion: 1, updatedAt: 1 }), true);
      assert.equal(await workerMirror.clear(), true);
    });
  });

  describe('5. Export & Idempotent Import', () => {
    it('round-trips events, rollups, impressions, and meta via export/clear/import and produces zero duplicates or double-counted rollups on repeated imports', async () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);
      const oldTs = Date.UTC(2024, 10, 5, 10, 0, 0);

      const mirror = createExplicitStateMirror({ backend: createMemoryMirrorBackend() });
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        mirror,
        nowFn: () => now,
      });

      await storage.setMeta('seedArtists', ['seedhe maut']);
      await storage.setMeta('moodTagLookupEnabled', true);

      // Old play that will compact into a rollup
      await storage.recordEvent(
        createPlayEvent({
          id: 'old_export_play',
          track: { videoId: 'v_old', title: 'Archangel', artist: 'Burial' },
          playedMs: 220000,
          durationMs: 238000,
          endedNaturally: true,
          ts: oldTs,
          mood: 'Melancholic',
        })
      );
      // Recent play & feedback
      await storage.recordEvent(
        createPlayEvent({
          id: 'recent_export_play',
          track: { videoId: 'v_new', title: 'Nights', artist: 'Frank Ocean' },
          playedMs: 300000,
          durationMs: 307000,
          endedNaturally: true,
          ts: now - 10000,
          mood: 'Chill',
        })
      );
      await storage.recordEvent(
        createFeedbackEvent({
          id: 'export_hide_1',
          track: { videoId: 'v_hide', title: 'No Thanks', artist: 'Bad Act' },
          action: 'hide_track',
          ts: now - 5000,
          mood: 'Chill',
        })
      );
      await storage.recordImpression(
        createImpressionBatch({
          id: 'imp_export_1',
          shelfId: 'for_you',
          ts: now - 3000,
          items: [{ videoId: 'v_new', title: 'Nights', artist: 'Frank Ocean', score: 5 }],
        })
      );

      await storage.runCompaction({ now, force: true });

      const exported = await storage.exportData({ includeImpressions: true });
      assert.equal(exported.schemaVersion, 1);
      assert.equal(exported.events.length, 2);
      assert.equal(exported.rollups.length, 1);
      assert.equal(exported.impressions.length, 1);

      // Wipe everything completely
      await storage.clearAllHistory({ keepPreferences: false });
      assert.equal((await storage.getEvents()).length, 0);
      assert.equal((await storage.getRollups()).length, 0);

      // First import
      await storage.importData(exported);
      assert.equal((await storage.getEvents()).length, 2);
      assert.equal((await storage.getRollups()).length, 1);
      assert.equal((await storage.getImpressions()).length, 1);
      assert.deepEqual(await storage.getMeta('seedArtists'), ['seedhe maut']);
      assert.equal(await storage.getMeta('moodTagLookupEnabled'), true);
      assert.deepEqual((await storage.getMeta('explicitState')).hiddenTrackIds, ['v_hide']);
      assert.equal((await storage.getRollups())[0].completed, 1);
      assert.equal((await storage.getRollups())[0].playedMs, 220000);

      // Second import of the EXACT same JSON payload -> idempotent (zero duplicates, zero double-counting)
      await storage.importData(JSON.stringify(exported));
      assert.equal((await storage.getEvents()).length, 2);
      assert.equal((await storage.getImpressions()).length, 1);
      const rollupsAfterSecondImport = await storage.getRollups();
      assert.equal(rollupsAfterSecondImport.length, 1);
      assert.equal(rollupsAfterSecondImport[0].completed, 1);
      assert.equal(rollupsAfterSecondImport[0].playedMs, 220000);
    });

    it('rejects unsupported schemaVersion or malformed JSON payloads cleanly', async () => {
      const storage = createRecStorage({ driver: createMemoryDriver() });

      await assert.rejects(
        () => storage.importData({ schemaVersion: 99, events: [] }),
        /expected schemaVersion 1/
      );
      await assert.rejects(
        () => storage.importData(null),
        /expected schemaVersion 1/
      );
      await assert.rejects(
        () => storage.importData('{not-valid-json'),
        /Malformed JSON/
      );
    });
  });

  describe('6. Web Worker Safety Check', () => {
    it('guarantees storage.js does not reference window, document, localStorage, React, Node, or @capacitor/*', () => {
      const storagePath = path.resolve(__dirname, '../recommendation/storage.js');
      const src = fs.readFileSync(storagePath, 'utf8');

      assert.equal(/\bwindow\b/.test(src), false, 'storage.js must not reference window');
      assert.equal(/\bdocument\b/.test(src), false, 'storage.js must not reference document');
      assert.equal(/\blocalStorage\b/.test(src), false, 'storage.js must not reference localStorage');
      assert.equal(/@capacitor\//.test(src), false, 'storage.js must not import @capacitor/*');
      assert.equal(/from\s+['"]react['"]/.test(src), false, 'storage.js must not import react');
      assert.equal(/from\s+['"]node:/.test(src), false, 'storage.js must not import node:* built-ins');
    });
  });
});
