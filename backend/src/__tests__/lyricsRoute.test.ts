import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import axios from 'axios';
import { app } from '../index.js';
import { env } from '../config/env.js';
import { ytService } from '../services/ytService.js';
import { cacheService } from '../services/cacheService.js';
import { resetLrclibCircuit } from '../services/lyricsResolver.js';

describe('Lyrics Route Suite (GET /api/music/lyrics)', () => {
  const originalGetClient = (ytService as any).getClient.bind(ytService);
  const originalAxiosGet = axios.get;
  const originalPasscode = env.appPasscode;

  beforeEach(() => {
    env.appPasscode = '';
    cacheService.clear();
    resetLrclibCircuit();
  });

  after(() => {
    (ytService as any).getClient = originalGetClient;
    axios.get = originalAxiosGet;
    env.appPasscode = originalPasscode;
    cacheService.clear();
    resetLrclibCircuit();
    setTimeout(() => process.exit(0), 100);
  });

  it('prefers LRCLIB synced lyrics when available', async () => {
    axios.get = (async () => ({
      status: 200,
      data: {
        syncedLyrics: '[00:01.00] Hello LRCLIB',
        plainLyrics: 'Hello LRCLIB',
        instrumental: false,
      },
    })) as any;

    const res = await request(app).get(
      '/api/music/lyrics?videoId=vid-sync-1&title=Hello&artist=Artist'
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.synced, true);
    assert.equal(res.body.source, 'lrclib');
    assert.equal(res.body.syncedLyrics, '[00:01.00] Hello LRCLIB');
  });

  it('falls back to ytService.getLyrics() when LRCLIB returns 404', async () => {
    axios.get = (async () => ({ status: 404, data: null })) as any;
    (ytService as any).getClient = async () => ({
      music: {
        getLyrics: async () => ({
          description: { text: 'YouTube Music fallback lyric line' },
        }),
      },
    });

    const res = await request(app).get(
      '/api/music/lyrics?videoId=vid-yt-1&title=Unknown&artist=Nobody'
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.synced, false);
    assert.equal(res.body.source, 'ytmusic');
    assert.equal(res.body.plainLyrics, 'YouTube Music fallback lyric line');
  });

  it('respects LRCLIB instrumental: true without calling YouTube Music fallback', async () => {
    let ytCalled = false;
    axios.get = (async () => ({
      status: 200,
      data: { instrumental: true, syncedLyrics: null, plainLyrics: null },
    })) as any;
    (ytService as any).getClient = async () => ({
      music: {
        getLyrics: async () => {
          ytCalled = true;
          return { description: { text: 'Should not be used' } };
        },
      },
    });

    const res = await request(app).get(
      '/api/music/lyrics?videoId=vid-inst-1&title=Xtal&artist=Aphex%20Twin'
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.instrumental, true);
    assert.equal(res.body.source, 'lrclib');
    assert.equal(ytCalled, false);
  });

  it('sanitizes YouTube noise from title/artist and cascades /api/get 404 -> /api/search hit', async () => {
    const calls: Array<{ url: string; params: any }> = [];
    axios.get = (async (url: string, cfg: any) => {
      calls.push({ url, params: cfg?.params });
      if (url.endsWith('/api/get')) {
        return { status: 404, data: null };
      }
      return {
        status: 200,
        data: [
          {
            trackName: 'Stronger',
            artistName: 'Kanye West',
            duration: 312,
            syncedLyrics: '[00:01.00] Work it make it do it',
            plainLyrics: 'Work it make it do it',
          },
        ],
      };
    }) as any;

    const res = await request(app).get(
      '/api/music/lyrics?videoId=vid-noisy-1&title=Stronger%20(Official%20Video)%20feat.%20Daft%20Punk&artist=Kanye%20West%20-%20Topic&duration=313'
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.synced, true);
    assert.equal(res.body.source, 'lrclib');
    assert.equal(calls[0].params.track_name, 'Stronger');
    assert.equal(calls[0].params.artist_name, 'Kanye West');
    assert.ok(calls.some((c) => c.url.endsWith('/api/search')));
  });

  it('does not cache transient provider errors and falls back to ytService.getLyrics on LRCLIB timeout', async () => {
    let ytCalls = 0;
    axios.get = (async () => {
      throw new Error('connect ETIMEDOUT lrclib.net');
    }) as any;
    (ytService as any).getClient = async () => ({
      music: {
        getLyrics: async () => {
          ytCalls += 1;
          return { description: { runs: [{ text: 'Fallback line 1\n' }, { text: 'Fallback line 2' }] } };
        },
      },
    });

    const hitRes = await request(app).get(
      '/api/music/lyrics?videoId=vid-timeout-hit&title=Song&artist=Artist'
    );
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.body.source, 'ytmusic');
    assert.equal(hitRes.body.lineCount, 2);
    assert.equal(ytCalls, 1);

    // When both LRCLIB errors and YT Music returns null, result MUST NOT be cached
    cacheService.clear();
    resetLrclibCircuit();
    (ytService as any).getClient = async () => ({
      music: { getLyrics: async () => null },
    });

    const miss1 = await request(app).get(
      '/api/music/lyrics?videoId=vid-timeout-miss&title=Song&artist=Artist'
    );
    assert.equal(miss1.status, 200);
    assert.equal(miss1.body.source, 'none');
    assert.equal(miss1.headers['x-cache'], 'MISS');

    const miss2 = await request(app).get(
      '/api/music/lyrics?videoId=vid-timeout-miss&title=Song&artist=Artist'
    );
    assert.equal(miss2.headers['x-cache'], 'MISS');
  });
});
