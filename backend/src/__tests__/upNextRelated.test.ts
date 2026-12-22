import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import axios from 'axios';
import { app } from '../index.js';
import { env } from '../config/env.js';
import { ytService } from '../services/ytService.js';
import { cacheService } from '../services/cacheService.js';

describe('Backend UpNext Related + Tags Rate Limiter Suite', () => {
  const originalGetClient = (ytService as any).getClient.bind(ytService);
  const originalPasscode = env.appPasscode;
  const originalAxiosGet = axios.get;

  beforeEach(() => {
    env.appPasscode = '';
    cacheService.clear();
  });

  after(() => {
    (ytService as any).getClient = originalGetClient;
    env.appPasscode = originalPasscode;
    axios.get = originalAxiosGet;
    cacheService.clear();
    setTimeout(() => process.exit(0), 100);
  });

  it('prefers client.music.getRelated() ("You might also like") songs, joins multi-artists, and deduplicates videoId', async () => {
    let getUpNextCalled = false;

    (ytService as any).getClient = async () => ({
      music: {
        getRelated: async (vid: string) => {
          assert.equal(vid, 'seed-123');
          return {
            contents: [
              {
                header: { title: { text: 'You might also like' } },
                contents: [
                  // Duplicate of seed -> skipped
                  {
                    type: 'MusicResponsiveListItem',
                    id: 'seed-123',
                    title: { text: 'Nanchaku' },
                    artists: [{ name: 'Seedhe Maut' }],
                  },
                  {
                    type: 'MusicResponsiveListItem',
                    id: 'rel-a',
                    title: { text: 'TRAP PRAA' },
                    artists: [{ name: 'Raftaar' }, { name: 'Prabh Deep' }],
                    thumbnail: {
                      contents: [{ url: 'https://yt3.googleusercontent.com/abc=w120-h120' }],
                    },
                  },
                  // Duplicate of rel-a -> skipped
                  {
                    type: 'MusicResponsiveListItem',
                    id: 'rel-a',
                    title: { text: 'TRAP PRAA Dup' },
                    artists: [{ name: 'Raftaar' }],
                  },
                  {
                    type: 'MusicResponsiveListItem',
                    id: 'rel-b',
                    title: { text: 'Gojira' },
                    artists: [{ name: 'Ikka' }],
                    thumbnail: [{ url: 'https://yt3.googleusercontent.com/def=w120-h120' }],
                  },
                ],
              },
            ],
          };
        },
        getUpNext: async () => {
          getUpNextCalled = true;
          return { contents: [] };
        },
      },
    });

    const tracks = await ytService.getUpNext('seed-123');
    assert.equal(getUpNextCalled, false, 'Should not call fallback getUpNext when getRelated returns songs');
    assert.deepEqual(
      tracks.map((t) => t.videoId),
      ['rel-a', 'rel-b']
    );
    assert.equal(tracks[0].artist, 'Raftaar, Prabh Deep');
    assert.ok(tracks[0].thumbnailUrl.includes('=w544-h544'));
  });

  it('falls back to client.music.getUpNext() parsing youtubei.js v18 video_id + thumbnail when getRelated is empty or throws', async () => {
    (ytService as any).getClient = async () => ({
      music: {
        getRelated: async () => {
          throw new Error('related endpoint unavailable');
        },
        getUpNext: async (vid: string) => {
          assert.equal(vid, 'seed-456');
          return {
            contents: [
              // Seed video_id -> skipped
              {
                type: 'PlaylistPanelVideo',
                video_id: 'seed-456',
                title: { text: 'Seed Track' },
                author: 'Seedhe Maut',
              },
              {
                type: 'PlaylistPanelVideo',
                video_id: 'panel-1',
                title: { text: 'Asal G' },
                artists: [{ name: 'Seedhe Maut' }, { name: 'Faris Shafi' }],
                duration: { seconds: 214, text: '3:34' },
                thumbnail: [{ url: 'https://yt3.googleusercontent.com/panel1=w120-h120' }],
              },
              // Duplicate video_id -> skipped
              {
                type: 'PlaylistPanelVideo',
                video_id: 'panel-1',
                title: { text: 'Asal G Dup' },
                author: 'Seedhe Maut',
              },
              // Author fallback when artists array is absent
              {
                type: 'PlaylistPanelVideo',
                video_id: 'panel-2',
                title: { text: 'No Cap' },
                author: 'KR$NA',
                duration: { seconds: 198, text: '3:18' },
                thumbnail: [{ url: 'https://yt3.googleusercontent.com/panel2=w120-h120' }],
              },
            ],
          };
        },
      },
    });

    const tracks = await ytService.getUpNext('seed-456');
    assert.deepEqual(
      tracks.map((t) => t.videoId),
      ['panel-1', 'panel-2']
    );
    assert.equal(tracks[0].artist, 'Seedhe Maut, Faris Shafi');
    assert.equal(tracks[0].duration, 214);
    assert.equal(tracks[1].artist, 'KR$NA');
    assert.ok(tracks[0].thumbnailUrl.includes('=w544-h544'));
  });

  it('enforces tagsRateLimiter (30 req/min) on GET /api/music/tags returning HTTP 429 on burst', async () => {
    axios.get = (async () => ({
      status: 200,
      data: { recordings: [{ tags: [{ name: 'chill', count: 3 }] }] },
    })) as any;

    let lastStatus = 200;
    let lastBody: any = null;
    for (let i = 0; i < 31; i++) {
      const res = await request(app)
        .get('/api/music/tags?title=Cold%20Mess&artist=Prateek%20Kuhad')
        .set('X-Forwarded-For', '203.0.113.77');
      lastStatus = res.status;
      lastBody = res.body;
    }

    assert.equal(lastStatus, 429);
    assert.deepEqual(lastBody?.tags, []);
  });
});
