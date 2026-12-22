import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPlayEvent } from '../recommendation/events.js';
import {
  DAY_MS,
  buildTasteProfile,
} from '../recommendation/profile.js';
import {
  formatReason,
  rankCandidates,
} from '../recommendation/rank.js';
import {
  WORKER_MESSAGE_TYPES,
  createRecommendationWorkerCore,
} from '../recommendation/workerCore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..');

describe('Most-Played & Dominant Mood Tracking', () => {
  const BASE_TS = Date.UTC(2026, 5, 10, 12, 0, 0);

  describe('1. Accurate play counts & dominant mood across events + rollups', () => {
    it('combines raw events and rollups (6 energetic + 2 calm = 8) and ignores bounce/skipped plays', () => {
      const songTrack = {
        videoId: 'vid-nanchaku',
        title: 'Nanchaku',
        artist: 'Seedhe Maut',
      };

      const events = [
        // 4 raw completed/replayed energetic plays
        ...Array.from({ length: 4 }, (_, i) =>
          createPlayEvent({
            track: songTrack,
            playedMs: 190_000,
            durationMs: 200_000,
            endedNaturally: true,
            isReplay: i === 3,
            mood: 'energetic',
            ts: BASE_TS - (4 - i) * DAY_MS,
          })
        ),
        // 1 raw completed calm play
        createPlayEvent({
          track: songTrack,
          playedMs: 185_000,
          durationMs: 200_000,
          endedNaturally: true,
          mood: 'calm',
          ts: BASE_TS - 5 * DAY_MS,
        }),
        // Bounce (<2s) and skipped plays MUST NOT increment totalPlays or playsByMood
        createPlayEvent({
          track: songTrack,
          playedMs: 1_000,
          durationMs: 200_000,
          endedNaturally: false,
          mood: 'energetic',
          ts: BASE_TS - 1_000,
        }),
        createPlayEvent({
          track: songTrack,
          playedMs: 8_000,
          durationMs: 200_000,
          endedNaturally: false,
          mood: 'calm',
          ts: BASE_TS - 2_000,
        }),
        createPlayEvent({
          track: songTrack,
          playedMs: 70_000,
          durationMs: 200_000,
          endedNaturally: false,
          mood: 'happy',
          ts: BASE_TS - 3_000,
        }),
      ];

      // Compacted rollups contributing 2 energetic (1 completed + 1 replayed) + 1 calm (1 completed)
      const rollups = [
        {
          key: '2025-12::seedhe maut::nanchaku::energetic',
          month: '2025-12',
          songKey: 'seedhe maut::nanchaku',
          canonicalArtist: 'seedhe maut',
          mood: 'energetic',
          completed: 1,
          replayed: 1,
          skipped: 3, // ignored for totalPlays
          partial: 2, // ignored for totalPlays
          playedMs: 390_000,
          autoplayCompleted: 0,
          autoplaySkipped: 0,
          lastTs: BASE_TS - 180 * DAY_MS,
        },
        {
          key: '2025-12::seedhe maut::nanchaku::calm',
          month: '2025-12',
          songKey: 'seedhe maut::nanchaku',
          canonicalArtist: 'seedhe maut',
          mood: 'calm',
          completed: 1,
          replayed: 0,
          skipped: 0,
          partial: 0,
          playedMs: 195_000,
          autoplayCompleted: 0,
          autoplaySkipped: 0,
          lastTs: BASE_TS - 175 * DAY_MS,
        },
      ];

      const profile = buildTasteProfile({
        events,
        rollups,
        activeMood: 'energetic',
        now: BASE_TS,
      });

      assert.equal(profile.mostPlayedGlobal.length, 1);
      const top = profile.mostPlayedGlobal[0];
      assert.equal(top.totalPlays, 8);
      assert.equal(top.topMood, 'energetic');
      assert.deepEqual(top.moodBreakdown, { energetic: 6, calm: 2 });
      assert.equal(top.moodShare, 0.75);

      assert.equal(profile.mostPlayedInActiveMood.length, 1);
      assert.equal(profile.mostPlayedInActiveMood[0].playsInMood, 6);
      assert.equal(profile.mostPlayedInActiveMood[0].totalPlays, 8);

      // Unspecified mood returns empty mostPlayedInActiveMood
      const unspecifiedProfile = buildTasteProfile({
        events,
        rollups,
        activeMood: 'unspecified',
        now: BASE_TS,
      });
      assert.deepEqual(unspecifiedProfile.mostPlayedInActiveMood, []);
    });
  });

  describe('2. Multi-day frequency boost vs. single-day 20x loop guard', () => {
    it('ranks a song played across 5 distinct days above a 1-play song and above a single-day 20x loop', () => {
      const fiveDayTrack = { videoId: 'vid-5d', title: 'Consistent Calm', artist: 'Artist Five' };
      const onePlayTrack = { videoId: 'vid-1p', title: 'Single Calm', artist: 'Artist One' };
      const loopTrack = { videoId: 'vid-loop', title: 'Loop Calm', artist: 'Artist Loop' };

      const events = [
        // 5 plays across 5 distinct UTC days
        ...Array.from({ length: 5 }, (_, i) =>
          createPlayEvent({
            track: fiveDayTrack,
            playedMs: 200_000,
            durationMs: 210_000,
            endedNaturally: true,
            mood: 'calm',
            ts: BASE_TS - (4 - i) * DAY_MS,
          })
        ),
        // 1 play on 1 day
        createPlayEvent({
          track: onePlayTrack,
          playedMs: 200_000,
          durationMs: 210_000,
          endedNaturally: true,
          mood: 'calm',
          ts: BASE_TS,
        }),
        // 20x Repeat-One loop on 1 single day (credit-capped at 2/day!)
        ...Array.from({ length: 20 }, (_, i) =>
          createPlayEvent({
            track: loopTrack,
            playedMs: 200_000,
            durationMs: 210_000,
            endedNaturally: true,
            isReplay: i > 0,
            mood: 'calm',
            ts: BASE_TS + i * 1_000,
          })
        ),
      ];

      const profile = buildTasteProfile({
        events,
        activeMood: 'calm',
        now: BASE_TS + 30_000,
      });

      const seeds = profile.topSeeds;
      assert.equal(seeds[0].videoId, 'vid-5d');
      assert.equal(seeds[0].playsInMood, 5);
      assert.ok(seeds[0].frequencyBonus > seeds[1].frequencyBonus);
      assert.ok(
        seeds.findIndex((s) => s.videoId === 'vid-5d') <
          seeds.findIndex((s) => s.videoId === 'vid-loop'),
        '5-day consistent song must outrank single-day 20x loop'
      );
      assert.ok(
        seeds.findIndex((s) => s.videoId === 'vid-5d') <
          seeds.findIndex((s) => s.videoId === 'vid-1p'),
        '5-day consistent song must outrank 1-play song'
      );

      // Single-day 20x loop still reports exact play count (20) in mostPlayedGlobal while credit-capped in scoring
      const loopStats = profile.mostPlayedGlobal.find((m) => m.videoId === 'vid-loop');
      assert.equal(loopStats.totalPlays, 20);
      const loopSeed = seeds.find((s) => s.videoId === 'vid-loop');
      const fiveDaySeed = seeds.find((s) => s.videoId === 'vid-5d');
      assert.ok(loopSeed.score < fiveDaySeed.score, 'Single-day 20x loop score must stay strictly capped below 5-day track');
    });
  });

  describe('3. Worker incremental APPLY_EVENT parity & structured-clone safety', () => {
    it('matches cold INIT_STATE exactly for mostPlayedGlobal and mostPlayedInActiveMood and survives structuredClone', () => {
      const tracks = [
        { videoId: 't1', title: 'Track One', artist: 'Artist A' },
        { videoId: 't2', title: 'Track Two', artist: 'Artist B' },
        { videoId: 't3', title: 'Track Three', artist: 'Artist C' },
      ];

      const allEvents = [
        createPlayEvent({ track: tracks[0], playedMs: 200_000, durationMs: 210_000, endedNaturally: true, mood: 'energetic', ts: BASE_TS - 3 * DAY_MS }),
        createPlayEvent({ track: tracks[0], playedMs: 190_000, durationMs: 210_000, endedNaturally: true, mood: 'energetic', ts: BASE_TS - 2 * DAY_MS }),
        createPlayEvent({ track: tracks[1], playedMs: 180_000, durationMs: 200_000, endedNaturally: true, mood: 'calm', ts: BASE_TS - 2 * DAY_MS }),
        // Incremental tail
        createPlayEvent({ track: tracks[0], playedMs: 195_000, durationMs: 210_000, endedNaturally: true, mood: 'energetic', ts: BASE_TS - DAY_MS }),
        createPlayEvent({ track: tracks[0], playedMs: 205_000, durationMs: 210_000, endedNaturally: true, mood: 'calm', ts: BASE_TS - 12 * 3_600_000 }),
        createPlayEvent({ track: tracks[2], playedMs: 210_000, durationMs: 220_000, endedNaturally: true, mood: 'energetic', ts: BASE_TS - 3_600_000 }),
      ];

      const baseCore = createRecommendationWorkerCore({ nowFn: () => BASE_TS });
      baseCore.handleMessage({
        id: 1,
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: { events: allEvents.slice(0, 3), now: BASE_TS },
      });
      for (let i = 3; i < allEvents.length; i++) {
        baseCore.handleMessage({
          id: i,
          type: WORKER_MESSAGE_TYPES.APPLY_EVENT,
          payload: { event: allEvents[i], now: BASE_TS },
        });
      }
      const incResp = baseCore.handleMessage({
        id: 10,
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'energetic', variant: 'mood_blended', now: BASE_TS },
      });

      const coldCore = createRecommendationWorkerCore({ nowFn: () => BASE_TS });
      coldCore.handleMessage({
        id: 1,
        type: WORKER_MESSAGE_TYPES.INIT_STATE,
        payload: { events: allEvents, now: BASE_TS },
      });
      const coldResp = coldCore.handleMessage({
        id: 2,
        type: WORKER_MESSAGE_TYPES.GET_PROFILE_SUMMARY,
        payload: { activeMood: 'energetic', variant: 'mood_blended', now: BASE_TS },
      });

      const clonedInc = structuredClone(incResp.result);
      assert.deepEqual(clonedInc.mostPlayedGlobal, coldResp.result.mostPlayedGlobal);
      assert.deepEqual(clonedInc.mostPlayedInActiveMood, coldResp.result.mostPlayedInActiveMood);
      assert.equal(clonedInc.mostPlayedGlobal[0].totalPlays, 4);
      assert.equal(clonedInc.mostPlayedGlobal[0].topMood, 'energetic');
      assert.deepEqual(clonedInc.mostPlayedGlobal[0].moodBreakdown, { energetic: 3, calm: 1 });
      assert.equal(clonedInc.mostPlayedInActiveMood[0].playsInMood, 3);
    });
  });

  describe('4. Upgraded provenance reason copy & Home cleanliness', () => {
    it('formats most-played mood copy (>= 3 plays in mood) and global most-played copy (>= 4 totalPlays)', () => {
      const energeticSeed = {
        videoId: 'seed-e',
        songKey: 'seedhe maut::nanchaku',
        title: 'Nanchaku',
        artist: 'Seedhe Maut',
        canonicalArtist: 'seedhe maut',
        score: 0.9,
        playsInMood: 5,
        totalPlays: 7,
      };

      const moodProfile = {
        activeMood: 'energetic',
        alpha: 0.6,
        topSeeds: [energeticSeed],
        topArtists: [],
        blendedArtistScores: new Map(),
        blendedSongScores: new Map([[energeticSeed.songKey, 0.9]]),
        scriptWeights: { latin: 1, devanagari: 0, mixed: 0, other: 0 },
      };

      const rankedMood = rankCandidates({
        candidates: [
          {
            videoId: 'cand-1',
            title: 'Khatta Flow',
            artist: 'KR$NA',
            source: 'up_next',
            seedVideoId: energeticSeed.videoId,
            seedSongKey: energeticSeed.songKey,
            seedTitle: energeticSeed.title,
            seedArtist: energeticSeed.artist,
            seedScore: 0.9,
            rankInSeed: 0,
          },
        ],
        profile: moodProfile,
        limit: 5,
        now: BASE_TS,
      });

      assert.equal(
        rankedMood[0].reason,
        'Because you play Nanchaku most in Energetic mood'
      );

      // Multi-seed hit with playsInMood >= 3
      const multiReason = formatReason(
        {
          distinctSeeds: [
            {
              seedTitle: 'Nanchaku',
              seedPlaysInMood: 4,
              seedTotalPlays: 6,
              source: 'up_next',
            },
            {
              seedTitle: 'Namastute',
              seedPlaysInMood: 2,
              seedTotalPlays: 3,
              source: 'up_next',
            },
          ],
        },
        { activeMood: 'energetic', alpha: 0.6 }
      );
      assert.equal(multiReason, 'Because you play Nanchaku most in Energetic mood + 1 more');

      // Unspecified mood with totalPlays >= 4
      const globalReason = formatReason(
        {
          distinctSeeds: [
            {
              seedTitle: 'Nanchaku',
              seedPlaysInMood: 0,
              seedTotalPlays: 6,
              source: 'up_next',
            },
          ],
        },
        { activeMood: 'unspecified', alpha: 0 }
      );
      assert.equal(globalReason, 'Because Nanchaku is one of your most played');
    });

    it('keeps Home.jsx untouched with zero recommendation or most-played UI', () => {
      const home = fs.readFileSync(path.join(SRC, 'pages/Home.jsx'), 'utf8');
      assert.doesNotMatch(
        home,
        /mostPlayed|RecommendationShelf|StaleMoodBanner|ColdStartCard|useRecommendationFeed/
      );
    });
  });
});
