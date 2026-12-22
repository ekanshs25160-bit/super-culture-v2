import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldSyncMediaSessionState } from '../engine/mediaSessionSync.js';
import playbackPersistence from '../services/playbackPersistence.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

describe('Mobile Battery Drain Fixes', () => {
  beforeEach(() => {
    globalThis.localStorage = createMemoryStorage();
  });

  it('useMediaSession drift logic triggers on play/pause/track/seek (>= 2.5s) and NOT on normal 60s playback', () => {
    const t0 = 1_700_000_000_000;
    const init = shouldSyncMediaSessionState(
      { isPlaying: null, trackId: null, position: 0, duration: 0, syncedAtMs: NaN },
      { isPlaying: true, trackId: 'trk-1', position: 0, duration: 200 },
      t0
    );
    assert.equal(init.shouldSync, true);
    assert.equal(init.stateChanged, true);

    // Simulate 60 seconds of continuous normal 1s/s forward playback (checked every 500ms)
    let last = init.nextState;
    let syncCount = 0;
    for (let step = 1; step <= 120; step += 1) {
      const elapsedSec = step * 0.5;
      const check = shouldSyncMediaSessionState(
        last,
        { isPlaying: true, trackId: 'trk-1', position: elapsedSec, duration: 200 },
        t0 + elapsedSec * 1000
      );
      if (check.shouldSync) {
        syncCount += 1;
        last = check.nextState;
      }
    }
    assert.equal(syncCount, 0, 'Expected 0 MediaSession syncs during 60s of continuous playback');

    // Seek forward by 10s -> must sync
    const seekCheck = shouldSyncMediaSessionState(
      last,
      { isPlaying: true, trackId: 'trk-1', position: 70, duration: 200 },
      t0 + 60_000
    );
    assert.equal(seekCheck.shouldSync, true);
    assert.equal(seekCheck.positionSeeked, true);

    // Pause -> must sync
    const pauseCheck = shouldSyncMediaSessionState(
      seekCheck.nextState,
      { isPlaying: false, trackId: 'trk-1', position: 70.2, duration: 200 },
      t0 + 60_200
    );
    assert.equal(pauseCheck.shouldSync, true);
    assert.equal(pauseCheck.stateChanged, true);

    // Track change -> must sync
    const nextTrackCheck = shouldSyncMediaSessionState(
      pauseCheck.nextState,
      { isPlaying: true, trackId: 'trk-2', position: 0, duration: 185 },
      t0 + 61_000
    );
    assert.equal(nextTrackCheck.shouldSync, true);
    assert.equal(nextTrackCheck.stateChanged, true);
  });

  it('playbackPersistence.savePosition updates position without re-serializing full queue', () => {
    const queue = [{ videoId: 'a', title: 'Song A', artist: 'Artist A' }];
    playbackPersistence.save({
      currentTrack: queue[0],
      queue,
      currentTime: 12,
      isShuffle: false,
      repeatMode: 'off',
    });

    const beforeRaw = globalThis.localStorage.getItem('superculture_playback_state');
    playbackPersistence.savePosition(48.75);
    const afterRaw = globalThis.localStorage.getItem('superculture_playback_state');

    assert.equal(beforeRaw, afterRaw, 'savePosition must not rewrite full playback state blob');
    const loaded = playbackPersistence.load();
    assert.equal(loaded.currentTime, 48.75);
    assert.equal(loaded.queue.length, 1);
  });

  it('AudioContext splits out AudioProgressContext, pauses polling when hidden, and removes 5s full-queue interval', () => {
    const audioCtxSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'context', 'AudioContext.jsx'),
      'utf8'
    );
    assert.match(audioCtxSrc, /export const AudioProgressContext = createContext/);
    assert.match(audioCtxSrc, /document\.body\.classList\.toggle\('app-hidden', isHidden\)/);
    assert.match(audioCtxSrc, /document\.visibilityState === 'hidden'/);
    assert.match(audioCtxSrc, /savePosition\(stateRef\.current\.currentTime\)/);
    assert.match(audioCtxSrc, /useMemo\(/);
    assert.doesNotMatch(audioCtxSrc, /setInterval\(\(\) => \{\s*if \(stateRef\.current\.isPlaying\) \{\s*saveCurrentPlaybackState\(\);/);
  });

  it('index.css pauses animations when app-hidden and removes backdrop-filter on mobile/native', () => {
    const css = fs.readFileSync(path.join(SRC_ROOT, 'index.css'), 'utf8');
    assert.match(css, /\.app-hidden \*/);
    assert.match(css, /animation-play-state:\s*paused !important/);
    assert.match(css, /@media \(max-width: 768px\)/);
    assert.match(css, /\.is-native-mobile \.sc-oled-bar/);
    assert.match(css, /backdrop-filter:\s*none/);
  });
});
