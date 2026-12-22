import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  shuffleTracksWithArtistSpacing,
  interleaveMagicShuffleTracks,
  stripMagicShuffleTracks,
} from '../engine/shuffle.js';
import playbackPersistence from '../services/playbackPersistence.js';
import { useLibraryStore } from '../store/useLibraryStore.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

describe('Shuffle, Magic Shuffle & Playlist Management', () => {
  beforeEach(() => {
    globalThis.localStorage = createMemoryStorage();
  });

  it('shuffleTracksWithArtistSpacing keeps anchor at index 0 and avoids back-to-back artists', () => {
    const tracks = [
      { videoId: 'a1', title: 'Song A1', artist: 'Artist A' },
      { videoId: 'a2', title: 'Song A2', artist: 'Artist A' },
      { videoId: 'a3', title: 'Song A3', artist: 'Artist A' },
      { videoId: 'b1', title: 'Song B1', artist: 'Artist B' },
      { videoId: 'c1', title: 'Song C1', artist: 'Artist C' },
      { videoId: 'd1', title: 'Song D1', artist: 'Artist D' },
    ];

    // Deterministic RNG that would otherwise leave Artist A clumped near the front
    let seq = 0;
    const rng = () => {
      seq = (seq + 0.37) % 1;
      return seq;
    };

    const result = shuffleTracksWithArtistSpacing(tracks, {
      anchorTrack: tracks[0],
      rng,
    });

    assert.equal(result.length, tracks.length);
    assert.equal(result[0].videoId, 'a1');

    // Count consecutive same-artist pairs
    let clumps = 0;
    for (let i = 1; i < result.length; i += 1) {
      if (result[i].artist === result[i - 1].artist) clumps += 1;
    }
    assert.equal(clumps, 0, `Expected 0 back-to-back same-artist clumps, got ${clumps}`);
  });

  it('interleaveMagicShuffleTracks injects 1 unique discovery every 5 songs and stripMagicShuffleTracks restores originals', () => {
    const baseQueue = Array.from({ length: 12 }, (_, idx) => ({
      videoId: `base-${idx + 1}`,
      title: `Track ${idx + 1}`,
      artist: `Artist ${idx + 1}`,
    }));

    const discoveryPool = [
      // Duplicate of base-3 -> must be skipped
      { videoId: 'base-3', title: 'Track 3', artist: 'Artist 3' },
      // Canonical duplicate of base-5 -> must be skipped
      { videoId: 'dup-vid', title: 'Track 5 (Official Audio)', artist: 'Artist 5 - Topic' },
      { videoId: 'disc-1', title: 'Discovery 1', artist: 'New Artist 1' },
      { videoId: 'disc-2', title: 'Discovery 2', artist: 'New Artist 2' },
      // Duplicate inside discovery pool -> must be skipped
      { videoId: 'disc-2', title: 'Discovery 2', artist: 'New Artist 2' },
      { videoId: 'disc-3', title: 'Discovery 3', artist: 'New Artist 3' },
    ];

    const interleaved = interleaveMagicShuffleTracks(baseQueue, discoveryPool, {
      interval: 5,
      startIndex: 0,
    });

    // 12 regular tracks -> 2 insertions (after 5th and 10th regular tracks: indices 5 and 11)
    assert.equal(interleaved.length, 14);
    assert.equal(interleaved[5].videoId, 'disc-1');
    assert.equal(interleaved[5]._isMagicShuffle, true);
    assert.equal(interleaved[5]._recOrigin, 'magic_shuffle');
    assert.equal(interleaved[11].videoId, 'disc-2');
    assert.equal(interleaved[11]._isMagicShuffle, true);

    const stripped = stripMagicShuffleTracks(interleaved);
    assert.deepEqual(
      stripped.map((t) => t.videoId),
      baseQueue.map((t) => t.videoId)
    );
  });

  it('playbackPersistence persists and reloads originalQueue stripped of _isMagicShuffle items', () => {
    const base = [
      { videoId: 'v1', title: 'One', artist: 'A' },
      { videoId: 'v2', title: 'Two', artist: 'B' },
    ];
    const magicQueue = [
      base[0],
      { videoId: 'm1', title: 'Magic', artist: 'C', _isMagicShuffle: true, _recOrigin: 'magic_shuffle' },
      base[1],
    ];

    playbackPersistence.save({
      currentTrack: base[0],
      queue: magicQueue,
      originalQueue: magicQueue,
      isShuffle: true,
      isMagicShuffle: true,
    });

    const loaded = playbackPersistence.load();
    assert.equal(loaded.isShuffle, true);
    assert.equal(loaded.isMagicShuffle, true);
    assert.equal(loaded.queue.length, 3);
    assert.deepEqual(
      loaded.originalQueue.map((t) => t.videoId),
      ['v1', 'v2']
    );
  });

  it('deduplicatePlaylist and reorderPlaylistTracks update store cleanly', async () => {
    const playlistId = 'temp-playlist-test-1';
    useLibraryStore.setState({
      playlists: [
        {
          id: playlistId,
          name: 'My Test Mix',
          tracks: [
            { videoId: 't1', id: 't1', title: 'Nanchaku', artist: 'Seedhe Maut' },
            { videoId: 't1', id: 't1', title: 'Nanchaku', artist: 'Seedhe Maut' },
            { videoId: 't2', id: 't2', title: 'Nanchaku (Official Audio)', artist: 'Seedhe Maut - Topic' },
            { videoId: 't3', id: 't3', title: 'Khatta Flow', artist: 'Seedhe Maut' },
            { videoId: 't4', id: 't4', title: 'No Cap', artist: 'KR$NA' },
          ],
        },
      ],
    });

    const dedupeRes = await useLibraryStore.getState().deduplicatePlaylist(playlistId);
    assert.equal(dedupeRes.removedCount, 2);

    let updated = useLibraryStore.getState().playlists.find((p) => p.id === playlistId);
    assert.deepEqual(
      updated.tracks.map((t) => t.videoId),
      ['t1', 't3', 't4']
    );

    const reordered = await useLibraryStore.getState().reorderPlaylistTracks(playlistId, 2, 0);
    assert.equal(reordered, true);
    updated = useLibraryStore.getState().playlists.find((p) => p.id === playlistId);
    assert.deepEqual(
      updated.tracks.map((t) => t.videoId),
      ['t4', 't1', 't3']
    );
  });
});
