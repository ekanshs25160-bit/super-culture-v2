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
  createMemoryDriver,
  createRecStorage,
} from '../recommendation/storage.js';

import {
  getTelemetry,
  recordLibraryFeedback,
  resetRecommendationRuntimeForTesting,
} from '../recommendation/runtime.js';

import {
  WORKER_MESSAGE_TYPES,
  createRecommendationWorkerCore,
} from '../recommendation/workerCore.js';

import { createRecommendationEngine } from '../recommendation/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DAY_MS = 86_400_000;

function assertDeepPlainSerializable(value, label) {
  const checkNoExoticTypes = (node, trail) => {
    if (node === null || typeof node !== 'object') {
      assert.notEqual(typeof node, 'function', `${label} leaked function at ${trail}`);
      if (typeof node === 'number') {
        assert.equal(Number.isFinite(node), true, `${label} leaked non-finite number at ${trail}`);
        assert.equal(Object.is(node, -0), false, `${label} leaked -0 at ${trail}`);
      }
      return;
    }
    assert.equal(node instanceof Map, false, `${label} leaked Map at ${trail}`);
    assert.equal(node instanceof Set, false, `${label} leaked Set at ${trail}`);
    if (Array.isArray(node)) {
      node.forEach((child, idx) => checkNoExoticTypes(child, `${trail}[${idx}]`));
    } else {
      for (const [k, v] of Object.entries(node)) {
        checkNoExoticTypes(v, `${trail}.${k}`);
      }
    }
  };

  checkNoExoticTypes(value, 'root');
  const cloned = structuredClone(value);
  const jsonRoundTrip = JSON.parse(JSON.stringify(value));
  assert.deepEqual(cloned, value, `${label} failed structuredClone round-trip`);
  assert.deepEqual(jsonRoundTrip, value, `${label} failed JSON round-trip`);
}

describe('Recommendation Engine Step 5 — Web Worker Core, Incremental Patching & Main-Thread Facade', () => {
  describe('1. Incremental Patching Equivalence (INIT_STATE + APPLY_EVENT vs. Full Rebuild)', () => {
    it('produces 100% identical profile summaries and ranked shelves across N base events + 5 incremental APPLY_EVENT patches vs. full N+5 INIT_STATE', () => {
      const now = new Date(2026, 6, 15, 16, 0, 0, 0).getTime();

      const baseEvents = [];
      for (let i = 0; i < 16; i++) {
        const isCalm = i % 2 === 0;
        baseEvents.push(
          createPlayEvent({
            id: `base_play_${i}`,
            track: {
              videoId: `vid_base_${i}`,
              title: `Archive Cut ${i}`,
              artist: isCalm ? `Ambient Artist ${i % 4}` : `Club Artist ${i % 4}`,
            },
            playedMs: 195000,
            durationMs: 210000,
            endedNaturally: true,
            ts: now - (20 - i) * 3_600_000,
            mood: isCalm ? 'Chill' : 'Energetic',
          })
        );
      }

      const incrementalEvents = [
        createFeedbackEvent({
          id: 'inc_1_like',
          track: { videoId: 'sm_1', title: 'Nanchaku (Official Audio)', artist: 'Seedhe Maut - Topic' },
          action: 'like',
          ts: now - 50000,
          mood: 'Energetic',
        }),
        createPlayEvent({
          id: 'inc_2_play',
          track: { videoId: 'sm_1', title: 'Nanchaku', artist: 'Seedhe Maut' },
          playedMs: 200000,
          durationMs: 205000,
          endedNaturally: true,
          ts: now - 40000,
          mood: 'Energetic',
        }),
        createFeedbackEvent({
          id: 'inc_3_wrong_mood',
          track: { videoId: 'cand_blocked_calm', title: 'Too Loud', artist: 'Rave Act' },
          action: 'wrong_mood',
          ts: now - 30000,
          mood: 'Chill',
        }),
        createFeedbackEvent({
          id: 'inc_4_hide',
          track: { videoId: 'cand_hidden_global', title: 'Never Again', artist: 'Spammer' },
          action: 'hide_track',
          ts: now - 20000,
          mood: 'Chill',
        }),
        createPlayEvent({
          id: 'inc_5_calm_play',
          track: { videoId: 'eno_1', title: 'Music for Airports', artist: 'Brian Eno' },
          playedMs: 260000,
          durationMs: 280000,
          endedNaturally: true,
          ts: now - 10000,
          mood: 'Chill',
        }),
      ];

      const coreIncremental = createRecommendationWorkerCore({ nowFn: () => now });
      const coreBatch = createRecommendationWorkerCore({ nowFn: () => now });

      // Core A: hydrate N base events, warm cache, then patch 5 incremental events
      const initA = coreIncremental.handleMessage({
        id: 1,
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: { events: baseEvents, seedArtists: ['Burial'], now },
      });
      assert.equal(initA.ok, true);

      // Warm profile cache before APPLY_EVENT to ensure invalidation works accurately
      coreIncremental.handleMessage({
        id: 2,
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'calm', variant: 'mood_blended', now },
      });
      coreIncremental.handleMessage({
        id: 3,
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'energetic', variant: 'mood_blended', now },
      });

      for (const evt of incrementalEvents) {
        const res = coreIncremental.handleMessage({
          id: `apply_${evt.id}`,
          type: WORKER_MESSAGE_TYPES.APPLY_EVENT,
          payload: { event: evt, now },
        });
        assert.equal(res.ok, true);
        assert.equal(res.result.applied, true);
      }

      // Core B: hydrate from scratch with all N + 5 events
      const initB = coreBatch.handleMessage({
        id: 100,
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: {
          events: [...baseEvents, ...incrementalEvents],
          seedArtists: ['Burial'],
          now,
        },
      });
      assert.equal(initB.ok, true);

      const candidates = [
        {
          videoId: 'cand_blocked_calm',
          title: 'Too Loud',
          artist: 'Rave Act',
          seedSongKey: 'brian eno::music for airports',
          seedTitle: 'Music for Airports',
          rankInSeed: 0,
        },
        {
          videoId: 'cand_hidden_global',
          title: 'Never Again',
          artist: 'Spammer',
          seedSongKey: 'brian eno::music for airports',
          seedTitle: 'Music for Airports',
          rankInSeed: 1,
        },
        ...Array.from({ length: 18 }, (_, k) => ({
          videoId: `rec_cand_${k}`,
          title: `Suggested Track ${k}`,
          artist: `Discovery Artist ${Math.floor(k / 2)}`,
          seedSongKey:
            k % 2 === 0
              ? 'brian eno::music for airports'
              : 'seedhe maut::nanchaku',
          seedTitle: k % 2 === 0 ? 'Music for Airports' : 'Nanchaku',
          rankInSeed: k,
        })),
      ];

      for (const mood of ['calm', 'energetic', 'unspecified']) {
        const sumA = coreIncremental.handleMessage({
          id: `sumA_${mood}`,
          type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
          payload: { activeMood: mood, variant: 'mood_blended', now },
        });
        const sumB = coreBatch.handleMessage({
          id: `sumB_${mood}`,
          type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
          payload: { activeMood: mood, variant: 'mood_blended', now },
        });
        assert.deepEqual(sumA.result, sumB.result);

        const rankA = coreIncremental.handleMessage({
          id: `rankA_${mood}`,
          type: WORKER_MESSAGE_TYPES.RANK_CANDIDATES,
          payload: {
            candidates,
            activeMood: mood,
            variant: 'mood_blended',
            rngSeed: `seed_${mood}`,
            now,
          },
        });
        const rankB = coreBatch.handleMessage({
          id: `rankB_${mood}`,
          type: WORKER_MESSAGE_TYPES.RANK_CANDIDATES,
          payload: {
            candidates,
            activeMood: mood,
            variant: 'mood_blended',
            rngSeed: `seed_${mood}`,
            now,
          },
        });
        assert.deepEqual(rankA.result, rankB.result);
      }
    });
  });

  describe('2. Calendar Day-Rollover Decay Recompute', () => {
    it('rebuilds decay cleanly on 30-day rollover during APPLY_EVENT, updating hydratedDateKey and decaying 30-day-old weight by 0.5', () => {
      let currentNow = new Date(2026, 5, 1, 12, 0, 0, 0).getTime(); // 2026-06-01 local
      const core = createRecommendationWorkerCore({ nowFn: () => currentNow });

      const day1Like = createFeedbackEvent({
        id: 'day1_like',
        track: { videoId: 'v_day1', title: 'June Track', artist: 'June Artist' },
        action: 'like',
        ts: currentNow,
      });

      const initRes = core.handleMessage({
        id: 1,
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: { events: [day1Like] },
      });
      assert.equal(initRes.result.hydratedDateKey, '2026-06-01');

      // Advance clock by exact 30-day half-life (2026-07-01 local)
      currentNow += 30 * DAY_MS;

      const day31Like = createFeedbackEvent({
        id: 'day31_like',
        track: { videoId: 'v_day31', title: 'July Track', artist: 'July Artist' },
        action: 'like',
        ts: currentNow,
      });

      const applyRes = core.handleMessage({
        id: 2,
        type: WORKER_MESSAGE_TYPES.APPLY_EVENT,
        payload: { event: day31Like },
      });
      assert.equal(applyRes.result.hydratedDateKey, '2026-07-01');

      const summary = core.handleMessage({
        id: 3,
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'unspecified', variant: 'global_only' },
      }).result;

      assert.equal(summary.hydratedDateKey, '2026-07-01');
      const julySeed = summary.topSeeds.find((s) => s.videoId === 'v_day31');
      const juneSeed = summary.topSeeds.find((s) => s.videoId === 'v_day1');
      assert.ok(julySeed && juneSeed);
      assert.equal(julySeed.score, 1.0);
      assert.ok(
        Math.abs(juneSeed.score - 0.5) < 1e-9,
        `Expected 30-day-old seed score to decay to 0.5, got ${juneSeed.score}`
      );
    });
  });

  describe('3. Structured-Clone & JSON Serialization Safety Across All RPC Responses', () => {
    it('ensures every RPC response contains zero Maps, Sets, or functions and round-trips structuredClone and JSON cleanly', () => {
      const now = new Date(2026, 6, 20, 14, 0, 0, 0).getTime();
      const core = createRecommendationWorkerCore({ nowFn: () => now });

      const initResp = core.handleMessage({
        id: 'r1',
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: {
          events: [
            createFeedbackEvent({
              id: 's_like_1',
              track: { videoId: 'v1', title: 'Xtal', artist: 'Aphex Twin' },
              action: 'like',
              ts: now - 5000,
            }),
          ],
          seedArtists: ['Aphex Twin'],
          now,
        },
      });
      assertDeepPlainSerializable(initResp, 'INIT_STATE');

      const applyResp = core.handleMessage({
        id: 'r2',
        type: WORKER_MESSAGE_TYPES.APPLY_EVENT,
        payload: {
          event: createPlayEvent({
            id: 's_play_1',
            track: { videoId: 'v1', title: 'Xtal', artist: 'Aphex Twin' },
            playedMs: 250000,
            durationMs: 290000,
            endedNaturally: true,
            ts: now,
          }),
          now,
        },
      });
      assertDeepPlainSerializable(applyResp, 'APPLY_EVENT');

      const updateLibResp = core.handleMessage({
        id: 'r3',
        type: WORKER_MESSAGE_TYPES.UPDATE_LIBRARY,
        payload: {
          likedTracks: [{ videoId: 'v2', title: 'Archangel', artist: 'Burial' }],
          now,
        },
      });
      assertDeepPlainSerializable(updateLibResp, 'UPDATE_LIBRARY');

      const summaryResp = core.handleMessage({
        id: 'r4',
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'calm', variant: 'mood_blended', now },
      });
      assertDeepPlainSerializable(summaryResp, 'GET_PROFILE_SUMMARY');

      const rankResp = core.handleMessage({
        id: 'r5',
        type: WORKER_MESSAGE_TYPES.RANK_CANDIDATES,
        payload: {
          candidates: [
            {
              videoId: 'c1',
              title: 'Windowlicker',
              artist: 'Aphex Twin',
              seedSongKey: 'aphex twin::xtal',
              seedTitle: 'Xtal',
              rankInSeed: 0,
            },
            {
              videoId: 'c2',
              title: 'Untrue',
              artist: 'Burial',
              seedSongKey: 'burial::archangel',
              seedTitle: 'Archangel',
              rankInSeed: 1,
            },
            {
              videoId: 'c3',
              title: 'Raver',
              artist: 'Burial',
              seedSongKey: 'burial::archangel',
              seedTitle: 'Archangel',
              rankInSeed: 2,
            },
            {
              videoId: 'c4',
              title: 'Ghost Hardware',
              artist: 'Burial',
              seedSongKey: 'burial::archangel',
              seedTitle: 'Archangel',
              rankInSeed: 3,
            },
          ],
          rngSeed: 'serial_test',
          now,
        },
      });
      assertDeepPlainSerializable(rankResp, 'RANK_CANDIDATES');

      const autoplayResp = core.handleMessage({
        id: 'r6',
        type: WORKER_MESSAGE_TYPES.PICK_AUTOPLAY_NEXT,
        payload: {
          rankedCandidates: rankResp.result.madeForYou,
          excludeVideoIds: ['c1'],
          recentArtists: ['Aphex Twin'],
        },
      });
      assertDeepPlainSerializable(autoplayResp, 'PICK_AUTOPLAY_NEXT');
      assert.equal(autoplayResp.result.nextTrack.canonicalArtist, 'burial');

      const evalResp = core.handleMessage({
        id: 'r7',
        type: WORKER_MESSAGE_TYPES.RUN_EVAL,
        payload: {
          likes: [{ videoId: 'v1', title: 'Xtal', artist: 'Aphex Twin' }],
          impressions: [
            createImpressionBatch({
              id: 'imp_s1',
              shelfId: 'made_for_you',
              items: [{ videoId: 'c1', title: 'Windowlicker', artist: 'Aphex Twin' }],
            }),
          ],
          now,
        },
      });
      assertDeepPlainSerializable(evalResp, 'RUN_EVAL');

      const resetResp = core.handleMessage({
        id: 'r8',
        type: WORKER_MESSAGE_TYPES.RESET_STATE,
        payload: { keepPreferences: false, now },
      });
      assertDeepPlainSerializable(resetResp, 'RESET_STATE');
    });
  });

  describe('4. Main-Thread Facade (index.js) With Mock Worker, Crash Recovery, Fallback & Runtime Sync', () => {
    it('correlates concurrent out-of-order Worker RPCs, recovers seamlessly if worker.onerror fires, and rejects on terminate()', async () => {
      const now = new Date(2026, 6, 20, 12, 0, 0, 0).getTime();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => now,
      });

      await storage.recordEvent(
        createFeedbackEvent({
          id: 'pre_like',
          track: { videoId: 'v_pre', title: 'Nanchaku', artist: 'Seedhe Maut' },
          action: 'like',
          ts: now - 5000,
          mood: 'Energetic',
        })
      );

      let latestMockWorker = null;
      let pauseResponses = false;
      class MockAsyncWorker {
        constructor() {
          this.core = createRecommendationWorkerCore({ nowFn: () => now });
          this.onmessage = null;
          this.onerror = null;
          this.terminated = false;
          this.receivedMessages = [];
          latestMockWorker = this;
        }

        postMessage(msg) {
          if (this.terminated) return;
          // Enforce real structuredClone across the boundary just like a browser Worker
          const wireIn = structuredClone(msg);
          this.receivedMessages.push(wireIn);
          if (pauseResponses) return;

          // Reply with slight jitter so concurrent requests resolve out-of-order by ID
          const delay = wireIn.id % 2 === 0 ? 2 : 8;
          setTimeout(() => {
            if (this.terminated || typeof this.onmessage !== 'function') return;
            const resp = this.core.handleMessage(wireIn);
            this.onmessage({ data: structuredClone(resp) });
          }, delay);
        }

        terminate() {
          this.terminated = true;
        }
      }

      const engine = createRecommendationEngine({
        storage,
        WorkerClass: MockAsyncWorker,
        nowFn: () => now,
        subscribeToRuntime: false,
      });

      assert.equal(engine.isUsingWorker(), true);

      // Concurrent initEngine calls share the exact same in-flight INIT_STATE RPC
      const [init1, init2] = await Promise.all([
        engine.initEngine(),
        engine.initEngine(),
      ]);
      assert.deepEqual(init1, init2);
      assert.equal(init1.totalEvents, 1);
      assert.equal(
        latestMockWorker.receivedMessages.filter(
          (m) => m.type === WORKER_MESSAGE_TYPES.INIT_STATE
        ).length,
        1
      );

      // Concurrent out-of-order RPC correlation
      const [calmSum, energeticSum, rankOut] = await Promise.all([
        engine.getProfileSummary({ activeMood: 'calm', variant: 'mood_blended' }),
        engine.getProfileSummary({ activeMood: 'energetic', variant: 'mood_blended' }),
        engine.rankCandidates({
          candidates: [
            {
              videoId: 'c_kr',
              title: 'Hola Amigo',
              artist: 'KR$NA',
              seedSongKey: 'seedhe maut::nanchaku',
              seedTitle: 'Nanchaku',
              rankInSeed: 0,
            },
          ],
          activeMood: 'energetic',
          rngSeed: 'worker_rpc_test',
        }),
      ]);

      assert.equal(calmSum.activeMood, 'calm');
      assert.equal(energeticSum.activeMood, 'energetic');
      assert.equal(rankOut.madeForYou.length, 1);
      assert.equal(rankOut.madeForYou[0].videoId, 'c_kr');

      // Simulate mid-flight worker.onerror crash -> should transparently recover via in-process fallbackCore!
      pauseResponses = true;
      const inFlightAfterCrash = engine.getProfileSummary({ activeMood: 'energetic' });
      latestMockWorker.onerror(new Error('Simulated Android WebView worker crash'));

      const recoveredSummary = await inFlightAfterCrash;
      assert.equal(engine.isUsingWorker(), false);
      assert.equal(recoveredSummary.topSeeds[0].songKey, 'seedhe maut::nanchaku');

      // Verify explicit terminate() rejects pending worker RPCs cleanly
      pauseResponses = true;
      const engine2 = createRecommendationEngine({
        storage,
        WorkerClass: MockAsyncWorker,
        nowFn: () => now,
        subscribeToRuntime: false,
      });
      const pendingBeforeTerminate = engine2.initEngine();
      engine2.terminate();
      await assert.rejects(pendingBeforeTerminate, /terminated/i);
    });

    it('falls back automatically when Worker is unavailable or throws, re-hydrates on importData, and patches live runtime telemetry events', async () => {
      let wall = new Date(2026, 6, 20, 15, 0, 0, 0).getTime();
      let mono = 0;

      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => wall,
      });
      resetRecommendationRuntimeForTesting({
        storage,
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      class ThrowingWorker {
        constructor() {
          throw new Error('Workers disabled in restricted environment');
        }
      }

      const engine = createRecommendationEngine({
        storage,
        WorkerClass: ThrowingWorker,
        nowFn: () => wall,
        subscribeToRuntime: true,
      });

      assert.equal(engine.isUsingWorker(), false);
      await engine.initEngine();

      // 1. Live runtime feedback & telemetry.flush() automatically forward to engine via onEventRecorded -> APPLY_EVENT!
      await recordLibraryFeedback({
        track: { videoId: 'rt_1', title: 'Veridis Quo', artist: 'Daft Punk' },
        action: 'like',
        origin: 'library',
        ts: wall,
      });

      const telemetry = getTelemetry();
      telemetry.startSession(
        { videoId: 'rt_2', title: 'Nightcall', artist: 'Kavinsky' },
        { origin: 'user_pick', durationMs: 252000 }
      );
      telemetry.setPlaying(true);
      mono += 240000;
      wall += 240000;
      telemetry.flush({ endedNaturally: true });

      // Give async storage.recordEvent + fire-and-forget runtime listener a tick to settle
      await new Promise((r) => setTimeout(r, 15));

      const liveSummary = await engine.getProfileSummary({ activeMood: 'unspecified' });
      const seedKeys = liveSummary.topSeeds.map((s) => s.songKey);
      assert.equal(seedKeys.includes('daft punk::veridis quo'), true);
      assert.equal(seedKeys.includes('kavinsky::nightcall'), true);

      // 2. Export -> clearAllHistory -> verify empty -> importData -> verify worker immediately re-hydrated!
      const backup = await engine.exportData();
      await engine.clearAllHistory({ keepPreferences: false });

      const emptySummary = await engine.getProfileSummary({ activeMood: 'unspecified' });
      assert.equal(emptySummary.isColdStart, true);
      assert.equal(emptySummary.topSeeds.length, 0);

      await engine.importData(backup);
      const restoredSummary = await engine.getProfileSummary({ activeMood: 'unspecified' });
      assert.equal(restoredSummary.isColdStart, false);
      assert.equal(restoredSummary.topSeeds.length, 2);

      engine.terminate();
      resetRecommendationRuntimeForTesting();
    });
  });

  describe('5. Worker Purity Check', () => {
    it('guarantees workerCore.js and recommendation.worker.js have zero references to DOM, storage, React, Node, or Capacitor APIs', () => {
      const recDir = path.resolve(__dirname, '../recommendation');
      for (const fileName of ['workerCore.js', 'recommendation.worker.js']) {
        const src = fs.readFileSync(path.join(recDir, fileName), 'utf8');
        assert.equal(/\bwindow\b/.test(src), false, `${fileName} must not reference window`);
        assert.equal(/\bdocument\b/.test(src), false, `${fileName} must not reference document`);
        assert.equal(/\blocalStorage\b/.test(src), false, `${fileName} must not reference localStorage`);
        assert.equal(/@capacitor\//.test(src), false, `${fileName} must not import @capacitor/*`);
        assert.equal(/from\s+['"]react['"]/.test(src), false, `${fileName} must not import react`);
        assert.equal(/from\s+['"]node:/.test(src), false, `${fileName} must not import node:* built-ins`);
      }

      const workerCoreSrc = fs.readFileSync(path.join(recDir, 'workerCore.js'), 'utf8');
      assert.equal(/\bself\b/.test(workerCoreSrc), false, 'workerCore.js must not reference Worker global self');
    });
  });
});
