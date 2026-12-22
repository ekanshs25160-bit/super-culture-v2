import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GENRE_CLUSTERS,
  assignTrackCluster,
  buildClusterSeedGroups,
  buildGenreClusterMixes,
} from '../recommendation/clusters.js';
import { buildTasteProfile } from '../recommendation/profile.js';
import { createPlayEvent, createFeedbackEvent } from '../recommendation/events.js';
import { createMemoryDriver, createRecStorage } from '../recommendation/storage.js';
import { createRecommendationEngine } from '../recommendation/index.js';
import { buildSongKey } from '../recommendation/normalize.js';
import { parseCsvPlaylist } from '../utils/csvPlaylistParser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

describe('Genre-Cluster Mixes: assignTrackCluster', () => {
  it('prefers specific multi-word genre phrases over generic substrings', () => {
    assert.equal(GENRE_CLUSTERS.length, 6);

    assert.equal(
      assignTrackCluster({ genres: ['desi hip hop', 'hip hop'] }).clusterId,
      'desi_hiphop'
    );
    assert.equal(
      assignTrackCluster({ genres: ['punjabi pop', 'pop'] }).clusterId,
      'desi_hiphop'
    );
    assert.equal(
      assignTrackCluster({ genres: ['pop rap'] }).clusterId,
      'rap_trap'
    );
    assert.equal(
      assignTrackCluster({ genres: ['indie rock'] }).clusterId,
      'rock_alt'
    );
    assert.equal(
      assignTrackCluster({ genres: ['modern bollywood', 'sufi'] }).clusterId,
      'bollywood_sufi'
    );
    assert.equal(
      assignTrackCluster({ genres: ['bedroom pop', 'dream pop'] }).clusterId,
      'chill_soft'
    );
    assert.equal(
      assignTrackCluster({ genres: ['synthpop', 'edm'] }).clusterId,
      'pop_dance'
    );
  });

  it('falls back to artist centroid genres with discounted confidence', () => {
    const direct = assignTrackCluster({ genres: ['desi hip hop'] });
    const fallback = assignTrackCluster(
      { genres: [] },
      { genres: ['desi hip hop'] }
    );
    assert.equal(fallback.clusterId, 'desi_hiphop');
    assert.ok(fallback.confidence < direct.confidence);
    assert.ok(fallback.confidence > 0);
  });

  it('uses acoustic feature fallback rules when genres are blank', () => {
    assert.equal(
      assignTrackCluster({ genres: [], acousticness: 0.72, energy: 0.38 }).clusterId,
      'chill_soft'
    );
    assert.equal(
      assignTrackCluster({ genres: [], energy: 0.82, speechiness: 0.24, danceability: 0.72 }).clusterId,
      'rap_trap'
    );
    assert.equal(
      assignTrackCluster({ genres: [], energy: 0.82, danceability: 0.8, speechiness: 0.05 }).clusterId,
      'pop_dance'
    );
    assert.equal(
      assignTrackCluster({ genres: [], energy: 0.42, acousticness: 0.2, speechiness: 0.04 }).clusterId,
      'chill_soft'
    );
    assert.equal(
      assignTrackCluster({ genres: [], energy: 0.62, acousticness: 0.2, danceability: 0.5, speechiness: 0.05 }).clusterId,
      'pop_dance'
    );
  });
});

describe('Genre-Cluster Mixes: sizing, maxPerArtist: 4, and mood ordering', () => {
  const BASE_NOW = Date.UTC(2026, 4, 10, 12, 0, 0);

  function buildMultiClusterFixture() {
    const seedTracks = [
      // Cluster 1: Desi & Punjabi Hip-Hop
      { videoId: 'dh1', title: 'Nanchaku', artist: 'Seedhe Maut', genres: ['desi hip hop', 'hindi hip hop'], energy: 0.86, danceability: 0.78, acousticness: 0.08, speechiness: 0.28, valence: 0.64, tempo: 138 },
      { videoId: 'dh2', title: 'Softly', artist: 'Karan Aujla', genres: ['punjabi hip hop', 'punjabi pop'], energy: 0.78, danceability: 0.82, acousticness: 0.14, speechiness: 0.18, valence: 0.68, tempo: 122 },
      { videoId: 'dh3', title: 'No Cap', artist: 'KR$NA', genres: ['desi hip hop'], energy: 0.84, danceability: 0.72, acousticness: 0.1, speechiness: 0.31, valence: 0.52, tempo: 132 },

      // Cluster 2: Chill & Soft
      { videoId: 'ch1', title: 'Cold Mess', artist: 'Prateek Kuhad', genres: ['acoustic', 'indie'], energy: 0.32, danceability: 0.48, acousticness: 0.84, speechiness: 0.04, valence: 0.38, tempo: 92 },
      { videoId: 'ch2', title: 'Baarishein', artist: 'Anuv Jain', genres: ['acoustic', 'indian indie'], energy: 0.28, danceability: 0.46, acousticness: 0.88, speechiness: 0.03, valence: 0.4, tempo: 88 },
      { videoId: 'ch3', title: 'Thinkin Bout You', artist: 'Frank Ocean', genres: ['r&b', 'soul'], energy: 0.36, danceability: 0.54, acousticness: 0.72, speechiness: 0.05, valence: 0.42, tempo: 96 },

      // Cluster 3: Bollywood & Sufi
      { videoId: 'bs1', title: 'Kun Faya Kun', artist: 'A.R. Rahman', genres: ['sufi', 'qawwali', 'bollywood'], energy: 0.44, danceability: 0.52, acousticness: 0.66, speechiness: 0.04, valence: 0.5, tempo: 102 },
      { videoId: 'bs2', title: 'Channa Mereya', artist: 'Arijit Singh', genres: ['bollywood', 'hindi pop'], energy: 0.48, danceability: 0.49, acousticness: 0.62, speechiness: 0.04, valence: 0.32, tempo: 98 },

      // Cluster 4: Pop & Dance
      { videoId: 'pd1', title: 'One More Time', artist: 'Daft Punk', genres: ['house', 'electronic', 'dance'], energy: 0.88, danceability: 0.86, acousticness: 0.06, speechiness: 0.06, valence: 0.84, tempo: 123 },
      { videoId: 'pd2', title: 'Blinding Lights', artist: 'The Weeknd', genres: ['synthpop', 'pop'], energy: 0.82, danceability: 0.78, acousticness: 0.08, speechiness: 0.05, valence: 0.72, tempo: 171 },
    ];

    const events = [];
    const trackFeatures = [];
    for (const s of seedTracks) {
      events.push(
        createPlayEvent({
          track: s,
          playedMs: 180_000,
          durationMs: 190_000,
          endedNaturally: true,
          ts: BASE_NOW - 3 * 86_400_000,
          mood: s.energy >= 0.7 ? 'energetic' : 'calm',
          origin: 'user_pick',
        })
      );
      const key = buildSongKey(s);
      trackFeatures.push({
        songKey: key.songKey,
        title: s.title,
        artist: s.artist,
        canonicalArtist: key.canonicalArtist,
        genres: s.genres,
        energy: s.energy,
        danceability: s.danceability,
        acousticness: s.acousticness,
        speechiness: s.speechiness,
        valence: s.valence,
        tempo: s.tempo,
      });
    }

    // Generate 45 candidates per cluster (15 artists -> max 4 per artist easily yields 40 tracks!)
    // Give Artist 0 of Desi Hip-Hop 10 tracks to verify maxPerArtist = 4 strictly holds.
    const candidates = [];
    const makeCandidatesForSeed = (seed, prefix, artistBase, count) => {
      const seedKey = buildSongKey(seed).songKey;
      for (let i = 0; i < count; i++) {
        const artistName =
          i < 10 && prefix === 'dh'
            ? 'Seedhe Maut'
            : `${artistBase} ${i % 12}`;
        candidates.push({
          videoId: `${prefix}_cand_${i}`,
          title: `${prefix.toUpperCase()} Track ${i}`,
          artist: artistName,
          durationMs: 200_000,
          source: 'up_next',
          seedVideoId: seed.videoId,
          seedSongKey: seedKey,
          seedTitle: seed.title,
          seedArtist: seed.artist,
          seedScore: 0.9,
          rankInSeed: i,
          clusterId: assignTrackCluster(seed).clusterId,
        });
      }
    };

    makeCandidatesForSeed(seedTracks[0], 'dh', 'Desi MC', 45);
    makeCandidatesForSeed(seedTracks[3], 'ch', 'Indie Voice', 42);
    makeCandidatesForSeed(seedTracks[6], 'bs', 'Sufi Singer', 40);
    makeCandidatesForSeed(seedTracks[8], 'pd', 'DJ Producer', 42);

    return { events, trackFeatures, candidates };
  }

  it('builds 4 cohesive 35-40 track mixes enforcing maxPerArtist: 4', () => {
    const { events, trackFeatures, candidates } = buildMultiClusterFixture();
    const profile = buildTasteProfile({
      events,
      trackFeatures,
      activeMood: 'unspecified',
      now: BASE_NOW,
    });
    const clusterGroups = buildClusterSeedGroups({
      profile,
      trackFeaturesMap: profile.trackFeaturesBySongKey,
      artistCentroids: profile.artistCentroids,
      maxClusters: 4,
      seedsPerCluster: 4,
    });

    assert.equal(clusterGroups.length, 4);

    const mixes = buildGenreClusterMixes({
      clusterGroups,
      candidates,
      profile,
      activeMood: 'unspecified',
      tracksPerMix: 40,
      maxPerArtist: 4,
      now: BASE_NOW,
    });

    assert.equal(mixes.length, 4);
    for (const mix of mixes) {
      assert.ok(mix.id.startsWith('mix_'));
      assert.ok(mix.trackCount >= 35 && mix.trackCount <= 40, `Expected 35-40 tracks for ${mix.id}, got ${mix.trackCount}`);
      assert.equal(mix.trackCount, mix.items.length);

      const perArtist = new Map();
      for (const item of mix.items) {
        const key = item.canonicalArtist || item.artist.toLowerCase();
        const nextCount = (perArtist.get(key) || 0) + 1;
        perArtist.set(key, nextCount);
        assert.ok(nextCount <= 4, `Artist ${key} exceeded maxPerArtist=4 in ${mix.id}: ${nextCount}`);
      }
    }
  });

  it('sorts mixes so best-fitting cluster appears first under activeMood', () => {
    const { events, trackFeatures, candidates } = buildMultiClusterFixture();

    const calmProfile = buildTasteProfile({
      events,
      trackFeatures,
      activeMood: 'calm',
      now: BASE_NOW,
    });
    const calmGroups = buildClusterSeedGroups({
      profile: calmProfile,
      trackFeaturesMap: calmProfile.trackFeaturesBySongKey,
      artistCentroids: calmProfile.artistCentroids,
      maxClusters: 4,
      seedsPerCluster: 4,
    });
    const calmMixes = buildGenreClusterMixes({
      clusterGroups: calmGroups,
      candidates,
      profile: calmProfile,
      activeMood: 'calm',
      now: BASE_NOW,
    });
    assert.ok(
      calmMixes[0].clusterId === 'chill_soft' || calmMixes[0].clusterId === 'bollywood_sufi',
      `Expected calm-aligned mix first, got ${calmMixes[0].clusterId}`
    );

    const energeticProfile = buildTasteProfile({
      events,
      trackFeatures,
      activeMood: 'energetic',
      now: BASE_NOW,
    });
    const energeticGroups = buildClusterSeedGroups({
      profile: energeticProfile,
      trackFeaturesMap: energeticProfile.trackFeaturesBySongKey,
      artistCentroids: energeticProfile.artistCentroids,
      maxClusters: 4,
      seedsPerCluster: 4,
    });
    const energeticMixes = buildGenreClusterMixes({
      clusterGroups: energeticGroups,
      candidates,
      profile: energeticProfile,
      activeMood: 'energetic',
      now: BASE_NOW,
    });
    assert.ok(
      energeticMixes[0].clusterId === 'desi_hiphop' || energeticMixes[0].clusterId === 'pop_dance',
      `Expected energetic-aligned mix first, got ${energeticMixes[0].clusterId}`
    );
  });
});

describe('isGeneratedMix: true feedback-loop guard', () => {
  const BASE_NOW = Date.UTC(2026, 4, 12, 10, 0, 0);

  it('skips generated mix playlists as baseline +2.0 signals while still learning from regular playlists and real plays', () => {
    const regularTrack = { videoId: 'reg1', title: 'Regular Song', artist: 'Regular Artist', addedAt: BASE_NOW };
    const genMixTrack = { videoId: 'gen1', title: 'Generated Song', artist: 'Auto Artist', addedAt: BASE_NOW };
    const playedGenTrack = { videoId: 'gen2', title: 'Actually Played', artist: 'Played Artist', addedAt: BASE_NOW };

    const profile = buildTasteProfile({
      playlists: [
        { id: 'pl-regular', name: 'My Playlist', tracks: [regularTrack] },
        { id: 'pl-gen', name: 'Desi Mix', isGeneratedMix: true, tracks: [genMixTrack, playedGenTrack] },
      ],
      playlistTracks: [
        { videoId: 'gen3', title: 'Flat Generated Song', artist: 'Flat Auto Artist', isGeneratedMix: true, addedAt: BASE_NOW },
      ],
      events: [
        createPlayEvent({
          track: playedGenTrack,
          playedMs: 185_000,
          durationMs: 190_000,
          endedNaturally: true,
          ts: BASE_NOW - 10_000,
          mood: 'energetic',
          origin: 'playlist',
        }),
        createFeedbackEvent({
          track: playedGenTrack,
          action: 'like',
          ts: BASE_NOW - 5_000,
          mood: 'energetic',
          origin: 'playlist',
        }),
      ],
      now: BASE_NOW,
    });

    const regKey = buildSongKey(regularTrack).songKey;
    const genKey = buildSongKey(genMixTrack).songKey;
    const flatGenKey = buildSongKey({ videoId: 'gen3', title: 'Flat Generated Song', artist: 'Flat Auto Artist' }).songKey;
    const playedGenKey = buildSongKey(playedGenTrack).songKey;

    assert.ok((profile.blendedSongScores.get(regKey) || 0) > 0, 'Regular playlist track should contribute baseline +2.0');
    assert.equal(profile.blendedSongScores.get(genKey) || 0, 0, 'isGeneratedMix playlist track must NOT get baseline +2.0');
    assert.equal(profile.blendedSongScores.get(flatGenKey) || 0, 0, 'flat track with isGeneratedMix: true must NOT get baseline +2.0');
    assert.ok((profile.blendedSongScores.get(playedGenKey) || 0) > 0, 'Real play + like on a saved generated mix track must still learn');
  });
});

describe('2-hop extendClusterMix deduplication & YouTube budget cap', () => {
  it('picks 2 unused tracks from mix.items, deduplicates results, and stops at 36 req/hr budget', async () => {
    const now = Date.UTC(2026, 4, 15, 10, 0, 0);
    const storage = createRecStorage({
      driver: createMemoryDriver(),
      nowFn: () => now,
    });

    const calledSeeds = [];
    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      nowFn: () => now,
      sleepFn: async () => {},
      subscribeToRuntime: false,
      ytAdapters: {
        fetchUpNext: async (vid) => {
          calledSeeds.push(vid);
          return [
            // Duplicate of existing mix item -> must be deduped out
            { videoId: 'item_1', title: 'Mix Item 1', artist: 'Artist 1', durationMs: 200_000 },
            // Fresh 2-hop tracks
            ...Array.from({ length: 10 }, (_, idx) => ({
              videoId: `hop_${vid}_${idx}`,
              title: `Hop From ${vid} Track ${idx}`,
              artist: `Hop Artist ${vid} ${idx}`,
              durationMs: 205_000,
            })),
          ];
        },
        searchMusic: async () => [],
      },
    });

    const mix = {
      id: 'mix_desi_hiphop',
      clusterId: 'desi_hiphop',
      title: 'Desi & Punjabi Hip-Hop',
      seedSongKeys: ['seedhe maut::nanchaku'],
      items: [
        { videoId: 'seed1', songKey: 'seedhe maut::nanchaku', title: 'Nanchaku', artist: 'Seedhe Maut', canonicalArtist: 'seedhe maut', score: 2.0 },
        { videoId: 'item_1', songKey: 'artist 1::mix item 1', title: 'Mix Item 1', artist: 'Artist 1', canonicalArtist: 'artist 1', score: 1.8 },
        { videoId: 'item_2', songKey: 'artist 2::mix item 2', title: 'Mix Item 2', artist: 'Artist 2', canonicalArtist: 'artist 2', score: 1.6 },
        { videoId: 'item_3', songKey: 'artist 3::mix item 3', title: 'Mix Item 3', artist: 'Artist 3', canonicalArtist: 'artist 3', score: 1.4 },
        { videoId: 'item_4', songKey: 'artist 4::mix item 4', title: 'Mix Item 4', artist: 'Artist 4', canonicalArtist: 'artist 4', score: 1.2 },
      ],
    };

    const res1 = await engine.extendClusterMix({ mix, count: 15, activeMood: 'energetic' });
    assert.deepEqual(calledSeeds, ['item_1', 'item_2']);
    assert.equal(res1.addedCount, 15);
    assert.ok(!res1.tracks.some((t) => t.videoId === 'item_1'), 'Existing videoId must be deduped');
    assert.equal(res1.budgetExhausted, false);
    assert.deepEqual(res1.expandedSeedSongKeys, [
      'artist 1::mix item 1',
      'artist 2::mix item 2',
    ]);

    // Second hop picks 2 top-scoring unused tracks (never repeating seed1, item_1, or item_2)
    calledSeeds.length = 0;
    const expandedMix = {
      ...mix,
      items: [...mix.items, ...res1.tracks],
      expandedSeedSongKeys: res1.expandedSeedSongKeys,
    };
    const res2 = await engine.extendClusterMix({ mix: expandedMix, count: 15, activeMood: 'energetic' });
    assert.equal(calledSeeds.length, 2);
    assert.ok(!calledSeeds.includes('seed1'), 'Original seed must not be reused');
    assert.ok(!calledSeeds.includes('item_1'), 'Hop 1 seed item_1 must not be reused');
    assert.ok(!calledSeeds.includes('item_2'), 'Hop 1 seed item_2 must not be reused');
    assert.equal(res2.addedCount, 15);
    const expandedIds = new Set(expandedMix.items.map((it) => it.videoId));
    assert.ok(
      res2.tracks.every((t) => !expandedIds.has(t.videoId)),
      'Hop 2 tracks must be deduplicated against existing mix items'
    );

    // Exhaust hourly YT budget (36/36) and confirm budgetExhausted: true with 0 new network calls
    await storage.setMeta('ytBudgetState', {
      hourWindowStart: now,
      requestCount: 36,
      consecutiveFailures: 0,
      cooldownUntil: 0,
    });
    calledSeeds.length = 0;
    const hop3Mix = {
      ...expandedMix,
      items: [
        ...expandedMix.items,
        { videoId: 'item_5', songKey: 'artist 5::mix item 5', title: 'Mix Item 5', artist: 'Artist 5', canonicalArtist: 'artist 5', score: 1.0 },
        { videoId: 'item_6', songKey: 'artist 6::mix item 6', title: 'Mix Item 6', artist: 'Artist 6', canonicalArtist: 'artist 6', score: 0.9 },
      ],
      expandedSeedSongKeys: [...expandedMix.expandedSeedSongKeys, ...res2.expandedSeedSongKeys],
    };
    const res3 = await engine.extendClusterMix({ mix: hop3Mix, count: 15 });
    assert.equal(calledSeeds.length, 0);
    assert.equal(res3.addedCount, 0);
    assert.equal(res3.budgetExhausted, true);

    engine.terminate();
  });
});

describe('Multi-file metadata-only CSV ingestion', () => {
  it('merges genres and playlistNames across multiple Exportify CSV files without duplicating entries', async () => {
    const csvA = [
      'Track Name,Artist Name(s),Album Name,Release Date,Duration (ms),Popularity,ISRC,Genres,Danceability,Energy,Valence,Acousticness,Instrumentalness,Speechiness,Liveness,Loudness,Tempo,Mode,Key',
      'Nanchaku,Seedhe Maut;MC Stan,N,2021-01-01,210000,72,IN123456,"desi hip hop, rap",0.78,0.86,0.62,0.08,0,0.28,0.12,-5.2,138,1,5',
      'Softly,Karan Aujla,Making Memories,2023-08-01,195000,80,IN999999,punjabi hip hop,0.82,0.77,0.68,0.14,0,0.18,0.10,-4.9,122,1,2',
    ].join('\n');

    const csvB = [
      'Track Name,Artist Name(s),Album Name,Release Date,Duration (ms),Popularity,ISRC,Genres,Danceability,Energy,Valence,Acousticness,Instrumentalness,Speechiness,Liveness,Loudness,Tempo,Mode,Key',
      'Nanchaku,Seedhe Maut;MC Stan,N,2021-01-01,210000,72,IN123456,"hindi hip hop, desi hip hop",0.78,0.86,0.62,0.08,0,0.28,0.12,-5.2,138,1,5',
      'Baarishein,Anuv Jain,Single,2018-01-01,207000,75,IN555555,"acoustic, indian indie",0.46,0.28,0.40,0.88,0,0.03,0.10,-11.0,88,1,0',
    ].join('\n');

    const storage = createRecStorage({ driver: createMemoryDriver() });
    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      subscribeToRuntime: false,
    });

    await engine.initEngine();

    const parsedA = parseCsvPlaylist(csvA);
    const parsedB = parseCsvPlaylist(csvB);
    const resA = await engine.ingestCsvMetadata(parsedA.tracks, { playlistName: 'DHH Classics' });
    const resB = await engine.ingestCsvMetadata(parsedB.tracks, { playlistName: 'Late Night' });

    assert.equal(resA.featureLibraryCount, 2);
    assert.equal(resB.featureLibraryCount, 3);

    const allRecords = await storage.getAllTrackFeatures();
    assert.equal(allRecords.length, 3);

    const nanchaku = allRecords.find((r) => r.songKey.includes('nanchaku'));
    assert.ok(nanchaku);
    assert.deepEqual(
      [...nanchaku.genres].sort(),
      ['desi hip hop', 'hindi hip hop', 'rap']
    );
    assert.deepEqual(
      [...nanchaku.playlistNames].sort(),
      ['DHH Classics', 'Late Night']
    );

    engine.terminate();
  });
});

describe('Module purity & Home.jsx cleanliness', () => {
  it('clusters.js stays 100% pure with zero DOM, React, storage, or Capacitor references', () => {
    const src = fs.readFileSync(
      path.join(SRC_ROOT, 'recommendation', 'clusters.js'),
      'utf8'
    );
    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /@capacitor\//,
      /\bfrom\s+['"]react['"]/,
      /\bnode:/,
    ];
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(src),
        false,
        `clusters.js must not match forbidden pattern ${pattern}`
      );
    }
  });

  it('Home.jsx and BottomDiscoveryRow.jsx contain zero recommendation or mix UI', () => {
    const homeSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'pages', 'Home.jsx'),
      'utf8'
    );
    const discoverySrc = fs.readFileSync(
      path.join(SRC_ROOT, 'components', 'BottomDiscoveryRow.jsx'),
      'utf8'
    );
    for (const forbidden of [
      'RecommendationShelf',
      'StaleMoodBanner',
      'ColdStartCard',
      'clusterMixes',
      'Your Mixes',
      'useRecommendationFeed',
    ]) {
      assert.equal(homeSrc.includes(forbidden), false, `Home.jsx must not reference ${forbidden}`);
      assert.equal(discoverySrc.includes(forbidden), false, `BottomDiscoveryRow.jsx must not reference ${forbidden}`);
    }
  });
});
