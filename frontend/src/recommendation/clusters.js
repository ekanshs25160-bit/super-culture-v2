/**
 * Deterministic genre & acoustic clustering for Spotify-Daily-Mix-style
 * playable mixes (3–4 cohesive mixes of 35–40 tracks each).
 *
 * Pure ES module with zero React, DOM, storage, Node, or Capacitor dependencies.
 */

import {
  buildSongKey,
  buildRelaxedSongKey,
  normalizeArtist,
  normalizeMood,
} from './normalize.js';
import {
  normalizeFeatureVector,
  computeFeatureSimilarity,
  computeTrackMoodFit,
} from './features.js';
import { getLocalDateKey } from './moodState.js';
import { rankCandidates } from './rank.js';

export const DEFAULT_MAX_CLUSTERS = 4;
export const DEFAULT_SEEDS_PER_CLUSTER = 4;
export const DEFAULT_TRACKS_PER_MIX = 40;
export const DEFAULT_MIX_MAX_PER_ARTIST = 4;
export const MIN_SEEDS_PER_CLUSTER = 2;
export const MAX_SEEDS_PER_ARTIST_IN_CLUSTER = 2;
export const MIN_MIX_TRACKS_TO_SHOW = 5;
export const CLUSTER_CENTROID_SIMILARITY_MIN = 0.55;
export const CLUSTER_CENTROID_EXTREME_MISMATCH_MAX = 0.3;
export const MAX_UNRESOLVED_SEEDS_PER_CLUSTER = 2;

export const GENRE_CLUSTERS = Object.freeze([
  Object.freeze({
    clusterId: 'desi_hiphop',
    label: 'Desi & Punjabi Hip-Hop',
    keywords: Object.freeze([
      'desi hip hop',
      'hindi hip hop',
      'punjabi hip hop',
      'punjabi pop',
      'bhangra',
      'desi',
    ]),
  }),
  Object.freeze({
    clusterId: 'rap_trap',
    label: 'Rap & Trap',
    keywords: Object.freeze([
      'rap',
      'trap',
      'hip hop',
      'drill',
      'sexy drill',
      'pop rap',
      'melodic rap',
      'southern hip hop',
    ]),
  }),
  Object.freeze({
    clusterId: 'bollywood_sufi',
    label: 'Bollywood & Sufi',
    keywords: Object.freeze([
      'bollywood',
      'hindi pop',
      'sufi',
      'qawwali',
      'filmi',
      'modern bollywood',
      'tamil pop',
      'kollywood',
      'indian indie',
    ]),
  }),
  Object.freeze({
    clusterId: 'chill_soft',
    label: 'Chill & Soft',
    keywords: Object.freeze([
      'chill',
      'lo-fi',
      'acoustic',
      'soft',
      'ambient',
      'r&b',
      'soul',
      'indie',
      'dream pop',
      'bedroom pop',
    ]),
  }),
  Object.freeze({
    clusterId: 'pop_dance',
    label: 'Pop & Dance',
    keywords: Object.freeze([
      'pop',
      'dance',
      'edm',
      'house',
      'electronic',
      'synthpop',
      'electro',
    ]),
  }),
  Object.freeze({
    clusterId: 'rock_alt',
    label: 'Rock & Alt',
    keywords: Object.freeze([
      'rock',
      'alternative',
      'metal',
      'punk',
      'grunge',
      'indie rock',
    ]),
  }),
]);

export const GENRE_CLUSTER_MAP = Object.freeze(
  Object.fromEntries(GENRE_CLUSTERS.map((c) => [c.clusterId, c]))
);

function normalizeGenreToken(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeKeywordMatches(genreStr, keyword) {
  const gNorm = genreStr.replace(/-/g, ' ');
  const kNorm = keyword.replace(/-/g, ' ');
  if (genreStr === keyword || gNorm === kNorm) {
    return { matched: true, exact: true, length: kNorm.length };
  }
  // Treat compact spellings such as "lofi" as matching "lo-fi"
  if (
    keyword === 'lo-fi' &&
    genreStr.replace(/[\s-]+/g, '').includes('lofi')
  ) {
    return { matched: true, exact: false, length: kNorm.length };
  }
  if (genreStr.includes(keyword) || gNorm.includes(kNorm)) {
    return { matched: true, exact: false, length: kNorm.length };
  }
  return { matched: false, exact: false, length: 0 };
}

function toFeatureMap(input) {
  const map = new Map();
  if (!input) return map;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      if (k && v && typeof v === 'object') map.set(String(k), v);
    }
    return map;
  }
  if (Array.isArray(input)) {
    for (const rec of input) {
      if (!rec || typeof rec !== 'object') continue;
      const sk = String(rec.songKey || buildSongKey(rec).songKey || '').trim();
      if (sk) map.set(sk, rec);
    }
    return map;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (k && v && typeof v === 'object') map.set(k, v);
    }
  }
  return map;
}

function averageFeatureVectors(vectors) {
  const sums = {};
  const counts = {};
  for (const vec of vectors) {
    if (!vec || typeof vec !== 'object') continue;
    for (const [dim, val] of Object.entries(vec)) {
      const num = Number(val);
      if (!Number.isFinite(num)) continue;
      sums[dim] = (sums[dim] || 0) + num;
      counts[dim] = (counts[dim] || 0) + 1;
    }
  }
  const centroid = {};
  for (const dim of Object.keys(sums)) {
    if (counts[dim] > 0) {
      centroid[dim] = sums[dim] / counts[dim];
    }
  }
  return centroid;
}

function toSet(input) {
  if (input instanceof Set) return input;
  if (Array.isArray(input)) return new Set(input);
  return new Set();
}

function extractDisplayTitleFromSongKey(songKey) {
  if (!songKey || songKey.startsWith('id::')) return '';
  const idx = songKey.indexOf('::');
  if (idx === -1) return '';
  return songKey.slice(idx + 2).trim();
}

function extractArtistFromSongKey(songKey) {
  if (!songKey || songKey.startsWith('id::')) return '';
  const idx = songKey.indexOf('::');
  if (idx === -1) return '';
  return songKey.slice(0, idx).trim();
}

function resolveDisplayArtist(rawArtist, fallbackCanonical) {
  const parsed = normalizeArtist(rawArtist);
  return parsed.primaryArtist || rawArtist || fallbackCanonical || '';
}

function inferClusterFromPlaylistNames(playlistNames) {
  if (!Array.isArray(playlistNames) || playlistNames.length === 0) return null;
  const joined = playlistNames.map((n) => String(n || '').toLowerCase()).join(' ');
  if (!joined.trim()) return null;

  const hints = [
    { clusterId: 'desi_hiphop', regex: /\b(?:desi|punjabi|bhangra|dhh|seedhe|aujla)\b/ },
    { clusterId: 'rap_trap', regex: /\b(?:rap|trap|drill|hip\s*hop|bars|freestyle)\b/ },
    { clusterId: 'bollywood_sufi', regex: /\b(?:bollywood|sufi|hindi|qawwali|filmi|gazal|ghazal|arijit|rahman)\b/ },
    { clusterId: 'chill_soft', regex: /\b(?:chill|soft|lofi|lo-fi|acoustic|sleep|late\s*night|calm|sad|soul|indie|r&b)\b/ },
    { clusterId: 'pop_dance', regex: /\b(?:pop|dance|party|edm|house|club|workout|gym|energetic)\b/ },
    { clusterId: 'rock_alt', regex: /\b(?:rock|metal|punk|grunge|alt|alternative)\b/ },
  ];

  for (const h of hints) {
    if (h.regex.test(joined)) {
      return h.clusterId;
    }
  }
  return null;
}

/**
 * Assigns a track (or artist centroid fallback) to one of the canonical `GENRE_CLUSTERS`.
 * Prefers longer / more specific genre phrases (e.g. `'desi hip hop'` over `'hip hop'`,
 * `'indie rock'` over `'indie'`, `'punjabi pop'` over `'pop'`).
 * Falls back cleanly to normalized Spotify/Exportify acoustic features when genres are empty,
 * and uses source CSV `playlistNames` only as a weak tie-breaker after audio features.
 *
 * @param {object | null | undefined} trackFeature
 * @param {object | null | undefined} [artistCentroid]
 * @returns {{ clusterId: string, label: string, confidence: number }}
 */
export function assignTrackCluster(trackFeature, artistCentroid = null) {
  const trackGenres = Array.isArray(trackFeature?.genres)
    ? trackFeature.genres.map(normalizeGenreToken).filter(Boolean)
    : [];
  const artistGenres = Array.isArray(artistCentroid?.genres)
    ? artistCentroid.genres.map(normalizeGenreToken).filter(Boolean)
    : [];

  const genres = trackGenres.length > 0 ? trackGenres : artistGenres;
  const usedArtistGenreFallback = trackGenres.length === 0 && artistGenres.length > 0;

  if (genres.length > 0) {
    const clusterScores = new Map();
    let totalScore = 0;

    for (const genreStr of genres) {
      let bestMatchLen = 0;
      let hasExact = false;
      const matchesForGenre = [];

      for (const cluster of GENRE_CLUSTERS) {
        let clusterBestLen = 0;
        let clusterExact = false;
        for (const kw of cluster.keywords) {
          const res = normalizeKeywordMatches(genreStr, kw);
          if (!res.matched) continue;
          if (
            res.length > clusterBestLen ||
            (res.length === clusterBestLen && res.exact && !clusterExact)
          ) {
            clusterBestLen = res.length;
            clusterExact = res.exact;
          }
        }
        if (clusterBestLen > 0) {
          matchesForGenre.push({
            clusterId: cluster.clusterId,
            length: clusterBestLen,
            exact: clusterExact,
          });
          if (
            clusterBestLen > bestMatchLen ||
            (clusterBestLen === bestMatchLen && clusterExact && !hasExact)
          ) {
            bestMatchLen = clusterBestLen;
            hasExact = clusterExact;
          }
        }
      }

      if (matchesForGenre.length === 0) continue;

      // Credit only the most specific matching keyword(s) for this genre phrase
      const winners = matchesForGenre.filter(
        (m) => m.length === bestMatchLen && m.exact === hasExact
      );
      const wordWeight = 1 + Math.min(1, bestMatchLen / 16);
      const share = wordWeight / winners.length;

      for (const winner of winners) {
        clusterScores.set(
          winner.clusterId,
          (clusterScores.get(winner.clusterId) || 0) + share
        );
        totalScore += share;
      }
    }

    if (clusterScores.size > 0 && totalScore > 0) {
      let bestCluster = GENRE_CLUSTERS[0];
      let bestScore = -1;
      for (const cluster of GENRE_CLUSTERS) {
        const sc = clusterScores.get(cluster.clusterId) || 0;
        if (sc > bestScore) {
          bestScore = sc;
          bestCluster = cluster;
        }
      }
      const rawConf = Math.min(1, bestScore / totalScore);
      const confidence = Number(
        (usedArtistGenreFallback ? rawConf * 0.8 : rawConf).toFixed(4)
      );
      return {
        clusterId: bestCluster.clusterId,
        label: bestCluster.label,
        confidence,
      };
    }
  }

  // Acoustic fallback when genres are empty or unmatched
  const trackVec = normalizeFeatureVector(trackFeature?.vector || trackFeature);
  const vec =
    Object.keys(trackVec).length > 0
      ? trackVec
      : normalizeFeatureVector(artistCentroid?.vector || artistCentroid);

  const acousticness = vec.acousticness;
  const energy = vec.energy;
  const speechiness = vec.speechiness;
  const danceability = vec.danceability;
  const valence = vec.valence;

  let clusterId = 'pop_dance';
  let confidence = Object.keys(vec).length > 0 ? 0.35 : 0.2;

  if (
    acousticness !== undefined &&
    energy !== undefined &&
    acousticness >= 0.45 &&
    energy <= 0.6
  ) {
    clusterId = 'chill_soft';
    confidence = 0.55;
  } else if (
    energy !== undefined &&
    speechiness !== undefined &&
    energy >= 0.68 &&
    speechiness >= 0.14
  ) {
    clusterId = 'rap_trap';
    confidence = 0.55;
  } else if (
    energy !== undefined &&
    danceability !== undefined &&
    energy >= 0.68 &&
    danceability >= 0.65
  ) {
    clusterId = 'pop_dance';
    confidence = 0.55;
  } else if (energy !== undefined && energy < 0.55) {
    clusterId = 'chill_soft';
    confidence = 0.4;
  } else if (
    valence !== undefined &&
    energy !== undefined &&
    valence <= 0.38 &&
    energy <= 0.62
  ) {
    clusterId = 'chill_soft';
    confidence = 0.42;
  }

  // Weak source CSV playlist-name tie-breaker ONLY when genres & strong audio rules didn't match
  if (confidence <= 0.4) {
    const hintClusterId = inferClusterFromPlaylistNames(trackFeature?.playlistNames);
    if (hintClusterId && GENRE_CLUSTER_MAP[hintClusterId]) {
      clusterId = hintClusterId;
      confidence = 0.32;
    }
  }

  const chosen = GENRE_CLUSTER_MAP[clusterId] || GENRE_CLUSTER_MAP.pop_dance;
  return {
    clusterId: chosen.clusterId,
    label: chosen.label,
    confidence,
  };
}

/**
 * Groups positive-scoring tracks (plus library / imported metadata tracks when play history
 * is sparse) into up to `maxClusters` cohesive genre/acoustic seed groups.
 */
export function buildClusterSeedGroups({
  profile = null,
  trackFeaturesMap = null,
  artistCentroids = null,
  extraTracks = [],
  maxClusters = DEFAULT_MAX_CLUSTERS,
  seedsPerCluster = DEFAULT_SEEDS_PER_CLUSTER,
} = {}) {
  const safeMaxClusters = Math.max(1, Math.floor(Number(maxClusters) || DEFAULT_MAX_CLUSTERS));
  const safeSeedsPerCluster = Math.max(
    1,
    Math.floor(Number(seedsPerCluster) || DEFAULT_SEEDS_PER_CLUSTER)
  );

  const featuresMap = toFeatureMap(
    trackFeaturesMap || profile?.trackFeaturesBySongKey
  );
  const artistsMap = toFeatureMap(artistCentroids || profile?.artistCentroids);

  const hiddenTrackIds = toSet(profile?.hiddenTrackIds);
  const hiddenSongKeys = toSet(profile?.hiddenSongKeys);
  const hiddenArtists = toSet(profile?.hiddenArtists);
  const moodBlockedSongs = toSet(profile?.moodBlockedSongs);
  const blendedSongScores =
    profile?.blendedSongScores instanceof Map
      ? profile.blendedSongScores
      : new Map();
  const blendedArtistScores =
    profile?.blendedArtistScores instanceof Map
      ? profile.blendedArtistScores
      : new Map();

  // Build metadata lookup (canonical + relaxed key) across topSeeds, mostPlayedGlobal, extraTracks, and trackFeaturesMap
  const metaBySongKey = new Map();
  const playableByRelaxedKey = new Map();
  const isPlayableVideoId = (vid) =>
    typeof vid === 'string' && vid.trim().length > 0 && !vid.trim().startsWith('csv-');

  const upsertMeta = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const keyInfo = entry.songKey
      ? {
          songKey: String(entry.songKey).trim(),
          videoId: String(entry.videoId || entry.id || '').trim(),
          canonicalArtist:
            String(entry.canonicalArtist || '').trim().toLowerCase() ||
            normalizeArtist(entry.artist).canonicalArtist,
        }
      : buildSongKey(entry);
    const sk = keyInfo.songKey;
    if (!sk || sk === 'id::') return;

    const prev = metaBySongKey.get(sk) || {
      songKey: sk,
      videoId: '',
      title: '',
      artist: '',
      canonicalArtist: '',
      thumbnail: '',
    };

    const incomingVid = isPlayableVideoId(keyInfo.videoId) ? keyInfo.videoId : '';
    const nextVid = isPlayableVideoId(prev.videoId) ? prev.videoId : incomingVid;
    const nextTitle =
      (typeof entry.title === 'string' && entry.title.trim()) ||
      (typeof entry.name === 'string' && entry.name.trim()) ||
      prev.title ||
      extractDisplayTitleFromSongKey(sk);
    const nextCanonical =
      keyInfo.canonicalArtist ||
      prev.canonicalArtist ||
      extractArtistFromSongKey(sk);
    const nextArtist =
      (typeof entry.artist === 'string' && entry.artist.trim()) ||
      prev.artist ||
      resolveDisplayArtist('', nextCanonical);
    const nextThumb =
      entry.thumbnail || entry.cover || entry.thumbnailUrl || prev.thumbnail || '';

    const merged = {
      songKey: sk,
      videoId: nextVid,
      title: nextTitle,
      artist: nextArtist,
      canonicalArtist: nextCanonical,
      thumbnail: nextThumb,
    };
    metaBySongKey.set(sk, merged);

    const relaxedKey = buildRelaxedSongKey(merged);
    if (relaxedKey && isPlayableVideoId(merged.videoId) && !playableByRelaxedKey.has(relaxedKey)) {
      playableByRelaxedKey.set(relaxedKey, merged);
    }
  };

  if (Array.isArray(profile?.topSeeds)) {
    for (const s of profile.topSeeds) upsertMeta(s);
  }
  if (Array.isArray(profile?.mostPlayedGlobal)) {
    for (const s of profile.mostPlayedGlobal) upsertMeta(s);
  }
  if (Array.isArray(extraTracks)) {
    for (const t of extraTracks) upsertMeta(t);
  }
  for (const rec of featuresMap.values()) {
    upsertMeta(rec);
  }

  // Second pass: inherit playable videoIds onto videoId-less CSV records via relaxed songKey match
  for (const [sk, meta] of metaBySongKey.entries()) {
    if (isPlayableVideoId(meta.videoId)) continue;
    const relaxedKey = buildRelaxedSongKey(meta);
    if (!relaxedKey) continue;
    const playableMatch = playableByRelaxedKey.get(relaxedKey);
    if (playableMatch) {
      metaBySongKey.set(sk, {
        ...meta,
        videoId: playableMatch.videoId,
        thumbnail: meta.thumbnail || playableMatch.thumbnail || '',
      });
    }
  }

  // Assemble candidate pool of unique songKeys with affinity scores
  const candidatesBySongKey = new Map();
  const isBlocked = (meta) => {
    if (!meta?.songKey) return true;
    if (hiddenSongKeys.has(meta.songKey)) return true;
    if (moodBlockedSongs.has(meta.songKey)) return true;
    if (meta.videoId && hiddenTrackIds.has(meta.videoId)) return true;
    if (meta.canonicalArtist && hiddenArtists.has(meta.canonicalArtist)) return true;
    return false;
  };

  for (const [sk, score] of blendedSongScores.entries()) {
    if (!(score > 0)) continue;
    const meta = metaBySongKey.get(sk) || {
      songKey: sk,
      videoId: sk.startsWith('id::') ? sk.slice(4) : '',
      title: extractDisplayTitleFromSongKey(sk),
      artist: resolveDisplayArtist('', extractArtistFromSongKey(sk)),
      canonicalArtist: extractArtistFromSongKey(sk),
      thumbnail: '',
    };
    if (isBlocked(meta)) continue;
    candidatesBySongKey.set(sk, {
      ...meta,
      score,
      affinity: score,
    });
  }

  // Always consider imported Exportify CSV feature rows & extra library tracks at gentle baseline
  // affinity so having 1 active playlist never starves other genres present in track_features.
  for (const [sk, meta] of metaBySongKey.entries()) {
    if (candidatesBySongKey.has(sk) || isBlocked(meta)) continue;
    const artistAff = meta.canonicalArtist
      ? Math.max(0, blendedArtistScores.get(meta.canonicalArtist) || 0)
      : 0;
    const baseline = Math.max(0.25, artistAff * 0.5);
    candidatesBySongKey.set(sk, {
      ...meta,
      score: baseline,
      affinity: baseline,
    });
  }

  const buckets = new Map();
  for (const item of candidatesBySongKey.values()) {
    const exactFeature = featuresMap.get(item.songKey) || null;
    const artistCentroid = item.canonicalArtist
      ? artistsMap.get(item.canonicalArtist) || null
      : null;

    // Require at least some genre or acoustic signal to cluster reliably when not in fallback
    const assignment = assignTrackCluster(exactFeature, artistCentroid);
    let bucket = buckets.get(assignment.clusterId);
    if (!bucket) {
      bucket = {
        clusterId: assignment.clusterId,
        label: assignment.label,
        tracks: [],
        totalAffinity: 0,
        artistWeights: new Map(),
        artistDisplays: new Map(),
        genreCounts: new Map(),
        vectors: [],
      };
      buckets.set(assignment.clusterId, bucket);
    }

    const weightedAffinity = item.affinity * Math.max(0.35, assignment.confidence);
    bucket.tracks.push({
      ...item,
      clusterId: assignment.clusterId,
      clusterConfidence: assignment.confidence,
    });
    bucket.totalAffinity += weightedAffinity;

    if (item.canonicalArtist) {
      bucket.artistWeights.set(
        item.canonicalArtist,
        (bucket.artistWeights.get(item.canonicalArtist) || 0) + item.affinity
      );
      if (!bucket.artistDisplays.has(item.canonicalArtist)) {
        bucket.artistDisplays.set(
          item.canonicalArtist,
          resolveDisplayArtist(item.artist, item.canonicalArtist)
        );
      }
    }

    const vec = normalizeFeatureVector(
      exactFeature?.vector || exactFeature || artistCentroid?.vector || artistCentroid
    );
    if (Object.keys(vec).length > 0) {
      bucket.vectors.push(vec);
    }

    const genreList = Array.isArray(exactFeature?.genres) && exactFeature.genres.length > 0
      ? exactFeature.genres
      : Array.isArray(artistCentroid?.genres)
      ? artistCentroid.genres
      : [];
    for (const rawG of genreList) {
      const g = normalizeGenreToken(rawG);
      if (g) {
        bucket.genreCounts.set(g, (bucket.genreCounts.get(g) || 0) + 1);
      }
    }
  }

  const eligibleBuckets = Array.from(buckets.values()).filter(
    (b) => b.tracks.length >= MIN_SEEDS_PER_CLUSTER
  );

  eligibleBuckets.sort((a, b) => {
    if (b.totalAffinity !== a.totalAffinity) return b.totalAffinity - a.totalAffinity;
    if (b.tracks.length !== a.tracks.length) return b.tracks.length - a.tracks.length;
    return a.clusterId < b.clusterId ? -1 : 1;
  });

  return eligibleBuckets.slice(0, safeMaxClusters).map((bucket) => {
    // Prefer playable seeds (with non-csv videoId) first, then highest affinity, capped at 2 per canonicalArtist
    const sortedTracks = [...bucket.tracks].sort((a, b) => {
      const aHasVid = isPlayableVideoId(a.videoId) ? 1 : 0;
      const bHasVid = isPlayableVideoId(b.videoId) ? 1 : 0;
      if (bHasVid !== aHasVid) return bHasVid - aHasVid;
      if (b.affinity !== a.affinity) return b.affinity - a.affinity;
      return a.songKey < b.songKey ? -1 : 1;
    });

    const seeds = [];
    const artistCount = new Map();
    const seedVectors = [];
    let resolvedInBucket = 0;

    for (const t of sortedTracks) {
      if (seeds.length >= safeSeedsPerCluster) break;
      const aKey = t.canonicalArtist || t.songKey;
      const used = artistCount.get(aKey) || 0;
      if (used >= MAX_SEEDS_PER_ARTIST_IN_CLUSTER) continue;
      artistCount.set(aKey, used + 1);

      const exactFeature = featuresMap.get(t.songKey) || null;
      const artistCentroid = t.canonicalArtist
        ? artistsMap.get(t.canonicalArtist) || null
        : null;
      const seedVec = normalizeFeatureVector(
        exactFeature?.vector || exactFeature || artistCentroid?.vector || artistCentroid
      );
      if (Object.keys(seedVec).length > 0) {
        seedVectors.push(seedVec);
      }

      const hasPlayableVid = isPlayableVideoId(t.videoId);
      if (hasPlayableVid) {
        resolvedInBucket += 1;
      }

      const title = t.title || extractDisplayTitleFromSongKey(t.songKey);
      const primaryArtist = resolveDisplayArtist(t.artist, t.canonicalArtist);
      const query = `${primaryArtist} ${title}`.replace(/\s+/g, ' ').trim();

      seeds.push({
        videoId: hasPlayableVid ? t.videoId : '',
        songKey: t.songKey,
        title,
        artist: t.artist || primaryArtist,
        canonicalArtist: t.canonicalArtist || '',
        thumbnail: t.thumbnail || '',
        score: t.score,
        clusterId: bucket.clusterId,
        reasonHint: 'cluster_seed',
        ...(!hasPlayableVid && query
          ? { query, needsResolve: true }
          : { needsResolve: false }),
      });
    }

    // Limit unresolved metadata-only seed queries to at most 2 per cluster when < 2 playable seeds exist
    if (resolvedInBucket >= MIN_SEEDS_PER_CLUSTER) {
      // Cluster already has >= 2 playable seeds; mark any leftover unresolved seeds as optional
      for (const s of seeds) {
        if (!s.videoId) s.needsResolve = false;
      }
    } else {
      let unresolvedMarked = 0;
      for (const s of seeds) {
        if (s.videoId) continue;
        if (unresolvedMarked < MAX_UNRESOLVED_SEEDS_PER_CLUSTER && s.query) {
          s.needsResolve = true;
          unresolvedMarked += 1;
        } else {
          s.needsResolve = false;
        }
      }
    }

    const topArtists = Array.from(bucket.artistWeights.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
      .slice(0, 3)
      .map(([canonical]) => bucket.artistDisplays.get(canonical) || canonical);

    const genres = Array.from(bucket.genreCounts.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
      .slice(0, 6)
      .map(([g]) => g);

    const centroid =
      seedVectors.length > 0
        ? averageFeatureVectors(seedVectors)
        : averageFeatureVectors(bucket.vectors);

    return {
      clusterId: bucket.clusterId,
      label: bucket.label,
      topArtists,
      seeds,
      centroid,
      genres,
      totalAffinity: Number(bucket.totalAffinity.toFixed(4)),
    };
  });
}

function scoreCandidateClusterMatch(candidate, group, groupSeedKeys, groupSeedVideoIds, featuresMap, artistsMap) {
  if (!candidate || typeof candidate !== 'object') {
    return { eligible: false, similarity: null };
  }

  let fromClusterSeed = false;
  if (candidate.clusterId && candidate.clusterId === group.clusterId) {
    fromClusterSeed = true;
  } else if (candidate.seedSongKey && groupSeedKeys.has(candidate.seedSongKey)) {
    fromClusterSeed = true;
  } else if (candidate.seedVideoId && groupSeedVideoIds.has(candidate.seedVideoId)) {
    fromClusterSeed = true;
  } else if (Array.isArray(candidate.provenance)) {
    for (const p of candidate.provenance) {
      if (
        (p?.seedSongKey && groupSeedKeys.has(p.seedSongKey)) ||
        (p?.seedVideoId && groupSeedVideoIds.has(p.seedVideoId))
      ) {
        fromClusterSeed = true;
        break;
      }
    }
  }

  const keyInfo =
    candidate.songKey && candidate.canonicalArtist
      ? { songKey: candidate.songKey, canonicalArtist: candidate.canonicalArtist }
      : buildSongKey(candidate);

  const exactFeature = keyInfo.songKey ? featuresMap.get(keyInfo.songKey) : null;
  const artistCentroid = keyInfo.canonicalArtist
    ? artistsMap.get(keyInfo.canonicalArtist)
    : null;
  const source = exactFeature || artistCentroid;

  let sim = null;
  if (source) {
    const candVec = normalizeFeatureVector(source.vector || source);
    if (
      Object.keys(candVec).length > 0 &&
      group.centroid &&
      Object.keys(group.centroid).length > 0
    ) {
      sim = computeFeatureSimilarity(candVec, group.centroid);
    }
  }

  // Only hard-drop extreme acoustic mismatches (< 0.30); otherwise use similarity as a ranking tilt.
  if (sim !== null && sim < CLUSTER_CENTROID_EXTREME_MISMATCH_MAX) {
    return { eligible: false, similarity: sim };
  }

  if (fromClusterSeed) {
    return { eligible: true, similarity: sim };
  }

  // If a candidate explicitly came from a DIFFERENT cluster's seed, only pull it across
  // when its own genre metadata directly assigns it to this cluster.
  if (candidate.clusterId && candidate.clusterId !== group.clusterId) {
    const hasGenres =
      (Array.isArray(exactFeature?.genres) && exactFeature.genres.length > 0) ||
      (Array.isArray(artistCentroid?.genres) && artistCentroid.genres.length > 0);
    if (hasGenres) {
      const assigned = assignTrackCluster(exactFeature, artistCentroid);
      if (assigned.clusterId === group.clusterId) {
        return { eligible: true, similarity: sim };
      }
    }
    return { eligible: false, similarity: sim };
  }

  if (!source) {
    return { eligible: false, similarity: null };
  }

  const hasGenres =
    (Array.isArray(exactFeature?.genres) && exactFeature.genres.length > 0) ||
    (Array.isArray(artistCentroid?.genres) && artistCentroid.genres.length > 0);
  if (hasGenres) {
    const assigned = assignTrackCluster(exactFeature, artistCentroid);
    if (assigned.clusterId === group.clusterId) {
      return { eligible: true, similarity: sim };
    }
  }

  if (sim !== null && sim >= CLUSTER_CENTROID_SIMILARITY_MIN) {
    return { eligible: true, similarity: sim };
  }

  return { eligible: false, similarity: sim };
}

/**
 * Ranks candidate pools into 3–4 cohesive, 35–40 track genre-cluster mixes.
 * Reuses `rankCandidates()` with relaxed `maxPerArtist = 4` and deterministic
 * per-cluster exploration seeding. Sorts mixes by acoustic mood fit when `activeMood !== 'unspecified'`.
 */
export function buildGenreClusterMixes({
  clusterGroups = [],
  candidates = [],
  profile = null,
  activeMood: rawMood = 'unspecified',
  tracksPerMix = DEFAULT_TRACKS_PER_MIX,
  maxPerArtist = DEFAULT_MIX_MAX_PER_ARTIST,
  localDate,
  feedEpoch = 0,
  now = Date.now(),
} = {}) {
  if (!Array.isArray(clusterGroups) || clusterGroups.length === 0) {
    return [];
  }

  const activeMood = normalizeMood(rawMood);
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const effectiveDate = localDate || getLocalDateKey(safeNow);
  const safeTracksPerMix = Math.max(
    1,
    Math.floor(Number(tracksPerMix) || DEFAULT_TRACKS_PER_MIX)
  );
  const safeMaxPerArtist = Math.max(
    1,
    Math.floor(Number(maxPerArtist) || DEFAULT_MIX_MAX_PER_ARTIST)
  );

  const featuresMap = toFeatureMap(profile?.trackFeaturesBySongKey);
  const artistsMap = toFeatureMap(profile?.artistCentroids);
  const safeCandidates = Array.isArray(candidates) ? candidates : [];

  const mixes = [];

  for (const group of clusterGroups) {
    if (!group || !group.clusterId) continue;
    const seedList = Array.isArray(group.seeds) ? group.seeds : [];
    const groupSeedKeys = new Set(
      seedList.map((s) => s?.songKey).filter(Boolean)
    );
    const groupSeedVideoIds = new Set(
      seedList.map((s) => s?.videoId).filter(Boolean)
    );

    const clusterCandidates = [];
    const simByKey = new Map();
    for (const cand of safeCandidates) {
      const check = scoreCandidateClusterMatch(
        cand,
        group,
        groupSeedKeys,
        groupSeedVideoIds,
        featuresMap,
        artistsMap
      );
      if (!check.eligible) continue;
      clusterCandidates.push(cand);
      if (check.similarity !== null) {
        const k = cand.songKey || cand.videoId;
        if (k) simByKey.set(k, check.similarity);
      }
    }

    const items = rankCandidates({
      candidates: clusterCandidates,
      profile,
      limit: safeTracksPerMix,
      maxPerArtist: safeMaxPerArtist,
      explorationRatio: 0.2,
      localDate: effectiveDate,
      feedEpoch,
      rngSeed: `${effectiveDate}:${group.clusterId}:${activeMood}:${feedEpoch}`,
      now: safeNow,
      allowLiked: false,
    }).map((item) => {
      const sim = simByKey.get(item.songKey) ?? simByKey.get(item.videoId) ?? null;
      return sim !== null
        ? { ...item, clusterSimilarity: Number(sim.toFixed(4)) }
        : item;
    });

    if (items.length === 0) continue;

    // Gentle centroid similarity tie-breaker so better-fitting tracks float toward the top
    items.sort((a, b) => {
      const bonusA = a.clusterSimilarity !== undefined ? (a.clusterSimilarity - 0.5) * 0.15 : 0;
      const bonusB = b.clusterSimilarity !== undefined ? (b.clusterSimilarity - 0.5) * 0.15 : 0;
      const scoreA = (Number(a.finalScore ?? a.score) || 0) + bonusA;
      const scoreB = (Number(b.finalScore ?? b.score) || 0) + bonusB;
      if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
      return 0;
    });

    let moodFitScore = 0;
    if (activeMood !== 'unspecified') {
      const priorFit = computeTrackMoodFit(
        { vector: group.centroid || {}, genres: group.genres || [] },
        activeMood
      ).score;
      const learnedVec = profile?.activeMoodCentroid?.targetVector;
      const learnedSim =
        learnedVec && Object.keys(learnedVec).length > 0 && group.centroid
          ? computeFeatureSimilarity(group.centroid, learnedVec)
          : null;
      moodFitScore =
        learnedSim !== null
          ? Number((0.5 * priorFit + 0.5 * learnedSim).toFixed(4))
          : Number(priorFit.toFixed(4));
    }

    const subtitle =
      Array.isArray(group.topArtists) && group.topArtists.length > 0
        ? group.topArtists.join(', ')
        : group.label;

    mixes.push({
      id: `mix_${group.clusterId}`,
      clusterId: group.clusterId,
      title: group.label,
      subtitle,
      trackCount: items.length,
      moodFitScore,
      items,
      seedSongKeys: Array.from(groupSeedKeys),
    });
  }

  if (activeMood !== 'unspecified') {
    mixes.sort((a, b) => {
      if (b.moodFitScore !== a.moodFitScore) return b.moodFitScore - a.moodFitScore;
      if (b.trackCount !== a.trackCount) return b.trackCount - a.trackCount;
      return a.clusterId < b.clusterId ? -1 : 1;
    });
  }

  return mixes;
}
