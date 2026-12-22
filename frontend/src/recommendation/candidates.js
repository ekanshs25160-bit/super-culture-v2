/**
 * Candidate generation, non-song & edit-modifier filtering, anchored mood query building,
 * YouTube request budgeting (concurrency, spacing, jittered backoff, cooldowns),
 * and fresh/stale seed-cache fallback.
 *
 * Pure ES module with zero React, DOM, storage-global, Node, or Capacitor dependencies.
 */

import {
  buildSongKey,
  normalizeArtist,
  normalizeMood,
  resolveTrackArtistDisplay,
  resolveTrackTitleDisplay,
} from './normalize.js';

import { resolveDurationMs } from './events.js';

export const MIN_CANDIDATE_DURATION_MS = 90_000; // 1:30
export const DEFAULT_MAX_CANDIDATE_DURATION_MS = 480_000; // 8:00
export const EXTENDED_MAX_CANDIDATE_DURATION_MS = 720_000; // 12:00
export const ADAPTIVE_OVERRIDE_MIN_COMPLETIONS = 2;

export const YT_MAX_CONCURRENCY = 2;
export const YT_MIN_SPACING_MS = 350;
export const YT_MAX_REQUESTS_PER_HOUR = 36;
export const MAX_YT_REQUESTS_PER_HOUR = YT_MAX_REQUESTS_PER_HOUR;
export const YT_HOUR_WINDOW_MS = 3_600_000;
export const YT_MAX_RETRIES = 2;
export const YT_BASE_BACKOFF_MS = 2_000;
export const YT_COOLDOWN_BASE_MS = 15 * 60_000;
export const YT_COOLDOWN_MAX_MS = 30 * 60_000;

export const SEED_CACHE_FRESH_TTL_MS = 24 * 3_600_000; // 24h
export const SEED_CACHE_STALE_TTL_MS = 7 * 86_400_000; // 7d

export const MAX_UPNEXT_JOBS_PER_REFRESH = 8;
export const MAX_FAVORITES_RADIO_SEEDS = 6;
export const MAX_COLD_START_ARTIST_SEARCHES = 4;

// Always-blocked non-song / compilation / podcast / shorts patterns
const ALWAYS_BLOCKED_NON_SONG_REGEX =
  /(?:\b(?:playlist|full\s+album|mixtape|non-?stop|jukebox|compilation|megamix|\d+\s*(?:hours?|hrs?)|podcast|episode|ep\.\s*\d+|interview|reaction|karaoke|ringtone|teaser|trailer|shorts)\b|(?:\s|^)#shorts\b)/iu;

// User-overridable edit modifiers (unlocked individually once user completes >= 2 tracks with that modifier)
export const EDIT_MODIFIER_PATTERNS = Object.freeze([
  { key: 'slowed', regex: /\bslowed\b/iu },
  { key: 'reverb', regex: /\breverb\b/iu },
  { key: 'sped up', regex: /\bsped[\s-]+up\b/iu },
  { key: 'nightcore', regex: /\bnightcore\b/iu },
  { key: '8d audio', regex: /\b8d(?:\s+audio)?\b/iu },
  { key: 'mashup', regex: /\bmashup\b/iu },
  { key: 'loop', regex: /\bloop\b/iu },
]);

const PLACEHOLDER_TITLES = new Set([
  'unknown title',
  'untitled',
  'untitled track',
]);

function extractTracksFromRawResponse(rawResponse) {
  if (!rawResponse) return [];
  if (Array.isArray(rawResponse)) return rawResponse;
  if (Array.isArray(rawResponse.tracks)) return rawResponse.tracks;
  if (Array.isArray(rawResponse.items)) return rawResponse.items;
  if (Array.isArray(rawResponse.results)) return rawResponse.results;
  if (Array.isArray(rawResponse.data)) return rawResponse.data;
  if (Array.isArray(rawResponse.data?.tracks)) return rawResponse.data.tracks;
  return [];
}

function hasExplicitDurationField(track) {
  if (!track || typeof track !== 'object') return false;
  const fields = [
    track.durationMs,
    track.lengthSeconds,
    track.seconds,
    track.duration,
    track.durationFormatted,
    track.durationText,
  ];
  return fields.some((v) => v !== undefined && v !== null && v !== '');
}

function extractThumbnailUrl(track) {
  if (!track || typeof track !== 'object') return '';
  if (typeof track.thumbnail === 'string' && track.thumbnail.trim()) {
    return track.thumbnail.trim();
  }
  if (typeof track.thumbnailUrl === 'string' && track.thumbnailUrl.trim()) {
    return track.thumbnailUrl.trim();
  }
  if (typeof track.thumbnail_url === 'string' && track.thumbnail_url.trim()) {
    return track.thumbnail_url.trim();
  }
  if (typeof track.cover === 'string' && track.cover.trim()) {
    return track.cover.trim();
  }
  if (typeof track.albumArt === 'string' && track.albumArt.trim()) {
    return track.albumArt.trim();
  }
  if (Array.isArray(track.thumbnails) && track.thumbnails.length > 0) {
    const last = track.thumbnails[track.thumbnails.length - 1];
    if (typeof last?.url === 'string') return last.url;
  }
  if (Array.isArray(track.thumbnail?.thumbnails) && track.thumbnail.thumbnails.length > 0) {
    const last = track.thumbnail.thumbnails[track.thumbnail.thumbnails.length - 1];
    if (typeof last?.url === 'string') return last.url;
  }
  return '';
}

function normalizeRawTrackForCache(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawVid = raw.videoId ?? raw.video_id ?? raw.id ?? '';
  const videoId =
    typeof rawVid === 'string' || typeof rawVid === 'number'
      ? String(rawVid).trim()
      : '';
  const title = resolveTrackTitleDisplay(raw);
  if (!videoId || !title || PLACEHOLDER_TITLES.has(title.toLowerCase())) {
    return null;
  }

  const artist = resolveTrackArtistDisplay(raw);
  const durationMs = hasExplicitDurationField(raw)
    ? resolveDurationMs(raw.durationMs, raw)
    : 0;
  const thumbnail = extractThumbnailUrl(raw);

  return {
    videoId,
    title,
    artist,
    durationMs,
    thumbnail,
  };
}

function analyzeAdaptiveUserOverrides(userEvents = []) {
  let completedLongTracks = 0;
  const modifierCompletions = new Map();

  if (Array.isArray(userEvents)) {
    for (const evt of userEvents) {
      if (!evt || typeof evt !== 'object') continue;
      if (evt.outcome !== 'completed' && evt.outcome !== 'replayed') {
        continue;
      }

      const durMs = hasExplicitDurationField(evt)
        ? resolveDurationMs(evt.durationMs, evt)
        : 0;
      if (durMs >= DEFAULT_MAX_CANDIDATE_DURATION_MS) {
        completedLongTracks += 1;
      }

      const evtTitle = String(evt.title ?? evt.name ?? '');
      if (evtTitle) {
        for (const mod of EDIT_MODIFIER_PATTERNS) {
          if (mod.regex.test(evtTitle)) {
            modifierCompletions.set(
              mod.key,
              (modifierCompletions.get(mod.key) || 0) + 1
            );
          }
        }
      }
    }
  }

  const unlockedModifiers = new Set();
  for (const [modKey, count] of modifierCompletions.entries()) {
    if (count >= ADAPTIVE_OVERRIDE_MIN_COMPLETIONS) {
      unlockedModifiers.add(modKey);
    }
  }

  const maxDurationMs =
    completedLongTracks >= ADAPTIVE_OVERRIDE_MIN_COMPLETIONS
      ? EXTENDED_MAX_CANDIDATE_DURATION_MS
      : DEFAULT_MAX_CANDIDATE_DURATION_MS;

  return {
    maxDurationMs,
    unlockedModifiers,
  };
}

/**
 * Filters raw candidate tracks to drop Shorts (<1:30), long mixes/compilations/podcasts (>8:00,
 * or >12:00 if the user regularly completes 8+ min tracks), non-song uploads, and unapproved
 * slowed/reverb/nightcore/sped-up edits.
 *
 * @param {Array<object>} tracks
 * @param {{ userEvents?: Array<object> }} [options]
 * @returns {Array<object>}
 */
export function filterCandidateTracks(tracks = [], { userEvents = [] } = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return [];
  }

  const { maxDurationMs, unlockedModifiers } =
    analyzeAdaptiveUserOverrides(userEvents);

  const accepted = [];

  for (const raw of tracks) {
    if (!raw || typeof raw !== 'object') continue;

    const rawVid = raw.videoId ?? raw.video_id ?? raw.id ?? '';
    const videoId =
      typeof rawVid === 'string' || typeof rawVid === 'number'
        ? String(rawVid).trim()
        : '';
    const title = resolveTrackTitleDisplay(raw);

    if (!videoId || !title || PLACEHOLDER_TITLES.has(title.toLowerCase())) {
      continue;
    }

    const artist = resolveTrackArtistDisplay(raw);

    // 1. Duration bounds check (allow unknown/0 duration through to regex checks)
    const durationMs = hasExplicitDurationField(raw)
      ? resolveDurationMs(raw.durationMs, raw)
      : 0;
    if (durationMs > 0) {
      if (
        durationMs < MIN_CANDIDATE_DURATION_MS ||
        durationMs > maxDurationMs
      ) {
        continue;
      }
    }

    // 2. Always-blocked non-song / mix / podcast / shorts patterns in title or channel
    if (
      ALWAYS_BLOCKED_NON_SONG_REGEX.test(title) ||
      (artist && ALWAYS_BLOCKED_NON_SONG_REGEX.test(artist))
    ) {
      continue;
    }

    // 3. User-overridable edit modifiers
    let blockedByEditModifier = false;
    for (const mod of EDIT_MODIFIER_PATTERNS) {
      if (mod.regex.test(title) || (artist && mod.regex.test(artist))) {
        if (!unlockedModifiers.has(mod.key)) {
          blockedByEditModifier = true;
          break;
        }
      }
    }
    if (blockedByEditModifier) {
      continue;
    }

    accepted.push(raw);
  }

  return accepted;
}

/**
 * Builds an anchored YouTube Music search query for a canonical mood using the user's
 * top artist (or dominant Devanagari/Hindi script hint when no top artist is available).
 * Never emits bare single-word mood queries.
 *
 * @param {{
 *   activeMood?: string,
 *   topArtists?: Array<object | string>,
 *   scriptWeights?: Record<string, number>
 * }} [params]
 * @returns {string | null}
 */
export function buildMoodSearchQuery({
  activeMood = 'unspecified',
  topArtists = [],
  scriptWeights = {},
} = {}) {
  const mood = normalizeMood(activeMood);
  if (mood === 'unspecified') {
    return null;
  }

  let topArtist = '';
  if (Array.isArray(topArtists) && topArtists.length > 0) {
    const first = topArtists[0];
    const rawLabel =
      typeof first === 'string'
        ? first
        : first?.displayArtist ||
          first?.artist ||
          first?.name ||
          first?.canonicalArtist ||
          '';
    if (typeof rawLabel === 'string' && rawLabel.trim()) {
      topArtist =
        normalizeArtist(rawLabel).primaryArtist || rawLabel.trim();
    }
  }

  const devWeight = Number(scriptWeights?.devanagari) || 0;
  const mixedWeight = Number(scriptWeights?.mixed) || 0;
  const latinWeight = Number(scriptWeights?.latin) || 0;
  const otherWeight = Number(scriptWeights?.other) || 0;
  const indicShare = devWeight + mixedWeight;
  const isHindiDominant =
    indicShare > 0 && indicShare >= latinWeight && indicShare >= otherWeight;
  const scriptHint = isHindiDominant ? 'hindi' : '';

  const withHint = (suffix) =>
    `${scriptHint} ${suffix}`.replace(/\s+/g, ' ').trim();

  switch (mood) {
    case 'energetic':
      return topArtist ? `${topArtist} upbeat` : withHint('workout tracks');
    case 'calm':
      return topArtist
        ? `${topArtist} acoustic`
        : withHint('acoustic unplugged');
    case 'happy':
      return topArtist ? `${topArtist} feel good` : withHint('indie pop');
    case 'sad':
      return topArtist ? `${topArtist} soulful` : withHint('soulful ballad');
    case 'focus':
      return topArtist ? `${topArtist} instrumental` : 'instrumental beats';
    case 'party':
      return topArtist ? `${topArtist} club` : withHint('dance hits');
    case 'romantic':
      return topArtist
        ? `${topArtist} love song`
        : withHint('romantic ballad');
    default:
      return null;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyNetworkFailure(err) {
  const status = Number(
    err?.status ?? err?.statusCode ?? err?.response?.status ?? 0
  );
  const msg = String(err?.message || '');
  const isRateLimit =
    status === 429 ||
    status === 403 ||
    /\b(?:429|403|rate[\s_-]?limit|too\s+many\s+requests|quota)\b/iu.test(msg);

  // Non-retryable client error (e.g. 400 / 404 on a deleted video)
  if (status >= 400 && status < 500 && !isRateLimit && status !== 408) {
    return { retryable: false, tripCooldown: false, isRateLimit: false };
  }

  return {
    retryable: true,
    tripCooldown: true,
    isRateLimit,
  };
}

/**
 * Manages outbound YouTube request concurrency (`<= 2`), inter-request spacing (`>= 350ms`),
 * hourly quota (`<= 36/hr`), jittered exponential backoff retries (`2s -> 4s -> 8s`),
 * and 15–30 minute rate-limit cooldown persistence in `storage` (`meta.ytBudgetState`).
 */
export function createYtBudgetManager({
  storage = null,
  maxConcurrency = YT_MAX_CONCURRENCY,
  minSpacingMs = YT_MIN_SPACING_MS,
  maxRequestsPerHour = YT_MAX_REQUESTS_PER_HOUR,
  maxRetries = YT_MAX_RETRIES,
  baseBackoffMs = YT_BASE_BACKOFF_MS,
  nowFn = () => Date.now(),
  sleepFn = defaultSleep,
  randomFn = Math.random,
} = {}) {
  let state = {
    hourWindowStart: 0,
    requestCount: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
  };
  let hydratedPromise = null;

  let activeCount = 0;
  let peakActiveCount = 0;
  const waitQueue = [];

  let spacingChain = Promise.resolve();
  let hasDispatchedOnce = false;
  let lastDispatchTs = -Infinity;
  let networkCallsThisRun = 0;

  async function ensureHydrated() {
    if (hydratedPromise) return hydratedPromise;
    hydratedPromise = (async () => {
      if (storage && typeof storage.getMeta === 'function') {
        try {
          const saved = await storage.getMeta('ytBudgetState');
          if (saved && typeof saved === 'object') {
            state = {
              hourWindowStart: Number(saved.hourWindowStart) || 0,
              requestCount: Number(saved.requestCount) || 0,
              consecutiveFailures: Number(saved.consecutiveFailures) || 0,
              cooldownUntil: Number(saved.cooldownUntil) || 0,
            };
          }
        } catch {
          // Use default in-memory budget state if storage read fails
        }
      }
      refreshHourWindow(nowFn());
    })();
    return hydratedPromise;
  }

  function refreshHourWindow(now) {
    if (
      !state.hourWindowStart ||
      now - state.hourWindowStart >= YT_HOUR_WINDOW_MS
    ) {
      state.hourWindowStart = now;
      state.requestCount = 0;
      return true;
    }
    return false;
  }

  async function persistState() {
    if (!storage || typeof storage.setMeta !== 'function') return;
    try {
      await storage.setMeta('ytBudgetState', { ...state });
    } catch {
      // Non-fatal persistence failure
    }
  }

  function acquireSlot() {
    if (activeCount < maxConcurrency) {
      activeCount += 1;
      if (activeCount > peakActiveCount) peakActiveCount = activeCount;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waitQueue.push(resolve);
    }).then(() => {
      activeCount += 1;
      if (activeCount > peakActiveCount) peakActiveCount = activeCount;
    });
  }

  function releaseSlot() {
    activeCount = Math.max(0, activeCount - 1);
    const next = waitQueue.shift();
    if (next) next();
  }

  function waitForSpacingGate() {
    const ticket = spacingChain.then(async () => {
      const now = nowFn();
      if (!hasDispatchedOnce) {
        hasDispatchedOnce = true;
        lastDispatchTs = now;
        return;
      }
      const elapsed = Math.max(0, now - lastDispatchTs);
      const delay = Math.max(0, minSpacingMs - elapsed);
      if (delay > 0) {
        await sleepFn(delay);
      }
      lastDispatchTs = nowFn();
    });
    spacingChain = ticket.catch(() => {});
    return ticket;
  }

  function getStatusSnapshot() {
    const now = nowFn();
    refreshHourWindow(now);
    const inCooldown = state.cooldownUntil > now;
    const budgetRemaining = Math.max(0, maxRequestsPerHour - state.requestCount);
    return {
      inCooldown,
      cooldownUntil: inCooldown ? state.cooldownUntil : 0,
      requestCount: state.requestCount,
      budgetRemaining,
      consecutiveFailures: state.consecutiveFailures,
      networkCallsThisRun,
      peakActiveCount,
    };
  }

  async function canSpend() {
    await ensureHydrated();
    const snap = getStatusSnapshot();
    return !snap.inCooldown && snap.budgetRemaining > 0;
  }

  /**
   * Executes an async network task within concurrency, spacing, budget, retry, and cooldown guards.
   * Returns `{ ok: true, data }` or `{ ok: false, reason, error }`.
   */
  async function execute(taskFn) {
    await ensureHydrated();

    const preSnap = getStatusSnapshot();
    if (preSnap.inCooldown) {
      return { ok: false, reason: 'cooldown', error: null };
    }
    if (preSnap.budgetRemaining <= 0) {
      return { ok: false, reason: 'budget_exhausted', error: null };
    }

    await acquireSlot();

    try {
      let attempt = 0;
      let lastError = null;
      let shouldTripCooldown = false;

      while (attempt <= maxRetries) {
        const now = nowFn();
        const windowReset = refreshHourWindow(now);
        if (windowReset) {
          await persistState();
        }

        if (state.cooldownUntil > now) {
          return { ok: false, reason: 'cooldown', error: lastError };
        }
        if (state.requestCount >= maxRequestsPerHour) {
          return { ok: false, reason: 'budget_exhausted', error: lastError };
        }

        if (attempt > 0) {
          const rawBackoff = baseBackoffMs * Math.pow(2, attempt - 1);
          const rand = Number(randomFn());
          const safeRand = Number.isFinite(rand)
            ? Math.max(0, Math.min(1, rand))
            : 0.5;
          const jitterFactor = 0.8 + 0.4 * safeRand; // ±20% jitter
          const backoffMs = Math.round(rawBackoff * jitterFactor);
          await sleepFn(backoffMs);

          // Re-check cooldown after backoff sleep in case a sibling request tripped cooldown
          if (state.cooldownUntil > nowFn()) {
            return { ok: false, reason: 'cooldown', error: lastError };
          }
        }

        await waitForSpacingGate();

        // Reserve 1 hourly request slot immediately prior to network call
        refreshHourWindow(nowFn());
        if (state.cooldownUntil > nowFn()) {
          return { ok: false, reason: 'cooldown', error: lastError };
        }
        if (state.requestCount >= maxRequestsPerHour) {
          return { ok: false, reason: 'budget_exhausted', error: lastError };
        }

        state.requestCount += 1;
        networkCallsThisRun += 1;
        await persistState();

        try {
          const data = await taskFn();
          if (state.consecutiveFailures > 0 || state.cooldownUntil > 0) {
            state.consecutiveFailures = 0;
            state.cooldownUntil = 0;
            await persistState();
          }
          return { ok: true, data };
        } catch (err) {
          lastError = err;
          const classification = classifyNetworkFailure(err);
          shouldTripCooldown = classification.tripCooldown;

          if (!classification.retryable) {
            break;
          }
          attempt += 1;
        }
      }

      if (shouldTripCooldown) {
        state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
        const scaledCooldown = Math.min(
          YT_COOLDOWN_MAX_MS,
          YT_COOLDOWN_BASE_MS * state.consecutiveFailures
        );
        state.cooldownUntil = nowFn() + scaledCooldown;
        await persistState();
      }

      return { ok: false, reason: 'network_error', error: lastError };
    } finally {
      releaseSlot();
    }
  }

  return {
    ensureHydrated,
    canSpend,
    execute,
    getStatusSnapshot,
  };
}

function attachProvenanceToBatch(items, job, userEvents) {
  const safeItems = Array.isArray(items) ? items : [];
  const filtered = filterCandidateTracks(safeItems, { userEvents });
  const filteredOutCount = Math.max(0, safeItems.length - filtered.length);

  const candidates = filtered.map((track, idx) => {
    const normalized = normalizeRawTrackForCache(track) || {
      videoId: String(track.videoId || track.id || '').trim(),
      title: resolveTrackTitleDisplay(track),
      artist: resolveTrackArtistDisplay(track),
      durationMs: resolveDurationMs(track.durationMs, track),
      thumbnail: extractThumbnailUrl(track),
    };

    return {
      videoId: normalized.videoId,
      title: normalized.title,
      artist: normalized.artist,
      durationMs: normalized.durationMs,
      thumbnail: normalized.thumbnail,
      source: job.source,
      seedVideoId: job.seedVideoId || '',
      seedSongKey: job.seedSongKey || '',
      seedTitle: job.seedTitle || '',
      seedArtist: job.seedArtist || '',
      seedScore: job.seedScore ?? 0.5,
      seedPlaysInMood: Number(job.seedPlaysInMood) || 0,
      seedTotalPlays: Number(job.seedTotalPlays) || 0,
      rankInSeed: idx,
      reasonHint: job.reasonHint || '',
      ...(job.clusterId ? { clusterId: job.clusterId } : {}),
    };
  });

  return {
    candidates,
    filteredOutCount,
  };
}

function buildCandidateFetchPlan({
  profileSummary,
  likedTracks = [],
  seedArtists = [],
  activeMood = 'unspecified',
  includeSearchJobs = true,
}) {
  const jobs = [];
  const mood = normalizeMood(activeMood);
  const topSeeds = Array.isArray(profileSummary?.topSeeds)
    ? profileSummary.topSeeds
    : [];
  const topArtists = Array.isArray(profileSummary?.topArtists)
    ? profileSummary.topArtists
    : [];
  const totalPlaySignals = Number(profileSummary?.totalPlaySignals) || 0;
  const isColdStart = Boolean(profileSummary?.isColdStart);

  // 1. Step 0 Favorites Radio (when <3 play signals, 0 topSeeds, and likedTracks exist)
  if (
    totalPlaySignals < 3 &&
    topSeeds.length === 0 &&
    Array.isArray(likedTracks) &&
    likedTracks.length > 0
  ) {
    const artistCounts = new Map();
    for (const liked of likedTracks) {
      if (jobs.length >= MAX_FAVORITES_RADIO_SEEDS) break;
      const norm = normalizeRawTrackForCache(liked);
      if (!norm) continue;
      const keyInfo = buildSongKey(liked);
      const artistKey = keyInfo.canonicalArtist || keyInfo.songKey;
      const used = artistCounts.get(artistKey) || 0;
      if (used >= 2) continue;
      artistCounts.set(artistKey, used + 1);

      jobs.push({
        kind: 'up_next',
        seedKey: `upnext::${norm.videoId}`,
        videoId: norm.videoId,
        source: 'favorites_radio',
        seedVideoId: norm.videoId,
        seedSongKey: keyInfo.songKey,
        seedTitle: norm.title,
        seedArtist: norm.artist,
        seedScore: 0.8,
        reasonHint: 'favorites_radio',
      });
    }
  } else if (topSeeds.length > 0) {
    // 2. Active Profile Seeds (up to 8 up-next lookups)
    for (const seed of topSeeds) {
      if (jobs.length >= MAX_UPNEXT_JOBS_PER_REFRESH) break;
      const vid = typeof seed?.videoId === 'string' ? seed.videoId.trim() : '';
      if (!vid) continue;
      const isFavRadio = seed.reasonHint === 'favorites_radio';
      jobs.push({
        kind: 'up_next',
        seedKey: `upnext::${vid}`,
        videoId: vid,
        source: isFavRadio ? 'favorites_radio' : 'up_next',
        seedVideoId: vid,
        seedSongKey: seed.songKey || `id::${vid}`,
        seedTitle: seed.title || '',
        seedArtist: seed.artist || '',
        seedScore: Number.isFinite(Number(seed.score)) ? Number(seed.score) : 0.8,
        seedPlaysInMood: Number(seed.playsInMood) || 0,
        seedTotalPlays: Number(seed.totalPlays) || 0,
        reasonHint: seed.reasonHint || '',
        ...(seed.clusterId ? { clusterId: seed.clusterId } : {}),
      });
    }
  }

  if (!includeSearchJobs) {
    return jobs;
  }

  const upNextJobCount = jobs.length;

  // 3. Anchored Mood Search (1 search call when mood !== 'unspecified')
  if (mood !== 'unspecified') {
    const moodQuery = buildMoodSearchQuery({
      activeMood: mood,
      topArtists,
      scriptWeights: profileSummary?.scriptWeights,
    });
    if (moodQuery) {
      jobs.push({
        kind: 'search',
        query: moodQuery,
        seedKey: `mood::${mood}::${moodQuery.toLowerCase()}`,
        source: 'mood_search',
        seedVideoId: '',
        seedSongKey: `mood_query::${mood}`,
        seedTitle: '',
        seedArtist: '',
        seedScore: 0.65,
        reasonHint: '',
      });
    }
  }

  // 4. Cold-Start Seed Artists (up to 4 searches when 0 up-next seeds / cold start) OR Top-Artist Expansion (1 search)
  if (
    (isColdStart || upNextJobCount === 0) &&
    Array.isArray(seedArtists) &&
    seedArtists.length > 0
  ) {
    const seenColdArtists = new Set();
    let coldAdded = 0;
    for (const rawArtist of seedArtists) {
      if (coldAdded >= MAX_COLD_START_ARTIST_SEARCHES) break;
      const parsed = normalizeArtist(rawArtist);
      if (!parsed.canonicalArtist || seenColdArtists.has(parsed.canonicalArtist)) {
        continue;
      }
      seenColdArtists.add(parsed.canonicalArtist);
      const display = parsed.primaryArtist || parsed.canonicalArtist;
      jobs.push({
        kind: 'search',
        query: display,
        seedKey: `cold::${parsed.canonicalArtist}`,
        source: 'cold_start',
        seedVideoId: '',
        seedSongKey: `cold_artist::${parsed.canonicalArtist}`,
        seedTitle: '',
        seedArtist: display,
        seedScore: 0.7,
        reasonHint: '',
      });
      coldAdded += 1;
    }
  } else if (topArtists.length > 0) {
    const topArtist = topArtists[0];
    const canonical =
      typeof topArtist === 'string'
        ? normalizeArtist(topArtist).canonicalArtist
        : topArtist?.canonicalArtist || '';
    const display =
      typeof topArtist === 'string'
        ? normalizeArtist(topArtist).primaryArtist || topArtist
        : topArtist?.displayArtist || canonical;

    if (canonical && display) {
      jobs.push({
        kind: 'search',
        query: display,
        seedKey: `artist::${canonical}`,
        source: 'top_artist',
        seedVideoId: '',
        seedSongKey: `artist_query::${canonical}`,
        seedTitle: '',
        seedArtist: display,
        seedScore: Math.max(0.4, Number(topArtist?.score) || 0.6),
        reasonHint: '',
      });
    }
  }

  return jobs;
}

/**
 * Gathers, filters, caches, and provenance-tags recommendation candidates across
 * multi-seed `up_next`, anchored mood search, top-artist expansion, and cold-start fallbacks.
 */
export async function gatherCandidates({
  profileSummary = null,
  likedTracks = [],
  seedArtists = [],
  userEvents = [],
  activeMood = 'unspecified',
  includeSearchJobs = true,
  storage = null,
  fetchUpNext = null,
  searchMusic = null,
  forceRefresh = false,
  isOffline = false,
  budgetManager: injectedBudgetManager = null,
  nowFn = () => Date.now(),
  sleepFn = defaultSleep,
  randomFn = Math.random,
} = {}) {
  const budgetManager =
    injectedBudgetManager ||
    createYtBudgetManager({
      storage,
      nowFn,
      sleepFn,
      randomFn,
    });

  await budgetManager.ensureHydrated();

  const jobs = buildCandidateFetchPlan({
    profileSummary,
    likedTracks,
    seedArtists,
    activeMood,
    includeSearchJobs,
  });

  if (jobs.length === 0) {
    const snap = budgetManager.getStatusSnapshot();
    return {
      candidates: [],
      candidatesBySeed: {},
      diagnostics: {
        freshCacheHits: 0,
        staleCacheHits: 0,
        usedStaleCache: false,
        networkCalls: 0,
        budgetRemaining: snap.budgetRemaining,
        inCooldown: snap.inCooldown,
        cooldownUntil: snap.cooldownUntil,
        filteredOutCount: 0,
      },
    };
  }

  let freshCacheHits = 0;
  let staleCacheHits = 0;
  let usedStaleCache = false;
  let filteredOutCount = 0;

  // Execute jobs in parallel (throttled internally by budgetManager's concurrency=2 + 350ms spacing)
  // while storing results at each job's deterministic index.
  const perJobCandidates = new Array(jobs.length);

  await Promise.all(
    jobs.map(async (job, jobIdx) => {
      const cacheLookup =
        storage && typeof storage.getSeedCache === 'function'
          ? await storage.getSeedCache(job.seedKey, {
              freshTtlMs: SEED_CACHE_FRESH_TTL_MS,
              staleTtlMs: SEED_CACHE_STALE_TTL_MS,
              now: nowFn(),
            })
          : { status: 'miss', entry: null };

      // 1. Fresh cache hit (0 budget spent)
      if (cacheLookup.status === 'fresh' && !forceRefresh && cacheLookup.entry) {
        freshCacheHits += 1;
        const processed = attachProvenanceToBatch(
          cacheLookup.entry.items,
          job,
          userEvents
        );
        filteredOutCount += processed.filteredOutCount;
        perJobCandidates[jobIdx] = processed.candidates;
        return;
      }

      const useStaleFallbackIfAvailable = () => {
        if (
          cacheLookup.entry &&
          Array.isArray(cacheLookup.entry.items) &&
          (cacheLookup.status === 'stale' || cacheLookup.status === 'fresh')
        ) {
          staleCacheHits += 1;
          usedStaleCache = true;
          const processed = attachProvenanceToBatch(
            cacheLookup.entry.items,
            job,
            userEvents
          );
          filteredOutCount += processed.filteredOutCount;
          perJobCandidates[jobIdx] = processed.candidates;
          return true;
        }
        perJobCandidates[jobIdx] = [];
        return false;
      };

      // 2. Offline or missing transport -> serve stale/cached fallback immediately
      const hasAdapter =
        job.kind === 'up_next'
          ? typeof fetchUpNext === 'function'
          : typeof searchMusic === 'function';

      if (isOffline || !hasAdapter) {
        useStaleFallbackIfAvailable();
        return;
      }

      // 3. Budget / Cooldown check before queuing
      if (!(await budgetManager.canSpend())) {
        useStaleFallbackIfAvailable();
        return;
      }

      // 4. Execute budgeted network request
      const execRes = await budgetManager.execute(async () => {
        if (job.kind === 'up_next') {
          return fetchUpNext(job.videoId);
        }
        return searchMusic(job.query);
      });

      if (!execRes.ok) {
        useStaleFallbackIfAvailable();
        return;
      }

      const rawList = extractTracksFromRawResponse(execRes.data);
      const validForCache = rawList
        .map((item) => normalizeRawTrackForCache(item))
        .filter(Boolean);

      if (storage && typeof storage.setSeedCache === 'function') {
        try {
          await storage.setSeedCache(
            job.seedKey,
            validForCache,
            job.source,
            nowFn()
          );
        } catch {
          // Non-fatal cache write failure
        }
      }

      const processed = attachProvenanceToBatch(validForCache, job, userEvents);
      filteredOutCount += processed.filteredOutCount;
      perJobCandidates[jobIdx] = processed.candidates;
    })
  );

  const candidates = [];
  const candidatesBySeed = {};

  for (let i = 0; i < jobs.length; i++) {
    const batch = perJobCandidates[i] || [];
    const job = jobs[i];
    if (batch.length === 0) continue;

    candidates.push(...batch);

    if (job.seedSongKey) {
      if (!candidatesBySeed[job.seedSongKey]) {
        candidatesBySeed[job.seedSongKey] = [];
      }
      candidatesBySeed[job.seedSongKey].push(...batch);
    }
  }

  const finalSnap = budgetManager.getStatusSnapshot();

  return {
    candidates,
    candidatesBySeed,
    diagnostics: {
      freshCacheHits,
      staleCacheHits,
      usedStaleCache,
      networkCalls: finalSnap.networkCallsThisRun,
      budgetRemaining: finalSnap.budgetRemaining,
      inCooldown: finalSnap.inCooldown,
      cooldownUntil: finalSnap.cooldownUntil,
      filteredOutCount,
    },
  };
}
