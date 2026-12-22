/**
 * Deterministic acoustic audio-feature & genre mood engine for Exportify CSV metadata.
 * Uses pure statistical math (weighted centroids and L1 similarity) with zero ML training
 * and zero React, DOM, storage, Node, or Capacitor dependencies.
 */

import { normalizeMood, normalizeArtist } from './normalize.js';

export const FEATURE_DIMENSIONS = Object.freeze([
  'danceability',
  'energy',
  'valence',
  'acousticness',
  'instrumentalness',
  'speechiness',
  'tempoNorm',
]);

export const MOOD_KEYS = Object.freeze([
  'energetic',
  'calm',
  'happy',
  'sad',
  'focus',
  'party',
  'romantic',
]);

export const MOOD_FEATURE_PRIORS = Object.freeze({
  energetic: Object.freeze({
    energy: 0.8,
    danceability: 0.72,
    acousticness: 0.12,
    tempoNorm: 0.55,
    valence: 0.6,
  }),
  calm: Object.freeze({
    energy: 0.42,
    acousticness: 0.6,
    speechiness: 0.06,
    tempoNorm: 0.3,
    valence: 0.48,
  }),
  happy: Object.freeze({
    valence: 0.8,
    energy: 0.68,
    danceability: 0.72,
    acousticness: 0.25,
  }),
  sad: Object.freeze({
    valence: 0.22,
    energy: 0.42,
    acousticness: 0.58,
    tempoNorm: 0.32,
  }),
  focus: Object.freeze({
    instrumentalness: 0.45,
    speechiness: 0.05,
    energy: 0.45,
    acousticness: 0.45,
    tempoNorm: 0.35,
  }),
  party: Object.freeze({
    danceability: 0.82,
    energy: 0.8,
    valence: 0.68,
    acousticness: 0.1,
    tempoNorm: 0.52,
  }),
  romantic: Object.freeze({
    valence: 0.48,
    acousticness: 0.55,
    energy: 0.48,
    speechiness: 0.06,
    tempoNorm: 0.34,
  }),
});

/**
 * Deterministic genre keyword -> mood weight dictionary.
 * Values represent affinity in `(0, 1]`. Soft Bollywood / Hindi Pop / Qawwali hints
 * adapt subtly to energy & valence when acoustic features are present.
 */
export const MOOD_GENRE_HINTS = Object.freeze({
  'desi hip hop': Object.freeze({ energetic: 0.95, party: 0.75 }),
  'punjabi hip hop': Object.freeze({ energetic: 0.95, party: 0.85 }),
  trap: Object.freeze({ energetic: 0.9, party: 0.75 }),
  drill: Object.freeze({ energetic: 0.9 }),
  bhangra: Object.freeze({ party: 0.95, energetic: 0.85, happy: 0.7 }),
  rap: Object.freeze({ energetic: 0.85, party: 0.6 }),
  'hip hop': Object.freeze({ energetic: 0.8, party: 0.65 }),
  'hip-hop': Object.freeze({ energetic: 0.8, party: 0.65 }),
  edm: Object.freeze({ party: 0.9, energetic: 0.9 }),
  house: Object.freeze({ party: 0.9, energetic: 0.8, focus: 0.35 }),
  techno: Object.freeze({ energetic: 0.8, party: 0.75, focus: 0.5 }),
  phonk: Object.freeze({ energetic: 0.95, party: 0.6 }),
  rock: Object.freeze({ energetic: 0.85 }),
  metal: Object.freeze({ energetic: 0.95 }),
  punk: Object.freeze({ energetic: 0.9 }),
  reggaeton: Object.freeze({ party: 0.95, energetic: 0.75, happy: 0.6 }),
  afrobeats: Object.freeze({ party: 0.85, happy: 0.8, energetic: 0.65 }),
  disco: Object.freeze({ happy: 0.9, party: 0.9 }),
  funk: Object.freeze({ happy: 0.85, party: 0.75 }),
  'indie pop': Object.freeze({ happy: 0.75, calm: 0.45 }),
  pop: Object.freeze({ happy: 0.65, party: 0.5 }),
  sufi: Object.freeze({ calm: 0.9, romantic: 0.75, sad: 0.5 }),
  acoustic: Object.freeze({ calm: 0.95, romantic: 0.65, sad: 0.5 }),
  'lo-fi': Object.freeze({ calm: 0.9, focus: 0.85 }),
  lofi: Object.freeze({ calm: 0.9, focus: 0.85 }),
  ambient: Object.freeze({ calm: 0.9, focus: 0.95 }),
  downtempo: Object.freeze({ calm: 0.85, focus: 0.65 }),
  chill: Object.freeze({ calm: 0.9, focus: 0.5 }),
  ghazal: Object.freeze({ calm: 0.8, romantic: 0.75, sad: 0.75 }),
  classical: Object.freeze({ focus: 0.95, calm: 0.8 }),
  instrumental: Object.freeze({ focus: 0.95, calm: 0.65 }),
  minimal: Object.freeze({ focus: 0.85, calm: 0.55 }),
  'post-rock': Object.freeze({ focus: 0.8, sad: 0.45 }),
  blues: Object.freeze({ sad: 0.85, calm: 0.5 }),
  emo: Object.freeze({ sad: 0.9 }),
  'r&b': Object.freeze({ romantic: 0.8, calm: 0.6 }),
  rnb: Object.freeze({ romantic: 0.8, calm: 0.6 }),
  soul: Object.freeze({ romantic: 0.8, calm: 0.55 }),
  'soft rock': Object.freeze({ calm: 0.65, romantic: 0.6 }),
  bollywood: Object.freeze({ romantic: 0.5, happy: 0.45, calm: 0.4, party: 0.35 }),
  'hindi pop': Object.freeze({ romantic: 0.5, happy: 0.5, calm: 0.4 }),
  qawwali: Object.freeze({ romantic: 0.65, calm: 0.55, energetic: 0.4 }),
});

export const LEARNED_CENTROID_MAX_BETA = 0.85;
export const LEARNED_CENTROID_RAMP_SAMPLES = 12;
export const ARTIST_FALLBACK_CONFIDENCE = 0.6;

function clamp01(num) {
  if (!Number.isFinite(num)) return null;
  if (num < 0) return 0;
  if (num > 1) return 1;
  return num;
}

function toFiniteOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalizes raw Exportify / Spotify audio feature fields into a clean `[0, 1]` vector,
 * omitting missing or non-numeric dimensions and mapping `tempo` via `(tempo - 60) / 140`.
 *
 * @param {object | null | undefined} rawFeatures
 * @returns {Record<string, number>}
 */
export function normalizeFeatureVector(rawFeatures) {
  if (!rawFeatures || typeof rawFeatures !== 'object') {
    return {};
  }

  const vec = {};
  for (const dim of [
    'danceability',
    'energy',
    'valence',
    'acousticness',
    'instrumentalness',
    'speechiness',
  ]) {
    const val = toFiniteOrNull(rawFeatures[dim]);
    if (val !== null) {
      vec[dim] = clamp01(val);
    }
  }

  const explicitTempoNorm = toFiniteOrNull(rawFeatures.tempoNorm);
  if (explicitTempoNorm !== null) {
    vec.tempoNorm = clamp01(explicitTempoNorm);
  } else {
    const tempo = toFiniteOrNull(rawFeatures.tempo);
    if (tempo !== null && tempo > 0) {
      vec.tempoNorm = clamp01((tempo - 60) / 140);
    }
  }

  return vec;
}

/**
 * Computes weighted similarity in `[0, 1]` (`1 - meanAbsDiff`) across shared dimensions.
 * Returns `null` if fewer than 2 dimensions overlap.
 *
 * @param {Record<string, number> | null | undefined} vecA
 * @param {Record<string, number> | null | undefined} vecB
 * @param {Record<string, number>} [dimWeights]
 * @returns {number | null}
 */
export function computeFeatureSimilarity(vecA, vecB, dimWeights = null) {
  if (!vecA || !vecB || typeof vecA !== 'object' || typeof vecB !== 'object') {
    return null;
  }

  let sharedCount = 0;
  let weightedDiffSum = 0;
  let weightSum = 0;

  for (const dim of FEATURE_DIMENSIONS) {
    const a = toFiniteOrNull(vecA[dim]);
    const b = toFiniteOrNull(vecB[dim]);
    if (a === null || b === null) continue;

    const w =
      dimWeights && Number.isFinite(Number(dimWeights[dim])) && Number(dimWeights[dim]) > 0
        ? Number(dimWeights[dim])
        : 1;
    sharedCount += 1;
    weightedDiffSum += Math.abs(a - b) * w;
    weightSum += w;
  }

  if (sharedCount < 2 || weightSum <= 0) {
    return null;
  }

  const meanAbsDiff = weightedDiffSum / weightSum;
  return clamp01(1 - meanAbsDiff);
}

/**
 * Computes genre hint overlap score in `[0, 1]` for a canonical mood.
 * Softly modulates `bollywood` / `hindi pop` / `qawwali` using track energy & valence when available.
 *
 * @param {string[]} genres
 * @param {string} activeMood
 * @param {Record<string, number>} [vector]
 * @returns {number | null}
 */
export function computeGenreMoodOverlap(genres, activeMood, vector = null) {
  const mood = normalizeMood(activeMood);
  if (mood === 'unspecified' || !Array.isArray(genres) || genres.length === 0) {
    return null;
  }

  const cleanGenres = genres
    .filter((g) => typeof g === 'string')
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);

  if (cleanGenres.length === 0) {
    return null;
  }

  const energy = toFiniteOrNull(vector?.energy);
  const valence = toFiniteOrNull(vector?.valence);

  let maxScore = 0;
  let hitCount = 0;

  for (const genre of cleanGenres) {
    let score = 0;
    const direct = MOOD_GENRE_HINTS[genre];
    if (direct && typeof direct[mood] === 'number') {
      score = direct[mood];
    } else {
      for (const [kw, weights] of Object.entries(MOOD_GENRE_HINTS)) {
        if (genre.includes(kw) && typeof weights[mood] === 'number') {
          if (weights[mood] > score) score = weights[mood];
        }
      }
    }

    // Soft energy/valence modulation for broad Indian pop/cinema genres
    if (
      score > 0 &&
      (genre.includes('bollywood') ||
        genre.includes('hindi pop') ||
        genre.includes('qawwali'))
    ) {
      if (energy !== null) {
        if ((mood === 'calm' || mood === 'sad' || mood === 'romantic') && energy <= 0.52) {
          score = Math.min(1, score + 0.35);
        } else if ((mood === 'energetic' || mood === 'party') && energy >= 0.68) {
          score = Math.min(1, score + 0.35);
        } else if ((mood === 'calm' || mood === 'sad') && energy >= 0.72) {
          score = Math.max(0.05, score - 0.25);
        }
      }
      if (valence !== null) {
        if (mood === 'happy' && valence >= 0.65) {
          score = Math.min(1, score + 0.25);
        } else if (mood === 'sad' && valence <= 0.35) {
          score = Math.min(1, score + 0.3);
        }
      }
    }

    if (score > 0) {
      hitCount += 1;
      if (score > maxScore) maxScore = score;
    }
  }

  if (hitCount === 0) return 0;
  return clamp01(Math.min(1, maxScore + Math.min(0.15, (hitCount - 1) * 0.08)));
}

/**
 * Scores a track's fit to `activeMood` by combining feature similarity to
 * `MOOD_FEATURE_PRIORS[activeMood]` (80%) and genre hint overlap (20%).
 *
 * @param {object} trackFeature
 * @param {string} [activeMood]
 * @returns {{ score: number, bestMoods: Array<{ mood: string, score: number }> }}
 */
export function computeTrackMoodFit(trackFeature, activeMood = 'unspecified') {
  const vec = normalizeFeatureVector(trackFeature?.vector || trackFeature);
  const genres = Array.isArray(trackFeature?.genres) ? trackFeature.genres : [];

  const scoreSingleMood = (moodSlug) => {
    const prior = MOOD_FEATURE_PRIORS[moodSlug];
    if (!prior) return 0;
    const sim = computeFeatureSimilarity(vec, prior);
    const genreScore = computeGenreMoodOverlap(genres, moodSlug, vec);

    if (sim !== null && genreScore !== null) {
      return clamp01(0.8 * sim + 0.2 * genreScore);
    }
    if (sim !== null) {
      return sim;
    }
    if (genreScore !== null) {
      return genreScore;
    }
    return 0;
  };

  const bestMoods = MOOD_KEYS.map((mood) => ({
    mood,
    score: scoreSingleMood(mood),
  })).sort((a, b) => b.score - a.score);

  const normalizedMood = normalizeMood(activeMood);
  const score =
    normalizedMood !== 'unspecified'
      ? bestMoods.find((m) => m.mood === normalizedMood)?.score ?? 0
      : bestMoods[0]?.score ?? 0;

  return { score, bestMoods };
}

function toFeatureRecordsIterable(trackFeaturesInput) {
  if (!trackFeaturesInput) return [];
  if (trackFeaturesInput instanceof Map) {
    return Array.from(trackFeaturesInput.values());
  }
  if (Array.isArray(trackFeaturesInput)) {
    return trackFeaturesInput;
  }
  if (typeof trackFeaturesInput === 'object') {
    return Object.values(trackFeaturesInput);
  }
  return [];
}

/**
 * Averages numeric audio feature vectors and aggregates top genres per `canonicalArtist`
 * across all imported tracks so new YouTube candidates can inherit an acoustic profile.
 *
 * @param {Map<string, object> | Array<object> | Record<string, object>} trackFeaturesMap
 * @returns {Map<string, { canonicalArtist: string, vector: Record<string, number>, genres: string[], trackCount: number }>}
 */
export function buildArtistFeatureCentroids(trackFeaturesMap) {
  const accumulators = new Map();

  for (const record of toFeatureRecordsIterable(trackFeaturesMap)) {
    if (!record || typeof record !== 'object') continue;
    const canonicalArtist =
      typeof record.canonicalArtist === 'string' && record.canonicalArtist.trim()
        ? record.canonicalArtist.trim().toLowerCase()
        : normalizeArtist(record.artist).canonicalArtist;
    if (!canonicalArtist) continue;

    let entry = accumulators.get(canonicalArtist);
    if (!entry) {
      entry = {
        canonicalArtist,
        dimSums: {},
        dimCounts: {},
        genreCounts: new Map(),
        trackCount: 0,
      };
      accumulators.set(canonicalArtist, entry);
    }

    entry.trackCount += 1;
    const vec = normalizeFeatureVector(record.vector || record);
    for (const [dim, val] of Object.entries(vec)) {
      entry.dimSums[dim] = (entry.dimSums[dim] || 0) + val;
      entry.dimCounts[dim] = (entry.dimCounts[dim] || 0) + 1;
    }

    if (Array.isArray(record.genres)) {
      for (const rawG of record.genres) {
        if (typeof rawG !== 'string') continue;
        const g = rawG.trim().toLowerCase();
        if (g) {
          entry.genreCounts.set(g, (entry.genreCounts.get(g) || 0) + 1);
        }
      }
    }
  }

  const centroids = new Map();
  for (const [canonicalArtist, entry] of accumulators.entries()) {
    const vector = {};
    for (const dim of Object.keys(entry.dimSums)) {
      if (entry.dimCounts[dim] > 0) {
        vector[dim] = entry.dimSums[dim] / entry.dimCounts[dim];
      }
    }
    const genres = Array.from(entry.genreCounts.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
      .slice(0, 6)
      .map(([g]) => g);

    centroids.set(canonicalArtist, {
      canonicalArtist,
      vector,
      genres,
      trackCount: entry.trackCount,
    });
  }

  return centroids;
}

function formatGenreLabel(genre) {
  if (!genre || typeof genre !== 'string') return '';
  return genre
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function buildMoodProfileLabel(targetVector, topGenres) {
  const parts = [];
  const acoustic = toFiniteOrNull(targetVector?.acousticness);
  const energy = toFiniteOrNull(targetVector?.energy);
  const instrumental = toFiniteOrNull(targetVector?.instrumentalness);

  if (acoustic !== null && acoustic >= 0.55) {
    parts.push('Acoustic');
  } else if (energy !== null && energy >= 0.72) {
    parts.push('High-Energy');
  } else if (instrumental !== null && instrumental >= 0.4) {
    parts.push('Instrumental');
  }

  if (Array.isArray(topGenres)) {
    for (const g of topGenres) {
      const label = formatGenreLabel(g);
      if (label && !parts.some((p) => p.toLowerCase() === label.toLowerCase())) {
        parts.push(label);
      }
      if (parts.length >= 3) break;
    }
  }

  return parts.slice(0, 3).join(' · ');
}

/**
 * Learns the user's personal weighted acoustic & genre centroid for `activeMood`,
 * blending smoothly with `MOOD_FEATURE_PRIORS[activeMood]` via `beta = min(0.85, sampleCount / 12)`.
 */
export function buildLearnedMoodCentroid({
  mostPlayedEvents = [],
  trackFeaturesMap = null,
  artistCentroids = null,
  activeMood = 'unspecified',
} = {}) {
  const mood = normalizeMood(activeMood);
  if (mood === 'unspecified') {
    return {
      activeMood: 'unspecified',
      targetVector: {},
      learnedVector: {},
      topGenres: [],
      sampleCount: 0,
      beta: 0,
      topMoodProfileLabel: '',
    };
  }

  const prior = MOOD_FEATURE_PRIORS[mood] || {};
  const featuresMap =
    trackFeaturesMap instanceof Map
      ? trackFeaturesMap
      : new Map(
          toFeatureRecordsIterable(trackFeaturesMap)
            .filter((r) => r && r.songKey)
            .map((r) => [r.songKey, r])
        );
  const artistsMap =
    artistCentroids instanceof Map
      ? artistCentroids
      : buildArtistFeatureCentroids(featuresMap);

  const dimWeightedSums = {};
  const dimWeightTotals = {};
  const genreWeights = new Map();
  let sampleCount = 0;

  if (Array.isArray(mostPlayedEvents)) {
    for (const item of mostPlayedEvents) {
      if (!item || typeof item !== 'object') continue;
      const songKey = typeof item.songKey === 'string' ? item.songKey.trim() : '';
      const canonicalArtist =
        typeof item.canonicalArtist === 'string' && item.canonicalArtist.trim()
          ? item.canonicalArtist.trim().toLowerCase()
          : normalizeArtist(item.artist).canonicalArtist;

      const baseWeight = Number.isFinite(Number(item.weight))
        ? Number(item.weight)
        : Number.isFinite(Number(item.plays))
        ? Number(item.plays)
        : 1;
      if (baseWeight <= 0) continue;

      let sourceVec = null;
      let sourceGenres = [];
      let confidence = 1.0;

      const exactRecord = songKey ? featuresMap.get(songKey) : null;
      if (exactRecord) {
        sourceVec = normalizeFeatureVector(exactRecord.vector || exactRecord);
        sourceGenres = Array.isArray(exactRecord.genres) ? exactRecord.genres : [];
        confidence = 1.0;
      } else if (canonicalArtist && artistsMap.has(canonicalArtist)) {
        const artistEntry = artistsMap.get(canonicalArtist);
        sourceVec = artistEntry.vector || {};
        sourceGenres = Array.isArray(artistEntry.genres) ? artistEntry.genres : [];
        confidence = ARTIST_FALLBACK_CONFIDENCE;
      }

      if (!sourceVec || (Object.keys(sourceVec).length === 0 && sourceGenres.length === 0)) {
        continue;
      }

      const effectiveWeight = baseWeight * confidence;
      sampleCount += effectiveWeight;

      for (const [dim, val] of Object.entries(sourceVec)) {
        dimWeightedSums[dim] = (dimWeightedSums[dim] || 0) + val * effectiveWeight;
        dimWeightTotals[dim] = (dimWeightTotals[dim] || 0) + effectiveWeight;
      }

      for (const rawG of sourceGenres) {
        if (typeof rawG !== 'string') continue;
        const g = rawG.trim().toLowerCase();
        if (g) {
          genreWeights.set(g, (genreWeights.get(g) || 0) + effectiveWeight);
        }
      }
    }
  }

  const learnedVector = {};
  for (const dim of Object.keys(dimWeightedSums)) {
    if (dimWeightTotals[dim] > 0) {
      learnedVector[dim] = dimWeightedSums[dim] / dimWeightTotals[dim];
    }
  }

  const beta =
    sampleCount > 0
      ? Math.min(LEARNED_CENTROID_MAX_BETA, sampleCount / LEARNED_CENTROID_RAMP_SAMPLES)
      : 0;

  const targetVector = {};
  const allDims = new Set([...Object.keys(prior), ...Object.keys(learnedVector)]);
  for (const dim of allDims) {
    const pVal = toFiniteOrNull(prior[dim]);
    const lVal = toFiniteOrNull(learnedVector[dim]);
    if (pVal !== null && lVal !== null) {
      targetVector[dim] = (1 - beta) * pVal + beta * lVal;
    } else if (lVal !== null) {
      targetVector[dim] = lVal;
    } else if (pVal !== null) {
      targetVector[dim] = pVal;
    }
  }

  const topGenres = Array.from(genreWeights.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
    .slice(0, 5)
    .map(([g]) => g);

  return {
    activeMood: mood,
    targetVector,
    learnedVector,
    topGenres,
    sampleCount: Number(sampleCount.toFixed(4)),
    beta,
    topMoodProfileLabel: buildMoodProfileLabel(targetVector, topGenres),
  };
}
