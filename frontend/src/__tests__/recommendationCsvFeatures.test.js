import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseCsvPlaylist } from '../utils/csvPlaylistParser.js';
import { normalizeArtist, buildSongKey } from '../recommendation/normalize.js';
import {
  computeTrackMoodFit,
  buildArtistFeatureCentroids,
  buildLearnedMoodCentroid,
} from '../recommendation/features.js';
import {
  REC_DB_VERSION,
  DAY_MS,
  createRecStorage,
  createMemoryDriver,
} from '../recommendation/storage.js';
import { createPlayEvent } from '../recommendation/events.js';
import { buildTasteProfile } from '../recommendation/profile.js';
import { rankCandidates } from '../recommendation/rank.js';
import { createRecommendationEngine } from '../recommendation/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..');

const EXPORTIFY_SAMPLE_CSV = [
  'Track URI,ISRC,Track Name,Album Name,Artist Name(s),Release Date,Duration (ms),Popularity,Genres,Danceability,Energy,Key,Loudness,Mode,Speechiness,Acousticness,Instrumentalness,Liveness,Valence,Tempo',
  'spotify:track:1,IN1234560001,Khatta Flow,Lunch Break,"Bandzo3rd;Seedhe Maut;K28",2023-08-19,172000,72,"desi hip hop, rap, trap",0.78,0.85,1,-4.2,1,0.22,0.05,0.0,0.12,0.62,140.0',
  'spotify:track:2,IN1234560002,Kun Faya Kun,Rockstar,"A.R. Rahman;Javed Ali;Mohit Chauhan",2011-09-30,473000,79,"bollywood, sufi",0.48,0.38,2,-9.5,0,0.04,0.68,0.02,0.11,0.42,88.0',
  'spotify:track:3,IN1234560003,Midnight Breeze,Chill Mix,"Prateek Kuhad",2022-05-01,205000,64,"",0.54,0.40,7,-10.1,1,0.03,0.72,0.10,0.09,0.45,94.0',
].join('\n');

describe('Exportify CSV Audio Features, Genres & Acoustic Mood Engine', () => {
  const BASE_TS = Date.UTC(2026, 5, 15, 12, 0, 0);

  describe('1. CSV parsing & semicolon-separated artist normalization', () => {
    it('splits Exportify semicolon-separated artists cleanly into primary + featuredArtists', () => {
      const a = normalizeArtist('Bandzo3rd;Seedhe Maut;K28');
      assert.equal(a.primaryArtist, 'Bandzo3rd');
      assert.equal(a.canonicalArtist, 'bandzo3rd');
      assert.deepEqual(a.featuredArtists, ['seedhe maut', 'k28']);

      const b = normalizeArtist('A.R. Rahman;Javed Ali;Mohit Chauhan');
      assert.equal(b.primaryArtist, 'A.R. Rahman');
      assert.equal(b.canonicalArtist, 'a.r. rahman');
      assert.deepEqual(b.featuredArtists, ['javed ali', 'mohit chauhan']);
    });

    it('extracts all Exportify numeric audio features, ISRC, Release Date, Popularity, and Genres without NaN (including empty Genres)', () => {
      const { tracks, errors } = parseCsvPlaylist(EXPORTIFY_SAMPLE_CSV);
      assert.equal(errors.length, 0);
      assert.equal(tracks.length, 3);

      const hipHop = tracks[0];
      assert.equal(hipHop.isrc, 'IN1234560001');
      assert.equal(hipHop.releaseDate, '2023-08-19');
      assert.equal(hipHop.popularity, 72);
      assert.deepEqual(hipHop.genres, ['desi hip hop', 'rap', 'trap']);
      assert.equal(hipHop.danceability, 0.78);
      assert.equal(hipHop.energy, 0.85);
      assert.equal(hipHop.loudness, -4.2);
      assert.equal(hipHop.tempo, 140);
      assert.equal(hipHop.mode, 1);
      assert.equal(hipHop.key, 1);

      const chillEmptyGenre = tracks[2];
      assert.deepEqual(chillEmptyGenre.genres, []);
      assert.equal(chillEmptyGenre.energy, 0.4);
      assert.equal(chillEmptyGenre.acousticness, 0.72);
      assert.equal(chillEmptyGenre.instrumentalness, 0.1);
      assert.equal(Number.isNaN(chillEmptyGenre.valence), false);
    });
  });

  describe('2. Acoustic mood separation (computeTrackMoodFit)', () => {
    it('scores high-energy desi hip hop far higher for energetic than calm, and acoustic Bollywood/sufi higher for calm/sad', () => {
      const { tracks } = parseCsvPlaylist(EXPORTIFY_SAMPLE_CSV);
      const hipHop = tracks[0];
      const sufi = tracks[1];

      const hhEnergetic = computeTrackMoodFit(hipHop, 'energetic').score;
      const hhCalm = computeTrackMoodFit(hipHop, 'calm').score;
      assert.ok(hhEnergetic > hhCalm + 0.25, `Expected energetic (${hhEnergetic}) >> calm (${hhCalm})`);

      const sufiCalm = computeTrackMoodFit(sufi, 'calm').score;
      const sufiSad = computeTrackMoodFit(sufi, 'sad').score;
      const sufiEnergetic = computeTrackMoodFit(sufi, 'energetic').score;
      assert.ok(sufiCalm > sufiEnergetic + 0.2, `Expected calm (${sufiCalm}) >> energetic (${sufiEnergetic})`);
      assert.ok(sufiSad > sufiEnergetic + 0.2, `Expected sad (${sufiSad}) >> energetic (${sufiEnergetic})`);
    });
  });

  describe('3. Personal learned mood centroid & ranking boost', () => {
    it('shifts activeMoodCentroid after 10 calm acoustic plays (beta > 0.7) and ranks matching acoustic candidates ahead of high-energy tracks', () => {
      const acousticFeatures = Array.from({ length: 10 }, (_, i) => ({
        songKey: `indie artist ${i + 1}::acoustic song ${i + 1}`,
        title: `Acoustic Song ${i + 1}`,
        artist: `Indie Artist ${i + 1}`,
        canonicalArtist: `indie artist ${i + 1}`,
        danceability: 0.5,
        energy: 0.36,
        valence: 0.44,
        acousticness: 0.78,
        instrumentalness: 0.08,
        speechiness: 0.04,
        tempo: 90,
        genres: ['acoustic', 'sufi'],
      }));

      // Candidate 1: acoustic track matching learned centroid
      const acousticCandFeature = {
        songKey: 'soft duo::rain song',
        title: 'Rain Song',
        artist: 'Soft Duo',
        canonicalArtist: 'soft duo',
        danceability: 0.49,
        energy: 0.35,
        valence: 0.42,
        acousticness: 0.8,
        instrumentalness: 0.06,
        speechiness: 0.04,
        tempo: 88,
        genres: ['acoustic', 'sufi'],
      };

      // Candidate 2: mismatched high-energy trap track
      const trapCandFeature = {
        songKey: 'hype crew::banger',
        title: 'Banger',
        artist: 'Hype Crew',
        canonicalArtist: 'hype crew',
        danceability: 0.85,
        energy: 0.92,
        valence: 0.75,
        acousticness: 0.03,
        instrumentalness: 0.0,
        speechiness: 0.25,
        tempo: 155,
        genres: ['trap', 'desi hip hop'],
      };

      const events = acousticFeatures.map((f, i) =>
        createPlayEvent({
          track: { videoId: `play-${i}`, title: f.title, artist: f.artist },
          playedMs: 195_000,
          durationMs: 200_000,
          endedNaturally: true,
          mood: 'calm',
          ts: BASE_TS - (i + 1) * DAY_MS,
        })
      );

      const profile = buildTasteProfile({
        events,
        trackFeatures: [...acousticFeatures, acousticCandFeature, trapCandFeature],
        activeMood: 'calm',
        now: BASE_TS,
      });

      assert.ok(
        profile.activeMoodCentroid.beta > 0.7,
        `Expected beta > 0.7 with 10 calm plays, got ${profile.activeMoodCentroid.beta}`
      );
      assert.ok(profile.activeMoodCentroid.targetVector.acousticness > 0.7);
      assert.ok(profile.activeMoodCentroid.topGenres.includes('acoustic'));
      assert.ok(profile.activeMoodCentroid.topMoodProfileLabel.includes('Acoustic'));

      const ranked = rankCandidates({
        candidates: [
          {
            videoId: 'trap-vid',
            title: 'Banger',
            artist: 'Hype Crew',
            source: 'up_next',
            seedSongKey: 'seed::1',
            seedTitle: 'Shared Seed',
            seedScore: 0.8,
            rankInSeed: 0,
          },
          {
            videoId: 'ac-vid',
            title: 'Rain Song',
            artist: 'Soft Duo',
            source: 'up_next',
            seedSongKey: 'seed::1',
            seedTitle: 'Shared Seed',
            seedScore: 0.8,
            rankInSeed: 0,
          },
        ],
        profile,
        limit: 5,
        now: BASE_TS,
      });

      assert.equal(ranked[0].videoId, 'ac-vid');
      assert.ok(ranked[0].featureMoodBoost > 0);
      assert.ok(ranked[1].featureMoodBoost < 0);
      assert.match(ranked[0].reason, /Matches your Calm sound/);
    });
  });

  describe('4. Artist centroid fallback for unseen YouTube candidates', () => {
    it('lets an unseen YouTube up_next track inherit its artist centroid and receive featureMoodBoost', () => {
      const csvFeatures = [
        {
          songKey: 'prateek kuhad::cold mess',
          title: 'cold/mess',
          artist: 'Prateek Kuhad',
          canonicalArtist: 'prateek kuhad',
          energy: 0.34,
          acousticness: 0.75,
          valence: 0.42,
          speechiness: 0.04,
          tempo: 88,
          genres: ['acoustic', 'indie pop'],
        },
        {
          songKey: 'prateek kuhad::kasoor',
          title: 'Kasoor',
          artist: 'Prateek Kuhad',
          canonicalArtist: 'prateek kuhad',
          energy: 0.42,
          acousticness: 0.65,
          valence: 0.5,
          speechiness: 0.04,
          tempo: 96,
          genres: ['acoustic'],
        },
      ];

      const artistCentroids = buildArtistFeatureCentroids(csvFeatures);
      assert.ok(artistCentroids.has('prateek kuhad'));
      assert.equal(artistCentroids.get('prateek kuhad').trackCount, 2);

      const learned = buildLearnedMoodCentroid({
        mostPlayedEvents: [{ songKey: 'prateek kuhad::cold mess', plays: 6 }],
        trackFeaturesMap: csvFeatures,
        artistCentroids,
        activeMood: 'calm',
      });
      assert.ok(learned.sampleCount === 6);

      const profile = buildTasteProfile({
        trackFeatures: csvFeatures,
        activeMood: 'calm',
        now: BASE_TS,
      });

      const ranked = rankCandidates({
        candidates: [
          {
            videoId: 'yt-new-pk',
            title: 'Brand New Unreleased Acoustic', // NOT in CSV!
            artist: 'Prateek Kuhad',
            source: 'up_next',
            seedSongKey: 'seed::x',
            seedScore: 0.7,
            rankInSeed: 1,
          },
        ],
        profile,
        limit: 5,
        now: BASE_TS,
      });

      assert.equal(ranked[0].usedArtistFeatureFallback, true);
      assert.ok(ranked[0].featureMoodBoost > 0);
    });
  });

  describe('5. IndexedDB v2 track_features storage, worker ingestion, export/import & v1 compatibility', () => {
    it('merges duplicates cleanly, supports export/import, handles v1 exports without trackFeatures, and syncs live via ingestCsvMetadata', async () => {
      assert.equal(REC_DB_VERSION, 2);

      const storage = createRecStorage({ driver: createMemoryDriver(), nowFn: () => BASE_TS });
      const engine = createRecommendationEngine({
        storage,
        WorkerClass: null,
        subscribeToRuntime: false,
        nowFn: () => BASE_TS,
      });
      await engine.initEngine();

      const { tracks } = parseCsvPlaylist(EXPORTIFY_SAMPLE_CSV);
      const firstIngest = await engine.ingestCsvMetadata(tracks, { playlistName: 'Playlist A' });
      assert.equal(firstIngest.upserted, 3);
      assert.equal(firstIngest.featureLibraryCount, 3);

      // Re-ingesting overlapping track with extra genre & playlist unions without duplicating rows
      const sk = buildSongKey(tracks[1]).songKey;
      await storage.upsertTrackFeaturesBatch([
        {
          songKey: sk,
          genres: ['indian classical'],
          playlistName: 'Playlist B',
        },
      ]);
      const storedOne = await storage.getTrackFeature(sk);
      assert.deepEqual(storedOne.genres, ['bollywood', 'sufi', 'indian classical']);
      assert.deepEqual(storedOne.playlistNames, ['Playlist A', 'Playlist B']);
      assert.equal(storedOne.acousticness, 0.68, 'Existing non-null feature must be preserved');
      assert.equal((await storage.getAllTrackFeatures()).length, 3);

      // Export -> Clear (keepPreferences: false clears track_features) -> Import restores trackFeatures
      const exported = await engine.exportData({ includeImpressions: false });
      assert.equal(exported.trackFeatures.length, 3);

      await engine.clearAllHistory({ keepPreferences: false });
      assert.equal((await storage.getAllTrackFeatures()).length, 0);

      await engine.importData(exported);
      assert.equal((await storage.getAllTrackFeatures()).length, 3);

      // Backwards-compatibility: importing a v1 JSON export without trackFeatures succeeds cleanly
      const v1Payload = {
        schemaVersion: 1,
        exportedAt: BASE_TS,
        events: [],
        rollups: [],
        meta: {},
      };
      const v1Res = await storage.importData(v1Payload);
      assert.equal(v1Res.importedTrackFeatures, 0);

      const summary = await engine.getProfileSummary({ activeMood: 'calm' });
      assert.equal(summary.featureLibraryCount, 3);

      // Home cleanliness guard
      const home = fs.readFileSync(path.join(SRC, 'pages/Home.jsx'), 'utf8');
      assert.doesNotMatch(home, /csv|feature|RecommendationShelf|StaleMoodBanner|ColdStartCard/i);

      engine.terminate();
    });
  });
});
