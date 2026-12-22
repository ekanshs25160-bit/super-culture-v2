import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createPlayEvent,
  createFeedbackEvent,
  createImpressionBatch,
} from '../recommendation/events.js';
import {
  createRecStorage,
  createMemoryDriver,
  DAY_MS,
} from '../recommendation/storage.js';
import {
  createExplicitStateMirror,
  createMemoryMirrorBackend,
} from '../recommendation/mirror.js';
import {
  createMoodState,
  isMoodStale,
} from '../recommendation/moodState.js';
import { createPlaybackTelemetry } from '../recommendation/telemetry.js';
import { createRecommendationEngine } from '../recommendation/index.js';
import { createMusicBrainzTagAdapter } from '../recommendation/tagAdapter.js';

function createVirtualClock(initialTs = Date.UTC(2026, 0, 2, 10, 0, 0)) {
  let nowTs = initialTs;
  let monoMs = 1_000;
  const sleeps = [];
  return {
    nowFn: () => nowTs,
    monoNowFn: () => monoMs,
    advanceWallMs: (ms) => {
      nowTs += ms;
      return nowTs;
    },
    advanceMonoMs: (ms) => {
      monoMs += ms;
      return monoMs;
    },
    sleepFn: async (ms) => {
      sleeps.push(ms);
      nowTs += Math.max(0, Number(ms) || 0);
      monoMs += Math.max(0, Number(ms) || 0);
    },
    sleeps,
  };
}

describe('Step 8: End-to-End Multi-Day Recommendation Lifecycle', () => {
  it('runs Cold Start -> Active Listening/Scrubbing/Loop Cap -> Stale Mood -> Calm vs Energetic Separation -> 429 Stale Cache -> Autoplay Exclusions -> 365d Compaction & Android Eviction Recovery -> Idempotent Export/Import & Eval', async () => {
    // Start on an even day of year (Jan 2, 2026) so A/B toggle selects 'mood_blended'
    const clock = createVirtualClock(Date.UTC(2026, 0, 2, 10, 0, 0));
    const mirrorBackend = createMemoryMirrorBackend();
    const mirror = createExplicitStateMirror({ backend: mirrorBackend });
    const storage = createRecStorage({
      driver: createMemoryDriver(),
      mirror,
      nowFn: clock.nowFn,
    });

    // Optional MusicBrainz tag adapter (off by default — must record 0 calls)
    let mbCalls = 0;
    const tagAdapter = createMusicBrainzTagAdapter({
      storage,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
      fetchJson: async () => {
        mbCalls += 1;
        return { recordings: [] };
      },
    });

    let failWith429 = false;
    const upNextCalls = [];
    const searchCalls = [];

    const mockYtAdapters = {
      fetchUpNext: async (seedVid) => {
        upNextCalls.push(seedVid);
        if (failWith429) {
          const err = new Error('HTTP 429 Too Many Requests');
          err.status = 429;
          throw err;
        }

        // Calm seed emits Track A (to be marked wrong_mood in calm), Artist B (to be hidden globally),
        // Calm Artist tracks (with 3 tracks by same artist to assert max-2 cap), and diverse alts.
        if (String(seedVid).startsWith('calm-seed-')) {
          return {
            tracks: [
              {
                videoId: 'track-a-vid',
                title: 'Track A Crossover',
                artist: 'Bridge Artist',
                durationMs: 210_000,
              },
              {
                videoId: 'artist-b-vid-1',
                title: 'Blocked Song One',
                artist: 'Blocked Artist B',
                durationMs: 205_000,
              },
              {
                videoId: 'calm-cand-1',
                title: 'Monsoon Acoustic One',
                artist: 'Calm Artist One',
                durationMs: 215_000,
              },
              {
                videoId: 'calm-cand-2',
                title: 'Monsoon Acoustic Two',
                artist: 'Calm Artist One',
                durationMs: 218_000,
              },
              {
                videoId: 'calm-cand-3',
                title: 'Monsoon Acoustic Three',
                artist: 'Calm Artist One', // 3rd track by Calm Artist One -> diversity cap max 2!
                durationMs: 220_000,
              },
              {
                videoId: 'calm-cand-4',
                title: 'Quiet River',
                artist: 'Calm Artist Two',
                durationMs: 208_000,
              },
              {
                videoId: 'calm-cand-5',
                title: 'Soft Lanterns',
                artist: 'Calm Artist Three',
                durationMs: 202_000,
              },
              {
                videoId: 'calm-cand-6',
                title: 'Midnight Rain',
                artist: 'Calm Artist Four',
                durationMs: 224_000,
              },
            ],
          };
        }

        // Energetic seed also emits Track A and Artist B plus energetic-only tracks
        return {
          tracks: [
            {
              videoId: 'track-a-vid',
              title: 'Track A Crossover',
              artist: 'Bridge Artist',
              durationMs: 210_000,
            },
            {
              videoId: 'artist-b-vid-2',
              title: 'Blocked Song Two',
              artist: 'Blocked Artist B',
              durationMs: 205_000,
            },
            {
              videoId: 'en-cand-1',
              title: 'Bassline Surge',
              artist: 'Energetic Artist One',
              durationMs: 198_000,
            },
            {
              videoId: 'en-cand-2',
              title: 'Neon Sprint',
              artist: 'Energetic Artist Two',
              durationMs: 195_000,
            },
            {
              videoId: 'en-cand-3',
              title: 'Turbo Pulse',
              artist: 'Energetic Artist Three',
              durationMs: 204_000,
            },
            {
              videoId: 'en-cand-4',
              title: 'Street Runner',
              artist: 'Energetic Artist Four',
              durationMs: 212_000,
            },
          ],
        };
      },

      searchMusic: async (query) => {
        searchCalls.push(query);
        if (failWith429) {
          const err = new Error('HTTP 429 Too Many Requests');
          err.status = 429;
          throw err;
        }
        return {
          tracks: [
            {
              videoId: `search-${query.replace(/\s+/g, '-')}-1`,
              title: `Discovery Track (${query})`,
              artist: query,
              durationMs: 215_000,
            },
            {
              videoId: `search-${query.replace(/\s+/g, '-')}-1-vid`,
              title: `Discovery Track (${query}) (Official Music Video)`,
              artist: `${query} VEVO`,
              durationMs: 217_000,
            },
            {
              videoId: `search-${query.replace(/\s+/g, '-')}-mix`,
              title: '2 Hours Non-Stop Party Mix', // filtered out!
              artist: 'Mix Channel',
              durationMs: 210_000,
            },
          ],
        };
      },
    };

    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null, // deterministic in-process workerCore
      ytAdapters: mockYtAdapters,
      tagAdapter,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
      randomFn: () => 0.5,
      subscribeToRuntime: false,
    });

    // Lock A/B day toggle OFF during deterministic mood separation assertions so every day is mood_blended
    await storage.setMeta('abDayToggleEnabled', false);

    // =========================================================================
    // 1. Cold Start -> Seed Artists
    // =========================================================================
    const initState = await engine.initEngine();
    assert.equal(initState.isColdStart, true);

    await engine.setSeedArtists(['Seedhe Maut', 'Prateek Kuhad', 'AR Rahman']);
    const coldRecs = await engine.getRecommendations({
      activeMood: 'unspecified',
      feedEpoch: 0,
    });

    assert.ok(searchCalls.length >= 3, 'Cold start must search chosen seed artists');
    assert.ok(coldRecs.madeForYou.length >= 3);
    assert.ok(
      coldRecs.madeForYou.every((t) => t.source === 'cold_start'),
      'Cold start candidates must carry source: cold_start'
    );
    assert.ok(
      coldRecs.madeForYou.every((t) => !t.title.toLowerCase().includes('2 hours non-stop')),
      'Non-song mixes must be filtered out'
    );
    assert.equal(mbCalls, 0, 'MusicBrainz tag adapter must stay OFF by default');

    // =========================================================================
    // 2. Active Listening, Scrubbing, Loop Cap, Stale Mood & Mood Separation
    // =========================================================================
    let currentMoodState = createMoodState('energetic', clock.nowFn());
    const recordedViaTelemetry = [];
    const telemetry = createPlaybackTelemetry({
      onEvent: async (evt) => {
        recordedViaTelemetry.push(evt);
        await engine.recordEvent(evt);
      },
      getMoodState: () => currentMoodState,
      getVariant: () => 'mood_blended',
      getPlatform: () => 'android',
      nowFn: clock.nowFn,
      monoNowFn: clock.monoNowFn,
    });

    // 2a. Scrubbed 5s skip (play 5s -> seek to end -> switch track) MUST log 'skipped', never 'completed'
    telemetry.startSession(
      { videoId: 'scrub-1', title: 'Scrubbed Song', artist: 'Skip Artist' },
      { origin: 'user_pick', durationMs: 200_000 }
    );
    telemetry.setPlaying(true);
    clock.advanceMonoMs(5_000);
    telemetry.setSeeking(true);
    clock.advanceMonoMs(180_000); // seeking time must NOT count!
    telemetry.setSeeking(false);
    telemetry.flush({ endedNaturally: false });

    const scrubEvt = recordedViaTelemetry.find((e) => e.videoId === 'scrub-1');
    assert.equal(scrubEvt.playedMs, 5_000);
    assert.equal(scrubEvt.outcome, 'skipped');
    assert.equal(scrubEvt.mood, 'energetic');
    assert.equal(scrubEvt.platform, 'android');

    // 2b. 20x Repeat-One loop on one track (must be capped so it doesn't dominate diverse artist likes)
    telemetry.startSession(
      { videoId: 'loop-1', title: 'Loop Track', artist: 'Loop Artist' },
      { origin: 'user_pick', durationMs: 180_000 }
    );
    telemetry.setPlaying(true);
    for (let i = 0; i < 20; i++) {
      clock.advanceMonoMs(180_000);
      telemetry.onLoop();
    }
    telemetry.flush({ endedNaturally: false });

    // 2c. 15 additional energetic plays (including autoplay completions) -> alpha must hit 0.85
    for (let i = 1; i <= 15; i++) {
      const origin = i % 3 === 0 ? 'autoplay' : 'user_pick';
      await engine.recordEvent(
        createPlayEvent({
          track: {
            videoId: `en-seed-${i}`,
            title: `Energy Hit ${i}`,
            artist: `Energetic Artist ${(i % 5) + 1}`,
          },
          playedMs: 195_000,
          durationMs: 200_000,
          endedNaturally: true,
          mood: 'energetic',
          origin,
          platform: 'web',
          ts: clock.nowFn() - 10 * DAY_MS + i * 1_000,
        })
      );
    }

    const energeticProfile = await engine.getProfileSummary({
      activeMood: 'energetic',
      variant: 'mood_blended',
    });
    assert.equal(energeticProfile.alpha, 0.85);

    // Confirm diverse energetic artist wasn't drowned out by 20x loop track
    const loopSeed = energeticProfile.topSeeds.find((s) => s.canonicalArtist === 'loop artist');
    const enSeed = energeticProfile.topSeeds.find((s) => s.canonicalArtist.startsWith('energetic artist'));
    assert.ok(enSeed, 'Energetic artists must appear in topSeeds despite 20x loop on one track');
    if (loopSeed) {
      assert.ok(loopSeed.score <= 1.0, 'Normalized scores stay bounded in [-1, 1]');
    }

    // 2d. Advance clock 4h 10m -> energetic mood is now stale/expired!
    clock.advanceWallMs(4 * 3_600_000 + 10 * 60_000);
    assert.equal(isMoodStale(currentMoodState, clock.nowFn()), true);

    telemetry.startSession(
      { videoId: 'stale-play-1', title: 'After Expiry Song', artist: 'Neutral Artist' },
      { origin: 'user_pick', durationMs: 200_000 }
    );
    telemetry.setPlaying(true);
    clock.advanceMonoMs(190_000);
    telemetry.flush({ endedNaturally: true });
    // Yield microtask for async onEvent persistence
    await new Promise((r) => setTimeout(r, 0));

    const stalePlayEvt = recordedViaTelemetry.find((e) => e.videoId === 'stale-play-1');
    assert.equal(stalePlayEvt.mood, 'unspecified', 'Expired mood must stamp unspecified');

    // 2e. Switch mood to 'calm', log 15 calm plays + mark Track A as wrong_mood (calm) + Artist B as hide_artist
    currentMoodState = createMoodState('calm', clock.nowFn());
    for (let i = 1; i <= 15; i++) {
      await engine.recordEvent(
        createPlayEvent({
          track: {
            videoId: `calm-seed-${i}`,
            title: `Calm Acoustic ${i}`,
            artist: i <= 6 ? 'Calm Artist One' : `Calm Artist ${(i % 4) + 1}`,
          },
          playedMs: 210_000,
          durationMs: 215_000,
          endedNaturally: true,
          mood: 'calm',
          origin: 'user_pick',
          platform: 'android',
          ts: clock.nowFn() - 10 * DAY_MS + i * 1_000,
        })
      );
    }

    await engine.recordEvent(
      createFeedbackEvent({
        track: {
          videoId: 'track-a-vid',
          title: 'Track A Crossover',
          artist: 'Bridge Artist',
        },
        action: 'wrong_mood',
        mood: 'calm',
        origin: 'rec_shelf',
        platform: 'android',
        ts: clock.nowFn(),
      })
    );
    await engine.recordEvent(
      createFeedbackEvent({
        track: {
          videoId: 'artist-b-vid-1',
          title: 'Blocked Song One',
          artist: 'Blocked Artist B',
        },
        action: 'hide_artist',
        mood: 'calm',
        origin: 'rec_shelf',
        platform: 'android',
        ts: clock.nowFn(),
      })
    );

    const calmRecs = await engine.getRecommendations({
      activeMood: 'calm',
      feedEpoch: 1,
    });
    assert.equal(calmRecs.profileSummary.alpha, 0.85);
    assert.ok(
      calmRecs.madeForYou.every((t) => t.videoId !== 'track-a-vid'),
      'Track A marked wrong_mood in calm must be excluded under calm'
    );
    assert.ok(
      calmRecs.madeForYou.every((t) => t.canonicalArtist !== 'blocked artist b'),
      'Hidden Artist B must be excluded under calm'
    );
    const calmArtistOneCount = calmRecs.madeForYou.filter(
      (t) => t.canonicalArtist === 'calm artist one'
    ).length;
    assert.ok(calmArtistOneCount <= 2, 'Max 2 tracks per canonical artist must hold');
    assert.ok(
      calmRecs.madeForYou[0].canonicalArtist.startsWith('calm artist'),
      'Calm artists must outrank energetic-only artists in calm mood'
    );

    // Under energetic: Track A MUST still be eligible, while Artist B stays globally hidden!
    const energeticRecs = await engine.getRecommendations({
      activeMood: 'energetic',
      feedEpoch: 1,
    });
    assert.ok(
      energeticRecs.madeForYou.some((t) => t.videoId === 'track-a-vid'),
      'Track A marked wrong_mood ONLY in calm must stay eligible in energetic'
    );
    assert.ok(
      energeticRecs.madeForYou.every((t) => t.canonicalArtist !== 'blocked artist b'),
      'Globally hidden Artist B must stay excluded in energetic too'
    );

    // =========================================================================
    // 3. YouTube 429 Backoff + 36h Stale Cache Resilience
    // =========================================================================
    clock.advanceWallMs(36 * 3_600_000);
    failWith429 = true;
    clock.sleeps.length = 0;

    const staleRecs = await engine.getRecommendations({
      activeMood: 'calm',
      feedEpoch: 2,
    });
    assert.ok(staleRecs.diagnostics.staleCacheHits > 0, 'Must serve stale cache on 429');
    assert.ok(staleRecs.diagnostics.inCooldown === true, '429 must persist cooldown');
    assert.ok(staleRecs.madeForYou.length > 0, 'Shelf must stay populated from stale cache');
    const budgetState = await storage.getMeta('ytBudgetState');
    assert.ok(budgetState.cooldownUntil > clock.nowFn());

    failWith429 = false;

    // =========================================================================
    // 4. Autoplay Session Exclusion Across 3 Consecutive Transitions
    // =========================================================================
    const exclVids = [];
    const exclKeys = [];
    const recentArtists = [];
    for (let step = 0; step < 3; step++) {
      const nextTrack = await engine.getAutoplayNext({
        excludeVideoIds: exclVids,
        excludeSongKeys: exclKeys,
        recentArtists,
      });
      assert.ok(nextTrack && nextTrack.videoId, `Autoplay step ${step + 1} must pick a track`);
      assert.ok(!exclVids.includes(nextTrack.videoId), 'Autoplay must never repeat a session track');
      if (recentArtists.length > 0) {
        assert.notEqual(
          nextTrack.canonicalArtist,
          recentArtists[0],
          'Autoplay should prefer a different artist than the immediately preceding track'
        );
      }
      exclVids.push(nextTrack.videoId);
      exclKeys.push(nextTrack.songKey);
      recentArtists.unshift(nextTrack.canonicalArtist);
    }

    // =========================================================================
    // 5. 365-Day Retention Compaction + Android WebView Eviction Recovery
    // =========================================================================
    const oldTs = clock.nowFn() - 400 * DAY_MS;
    await storage.recordEvent(
      createPlayEvent({
        track: { videoId: 'ancient-play-1', title: 'Old Classic', artist: 'Old Artist' },
        playedMs: 210_000,
        durationMs: 215_000,
        endedNaturally: true,
        mood: 'calm',
        ts: oldTs,
      })
    );
    const oldHideEvt = createFeedbackEvent({
      track: { videoId: 'ancient-hide-1', title: 'Never Again', artist: 'Perm Block Artist' },
      action: 'hide_track',
      mood: 'calm',
      ts: oldTs,
    });
    await storage.recordEvent(oldHideEvt);

    const compactionSummary = await storage.runCompaction({
      now: clock.nowFn(),
      force: true,
    });
    assert.ok(compactionSummary.compactedPlays >= 1, '400-day-old play must compact into rollups');

    const postCompactEvents = await storage.getEvents();
    const postCompactRollups = await storage.getRollups();
    assert.ok(
      postCompactEvents.some((e) => e.id === oldHideEvt.id),
      'Explicit hide_track feedback older than 365 days MUST survive compaction'
    );
    assert.ok(
      !postCompactEvents.some((e) => e.videoId === 'ancient-play-1'),
      'Compacted play row must be pruned from raw events'
    );
    assert.ok(postCompactRollups.length >= 1, 'Monthly rollup record must be created');

    // Simulate Android WebView wiping IndexedDB while Preferences mirror survives
    const freshStorage = createRecStorage({
      driver: createMemoryDriver(),
      mirror: createExplicitStateMirror({ backend: mirrorBackend }),
      nowFn: clock.nowFn,
    });
    const reconcileRes = await freshStorage.reconcileWithMirror();
    assert.equal(reconcileRes.action, 'restored_from_mirror');

    const restoredExplicit = await freshStorage.getMeta('explicitState');
    const restoredSeeds = await freshStorage.getMeta('seedArtists', []);
    assert.ok(restoredExplicit.hiddenArtists.includes('blocked artist b'));
    assert.ok(restoredExplicit.hiddenTrackIds.includes('ancient-hide-1'));
    assert.ok((restoredExplicit.moodBlockedSongs.calm || []).includes('bridge artist::track a crossover'));
    assert.deepEqual(restoredSeeds, ['seedhe maut', 'prateek kuhad', 'ar rahman']);

    // =========================================================================
    // 6. JSON Export -> Clear (Wipes Mirror) -> Idempotent Import x2 & Eval
    // =========================================================================
    await storage.recordImpression(
      createImpressionBatch({
        shelfId: 'made_for_you',
        items: calmRecs.madeForYou.slice(0, 5),
        mood: 'calm',
        variant: 'mood_blended',
        platform: 'android',
        ts: clock.nowFn(),
      })
    );
    await storage.recordEvent(
      createPlayEvent({
        track: calmRecs.madeForYou[0],
        playedMs: 120_000,
        durationMs: 210_000,
        endedNaturally: false,
        mood: 'calm',
        origin: 'rec_shelf',
        variant: 'mood_blended',
        platform: 'android',
        ts: clock.nowFn(),
      })
    );

    const exported = await engine.exportData({ includeImpressions: true });
    assert.equal(exported.schemaVersion, 1);
    const expectedEventCount = exported.events.length;
    const expectedRollupCount = exported.rollups.length;

    await engine.clearAllHistory({ keepPreferences: false });
    const clearedMirror = await mirror.read();
    assert.equal(clearedMirror, null, 'clearAllHistory(keepPreferences: false) must wipe mirror');
    assert.equal((await storage.getEvents()).length, 0);

    // Import identical backup TWICE -> zero duplicate events or double-counted rollups
    await engine.importData(exported);
    await engine.importData(exported);

    const afterDoubleImportEvents = await storage.getEvents();
    const afterDoubleImportRollups = await storage.getRollups();
    assert.equal(afterDoubleImportEvents.length, expectedEventCount);
    assert.equal(afterDoubleImportRollups.length, expectedRollupCount);
    assert.equal(
      afterDoubleImportRollups[0].completed,
      exported.rollups[0].completed,
      'Repeated imports must not double-count rollups'
    );

    // Run evaluation with 60 synthetic likes + logged impressions -> verify CTR & Recall@50
    const syntheticLikes = Array.from({ length: 60 }, (_, i) => ({
      videoId: `like-${i + 1}`,
      title: `Liked Song ${i + 1}`,
      artist: `Like Artist ${(i % 10) + 1}`,
      addedAt: clock.nowFn() - (60 - i) * 3_600_000,
    }));
    const holdoutTrack = syntheticLikes[59];
    const evalCandidatesBySeed = {
      'like artist 10::liked song 40': [
        {
          videoId: holdoutTrack.videoId,
          title: holdoutTrack.title,
          artist: holdoutTrack.artist,
          source: 'up_next',
          seedSongKey: 'like artist 10::liked song 40',
          seedScore: 0.9,
          rankInSeed: 0,
        },
      ],
    };

    const evalRes = await engine.runEvaluation({
      likes: syntheticLikes,
      candidatesBySeed: evalCandidatesBySeed,
      k: 50,
      now: clock.nowFn(),
    });

    assert.ok(evalRes.sessionMetrics.overall.impressionItems >= 5);
    assert.ok(evalRes.sessionMetrics.overall.ctr !== null && evalRes.sessionMetrics.overall.ctr > 0);
    assert.ok(evalRes.sessionMetrics.overall.halfPlayRate !== null);
    assert.ok(evalRes.sessionMetrics.overall.skipRate !== null);
    assert.equal(evalRes.recall.eligible, true);
    assert.equal(evalRes.recall.holdoutSize, 20);
    assert.equal(evalRes.recall.k, 50);

    engine.terminate();
  });
});
