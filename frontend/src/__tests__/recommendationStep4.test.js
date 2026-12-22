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
  LOOP_SCORE_CAP,
  signedMaxAbsNormalize,
  createProfileAccumulator,
  applyEventToAccumulator,
  buildTasteProfile,
} from '../recommendation/profile.js';

import {
  SEED_SCORE_CAP,
  createSeededRng,
  mergeAndDedupeCandidates,
  formatReason,
  rankCandidates,
  buildBecauseYouLikedShelves,
  pickAutoplayNext,
} from '../recommendation/rank.js';

import {
  getVariantForDate,
  computeSessionMetrics,
  evaluateRecallAtK,
} from '../recommendation/evaluate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DAY_MS = 86_400_000;

describe('Recommendation Engine Step 4 — Profile Blending, Multi-Seed Ranking & Evaluation', () => {
  describe('1. Signed Max-Abs Normalization, Faster Mood Ramp & Incremental Accumulator', () => {
    it('normalizes 500 global events vs 15 calm events onto [-1, 1] so alpha=0.85 lets calm artists outrank global-only heavyweights', () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);
      const events = [];

      // 500 global events across 50 energetic hip-hop tracks (10 days spread so daily 2-play cap allows rich history + likes)
      for (let i = 0; i < 500; i++) {
        const trackIdx = i % 50;
        const dayOffset = Math.floor(i / 50);
        const ts = now - (dayOffset + 1) * DAY_MS + (i % 50) * 1000;
        const track = {
          videoId: `hype_vid_${trackIdx}`,
          title: `Hype Track ${trackIdx}`,
          artist: 'Global Heavyweight',
        };
        if (i < 50) {
          events.push(
            createFeedbackEvent({
              id: `hype_like_${i}`,
              track,
              action: 'like',
              ts,
              mood: 'Energetic',
            })
          );
        } else {
          events.push(
            createPlayEvent({
              id: `hype_play_${i}`,
              track,
              playedMs: 190000,
              durationMs: 200000,
              endedNaturally: true,
              ts,
              mood: 'Energetic',
            })
          );
        }
      }

      // Only 15 events in 'Chill' ('calm') mood for an ambient artist
      for (let j = 0; j < 15; j++) {
        const ts = now - (j % 5) * DAY_MS - j * 500;
        events.push(
          createPlayEvent({
            id: `calm_play_${j}`,
            track: {
              videoId: `calm_vid_${j}`,
              title: `Ambient Drift ${j}`,
              artist: 'Brian Eno',
            },
            playedMs: 240000,
            durationMs: 260000,
            endedNaturally: true,
            ts,
            mood: 'Chill',
          })
        );
      }

      const calmProfile = buildTasteProfile({
        events,
        activeMood: 'calm',
        variant: 'mood_blended',
        now,
      });

      assert.equal(calmProfile.eventsInActiveMood, 15);
      assert.equal(calmProfile.alpha, 0.85);

      const calmArtistScore = calmProfile.blendedArtistScores.get('brian eno');
      const globalArtistScore = calmProfile.blendedArtistScores.get('global heavyweight');
      assert.ok(
        calmArtistScore > globalArtistScore,
        `Expected calm artist (${calmArtistScore}) to outrank global-only artist (${globalArtistScore}) when activeMood=calm`
      );
      assert.equal(calmProfile.topArtists[0].canonicalArtist, 'brian eno');
      assert.equal(calmProfile.topSeeds[0].canonicalArtist, 'brian eno');

      // Verify all scores live strictly within [-1, 1]
      for (const score of calmProfile.blendedArtistScores.values()) {
        assert.ok(score >= -1 && score <= 1);
      }
      for (const score of calmProfile.blendedSongScores.values()) {
        assert.ok(score >= -1 && score <= 1);
      }

      // variant: 'global_only' forces alpha === 0 so global artist leads
      const globalOnlyProfile = buildTasteProfile({
        events,
        activeMood: 'calm',
        variant: 'global_only',
        now,
      });
      assert.equal(globalOnlyProfile.alpha, 0);
      assert.ok(
        globalOnlyProfile.blendedArtistScores.get('global heavyweight') >
          globalOnlyProfile.blendedArtistScores.get('brian eno')
      );
    });

    it('ramps alpha linearly to 5/15 at 5 mood events, handles zero/empty signedMaxAbsNormalize safely, and supports incremental patching', () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);
      const fiveCalmEvents = Array.from({ length: 5 }, (_, idx) =>
        createPlayEvent({
          id: `c5_${idx}`,
          track: { videoId: `v_${idx}`, title: `Calm ${idx}`, artist: 'Tycho' },
          playedMs: 180000,
          durationMs: 200000,
          endedNaturally: true,
          ts: now - idx * 1000,
          mood: 'Chill',
        })
      );

      const batchProfile = buildTasteProfile({
        events: fiveCalmEvents,
        activeMood: 'calm',
        variant: 'mood_blended',
        now,
      });
      assert.ok(Math.abs(batchProfile.alpha - 5 / 15) < 1e-9);

      // Incremental accumulator produces identical blended scores
      const acc = createProfileAccumulator();
      for (const evt of fiveCalmEvents) {
        applyEventToAccumulator(acc, evt);
        // Re-applying same event ID is idempotent
        applyEventToAccumulator(acc, evt);
      }
      const incProfile = buildTasteProfile({
        accumulator: acc,
        activeMood: 'calm',
        variant: 'mood_blended',
        now,
      });
      assert.deepEqual(incProfile.blendedSongScores, batchProfile.blendedSongScores);

      // Zero/empty normalization safety (never NaN or Infinity)
      const zeroNorm = signedMaxAbsNormalize(new Map([['a', 0], ['b', 1e-12]]));
      assert.equal(zeroNorm.get('a'), 0);
      assert.equal(zeroNorm.get('b'), 0);
    });
  });

  describe('2. Daily 2-Play Limit, Log2 Loop Cap & Autoplay Down-Weighting', () => {
    it('caps 20 same-day replays of one song so it never dwarfs a diverse artist with explicit likes', () => {
      const dayTs = Date.UTC(2026, 6, 15, 14, 0, 0);
      const events = [];

      // Obsessive looping: 20 replays of 1 track on the same UTC day
      for (let i = 0; i < 20; i++) {
        events.push(
          createPlayEvent({
            id: `loop_${i}`,
            track: { videoId: 'loop_v1', title: 'One Hit Loop', artist: 'Loop Artist' },
            playedMs: 195000,
            durationMs: 200000,
            endedNaturally: true,
            isReplay: i > 0,
            ts: dayTs + i * 60000,
            mood: 'unspecified',
          })
        );
      }

      // Diverse artist: 3 distinct liked songs (+3.0 each = 9.0 uncapped explicit feedback)
      for (let j = 1; j <= 3; j++) {
        events.push(
          createFeedbackEvent({
            id: `div_like_${j}`,
            track: {
              videoId: `div_v${j}`,
              title: `Diverse Cut ${j}`,
              artist: 'Seedhe Maut',
            },
            action: 'like',
            ts: dayTs + j * 1000,
            mood: 'unspecified',
          })
        );
      }

      const profile = buildTasteProfile({ events, now: dayTs + 3_600_000 });
      const loopArtistScore = profile.blendedArtistScores.get('loop artist');
      const diverseArtistScore = profile.blendedArtistScores.get('seedhe maut');

      assert.equal(diverseArtistScore, 1.0);
      // Max 2 daily credits (1.0 + 1.5 = 2.5) -> log2(1 + 2.5) ≈ 1.807 <= LOOP_SCORE_CAP (4.0) vs 9.0
      assert.ok(loopArtistScore < diverseArtistScore);
      assert.ok(loopArtistScore < LOOP_SCORE_CAP / 9.0);
    });

    it('weights autoplay completions at 0.5x and autoplay skips at 1.2x negative penalty', () => {
      const now = Date.UTC(2026, 6, 15, 18, 0, 0);
      const events = [
        createPlayEvent({
          id: 'manual_comp',
          track: { videoId: 'm1', title: 'Manual Pick', artist: 'Manual Act' },
          playedMs: 190000,
          durationMs: 200000,
          endedNaturally: true,
          ts: now,
          origin: 'user_pick',
        }),
        createPlayEvent({
          id: 'auto_comp',
          track: { videoId: 'a1', title: 'Auto Pass', artist: 'Auto Act' },
          playedMs: 190000,
          durationMs: 200000,
          endedNaturally: true,
          ts: now,
          origin: 'autoplay',
        }),
        createPlayEvent({
          id: 'manual_skip',
          track: { videoId: 'ms1', title: 'Manual Skip', artist: 'Manual Skip Act' },
          playedMs: 6000,
          durationMs: 200000,
          endedNaturally: false,
          ts: now,
          origin: 'user_pick',
        }),
        createPlayEvent({
          id: 'auto_skip',
          track: { videoId: 'as1', title: 'Auto Skip', artist: 'Auto Skip Act' },
          playedMs: 6000,
          durationMs: 200000,
          endedNaturally: false,
          ts: now,
          origin: 'autoplay',
        }),
      ];

      const profile = buildTasteProfile({ events, now });
      assert.ok(
        profile.blendedSongScores.get('manual act::manual pick') >
          profile.blendedSongScores.get('auto act::auto pass'),
        'Manual completion (1.0 -> log2(2)=1.0) must score higher than autoplay completion (0.5 -> log2(1.5)=0.585)'
      );
      assert.ok(
        profile.blendedSongScores.get('auto skip act::auto skip') <
          profile.blendedSongScores.get('manual skip act::manual skip'),
        'Autoplay skip (-1.8) must carry stronger negative penalty than manual skip (-1.5)'
      );
    });
  });

  describe('3. Mood-Scoped wrong_mood vs. Global Hides', () => {
    it('blocks and penalizes wrong_mood ONLY in that mood while hide_track and hide_artist block across ALL moods', () => {
      const now = Date.UTC(2026, 6, 15, 20, 0, 0);
      const trackBanger = { videoId: 'banger_1', title: 'Club Anthem', artist: 'Fred again..' };
      const trackHidden = { videoId: 'hide_1', title: 'Never Play', artist: 'Some Singer' };
      const trackBannedArtist = { videoId: 'ban_a1', title: 'Any Song', artist: 'Blocked Dude' };

      const events = [
        // User likes Club Anthem overall, but marks it wrong_mood when in 'Chill' ('calm')
        createFeedbackEvent({
          id: 'like_banger',
          track: trackBanger,
          action: 'like',
          ts: now - 10000,
          mood: 'Energetic',
        }),
        createFeedbackEvent({
          id: 'wm_calm',
          track: trackBanger,
          action: 'wrong_mood',
          ts: now - 5000,
          mood: 'Chill',
        }),
        createFeedbackEvent({
          id: 'hide_t1',
          track: trackHidden,
          action: 'hide_track',
          ts: now - 4000,
          mood: 'Chill',
        }),
        createFeedbackEvent({
          id: 'hide_art1',
          track: trackBannedArtist,
          action: 'hide_artist',
          ts: now - 3000,
          mood: 'Chill',
        }),
      ];

      const calmProfile = buildTasteProfile({ events, activeMood: 'calm', now });
      const energeticProfile = buildTasteProfile({ events, activeMood: 'energetic', now });

      const bangerKey = 'fred again..::club anthem';

      // Blocked in 'calm', NOT blocked or penalized in 'energetic'
      assert.equal(calmProfile.moodBlockedSongs.has(bangerKey), true);
      assert.equal(energeticProfile.moodBlockedSongs.has(bangerKey), false);
      assert.ok(energeticProfile.globalSongScores.get(bangerKey) > 0);
      assert.ok(energeticProfile.blendedSongScores.get(bangerKey) > 0);

      // Global hides apply in ALL moods
      for (const prof of [calmProfile, energeticProfile]) {
        assert.equal(prof.hiddenTrackIds.has('hide_1'), true);
        assert.equal(prof.hiddenSongKeys.has('some singer::never play'), true);
        assert.equal(prof.hiddenArtists.has('blocked dude'), true);
      }

      // Verify rankCandidates filters wrong_mood in calm but allows it in energetic (when allowLiked=true)
      const rawCandidates = [
        { ...trackBanger, seedSongKey: 'seed::1', seedTitle: 'Seed 1', seedScore: 1, rankInSeed: 0 },
        { ...trackHidden, seedSongKey: 'seed::1', seedTitle: 'Seed 1', seedScore: 1, rankInSeed: 1 },
        { videoId: 'ban_a2', title: 'Other Song', artist: 'Blocked Dude', seedSongKey: 'seed::1', rankInSeed: 2 },
      ];

      const calmRanked = rankCandidates({
        candidates: rawCandidates,
        profile: calmProfile,
        allowLiked: true,
        now,
      });
      assert.equal(calmRanked.length, 0);

      const energeticRanked = rankCandidates({
        candidates: rawCandidates,
        profile: energeticProfile,
        allowLiked: true,
        now,
      });
      assert.deepEqual(
        energeticRanked.map((c) => c.videoId),
        ['banger_1']
      );
    });
  });

  describe('4. Canonical songKey Deduplication & Additive Multi-Seed Scoring (rank.js)', () => {
    it('merges Topic/Official Audio vs Official Video uploads into 1 candidate preferring Topic/audio, scores 3-seed hits above 1-seed hits, caps seedScore <= 3.0, and drops liked songKeys', () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);
      const profile = buildTasteProfile({
        likedTracks: [
          // User liked "Holocene" on videoId 'liked_vid_original'
          { videoId: 'liked_vid_original', title: 'Holocene', artist: 'Bon Iver', addedAt: now - DAY_MS },
        ],
        now,
      });

      const candidates = [
        // Upload 1: Official Video of Nanchaku from Seed A
        {
          videoId: 'sm_video_upload',
          title: 'Nanchaku (Official Music Video)',
          artist: 'Seedhe Maut',
          seedSongKey: 'kr$na::hola amigo',
          seedTitle: 'Hola Amigo',
          seedScore: 0.9,
          rankInSeed: 1,
        },
        // Upload 2: Clean "- Topic" Official Audio of Nanchaku from Seed B -> must merge & win representative videoId!
        {
          videoId: 'sm_topic_audio',
          title: 'Nanchaku (Official Audio)',
          artist: 'Seedhe Maut - Topic',
          seedSongKey: 'raftaar::mantoiyat',
          seedTitle: 'Mantoiyat',
          seedScore: 0.9,
          rankInSeed: 1,
        },
        // Upload 3: Third distinct seed suggesting Nanchaku
        {
          videoId: 'sm_topic_audio',
          title: 'Nanchaku',
          artist: 'Seedhe Maut - Topic',
          seedSongKey: 'divine::3:59 am',
          seedTitle: '3:59 AM',
          seedScore: 0.9,
          rankInSeed: 1,
        },
        // Equal-rank single-seed candidate
        {
          videoId: 'single_seed_vid',
          title: 'Solo Suggestion',
          artist: 'Another Rapper - Topic',
          seedSongKey: 'kr$na::hola amigo',
          seedTitle: 'Hola Amigo',
          seedScore: 0.9,
          rankInSeed: 1,
        },
        // Candidate matching liked song by canonical songKey despite having a completely different YouTube videoId!
        {
          videoId: 'different_yt_reupload_99',
          title: 'Holocene [Lyrics] (4K)',
          artist: 'Bon Iver - Topic',
          seedSongKey: 'kr$na::hola amigo',
          seedTitle: 'Hola Amigo',
          seedScore: 1.0,
          rankInSeed: 0,
        },
      ];

      const merged = mergeAndDedupeCandidates(candidates, profile);
      const mergedNanchaku = merged.find((m) => m.songKey === 'seedhe maut::nanchaku');
      assert.ok(mergedNanchaku);
      assert.equal(mergedNanchaku.videoId, 'sm_topic_audio');
      assert.equal(mergedNanchaku.provenance.length, 3);

      const ranked = rankCandidates({
        candidates,
        profile,
        explorationRatio: 0,
        rngSeed: 'dedupe_test',
        now,
      });

      // Holocene re-upload excluded by likedSongKeys; 2 unique tracks remain
      assert.equal(ranked.length, 2);
      assert.equal(ranked[0].videoId, 'sm_topic_audio');
      assert.equal(ranked[1].videoId, 'single_seed_vid');
      assert.ok(ranked[0].seedScore > ranked[1].seedScore);
      assert.match(ranked[0].reason, /\+ 2 more tracks you like/);

      // Verify seedScore cap at 3.0 even when 12 distinct high-weight seeds suggest the same song at rank 0
      const twelveSeedCandidates = Array.from({ length: 12 }, (_, idx) => ({
        videoId: 'mega_hit',
        title: 'Universal Hit',
        artist: 'Consensus Artist',
        seedSongKey: `seed_artist_${idx}::seed_song_${idx}`,
        seedTitle: `Seed ${idx}`,
        seedScore: 1.0,
        rankInSeed: 0,
      }));
      const cappedRanked = rankCandidates({
        candidates: twelveSeedCandidates,
        profile,
        explorationRatio: 0,
        now,
      });
      assert.equal(cappedRanked[0].seedScore, SEED_SCORE_CAP);

      // Verify formatReason variants
      assert.equal(
        formatReason({ isExploration: true, provenance: [{ seedTitle: 'Archangel' }] }, profile),
        'Fresh pick from Archangel'
      );
      assert.equal(
        formatReason(
          { isExploration: false, provenance: [{ source: 'mood_search' }] },
          { activeMood: 'calm', alpha: 0.6 }
        ),
        'Fits your calm mood'
      );
      assert.equal(
        formatReason(
          { artist: 'Burial', isExploration: false, provenance: [{ source: 'artist_search' }] },
          profile
        ),
        'More from Burial'
      );
    });
  });

  describe('5. Diversity Cap, 80/20 Seeded Exploration, Shelves & Autoplay', () => {
    it('enforces max 2 tracks per artist, interleaves 20% exploration picks deterministically, rotates on feedEpoch change, and builds shelves/autoplay', () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);
      const profile = buildTasteProfile({
        events: [
          createFeedbackEvent({
            id: 'l1',
            track: { videoId: 's1', title: 'Xtal', artist: 'Aphex Twin' },
            action: 'like',
            ts: now - 2 * DAY_MS,
          }),
          createFeedbackEvent({
            id: 'l2',
            track: { videoId: 's2', title: 'Archangel', artist: 'Burial' },
            action: 'like',
            ts: now - 2 * DAY_MS,
          }),
          createPlayEvent({
            id: 'p1',
            track: { videoId: 's1', title: 'Xtal', artist: 'Aphex Twin' },
            playedMs: 250000,
            durationMs: 290000,
            endedNaturally: true,
            ts: now - 2 * DAY_MS,
          }),
          createPlayEvent({
            id: 'p2',
            track: { videoId: 's2', title: 'Archangel', artist: 'Burial' },
            playedMs: 220000,
            durationMs: 238000,
            endedNaturally: true,
            ts: now - 2 * DAY_MS,
          }),
          createPlayEvent({
            id: 'p3',
            track: { videoId: 's3', title: 'Nights', artist: 'Frank Ocean' },
            playedMs: 290000,
            durationMs: 307000,
            endedNaturally: true,
            ts: now - 2 * DAY_MS,
          }),
        ],
        now,
      });

      // Build 45 candidates: include 8 songs by the same artist ("Overrepresented Artist") to test maxPerArtist=2,
      // plus 37 diverse artists across deeper seed ranks for exploration sampling.
      const candidates = [];
      for (let i = 0; i < 8; i++) {
        candidates.push({
          videoId: `over_${i}`,
          title: `Spam Cut ${i}`,
          artist: 'Overrepresented Artist',
          seedSongKey: 'aphex twin::xtal',
          seedTitle: 'Xtal',
          seedScore: 1.0,
          rankInSeed: i,
        });
      }
      for (let j = 0; j < 37; j++) {
        const useSecondSeed = j % 2 === 1;
        candidates.push({
          videoId: `cand_${j}`,
          title: `Discovery Track ${j}`,
          artist: `Indie Artist ${Math.floor(j / 2)}`,
          seedSongKey: useSecondSeed ? 'burial::archangel' : 'aphex twin::xtal',
          seedTitle: useSecondSeed ? 'Archangel' : 'Xtal',
          seedScore: 0.95,
          rankInSeed: j + 1,
        });
      }

      const runA = rankCandidates({
        candidates,
        profile,
        limit: 20,
        maxPerArtist: 2,
        explorationRatio: 0.2,
        localDate: '2026-07-20',
        feedEpoch: 0,
        now,
      });
      const runB = rankCandidates({
        candidates,
        profile,
        limit: 20,
        maxPerArtist: 2,
        explorationRatio: 0.2,
        localDate: '2026-07-20',
        feedEpoch: 0,
        now,
      });
      const runEpoch1 = rankCandidates({
        candidates,
        profile,
        limit: 20,
        maxPerArtist: 2,
        explorationRatio: 0.2,
        localDate: '2026-07-20',
        feedEpoch: 1,
        now,
      });

      assert.equal(runA.length, 20);

      // 1. Exact determinism for identical seed / feedEpoch
      assert.deepEqual(
        runA.map((c) => c.videoId),
        runB.map((c) => c.videoId)
      );

      // 2. Max 2 tracks per canonicalArtist across entire feed
      const artistCounts = new Map();
      for (const item of runA) {
        const nextCount = (artistCounts.get(item.canonicalArtist) || 0) + 1;
        artistCounts.set(item.canonicalArtist, nextCount);
        assert.ok(
          nextCount <= 2,
          `Artist "${item.canonicalArtist}" exceeded maxPerArtist=2 with ${nextCount} tracks`
        );
      }

      // 3. 20% of 20 = 4 exploration picks interleaved evenly at 0-based indices 4, 9, 14, 19 (slots 5, 10, 15, 20)
      const exploreIndices = runA
        .map((item, idx) => (item.isExploration ? idx : -1))
        .filter((idx) => idx !== -1);
      assert.deepEqual(exploreIndices, [4, 9, 14, 19]);

      // 4. Changing feedEpoch rotates exploration picks
      assert.notDeepEqual(
        runA.filter((c) => c.isExploration).map((c) => c.videoId),
        runEpoch1.filter((c) => c.isExploration).map((c) => c.videoId)
      );

      // 5. Seeded RNG outputs floats strictly in [0, 1)
      const rng = createSeededRng('unit-test-seed');
      for (let n = 0; n < 50; n++) {
        const v = rng();
        assert.ok(v >= 0 && v < 1);
      }

      // 6. Because You Liked shelves (2 distinct seed artists)
      const shelves = buildBecauseYouLikedShelves({
        candidates,
        profile,
        maxShelves: 2,
        tracksPerShelf: 6,
        now,
      });
      assert.equal(shelves.length, 2);
      assert.notEqual(shelves[0].seed.canonicalArtist, shelves[1].seed.canonicalArtist);
      assert.match(shelves[0].title, /^Because you liked /);

      // 7. Autoplay next avoids repeating recentArtists[0]
      const firstArtist = runA[0].canonicalArtist;
      const nextAuto = pickAutoplayNext({
        rankedCandidates: runA,
        excludeVideoIds: new Set([runA[0].videoId]),
        recentArtists: [firstArtist],
      });
      assert.ok(nextAuto);
      assert.notEqual(nextAuto.canonicalArtist, firstArtist);
    });
  });

  describe('6. Single-User Evaluation & Zero-Leakage Recall@K (evaluate.js)', () => {
    it('alternates getVariantForDate on consecutive days and computes accurate per-variant session metrics', () => {
      const dayA = new Date(2026, 6, 10, 12, 0, 0).getTime();
      const dayB = new Date(2026, 6, 11, 12, 0, 0).getTime();

      assert.notEqual(getVariantForDate(dayA, true), getVariantForDate(dayB, true));
      assert.equal(getVariantForDate(dayA, false), 'mood_blended');
      assert.equal(getVariantForDate(dayB, false), 'mood_blended');

      const impressions = [
        createImpressionBatch({
          id: 'imp_mb',
          shelfId: 'for_you',
          variant: 'mood_blended',
          items: [
            { videoId: 'v1', title: 'S1', artist: 'A1' },
            { videoId: 'v2', title: 'S2', artist: 'A2' },
            { videoId: 'v3', title: 'S3', artist: 'A3' },
            { videoId: 'v4', title: 'S4', artist: 'A4' },
          ],
        }),
        createImpressionBatch({
          id: 'imp_go',
          shelfId: 'for_you',
          variant: 'global_only',
          items: [
            { videoId: 'v5', title: 'S5', artist: 'A5' },
            { videoId: 'v6', title: 'S6', artist: 'A6' },
          ],
        }),
      ];

      const events = [
        // mood_blended: 2 rec_shelf plays (1 completed, 1 skipped) + 1 bounce (ignored) + 3 thumbs_up + 1 thumbs_down + 1 wrong_mood
        createPlayEvent({
          id: 'mb_p1',
          track: { videoId: 'v1', title: 'S1', artist: 'A1' },
          playedMs: 190000,
          durationMs: 200000,
          endedNaturally: true,
          origin: 'rec_shelf',
          variant: 'mood_blended',
        }),
        createPlayEvent({
          id: 'mb_p2',
          track: { videoId: 'v2', title: 'S2', artist: 'A2' },
          playedMs: 8000,
          durationMs: 200000,
          endedNaturally: false,
          origin: 'rec_shelf',
          variant: 'mood_blended',
        }),
        createPlayEvent({
          id: 'mb_bounce',
          track: { videoId: 'v3', title: 'S3', artist: 'A3' },
          playedMs: 900,
          durationMs: 200000,
          endedNaturally: false,
          origin: 'rec_shelf',
          variant: 'mood_blended',
        }),
        createFeedbackEvent({ id: 'tu1', track: { videoId: 'v1', title: 'S1', artist: 'A1' }, action: 'thumbs_up', variant: 'mood_blended' }),
        createFeedbackEvent({ id: 'tu2', track: { videoId: 'v2', title: 'S2', artist: 'A2' }, action: 'thumbs_up', variant: 'mood_blended' }),
        createFeedbackEvent({ id: 'tu3', track: { videoId: 'v3', title: 'S3', artist: 'A3' }, action: 'thumbs_up', variant: 'mood_blended' }),
        createFeedbackEvent({ id: 'td1', track: { videoId: 'v4', title: 'S4', artist: 'A4' }, action: 'thumbs_down', variant: 'mood_blended' }),
        createFeedbackEvent({ id: 'wm1', track: { videoId: 'v4', title: 'S4', artist: 'A4' }, action: 'wrong_mood', mood: 'calm', variant: 'mood_blended' }),

        // global_only: 1 partial play (>50% duration)
        createPlayEvent({
          id: 'go_p1',
          track: { videoId: 'v5', title: 'S5', artist: 'A5' },
          playedMs: 120000,
          durationMs: 200000,
          endedNaturally: false,
          origin: 'user_pick',
          variant: 'global_only',
        }),
      ];

      const metrics = computeSessionMetrics({ events, impressions });

      const mb = metrics.byVariant.mood_blended;
      assert.equal(mb.impressionBatches, 1);
      assert.equal(mb.impressionItems, 4);
      assert.equal(mb.recClicks, 2);
      assert.equal(mb.ctr, 0.5);
      assert.equal(mb.playCount, 2);
      assert.equal(mb.halfPlayRate, 0.5);
      assert.equal(mb.completionRate, 0.5);
      assert.equal(mb.skipRate, 0.5);
      assert.equal(mb.thumbsUp, 3);
      assert.equal(mb.thumbsDown, 1);
      assert.equal(mb.wrongMood, 1);
      assert.equal(mb.positiveFeedbackRatio, 0.75);

      const go = metrics.byVariant.global_only;
      assert.equal(go.impressionItems, 2);
      assert.equal(go.recClicks, 0);
      assert.equal(go.ctr, 0);
      assert.equal(go.playCount, 1);
      assert.equal(go.halfPlayRate, 1.0);
      assert.equal(metrics.lowSample, true);
      assert.match(metrics.note, /noisy at small sample sizes/i);
    });

    it('enforces minLikes=50 eligibility and runs zero-leakage Recall@50 on a 60-like chronological dataset', () => {
      const now = Date.UTC(2026, 6, 20, 12, 0, 0);

      // 30 likes -> ineligible
      const thirtyLikes = Array.from({ length: 30 }, (_, i) => ({
        videoId: `l_${i}`,
        title: `Liked ${i}`,
        artist: `Artist ${i}`,
        addedAt: now - i * 60000,
      }));
      const ineligible = evaluateRecallAtK({ likes: thirtyLikes, now });
      assert.equal(ineligible.eligible, false);
      assert.equal(ineligible.recallAtK, null);

      // 60 likes: oldest 40 (indices 0..39) = training likes; newest 20 (indices 40..59) = holdout likes
      const sixtyLikes = Array.from({ length: 60 }, (_, i) => ({
        videoId: `like_vid_${i}`,
        title: `Track Number ${i}`,
        artist: `Creator ${i}`,
        addedAt: now - (60 - i) * DAY_MS, // i=59 is newest, i=0 is oldest
      }));

      // Deliberately add play events on held-out tracks (indices 55..59) AND populate poisoned candidates
      // keyed by held-out tracks to verify zero-leakage filtering strips them completely!
      const events = [
        // Training track play (index 39 -> top training seed)
        createPlayEvent({
          id: 'train_seed_play',
          track: sixtyLikes[39],
          playedMs: 200000,
          durationMs: 210000,
          endedNaturally: true,
          ts: now - 22 * DAY_MS,
        }),
        // Held-out track play (index 58) -> MUST be stripped so index 58 never becomes a seed!
        createPlayEvent({
          id: 'leak_attempt_play',
          track: sixtyLikes[58],
          playedMs: 200000,
          durationMs: 210000,
          endedNaturally: true,
          ts: now - DAY_MS,
        }),
      ];

      const candidatesBySeed = {
        // Legitimate recommendations from training seed index 39: recovers 5 held-out likes (40..44) + noise
        'creator 39::track number 39': [
          sixtyLikes[40],
          sixtyLikes[41],
          sixtyLikes[42],
          sixtyLikes[43],
          sixtyLikes[44],
          ...Array.from({ length: 20 }, (_, n) => ({
            videoId: `distractor_${n}`,
            title: `Distractor ${n}`,
            artist: `Other Act ${n}`,
          })),
        ],
        // Poisoned map entry keyed by a HELD-OUT track (index 58) pointing to the other 15 holdouts (45..59):
        // If zero-leakage failed and index 58 leaked into trainProfile.topSeeds, hitCount would jump above 5!
        'creator 58::track number 58': sixtyLikes.slice(45, 60),
      };

      const evalRes = evaluateRecallAtK({
        likes: sixtyLikes,
        events,
        candidatesBySeed,
        k: 50,
        holdoutCount: 20,
        minLikes: 50,
        now,
      });

      assert.equal(evalRes.eligible, true);
      assert.equal(evalRes.holdoutSize, 20);
      assert.equal(evalRes.hitCount, 5);
      assert.equal(evalRes.recallAtK, 5 / 20);
      assert.match(evalRes.note, /Directional sanity check/i);
    });
  });

  describe('7. Cross-Platform & Web Worker Purity Check', () => {
    it('guarantees profile.js, rank.js, and evaluate.js have zero references to DOM, storage, React, Node, or Capacitor APIs', () => {
      const recDir = path.resolve(__dirname, '../recommendation');
      for (const fileName of ['profile.js', 'rank.js', 'evaluate.js']) {
        const src = fs.readFileSync(path.join(recDir, fileName), 'utf8');
        assert.equal(/\bwindow\b/.test(src), false, `${fileName} must not reference window`);
        assert.equal(/\bdocument\b/.test(src), false, `${fileName} must not reference document`);
        assert.equal(/\blocalStorage\b/.test(src), false, `${fileName} must not reference localStorage`);
        assert.equal(/@capacitor\//.test(src), false, `${fileName} must not import @capacitor/*`);
        assert.equal(/from\s+['"]react['"]/.test(src), false, `${fileName} must not import react`);
        assert.equal(/from\s+['"]node:/.test(src), false, `${fileName} must not import node:* built-ins`);
      }
    });
  });
});
