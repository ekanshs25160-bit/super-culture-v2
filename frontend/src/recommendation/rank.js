/**
 * Deterministic multi-seed candidate merger, additive scorer, diversity filter,
 * 80/20 mulberry32 exploration sampler, and shelf/autoplay builders.
 *
 * Pure ES module with zero runtime or platform dependencies.
 */

import {
  buildSongKey,
  normalizeArtist,
  resolveTrackArtistDisplay,
  resolveTrackTitleDisplay,
} from './normalize.js';

import { resolveDurationMs } from './events.js';
import { getLocalDateKey } from './moodState.js';
import {
  normalizeFeatureVector,
  computeFeatureSimilarity,
  computeGenreMoodOverlap,
} from './features.js';

export const SEED_SCORE_CAP = 3.0;
export const ARTIST_AFFINITY_WEIGHT = 0.35;
export const TAG_AFFINITY_WEIGHT = 0.25;
export const SCRIPT_BALANCE_WEIGHT = 0.08;
export const FEATURE_MOOD_MAX_BOOST = 0.45;
export const FEATURE_MOOD_MAX_PENALTY = -0.25;
export const ARTIST_FEATURE_FALLBACK_WEIGHT = 0.7;
export const RECENCY_PRIMARY_WINDOW_MS = 7 * 86_400_000;
export const RECENCY_MIN_BACKFILL_MS = 24 * 3_600_000;
export const RECENCY_BACKFILL_PENALTY = -0.5;

/**
 * Hashes an arbitrary seed string into an unsigned 32-bit integer (FNV-1a + avalanche mix).
 *
 * @param {string} seedString
 * @returns {number}
 */
export function hashSeedString(seedString) {
  const str = String(seedString ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h += h << 13;
  h ^= h >>> 7;
  h += h << 3;
  h ^= h >>> 17;
  h += h << 5;
  return h >>> 0;
}

/**
 * Deterministic 32-bit PRNG returning uniform floats in `[0, 1)`.
 *
 * @param {number} seedInt
 * @returns {() => number}
 */
export function mulberry32(seedInt) {
  let state = seedInt >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Creates a deterministic seeded PRNG from any string seed.
 *
 * @param {string} [seedString]
 * @returns {() => number}
 */
export function createSeededRng(seedString = 'default') {
  return mulberry32(hashSeedString(seedString));
}

/**
 * Scores upload metadata cleanliness so canonical songKey deduplication prefers
 * clean audio / "- Topic" uploads over "Official Video", "Lyric Video", or "Live" uploads.
 *
 * @param {object} rawCandidate
 * @returns {number}
 */
export function scoreUploadQuality(rawCandidate) {
  if (!rawCandidate || typeof rawCandidate !== 'object') return -100;

  const rawTitle = String(rawCandidate.title ?? rawCandidate.name ?? '');
  const rawArtist = String(
    rawCandidate.artist ?? rawCandidate.author ?? rawCandidate.channelTitle ?? ''
  );

  let quality = 0;

  // Prefer YouTube Music auto-generated "- Topic" channels
  if (/\s[-–—]\s*topic\b/iu.test(rawArtist)) {
    quality += 4;
  }

  // Prefer Official Audio / Audio uploads over video uploads
  if (/\b(?:official\s+audio|original\s+audio|audio\s+only)\b/iu.test(rawTitle)) {
    quality += 3;
  } else if (/[([{]\s*audio\s*[)\]}]/iu.test(rawTitle)) {
    quality += 2.5;
  }

  // Penalize lyric/visualizer wrappers
  if (/\b(?:lyric(?:s)?(?:\s+video)?|visualizer)\b/iu.test(rawTitle)) {
    quality -= 2;
  }

  // Penalize music video wrappers
  if (
    /\b(?:official\s+(?:music\s+)?video|music\s+video|full\s+video|video\s+song|vertical\s+video|performance\s+video)\b/iu.test(
      rawTitle
    )
  ) {
    quality -= 3.5;
  }

  // Penalize live recordings when merging identical canonical songKey
  if (/[([{][^)\]}]*\blive\b[^)\]}]*[)\]}]/iu.test(rawTitle)) {
    quality -= 4;
  }

  if (resolveDurationMs(rawCandidate.durationMs, rawCandidate) > 0) {
    quality += 0.5;
  }
  if (
    rawCandidate.thumbnail ||
    rawCandidate.thumbnailUrl ||
    rawCandidate.cover
  ) {
    quality += 0.25;
  }

  return quality;
}

function buildProvenanceEntry(raw, profile) {
  const rawSeedKey =
    typeof raw.seedSongKey === 'string' && raw.seedSongKey.trim()
      ? raw.seedSongKey.trim()
      : '';
  const seedVideoId =
    typeof raw.seedVideoId === 'string' && raw.seedVideoId.trim()
      ? raw.seedVideoId.trim()
      : '';
  const source =
    typeof raw.source === 'string' && raw.source.trim()
      ? raw.source.trim()
      : 'up_next';
  const seedTitle =
    typeof raw.seedTitle === 'string' && raw.seedTitle.trim()
      ? raw.seedTitle.trim()
      : '';
  const seedArtist =
    typeof raw.seedArtist === 'string' && raw.seedArtist.trim()
      ? raw.seedArtist.trim()
      : '';

  const rankNum = Number(raw.rankInSeed);
  const rankInSeed =
    raw.rankInSeed !== undefined &&
    raw.rankInSeed !== null &&
    Number.isFinite(rankNum) &&
    rankNum >= 0
      ? rankNum
      : 0;

  let seedScore;
  const explicitSeedScore = Number(raw.seedScore);
  if (
    raw.seedScore !== undefined &&
    raw.seedScore !== null &&
    Number.isFinite(explicitSeedScore)
  ) {
    seedScore = explicitSeedScore;
  } else if (rawSeedKey && profile?.blendedSongScores instanceof Map) {
    seedScore = profile.blendedSongScores.get(rawSeedKey) ?? 0.5;
  } else {
    seedScore = 0.5;
  }

  // Match seed metadata (reasonHint, playsInMood, totalPlays) from profile.topSeeds if available
  const matchedSeed = Array.isArray(profile?.topSeeds)
    ? profile.topSeeds.find(
        (s) =>
          (rawSeedKey && s.songKey === rawSeedKey) ||
          (seedVideoId && s.videoId === seedVideoId)
      )
    : null;

  const reasonHint =
    typeof raw.reasonHint === 'string' && raw.reasonHint
      ? raw.reasonHint
      : matchedSeed?.reasonHint || '';

  const seedPlaysInMood = Number.isFinite(Number(raw.seedPlaysInMood)) && Number(raw.seedPlaysInMood) > 0
    ? Number(raw.seedPlaysInMood)
    : Number(matchedSeed?.playsInMood) || 0;

  const seedTotalPlays = Number.isFinite(Number(raw.seedTotalPlays)) && Number(raw.seedTotalPlays) > 0
    ? Number(raw.seedTotalPlays)
    : Number(matchedSeed?.totalPlays) || 0;

  return {
    source,
    seedVideoId,
    seedSongKey: rawSeedKey,
    seedTitle,
    seedArtist,
    seedScore,
    seedPlaysInMood,
    seedTotalPlays,
    rankInSeed,
    reasonHint,
  };
}

/**
 * Merges raw candidate arrays by canonical `songKey` AND `videoId`, preserving all
 * provenance entries while choosing the cleanest audio/Topic upload representation.
 *
 * @param {Array<object>} candidates
 * @param {object} [profile]
 * @returns {Array<object>}
 */
export function mergeAndDedupeCandidates(candidates = [], profile = null) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const mergedEntries = [];
  const indexBySongKey = new Map();
  const indexByVideoId = new Map();

  for (const raw of candidates) {
    if (!raw || typeof raw !== 'object') continue;
    const keyInfo = buildSongKey(raw);
    const { videoId, songKey, canonicalArtist, canonicalTitle, featuredArtists, scriptBucket } =
      keyInfo;

    if (!videoId && (!songKey || songKey === 'id::')) {
      continue;
    }

    let existingIdx = undefined;
    if (videoId && indexByVideoId.has(videoId)) {
      existingIdx = indexByVideoId.get(videoId);
    } else if (songKey && !songKey.startsWith('id::') && indexBySongKey.has(songKey)) {
      existingIdx = indexBySongKey.get(songKey);
    } else if (songKey && indexBySongKey.has(songKey)) {
      existingIdx = indexBySongKey.get(songKey);
    }

    const quality = scoreUploadQuality(raw);
    const provenanceEntry = buildProvenanceEntry(raw, profile);
    const durationMs = resolveDurationMs(raw.durationMs, raw);
    const thumbnail =
      raw.thumbnail ||
      raw.thumbnailUrl ||
      raw.thumbnail_url ||
      raw.cover ||
      raw.albumArt ||
      '';
    const rawDisplayTitle = resolveTrackTitleDisplay(raw);
    const rawDisplayArtist = resolveTrackArtistDisplay(raw);
    const cleanPrimaryArtist =
      normalizeArtist(rawDisplayArtist).primaryArtist || rawDisplayArtist;

    const tags = Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : [];
    const moodTagAffinity = Number.isFinite(Number(raw.moodTagAffinity))
      ? Number(raw.moodTagAffinity)
      : null;

    if (existingIdx === undefined) {
      const idx = mergedEntries.length;
      const entry = {
        videoId,
        id: videoId || songKey,
        songKey,
        title: rawDisplayTitle,
        artist: cleanPrimaryArtist || rawDisplayArtist,
        rawArtist: rawDisplayArtist,
        canonicalArtist,
        canonicalTitle,
        featuredArtists,
        scriptBucket,
        durationMs,
        thumbnail,
        cover: thumbnail,
        uploadQuality: quality,
        provenance: [provenanceEntry],
        tags: [...tags],
        moodTagAffinity: moodTagAffinity ?? 0,
      };
      mergedEntries.push(entry);
      if (videoId) indexByVideoId.set(videoId, idx);
      if (songKey) indexBySongKey.set(songKey, idx);
    } else {
      const target = mergedEntries[existingIdx];
      target.provenance.push(provenanceEntry);

      if (tags.length > 0) {
        const unionTags = new Set([...target.tags, ...tags]);
        target.tags = Array.from(unionTags);
      }
      if (moodTagAffinity !== null && Math.abs(moodTagAffinity) > Math.abs(target.moodTagAffinity)) {
        target.moodTagAffinity = moodTagAffinity;
      }

      // Upgrade representative upload if this candidate is cleaner (e.g. "- Topic" / Official Audio)
      if (
        quality > target.uploadQuality ||
        (!target.videoId && Boolean(videoId))
      ) {
        target.uploadQuality = quality;
        if (videoId) {
          target.videoId = videoId;
          target.id = videoId;
        }
        if (rawDisplayTitle) target.title = rawDisplayTitle;
        if (cleanPrimaryArtist || rawDisplayArtist) {
          target.artist = cleanPrimaryArtist || rawDisplayArtist;
          target.rawArtist = rawDisplayArtist;
        }
        if (durationMs > 0) target.durationMs = durationMs;
        if (thumbnail) {
          target.thumbnail = thumbnail;
          target.cover = thumbnail;
        }
      } else {
        if (!target.durationMs && durationMs > 0) target.durationMs = durationMs;
        if (!target.thumbnail && thumbnail) {
          target.thumbnail = thumbnail;
          target.cover = thumbnail;
        }
      }

      if (videoId && !indexByVideoId.has(videoId)) {
        indexByVideoId.set(videoId, existingIdx);
      }
      if (songKey && !indexBySongKey.has(songKey)) {
        indexBySongKey.set(songKey, existingIdx);
      }
    }
  }

  return mergedEntries;
}

function summarizeSeedGroups(provenance) {
  const bySeedKey = new Map();

  for (const p of provenance) {
    const groupKey =
      p.seedSongKey ||
      (p.seedVideoId
        ? `seed_vid::${p.seedVideoId}`
        : `source::${p.source}::${p.seedArtist || p.seedTitle || 'default'}`);

    const existing = bySeedKey.get(groupKey);
    if (!existing) {
      bySeedKey.set(groupKey, { ...p, groupKey });
    } else {
      // Keep best/lowest rankInSeed and highest seedScore if same seed emitted two uploads
      if (p.rankInSeed < existing.rankInSeed) {
        existing.rankInSeed = p.rankInSeed;
      }
      if (p.seedScore > existing.seedScore) {
        existing.seedScore = p.seedScore;
      }
      if ((p.seedPlaysInMood || 0) > (existing.seedPlaysInMood || 0)) {
        existing.seedPlaysInMood = p.seedPlaysInMood;
      }
      if ((p.seedTotalPlays || 0) > (existing.seedTotalPlays || 0)) {
        existing.seedTotalPlays = p.seedTotalPlays;
      }
      if (!existing.seedTitle && p.seedTitle) {
        existing.seedTitle = p.seedTitle;
      }
      if (!existing.seedArtist && p.seedArtist) {
        existing.seedArtist = p.seedArtist;
      }
      if (!existing.reasonHint && p.reasonHint) {
        existing.reasonHint = p.reasonHint;
      }
    }
  }

  const groups = Array.from(bySeedKey.values()).map((g) => {
    const contribution =
      Math.max(0.05, Number(g.seedScore) || 0.05) / Math.log2(g.rankInSeed + 2);
    return {
      ...g,
      contribution,
    };
  });

  groups.sort((a, b) => {
    if (b.contribution !== a.contribution) return b.contribution - a.contribution;
    return a.rankInSeed - b.rankInSeed;
  });

  return groups;
}

/**
 * Generates transparent, human-readable `"Why this?"` explanation copy for a ranked candidate.
 *
 * @param {object} candidate
 * @param {object} [profile]
 * @returns {string}
 */
export function formatReason(candidate, profile = null) {
  if (!candidate || typeof candidate !== 'object') {
    return 'Recommended for you';
  }

  const distinctSeeds = Array.isArray(candidate.distinctSeeds)
    ? candidate.distinctSeeds
    : summarizeSeedGroups(candidate.provenance || []);

  const primary = distinctSeeds[0] || null;
  const namedSeeds = distinctSeeds.filter((s) => Boolean(s.seedTitle));
  const primaryNamed = namedSeeds[0] || primary;
  const extraCount = Math.max(0, namedSeeds.length - 1);

  const activeMood =
    profile?.activeMood && profile.activeMood !== 'unspecified'
      ? profile.activeMood
      : null;
  const moodLabelCap = activeMood
    ? `${activeMood.charAt(0).toUpperCase()}${activeMood.slice(1)}`
    : '';
  const hasStrongMoodBlend = Boolean(activeMood && (profile?.alpha ?? 0) > 0.25);

  const formatMatchedGenre = (raw) => {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  };
  const matchedGenreLabel = formatMatchedGenre(candidate.matchedGenre);
  const hasStrongAcousticMatch = Boolean(
    activeMood &&
      (candidate.featureMoodBoost || 0) >= 0.18 &&
      !candidate.isExploration
  );

  // 1. Multi-seed convergence hit
  if (namedSeeds.length >= 2 && primaryNamed?.seedTitle) {
    if (activeMood && (primaryNamed.seedPlaysInMood || 0) >= 3) {
      return `Because you play ${primaryNamed.seedTitle} most in ${moodLabelCap} mood + ${extraCount} more`;
    }
    if (!activeMood && (primaryNamed.seedTotalPlays || 0) >= 4) {
      return `Because ${primaryNamed.seedTitle} is one of your most played + ${extraCount} more`;
    }
    if (hasStrongMoodBlend) {
      return `For your ${activeMood} mood · from ${primaryNamed.seedTitle} + ${extraCount} more`;
    }
    const suffix =
      extraCount === 1
        ? '1 more track you like'
        : `${extraCount} more tracks you like`;
    return `From ${primaryNamed.seedTitle} + ${suffix}`;
  }

  // 2. Exploration pick
  if (candidate.isExploration) {
    if (primaryNamed?.seedTitle) {
      return `Fresh pick from ${primaryNamed.seedTitle}`;
    }
    if (activeMood) {
      return `Fresh pick for your ${activeMood} mood`;
    }
    return 'Fresh pick for your taste';
  }

  // 3. Strong acoustic/genre match when primary seed doesn't already dominate via >=3 mood plays
  if (hasStrongAcousticMatch && (primaryNamed?.seedPlaysInMood || 0) < 3) {
    return matchedGenreLabel
      ? `Matches your ${moodLabelCap} sound (${matchedGenreLabel})`
      : `Matches your ${moodLabelCap} sound`;
  }

  // 3. Cold-start / sparse-history favorites radio
  if (
    primary?.reasonHint === 'favorites_radio' ||
    primary?.source === 'favorites_radio'
  ) {
    return 'Radio from your favorites';
  }

  // 4. Mood search candidate
  if (primary?.source === 'mood_search' && activeMood) {
    return `Fits your ${activeMood} mood`;
  }

  // 5. Top artist expansion
  if (primary?.source === 'artist_search' || primary?.source === 'top_artist') {
    const artistLabel =
      primary.seedArtist || candidate.artist || candidate.canonicalArtist || 'artists you like';
    return `More from ${artistLabel}`;
  }

  // 6. Single-seed match
  if (primaryNamed?.seedTitle) {
    if (activeMood && (primaryNamed.seedPlaysInMood || 0) >= 3) {
      return `Because you play ${primaryNamed.seedTitle} most in ${moodLabelCap} mood`;
    }
    if (!activeMood && (primaryNamed.seedTotalPlays || 0) >= 4) {
      return `Because ${primaryNamed.seedTitle} is one of your most played`;
    }
    if (hasStrongMoodBlend) {
      return `For your ${activeMood} mood · because you liked ${primaryNamed.seedTitle}`;
    }
    return `Because you liked ${primaryNamed.seedTitle}`;
  }

  if (hasStrongMoodBlend) {
    return `Fits your ${activeMood} mood`;
  }

  return 'Radio from your favorites';
}

function toSet(input) {
  if (input instanceof Set) return input;
  if (Array.isArray(input)) return new Set(input);
  return new Set();
}

/**
 * Merges, filters, scores, diversifies (`maxPerArtist`), and interleaves 80/20
 * deterministic `mulberry32` exploration picks across multi-seed candidates.
 */
export function rankCandidates({
  candidates = [],
  profile = null,
  limit = 25,
  maxPerArtist = 2,
  explorationRatio = 0.2,
  localDate,
  feedEpoch = 0,
  rngSeed,
  now = Date.now(),
  allowLiked = false,
  excludeVideoIds = null,
  excludeSongKeys = null,
} = {}) {
  const safeLimit = Math.max(0, Math.floor(Number(limit) || 0));
  if (safeLimit === 0) return [];

  const safeMaxPerArtist = Math.max(1, Math.floor(Number(maxPerArtist) || 2));
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const safeRatio = Math.max(0, Math.min(0.5, Number(explorationRatio) || 0));

  const merged = mergeAndDedupeCandidates(candidates, profile);
  if (merged.length === 0) return [];

  const hiddenTrackIds = toSet(profile?.hiddenTrackIds);
  const hiddenSongKeys = toSet(profile?.hiddenSongKeys);
  const hiddenArtists = toSet(profile?.hiddenArtists);
  const moodBlockedSongs = toSet(profile?.moodBlockedSongs);
  const likedVideoIds = toSet(profile?.likedVideoIds);
  const likedSongKeys = toSet(profile?.likedSongKeys);
  const extraExcludeVids = toSet(excludeVideoIds);
  const extraExcludeKeys = toSet(excludeSongKeys);

  const recentPlayedMap =
    profile?.recentPlayedSongKeys instanceof Map
      ? profile.recentPlayedSongKeys
      : new Map();

  const blendedArtistScores =
    profile?.blendedArtistScores instanceof Map
      ? profile.blendedArtistScores
      : new Map();

  const scriptWeights =
    profile?.scriptWeights && typeof profile.scriptWeights === 'object'
      ? profile.scriptWeights
      : {};

  const top3Artists = new Set(
    Array.isArray(profile?.topArtists)
      ? profile.topArtists.slice(0, 3).map((a) => a.canonicalArtist).filter(Boolean)
      : []
  );

  const primaryPool = [];
  const recencyBackfillPool = [];

  for (const c of merged) {
    // Hard filters
    if (c.videoId && (hiddenTrackIds.has(c.videoId) || extraExcludeVids.has(c.videoId))) {
      continue;
    }
    if (c.songKey && (hiddenSongKeys.has(c.songKey) || extraExcludeKeys.has(c.songKey))) {
      continue;
    }
    if (c.canonicalArtist && hiddenArtists.has(c.canonicalArtist)) {
      continue;
    }
    if (c.songKey && moodBlockedSongs.has(c.songKey)) {
      continue;
    }
    if (!allowLiked) {
      if (
        (c.videoId && likedVideoIds.has(c.videoId)) ||
        (c.songKey && likedSongKeys.has(c.songKey))
      ) {
        continue;
      }
    }

    // Soft 7-day recency check
    const lastPlayTs = c.songKey ? recentPlayedMap.get(c.songKey) : undefined;
    let isBackfillRecent = false;
    if (lastPlayTs !== undefined && Number.isFinite(Number(lastPlayTs))) {
      const elapsed = safeNow - Number(lastPlayTs);
      if (elapsed < RECENCY_MIN_BACKFILL_MS) {
        // Played within last 24h -> skip
        continue;
      }
      if (elapsed < RECENCY_PRIMARY_WINDOW_MS) {
        isBackfillRecent = true;
      }
    }

    // Additive multi-seed scoring
    const distinctSeeds = summarizeSeedGroups(c.provenance);
    let rawSeedSum = 0;
    let bestRankInSeed = Infinity;
    for (const sg of distinctSeeds) {
      rawSeedSum += sg.contribution;
      if (sg.rankInSeed < bestRankInSeed) {
        bestRankInSeed = sg.rankInSeed;
      }
    }
    if (!Number.isFinite(bestRankInSeed)) {
      bestRankInSeed = 0;
    }

    const seedScore = Math.min(SEED_SCORE_CAP, rawSeedSum);
    const artistBoost =
      ARTIST_AFFINITY_WEIGHT * (blendedArtistScores.get(c.canonicalArtist) ?? 0);
    const tagBoost = TAG_AFFINITY_WEIGHT * (c.moodTagAffinity || 0);
    const scriptBoost = SCRIPT_BALANCE_WEIGHT * (scriptWeights[c.scriptBucket] ?? 0);
    const recencyPenalty = isBackfillRecent ? RECENCY_BACKFILL_PENALTY : 0;

    // Acoustic feature & genre mood boost (exact songKey first, artist centroid fallback at 0.7x)
    let featureMoodBoost = 0;
    let acousticFit = null;
    let matchedGenre = '';
    let usedArtistFeatureFallback = false;

    const activeMoodSlug =
      profile?.activeMood && profile.activeMood !== 'unspecified'
        ? profile.activeMood
        : null;
    const centroid = profile?.activeMoodCentroid || null;

    if (activeMoodSlug && centroid?.targetVector) {
      const exactFeature =
        profile?.trackFeaturesBySongKey instanceof Map
          ? profile.trackFeaturesBySongKey.get(c.songKey)
          : null;
      const artistFeature =
        !exactFeature && profile?.artistCentroids instanceof Map
          ? profile.artistCentroids.get(c.canonicalArtist)
          : null;
      const featureSource = exactFeature || artistFeature;

      if (featureSource) {
        usedArtistFeatureFallback = !exactFeature && Boolean(artistFeature);
        const confidence = usedArtistFeatureFallback
          ? ARTIST_FEATURE_FALLBACK_WEIGHT
          : 1.0;
        const candVec = normalizeFeatureVector(
          featureSource.vector || featureSource
        );
        const candGenres = Array.isArray(featureSource.genres)
          ? featureSource.genres
          : [];

        acousticFit = computeFeatureSimilarity(candVec, centroid.targetVector);

        let genreOverlap = 0;
        const topGenres = Array.isArray(centroid.topGenres)
          ? centroid.topGenres
          : [];
        if (candGenres.length > 0 && topGenres.length > 0) {
          const topSet = new Set(topGenres.map((g) => String(g).toLowerCase()));
          const hits = candGenres.filter((g) => topSet.has(String(g).toLowerCase()));
          if (hits.length > 0) {
            matchedGenre = hits[0];
            genreOverlap = Math.min(1, hits.length / Math.min(2, topSet.size));
          }
        }
        if (genreOverlap === 0 && candGenres.length > 0) {
          const hintOverlap = computeGenreMoodOverlap(
            candGenres,
            activeMoodSlug,
            candVec
          );
          if (hintOverlap !== null && hintOverlap > 0) {
            genreOverlap = hintOverlap;
            matchedGenre = candGenres[0];
          }
        }

        if (acousticFit !== null || genreOverlap > 0) {
          // L1 similarity across [0, 1] audio features averages ~0.65–0.72 even for mismatched pairs,
          // so center at 0.72 to reward genuine matches (up to +0.45) and gently penalize mismatches (down to -0.25).
          const acousticDelta =
            acousticFit !== null ? (acousticFit - 0.72) * 1.4 : 0;
          const genreDelta = 0.15 * genreOverlap;
          const rawBoost = (acousticDelta + genreDelta) * confidence;
          featureMoodBoost = Math.max(
            FEATURE_MOOD_MAX_PENALTY,
            Math.min(FEATURE_MOOD_MAX_BOOST, rawBoost)
          );
        }
      }
    }

    const finalScore =
      seedScore +
      artistBoost +
      tagBoost +
      scriptBoost +
      featureMoodBoost +
      recencyPenalty;

    const isPureTopArtistSearchHit =
      distinctSeeds.length > 0 &&
      distinctSeeds.every(
        (s) =>
          (s.source === 'artist_search' || s.source === 'top_artist') &&
          top3Artists.has(c.canonicalArtist)
      );

    const explorationEligible =
      !isPureTopArtistSearchHit &&
      (bestRankInSeed >= 4 || !c.canonicalArtist || !top3Artists.has(c.canonicalArtist));

    const scored = {
      ...c,
      distinctSeeds,
      distinctSeedCount: distinctSeeds.length,
      bestRankInSeed,
      seedScore,
      artistBoost,
      tagBoost,
      scriptBoost,
      featureMoodBoost,
      acousticFit,
      matchedGenre,
      usedArtistFeatureFallback,
      recencyPenalty,
      finalScore,
      score: finalScore,
      explorationEligible,
      isBackfillRecent,
      isExploration: false,
    };

    if (isBackfillRecent) {
      recencyBackfillPool.push(scored);
    } else {
      primaryPool.push(scored);
    }
  }

  const compareScoredDesc = (a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    if (b.distinctSeedCount !== a.distinctSeedCount) {
      return b.distinctSeedCount - a.distinctSeedCount;
    }
    const kA = a.songKey || a.videoId;
    const kB = b.songKey || b.videoId;
    return kA < kB ? -1 : kA > kB ? 1 : 0;
  };

  primaryPool.sort(compareScoredDesc);
  recencyBackfillPool.sort(compareScoredDesc);

  // Determine how many primary candidates can actually survive maxPerArtist
  let primaryCapacity = 0;
  const probeArtistCounts = new Map();
  for (const item of primaryPool) {
    const aKey = item.canonicalArtist || item.songKey || item.videoId;
    const count = probeArtistCounts.get(aKey) || 0;
    if (count < safeMaxPerArtist) {
      probeArtistCounts.set(aKey, count + 1);
      primaryCapacity += 1;
    }
  }

  const workingPool =
    primaryCapacity >= safeLimit
      ? primaryPool
      : [...primaryPool, ...recencyBackfillPool];

  if (workingPool.length === 0) return [];

  const exploreTarget = Math.round(safeLimit * safeRatio);
  const exploitTarget = Math.max(0, safeLimit - exploreTarget);

  const artistCounts = new Map();
  const selectedIds = new Set();
  const getArtistBucketKey = (item) =>
    item.canonicalArtist || item.songKey || item.videoId;
  const getUniqueId = (item) => item.songKey || `id::${item.videoId}`;

  const canTake = (item) => {
    const uid = getUniqueId(item);
    if (selectedIds.has(uid)) return false;
    const aKey = getArtistBucketKey(item);
    return (artistCounts.get(aKey) || 0) < safeMaxPerArtist;
  };

  const commitTake = (item, isExploration) => {
    const uid = getUniqueId(item);
    selectedIds.add(uid);
    const aKey = getArtistBucketKey(item);
    artistCounts.set(aKey, (artistCounts.get(aKey) || 0) + 1);
    return {
      ...item,
      isExploration,
    };
  };

  // 1. Select exploitation backbone strictly by descending finalScore
  const exploitPicks = [];
  for (const item of workingPool) {
    if (exploitPicks.length >= exploitTarget) break;
    if (!canTake(item)) continue;
    exploitPicks.push(commitTake(item, false));
  }

  // 2. Select exploration slots via deterministic seeded RNG weighted gently toward positive score
  const effectiveDate = localDate || getLocalDateKey(safeNow);
  const activeMoodSlug = profile?.activeMood || 'unspecified';
  const effectiveSeed =
    rngSeed !== undefined && rngSeed !== null
      ? String(rngSeed)
      : `${effectiveDate}:${activeMoodSlug}:${feedEpoch}`;
  const rng = createSeededRng(effectiveSeed);

  const exploreCandidates = workingPool.filter(
    (item) => item.explorationEligible && !selectedIds.has(getUniqueId(item))
  );

  const explorePicks = [];
  while (explorePicks.length < exploreTarget && exploreCandidates.length > 0) {
    // Filter out candidates whose artist hit maxPerArtist during previous draws
    const eligibleNow = exploreCandidates.filter((item) => canTake(item));
    if (eligibleNow.length === 0) break;

    const weights = eligibleNow.map((item) =>
      Math.max(0.05, 1.0 + Math.max(-0.85, item.finalScore))
    );
    const totalWeight = weights.reduce((acc, w) => acc + w, 0);
    let threshold = rng() * totalWeight;
    let chosen = eligibleNow[eligibleNow.length - 1];

    for (let i = 0; i < eligibleNow.length; i++) {
      threshold -= weights[i];
      if (threshold <= 0) {
        chosen = eligibleNow[i];
        break;
      }
    }

    explorePicks.push(commitTake(chosen, true));
    const chosenUid = getUniqueId(chosen);
    const removeIdx = exploreCandidates.findIndex(
      (c) => getUniqueId(c) === chosenUid
    );
    if (removeIdx !== -1) {
      exploreCandidates.splice(removeIdx, 1);
    }
  }

  // 3. Backfill any unfilled exploration slots from remaining valid exploitation candidates
  for (const item of workingPool) {
    if (exploitPicks.length + explorePicks.length >= safeLimit) break;
    if (!canTake(item)) continue;
    exploitPicks.push(commitTake(item, false));
  }

  // 4. Interleave exploration picks evenly across the shelf (e.g. slots 5, 10, 15, 20)
  const totalSelected = exploitPicks.length + explorePicks.length;
  const reservedExploreSlots = new Set();
  if (explorePicks.length > 0 && totalSelected > 0) {
    for (let i = 1; i <= explorePicks.length; i++) {
      let slot = Math.min(
        totalSelected - 1,
        Math.round((i * totalSelected) / explorePicks.length) - 1
      );
      while (reservedExploreSlots.has(slot) && slot > 0) {
        slot -= 1;
      }
      while (reservedExploreSlots.has(slot) && slot < totalSelected - 1) {
        slot += 1;
      }
      reservedExploreSlots.add(slot);
    }
  }

  const finalFeed = [];
  let exploitCursor = 0;
  let exploreCursor = 0;

  for (let slot = 0; slot < totalSelected; slot++) {
    let picked = null;
    if (reservedExploreSlots.has(slot) && exploreCursor < explorePicks.length) {
      picked = explorePicks[exploreCursor++];
    } else if (exploitCursor < exploitPicks.length) {
      picked = exploitPicks[exploitCursor++];
    } else if (exploreCursor < explorePicks.length) {
      picked = explorePicks[exploreCursor++];
    }

    if (picked) {
      finalFeed.push({
        ...picked,
        rank: finalFeed.length,
        source: picked.distinctSeeds[0]?.source || 'up_next',
        reason: formatReason(picked, profile),
      });
    }
  }

  return finalFeed;
}

/**
 * Builds up to `maxShelves` single-seed `"Because you liked <Track>"` shelves
 * across distinct `canonicalArtist` seeds with at least 3 surviving candidates each.
 */
export function buildBecauseYouLikedShelves({
  candidates = [],
  profile = null,
  maxShelves = 2,
  tracksPerShelf = 8,
  excludeSongKeys = new Set(),
  now = Date.now(),
} = {}) {
  const topSeeds = Array.isArray(profile?.topSeeds) ? profile.topSeeds : [];
  if (topSeeds.length === 0 || !Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const usedSeedArtists = new Set();
  const globalExcludedKeys = new Set(toSet(excludeSongKeys));
  const shelves = [];

  for (const seed of topSeeds) {
    if (shelves.length >= maxShelves) break;
    if (!seed || (!seed.songKey && !seed.videoId)) continue;

    const artistKey = seed.canonicalArtist || seed.songKey;
    if (usedSeedArtists.has(artistKey)) continue;

    const seedCandidates = candidates.filter((c) => {
      if (!c || typeof c !== 'object') return false;
      if (seed.songKey && c.seedSongKey === seed.songKey) return true;
      if (seed.videoId && c.seedVideoId === seed.videoId) return true;
      return false;
    });

    if (seedCandidates.length < 3) continue;

    const shelfExclusions = new Set(globalExcludedKeys);
    if (seed.songKey) shelfExclusions.add(seed.songKey);

    const items = rankCandidates({
      candidates: seedCandidates,
      profile,
      limit: tracksPerShelf,
      maxPerArtist: 2,
      explorationRatio: 0,
      now,
      excludeSongKeys: shelfExclusions,
      excludeVideoIds: seed.videoId ? new Set([seed.videoId]) : null,
    });

    if (items.length < 3) continue;

    usedSeedArtists.add(artistKey);
    for (const item of items) {
      if (item.songKey) globalExcludedKeys.add(item.songKey);
    }

    const displaySeedTitle = seed.title || seed.songKey;
    shelves.push({
      seed,
      shelfId: `because_liked_${seed.videoId || seed.songKey}`,
      title: `Because you liked ${displaySeedTitle}`,
      items,
    });
  }

  return shelves;
}

/**
 * Selects the best next autoplay track from ranked candidates, skipping session-played
 * tracks and preferring an artist different from the immediately preceding track (`recentArtists[0]`).
 */
export function pickAutoplayNext({
  rankedCandidates = [],
  excludeVideoIds = new Set(),
  excludeSongKeys = new Set(),
  recentArtists = [],
} = {}) {
  if (!Array.isArray(rankedCandidates) || rankedCandidates.length === 0) {
    return null;
  }

  const excludedVids = toSet(excludeVideoIds);
  const excludedKeys = toSet(excludeSongKeys);

  let immediatePrevArtist = '';
  if (Array.isArray(recentArtists) && recentArtists.length > 0 && recentArtists[0]) {
    immediatePrevArtist =
      normalizeArtist(recentArtists[0]).canonicalArtist ||
      String(recentArtists[0]).trim().toLowerCase();
  }

  const surviving = [];
  for (const cand of rankedCandidates) {
    if (!cand || typeof cand !== 'object') continue;
    if (cand.videoId && excludedVids.has(cand.videoId)) continue;
    if (cand.songKey && excludedKeys.has(cand.songKey)) continue;
    surviving.push(cand);
  }

  if (surviving.length === 0) {
    return null;
  }

  if (immediatePrevArtist) {
    const differentArtistHit = surviving.find(
      (c) => (c.canonicalArtist || '') !== immediatePrevArtist
    );
    if (differentArtistHit) {
      return differentArtistHit;
    }
  }

  return surviving[0];
}
