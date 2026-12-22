import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeArtist,
  normalizeTitle,
  buildSongKey,
  detectScriptBucket,
  normalizeMood,
  getTimeBucket,
  CANONICAL_MOODS,
} from '../recommendation/normalize.js';

import {
  EVENT_ORIGINS,
  PLAY_OUTCOMES,
  FEEDBACK_ACTIONS,
  FEED_VARIANTS,
  BASE_WEIGHTS,
  AUTOPLAY_MULTIPLIERS,
  classifyOutcome,
  getEventBaseWeight,
  createPlayEvent,
  createFeedbackEvent,
  createImpressionBatch,
} from '../recommendation/events.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Recommendation Engine Step 1 — Pure Normalization & Event Rules', () => {
  describe('Artist & Title Canonicalization and SongKey Deduplication', () => {
    it('produces the exact same songKey across YouTube Topic/Audio vs Lyrics/4K upload variants', () => {
      const topicUpload = buildSongKey({
        videoId: 'vid_topic_1',
        artist: 'Seedhe Maut - Topic',
        title: 'Nanchaku (Official Audio)',
      });
      const lyricsUpload = buildSongKey({
        id: 'vid_lyrics_2',
        author: 'Seedhe Maut',
        name: 'Nanchaku [Lyrics] (4K)',
      });

      assert.equal(topicUpload.canonicalArtist, 'seedhe maut');
      assert.equal(topicUpload.canonicalTitle, 'nanchaku');
      assert.equal(topicUpload.songKey, 'seedhe maut::nanchaku');
      assert.equal(lyricsUpload.songKey, topicUpload.songKey);
    });

    it('strips VEVO, Official Channel noise, and Official Music Video wrappers cleanly', () => {
      const drake = buildSongKey({
        videoId: 'xpVfcZ0ZcFM',
        artist: 'DrakeVEVO',
        title: "God's Plan (Official Music Video)",
      });

      assert.equal(drake.canonicalArtist, 'drake');
      assert.equal(drake.canonicalTitle, "god's plan");
      assert.equal(drake.songKey, "drake::god's plan");

      const curlyQuoteVariant = buildSongKey({
        videoId: 'xpVfcZ0ZcFM_alt',
        channelTitle: 'Drake Official Channel',
        title: 'God\u2019s Plan [Official Video] [HD]',
      });
      assert.equal(curlyQuoteVariant.songKey, drake.songKey);
    });

    it('splits collaborations across artist strings, artist arrays, and embedded title tags without duplicating primaryArtist', () => {
      const krsna = normalizeArtist('KR$NA ft. Seedhe Maut');
      assert.equal(krsna.primaryArtist, 'KR$NA');
      assert.equal(krsna.canonicalArtist, 'kr$na');
      assert.deepEqual(krsna.featuredArtists, ['seedhe maut']);

      const ampersand = normalizeArtist('Artist A & Artist B');
      assert.equal(ampersand.primaryArtist, 'Artist A');
      assert.equal(ampersand.canonicalArtist, 'artist a');
      assert.deepEqual(ampersand.featuredArtists, ['artist b']);

      const crossAndWith = normalizeArtist('Metro Boomin x Future × The Weeknd with 21 Savage');
      assert.equal(crossAndWith.canonicalArtist, 'metro boomin');
      assert.deepEqual(crossAndWith.featuredArtists, ['future', 'the weeknd', '21 savage']);

      const arrayInput = normalizeArtist([
        { name: 'Daft Punk - Topic' },
        { name: 'Pharrell Williams' },
        'Nile Rodgers',
      ]);
      assert.equal(arrayInput.canonicalArtist, 'daft punk');
      assert.deepEqual(arrayInput.featuredArtists, ['pharrell williams', 'nile rodgers']);

      const titleFeat = normalizeTitle('Song (feat. Guest)');
      assert.equal(titleFeat.canonicalTitle, 'song');
      assert.deepEqual(titleFeat.extractedFeatured, ['guest']);

      const merged = buildSongKey({
        videoId: 'collab_1',
        artist: 'KR$NA ft. Seedhe Maut',
        title: 'Hola Amigo (feat. Seedhe Maut & Umair) [Official Video]',
      });
      assert.equal(merged.canonicalArtist, 'kr$na');
      assert.equal(merged.canonicalTitle, 'hola amigo');
      assert.deepEqual(merged.featuredArtists, ['seedhe maut', 'umair']);

      // Ensure primaryArtist is never duplicated in featuredArtists even if repeated in title feat
      const selfFeat = buildSongKey({
        videoId: 'collab_self',
        artist: 'Seedhe Maut',
        title: 'Nanchaku (feat. Seedhe Maut & MC Stan)',
      });
      assert.equal(selfFeat.canonicalArtist, 'seedhe maut');
      assert.deepEqual(selfFeat.featuredArtists, ['mc stan']);

      // Ensure artist names ending in X or titles containing "With" are not falsely split
      assert.equal(normalizeArtist('Lil Nas X').canonicalArtist, 'lil nas x');
      assert.equal(normalizeTitle('Die With A Smile (Official Audio)').canonicalTitle, 'die with a smile');
    });

    it('preserves Hindi/Devanagari scripts and classifies scriptBucket accurately', () => {
      const pureHindi = buildSongKey({
        videoId: 'hindi_1',
        artist: 'अरिजीत सिंह - Topic',
        title: 'तुम ही हो (Official Video)',
      });
      assert.equal(pureHindi.canonicalTitle, 'तुम ही हो');
      assert.equal(pureHindi.canonicalArtist, 'अरिजीत सिंह');
      assert.equal(pureHindi.songKey, 'अरिजीत सिंह::तुम ही हो');
      assert.equal(pureHindi.scriptBucket, 'devanagari');

      const mixedHindi = buildSongKey({
        videoId: 'hindi_2',
        artist: 'Arijit Singh',
        title: 'तुम ही हो (Official Video) | Aashiqui 2 | Full Song',
      });
      assert.equal(mixedHindi.canonicalTitle, 'तुम ही हो');
      assert.equal(mixedHindi.songKey, 'arijit singh::तुम ही हो');
      assert.equal(mixedHindi.scriptBucket, 'mixed');

      assert.equal(detectScriptBucket('Seedhe Maut Nanchaku'), 'latin');
      assert.equal(detectScriptBucket('ਪੰਜਾਬੀ ਗੀਤ'), 'other');
      assert.equal(detectScriptBucket('தமிழ் பாடல்'), 'other');
      assert.equal(detectScriptBucket(''), 'other');
    });

    it('normalizes Unicode NFC consistently and falls back cleanly to id::<videoId> when title or artist is missing', () => {
      const nfdTitle = 'Cafe\u0301 Session (Visualizer)';
      const nfcTitle = 'Caf\u00e9 Session [Audio]';
      assert.equal(
        buildSongKey({ videoId: '1', artist: 'Bonobo', title: nfdTitle }).songKey,
        buildSongKey({ videoId: '2', artist: 'Bonobo', title: nfcTitle }).songKey
      );

      const missingArtist = buildSongKey({
        videoId: 'abc123XYZ',
        title: 'Mystery ID',
        artist: '',
      });
      assert.equal(missingArtist.songKey, 'id::abc123XYZ');

      const placeholderArtist = buildSongKey({
        id: 'placeholder_99',
        title: 'Untitled',
        artist: 'Unknown Artist',
      });
      assert.equal(placeholderArtist.songKey, 'id::placeholder_99');
    });
  });

  describe('Mood & Time Buckets', () => {
    it('maps 100% of existing Super Culture Desktop, Android, MagicVibe, and Backend mood labels cleanly', () => {
      // libraryHelpers.js / SettingsView.jsx / AudioContext.jsx MOODS_LIST
      assert.equal(normalizeMood('Energetic'), 'energetic');
      assert.equal(normalizeMood('Chill'), 'calm');
      assert.equal(normalizeMood('Melancholic'), 'sad');
      assert.equal(normalizeMood('Focused'), 'focus');

      // MagicVibeView.jsx MOOD_CHIPS ids & labels
      assert.equal(normalizeMood('energetic'), 'energetic');
      assert.equal(normalizeMood('chill'), 'calm');
      assert.equal(normalizeMood('melancholic'), 'sad');
      assert.equal(normalizeMood('focused'), 'focus');
      assert.equal(normalizeMood('tokyo-drift'), 'energetic');
      assert.equal(normalizeMood('Tokyo Drive'), 'energetic');
      assert.equal(normalizeMood('cinema'), 'calm');
      assert.equal(normalizeMood('OLED Cinema'), 'calm');

      // Standalone Android api.js getOverview default mood
      assert.equal(normalizeMood('Euphoric'), 'happy');

      // Backend SQLite schema MoodType ('energetic' | 'chill' | 'melancholy' | 'focus')
      assert.equal(normalizeMood('melancholy'), 'sad');
      assert.equal(normalizeMood('focus'), 'focus');

      // Remaining canonical slugs & common synonyms / whitespace / casing
      assert.equal(normalizeMood('  HAPPY '), 'happy');
      assert.equal(normalizeMood('Party'), 'party');
      assert.equal(normalizeMood('Romantic'), 'romantic');
      assert.equal(normalizeMood('Calm'), 'calm');
      assert.equal(normalizeMood('Sad'), 'sad');

      // Store mood objects ({ index, name }) and chip objects ({ id, label })
      assert.equal(normalizeMood({ index: 1, name: 'Chill' }), 'calm');
      assert.equal(normalizeMood({ id: 'focused', label: 'Focused' }), 'focus');

      // Unknown, null, empty, AI fallback defaults, and expired mood states -> 'unspecified'
      assert.equal(normalizeMood(null), 'unspecified');
      assert.equal(normalizeMood(undefined), 'unspecified');
      assert.equal(normalizeMood(''), 'unspecified');
      assert.equal(normalizeMood('   '), 'unspecified');
      assert.equal(normalizeMood('expired'), 'unspecified');
      assert.equal(normalizeMood('Any'), 'unspecified');
      assert.equal(normalizeMood('Avant-Garde Curated'), 'unspecified');
      assert.equal(normalizeMood('quantum-polka'), 'unspecified');
      assert.equal(normalizeMood({ name: 'Energetic', expired: true }), 'unspecified');
      assert.equal(normalizeMood({ name: 'Energetic', expiresAt: 1000 }), 'unspecified');

      for (const slug of CANONICAL_MOODS) {
        assert.equal(normalizeMood(slug), slug);
      }
    });

    it('maps all exact boundary hours deterministically regardless of host timezone', () => {
      const utcAt = (hour, minute) => Date.UTC(2026, 5, 15, hour, minute, 0, 0);

      // Using UTC timestamp with timezoneOffsetMinutes = 0
      assert.equal(getTimeBucket(utcAt(4, 59), 0), 'late_night');
      assert.equal(getTimeBucket(utcAt(5, 0), 0), 'morning');
      assert.equal(getTimeBucket(utcAt(11, 59), 0), 'morning');
      assert.equal(getTimeBucket(utcAt(12, 0), 0), 'afternoon');
      assert.equal(getTimeBucket(utcAt(16, 59), 0), 'afternoon');
      assert.equal(getTimeBucket(utcAt(17, 0), 0), 'evening');
      assert.equal(getTimeBucket(utcAt(21, 59), 0), 'evening');
      assert.equal(getTimeBucket(utcAt(22, 0), 0), 'late_night');
      assert.equal(getTimeBucket(utcAt(0, 0), 0), 'late_night');

      // Non-zero timezoneOffsetMinutes (e.g. IST = UTC+05:30 -> getTimezoneOffset() = -330)
      // 00:00 UTC == 05:30 IST -> 'morning'
      assert.equal(getTimeBucket(utcAt(0, 0), -330), 'morning');

      // Local Date override & localHour override
      assert.equal(getTimeBucket(new Date(2026, 5, 15, 4, 59, 0)), 'late_night');
      assert.equal(getTimeBucket(new Date(2026, 5, 15, 5, 0, 0)), 'morning');
      assert.equal(getTimeBucket(utcAt(0, 0), { localHour: 18 }), 'evening');
    });
  });

  describe('Outcome Classification, Frozen Constants & Autoplay Multipliers', () => {
    it('exports frozen schema constants', () => {
      assert.equal(Object.isFrozen(EVENT_ORIGINS), true);
      assert.equal(Object.isFrozen(PLAY_OUTCOMES), true);
      assert.equal(Object.isFrozen(FEEDBACK_ACTIONS), true);
      assert.equal(Object.isFrozen(FEED_VARIANTS), true);
      assert.equal(Object.isFrozen(BASE_WEIGHTS), true);
      assert.equal(Object.isFrozen(AUTOPLAY_MULTIPLIERS), true);

      assert.deepEqual(EVENT_ORIGINS, [
        'user_pick',
        'search',
        'library',
        'playlist',
        'queue',
        'rec_shelf',
        'autoplay',
      ]);
      assert.deepEqual(PLAY_OUTCOMES, ['bounce', 'skipped', 'partial', 'completed', 'replayed']);
      assert.deepEqual(FEEDBACK_ACTIONS, [
        'like',
        'unlike',
        'add_to_playlist',
        'thumbs_up',
        'thumbs_down',
        'wrong_mood',
        'hide_track',
        'hide_artist',
      ]);
      assert.deepEqual(FEED_VARIANTS, ['mood_blended', 'global_only']);
    });

    it('classifies bounce (<2000ms) with weight 0 even when isReplay or endedNaturally is true', () => {
      const outcome = classifyOutcome({
        playedMs: 1500,
        durationMs: 200000,
        endedNaturally: false,
        isReplay: true,
      });
      assert.equal(outcome, 'bounce');
      assert.equal(getEventBaseWeight({ outcome, origin: 'user_pick' }), 0);
      assert.equal(getEventBaseWeight({ outcome, origin: 'autoplay' }), 0);

      assert.equal(
        classifyOutcome({ playedMs: 1999, durationMs: 200000, endedNaturally: true, isReplay: true }),
        'bounce'
      );
    });

    it('classifies skipped (8000ms of 200000ms manual switch) with -1.5 normal and -1.8 autoplay weights', () => {
      const outcome = classifyOutcome({
        playedMs: 8000,
        durationMs: 200000,
        endedNaturally: false,
        isReplay: false,
      });
      assert.equal(outcome, 'skipped');
      assert.equal(getEventBaseWeight({ outcome, origin: 'user_pick' }), -1.5);
      assert.equal(getEventBaseWeight({ outcome, origin: 'autoplay' }), -1.8);
    });

    it('classifies partial (60000ms of 200000ms manual switch) with +0.2 normal and 0.0 autoplay weights', () => {
      const outcome = classifyOutcome({
        playedMs: 60000,
        durationMs: 200000,
        endedNaturally: false,
        isReplay: false,
      });
      assert.equal(outcome, 'partial');
      assert.equal(getEventBaseWeight({ outcome, origin: 'user_pick' }), 0.2);
      assert.equal(Object.is(getEventBaseWeight({ outcome, origin: 'autoplay' }), 0), true);
    });

    it('classifies completed (170000ms of 200000ms) with +1.0 normal and +0.5 autoplay weights', () => {
      const outcome = classifyOutcome({
        playedMs: 170000,
        durationMs: 200000,
        endedNaturally: false,
        isReplay: false,
      });
      assert.equal(outcome, 'completed');
      assert.equal(getEventBaseWeight({ outcome, origin: 'user_pick' }), 1.0);
      assert.equal(getEventBaseWeight({ outcome, origin: 'autoplay' }), 0.5);
    });

    it('classifies replay reaching past skip threshold as replayed with +1.5 normal and +0.75 autoplay weights', () => {
      const outcome = classifyOutcome({
        playedMs: 40000,
        durationMs: 200000,
        endedNaturally: false,
        isReplay: true,
      });
      assert.equal(outcome, 'replayed');
      assert.equal(getEventBaseWeight({ outcome, origin: 'user_pick' }), 1.5);
      assert.equal(getEventBaseWeight({ outcome, origin: 'autoplay' }), 0.75);
    });

    it('returns exact weights for all feedback actions regardless of origin', () => {
      assert.equal(getEventBaseWeight({ action: 'like', origin: 'autoplay' }), 3.0);
      assert.equal(getEventBaseWeight({ action: 'unlike' }), -2.0);
      assert.equal(getEventBaseWeight({ action: 'add_to_playlist' }), 2.0);
      assert.equal(getEventBaseWeight({ action: 'thumbs_up' }), 2.5);
      assert.equal(getEventBaseWeight({ action: 'thumbs_down' }), -3.0);
      assert.equal(getEventBaseWeight({ action: 'wrong_mood' }), -4.0);
      assert.equal(getEventBaseWeight({ action: 'hide_track' }), -4.0);
      assert.equal(getEventBaseWeight({ action: 'hide_artist' }), -6.0);
    });

    it('handles missing, zero, negative, and NaN durations/playtimes safely without NaN', () => {
      assert.equal(classifyOutcome({ playedMs: NaN, durationMs: NaN }), 'bounce');
      assert.equal(classifyOutcome({ playedMs: -5000, durationMs: -100 }), 'bounce');
      assert.equal(classifyOutcome({ playedMs: 10000, durationMs: 0, endedNaturally: false }), 'skipped');
      assert.equal(classifyOutcome({ playedMs: 45000, durationMs: 0, endedNaturally: false }), 'partial');
      assert.equal(classifyOutcome({ playedMs: 45000, durationMs: undefined, endedNaturally: true }), 'completed');
    });
  });

  describe('Event & Impression Factories and Cross-Platform Agnosticism', () => {
    it('creates valid normalized play events for both web and android platforms with flexible duration shapes', () => {
      const fixedTs = Date.UTC(2026, 5, 15, 23, 15, 0);

      const webPlay = createPlayEvent({
        track: {
          videoId: 'MV_3Dpw-BRY',
          title: 'Nightcall (Official Audio)',
          artist: 'Kavinsky feat. Lovefoxxx',
          duration: '4:12',
        },
        playedMs: 240000,
        endedNaturally: true,
        ts: fixedTs,
        mood: 'Tokyo Drive',
        origin: 'rec_shelf',
        variant: 'mood_blended',
        platform: 'web',
        timezoneOffsetMinutes: 0,
      });

      assert.match(webPlay.id, /^evt_\d+_\d+$/);
      assert.equal(webPlay.type, 'play');
      assert.equal(webPlay.videoId, 'MV_3Dpw-BRY');
      assert.equal(webPlay.songKey, 'kavinsky::nightcall');
      assert.equal(webPlay.canonicalArtist, 'kavinsky');
      assert.deepEqual(webPlay.featuredArtists, ['lovefoxxx']);
      assert.equal(webPlay.scriptBucket, 'latin');
      assert.equal(webPlay.durationMs, 252000);
      assert.equal(webPlay.playedMs, 240000);
      assert.equal(webPlay.mood, 'energetic');
      assert.equal(webPlay.timeBucket, 'late_night');
      assert.equal(webPlay.origin, 'rec_shelf');
      assert.equal(webPlay.outcome, 'completed');
      assert.equal(webPlay.action, null);
      assert.equal(webPlay.variant, 'mood_blended');
      assert.equal(webPlay.platform, 'web');

      const androidPlay = createPlayEvent({
        track: {
          id: 'hindi_vid_9',
          name: 'तुम ही हो [Full Song]',
          channelTitle: 'Arijit Singh - Topic',
          lengthSeconds: 262,
        },
        playedMs: 9000,
        endedNaturally: false,
        ts: fixedTs,
        mood: 'Euphoric',
        origin: 'invalid_origin_should_fallback',
        variant: 'global_only',
        platform: 'android',
        timezoneOffsetMinutes: 0,
      });

      assert.notEqual(androidPlay.id, webPlay.id);
      assert.equal(androidPlay.platform, 'android');
      assert.equal(androidPlay.origin, 'user_pick');
      assert.equal(androidPlay.mood, 'happy');
      assert.equal(androidPlay.durationMs, 262000);
      assert.equal(androidPlay.outcome, 'skipped');
      assert.equal(androidPlay.songKey, 'arijit singh::तुम ही हो');
      assert.equal(androidPlay.scriptBucket, 'mixed');
    });

    it('creates valid feedback events and throws fast on invalid feedback actions', () => {
      const ts = Date.UTC(2026, 5, 15, 9, 30, 0);
      const fb = createFeedbackEvent({
        track: {
          videoId: 'vid_sm_1',
          title: 'Nanchaku (Official Video)',
          artist: 'Seedhe Maut ft. MC Stan',
        },
        action: 'like',
        ts,
        mood: 'Focused',
        origin: 'library',
        variant: 'mood_blended',
        platform: 'android',
        timezoneOffsetMinutes: 0,
      });

      assert.equal(fb.type, 'feedback');
      assert.equal(fb.songKey, 'seedhe maut::nanchaku');
      assert.deepEqual(fb.featuredArtists, ['mc stan']);
      assert.equal(fb.action, 'like');
      assert.equal(fb.outcome, null);
      assert.equal(fb.durationMs, null);
      assert.equal(fb.playedMs, null);
      assert.equal(fb.mood, 'focus');
      assert.equal(fb.timeBucket, 'morning');
      assert.equal(fb.platform, 'android');
      assert.equal(getEventBaseWeight(fb), 3.0);

      assert.throws(
        () =>
          createFeedbackEvent({
            track: { videoId: 'x', title: 'Song', artist: 'Artist' },
            action: 'super_dislike_9000',
          }),
        /Invalid feedback action/
      );
    });

    it('creates normalized impression batches across web and android', () => {
      const ts = 1760000000000;
      const batch = createImpressionBatch({
        shelfId: 'mood_for_you',
        ts,
        mood: 'Chill',
        variant: 'mood_blended',
        platform: 'android',
        items: [
          {
            videoId: 'TCd6PfxOy0Y',
            title: 'Veridis Quo (Official Audio)',
            artist: 'Daft Punk - Topic',
            source: 'taste_exploit',
            score: 4.25,
          },
          {
            track: {
              id: 'FvOpPeKSf_4',
              title: 'Glimpse of Us [Lyrics]',
              artist: 'JojiVEVO',
            },
            rank: 5,
            source: 'mood_explore',
            score: 2.1,
          },
        ],
      });

      assert.match(batch.id, /^evt_\d+_\d+$/);
      assert.equal(batch.shelfId, 'mood_for_you');
      assert.equal(batch.mood, 'calm');
      assert.equal(batch.variant, 'mood_blended');
      assert.equal(batch.platform, 'android');
      assert.deepEqual(batch.items, [
        {
          videoId: 'TCd6PfxOy0Y',
          songKey: 'daft punk::veridis quo',
          rank: 0,
          source: 'taste_exploit',
          score: 4.25,
        },
        {
          videoId: 'FvOpPeKSf_4',
          songKey: 'joji::glimpse of us',
          rank: 5,
          source: 'mood_explore',
          score: 2.1,
        },
      ]);
    });

    it('guarantees normalize.js and events.js have zero references to DOM, storage, React, Node, or Capacitor APIs', () => {
      const recDir = path.resolve(__dirname, '../recommendation');
      for (const fileName of ['normalize.js', 'events.js']) {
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
