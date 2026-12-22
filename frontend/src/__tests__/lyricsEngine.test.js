import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLrc,
  parsePlainLyrics,
  getActiveLyricIndex,
  scoreLrcLibCandidate,
  sanitizeLyricsTitle,
  sanitizeLyricsArtist,
} from '../utils/lyricsParser.js';
import {
  getLyricsForTrack,
  saveLyricsOffset,
  clearLyricsMemoryCache,
} from '../services/lyricsService.js';

describe('Metrolist-Style Synced Lyrics Engine', () => {
  beforeEach(() => {
    clearLyricsMemoryCache();
  });

  it('parseLrc parses [mm:ss.xx], [mm:ss.xxx], multi-timestamp lines, metadata tags, and [offset:]', () => {
    const lrc = [
      '[ar:Seedhe Maut]',
      '[ti:Nanchaku]',
      '[offset:+500]',
      '[00:01.20] First line',
      '[00:10.500][01:02.00] Chorus hook',
      '[00:20.00]   ',
    ].join('\n');

    const parsed = parseLrc(lrc);
    assert.equal(parsed.synced, true);
    assert.equal(parsed.offsetMs, 500);
    assert.equal(parsed.lines.length, 3);
    assert.equal(parsed.lines[0].text, 'First line');
    assert.equal(parsed.lines[0].timeMs, 700); // 1200 - 500
    assert.equal(parsed.lines[1].text, 'Chorus hook');
    assert.equal(parsed.lines[1].timeMs, 10000); // 10500 - 500
    assert.equal(parsed.lines[2].text, 'Chorus hook');
    assert.equal(parsed.lines[2].timeMs, 61500); // 62000 - 500
  });

  it('parsePlainLyrics splits non-empty lines with null timestamps', () => {
    const res = parsePlainLyrics('Line one\n\n  Line two  \n');
    assert.equal(res.synced, false);
    assert.deepEqual(res.lines, [
      { timeMs: null, text: 'Line one' },
      { timeMs: null, text: 'Line two' },
    ]);
  });

  it('getActiveLyricIndex handles binary search with positive/negative offsets and seeks', () => {
    const lines = [
      { timeMs: 1000, text: 'A' },
      { timeMs: 5000, text: 'B' },
      { timeMs: 12000, text: 'C' },
      { timeMs: 25000, text: 'D' },
    ];

    assert.equal(getActiveLyricIndex(lines, 500, 0), -1);
    assert.equal(getActiveLyricIndex(lines, 1000, 0), 0);
    assert.equal(getActiveLyricIndex(lines, 4999, 0), 0);
    assert.equal(getActiveLyricIndex(lines, 5000, 0), 1);
    // Positive offset advances active line
    assert.equal(getActiveLyricIndex(lines, 4700, 400), 1);
    // Negative offset delays active line
    assert.equal(getActiveLyricIndex(lines, 5200, -400), 0);
    // Jump past end
    assert.equal(getActiveLyricIndex(lines, 30000, 0), 3);
  });

  it('scoreLrcLibCandidate prefers synced lyrics and matching duration (<= 4s diff)', () => {
    const syncedClose = {
      trackName: 'Nanchaku',
      artistName: 'Seedhe Maut',
      duration: 211,
      syncedLyrics: '[00:01.00] Hi',
      plainLyrics: 'Hi',
    };
    const plainExact = {
      trackName: 'Nanchaku',
      artistName: 'Seedhe Maut',
      duration: 210,
      syncedLyrics: null,
      plainLyrics: 'Hi',
    };
    const syncedWrongDur = {
      trackName: 'Nanchaku',
      artistName: 'Seedhe Maut',
      duration: 280,
      syncedLyrics: '[00:01.00] Hi',
      plainLyrics: 'Hi',
    };

    const meta = { title: 'Nanchaku', artist: 'Seedhe Maut', durationSec: 210 };
    assert.ok(scoreLrcLibCandidate(syncedClose, meta) > scoreLrcLibCandidate(plainExact, meta));
    assert.ok(scoreLrcLibCandidate(syncedClose, meta) > scoreLrcLibCandidate(syncedWrongDur, meta));
  });

  it('lyricsService caches hits locally and makes 0 network calls when offlineModeEnabled is true', async () => {
    let networkCalls = 0;
    const mockFetch = async () => {
      networkCalls += 1;
      return {
        synced: true,
        syncedLyrics: '[00:02.00] Hello world',
        plainLyrics: 'Hello world',
        instrumental: false,
        source: 'lrclib',
      };
    };

    // Uncached + offline mode -> 0 network calls
    const offlineMiss = await getLyricsForTrack(
      { videoId: 'offline-vid-1', title: 'Miss', artist: 'Artist' },
      { offlineModeEnabled: true, fetchWebLyrics: mockFetch }
    );
    assert.equal(networkCalls, 0);
    assert.equal(offlineMiss.source, 'offline_miss');

    // Online fetch populates cache
    const first = await getLyricsForTrack(
      { videoId: 'cached-vid-1', title: 'Hello', artist: 'World' },
      { offlineModeEnabled: false, fetchWebLyrics: mockFetch }
    );
    assert.equal(networkCalls, 1);
    assert.equal(first.synced, true);

    // Offset persists across cached reads
    const savedOffset = await saveLyricsOffset('cached-vid-1', 400);
    assert.equal(savedOffset, 400);

    // Offline read hits cache with 0 network calls
    const second = await getLyricsForTrack(
      { videoId: 'cached-vid-1', title: 'Hello', artist: 'World' },
      { offlineModeEnabled: true, fetchWebLyrics: mockFetch }
    );
    assert.equal(networkCalls, 1);
    assert.equal(second.cached, true);
    assert.equal(second.offsetMs, 400);
    assert.equal(second.syncedLyrics, '[00:02.00] Hello world');
  });

  it('sanitizeLyricsTitle and sanitizeLyricsArtist strip YouTube noise cleanly', () => {
    assert.equal(
      sanitizeLyricsTitle('Stronger (Official Music Video) [4K] feat. Daft Punk | Kanye Channel'),
      'Stronger'
    );
    assert.equal(
      sanitizeLyricsTitle('Kun Faya Kun (Full Song) - Official Video'),
      'Kun Faya Kun'
    );
    assert.equal(sanitizeLyricsArtist('Kanye West - Topic'), 'Kanye West');
    assert.equal(sanitizeLyricsArtist('A.R. Rahman, Javed Ali, Mohit Chauhan'), 'A.R. Rahman');
    assert.equal(sanitizeLyricsArtist('The Weeknd VEVO'), 'The Weeknd');
  });

  it('does not cache failed fetchWebLyrics rejections and invalidates legacy v1 poisoned misses', async () => {
    let calls = 0;
    const failingFetch = async () => {
      calls += 1;
      throw new Error('HTTP 404 Cannot GET /api/music/lyrics');
    };

    const failRes = await getLyricsForTrack(
      { videoId: 'err-vid-1', title: 'Track', artist: 'Artist' },
      { fetchWebLyrics: failingFetch }
    );
    assert.equal(failRes.failed, true);
    assert.equal(failRes.source, 'none');

    // Second call must retry network because failure was not cached
    const okRes = await getLyricsForTrack(
      { videoId: 'err-vid-1', title: 'Track', artist: 'Artist' },
      {
        fetchWebLyrics: async () => {
          calls += 1;
          return { synced: false, plainLyrics: 'Recovered line', source: 'ytmusic' };
        },
      }
    );
    assert.equal(calls, 2);
    assert.equal(okRes.plainLyrics, 'Recovered line');
    assert.equal(okRes.cached, false);

    // Simulate legacy v1 poisoned `{ source: 'none' }` record without schemaVersion: 2 in IndexedDB
    const origIdb = globalThis.indexedDB;
    const now = 1_700_000_000_000;
    const poisoned = {
      videoId: 'legacy-miss-1',
      synced: false,
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: false,
      source: 'none',
      offsetMs: 0,
      cachedAt: now - 1000,
    };
    const fakeStore = {
      get: () => {
        const req = { result: poisoned, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put: (rec) => {
        const req = { result: rec.videoId, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      transaction: () => ({ objectStore: () => fakeStore }),
    };
    globalThis.indexedDB = {
      open: () => {
        const req = { result: fakeDb, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.({ target: { result: fakeDb } }));
        return req;
      },
    };

    try {
      // Fresh instance of cached module via fresh videoId: readCacheRecord checks memory then IDB
      let refreshed = false;
      const res = await getLyricsForTrack(
        { videoId: 'legacy-miss-1', title: 'Track', artist: 'Artist' },
        {
          nowFn: () => now,
          fetchWebLyrics: async () => {
            refreshed = true;
            return { synced: false, plainLyrics: 'Fresh lyrics', source: 'ytmusic' };
          },
        }
      );
      assert.equal(res.cached, false);
      assert.equal(refreshed || res.plainLyrics === 'Fresh lyrics', true);
    } finally {
      globalThis.indexedDB = origIdb;
    }
  });

  it('native 3-step LRCLIB fallback cascades /api/get 404 -> /api/search hit and network error -> YT Music', async () => {
    const requestedUrls = [];
    const res1 = await getLyricsForTrack(
      { videoId: 'nat-1', title: 'Stronger (Official Video)', artist: 'Kanye West - Topic', duration: 313 },
      {
        isNative: true,
        httpGet: async (url) => {
          requestedUrls.push(url);
          if (url.includes('/api/get?')) return { status: 404, data: null };
          if (url.includes('/api/search?track_name=')) {
            return {
              status: 200,
              data: [
                {
                  trackName: 'Stronger',
                  artistName: 'Kanye West',
                  duration: 312,
                  syncedLyrics: '[00:01.00] Work it',
                  plainLyrics: 'Work it',
                },
              ],
            };
          }
          return { status: 404, data: [] };
        },
        fetchNativeYtLyrics: async () => ({ plainLyrics: 'Should not hit YT', source: 'ytmusic' }),
      }
    );
    assert.equal(res1.synced, true);
    assert.equal(res1.source, 'lrclib');
    assert.ok(requestedUrls[0].includes('/api/get?'));
    assert.ok(requestedUrls[1].includes('/api/search?track_name=Stronger'));

    // Network error trips circuit breaker and falls back to YT Music cleanly
    const res2 = await getLyricsForTrack(
      { videoId: 'nat-2', title: 'Kun Faya Kun', artist: 'A.R. Rahman', duration: 471 },
      {
        isNative: true,
        httpGet: async () => {
          throw new Error('ETIMEDOUT');
        },
        fetchNativeYtLyrics: async (vid, meta) => {
          assert.equal(vid, 'nat-2');
          assert.equal(meta.title, 'Kun Faya Kun');
          return { plainLyrics: 'Kun Faya Kun line', source: 'ytmusic' };
        },
      }
    );
    assert.equal(res2.source, 'ytmusic');
    assert.equal(res2.plainLyrics, 'Kun Faya Kun line');
  });
});
