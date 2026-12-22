/**
 * Optional (disabled-by-default) zero-cost MusicBrainz mood-tag adapter
 * with strict <= 1 req/sec politeness serialization, 503 exponential backoff
 * & session abort, and 30-day tag caching (including empty misses).
 *
 * Pure ES module with zero React, DOM, storage-global, Node, or Capacitor dependencies.
 */

/**
 * Pluggable TagAdapter interface.
 * Can be implemented by `createMusicBrainzTagAdapter` (default, zero-key) or a future
 * opt-in BYO-key Last.fm Pro adapter without coupling the ranking engine to any vendor.
 *
 * @typedef {object} TagAdapter
 * @property {(params: { title: string, artist: string, songKey: string }) => Promise<string[] | null>} fetchTrackTags
 * @property {() => boolean} [isAborted]
 * @property {() => void} [resetAbort]
 */

import {
  buildSongKey,
  normalizeArtist,
  normalizeMood,
  normalizeTitle,
} from './normalize.js';

export const MUSICBRAINZ_MIN_INTERVAL_MS = 1_100;
export const TAG_CACHE_TTL_MS = 30 * 86_400_000; // 30 days
export const MAX_UNCACHED_TAG_LOOKUPS = 15;
export const MB_BACKOFF_STEPS_MS = Object.freeze([2_000, 5_000]);

export const MOOD_TAG_KEYWORDS = Object.freeze({
  calm: Object.freeze([
    'chill',
    'chillout',
    'ambient',
    'lo-fi',
    'lofi',
    'acoustic',
    'downtempo',
    'soft',
    'ballad',
    'dream pop',
    'easy listening',
    'new age',
  ]),
  energetic: Object.freeze([
    'energetic',
    'workout',
    'hype',
    'trap',
    'edm',
    'drum and bass',
    'drum & bass',
    'dnb',
    'rock',
    'punk',
    'metal',
    'hard rock',
    'techno',
    'electro',
    'phonk',
  ]),
  happy: Object.freeze([
    'happy',
    'upbeat',
    'pop',
    'indie pop',
    'feel good',
    'funk',
    'disco',
    'synthpop',
    'ska',
  ]),
  sad: Object.freeze([
    'sad',
    'melancholy',
    'melancholic',
    'heartbreak',
    'blues',
    'emo',
    'slowcore',
    'shoegaze',
    'grunge',
  ]),
  focus: Object.freeze([
    'instrumental',
    'study',
    'focus',
    'minimal',
    'classical',
    'post-rock',
    'electronic',
    'idm',
    'soundtrack',
    'neoclassical',
  ]),
  party: Object.freeze([
    'party',
    'dance',
    'club',
    'hip-hop',
    'hip hop',
    'house',
    'reggaeton',
    'dance-pop',
    'afrobeats',
    'bhangra',
  ]),
  romantic: Object.freeze([
    'romantic',
    'love',
    'r&b',
    'rnb',
    'soul',
    'quiet storm',
    'neo-soul',
    'neo soul',
    'smooth jazz',
  ]),
});

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Computes a mood-tag affinity score in `[0, 1]` from a track's normalized tags.
 * Returns `0` when `activeMood === 'unspecified'` or `tags` is empty.
 *
 * @param {string[]} tags
 * @param {string} activeMood
 * @returns {number}
 */
export function computeMoodTagAffinity(tags, activeMood) {
  const mood = normalizeMood(activeMood);
  if (mood === 'unspecified' || !Array.isArray(tags) || tags.length === 0) {
    return 0;
  }

  const keywords = MOOD_TAG_KEYWORDS[mood];
  if (!Array.isArray(keywords) || keywords.length === 0) {
    return 0;
  }

  const normalizedTags = tags
    .filter((t) => typeof t === 'string')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (normalizedTags.length === 0) {
    return 0;
  }

  let matchedKeywordCount = 0;
  for (const kw of keywords) {
    const hit = normalizedTags.some(
      (tag) =>
        tag === kw ||
        tag.includes(kw) &&
          new RegExp(
            `(?:^|[\\s/-])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s/-])`,
            'iu'
          ).test(tag)
    );
    if (hit) {
      matchedKeywordCount += 1;
    }
  }

  if (matchedKeywordCount <= 0) return 0;
  if (matchedKeywordCount === 1) return 0.6;
  if (matchedKeywordCount === 2) return 0.85;
  return 1.0;
}

/**
 * Extracts deduplicated lowercase tag strings from either a raw MusicBrainz
 * recording search response or a `{ tags: string[] }` passthrough response.
 *
 * @param {object} payload
 * @returns {string[]}
 */
export function extractTagsFromMusicBrainzPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  if (Array.isArray(payload.tags) && payload.tags.every((t) => typeof t === 'string')) {
    const seen = new Set();
    const out = [];
    for (const raw of payload.tags) {
      const clean = raw.trim().toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out.slice(0, 15);
  }

  const recordings = Array.isArray(payload.recordings) ? payload.recordings : [];
  const tagWeights = new Map();

  for (const rec of recordings) {
    if (!rec || typeof rec !== 'object') continue;
    const rawTags = [
      ...(Array.isArray(rec.tags) ? rec.tags : []),
      ...(Array.isArray(rec.genres) ? rec.genres : []),
    ];
    for (const entry of rawTags) {
      const name =
        typeof entry === 'string'
          ? entry.trim().toLowerCase()
          : typeof entry?.name === 'string'
          ? entry.name.trim().toLowerCase()
          : '';
      if (!name) continue;
      const count = Number.isFinite(Number(entry?.count))
        ? Number(entry.count)
        : 1;
      if (count < 0) continue;
      tagWeights.set(name, (tagWeights.get(name) || 0) + Math.max(1, count));
    }
  }

  return Array.from(tagWeights.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([name]) => name);
}

function isServiceThrottleError(err) {
  const status = Number(
    err?.status ?? err?.statusCode ?? err?.response?.status ?? 0
  );
  if (status === 503 || status === 429) return true;
  const msg = String(err?.message || '');
  return /\b(?:503|429|rate[\s_-]?limit|service\s+unavailable)\b/iu.test(msg);
}

/**
 * Builds the contactable MusicBrainz User-Agent string per MusicBrainz API etiquette.
 *
 * @param {string} [appVersion]
 * @returns {string}
 */
export function buildMusicBrainzUserAgent(appVersion = '3.0.2') {
  return `SuperCulture/${appVersion} (https://github.com/ekanshs25160-bit/super-culture-v2)`;
}

/**
 * Creates a polite, rate-limited (`<= 1 req/sec`) MusicBrainz recording tag adapter.
 *
 * @param {{
 *   fetchJson: (url: string, options: { title: string, artist: string, headers: Record<string, string> }) => Promise<any>,
 *   storage?: object | null,
 *   appVersion?: string,
 *   minIntervalMs?: number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   nowFn?: () => number
 * }} [options]
 * @returns {TagAdapter}
 */
export function createMusicBrainzTagAdapter({
  fetchJson,
  storage = null,
  appVersion = '3.0.2',
  minIntervalMs = MUSICBRAINZ_MIN_INTERVAL_MS,
  sleepFn = defaultSleep,
  nowFn = () => Date.now(),
} = {}) {
  const userAgent = buildMusicBrainzUserAgent(appVersion);

  let queueChain = Promise.resolve();
  let hasDispatchedOnce = false;
  let lastRequestTs = -Infinity;
  let sessionAborted = false;

  function enqueueSerial(task) {
    const run = queueChain.then(task, task);
    queueChain = run.catch(() => {});
    return run;
  }

  async function waitPolitenessInterval() {
    const now = nowFn();
    if (!hasDispatchedOnce) {
      hasDispatchedOnce = true;
      lastRequestTs = now;
      return;
    }
    const elapsed = Math.max(0, now - lastRequestTs);
    const delay = Math.max(0, minIntervalMs - elapsed);
    if (delay > 0) {
      await sleepFn(delay);
    }
    lastRequestTs = nowFn();
  }

  async function fetchTrackTags({ title, artist, songKey } = {}) {
    if (sessionAborted || typeof fetchJson !== 'function') {
      return null;
    }

    const cleanTitle = (
      normalizeTitle(title).canonicalTitle || String(title || '').trim()
    ).replace(/"/g, '');
    const cleanArtist = (
      normalizeArtist(artist).primaryArtist || String(artist || '').trim()
    ).replace(/"/g, '');

    if (!cleanTitle || !cleanArtist) {
      return [];
    }

    const effectiveKey =
      typeof songKey === 'string' && songKey.trim()
        ? songKey.trim()
        : buildSongKey({ title: cleanTitle, artist: cleanArtist }).songKey;

    // Double-check tag_cache before entering network queue
    if (storage && typeof storage.getTagCache === 'function' && effectiveKey) {
      const cached = await storage.getTagCache(effectiveKey, {
        ttlMs: TAG_CACHE_TTL_MS,
        now: nowFn(),
      });
      if (cached?.hit && cached.entry) {
        return cached.entry.tags;
      }
    }

    return enqueueSerial(async () => {
      if (sessionAborted) {
        return null;
      }

      // Re-check cache after waiting in serial queue in case duplicate songKey just resolved
      if (storage && typeof storage.getTagCache === 'function' && effectiveKey) {
        const cached = await storage.getTagCache(effectiveKey, {
          ttlMs: TAG_CACHE_TTL_MS,
          now: nowFn(),
        });
        if (cached?.hit && cached.entry) {
          return cached.entry.tags;
        }
      }

      const mbQuery = `recording:"${cleanTitle}" AND artist:"${cleanArtist}"`;
      const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(
        mbQuery
      )}&fmt=json&limit=3`;
      const headers = {
        Accept: 'application/json',
        'User-Agent': userAgent,
      };

      for (let attempt = 0; attempt <= MB_BACKOFF_STEPS_MS.length; attempt++) {
        if (sessionAborted) return null;

        if (attempt > 0) {
          const backoffMs = MB_BACKOFF_STEPS_MS[attempt - 1];
          await sleepFn(backoffMs);
          lastRequestTs = nowFn();
        } else {
          await waitPolitenessInterval();
        }

        try {
          const payload = await fetchJson(url, {
            title: cleanTitle,
            artist: cleanArtist,
            headers,
          });
          const tags = extractTagsFromMusicBrainzPayload(payload);

          if (storage && typeof storage.setTagCache === 'function' && effectiveKey) {
            try {
              await storage.setTagCache(
                effectiveKey,
                tags,
                'musicbrainz',
                nowFn()
              );
            } catch {
              // Non-fatal cache write failure
            }
          }

          return tags;
        } catch (err) {
          if (isServiceThrottleError(err)) {
            if (attempt >= MB_BACKOFF_STEPS_MS.length) {
              // Exhausted 2s -> 5s backoff on 503/429: abort remaining lookups for this session
              sessionAborted = true;
              return null;
            }
            continue;
          }
          // Non-rate-limit network error: abort just this lookup without poisoning cache
          return null;
        }
      }

      sessionAborted = true;
      return null;
    });
  }

  return {
    fetchTrackTags,
    isAborted: () => sessionAborted,
    resetAbort: () => {
      sessionAborted = false;
    },
  };
}

/**
 * Enriches candidates with cached and (when `enabled === true` and `activeMood !== 'unspecified'`)
 * newly fetched mood tags, capping uncached lookups at `maxUncachedLookups` (15).
 */
export async function enrichCandidatesWithTags({
  candidates = [],
  activeMood = 'unspecified',
  enabled = false,
  maxUncachedLookups = MAX_UNCACHED_TAG_LOOKUPS,
  tagAdapter = null,
  storage = null,
  nowFn = () => Date.now(),
} = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const mood = normalizeMood(activeMood);
  if (!enabled || mood === 'unspecified') {
    return candidates;
  }

  const safeLimit = Math.max(0, Math.floor(Number(maxUncachedLookups) || 0));
  const tagsBySongKey = new Map();
  const uncachedQueue = [];
  const queuedKeys = new Set();

  // 1. Apply 30-day cached tags (zero network cost) and collect up to 15 unique uncached songKeys
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    const songKey =
      typeof cand.songKey === 'string' && cand.songKey.trim()
        ? cand.songKey.trim()
        : buildSongKey(cand).songKey;

    if (!songKey || tagsBySongKey.has(songKey) || queuedKeys.has(songKey)) {
      continue;
    }

    if (storage && typeof storage.getTagCache === 'function') {
      const cached = await storage.getTagCache(songKey, {
        ttlMs: TAG_CACHE_TTL_MS,
        now: nowFn(),
      });
      if (cached?.hit && cached.entry) {
        tagsBySongKey.set(songKey, cached.entry.tags || []);
        continue;
      }
    }

    if (uncachedQueue.length < safeLimit) {
      queuedKeys.add(songKey);
      uncachedQueue.push({
        songKey,
        title: cand.title || '',
        artist: cand.artist || '',
      });
    }
  }

  // 2. Fetch uncached tags sequentially through the polite adapter
  if (tagAdapter && typeof tagAdapter.fetchTrackTags === 'function') {
    for (const item of uncachedQueue) {
      if (typeof tagAdapter.isAborted === 'function' && tagAdapter.isAborted()) {
        break;
      }
      const fetchedTags = await tagAdapter.fetchTrackTags(item);
      if (Array.isArray(fetchedTags)) {
        tagsBySongKey.set(item.songKey, fetchedTags);
      }
    }
  }

  // 3. Attach tags & moodTagAffinity onto matching candidates
  return candidates.map((cand) => {
    if (!cand || typeof cand !== 'object') return cand;
    const songKey =
      typeof cand.songKey === 'string' && cand.songKey.trim()
        ? cand.songKey.trim()
        : buildSongKey(cand).songKey;
    const resolvedTags = songKey ? tagsBySongKey.get(songKey) : undefined;
    if (!resolvedTags) {
      return cand;
    }
    return {
      ...cand,
      tags: resolvedTags,
      moodTagAffinity: computeMoodTagAffinity(resolvedTags, mood),
    };
  });
}
