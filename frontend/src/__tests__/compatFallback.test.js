import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPlaybackEventHandler,
  getConsecutiveErrors,
  resetConsecutiveErrors,
} from '../engine/playbackEventHandler.js';
import { useUiStore } from '../store/useUiStore.js';
import {
  bindAudioPlayerLoadTracking,
  prepareTrackSelection,
  syncAudioEngineTrack,
} from '../engine/trackTransitionSync.js';
import { AudioElementPlayer } from '../engine/AudioElementPlayer.js';
import { PlayerState } from '../engine/PlayerConstants.js';
import { apiClient } from '../services/api.js';
import {
  resolveAudioStream as resolveNativeAudioStream,
  setMockWatchPageForTesting,
  setMockPlayerResponseForTesting,
} from '../services/nativeYtClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..');

// Ensure minimal DOM globals exist if compatFallback.test.js runs standalone
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    createElement() {
      return {
        src: '',
        currentTime: 0,
        duration: 200,
        volume: 1,
        paused: true,
        style: {},
        addEventListener(type, fn) {
          this._listeners = this._listeners || {};
          (this._listeners[type] = this._listeners[type] || []).push(fn);
        },
        removeEventListener() {},
        dispatchEvent(ev) {
          (this._listeners?.[ev.type] || []).forEach((f) => f(ev));
        },
        async play() {
          this.paused = false;
          this.dispatchEvent({ type: 'playing' });
        },
        pause() {
          this.paused = true;
          this.dispatchEvent({ type: 'pause' });
        },
        load() {},
      };
    },
    body: { appendChild() {}, removeChild() {} },
  };
}

// Player whose single stream refresh has already been used up (hasRetried), as after a repeated 403 / 502.
const exhaustedPlayer = (currentTime = 0) => ({
  hasRetried: true,
  getCurrentTime: () => currentTime,
  handleStreamStall: async () => false,
  pauseVideo: () => {},
});

describe('Compatibility-mode fallback (audio -> YouTube IFrame)', () => {
  beforeEach(() => {
    resetConsecutiveErrors();
    useUiStore.setState({ temporaryEngineOverride: null, compatFallback: null });
  });

  it('hands the track to onUnrecoverable instead of skipping when the stream cannot be recovered', () => {
    let skipped = false;
    let fallbackArgs = null;

    const handler = createPlaybackEventHandler({
      getSkipNext: () => () => {
        skipped = true;
      },
      showToast: () => {},
      onUnrecoverable: (args) => {
        fallbackArgs = args;
        return true;
      },
    });

    handler.setTrack('vid-1');
    handler.handleError(100, 'stream 403', exhaustedPlayer());

    assert.equal(fallbackArgs.videoId, 'vid-1');
    assert.equal(skipped, false);
    assert.equal(getConsecutiveErrors(), 0, 'a handled fallback must not count toward the circuit breaker');
  });

  it('still skips the track when no fallback is available or it declines', async () => {
    let skipped = false;
    const handler = createPlaybackEventHandler({
      getSkipNext: () => () => {
        skipped = true;
      },
      showToast: () => {},
      onUnrecoverable: () => false,
    });

    handler.setTrack('vid-2');
    handler.handleError(100, 'stream 403', exhaustedPlayer());
    await new Promise((r) => setTimeout(r, 600));

    assert.equal(skipped, true);
    assert.equal(getConsecutiveErrors(), 1);
  });

  it('keeps the original retry-once behaviour before falling back', async () => {
    let retried = false;
    let fellBack = false;
    const player = {
      handleStreamStall: async () => {
        retried = true;
      },
      pauseVideo: () => {},
    };

    const handler = createPlaybackEventHandler({
      showToast: () => {},
      onUnrecoverable: () => {
        fellBack = true;
        return true;
      },
    });

    handler.setTrack('vid-3');
    handler.handleError(100, 'stream error', player);

    assert.equal(retried, true);
    assert.equal(fellBack, false);
  });

  it('store keeps the resume offset until the engine preference changes or the track moves on', () => {
    const s = useUiStore.getState();
    s.setCompatFallback({ videoId: 'vid-4', seconds: 64.5 });
    s.setTemporaryEngineOverride('youtube');
    assert.deepEqual(useUiStore.getState().compatFallback, { videoId: 'vid-4', seconds: 64.5 });

    useUiStore.getState().clearCompatFallback();
    assert.equal(useUiStore.getState().temporaryEngineOverride, null);
    assert.equal(useUiStore.getState().compatFallback, null);

    s.setCompatFallback({ videoId: 'vid-5', seconds: 10 });
    s.setTemporaryEngineOverride('youtube');
    useUiStore.getState().setPlaybackEngine('Auto');
    assert.equal(useUiStore.getState().compatFallback, null);
    assert.equal(useUiStore.getState().temporaryEngineOverride, null);
  });

  it('triggers onUnrecoverable immediately on first delegated error when AudioElementPlayer already retried at 94.21s', () => {
    let stallCalls = 0;
    let fallbackPayload = null;

    const playerAfterFailedRefresh = {
      hasRetried: true,
      getCurrentTime: () => 94.212765,
      handleStreamStall: async () => {
        stallCalls++;
        return false;
      },
      pauseVideo: () => {},
    };

    const handler = createPlaybackEventHandler({
      showToast: () => {},
      onUnrecoverable: ({ videoId, player }) => {
        const seconds = player.getCurrentTime();
        useUiStore.getState().setCompatFallback({ videoId, seconds });
        useUiStore.getState().setTemporaryEngineOverride('youtube');
        fallbackPayload = { videoId, seconds };
        return true;
      },
    });

    handler.setTrack('OfMBWq8Agf0');
    handler.handleError(100, '502 Bad Gateway after refresh', playerAfterFailedRefresh);

    assert.equal(stallCalls, 0, 'PlaybackEventHandler must not call handleStreamStall a second time');
    assert.deepEqual(fallbackPayload, { videoId: 'OfMBWq8Agf0', seconds: 94.212765 });
    assert.deepEqual(useUiStore.getState().compatFallback, {
      videoId: 'OfMBWq8Agf0',
      seconds: 94.212765,
    });
    assert.equal(useUiStore.getState().temporaryEngineOverride, 'youtube');
    assert.equal(getConsecutiveErrors(), 0);
  });

  it('routes directly to YouTube compatibility mode at 0s when stream is flagged as throttled', () => {
    const handleFallback = ({ videoId, seconds, reason }) => {
      useUiStore.getState().setCompatFallback({ videoId, seconds });
      useUiStore.getState().setTemporaryEngineOverride('youtube');
      useUiStore.getState().setLastFallbackReason(reason);
      return true;
    };

    const payload = {
      videoId: 'throttled-track-abc',
      seconds: 0,
      reason: 'Stream throttled by YouTube • Compatibility mode (YouTube)',
    };

    handleFallback(payload);

    assert.deepEqual(useUiStore.getState().compatFallback, {
      videoId: 'throttled-track-abc',
      seconds: 0,
    });
    assert.equal(useUiStore.getState().temporaryEngineOverride, 'youtube');
    assert.equal(
      useUiStore.getState().lastFallbackReason,
      'Stream throttled by YouTube • Compatibility mode (YouTube)'
    );
  });

  it('A3: track 1 enters compat fallback, user selects track 2: clears fallback, sets audio.src to track 2, and starts playback', async () => {
    apiClient.music.getStreamUrl = async (videoId) => ({
      url: `/api/yt/stream/${videoId}?t=token-for-${videoId}`,
      throttled: false,
    });

    const lastLoadedVideoId = { current: null };
    const playerRef = { current: null };
    const audioPlayer = new AudioElementPlayer();
    bindAudioPlayerLoadTracking(audioPlayer, lastLoadedVideoId);
    playerRef.current = audioPlayer;

    // 1. Track 1 starts on audio, then enters compatFallback (switching active playerRef to YouTubePlayer)
    const track1 = { videoId: 'track-1-throttled', title: 'Track 1', artist: 'Artist 1' };
    await audioPlayer.loadVideoById({ videoId: track1.videoId, startSeconds: 0 });
    assert.equal(lastLoadedVideoId.current, 'track-1-throttled');

    // Simulate compatFallback activating YouTube iframe engine
    let ytLoadCalledWith = null;
    const fakeYtPlayer = {
      loadVideoById: async (args) => {
        ytLoadCalledWith = args;
      },
      pauseVideo: () => {},
    };
    useUiStore.getState().setCompatFallback({ videoId: track1.videoId, seconds: 64.5 });
    useUiStore.getState().setTemporaryEngineOverride('youtube');
    playerRef.current = fakeYtPlayer;

    // AudioEngineHost syncs when effectiveEngine === 'youtube'
    syncAudioEngineTrack({
      effectiveEngine: 'youtube',
      currentTrack: track1,
      isPlaying: true,
      currentTime: 64.5,
      audioPlayer,
      lastLoadedVideoIdRef: lastLoadedVideoId,
      setPlayerRef: (p) => {
        playerRef.current = p;
      },
    });
    assert.equal(lastLoadedVideoId.current, null);

    // 2. User selects Track 2 while compatFallback is active
    const track2 = { videoId: 'track-2-clean', title: 'Track 2', artist: 'Artist 2' };
    const prep = prepareTrackSelection({
      track: track2,
      currentTrackVideoId: track1.videoId,
      playerRef,
      uiStore: useUiStore,
    });

    assert.equal(prep.hadCompatFallback, true);
    assert.equal(prep.shouldLoadOnPlayerRef, false, 'Must not call loadVideoById on stale YouTube playerRef');
    assert.equal(ytLoadCalledWith, null, 'Stale YouTubePlayer must not receive Track 2');
    assert.equal(useUiStore.getState().compatFallback, null);
    assert.equal(useUiStore.getState().temporaryEngineOverride, null);

    // 3. AudioEngineHost re-renders with effectiveEngine = 'audio' and currentTrack = track2, isPlaying = true
    const synced = syncAudioEngineTrack({
      effectiveEngine: 'audio',
      currentTrack: track2,
      isPlaying: true,
      currentTime: 0,
      audioPlayer,
      lastLoadedVideoIdRef: lastLoadedVideoId,
      setPlayerRef: (p) => {
        playerRef.current = p;
      },
    });

    assert.equal(synced, true);
    await audioPlayer.loadPromise;

    assert.equal(playerRef.current, audioPlayer);
    assert.equal(lastLoadedVideoId.current, 'track-2-clean');
    assert.equal(audioPlayer.audio.src, '/api/yt/stream/track-2-clean?t=token-for-track-2-clean');
    assert.equal(audioPlayer.audio.paused, false);
    assert.equal(audioPlayer.getPlayerState(), PlayerState.PLAYING);
  });

  it('A3: selecting the same track twice does not double-load', async () => {
    let streamUrlFetchCount = 0;
    apiClient.music.getStreamUrl = async (videoId) => {
      streamUrlFetchCount++;
      return {
        url: `/api/yt/stream/${videoId}?t=token-${streamUrlFetchCount}`,
        throttled: false,
      };
    };

    const lastLoadedVideoId = { current: null };
    const playerRef = { current: null };
    const audioPlayer = new AudioElementPlayer();
    bindAudioPlayerLoadTracking(audioPlayer, lastLoadedVideoId);
    playerRef.current = audioPlayer;

    const track = { videoId: 'same-track-id', title: 'Same Track', artist: 'Artist' };

    // First selection: playSelectedTrack + AudioEngineHost render
    const prep1 = prepareTrackSelection({
      track,
      currentTrackVideoId: null,
      playerRef,
      uiStore: useUiStore,
    });
    assert.equal(prep1.shouldLoadOnPlayerRef, true);
    await playerRef.current.loadVideoById({ videoId: track.videoId, startSeconds: 0 });

    // AudioEngineHost useEffect runs after state commit
    const synced1 = syncAudioEngineTrack({
      effectiveEngine: 'audio',
      currentTrack: track,
      isPlaying: true,
      currentTime: 0,
      audioPlayer,
      lastLoadedVideoIdRef: lastLoadedVideoId,
      setPlayerRef: (p) => {
        playerRef.current = p;
      },
    });
    assert.equal(synced1, false, 'AudioEngineHost must not double-load a track already loaded by playSelectedTrack');
    assert.equal(streamUrlFetchCount, 1);

    // Second selection of the exact same track: must NOT loadVideoById again
    const prep2 = prepareTrackSelection({
      track,
      currentTrackVideoId: track.videoId,
      playerRef,
      uiStore: useUiStore,
    });
    assert.equal(prep2.isSameTrack, true);
    assert.equal(prep2.shouldLoadOnPlayerRef, false);

    const synced2 = syncAudioEngineTrack({
      effectiveEngine: 'audio',
      currentTrack: track,
      isPlaying: true,
      currentTime: 12,
      audioPlayer,
      lastLoadedVideoIdRef: lastLoadedVideoId,
      setPlayerRef: (p) => {
        playerRef.current = p;
      },
    });
    assert.equal(synced2, false);
    assert.equal(streamUrlFetchCount, 1, 'Selecting the same track twice must not double-load');
  });

  it('nativeYtClient.resolveAudioStream skips 1.5 MiB probe for tracks <= 2 MiB and treats probe timeouts as inconclusive', async () => {
    const origFetch = globalThis.fetch;
    const requestedRanges = [];
    setMockPlayerResponseForTesting(null);
    setMockWatchPageForTesting({ visitorData: 'test-vd', sts: 20760 });

    try {
      // 1. Short track (1.5 MiB <= 2 MiB): must NOT probe bytes=1572864-1572900
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).includes('/youtubei/v1/player')) {
          return new Response(
            JSON.stringify({
              playabilityStatus: { status: 'OK' },
              streamingData: {
                adaptiveFormats: [
                  {
                    itag: 140,
                    url: 'https://example.com/short.m4a',
                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                    bitrate: 128000,
                    contentLength: String(1_500_000),
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        requestedRanges.push(init?.headers?.Range || '');
        return new Response(new Uint8Array(64), { status: 206 });
      };

      const shortRes = await resolveNativeAudioStream('short-vid-1', 'aac');
      assert.equal(shortRes.throttled, false);
      assert.equal(requestedRanges.includes('bytes=1572864-1572900'), false);
      assert.equal(requestedRanges[0], `bytes=${1_500_000 - 64}-${1_500_000 - 1}`);

      // 2. Large track (4 MiB) whose deep probe throws/times out: must NOT mark throttled
      globalThis.fetch = async (url) => {
        if (String(url).includes('/youtubei/v1/player')) {
          return new Response(
            JSON.stringify({
              playabilityStatus: { status: 'OK' },
              streamingData: {
                adaptiveFormats: [
                  {
                    itag: 140,
                    url: 'https://example.com/long.m4a',
                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                    bitrate: 128000,
                    contentLength: String(4_194_304),
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        throw new Error('Network timeout during range probe');
      };

      const timeoutRes = await resolveNativeAudioStream('timeout-vid-2', 'aac');
      assert.equal(timeoutRes.throttled, false);
    } finally {
      globalThis.fetch = origFetch;
      setMockWatchPageForTesting(null);
      setMockPlayerResponseForTesting(null);
    }
  });

  it('defaults allowMobileCompatFallback to false and guards mobile / explicit Audio stream from YouTube IFrame hijack', () => {
    const state = useUiStore.getState();
    assert.equal(state.allowMobileCompatFallback, false);
    state.setAllowMobileCompatFallback(true);
    assert.equal(useUiStore.getState().allowMobileCompatFallback, true);
    state.setAllowMobileCompatFallback(false);
    assert.equal(useUiStore.getState().allowMobileCompatFallback, false);

    const hostSrc = fs.readFileSync(path.join(SRC, 'components/AudioEngineHost.jsx'), 'utf8');
    assert.match(hostSrc, /isExplicitAudioStream = playbackEngine === 'Audio stream'/);
    assert.match(hostSrc, /blockCompatFallback = isExplicitAudioStream \|\| \(isMobile && !allowMobileCompatFallback\)/);
    assert.match(hostSrc, /Stream restricted for background play • Skipping to next/);

    const settingsSrc = fs.readFileSync(path.join(SRC, 'pages/SettingsView.jsx'), 'utf8');
    assert.match(settingsSrc, /Allow YouTube compatibility mode on mobile/);
  });

  it('brief <audio> stalled event that resumes via playing does NOT trigger handleStreamStall()', async () => {
    const player = new AudioElementPlayer();
    let stallCalls = 0;
    player.handleStreamStall = async () => {
      stallCalls++;
      return true;
    };
    player.currentVideoId = 'stall-test-vid';
    player.audio.src = 'https://example.com/ok.m4a';
    player.audio.paused = false;
    player.audio.currentTime = 12;

    // Fire stalled, then immediately resume via playing (within 3.5s)
    player.audio.dispatchEvent({ type: 'stalled' });
    assert.ok(player._stallTimer, 'stalled must schedule a deferred timer instead of calling handleStreamStall immediately');
    assert.equal(stallCalls, 0);

    player.audio.dispatchEvent({ type: 'playing' });
    assert.equal(player._stallTimer, null, 'playing must cancel pending stall timer');
    assert.equal(stallCalls, 0);

    player.destroy();
  });

  it('AudioElementPlayer attempts <audio> playback first on throttled stream when playbackEngine is Audio stream', async () => {
    const prevEngine = useUiStore.getState().playbackEngine;
    useUiStore.setState({ playbackEngine: 'Audio stream', allowMobileCompatFallback: false });
    apiClient.music.getStreamUrl = async (videoId) => ({
      url: `/api/yt/stream/${videoId}`,
      throttled: true,
      code: 'STREAM_LIMITED',
    });

    let fallbackEmitted = false;
    const player = new AudioElementPlayer({
      onUnrecoverable: () => {
        fallbackEmitted = true;
      },
    });

    try {
      await player.loadVideoById({ videoId: 'mobile-throttled-try', startSeconds: 0 });
      assert.equal(fallbackEmitted, false, 'Must attempt <audio> playback once before emitting fallback');
      assert.equal(player.audio.src, '/api/yt/stream/mobile-throttled-try');
      assert.equal(player.audio.paused, false);
    } finally {
      player.destroy();
      useUiStore.setState({ playbackEngine: prevEngine });
    }
  });
});
