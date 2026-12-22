import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MOOD_TTL_MS,
  getLocalDateKey,
  createMoodState,
  isMoodExpired,
  getEffectiveMood,
  isMoodStale,
  confirmMoodState,
  dismissStaleMoodState,
  clearMoodState,
} from '../recommendation/moodState.js';

import {
  REPLAY_WINDOW_MS,
  createPlaybackTelemetry,
} from '../recommendation/telemetry.js';

import {
  createMemoryDriver,
  createRecStorage,
} from '../recommendation/storage.js';

import {
  initRecommendationRuntime,
  getRecStorage,
  getCurrentFeedVariant,
  recordLibraryFeedback,
  resetRecommendationRuntimeForTesting,
} from '../recommendation/runtime.js';

import { createFeedbackEvent } from '../recommendation/events.js';
import { parsePlayTrackArgs } from '../engine/trackTransitionSync.js';
import { createPlaybackEventHandler } from '../engine/playbackEventHandler.js';
import { PlayerState } from '../engine/PlayerConstants.js';
import { useUiStore } from '../store/useUiStore.js';
import { useLibraryStore } from '../store/useLibraryStore.js';
import { apiClient } from '../services/api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;

describe('Recommendation Engine Step 3 — Mood TTL, Monotonic Telemetry, Origins & Library Feedback', () => {
  describe('1. Mood TTL & Calendar-Day Rollover (moodState.js)', () => {
    it('returns active mood at 3h59m (not stale) and expires to unspecified at 4h01m (stale)', () => {
      // Choose 10:00 AM local time so +4h01m stays within the same local calendar day
      const t0 = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();
      const state = createMoodState('Chill', t0);

      assert.equal(state.mood, 'calm');
      assert.equal(state.expiresAt - state.setAt, MOOD_TTL_MS);

      const at3h59m = t0 + 3 * HOUR_MS + 59 * MIN_MS;
      assert.equal(isMoodExpired(state, at3h59m), false);
      assert.equal(getEffectiveMood(state, at3h59m), 'calm');
      assert.equal(isMoodStale(state, at3h59m), false);

      const at4h01m = t0 + 4 * HOUR_MS + 1 * MIN_MS;
      assert.equal(isMoodExpired(state, at4h01m), true);
      assert.equal(getEffectiveMood(state, at4h01m), 'unspecified');
      assert.equal(isMoodStale(state, at4h01m), true);
    });

    it('expires mood across local calendar-day rollover (23:30 -> 00:15 next day) even when <4h elapsed', () => {
      const lateNight = new Date(2026, 5, 15, 23, 30, 0, 0).getTime();
      const pastMidnight = new Date(2026, 5, 16, 0, 15, 0, 0).getTime();

      assert.notEqual(getLocalDateKey(lateNight), getLocalDateKey(pastMidnight));

      const state = createMoodState('Focused', lateNight);
      assert.equal(state.mood, 'focus');
      assert.equal(pastMidnight - lateNight < MOOD_TTL_MS, true);

      assert.equal(isMoodExpired(state, pastMidnight), true);
      assert.equal(getEffectiveMood(state, pastMidnight), 'unspecified');
      assert.equal(isMoodStale(state, pastMidnight), true);
    });

    it('extends TTL by 4h on confirmMoodState, stops stale prompt on dismissStaleMoodState, and clears cleanly', () => {
      const t0 = new Date(2026, 5, 15, 9, 0, 0, 0).getTime();
      const initial = createMoodState('Melancholic', t0);
      const tStale = t0 + 4 * HOUR_MS + 10 * MIN_MS;

      assert.equal(isMoodStale(initial, tStale), true);
      assert.equal(getEffectiveMood(initial, tStale), 'unspecified');

      // User confirms "Still in a sad mood?"
      const confirmed = confirmMoodState(initial, tStale);
      assert.equal(confirmed.mood, 'sad');
      assert.equal(confirmed.lastConfirmedAt, tStale);
      assert.equal(confirmed.expiresAt, tStale + MOOD_TTL_MS);
      assert.equal(isMoodStale(confirmed, tStale + 2 * HOUR_MS), false);
      assert.equal(getEffectiveMood(confirmed, tStale + 2 * HOUR_MS), 'sad');

      // Once it goes stale again, user dismisses prompt -> not stale, effective mood stays 'unspecified'
      const tStaleAgain = tStale + 4 * HOUR_MS + 5 * MIN_MS;
      assert.equal(isMoodStale(confirmed, tStaleAgain), true);
      const dismissed = dismissStaleMoodState(confirmed, tStaleAgain);
      assert.equal(isMoodStale(dismissed, tStaleAgain + MIN_MS), false);
      assert.equal(getEffectiveMood(dismissed, tStaleAgain + MIN_MS), 'unspecified');

      // Clear mood
      const cleared = clearMoodState(tStaleAgain);
      assert.equal(cleared.mood, 'unspecified');
      assert.equal(isMoodStale(cleared, tStaleAgain + 5 * HOUR_MS), false);
      assert.equal(getEffectiveMood(cleared, tStaleAgain), 'unspecified');
    });
  });

  describe('2. Monotonic Stopwatch & Background-Safe Telemetry (telemetry.js)', () => {
    it('scrubbing defense: playing 5s then scrubbing to 90% and switching tracks emits playedMs=5000 and outcome=skipped', () => {
      let mono = 1000;
      let wall = Date.UTC(2026, 5, 15, 14, 0, 0);
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        getMoodState: () => createMoodState('Energetic', wall),
        getVariant: () => 'mood_blended',
        getPlatform: () => 'web',
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      telemetry.startSession(
        { videoId: 'v_scrub', title: 'Nanchaku (Official Audio)', artist: 'Seedhe Maut - Topic' },
        { origin: 'search', durationMs: 200000 }
      );
      telemetry.setPlaying(true);

      // Play 5 seconds
      mono += 5000;
      wall += 5000;

      // User scrubs progress bar to 90% (180,000ms media offset) taking 800ms while dragging
      telemetry.setSeeking(true);
      mono += 800;
      wall += 800;
      telemetry.setSeeking(false);

      // User immediately switches to another track
      telemetry.startSession(
        { videoId: 'v_next', title: 'Veridis Quo', artist: 'Daft Punk' },
        { origin: 'queue', durationMs: 345000 }
      );

      assert.equal(events.length, 1);
      assert.equal(events[0].videoId, 'v_scrub');
      assert.equal(events[0].playedMs, 5000);
      assert.equal(events[0].outcome, 'skipped');
      assert.equal(events[0].origin, 'search');
    });

    it('excludes buffering and paused durations from playedMs (10s play + 20s buffer + 60s pause + 10s play = 20000ms)', () => {
      let mono = 0;
      let wall = Date.UTC(2026, 5, 15, 18, 0, 0);
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        getMoodState: () => null,
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      telemetry.startSession(
        { videoId: 'v_buf', title: 'Archangel', artist: 'Burial' },
        { origin: 'library' }
      );
      // Async metadata duration arrives
      telemetry.setDurationMs(24000);
      telemetry.setPlaying(true);

      // 1. Play 10s
      mono += 10000;
      wall += 10000;

      // 2. Buffer 20s
      telemetry.setBuffering(true);
      mono += 20000;
      wall += 20000;
      telemetry.setBuffering(false);

      // 3. Pause 60s
      telemetry.setPlaying(false);
      mono += 60000;
      wall += 60000;

      // 4. Resume and play 10s -> natural end
      telemetry.setPlaying(true);
      mono += 10000;
      wall += 10000;

      telemetry.flush({ endedNaturally: true });

      assert.equal(events.length, 1);
      assert.equal(events[0].playedMs, 20000);
      assert.equal(events[0].durationMs, 24000);
      assert.equal(events[0].outcome, 'completed');
    });

    it('Android lock-screen guard: onVisibilityChange(true) while playing does NOT flush or pause accumulation', () => {
      let mono = 5000;
      let wall = Date.UTC(2026, 5, 15, 20, 0, 0);
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        getMoodState: () => createMoodState('Tokyo Drive', wall),
        getPlatform: () => 'android',
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      telemetry.startSession(
        { videoId: 'MV_3Dpw-BRY', title: 'Nightcall', artist: 'Kavinsky' },
        { origin: 'playlist', durationMs: 252000 }
      );
      telemetry.setPlaying(true);

      // User plays 15s, then locks Android phone screen (visibilitychange -> hidden)
      mono += 15000;
      wall += 15000;
      telemetry.onVisibilityChange(true);

      // Must NOT have flushed early and must keep accumulating in background service
      assert.equal(events.length, 0);
      assert.equal(telemetry.getActiveSessionSnapshot().isPlaying, true);

      // Song continues playing 237s with screen locked and finishes naturally
      mono += 237000;
      wall += 237000;
      telemetry.flush({ endedNaturally: true });

      assert.equal(events.length, 1);
      assert.equal(events[0].platform, 'android');
      assert.equal(events[0].origin, 'playlist');
      assert.equal(events[0].mood, 'energetic');
      assert.equal(events[0].playedMs, 252000);
      assert.equal(events[0].outcome, 'completed');
    });

    it('prevents double-flushing when flush({ endedNaturally: true }) is immediately followed by startSession(nextTrack)', () => {
      let mono = 0;
      let wall = 1760000000000;
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      telemetry.startSession(
        { videoId: 't1', title: 'Song One', artist: 'Artist One' },
        { origin: 'user_pick', durationMs: 180000 }
      );
      telemetry.setPlaying(true);
      mono += 180000;
      wall += 180000;

      // Natural end flushes t1, then queue auto-advance immediately starts t2
      telemetry.flush({ endedNaturally: true });
      telemetry.startSession(
        { videoId: 't2', title: 'Song Two', artist: 'Artist Two' },
        { origin: 'queue', durationMs: 200000 }
      );

      assert.equal(events.length, 1);
      assert.equal(events[0].videoId, 't1');
      assert.equal(events[0].outcome, 'completed');
    });

    it('detects Repeat One loops (onLoop) and replays of the same songKey within 30 minutes as outcome=replayed', () => {
      let mono = 0;
      let wall = Date.UTC(2026, 5, 15, 15, 0, 0);
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      const songA = { videoId: 'vid_a1', title: 'Nights (Official Audio)', artist: 'Frank Ocean - Topic' };

      // Pass 1: initial play -> completed
      telemetry.startSession(songA, { origin: 'user_pick', durationMs: 300000 });
      telemetry.setPlaying(true);
      mono += 300000;
      wall += 300000;

      // Repeat One loop triggers
      telemetry.onLoop();
      assert.equal(events.length, 1);
      assert.equal(events[0].outcome, 'completed');

      // Pass 2 via onLoop (already playing!) -> reaches 60s (>30s skipThreshold) and finishes/switches -> replayed
      mono += 60000;
      wall += 60000;
      telemetry.flush({ endedNaturally: false });
      assert.equal(events.length, 2);
      assert.equal(events[1].outcome, 'replayed');

      // Play another song in between, then replay same songKey (via different YouTube upload ID!) 10 mins later -> replayed
      telemetry.startSession(
        { videoId: 'vid_b', title: 'Xtal', artist: 'Aphex Twin' },
        { origin: 'queue', durationMs: 290000 }
      );
      telemetry.setPlaying(true);
      mono += 290000;
      wall += 10 * MIN_MS;
      telemetry.flush({ endedNaturally: true });

      telemetry.startSession(
        { videoId: 'vid_a2_lyrics', title: 'Nights [Lyrics]', artist: 'Frank Ocean' },
        { origin: 'search', durationMs: 300000 }
      );
      telemetry.setPlaying(true);
      mono += 250000;
      wall += 250000;
      telemetry.flush({ endedNaturally: true });

      assert.equal(events[3].songKey, 'frank ocean::nights');
      assert.equal(events[3].outcome, 'replayed');

      // After >30 minutes, playing Song A again counts as fresh 'completed', not 'replayed'
      wall += REPLAY_WINDOW_MS + 60000;
      telemetry.startSession(songA, { origin: 'user_pick', durationMs: 300000 });
      telemetry.setPlaying(true);
      mono += 290000;
      wall += 290000;
      telemetry.flush({ endedNaturally: true });
      assert.equal(events[4].outcome, 'completed');
    });

    it('stamps expired/stale moods as unspecified, respects onPageHide 5000ms threshold, and propagates all origins/platforms', () => {
      let mono = 0;
      let wall = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();
      const moodSetAtMorning = createMoodState('Chill', wall);
      const events = [];

      const telemetry = createPlaybackTelemetry({
        onEvent: (e) => events.push(e),
        getMoodState: () => moodSetAtMorning,
        getVariant: () => 'global_only',
        getPlatform: () => 'android',
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      // Advance wall clock past 4h expiry without confirming mood
      wall += MOOD_TTL_MS + 5 * MIN_MS;

      // Track 1 played only 3500ms (< 5000ms) -> onPageHide must ignore
      telemetry.startSession(
        { videoId: 'short_1', title: 'Quick Peek', artist: 'Someone' },
        { origin: 'rec_shelf', durationMs: 200000 }
      );
      telemetry.setPlaying(true);
      mono += 3500;
      wall += 3500;
      assert.equal(telemetry.onPageHide(), null);
      assert.equal(events.length, 0);

      // Continue playing another 2500ms (total 6000ms >= 5000ms) -> onPageHide flushes!
      mono += 2500;
      wall += 2500;
      const pageHideEvt = telemetry.onPageHide();
      assert.ok(pageHideEvt);
      assert.equal(events.length, 1);
      assert.equal(events[0].mood, 'unspecified');
      assert.equal(events[0].origin, 'rec_shelf');
      assert.equal(events[0].variant, 'global_only');
      assert.equal(events[0].platform, 'android');
      assert.equal(events[0].playedMs, 6000);
      assert.equal(events[0].outcome, 'skipped');
    });
  });

  describe('3. End-to-End Storage, Playback Handler, Origins & Library Store Integration', () => {
    it('wires createPlaybackTelemetry + createPlaybackEventHandler into RecStorage alongside likes and single-track playlist adds (excluding bulk CSV imports)', async () => {
      let mono = 0;
      let wall = new Date(2026, 5, 15, 13, 0, 0, 0).getTime();

      const storage = createRecStorage({
        driver: createMemoryDriver(),
        nowFn: () => wall,
      });
      resetRecommendationRuntimeForTesting({ storage, nowFn: () => wall });

      // Hydrate runtime and set active mood via useUiStore
      await initRecommendationRuntime();
      useUiStore.getState().setMood('Focused', wall);
      assert.equal(useUiStore.getState().getEffectiveMood(wall), 'focus');
      assert.equal(useUiStore.getState().isMoodStale(wall), false);

      // Verify odd/even day feed variant routing
      const day1 = new Date(2026, 5, 15, 12, 0, 0).getTime();
      const day2 = new Date(2026, 5, 16, 12, 0, 0).getTime();
      assert.notEqual(getCurrentFeedVariant(day1), getCurrentFeedVariant(day2));

      // Wire telemetry + playbackEventHandler directly into storage
      const telemetry = createPlaybackTelemetry({
        onEvent: (evt) => storage.recordEvent(evt),
        getMoodState: () => useUiStore.getState().moodState,
        getVariant: (ts) => getCurrentFeedVariant(ts),
        getPlatform: () => 'android',
        nowFn: () => wall,
        monoNowFn: () => mono,
      });

      const handler = createPlaybackEventHandler({
        getRepeatMode: () => 'off',
        telemetry,
      });

      const track1 = { videoId: 'sm_nanchaku', title: 'Nanchaku (Official Video)', artist: 'Seedhe Maut ft. MC Stan' };
      const track2 = { videoId: 'dp_veridis', title: 'Veridis Quo', artist: 'Daft Punk' };

      // Track 1 plays via autoplay -> completed
      telemetry.startSession(track1, { origin: 'autoplay' });
      handler.onDurationChange(200);
      handler.handleStateChange(PlayerState.PLAYING);
      mono += 195000;
      wall += 195000;
      handler.handleStateChange(PlayerState.ENDED);

      // Track 2 starts from search -> skipped after 7s
      telemetry.startSession(track2, { origin: 'search', durationMs: 345000 });
      handler.handleStateChange(PlayerState.PLAYING);
      mono += 7000;
      wall += 7000;
      telemetry.flush({ endedNaturally: false });

      // Explicit feedback via useLibraryStore: toggleLike + addTrackToPlaylist (single add) vs createPlaylistWithMultipleTracks (bulk CSV import)
      const origToggleLikeApi = apiClient.library.toggleLike;
      const origCreatePlApi = apiClient.library.createPlaylist;
      const origAddTrackApi = apiClient.library.addTrackToPlaylist;
      const origAddBatchApi = apiClient.library.addTracksBatch;
      const origOverviewApi = apiClient.library.getOverview;

      apiClient.library.toggleLike = async () => ({ liked: true, likedSongsCount: 1 });
      apiClient.library.createPlaylist = async (name) => ({
        playlist: { id: 'pl_step3_test', name, tracks: [] },
      });
      apiClient.library.addTrackToPlaylist = async () => ({ ok: true });
      apiClient.library.addTracksBatch = async () => ({ ok: true, count: 3 });
      apiClient.library.getOverview = async () => ({
        likedSongs: [],
        playlists: [],
        user: { mood: 'Focused', mode: 'public' },
      });

      try {
        useLibraryStore.setState({
          likedSongs: [],
          likedSongIds: new Set(),
          likedCount: 0,
          playlists: [{ id: 'pl_1', name: 'Coding Flow', tracks: [] }],
        });

        // 1. User likes track1 -> logs 'like'
        await useLibraryStore.getState().toggleLike(track1);
        // 2. User adds track1 to playlist -> logs 'add_to_playlist'
        const addRes = useLibraryStore.getState().addTrackToPlaylist('pl_1', track1);
        assert.equal(addRes.added, true);
        // Duplicate add should NOT emit a second add_to_playlist feedback event
        const dupRes = useLibraryStore.getState().addTrackToPlaylist('pl_1', track1);
        assert.equal(dupRes.added, false);

        // 3. Bulk CSV import via createPlaylistWithMultipleTracks -> MUST NOT flood feedback events!
        await useLibraryStore.getState().createPlaylistWithMultipleTracks('CSV Imported 200', [
          { videoId: 'csv1', title: 'Row 1', artist: 'Artist 1' },
          { videoId: 'csv2', title: 'Row 2', artist: 'Artist 2' },
          { videoId: 'csv3', title: 'Row 3', artist: 'Artist 3' },
        ]);

        // Allow fire-and-forget async storage writes to settle
        await new Promise((r) => setTimeout(r, 20));
      } finally {
        apiClient.library.toggleLike = origToggleLikeApi;
        apiClient.library.createPlaylist = origCreatePlApi;
        apiClient.library.addTrackToPlaylist = origAddTrackApi;
        apiClient.library.addTracksBatch = origAddBatchApi;
        apiClient.library.getOverview = origOverviewApi;
      }

      const storedEvents = await getRecStorage().getEvents();
      // Expected: 2 play events + 1 like + 1 add_to_playlist = 4 events (0 from bulk CSV import!)
      assert.equal(storedEvents.length, 4);

      const plays = storedEvents.filter((e) => e.type === 'play');
      const feedbacks = storedEvents.filter((e) => e.type === 'feedback');

      assert.equal(plays.length, 2);
      assert.equal(plays[0].songKey, 'seedhe maut::nanchaku');
      assert.equal(plays[0].origin, 'autoplay');
      assert.equal(plays[0].outcome, 'completed');
      assert.equal(plays[0].mood, 'focus');
      assert.equal(plays[0].durationMs, 200000);

      assert.equal(plays[1].songKey, 'daft punk::veridis quo');
      assert.equal(plays[1].origin, 'search');
      assert.equal(plays[1].outcome, 'skipped');

      assert.equal(feedbacks.length, 2);
      assert.deepEqual(
        feedbacks.map((f) => f.action),
        ['like', 'add_to_playlist']
      );
      assert.equal(feedbacks[0].origin, 'library');
      assert.equal(feedbacks[0].mood, 'focus');
      assert.equal(feedbacks[1].origin, 'playlist');

      // Also verify direct recordLibraryFeedback + createFeedbackEvent integration
      const hideEvt = await recordLibraryFeedback({
        track: track2,
        action: 'hide_track',
        origin: 'rec_shelf',
        ts: wall + 1000,
      });
      assert.equal(hideEvt.action, 'hide_track');
      const explicitState = await getRecStorage().getMeta('explicitState');
      assert.deepEqual(explicitState.hiddenTrackIds, ['dp_veridis']);
      assert.ok(createFeedbackEvent({ track: track2, action: 'thumbs_up', ts: wall }));

      resetRecommendationRuntimeForTesting();
    });

    it('preserves full backwards compatibility across all playTrack argument signatures via parsePlayTrackArgs', () => {
      const q = [{ videoId: '1' }, { videoId: '2' }];

      assert.deepEqual(parsePlayTrackArgs(), { customQueue: null, origin: 'user_pick' });
      assert.deepEqual(parsePlayTrackArgs(q), { customQueue: q, origin: 'user_pick' });
      assert.deepEqual(parsePlayTrackArgs({ origin: 'search' }), {
        customQueue: null,
        origin: 'search',
      });
      assert.deepEqual(parsePlayTrackArgs({ queue: q, origin: 'rec_shelf' }), {
        customQueue: q,
        origin: 'rec_shelf',
      });
      assert.deepEqual(parsePlayTrackArgs(q, { origin: 'playlist' }), {
        customQueue: q,
        origin: 'playlist',
      });
    });

    it('guarantees moodState.js and telemetry.js are 100% framework-agnostic with zero DOM, React, Node, or Capacitor references', () => {
      const recDir = path.resolve(__dirname, '../recommendation');
      for (const fileName of ['moodState.js', 'telemetry.js']) {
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
