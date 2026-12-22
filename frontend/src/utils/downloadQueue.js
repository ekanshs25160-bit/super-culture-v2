/**
 * Pure, framework-agnostic Download Queue Manager.
 * Zero React, DOM, localStorage, Capacitor, or Node built-in imports.
 *
 * Enforces bounded concurrency (default = 2), explicit per-track lifecycle states
 * (`queued | downloading | completed | failed`), progress updates, cancel, and retry failed.
 */

export function createDownloadQueue({
  concurrency = 2,
  worker,
  onCancel,
  onUpdate,
} = {}) {
  const maxConcurrency = Math.max(1, Math.floor(Number(concurrency) || 2));
  const items = new Map(); // videoId -> { videoId, track, status, progress, error }
  const pendingOrder = [];
  let activeCount = 0;

  const notify = () => {
    if (typeof onUpdate === 'function') {
      const snapshot = {};
      for (const [id, entry] of items.entries()) {
        snapshot[id] = {
          videoId: entry.videoId,
          title: entry.track?.title || '',
          artist: entry.track?.artist || '',
          status: entry.status,
          progress: entry.progress,
          error: entry.error || null,
        };
      }
      onUpdate(snapshot);
    }
  };

  const pump = () => {
    while (activeCount < maxConcurrency && pendingOrder.length > 0) {
      const videoId = pendingOrder.shift();
      const entry = items.get(videoId);
      if (!entry || entry.status !== 'queued') continue;

      entry.status = 'downloading';
      entry.progress = Math.max(0, entry.progress || 0);
      entry.error = null;
      activeCount += 1;
      notify();

      const reportProgress = (percent) => {
        const current = items.get(videoId);
        if (!current || current.status !== 'downloading') return;
        current.progress = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
        notify();
      };

      Promise.resolve()
        .then(() => worker(entry.track, { videoId, reportProgress }))
        .then((ok) => {
          const current = items.get(videoId);
          if (!current || current.status === 'cancelled') return;
          if (ok === false) {
            current.status = 'failed';
            current.error = 'Download failed';
          } else {
            current.status = 'completed';
            current.progress = 100;
            current.error = null;
          }
        })
        .catch((err) => {
          const current = items.get(videoId);
          if (!current || current.status === 'cancelled') return;
          current.status = 'failed';
          current.error = err?.message || 'Download failed';
        })
        .finally(() => {
          activeCount = Math.max(0, activeCount - 1);
          notify();
          pump();
        });
    }
  };

  function enqueue(trackOrTracks) {
    const list = Array.isArray(trackOrTracks) ? trackOrTracks : [trackOrTracks];
    let added = 0;

    for (const track of list) {
      const videoId = track?.videoId || track?.id;
      if (!videoId) continue;
      const existing = items.get(videoId);
      if (existing && (existing.status === 'queued' || existing.status === 'downloading')) {
        continue;
      }
      items.set(videoId, {
        videoId,
        track,
        status: 'queued',
        progress: 0,
        error: null,
      });
      pendingOrder.push(videoId);
      added += 1;
    }

    if (added > 0) {
      notify();
      pump();
    }
    return added;
  }

  function cancel(videoId) {
    if (!videoId) return false;
    const entry = items.get(videoId);
    if (!entry) return false;
    if (entry.status === 'queued') {
      const idx = pendingOrder.indexOf(videoId);
      if (idx !== -1) pendingOrder.splice(idx, 1);
      entry.status = 'cancelled';
      items.delete(videoId);
      notify();
      return true;
    }
    if (entry.status === 'downloading') {
      entry.status = 'cancelled';
      if (typeof onCancel === 'function') {
        try {
          onCancel(videoId);
        } catch {
          // ignore cancel errors
        }
      }
      items.delete(videoId);
      notify();
      return true;
    }
    return false;
  }

  function retryFailed() {
    let retried = 0;
    for (const entry of items.values()) {
      if (entry.status === 'failed') {
        entry.status = 'queued';
        entry.progress = 0;
        entry.error = null;
        pendingOrder.push(entry.videoId);
        retried += 1;
      }
    }
    if (retried > 0) {
      notify();
      pump();
    }
    return retried;
  }

  function clearCompleted() {
    let removed = 0;
    for (const [id, entry] of items.entries()) {
      if (entry.status === 'completed') {
        items.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) notify();
    return removed;
  }

  function getSnapshot() {
    const out = {};
    for (const [id, entry] of items.entries()) {
      out[id] = {
        videoId: entry.videoId,
        title: entry.track?.title || '',
        artist: entry.track?.artist || '',
        status: entry.status,
        progress: entry.progress,
        error: entry.error || null,
      };
    }
    return out;
  }

  function getActiveCount() {
    return activeCount;
  }

  return {
    enqueue,
    cancel,
    retryFailed,
    clearCompleted,
    getSnapshot,
    getActiveCount,
  };
}
