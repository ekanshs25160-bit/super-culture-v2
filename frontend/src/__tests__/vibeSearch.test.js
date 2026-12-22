import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  dedupeAndRankSearchTracks,
  detectTopResult,
  rankSimilarSearchTracks,
  searchLocalLibrary,
} from '../recommendation/searchRanking.js';
import { getSearchSuggestions } from '../services/nativeYtClient.js';

describe('Vibe-Matching Search Engine', () => {
  it('dedupeAndRankSearchTracks merges Official Video + Topic Audio duplicates and puts exact title match first', () => {
    const rawTracks = [
      { videoId: 'v-remix', title: 'Nanchaku (Slowed + Reverb)', artist: 'DJ Random' },
      { videoId: 'v-official', title: 'Nanchaku (Official Music Video)', artist: 'Seedhe Maut' },
      { videoId: 'v-topic', title: 'Nanchaku', artist: 'Seedhe Maut - Topic' },
      { videoId: 'v-other', title: 'Lukka Chuppi', artist: 'Seedhe Maut' },
    ];

    const ranked = dedupeAndRankSearchTracks(rawTracks, 'Nanchaku');
    // Official video & Topic audio share songKey `seedhe maut::nanchaku` -> merged preferring `- Topic`
    assert.equal(ranked[0].videoId, 'v-topic');
    assert.equal(
      ranked.some((t) => t.videoId === 'v-official'),
      false,
      'Expected duplicate Official Video to be merged with Topic upload'
    );
    assert.ok(ranked.findIndex((t) => t.videoId === 'v-remix') > 0);
  });

  it('detectTopResult returns artist on exact artist query and track on song title query', () => {
    const tracks = [
      { videoId: 'v1', title: 'Nanchaku', artist: 'Seedhe Maut', canonicalTitle: 'nanchaku' },
    ];
    const artists = [{ id: 'sm', name: 'Seedhe Maut' }];

    const artistHit = detectTopResult({ query: 'Seedhe Maut', tracks, artists });
    assert.equal(artistHit.type, 'artist');
    assert.equal(artistHit.item.name, 'Seedhe Maut');

    const trackHit = detectTopResult({ query: 'Nanchaku', tracks, artists });
    assert.equal(trackHit.type, 'track');
    assert.equal(trackHit.item.videoId, 'v1');
  });

  it('rankSimilarSearchTracks strips non-songs/searched track and ranks acoustically similar candidates above mismatches', () => {
    const anchor = {
      videoId: 'anchor-1',
      title: 'Calm Track',
      artist: 'Prateek Kuhad',
      songKey: 'prateek kuhad::calm track',
      canonicalArtist: 'prateek kuhad',
    };

    const related = [
      // Anchor itself -> excluded
      { videoId: 'anchor-1', title: 'Calm Track', artist: 'Prateek Kuhad', duration: 210 },
      // Non-song mix -> filtered out
      { videoId: 'mix-1', title: '1 Hour Non-Stop Lo-Fi Study Playlist', artist: 'Mixes', duration: 3600 },
      // High-energy mismatch (even though listed first by YouTube!)
      { videoId: 'loud-1', title: 'Heavy Trap Banger', artist: 'Trap Artist', duration: 195 },
      // Acoustically similar acoustic ballad
      { videoId: 'calm-2', title: 'Cold Mess', artist: 'Indie Artist', duration: 220 },
    ];

    const trackFeaturesMap = new Map([
      [
        'prateek kuhad::calm track',
        {
          features: { energy: 0.25, acousticness: 0.85, valence: 0.35, danceability: 0.4, tempoNorm: 0.25 },
          genres: ['indian indie', 'acoustic'],
        },
      ],
      [
        'trap artist::heavy trap banger',
        {
          features: { energy: 0.95, acousticness: 0.03, valence: 0.8, danceability: 0.9, tempoNorm: 0.85 },
          genres: ['trap', 'edm'],
        },
      ],
      [
        'indie artist::cold mess',
        {
          features: { energy: 0.28, acousticness: 0.82, valence: 0.38, danceability: 0.42, tempoNorm: 0.28 },
          genres: ['indian indie', 'acoustic'],
        },
      ],
    ]);

    const ranked = rankSimilarSearchTracks({
      anchorTrack: anchor,
      relatedTracks: related,
      trackFeaturesMap,
      limit: 10,
    });

    assert.deepEqual(
      ranked.map((t) => t.videoId),
      ['calm-2', 'loud-1']
    );
    assert.ok(ranked[0].vibeSimilarity > ranked[1].vibeSimilarity);
  });

  it('searchLocalLibrary finds liked songs, playlists, and downloaded tracks offline', () => {
    const res = searchLocalLibrary({
      query: 'late night',
      likedSongs: [
        { videoId: 'l1', title: 'Late Night Talking', artist: 'Harry Styles' },
        { videoId: 'l2', title: 'Daylight', artist: 'Joji' },
      ],
      playlists: [
        { id: 'p1', name: 'Late Night Drives', tracks: [] },
        { id: 'p2', name: 'Gym Hits', tracks: [] },
      ],
      downloadedTracks: [
        { videoId: 'd1', title: 'Nightcall', artist: 'Late Runner' },
      ],
    });

    assert.equal(res.likedSongs.length, 1);
    assert.equal(res.likedSongs[0].videoId, 'l1');
    assert.equal(res.playlists.length, 1);
    assert.equal(res.playlists[0].id, 'p1');
    assert.equal(res.downloadedTracks.length, 1);
    assert.equal(res.downloadedTracks[0].videoId, 'd1');
    assert.equal(res.totalCount, 3);
  });

  it('nativeYtClient.getSearchSuggestions parses YouTube Music suggestion payloads cleanly', async () => {
    const origFetch = globalThis.fetch;
    const payload = {
      contents: [
        {
          searchSuggestionsSectionRenderer: {
            contents: [
              { searchSuggestionRenderer: { suggestion: { runs: [{ text: 'seedhe ' }, { text: 'maut' }] } } },
              { searchSuggestionRenderer: { suggestion: { runs: [{ text: 'Seedhe Maut' }] } } },
              { searchSuggestionRenderer: { suggestion: { runs: [{ text: 'seedhe maut nanchaku' }] } } },
            ],
          },
        },
      ],
    };
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { entries: () => [] },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });

    try {
      const res = await getSearchSuggestions('seedhe');
      assert.deepEqual(res.suggestions, ['seedhe maut', 'seedhe maut nanchaku']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
