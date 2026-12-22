import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRecStorage, createMemoryDriver } from '../recommendation/storage.js';
import { createRecommendationEngine } from '../recommendation/index.js';
import { createMoodState, confirmMoodState, clearMoodState } from '../recommendation/moodState.js';
import {
  splitMadeForYouPool,
  applyOptimisticFeedback,
  createImpressionTracker,
  getStaleMoodBannerModel,
  shouldShowColdStartCard,
  deriveMadeForYouTitle,
  createAutoplayCoordinator,
  serializeExportPayload,
  parseAndImportRecBackup,
  toPlayableTrack,
} from '../recommendation/uiHelpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..');

function mkTrack(i, artist = `Artist ${i}`) {
  return {
    videoId: `vid-${i}`,
    title: `Song ${i}`,
    artist,
    canonicalArtist: artist.toLowerCase(),
    songKey: `${artist.toLowerCase()}::song ${i}`,
  };
}

function mkFeed(n = 35) {
  return Array.from({ length: n }, (_, i) => mkTrack(i));
}

describe('Step 7: UI integration helpers', () => {
  describe('1. Impression deduplication', () => {
    it('logs once per shelf/mood/variant/epoch/items and re-logs on epoch or mood change', async () => {
      const batches = [];
      const tracker = createImpressionTracker({
        recordImpressions: async (b) => batches.push(b),
        getPlatformFn: () => 'android',
        nowFn: () => 1000,
      });
      const items = mkFeed(6);
      const base = { shelfId: 'made_for_you', items, mood: 'calm', variant: 'mood_blended', feedEpoch: 0 };

      await tracker.logShelfImpression(base);
      await tracker.logShelfImpression(base);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].platform, 'android');
      assert.equal(batches[0].mood, 'calm');

      await tracker.logShelfImpression({ ...base, feedEpoch: 1 });
      assert.equal(batches.length, 2);
      await tracker.logShelfImpression({ ...base, feedEpoch: 1, mood: 'energetic' });
      assert.equal(batches.length, 3);
    });
  });

  describe('2. Instant feedback backfill', () => {
    const initial = () => {
      const { visibleMadeForYou, reservePool } = splitMadeForYouPool(mkFeed(35), 12);
      return { visibleMadeForYou, reservePool, becauseYouLiked: [], upvotedKeys: new Set() };
    };

    it('splits 35 into 12 visible + 23 reserve', () => {
      const s = initial();
      assert.equal(s.visibleMadeForYou.length, 12);
      assert.equal(s.reservePool.length, 23);
    });

    for (const action of ['thumbs_down', 'wrong_mood', 'hide_track']) {
      it(`${action} removes the track and promotes the next reserve track`, () => {
        const s = initial();
        const target = s.visibleMadeForYou[3];
        const next = applyOptimisticFeedback(s, { track: target, action });
        assert.equal(next.visibleMadeForYou.length, 12);
        assert.ok(!next.visibleMadeForYou.some((t) => t.videoId === target.videoId));
        assert.ok(next.visibleMadeForYou.some((t) => t.videoId === 'vid-12'));
        assert.equal(next.reservePool.length, 22);
      });
    }

    it('hide_artist removes every track by that artist from visible, reserve and shelves', () => {
      const feed = mkFeed(35).map((t, i) => (i % 5 === 0 ? mkTrack(i, 'Repeat Artist') : t));
      const { visibleMadeForYou, reservePool } = splitMadeForYouPool(feed, 12);
      const because = [{ shelfId: 's', title: 'Because', items: [feed[0], feed[1], feed[2]] }];
      const next = applyOptimisticFeedback(
        { visibleMadeForYou, reservePool, becauseYouLiked: because, upvotedKeys: new Set() },
        { track: feed[0], action: 'hide_artist' }
      );
      const all = [...next.visibleMadeForYou, ...next.reservePool];
      assert.ok(all.every((t) => t.canonicalArtist !== 'repeat artist'));
      assert.equal(next.visibleMadeForYou.length, 12);
      assert.equal(next.becauseYouLiked[0].items.length, 2);
    });

    it('thumbs_up keeps the track visible and marks it upvoted', () => {
      const s = initial();
      const target = s.visibleMadeForYou[0];
      const next = applyOptimisticFeedback(s, { track: target, action: 'thumbs_up' });
      assert.equal(next.visibleMadeForYou.length, 12);
      assert.ok(next.visibleMadeForYou.some((t) => t.videoId === target.videoId));
      assert.ok(next.upvotedKeys.has(target.songKey));
    });
  });

  describe('3. Stale mood banner & cold start', () => {
    const T0 = Date.UTC(2026, 5, 15, 9, 0, 0);
    it('shows "Still feeling <mood>?" when stale; Yes extends TTL; Clear resets', () => {
      const state = createMoodState('calm', T0);
      const later = T0 + 4 * 3600_000 + 60_000;
      const model = getStaleMoodBannerModel(state, later);
      assert.equal(model.visible, true);
      assert.match(model.promptText, /^Still feeling Calm\?$/);

      const confirmed = confirmMoodState(state, later);
      assert.equal(getStaleMoodBannerModel(confirmed, later + 1000).visible, false);

      const cleared = clearMoodState(later);
      assert.equal(cleared.mood, 'unspecified');
      assert.equal(getStaleMoodBannerModel(cleared, later).visible, false);
    });

    it('cold-start card shows only when isColdStart and < 3 seeds, hides after dismiss/save', () => {
      assert.equal(shouldShowColdStartCard({ profileSummary: { isColdStart: true }, seedArtists: ['a'] }), true);
      assert.equal(shouldShowColdStartCard({ profileSummary: { isColdStart: false }, seedArtists: [] }), false);
      assert.equal(shouldShowColdStartCard({ profileSummary: { isColdStart: true }, seedArtists: ['a', 'b', 'c'] }), false);
      assert.equal(
        shouldShowColdStartCard({ profileSummary: { isColdStart: true }, seedArtists: [], dismissedThisSession: true }),
        false
      );
    });

    it('derives shelf titles for mood, favorites radio and default', () => {
      assert.equal(deriveMadeForYouTitle({ effectiveMood: 'calm', profileSummary: { alpha: 0.4 } }), 'Made for your calm mood');
      assert.equal(
        deriveMadeForYouTitle({ items: [{ source: 'favorites_radio' }], profileSummary: { alpha: 0 } }),
        'Radio from your favorites'
      );
      assert.equal(deriveMadeForYouTitle({ effectiveMood: 'unspecified', profileSummary: { alpha: 0 } }), 'Made for you');
    });
  });

  describe('4. Autoplay pre-fetch & last-track advance', () => {
    function setup() {
      const calls = { getAutoplayNext: 0, preload: [] };
      const pool = [mkTrack(100, 'Pool A'), mkTrack(101, 'Pool B'), mkTrack(102, 'Pool C')];
      const engine = {
        async getAutoplayNext({ excludeVideoIds, excludeSongKeys }) {
          calls.getAutoplayNext += 1;
          return (
            pool.find(
              (t) => !excludeVideoIds.includes(t.videoId) && !excludeSongKeys.includes(t.songKey)
            ) || null
          );
        },
        async getRecommendations() {
          return { madeForYou: pool };
        },
      };
      const coord = createAutoplayCoordinator({
        engine,
        getEffectiveMoodFn: () => 'calm',
        preloadStreamFn: (id) => calls.preload.push(id),
      });
      return { coord, calls };
    }
    const queue = [mkTrack(1), mkTrack(2)];

    it('pre-fetches and preloads when on the last track with repeat off + autoplay on', async () => {
      const { coord, calls } = setup();
      const cand = await coord.maybePrefetchForQueue({
        currentTrack: queue[1], queue, repeatMode: 'off', autoplayRecsEnabled: true,
      });
      assert.equal(calls.getAutoplayNext, 1);
      assert.deepEqual(calls.preload, [cand.videoId]);
    });

    it('does not pre-fetch for repeat one/all, autoplay off, or non-last tracks', async () => {
      for (const opts of [
        { repeatMode: 'one', autoplayRecsEnabled: true, currentTrack: queue[1] },
        { repeatMode: 'all', autoplayRecsEnabled: true, currentTrack: queue[1] },
        { repeatMode: 'off', autoplayRecsEnabled: false, currentTrack: queue[1] },
        { repeatMode: 'off', autoplayRecsEnabled: true, currentTrack: queue[0] },
      ]) {
        const { coord, calls } = setup();
        const res = await coord.maybePrefetchForQueue({ queue, ...opts });
        assert.equal(res, null);
        assert.equal(calls.getAutoplayNext, 0);
        assert.equal(calls.preload.length, 0);
      }
    });

    it('consumes the pre-fetched track synchronously with origin autoplay and never picks it twice', async () => {
      const { coord } = setup();
      const first = await coord.maybePrefetchForQueue({
        currentTrack: queue[1], queue, repeatMode: 'off', autoplayRecsEnabled: true,
      });
      const out = coord.consumeOnQueueEnd({ repeatMode: 'off', autoplayRecsEnabled: true });
      assert.equal(out.action, 'play_sync');
      assert.equal(out.origin, 'autoplay');
      assert.equal(out.track.videoId, first.videoId);
      assert.equal(coord.getPendingTrack(), null);

      const second = await coord.maybePrefetchForQueue({
        currentTrack: out.track, queue: [...queue, out.track], repeatMode: 'off', autoplayRecsEnabled: true,
      });
      assert.notEqual(second.videoId, first.videoId);
    });

    it('falls back to async resolution when nothing was pre-fetched', async () => {
      const { coord } = setup();
      const out = coord.consumeOnQueueEnd({ repeatMode: 'off', autoplayRecsEnabled: true });
      assert.equal(out.action, 'play_async');
      const track = await out.promise;
      assert.ok(track?.videoId);
    });

    it('clearPending drops the pending candidate', async () => {
      const { coord } = setup();
      await coord.maybePrefetchForQueue({
        currentTrack: queue[1], queue, repeatMode: 'off', autoplayRecsEnabled: true,
      });
      coord.clearPending();
      assert.equal(coord.getPendingTrack(), null);
    });

    it('toPlayableTrack tags recOrigin and normalizes fields', () => {
      const p = toPlayableTrack({ videoId: 'x', title: 'T', artist: 'A', durationMs: 125000 }, { recOrigin: 'autoplay' });
      assert.equal(p._recOrigin, 'autoplay');
      assert.equal(p.seconds, 125);
      assert.equal(p.durationFormatted, '2:05');
    });
  });

  describe('5. Settings export / import / clear & evaluation', () => {
    async function makeEngine() {
      const storage = createRecStorage({ driver: createMemoryDriver() });
      const engine = createRecommendationEngine({
        storage, WorkerClass: null, subscribeToRuntime: false,
      });
      await engine.initEngine();
      return { storage, engine };
    }

    it('exports schemaVersion 1 JSON and imports it back', async () => {
      const a = await makeEngine();
      await a.engine.setSeedArtists(['Seedhe Maut']);
      const { fileName, payload, jsonText } = await serializeExportPayload(a.engine, { includeImpressions: true });
      assert.equal(payload.schemaVersion, 1);
      assert.match(fileName, /^super-culture-recs-\d{4}-\d{2}-\d{2}\.json$/);

      const b = await makeEngine();
      await parseAndImportRecBackup(jsonText, b.engine);
      assert.deepEqual(await b.storage.getMeta('seedArtists'), ['seedhe maut']);
      a.engine.terminate();
      b.engine.terminate();
    });

    it('rejects malformed or unsupported JSON without crashing', async () => {
      const { engine } = await makeEngine();
      await assert.rejects(() => parseAndImportRecBackup('{nope', engine), /Invalid JSON/);
      await assert.rejects(() => parseAndImportRecBackup('{"schemaVersion":9}', engine), /Unsupported/);
      await assert.rejects(() => parseAndImportRecBackup('', engine), /empty/);
      engine.terminate();
    });

    it('clearAllHistory resets stats; Quality Check reports Recall@50 ineligible with < 50 likes', async () => {
      const { engine, storage } = await makeEngine();
      await engine.setSeedArtists(['x']);
      await engine.clearAllHistory({ keepPreferences: false });
      assert.deepEqual(await storage.getMeta('seedArtists', []), []);

      const likes = Array.from({ length: 10 }, (_, i) => mkTrack(i));
      const res = await engine.runEvaluation({ likes });
      assert.equal(res.recall.eligible, false);
      assert.match(res.recall.note, /at least 50 likes/);
      engine.terminate();
    });
  });

  describe('6. Home cleanliness, renamed Recommendations nav & source purity', () => {
    it('uiHelpers.js has no React/DOM/Capacitor references', () => {
      const src = fs.readFileSync(path.join(SRC, 'recommendation/uiHelpers.js'), 'utf8');
      assert.doesNotMatch(src, /\b(?:window|document|localStorage)\b|@capacitor\/|from\s+['"]react['"]/);
    });

    it('keeps Home.jsx and BottomDiscoveryRow.jsx completely free of recommendation UI', () => {
      const home = fs.readFileSync(path.join(SRC, 'pages/Home.jsx'), 'utf8');
      assert.doesNotMatch(
        home,
        /RecommendationShelf|StaleMoodBanner|ColdStartCard|useRecommendationFeed|recommendation\//
      );
      const bottomRow = fs.readFileSync(path.join(SRC, 'components/BottomDiscoveryRow.jsx'), 'utf8');
      assert.doesNotMatch(
        bottomRow,
        /RecommendationShelf|StaleMoodBanner|ColdStartCard|useRecommendationFeed|recommendation\//
      );
    });

    it('renames visible "Magic Vibe" nav label to "Recommendations" while keeping route backwards-compatible', () => {
      const sidebar = fs.readFileSync(path.join(SRC, 'components/LeftSidebar.jsx'), 'utf8');
      assert.match(sidebar, /label:\s*'Recommendations'/);
      assert.match(sidebar, /to:\s*'\/magic-vibe'/);
      assert.doesNotMatch(sidebar, /label:\s*'Magic Vibe'/);

      // Mobile drawer in App.jsx reuses LeftSidebar and keeps /magic-vibe route mounted
      const app = fs.readFileSync(path.join(SRC, 'App.jsx'), 'utf8');
      assert.match(app, /path="\/magic-vibe"\s+element=\{<MagicVibeView\s*\/>\}/);
      assert.match(app, /mobileTab === 'nav'\s*\?\s*<LeftSidebar\s*\/>/);
    });

    it('MagicVibeView.jsx renders Recommendations header, mood selector, shelves, and empty fallback', () => {
      const view = fs.readFileSync(path.join(SRC, 'pages/MagicVibeView.jsx'), 'utf8');
      assert.match(view, /title="Recommendations"/);
      assert.doesNotMatch(view, /title="Magic Vibe"/);
      assert.match(view, /MOOD_PILLS/);
      assert.match(view, /StaleMoodBanner/);
      assert.match(view, /ColdStartCard/);
      assert.match(view, /RecommendationShelf/);
      assert.match(view, /useRecommendationFeed/);
      assert.match(view, /No recommendations yet/);
      assert.match(view, /Import Spotify CSV/);
    });

    it('Settings and AudioContext are wired to RecommendationsPrivacySection and lock-screen Autoplay', () => {
      const settings = fs.readFileSync(path.join(SRC, 'pages/SettingsView.jsx'), 'utf8');
      assert.match(settings, /RecommendationsPrivacySection/);
      const audio = fs.readFileSync(path.join(SRC, 'context/AudioContext.jsx'), 'utf8');
      assert.match(audio, /origin: 'autoplay'/);
      assert.match(audio, /autoplayRecsEnabled/);
    });
  });
});
