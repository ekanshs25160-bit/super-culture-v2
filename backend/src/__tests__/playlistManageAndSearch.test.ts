import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../index.js';
import { env } from '../config/env.js';
import { ytService } from '../services/ytService.js';
import { cacheService } from '../services/cacheService.js';

describe('Playlist Management & Search Suggestions Suite', () => {
  const originalGetClient = (ytService as any).getClient.bind(ytService);
  const originalPasscode = env.appPasscode;
  const guestId = `test-manage-${Date.now()}`;

  beforeEach(() => {
    env.appPasscode = '';
    cacheService.clear();
  });

  after(() => {
    (ytService as any).getClient = originalGetClient;
    env.appPasscode = originalPasscode;
    cacheService.clear();
    setTimeout(() => process.exit(0), 100);
  });

  it('PATCH /api/library/playlists/:playlistId persists rename and description in SQLite', async () => {
    const createRes = await request(app)
      .post('/api/library/playlists')
      .set('x-guest-id', guestId)
      .send({ name: 'Original Name', description: 'Original Desc' });

    assert.equal(createRes.status, 201);
    const playlistId = createRes.body.playlist.id;
    assert.ok(playlistId);

    const patchRes = await request(app)
      .patch(`/api/library/playlists/${playlistId}`)
      .set('x-guest-id', guestId)
      .send({ name: '  Updated Mix  ', description: 'Fresh late night cuts' });

    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.status, 'success');
    assert.equal(patchRes.body.playlist.name, 'Updated Mix');
    assert.equal(patchRes.body.playlist.description, 'Fresh late night cuts');

    const overviewRes = await request(app)
      .get('/api/library/overview')
      .set('x-guest-id', guestId);
    assert.equal(overviewRes.status, 200);
    const found = overviewRes.body.playlists.find((p: any) => p.id === playlistId);
    assert.ok(found);
    assert.equal(found.name, 'Updated Mix');
    assert.equal(found.description, 'Fresh late night cuts');

    // Ownership check: another guest gets 404
    const wrongOwner = await request(app)
      .patch(`/api/library/playlists/${playlistId}`)
      .set('x-guest-id', 'other-guest-id')
      .send({ name: 'Hijacked' });
    assert.equal(wrongOwner.status, 404);
  });

  it('PUT /api/library/playlists/:playlistId/tracks/reorder persists track order in SQLite', async () => {
    const createRes = await request(app)
      .post('/api/library/playlists')
      .set('x-guest-id', guestId)
      .send({ name: 'Reorder Test' });
    assert.equal(createRes.status, 201);
    const playlistId = createRes.body.playlist.id;

    const addRes = await request(app)
      .post(`/api/library/playlists/${playlistId}/tracks/batch`)
      .set('x-guest-id', guestId)
      .send({
        tracks: [
          { videoId: 'vid-1', title: 'Track One', artist: 'Artist A' },
          { videoId: 'vid-2', title: 'Track Two', artist: 'Artist B' },
          { videoId: 'vid-3', title: 'Track Three', artist: 'Artist C' },
        ],
      });
    assert.equal(addRes.status, 200);

    const reorderRes = await request(app)
      .put(`/api/library/playlists/${playlistId}/tracks/reorder`)
      .set('x-guest-id', guestId)
      .send({ videoIds: ['vid-3', 'vid-1', 'vid-2'] });

    assert.equal(reorderRes.status, 200);
    assert.equal(reorderRes.body.status, 'success');
    assert.equal(reorderRes.body.count, 3);

    const overviewRes = await request(app)
      .get('/api/library/overview')
      .set('x-guest-id', guestId);
    const found = overviewRes.body.playlists.find((p: any) => p.id === playlistId);
    assert.deepEqual(
      found.tracks.map((t: any) => t.videoId),
      ['vid-3', 'vid-1', 'vid-2']
    );
  });

  it('GET /api/music/suggestions returns clean deduplicated strings and handles empty queries', async () => {
    const emptyRes = await request(app).get('/api/music/suggestions?q=');
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.body.suggestions, []);

    (ytService as any).getClient = async () => ({
      music: {
        getSearchSuggestions: async (q: string) => {
          assert.equal(q, 'seedhe');
          return [
            {
              contents: [
                { suggestion: { text: 'Seedhe Maut' } },
                { suggestion: { text: 'seedhe maut' } },
                { suggestion: { text: 'Seedhe Maut Nanchaku' } },
                { suggestion: { text: 'Seedhe Maut Lukka Chuppi' } },
              ],
            },
          ];
        },
      },
    });

    const res = await request(app).get('/api/music/suggestions?q=seedhe');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.suggestions, [
      'Seedhe Maut',
      'Seedhe Maut Nanchaku',
      'Seedhe Maut Lukka Chuppi',
    ]);
  });
});
