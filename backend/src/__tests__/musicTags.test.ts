import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import axios from 'axios';
import { app } from '../index.js';
import { env } from '../config/env.js';
import { cacheService } from '../services/cacheService.js';

describe('MusicBrainz Tag Passthrough Suite (GET /api/music/tags)', () => {
  const originalPasscode = env.appPasscode;
  const originalAxiosGet = axios.get;

  before(() => {
    env.appPasscode = '';
  });

  beforeEach(() => {
    cacheService.clear();
  });

  after(() => {
    env.appPasscode = originalPasscode;
    axios.get = originalAxiosGet;
    cacheService.clear();
    setTimeout(() => process.exit(0), 100);
  });

  it('rejects missing title query parameter with HTTP 400', async () => {
    const res = await request(app).get('/api/music/tags?artist=Seedhe%20Maut');
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.tags, []);
  });

  it('queries MusicBrainz with contactable User-Agent, extracts normalized tags, and caches repeated hits', async () => {
    let upstreamCalls = 0;
    let capturedHeaders: Record<string, string> = {};

    axios.get = (async (_url: string, config: any) => {
      upstreamCalls += 1;
      capturedHeaders = config?.headers || {};
      return {
        status: 200,
        data: {
          recordings: [
            {
              tags: [
                { name: 'Acoustic', count: 5 },
                { name: 'Chill', count: 3 },
              ],
              genres: [{ name: 'Indie Pop', count: 2 }],
            },
          ],
        },
      };
    }) as any;

    const res1 = await request(app).get(
      '/api/music/tags?title=Khoj&artist=When%20Chai%20Met%20Toast'
    );
    assert.equal(res1.status, 200);
    assert.equal(res1.headers['x-cache'], 'MISS');
    assert.deepEqual(res1.body.tags, ['acoustic', 'chill', 'indie pop']);
    assert.ok(
      capturedHeaders['User-Agent']?.includes('SuperCulture/') &&
        capturedHeaders['User-Agent']?.includes('github.com/ekanshs25160-bit/super-culture-v2'),
      'Must send contactable MusicBrainz User-Agent header'
    );
    assert.equal(upstreamCalls, 1);

    // Second request hits 24h backend cache without calling MusicBrainz
    const res2 = await request(app).get(
      '/api/music/tags?title=Khoj&artist=When%20Chai%20Met%20Toast'
    );
    assert.equal(res2.status, 200);
    assert.equal(res2.headers['x-cache'], 'HIT');
    assert.deepEqual(res2.body.tags, ['acoustic', 'chill', 'indie pop']);
    assert.equal(upstreamCalls, 1);
  });

  it('forwards HTTP 503 cleanly when MusicBrainz rate-limits', async () => {
    axios.get = (async () => ({
      status: 503,
      data: { error: 'Rate limit exceeded' },
    })) as any;

    const res = await request(app).get(
      '/api/music/tags?title=Nanchaku&artist=Seedhe%20Maut'
    );
    assert.equal(res.status, 503);
    assert.deepEqual(res.body.tags, []);
  });
});
