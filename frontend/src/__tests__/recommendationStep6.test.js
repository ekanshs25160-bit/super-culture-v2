import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createPlayEvent,
  createFeedbackEvent,
} from '../recommendation/events.js';
import {
  createRecStorage,
  createMemoryDriver,
} from '../recommendation/storage.js';
import {
  filterCandidateTracks,
  buildMoodSearchQuery,
  gatherCandidates,
} from '../recommendation/candidates.js';
import {
  computeMoodTagAffinity,
  createMusicBrainzTagAdapter,
  enrichCandidatesWithTags,
} from '../recommendation/tagAdapter.js';
import { createRecommendationEngine } from '../recommendation/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REC_DIR = path.resolve(__dirname, '../recommendation');

function createVirtualClock(initialTs = Date.UTC(2026, 5, 16, 10, 0, 0)) {
  let currentTs = initialTs;
  const sleeps = [];
  return {
    nowFn: () => currentTs,
    advanceMs: (ms) => {
      currentTs += ms;
      return currentTs;
    },
    setNow: (ts) => {
      currentTs = ts;
    },
    sleepFn: async (ms) => {
      sleeps.push(ms);
      currentTs += Math.max(0, Number(ms) || 0);
    },
    sleeps,
  };
}

describe('Step 6: Candidate Generation, Filtering, Budgeting, Tags & End-to-End Pipeline', () => {
  describe('1. Non-Song, Duration & Edit-Modifier Filtering (filterCandidateTracks)', () => {
    it('drops < 90s Shorts, > 8 min mixes/podcasts, compilations, slowed/reverb, and karaoke while keeping 2:30-5:00 songs', () => {
      const rawBatch = [
        {
          videoId: 'short-1',
          title: 'Quick Beat Beatbox',
          artist: 'BeatMaker',
          durationMs: 45_000, // 0:45 (< 90s)
        },
        {
          videoId: 'short-tag',
          title: 'Behind the studio #shorts',
          artist: 'Seedhe Maut',
          durationMs: 120_000,
        },
        {
          videoId: 'mix-long',
          title: 'Late Night Vibes',
          artist: 'Chill Channel',
          durationMs: 36 * 60_000, // 36 min (> 8m)
        },
        {
          videoId: 'lofi-2hr',
          title: 'Lo-Fi 2 Hours Non-Stop Study Mix',
          artist: 'Lofi Girl',
          durationMs: 200_000,
        },
        {
          videoId: 'full-album',
          title: 'Nayaab (Full Album)',
          artist: 'Seedhe Maut',
          durationMs: 240_000,
        },
        {
          videoId: 'slowed-rev',
          title: 'Khatta Flow (Slowed + Reverb)',
          artist: 'Editz Hub',
          durationMs: 210_000,
        },
        {
          videoId: 'podcast-ep',
          title: 'Hip Hop Talk Podcast Ep. 12',
          artist: 'Desi Pod',
          durationMs: 220_000,
        },
        {
          videoId: 'karaoke-1',
          title: 'Tum Hi Ho (Karaoke Instrumental)',
          artist: 'SingAlong',
          durationMs: 260_000,
        },
        {
          videoId: 'valid-1',
          title: 'Nanchaku',
          artist: 'Seedhe Maut - Topic',
          durationMs: 195_000, // 3:15
        },
        {
          videoId: 'valid-2',
          title: 'Khoj (Passing By)',
          artist: 'When Chai Met Toast',
          duration: '4:12', // 252,000 ms
        },
      ];

      const kept = filterCandidateTracks(rawBatch, { userEvents: [] });
      assert.deepEqual(
        kept.map((t) => t.videoId),
        ['valid-1', 'valid-2']
      );
    });

    it('adaptively unlocks specific edit modifiers and up to 12-minute songs when supported by >= 2 completed user plays', () => {
      const candidates = [
        {
          videoId: 'slowed-cand',
          title: 'Raat Ki Rani (Slowed + Reverb)',
          artist: 'Aesthetic Vibes',
          durationMs: 220_000,
        },
        {
          videoId: 'nightcore-cand',
          title: 'Raat Ki Rani (Nightcore)',
          artist: 'Speed Uploads',
          durationMs: 180_000,
        },
        {
          videoId: 'prog-10min',
          title: 'Echoes of Monsoon',
          artist: 'Post Rock Collective',
          durationMs: 10 * 60_000, // 10:00 (600,000 ms)
        },
        {
          videoId: 'mix-45min',
          title: 'Ambient Sleep Drift',
          artist: 'Deep Focus',
          durationMs: 45 * 60_000, // 45:00 (2,700,000 ms -> still blocked!)
        },
      ];

      const userEvents = [
        createPlayEvent({
          track: {
            videoId: 'hist-sr-1',
            title: 'Song A (Slowed + Reverb)',
            artist: 'Artist 1',
          },
          playedMs: 200_000,
          durationMs: 210_000,
          endedNaturally: true,
          ts: 1_000,
        }),
        createPlayEvent({
          track: {
            videoId: 'hist-sr-2',
            title: 'Song B [Slowed & Reverb]',
            artist: 'Artist 2',
          },
          playedMs: 195_000,
          durationMs: 200_000,
          endedNaturally: true,
          ts: 2_000,
        }),
        createPlayEvent({
          track: {
            videoId: 'hist-long-1',
            title: 'Pyramids',
            artist: 'Frank Ocean',
          },
          playedMs: 580_000,
          durationMs: 593_000, // ~9:53
          endedNaturally: true,
          ts: 3_000,
        }),
        createPlayEvent({
          track: {
            videoId: 'hist-long-2',
            title: 'Runaway',
            artist: 'Kanye West',
          },
          playedMs: 530_000,
          durationMs: 548_000, // ~9:08
          endedNaturally: true,
          ts: 4_000,
        }),
      ];

      const kept = filterCandidateTracks(candidates, { userEvents });
      assert.deepEqual(
        kept.map((t) => t.videoId),
        ['slowed-cand', 'prog-10min'],
        'Must unlock slowed+reverb and 10-min track while still blocking nightcore and 45-min mix'
      );
    });
  });

  describe('2. Anchored Mood Search Mapping (buildMoodSearchQuery)', () => {
    it('builds artist-anchored queries, uses hindi script hint when no top artist exists, and returns null for unspecified', () => {
      const topArtists = [
        { canonicalArtist: 'seedhe maut', displayArtist: 'Seedhe Maut', score: 0.9 },
      ];

      assert.equal(
        buildMoodSearchQuery({ activeMood: 'calm', topArtists }),
        'Seedhe Maut acoustic'
      );
      assert.equal(
        buildMoodSearchQuery({ activeMood: 'energetic', topArtists }),
        'Seedhe Maut upbeat'
      );
      assert.equal(
        buildMoodSearchQuery({ activeMood: 'romantic', topArtists }),
        'Seedhe Maut love song'
      );

      // Hindi script fallback when topArtists is empty
      assert.equal(
        buildMoodSearchQuery({
          activeMood: 'calm',
          topArtists: [],
          scriptWeights: { devanagari: 0.6, latin: 0.4, mixed: 0, other: 0 },
        }),
        'hindi acoustic unplugged'
      );

      // Focus without top artist
      assert.equal(
        buildMoodSearchQuery({ activeMood: 'focus', topArtists: [] }),
        'instrumental beats'
      );

      // Unspecified mood never searches
      assert.equal(
        buildMoodSearchQuery({ activeMood: 'unspecified', topArtists }),
        null
      );
    });
  });

  describe('3. YouTube Request Budget, Concurrency <= 2, Jittered Backoff & Stale Fallback', () => {
    it('enforces <= 2 concurrent requests and serves < 24h fresh cache with 0 network calls', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      const profileSummary = {
        totalPlaySignals: 10,
        isColdStart: false,
        topSeeds: [
          { videoId: 'seed-1', songKey: 'a::s1', title: 'S1', artist: 'A', score: 0.9 },
          { videoId: 'seed-2', songKey: 'b::s2', title: 'S2', artist: 'B', score: 0.85 },
          { videoId: 'seed-3', songKey: 'c::s3', title: 'S3', artist: 'C', score: 0.8 },
          { videoId: 'seed-4', songKey: 'd::s4', title: 'S4', artist: 'D', score: 0.75 },
          { videoId: 'seed-5', songKey: 'e::s5', title: 'S5', artist: 'E', score: 0.7 },
        ],
        topArtists: [],
      };

      let inFlight = 0;
      let maxInFlight = 0;
      let upNextCalls = 0;

      const fetchUpNext = async (videoId) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        upNextCalls += 1;
        // Yield across microtasks so concurrent jobs overlap if unthrottled
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        inFlight -= 1;
        return {
          tracks: [
            {
              videoId: `rec-for-${videoId}`,
              title: `Recommended Song ${videoId}`,
              artist: `Artist ${videoId}`,
              durationMs: 210_000,
            },
          ],
        };
      };

      // Pass 1: Cold cache -> fetches 5 seeds with concurrency <= 2
      const pass1 = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext,
        searchMusic: async () => ({ tracks: [] }),
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });

      assert.ok(maxInFlight <= 2, `Expected max concurrency <= 2, got ${maxInFlight}`);
      assert.equal(upNextCalls, 5);
      assert.equal(pass1.diagnostics.networkCalls, 5);
      assert.equal(pass1.candidates.length, 5);

      // Pass 2: Advance 12 hours (< 24h fresh TTL) -> 0 network calls!
      clock.advanceMs(12 * 3_600_000);
      upNextCalls = 0;

      const pass2 = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext,
        searchMusic: async () => ({ tracks: [] }),
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });

      assert.equal(upNextCalls, 0);
      assert.equal(pass2.diagnostics.networkCalls, 0);
      assert.equal(pass2.diagnostics.freshCacheHits, 5);
      assert.equal(pass2.candidates.length, 5);
    });

    it('retries HTTP 429 with jittered backoff, persists cooldownUntil, and falls back to 36h stale cache', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      // Seed cache populated at t=0
      await storage.setSeedCache(
        'upnext::seed-stale-1',
        [
          {
            videoId: 'cached-gem-1',
            title: 'Cached Sunset Track',
            artist: 'Prateek Kuhad',
            durationMs: 225_000,
            thumbnail: 'https://img.example/1.jpg',
          },
        ],
        'up_next',
        clock.nowFn()
      );

      // Advance 36 hours -> cache entry is now 'stale' (> 24h, < 7d)
      clock.advanceMs(36 * 3_600_000);
      clock.sleeps.length = 0;

      let attempts = 0;
      const failingFetchUpNext = async () => {
        attempts += 1;
        const err = new Error('HTTP 429 Too Many Requests');
        err.status = 429;
        throw err;
      };

      const profileSummary = {
        totalPlaySignals: 8,
        isColdStart: false,
        topSeeds: [
          {
            videoId: 'seed-stale-1',
            songKey: 'prateek kuhad::cold mess',
            title: 'cold/mess',
            artist: 'Prateek Kuhad',
            score: 0.92,
          },
        ],
        topArtists: [],
      };

      const res = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext: failingFetchUpNext,
        searchMusic: async () => ({ tracks: [] }),
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        randomFn: () => 0.5, // jitterFactor = 1.0 -> exact 2000ms, 4000ms
      });

      // 1 initial attempt + 2 retries = 3 attempts
      assert.equal(attempts, 3);
      assert.ok(
        clock.sleeps.includes(2_000) && clock.sleeps.includes(4_000),
        `Expected jittered backoff sleeps [2000, 4000], got ${JSON.stringify(clock.sleeps)}`
      );

      // Cooldown persisted in meta.ytBudgetState
      const savedBudget = await storage.getMeta('ytBudgetState');
      assert.ok(savedBudget.cooldownUntil > clock.nowFn());
      assert.equal(savedBudget.consecutiveFailures, 1);
      assert.equal(res.diagnostics.inCooldown, true);

      // Stale cache served instead of empty shelf!
      assert.equal(res.diagnostics.staleCacheHits, 1);
      assert.equal(res.diagnostics.usedStaleCache, true);
      assert.equal(res.candidates.length, 1);
      assert.equal(res.candidates[0].videoId, 'cached-gem-1');
    });

    it('enforces the 24 req/hour cap and offline mode (0 network calls, serves stale/cached data)', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      // Pre-populate a 30h-old stale cache entry
      await storage.setSeedCache(
        'upnext::seed-cap',
        [
          {
            videoId: 'stale-track-cap',
            title: 'Bayaan',
            artist: 'Seedhe Maut',
            durationMs: 205_000,
            thumbnail: '',
          },
        ],
        'up_next',
        clock.nowFn()
      );
      clock.advanceMs(30 * 3_600_000);

      // Simulate 24 requests already spent in the current hour window
      await storage.setMeta('ytBudgetState', {
        hourWindowStart: clock.nowFn() - 10 * 60_000,
        requestCount: 24,
        consecutiveFailures: 0,
        cooldownUntil: 0,
      });

      let networkCount = 0;
      const fetchUpNext = async () => {
        networkCount += 1;
        return {
          tracks: [
            {
              videoId: 'fresh-track-after-reset',
              title: 'Fresh Track',
              artist: 'Seedhe Maut',
              durationMs: 200_000,
            },
          ],
        };
      };

      const profileSummary = {
        totalPlaySignals: 5,
        isColdStart: false,
        topSeeds: [
          {
            videoId: 'seed-cap',
            songKey: 'seedhe maut::nanchaku',
            title: 'Nanchaku',
            artist: 'Seedhe Maut',
            score: 0.9,
          },
        ],
        topArtists: [],
      };

      // 1. Budget exhausted -> 0 outbound calls, serves stale cache
      const cappedRes = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });
      assert.equal(networkCount, 0);
      assert.equal(cappedRes.diagnostics.budgetRemaining, 0);
      assert.equal(cappedRes.diagnostics.staleCacheHits, 1);
      assert.equal(cappedRes.candidates[0].videoId, 'stale-track-cap');

      // 2. Offline mode -> 0 outbound calls even after hour window resets
      clock.advanceMs(61 * 60_000);
      const offlineRes = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext,
        isOffline: true,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });
      assert.equal(networkCount, 0);
      assert.equal(offlineRes.diagnostics.staleCacheHits, 1);
      assert.equal(offlineRes.candidates[0].videoId, 'stale-track-cap');

      // 3. Back online after hour window reset -> live fetch succeeds!
      const liveRes = await gatherCandidates({
        profileSummary,
        storage,
        fetchUpNext,
        isOffline: false,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });
      assert.equal(networkCount, 1);
      assert.equal(liveRes.candidates[0].videoId, 'fresh-track-after-reset');
    });
  });

  describe('4. Cold-Start Seed Artists & Favorites Radio (Step 0)', () => {
    it('uses liked tracks with source: "favorites_radio" when 0 play events and 4 likes exist', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      const likedTracks = [
        { videoId: 'like-1', title: 'Track 1', artist: 'Artist Alpha', durationMs: 200_000 },
        { videoId: 'like-2', title: 'Track 2', artist: 'Artist Beta', durationMs: 210_000 },
        { videoId: 'like-3', title: 'Track 3', artist: 'Artist Gamma', durationMs: 190_000 },
        { videoId: 'like-4', title: 'Track 4', artist: 'Artist Delta', durationMs: 220_000 },
      ];

      const calledUpNext = [];
      const res = await gatherCandidates({
        profileSummary: {
          totalPlaySignals: 0,
          isColdStart: false,
          topSeeds: [],
          topArtists: [],
        },
        likedTracks,
        storage,
        fetchUpNext: async (vid) => {
          calledUpNext.push(vid);
          return {
            tracks: [
              {
                videoId: `radio-${vid}`,
                title: `Radio Hit ${vid}`,
                artist: `Radio Artist ${vid}`,
                durationMs: 205_000,
              },
            ],
          };
        },
        searchMusic: async () => ({ tracks: [] }),
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });

      assert.deepEqual(calledUpNext.sort(), ['like-1', 'like-2', 'like-3', 'like-4']);
      assert.equal(res.candidates.length, 4);
      assert.ok(res.candidates.every((c) => c.source === 'favorites_radio'));
    });

    it('searches chosen seedArtists with source: "cold_start" when 0 plays and 0 likes exist', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      const searchedQueries = [];
      const res = await gatherCandidates({
        profileSummary: {
          totalPlaySignals: 0,
          isColdStart: true,
          topSeeds: [],
          topArtists: [],
        },
        likedTracks: [],
        seedArtists: ['Seedhe Maut', 'Prateek Kuhad', 'AR Rahman'],
        storage,
        fetchUpNext: async () => ({ tracks: [] }),
        searchMusic: async (q) => {
          searchedQueries.push(q);
          return {
            tracks: [
              {
                videoId: `cold-${q.replace(/\s+/g, '-')}`,
                title: `Top Song by ${q}`,
                artist: q,
                durationMs: 215_000,
              },
            ],
          };
        },
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      });

      assert.equal(searchedQueries.length, 3);
      assert.equal(res.candidates.length, 3);
      assert.ok(res.candidates.every((c) => c.source === 'cold_start'));
    });
  });

  describe('5. Optional MusicBrainz Tag Adapter (tagAdapter.js)', () => {
    it('makes 0 HTTP calls when enabled === false (default)', async () => {
      let calls = 0;
      const adapter = createMusicBrainzTagAdapter({
        fetchJson: async () => {
          calls += 1;
          return { tags: ['chill'] };
        },
      });

      const input = [
        { videoId: 'v1', title: 'Cold Mess', artist: 'Prateek Kuhad' },
      ];
      const out = await enrichCandidatesWithTags({
        candidates: input,
        activeMood: 'calm',
        enabled: false,
        tagAdapter: adapter,
      });

      assert.equal(calls, 0);
      assert.equal(out, input);
    });

    it('enforces <= 1 req/s queue, caps uncached lookups at 15, caches empty misses [] for 30 days, and computes positive moodTagAffinity', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      const callTimestamps = [];
      const adapter = createMusicBrainzTagAdapter({
        storage,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        minIntervalMs: 1_100,
        fetchJson: async (_url, { title }) => {
          callTimestamps.push(clock.nowFn());
          // First 3 return calm tags, rest return empty misses []
          if (title.endsWith('1') || title.endsWith('2') || title.endsWith('3')) {
            return {
              recordings: [
                {
                  tags: [
                    { name: 'acoustic', count: 4 },
                    { name: 'chill', count: 2 },
                  ],
                },
              ],
            };
          }
          return { recordings: [] };
        },
      });

      // Build 20 distinct candidates -> uncached lookups must cap at 15
      const candidates = Array.from({ length: 20 }, (_, i) => ({
        videoId: `mb-${i + 1}`,
        title: `TrackNumber${i + 1}`,
        artist: `IndieArtist${i + 1}`,
        durationMs: 200_000,
      }));

      const enriched1 = await enrichCandidatesWithTags({
        candidates,
        activeMood: 'calm',
        enabled: true,
        maxUncachedLookups: 15,
        tagAdapter: adapter,
        storage,
        nowFn: clock.nowFn,
      });

      assert.equal(callTimestamps.length, 15, 'Must cap uncached lookups at 15');
      for (let i = 1; i < callTimestamps.length; i++) {
        assert.ok(
          callTimestamps[i] - callTimestamps[i - 1] >= 1_100,
          'Consecutive MusicBrainz calls must be spaced >= 1100ms apart'
        );
      }

      assert.deepEqual(enriched1[0].tags, ['acoustic', 'chill']);
      assert.ok(enriched1[0].moodTagAffinity > 0.8);
      assert.equal(computeMoodTagAffinity(['acoustic', 'lo-fi'], 'calm'), 0.85);
      assert.deepEqual(enriched1[4].tags, []);
      assert.equal(enriched1[4].moodTagAffinity, 0);

      // Second run 10 days later (< 30d TTL) for those first 15 tracks -> 0 HTTP calls (including empty misses!)
      clock.advanceMs(10 * 86_400_000);
      const callsBeforeSecondPass = callTimestamps.length;

      await enrichCandidatesWithTags({
        candidates: candidates.slice(0, 15),
        activeMood: 'calm',
        enabled: true,
        maxUncachedLookups: 15,
        tagAdapter: adapter,
        storage,
        nowFn: clock.nowFn,
      });

      assert.equal(
        callTimestamps.length,
        callsBeforeSecondPass,
        'Cached tags and empty misses [] must make 0 HTTP calls within 30 days'
      );
    });

    it('backs off (2s -> 5s) on HTTP 503 and aborts remaining session lookups cleanly', async () => {
      const clock = createVirtualClock();
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      let httpCalls = 0;
      const adapter = createMusicBrainzTagAdapter({
        storage,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        fetchJson: async () => {
          httpCalls += 1;
          const err = new Error('Service Unavailable');
          err.status = 503;
          throw err;
        },
      });

      const candidates = Array.from({ length: 6 }, (_, i) => ({
        videoId: `abort-${i}`,
        title: `AbortSong${i}`,
        artist: `AbortArtist${i}`,
      }));

      await enrichCandidatesWithTags({
        candidates,
        activeMood: 'energetic',
        enabled: true,
        tagAdapter: adapter,
        storage,
        nowFn: clock.nowFn,
      });

      // 1 initial call + 2 backoff retries (2000ms, 5000ms) on track 0, then session aborts remaining 5 tracks!
      assert.equal(httpCalls, 3);
      assert.equal(adapter.isAborted(), true);
      assert.ok(clock.sleeps.includes(2_000) && clock.sleeps.includes(5_000));
    });
  });

  describe('6. Full End-to-End engine.getRecommendations() & Purity Verification', () => {
    it('executes full pipeline (init -> recordEvent -> deduplicated concurrent getRecommendations -> getAutoplayNext)', async () => {
      // Choose an even day of year so getVariantForDate resolves to 'mood_blended'
      const clock = createVirtualClock(Date.UTC(2026, 0, 2, 18, 0, 0));
      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: clock.nowFn,
      });

      let upNextFetches = 0;
      let searchFetches = 0;

      const mockYtAdapters = {
        fetchUpNext: async (seedVid) => {
          upNextFetches += 1;
          await new Promise((r) => setTimeout(r, 0));
          return {
            tracks: [
              {
                videoId: `${seedVid}-cand-1`,
                title: 'Kasoor (Official Audio)',
                artist: 'Prateek Kuhad - Topic',
                durationMs: 198_000,
              },
              {
                videoId: `${seedVid}-cand-1-vid`,
                title: 'Kasoor (Official Music Video)',
                artist: 'Prateek Kuhad',
                durationMs: 202_000,
              },
              {
                videoId: `${seedVid}-cand-2`,
                title: 'Alag Aasmaan',
                artist: 'Anuv Jain',
                durationMs: 212_000,
              },
              {
                videoId: `${seedVid}-cand-3`,
                title: 'Baarishein',
                artist: 'Anuv Jain',
                durationMs: 207_000,
              },
              {
                videoId: `${seedVid}-cand-4`,
                title: 'Riha',
                artist: 'Anuv Jain', // 3rd Anuv Jain track -> diversity cap max 2!
                durationMs: 230_000,
              },
              {
                videoId: `${seedVid}-cand-5`,
                title: '2 Hours Non-Stop Chill Lofi Mix', // filtered out!
                artist: 'Mix Hub',
                durationMs: 200_000,
              },
              {
                videoId: `${seedVid}-cand-6`,
                title: 'Kho Gaye Hum Kahan',
                artist: 'Jasleen Royal',
                durationMs: 215_000,
              },
              {
                videoId: `${seedVid}-extra-1`,
                title: `Acoustic Horizon ${seedVid}`,
                artist: `Indie Collective ${seedVid}A`,
                durationMs: 204_000,
              },
              {
                videoId: `${seedVid}-extra-2`,
                title: `Monsoon Letters ${seedVid}`,
                artist: `Indie Collective ${seedVid}B`,
                durationMs: 218_000,
              },
              {
                videoId: `${seedVid}-extra-3`,
                title: `Quiet Starlight ${seedVid}`,
                artist: `Indie Collective ${seedVid}C`,
                durationMs: 196_000,
              },
              {
                videoId: `${seedVid}-extra-4`,
                title: `Evening Breeze ${seedVid}`,
                artist: `Indie Collective ${seedVid}D`,
                durationMs: 222_000,
              },
            ],
          };
        },
        searchMusic: async (query) => {
          searchFetches += 1;
          await new Promise((r) => setTimeout(r, 0));
          return {
            tracks: [
              {
                videoId: `search-${query.slice(0, 6).replace(/\s+/g, '-')}`,
                title: 'Tune Kaha',
                artist: 'Prateek Kuhad',
                durationMs: 224_000,
              },
            ],
          };
        },
      };

      const engine = createRecommendationEngine({
        storage,
        WorkerClass: null, // deterministic in-process workerCore
        ytAdapters: mockYtAdapters,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        subscribeToRuntime: false,
      });

      await engine.initEngine();

      // Record plays + like in 'calm' mood to establish calm seeds
      await engine.recordEvent(
        createPlayEvent({
          track: {
            videoId: 'seed-calm-1',
            title: 'cold/mess',
            artist: 'Prateek Kuhad',
          },
          playedMs: 240_000,
          durationMs: 250_000,
          endedNaturally: true,
          mood: 'calm',
          ts: clock.nowFn() - 10 * 86_400_000, // > 7 days ago so seed isn't recency-blocked if encountered, though liked songs are filtered
        })
      );
      await engine.recordEvent(
        createFeedbackEvent({
          track: {
            videoId: 'seed-calm-1',
            title: 'cold/mess',
            artist: 'Prateek Kuhad',
          },
          action: 'like',
          mood: 'calm',
          ts: clock.nowFn() - 10 * 86_400_000,
        })
      );
      await engine.recordEvent(
        createPlayEvent({
          track: {
            videoId: 'seed-calm-2',
            title: 'Mishri',
            artist: 'Anuv Jain',
          },
          playedMs: 205_000,
          durationMs: 210_000,
          endedNaturally: true,
          mood: 'calm',
          ts: clock.nowFn() - 9 * 86_400_000,
        })
      );

      // Fire two concurrent getRecommendations() calls -> single-flight deduplication must merge them!
      const [recA, recB] = await Promise.all([
        engine.getRecommendations({ activeMood: 'calm', feedEpoch: 0 }),
        engine.getRecommendations({ activeMood: 'calm', feedEpoch: 0 }),
      ]);

      assert.deepEqual(recA, recB);
      assert.equal(upNextFetches, 2, 'Concurrent calls must deduplicate into 1 fetch pass (2 seeds)');
      assert.equal(searchFetches, 2, '1 anchored mood search + 1 top-artist expansion');

      assert.equal(recA.activeMood, 'calm');
      assert.ok(recA.madeForYou.length >= 4);
      assert.ok(recA.diagnostics.filteredOutCount >= 2);

      // Verify canonical deduplication ("Kasoor" Topic audio vs Official Music Video merged into 1)
      const kasoorMatches = recA.madeForYou.filter((t) =>
        t.title.toLowerCase().includes('kasoor')
      );
      assert.equal(kasoorMatches.length, 1);

      // Verify max 2 tracks per canonical artist in madeForYou
      const anuvTracks = recA.madeForYou.filter(
        (t) => t.canonicalArtist === 'anuv jain'
      );
      assert.ok(anuvTracks.length <= 2);

      // Verify becauseYouLiked shelves populated
      assert.ok(Array.isArray(recA.becauseYouLiked));
      assert.ok(recA.becauseYouLiked.length >= 1);
      assert.ok(recA.becauseYouLiked[0].title.startsWith('Because you liked '));

      // Verify getAutoplayNext() reuses cached ranked candidates without re-fetching YouTube
      const nextAuto = await engine.getAutoplayNext({
        recentArtists: ['prateek kuhad'],
      });
      assert.ok(nextAuto && nextAuto.videoId);
      assert.notEqual(nextAuto.canonicalArtist, 'prateek kuhad');

      engine.terminate();
    });

    it('verifies candidates.js and tagAdapter.js contain zero React, DOM, localStorage, Capacitor, or Node built-in references', () => {
      for (const fileName of ['candidates.js', 'tagAdapter.js']) {
        const source = fs.readFileSync(path.join(REC_DIR, fileName), 'utf8');
        assert.doesNotMatch(
          source,
          /\b(?:window|document|localStorage|sessionStorage)\b/,
          `${fileName} must not reference browser DOM/storage globals`
        );
        assert.doesNotMatch(
          source,
          /@capacitor\/|from\s+['"]react['"]|from\s+['"]node:/,
          `${fileName} must not import React, Capacitor, or Node built-ins`
        );
      }
    });
  });
});
