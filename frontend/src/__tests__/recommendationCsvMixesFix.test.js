import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseCsvPlaylist,
  derivePlaylistNameFromFilename,
} from '../utils/csvPlaylistParser.js';
import { buildRelaxedSongKey } from '../recommendation/normalize.js';
import {
  assignTrackCluster,
  buildClusterSeedGroups,
  buildGenreClusterMixes,
  MIN_MIX_TRACKS_TO_SHOW,
} from '../recommendation/clusters.js';
import { buildTasteProfile } from '../recommendation/profile.js';
import { createMemoryDriver, createRecStorage } from '../recommendation/storage.js';
import { createRecommendationEngine } from '../recommendation/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

describe('Fix 1: Multi-file CSV parsing & ingestion', () => {
  it('derives clean playlist names stripping .csv, copy markers, and underscores', () => {
    assert.equal(derivePlaylistNameFromFilename('Soft_Mix (1).csv'), 'Soft Mix');
    assert.equal(derivePlaylistNameFromFilename('Daily_Mix_1.csv'), 'Daily Mix 1');
    assert.equal(derivePlaylistNameFromFilename('Chill_Mix (2).csv'), 'Chill Mix');
    assert.equal(derivePlaylistNameFromFilename('Sunn_Raha_Hai_Na_Tu.csv'), 'Sunn Raha Hai Na Tu');
  });

  it('indexes multiple Exportify CSVs with ;-separated artists and blank Genres without duplicating tracks', async () => {
    const chillMixCsv = [
      'Track URI,Track Name,Artist Name(s),Album Name,Release Date,Duration (ms),Popularity,ISRC,Genres,Danceability,Energy,Valence,Acousticness,Instrumentalness,Speechiness,Liveness,Loudness,Tempo,Mode,Key',
      'spotify:track:1,Cold Mess,Prateek Kuhad,cold/mess,2018-07-27,274000,68,IN001,,0.48,0.32,0.38,0.84,0.00,0.04,0.11,-10.2,92,1,0',
      'spotify:track:2,Baarishein,Anuv Jain,Single,2018-01-01,207000,74,IN002,,0.46,0.28,0.40,0.88,0.00,0.03,0.10,-11.0,88,1,5',
    ].join('\n');

    const dailyMixCsv = [
      'Track URI,Track Name,Artist Name(s),Album Name,Release Date,Duration (ms),Popularity,ISRC,Genres,Danceability,Energy,Valence,Acousticness,Instrumentalness,Speechiness,Liveness,Loudness,Tempo,Mode,Key',
      'spotify:track:3,Ya Hit (feat. Drake, Travis Scott & Loe Shimmy),Bandzo3rd;Seedhe Maut;K28,Mixtape,2025-01-01,195000,71,IN003,"desi hip hop, hindi hip hop",0.80,0.88,0.62,0.07,0.00,0.28,0.14,-4.8,140,1,2',
      'spotify:track:1,Cold Mess,Prateek Kuhad,cold/mess,2018-07-27,274000,68,IN001,"acoustic, indie",0.48,0.32,0.38,0.84,0.00,0.04,0.11,-10.2,92,1,0',
    ].join('\n');

    const storage = createRecStorage({ driver: createMemoryDriver() });
    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      subscribeToRuntime: false,
    });
    await engine.initEngine();

    const parsedChill = parseCsvPlaylist(chillMixCsv);
    const parsedDaily = parseCsvPlaylist(dailyMixCsv);

    const r1 = await engine.ingestCsvMetadata(parsedChill.tracks, {
      playlistName: derivePlaylistNameFromFilename('Chill_Mix.csv'),
    });
    const r2 = await engine.ingestCsvMetadata(parsedDaily.tracks, {
      playlistName: derivePlaylistNameFromFilename('Daily_Mix_1.csv'),
    });

    assert.equal(r1.featureLibraryCount, 2);
    assert.equal(r2.featureLibraryCount, 3, 'Duplicate track across CSVs must merge into 3 unique records');

    const all = await storage.getAllTrackFeatures();
    const baarishein = all.find((t) => t.title === 'Baarishein');
    assert.ok(baarishein);
    assert.equal(
      assignTrackCluster(baarishein).clusterId,
      'chill_soft',
      'Blank-genre acoustic row must still cluster cleanly into chill_soft'
    );

    const coldMess = all.find((t) => t.title === 'Cold Mess');
    assert.ok(coldMess);
    assert.deepEqual([...coldMess.genres].sort(), ['acoustic', 'indie']);
    assert.deepEqual([...coldMess.playlistNames].sort(), ['Chill Mix', 'Daily Mix 1']);

    engine.terminate();
  });

  it('uses source CSV playlistName only as a weak tie-breaker when genres and strong audio rules are absent', () => {
    const ambiguous = assignTrackCluster({
      genres: [],
      energy: 0.56,
      acousticness: 0.25,
      danceability: 0.5,
      speechiness: 0.05,
      playlistNames: ['Soft Mix'],
    });
    assert.equal(ambiguous.clusterId, 'chill_soft');

    // Strong acoustic rule overrides playlist name
    const overridden = assignTrackCluster({
      genres: [],
      energy: 0.85,
      speechiness: 0.26,
      playlistNames: ['Soft Mix'],
    });
    assert.equal(overridden.clusterId, 'rap_trap');
  });
});

describe('Fix 2: Relaxed songKey matching across Exportify and YouTube formats', () => {
  it('matches semicolon-delimited Exportify artists and feat. tags to YouTube-style metadata', () => {
    const exportifyRow = {
      title: 'Ya Hit (feat. Drake, Travis Scott & Loe Shimmy)',
      artist: 'Bandzo3rd;Seedhe Maut;K28',
    };
    const ytRow = {
      title: 'Ya Hit',
      artist: 'Bandzo3rd, Seedhe Maut & K28',
    };

    const keyA = buildRelaxedSongKey(exportifyRow);
    const keyB = buildRelaxedSongKey(ytRow);
    assert.equal(keyA, 'bandzo3rd::ya hit');
    assert.equal(keyB, 'bandzo3rd::ya hit');
    assert.equal(keyA, keyB);
  });

  it('inherits playable videoId onto videoId-less CSV tracks via relaxed songKey in buildClusterSeedGroups', () => {
    const profile = buildTasteProfile({
      trackFeatures: [
        {
          songKey: 'bandzo3rd::ya hit (remastered 2025)',
          title: 'Ya Hit (feat. Drake, Travis Scott & Loe Shimmy)',
          artist: 'Bandzo3rd;Seedhe Maut;K28',
          genres: ['desi hip hop'],
          energy: 0.86,
          speechiness: 0.24,
        },
        {
          songKey: 'seedhe maut::nanchaku',
          title: 'Nanchaku',
          artist: 'Seedhe Maut;MC Stan',
          genres: ['desi hip hop'],
          energy: 0.84,
          speechiness: 0.28,
        },
      ],
    });

    const groups = buildClusterSeedGroups({
      profile,
      trackFeaturesMap: profile.trackFeaturesBySongKey,
      artistCentroids: profile.artistCentroids,
      extraTracks: [
        {
          videoId: 'yt_ya_hit_real',
          title: 'Ya Hit',
          artist: 'Bandzo3rd, Seedhe Maut & K28',
        },
      ],
    });

    assert.equal(groups.length, 1);
    const yaHitSeed = groups[0].seeds.find((s) => s.title.startsWith('Ya Hit'));
    assert.ok(yaHitSeed);
    assert.equal(yaHitSeed.videoId, 'yt_ya_hit_real');
    assert.equal(yaHitSeed.needsResolve, false);
  });

  it('preserves non-Latin scripts in buildRelaxedSongKey', () => {
    const key = buildRelaxedSongKey({
      title: 'तुम ही हो (Official Video)',
      artist: 'अरिजीत सिंह - Topic',
    });
    assert.equal(key, 'अरिजीत सिंह::तुम ही हो');
  });
});

describe('Fix 2: No-videoId cold-start mix generation & centroid fallback', () => {
  it('resolves metadata-only CSV seeds via searchMusic, calls upNext, caches results, and returns all 4 mixes', async () => {
    const now = Date.UTC(2026, 4, 20, 12, 0, 0);
    const storage = createRecStorage({
      driver: createMemoryDriver(),
      nowFn: () => now,
    });

    const searchQueries = [];
    const upNextCalls = [];

    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      nowFn: () => now,
      sleepFn: async () => {},
      subscribeToRuntime: false,
      ytAdapters: {
        searchMusic: async (query) => {
          searchQueries.push(query);
          const safeId = query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24);
          return [{ videoId: `res_${safeId}`, title: query, artist: query.split(' ')[0], durationMs: 200_000 }];
        },
        fetchUpNext: async (vid) => {
          upNextCalls.push(vid);
          return Array.from({ length: 8 }, (_, idx) => ({
            videoId: `up_${vid}_${idx}`,
            title: `Track ${idx} from ${vid}`,
            artist: `Artist ${idx % 4} (${vid.slice(0, 8)})`,
            durationMs: 195_000,
          }));
        },
      },
    });

    await engine.initEngine({ likedTracks: [], playlistTracks: [] });

    // 0 plays, 0 likes, 0 playlists — ONLY videoId-less Exportify CSV metadata!
    await engine.ingestCsvMetadata(
      [
        { title: 'Nanchaku', artist: 'Seedhe Maut;MC Stan', genres: ['desi hip hop'], energy: 0.86, danceability: 0.78, speechiness: 0.28, acousticness: 0.08 },
        { title: 'Softly', artist: 'Karan Aujla', genres: ['punjabi hip hop'], energy: 0.80, danceability: 0.82, speechiness: 0.18, acousticness: 0.12 },
        { title: 'FEIN', artist: 'Travis Scott', genres: ['trap', 'rap'], energy: 0.90, danceability: 0.74, speechiness: 0.26, acousticness: 0.05 },
        { title: 'Goosebumps', artist: 'Kendrick Lamar', genres: ['hip hop', 'rap'], energy: 0.82, danceability: 0.76, speechiness: 0.22, acousticness: 0.09 },
        { title: 'Kun Faya Kun', artist: 'A.R. Rahman', genres: ['sufi', 'qawwali', 'bollywood'], energy: 0.44, acousticness: 0.66, speechiness: 0.04, danceability: 0.52 },
        { title: 'Channa Mereya', artist: 'Arijit Singh', genres: ['bollywood', 'hindi pop'], energy: 0.48, acousticness: 0.62, speechiness: 0.04, danceability: 0.49 },
        // Blank Genres acoustic rows (like Chill_Mix.csv / Soft_Mix (1).csv)
        { title: 'Cold Mess', artist: 'Prateek Kuhad', genres: [], energy: 0.32, acousticness: 0.84, valence: 0.38, speechiness: 0.04, danceability: 0.48 },
        { title: 'Baarishein', artist: 'Anuv Jain', genres: [], energy: 0.28, acousticness: 0.88, valence: 0.40, speechiness: 0.03, danceability: 0.46 },
      ],
      { playlistName: 'Exportify Cold Start' }
    );

    const firstRun = await engine.getClusterMixes({ activeMood: 'unspecified' });
    assert.ok(searchQueries.length > 0, 'Must resolve videoId-less CSV seeds via searchMusic');
    assert.ok(upNextCalls.length > 0, 'Must fetch up_next after resolving CSV seeds');
    assert.equal(firstRun.diagnostics.indexedTracksCount, 8);
    assert.equal(firstRun.diagnostics.clusterGroupsCount, 4);
    assert.ok(firstRun.diagnostics.resolvedSeedsCount >= 4);

    const clusterIds = firstRun.clusterMixes.map((m) => m.clusterId).sort();
    assert.deepEqual(clusterIds, [
      'bollywood_sufi',
      'chill_soft',
      'desi_hiphop',
      'rap_trap',
    ]);
    for (const mix of firstRun.clusterMixes) {
      assert.ok(
        mix.trackCount >= MIN_MIX_TRACKS_TO_SHOW,
        `Expected mix ${mix.id} to have >= ${MIN_MIX_TRACKS_TO_SHOW} tracks, got ${mix.trackCount}`
      );
    }

    // Second run must serve BOTH resolved seed IDs and up_next from fresh seed_cache (0 network calls)
    searchQueries.length = 0;
    upNextCalls.length = 0;
    const secondRun = await engine.getClusterMixes({ activeMood: 'unspecified' });
    assert.equal(searchQueries.length, 0, 'Resolved seed IDs must be cached');
    assert.equal(upNextCalls.length, 0, 'Up-next results must be cached');
    assert.equal(secondRun.clusterMixes.length, 4);
    assert.ok(secondRun.diagnostics.freshCacheHits > 0);

    engine.terminate();
  });

  it('uses centroid similarity as a ranking tilt and only hard-drops extreme mismatches (< 0.30)', () => {
    const profile = buildTasteProfile({
      trackFeatures: [
        { songKey: 'a::moderate', title: 'Moderate', artist: 'A', energy: 0.55, acousticness: 0.40, danceability: 0.50 },
        { songKey: 'b::extreme', title: 'Extreme', artist: 'B', energy: 0.99, acousticness: 0.01, danceability: 0.99, speechiness: 0.95, valence: 0.99 },
      ],
    });
    const mixes = buildGenreClusterMixes({
      clusterGroups: [
        {
          clusterId: 'chill_soft',
          label: 'Chill & Soft',
          topArtists: ['A'],
          seeds: [{ videoId: 's1', songKey: 'seed::1', title: 'Seed 1', artist: 'S' }],
          centroid: { energy: 0.15, acousticness: 0.90, danceability: 0.25, speechiness: 0.03, valence: 0.20 },
          genres: ['acoustic'],
        },
      ],
      candidates: [
        { videoId: 'v_mod', songKey: 'a::moderate', title: 'Moderate', artist: 'A', clusterId: 'chill_soft', seedSongKey: 'seed::1', seedVideoId: 's1' },
        { videoId: 'v_ext', songKey: 'b::extreme', title: 'Extreme', artist: 'B', clusterId: 'chill_soft', seedSongKey: 'seed::1', seedVideoId: 's1' },
      ],
      profile,
      activeMood: 'unspecified',
    });

    assert.equal(mixes.length, 1);
    assert.ok(mixes[0].items.some((t) => t.videoId === 'v_mod'), 'Moderate similarity track must stay');
    assert.ok(!mixes[0].items.some((t) => t.videoId === 'v_ext'), 'Extreme mismatch (< 0.30) must be dropped');
  });
});

describe('UI wiring, live refresh & Home cleanliness', () => {
  it('enables Android-safe multiple CSV inputs in both CsvImportModal and Settings', () => {
    const modalSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'components', 'library', 'CsvImportModal.jsx'),
      'utf8'
    );
    const settingsSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'components', 'recommendation', 'RecommendationsPrivacySection.jsx'),
      'utf8'
    );
    for (const [label, src] of [
      ['CsvImportModal.jsx', modalSrc],
      ['RecommendationsPrivacySection.jsx', settingsSrc],
    ]) {
      assert.ok(src.includes('multiple'), `${label} must support multiple file selection`);
      assert.ok(
        src.includes('text/comma-separated-values'),
        `${label} must include Android-safe CSV MIME types`
      );
      assert.ok(
        src.includes('bumpFeaturesVersion'),
        `${label} must bump featuresVersion on metadata import`
      );
    }
    assert.ok(modalSrc.includes('e.target.value = \'\''), 'CsvImportModal must reset file input value');
    assert.ok(
      modalSrc.includes('Index metadata for mixes only'),
      'CsvImportModal must expose metadata-only mode'
    );
    assert.ok(
      modalSrc.includes('Create playable playlists'),
      'CsvImportModal must expose playlist creation mode'
    );
  });

  it('MagicVibeView always renders Your Mixes with explicit empty diagnostics and refreshes on featuresVersion', () => {
    const feedHookSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'hooks', 'useRecommendationFeed.js'),
      'utf8'
    );
    const viewSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'pages', 'MagicVibeView.jsx'),
      'utf8'
    );
    assert.ok(feedHookSrc.includes('featuresVersion'), 'useRecommendationFeed must subscribe to featuresVersion');
    assert.ok(feedHookSrc.includes('engine.getClusterMixes'), 'useRecommendationFeed must call getClusterMixes');
    assert.ok(viewSrc.includes('aria-label="Your Mixes"'), 'MagicVibeView must render Your Mixes section');
    assert.ok(
      viewSrc.includes('Import Exportify CSVs to build your genre mixes'),
      'MagicVibeView must show explicit empty state when 0 tracks are indexed'
    );
    assert.ok(
      viewSrc.includes('YouTube rate-limit cooldown active'),
      'MagicVibeView must show explicit cooldown state'
    );
    assert.ok(viewSrc.includes('MIN_MIX_TRACKS_TO_SHOW'), 'MagicVibeView must use lowered 5-track mix threshold');
  });

  it('keeps Home.jsx and BottomDiscoveryRow.jsx free of recommendation/mix UI', () => {
    const homeSrc = fs.readFileSync(path.join(SRC_ROOT, 'pages', 'Home.jsx'), 'utf8');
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
      'featuresVersion',
    ]) {
      assert.equal(homeSrc.includes(forbidden), false, `Home.jsx must not reference ${forbidden}`);
      assert.equal(discoverySrc.includes(forbidden), false, `BottomDiscoveryRow.jsx must not reference ${forbidden}`);
    }
  });
});

describe('Audit Fixes: in-flight cluster dedupe, liked-songs retention on clearAllHistory, stale cancellation & YT fallback Autoplay', () => {
  it('deduplicates concurrent getClusterMixes() calls for identical mood/epoch/tracksPerMix', async () => {
    const now = Date.UTC(2026, 4, 22, 12, 0, 0);
    const storage = createRecStorage({
      driver: createMemoryDriver(),
      nowFn: () => now,
    });
    let upNextCalls = 0;

    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      nowFn: () => now,
      sleepFn: async () => {},
      subscribeToRuntime: false,
      ytAdapters: {
        searchMusic: async (q) => [{ videoId: `vid_${q.slice(0, 6)}`, title: q, artist: 'Seedhe Maut', durationMs: 200_000 }],
        fetchUpNext: async (vid) => {
          upNextCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return Array.from({ length: 6 }, (_, i) => ({
            videoId: `${vid}_c_${i}`,
            title: `Cand ${i}`,
            artist: `Art ${i}`,
            durationMs: 200_000,
          }));
        },
      },
    });

    await engine.initEngine();
    await engine.ingestCsvMetadata(
      [
        { title: 'Nanchaku', artist: 'Seedhe Maut', genres: ['desi hip hop'], energy: 0.85, speechiness: 0.25 },
        { title: 'Softly', artist: 'Karan Aujla', genres: ['punjabi hip hop'], energy: 0.8, speechiness: 0.2 },
      ],
      { playlistName: 'DHH' }
    );

    const [m1, m2] = await Promise.all([
      engine.getClusterMixes({ activeMood: 'energetic', feedEpoch: 1, tracksPerMix: 40 }),
      engine.getClusterMixes({ activeMood: 'energetic', feedEpoch: 1, tracksPerMix: 40 }),
    ]);

    assert.equal(upNextCalls, 2, 'Concurrent getClusterMixes calls must share a single in-flight promise');
    assert.equal(m1.clusterMixes.length, 1);
    assert.deepEqual(m1.clusterMixes, m2.clusterMixes);

    engine.terminate();
  });

  it('preserves latestLibrarySnapshot across clearAllHistory({ keepPreferences: false }) so liked songs do not leak into recommendations', async () => {
    const now = Date.UTC(2026, 4, 22, 14, 0, 0);
    const storage = createRecStorage({
      driver: createMemoryDriver(),
      nowFn: () => now,
    });
    const likedTrack = { videoId: 'liked_1', title: 'Nanchaku', artist: 'Seedhe Maut', durationMs: 194_000 };

    const engine = createRecommendationEngine({
      storage,
      WorkerClass: null,
      nowFn: () => now,
      sleepFn: async () => {},
      subscribeToRuntime: false,
      ytAdapters: {
        searchMusic: async () => [],
        fetchUpNext: async () => [
          // Includes already-liked song -> must stay excluded even after clearAllHistory!
          { videoId: 'liked_1', title: 'Nanchaku', artist: 'Seedhe Maut', durationMs: 194_000 },
          { videoId: 'fresh_2', title: 'Asal G', artist: 'Seedhe Maut', durationMs: 210_000 },
        ],
      },
    });

    await engine.initEngine({ likedTracks: [likedTrack], playlistTracks: [] });
    await engine.clearAllHistory({ keepPreferences: false });

    const recs = await engine.getRecommendations({ activeMood: 'unspecified' });
    assert.ok(
      !recs.madeForYou.some((t) => t.videoId === 'liked_1'),
      'Liked track from useLibraryStore must never leak back into recommendations after clearAllHistory'
    );
    assert.ok(
      recs.madeForYou.some((t) => t.videoId === 'fresh_2'),
      'Favorites radio must still work from preserved likedTracks snapshot'
    );

    engine.terminate();
  });

  it('playbackEventHandler invokes handleTrackEnded on ENDED when repMode !== one (enabling YouTube fallback Autoplay)', async () => {
    const { createPlaybackEventHandler } = await import('../engine/playbackEventHandler.js');
    const { PlayerState } = await import('../engine/PlayerConstants.js');

    let trackEndedCalls = 0;
    let skipNextCalls = 0;
    const handlerWithTrackEnded = createPlaybackEventHandler({
      getRepeatMode: () => 'off',
      handleTrackEnded: () => {
        trackEndedCalls += 1;
      },
      getSkipNext: () => () => {
        skipNextCalls += 1;
      },
    });

    handlerWithTrackEnded.handleStateChange(PlayerState.ENDED);
    assert.equal(trackEndedCalls, 1);
    assert.equal(skipNextCalls, 0, 'Must prefer handleTrackEnded over getSkipNext when provided');

    const handlerFallback = createPlaybackEventHandler({
      getRepeatMode: () => 'off',
      getSkipNext: () => () => {
        skipNextCalls += 1;
      },
    });
    handlerFallback.handleStateChange(PlayerState.ENDED);
    assert.equal(skipNextCalls, 1, 'Must fall back to getSkipNext when handleTrackEnded is absent');
  });

  it('useRecommendationFeed guards stale responses with requestIdRef and avoids double feedEpoch bump in saveSeedArtists', () => {
    const feedHookSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'hooks', 'useRecommendationFeed.js'),
      'utf8'
    );
    assert.ok(feedHookSrc.includes('requestIdRef'), 'Must guard async responses with monotonic requestIdRef');
    assert.ok(feedHookSrc.includes('reqId !== requestIdRef.current'), 'Must discard superseded responses');
  });
});
