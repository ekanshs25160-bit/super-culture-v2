/**
 * Cross-platform transport adapters for Step 6 candidate generation and optional
 * MusicBrainz tag enrichment across Desktop Web and Standalone Android (Capacitor).
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import api, { apiClient } from '../services/api.js';
import {
  resolveTrackArtistDisplay,
  resolveTrackTitleDisplay,
} from './normalize.js';
import { resolveDurationMs } from './events.js';
import { buildMusicBrainzUserAgent } from './tagAdapter.js';

function extractThumbnail(track) {
  if (!track || typeof track !== 'object') return '';
  if (typeof track.thumbnail === 'string' && track.thumbnail.trim()) {
    return track.thumbnail.trim();
  }
  if (typeof track.thumbnailUrl === 'string' && track.thumbnailUrl.trim()) {
    return track.thumbnailUrl.trim();
  }
  if (typeof track.cover === 'string' && track.cover.trim()) {
    return track.cover.trim();
  }
  if (typeof track.albumArt === 'string' && track.albumArt.trim()) {
    return track.albumArt.trim();
  }
  if (Array.isArray(track.thumbnails) && track.thumbnails.length > 0) {
    const best = track.thumbnails[track.thumbnails.length - 1];
    if (typeof best?.url === 'string') return best.url;
  }
  return '';
}

function hasExplicitDuration(track) {
  if (!track || typeof track !== 'object') return false;
  return [
    track.durationMs,
    track.lengthSeconds,
    track.seconds,
    track.duration,
    track.durationFormatted,
    track.durationText,
  ].some((v) => v !== undefined && v !== null && v !== '');
}

/**
 * Normalizes a raw track from either Desktop Web backend (`/api/music/*`)
 * or Standalone Android (`nativeYtClient.js`) into a uniform candidate item.
 *
 * @param {object} raw
 * @returns {object | null}
 */
export function normalizeAdapterTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = raw.videoId ?? raw.video_id ?? raw.id ?? '';
  const videoId =
    typeof rawId === 'string' || typeof rawId === 'number'
      ? String(rawId).trim()
      : '';
  const title = resolveTrackTitleDisplay(raw);
  if (!videoId || !title) {
    return null;
  }

  return {
    videoId,
    title,
    artist: resolveTrackArtistDisplay(raw),
    durationMs: hasExplicitDuration(raw)
      ? resolveDurationMs(raw.durationMs, raw)
      : 0,
    thumbnail: extractThumbnail(raw),
  };
}

function extractTrackArray(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.tracks)) return payload.tracks;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

/**
 * Wraps Super Culture's `apiClient.music` calls (`nativeYtClient.js` on Standalone Android,
 * Node backend on Desktop Web) and normalizes returned track lists across platforms.
 *
 * @param {{ client?: typeof apiClient }} [options]
 */
export function createDefaultYouTubeAdapters({ client = apiClient } = {}) {
  return {
    async fetchUpNext(videoId) {
      if (!videoId) return { tracks: [] };
      const res = await client.music.getUpNext(videoId);
      const tracks = extractTrackArray(res)
        .map((item) => normalizeAdapterTrack(item))
        .filter(Boolean);
      return { tracks };
    },

    async searchMusic(query, limit = 25) {
      if (!query || !String(query).trim()) return { tracks: [] };
      const res = await client.music.search(String(query).trim(), limit);
      const tracks = extractTrackArray(res)
        .map((item) => normalizeAdapterTrack(item))
        .filter(Boolean);
      return { tracks };
    },
  };
}

function createThrottleError(status, message) {
  const err = new Error(message || `MusicBrainz HTTP ${status}`);
  err.status = status;
  return err;
}

/**
 * Creates the cross-platform `fetchJson` transport for `createMusicBrainzTagAdapter`:
 * - On Standalone Android (`Capacitor.isNativePlatform()`): calls MusicBrainz directly via
 *   `CapacitorHttp.get` with a contactable `User-Agent` header.
 * - On Desktop Web: routes through `/api/music/tags?title=...&artist=...` on the Node backend
 *   so browsers can set a proper server-side `User-Agent` without CORS issues.
 */
export function createDefaultTagFetchJson({
  apiInstance = api,
  httpClient = CapacitorHttp,
  isNativeFn = null,
  appVersion = '3.0.2',
} = {}) {
  const checkIsNative = () => {
    if (typeof isNativeFn === 'function') {
      return Boolean(isNativeFn());
    }
    try {
      return (
        typeof Capacitor !== 'undefined' &&
        typeof Capacitor.isNativePlatform === 'function' &&
        Capacitor.isNativePlatform()
      );
    } catch {
      return false;
    }
  };

  return async function fetchTagJson(url, options = {}) {
    if (checkIsNative()) {
      const response = await httpClient.get({
        url,
        headers: {
          Accept: 'application/json',
          'User-Agent': buildMusicBrainzUserAgent(appVersion),
          ...(options?.headers || {}),
        },
      });

      const status = Number(response?.status ?? 200);
      if (status === 503 || status === 429) {
        throw createThrottleError(
          status,
          `MusicBrainz rate limit (${status})`
        );
      }
      if (status < 200 || status >= 300) {
        return { tags: [] };
      }

      const body = response?.data;
      if (typeof body === 'string') {
        try {
          return JSON.parse(body);
        } catch {
          return { tags: [] };
        }
      }
      return body || { tags: [] };
    }

    try {
      const res = await apiInstance.get('/music/tags', {
        params: {
          title: options?.title || '',
          artist: options?.artist || '',
        },
      });
      return res?.data || { tags: [] };
    } catch (err) {
      const status = Number(err?.response?.status ?? err?.status ?? 0);
      if (status === 503 || status === 429) {
        throw createThrottleError(
          status,
          `MusicBrainz backend passthrough rate limit (${status})`
        );
      }
      // Fail gracefully to empty tags on offline/unavailable backend
      return { tags: [] };
    }
  };
}
