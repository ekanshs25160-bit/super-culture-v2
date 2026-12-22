import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDownloadQueue } from '../utils/downloadQueue.js';
import { selectLruEvictions } from '../utils/indexedDbAudio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

describe('Two-Tier Offline Storage & Download Queue', () => {
  it('createDownloadQueue enforces concurrency = 2, tracks states, supports cancel and retryFailed', async () => {
    let active = 0;
    let maxObserved = 0;
    const resolvers = new Map();
    const failOnce = new Set(['t3']);

    const queue = createDownloadQueue({
      concurrency: 2,
      worker: (track, { videoId, reportProgress }) => {
        active += 1;
        maxObserved = Math.max(maxObserved, active);
        reportProgress(50);
        return new Promise((resolve, reject) => {
          resolvers.set(videoId, () => {
            active -= 1;
            if (failOnce.has(videoId)) {
              failOnce.delete(videoId);
              reject(new Error('network blip'));
            } else {
              resolve(true);
            }
          });
        });
      },
    });

    queue.enqueue([
      { videoId: 't1', title: 'Track 1' },
      { videoId: 't2', title: 'Track 2' },
      { videoId: 't3', title: 'Track 3' },
      { videoId: 't4', title: 'Track 4' },
    ]);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(maxObserved, 2);
    assert.equal(queue.getSnapshot().t1.status, 'downloading');
    assert.equal(queue.getSnapshot().t2.status, 'downloading');
    assert.equal(queue.getSnapshot().t3.status, 'queued');
    assert.equal(queue.getSnapshot().t4.status, 'queued');

    // Cancel queued track t4
    assert.equal(queue.cancel('t4'), true);
    assert.equal(queue.getSnapshot().t4, undefined);

    // Finish t1 -> starts t3
    resolvers.get('t1')();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().t1.status, 'completed');
    assert.equal(queue.getSnapshot().t3.status, 'downloading');

    // Finish t2 & fail t3
    resolvers.get('t2')();
    resolvers.get('t3')();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().t2.status, 'completed');
    assert.equal(queue.getSnapshot().t3.status, 'failed');

    // Retry failed -> t3 succeeds
    assert.equal(queue.retryFailed(), 1);
    await new Promise((r) => setTimeout(r, 10));
    resolvers.get('t3')();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.getSnapshot().t3.status, 'completed');
  });

  it('selectLruEvictions evicts oldest-accessed cache entries until within maxBytes', () => {
    const entries = [
      { videoId: 'old-1', size: 100, lastAccessedAt: 10 },
      { videoId: 'new-1', size: 100, lastAccessedAt: 30 },
      { videoId: 'mid-1', size: 100, lastAccessedAt: 20 },
    ];
    const evicted = selectLruEvictions(entries, 180);
    assert.deepEqual(evicted, ['old-1', 'mid-1']);
    assert.deepEqual(selectLruEvictions(entries, 500), []);
  });

  it('useLibraryStore no longer writes duplicate audio blobs to Cache API and supports True Offline Mode', () => {
    const storeSrc = fs.readFileSync(path.join(SRC_ROOT, 'store', 'useLibraryStore.js'), 'utf8');
    assert.doesNotMatch(storeSrc, /cache\.put\(`\/offline-audio\//);
    assert.match(storeSrc, /saveOfflineArtworkBlob/);
    assert.match(storeSrc, /fetchLyricsForCurrentTrack/);
    assert.match(storeSrc, /offlineModeEnabled/);

    const playerSrc = fs.readFileSync(path.join(SRC_ROOT, 'engine', 'AudioElementPlayer.js'), 'utf8');
    assert.match(playerSrc, /getStreamCacheBlob/);
    assert.match(playerSrc, /hasLocalDownload/);
    assert.match(playerSrc, /offlineModeEnabled/);
  });
});
