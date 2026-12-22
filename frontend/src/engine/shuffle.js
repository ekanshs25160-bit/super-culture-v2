/**
 * Pure, framework-agnostic Shuffle & Magic Shuffle helpers.
 * Zero React, DOM, localStorage, Capacitor, or Node built-in imports.
 */

import { buildSongKey, normalizeArtist } from '../recommendation/normalize.js';

function getTrackVideoId(track) {
  const raw = track?.videoId ?? track?.id;
  return raw !== undefined && raw !== null ? String(raw).trim() : '';
}

function getTrackSongKey(track) {
  if (typeof track?.songKey === 'string' && track.songKey.trim()) {
    return track.songKey.trim();
  }
  const built = buildSongKey(track);
  return built?.songKey || '';
}

function getCanonicalArtist(track) {
  if (typeof track?.canonicalArtist === 'string' && track.canonicalArtist.trim()) {
    return track.canonicalArtist.trim();
  }
  const artistRaw = track?.artist || track?.author || track?.channelTitle || track?.artists;
  return normalizeArtist(artistRaw).canonicalArtist || '';
}

function isSameTrack(a, b) {
  if (!a || !b) return false;
  const idA = getTrackVideoId(a);
  const idB = getTrackVideoId(b);
  if (idA && idB && idA === idB) return true;
  const keyA = getTrackSongKey(a);
  const keyB = getTrackSongKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  return false;
}

/**
 * Returns a new array removing every track injected by Magic Shuffle.
 */
export function stripMagicShuffleTracks(queue) {
  if (!Array.isArray(queue)) return [];
  return queue.filter((track) => track && track._isMagicShuffle !== true);
}

/**
 * Fisher-Yates shuffle keeping `anchorTrack` (if present in `tracks`) at index 0,
 * followed by a single-pass anti-clump swap so consecutive tracks avoid sharing
 * the same `canonicalArtist` whenever an alternative exists.
 */
export function shuffleTracksWithArtistSpacing(
  tracks,
  { anchorTrack = null, rng = Math.random } = {}
) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  if (tracks.length === 1) return [{ ...tracks[0] }];

  const safeRng = typeof rng === 'function' ? rng : Math.random;
  let anchorIndex = -1;
  if (anchorTrack) {
    anchorIndex = tracks.findIndex((t) => isSameTrack(t, anchorTrack));
  }

  let anchor = null;
  const remaining = [];
  for (let i = 0; i < tracks.length; i += 1) {
    if (i === anchorIndex) {
      anchor = { ...tracks[i] };
    } else if (tracks[i]) {
      remaining.push({ ...tracks[i] });
    }
  }

  // Fisher-Yates shuffle on remaining tracks
  for (let i = remaining.length - 1; i > 0; i -= 1) {
    const j = Math.floor(safeRng() * (i + 1));
    const tmp = remaining[i];
    remaining[i] = remaining[j];
    remaining[j] = tmp;
  }

  const ordered = anchor ? [anchor, ...remaining] : remaining;

  // Lightweight single-pass anti-clump swap to avoid back-to-back same canonicalArtist
  for (let i = 1; i < ordered.length; i += 1) {
    const prevArtist = getCanonicalArtist(ordered[i - 1]);
    const curArtist = getCanonicalArtist(ordered[i]);
    if (!prevArtist || !curArtist || prevArtist !== curArtist) continue;

    let swapIdx = -1;
    for (let j = i + 1; j < ordered.length; j += 1) {
      const candArtist = getCanonicalArtist(ordered[j]);
      if (candArtist && candArtist !== prevArtist) {
        swapIdx = j;
        break;
      }
    }

    if (swapIdx !== -1) {
      const tmp = ordered[i];
      ordered[i] = ordered[swapIdx];
      ordered[swapIdx] = tmp;
    }
  }

  return ordered;
}

/**
 * Interleaves 1 unique discovery track (tagged with `_isMagicShuffle: true`,
 * `_recOrigin: 'magic_shuffle'`) after every `interval` regular tracks starting
 * after `startIndex` (i.e., slots `startIndex + interval`, `startIndex + 2 * interval + 1`, ...).
 *
 * Never duplicates any `videoId` or `songKey` already in `baseShuffledQueue` or already injected.
 */
export function interleaveMagicShuffleTracks(
  baseShuffledQueue,
  discoveryPool,
  { interval = 5, startIndex = 0 } = {}
) {
  const cleanBase = stripMagicShuffleTracks(baseShuffledQueue);
  if (!Array.isArray(discoveryPool) || discoveryPool.length === 0 || cleanBase.length === 0) {
    return cleanBase;
  }

  const safeInterval = Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : 5;
  const safeStart =
    Number.isFinite(startIndex) && startIndex >= 0
      ? Math.min(Math.floor(startIndex), cleanBase.length - 1)
      : 0;

  const seenVideoIds = new Set();
  const seenSongKeys = new Set();
  for (const track of cleanBase) {
    const vid = getTrackVideoId(track);
    const key = getTrackSongKey(track);
    if (vid) seenVideoIds.add(vid);
    if (key) seenSongKeys.add(key);
  }

  const availableDiscoveries = [];
  for (const cand of discoveryPool) {
    if (!cand) continue;
    const vid = getTrackVideoId(cand);
    const key = getTrackSongKey(cand);
    if (!vid && !key) continue;
    if (vid && seenVideoIds.has(vid)) continue;
    if (key && seenSongKeys.has(key)) continue;
    if (vid) seenVideoIds.add(vid);
    if (key) seenSongKeys.add(key);
    availableDiscoveries.push({
      ...cand,
      _isMagicShuffle: true,
      _recOrigin: 'magic_shuffle',
    });
  }

  if (availableDiscoveries.length === 0) {
    return cleanBase;
  }

  const result = [];
  let discIdx = 0;
  let regularSinceLastInsert = 0;

  for (let i = 0; i < cleanBase.length; i += 1) {
    result.push(cleanBase[i]);

    if (i >= safeStart) {
      regularSinceLastInsert += 1;
      if (regularSinceLastInsert === safeInterval && discIdx < availableDiscoveries.length) {
        result.push(availableDiscoveries[discIdx]);
        discIdx += 1;
        regularSinceLastInsert = 0;
      }
    }
  }

  return result;
}
