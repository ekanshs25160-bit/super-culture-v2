/**
 * Pure, framework-agnostic Spotify-Style Search Ranking & Vibe-Matching helpers.
 * Zero React, DOM, localStorage, Capacitor, or Node built-in imports.
 */

import { buildSongKey, normalizeArtist, normalizeTitle } from './normalize.js';
import { filterCandidateTracks } from './candidates.js';
import { normalizeFeatureVector, computeFeatureSimilarity } from './features.js';

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function getTrackQualityScore(track) {
  const title = String(track?.title || '').toLowerCase();
  const rawArtist = String(
    track?.artist || track?.author || track?.channelTitle || ''
  ).toLowerCase();

  let score = 0;
  // Prefer clean "- Topic" / official audio uploads
  if (rawArtist.includes('- topic')) score += 3;
  if (title.includes('official audio') || title.includes('audio)')) score += 2;
  if (title.includes('official music video') || title.includes('official video')) score += 1;
  // Penalize lyric/live/reaction/cover/remix noise unless query asked for it
  if (/\b(lyrics?|lyric video|reaction|karaoke|cover|live at|live from|unplugged|8d|slowed|reverb|sped up|nightcore)\b/i.test(title)) {
    score -= 2.5;
  }
  if (/\b(teaser|trailer|shorts|#shorts)\b/i.test(title)) {
    score -= 4;
  }
  return score;
}

function getTrackVideoId(track) {
  const raw = track?.videoId ?? track?.id;
  return raw !== undefined && raw !== null ? String(raw).trim() : '';
}

function getTrackFeatureEntry(track, trackFeaturesMap, artistCentroids) {
  const built = buildSongKey(track);
  const songKey = track?.songKey || built?.songKey || '';
  const canonicalArtist = track?.canonicalArtist || built?.canonicalArtist || '';

  const direct =
    trackFeaturesMap instanceof Map
      ? trackFeaturesMap.get(songKey)
      : trackFeaturesMap?.[songKey];
  if (direct) {
    return {
      vector: normalizeFeatureVector(direct.features || direct),
      genres: Array.isArray(direct.genres) ? direct.genres : [],
      confidence: 1.0,
    };
  }

  const artistEntry =
    artistCentroids instanceof Map
      ? artistCentroids.get(canonicalArtist)
      : artistCentroids?.[canonicalArtist];
  if (artistEntry) {
    return {
      vector: normalizeFeatureVector(artistEntry.centroid || artistEntry.features || artistEntry),
      genres: Array.isArray(artistEntry.genres) ? artistEntry.genres : [],
      confidence: 0.65,
    };
  }

  return null;
}

function computeGenreOverlap(genresA, genresB) {
  if (!Array.isArray(genresA) || !Array.isArray(genresB) || genresA.length === 0 || genresB.length === 0) {
    return null;
  }
  const setA = new Set(genresA.map((g) => String(g).trim().toLowerCase()).filter(Boolean));
  const setB = new Set(genresB.map((g) => String(g).trim().toLowerCase()).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return null;
  let shared = 0;
  for (const g of setA) {
    if (setB.has(g)) shared += 1;
  }
  return shared / Math.min(setA.size, setB.size);
}

/**
 * Deduplicates tracks by `videoId` AND canonical `songKey` (preferring clean
 * `- Topic` / official audio uploads over lyric/live/reaction uploads), and ranks
 * by exact title match, starts-with match, artist match, and token overlap.
 */
export function dedupeAndRankSearchTracks(rawTracks, query = '') {
  if (!Array.isArray(rawTracks) || rawTracks.length === 0) return [];

  const qRaw = String(query || '').trim().toLowerCase();
  const qNormTitle = normalizeTitle(qRaw).canonicalTitle || qRaw;
  const qTokens = tokenize(qRaw);
  const queryWantsModifier = /\b(remix|live|acoustic|slowed|reverb|sped up|karaoke|instrumental|cover|lyric)\b/i.test(qRaw);

  // Dedupe by videoId first, keeping highest quality version
  const byVideoId = new Map();
  rawTracks.forEach((track, idx) => {
    if (!track) return;
    const vid = getTrackVideoId(track);
    if (!vid) return;
    const quality = getTrackQualityScore(track);
    const existing = byVideoId.get(vid);
    if (!existing || quality > existing.quality) {
      byVideoId.set(vid, { track, quality, originalIndex: idx });
    }
  });

  // Dedupe by canonical songKey, preferring clean official audio / Topic uploads
  const bySongKey = new Map();
  for (const entry of byVideoId.values()) {
    const { track, quality, originalIndex } = entry;
    const built = buildSongKey(track);
    const key = built?.songKey || `id::${getTrackVideoId(track)}`;
    const existing = bySongKey.get(key);
    if (!existing || quality > existing.quality) {
      bySongKey.set(key, {
        track: {
          ...track,
          videoId: getTrackVideoId(track),
          id: getTrackVideoId(track),
          songKey: key,
          canonicalArtist: built?.canonicalArtist || '',
          canonicalTitle: built?.canonicalTitle || '',
        },
        quality,
        originalIndex,
      });
    }
  }

  const scored = Array.from(bySongKey.values()).map(({ track, quality, originalIndex }) => {
    const titleLower = String(track.title || '').toLowerCase();
    const canonTitle = track.canonicalTitle || normalizeTitle(titleLower).canonicalTitle || '';
    const canonArtist =
      track.canonicalArtist || normalizeArtist(track.artist || '').canonicalArtist || '';
    const artistLower = String(track.artist || '').toLowerCase();
    const combinedTokens = new Set([...tokenize(titleLower), ...tokenize(artistLower)]);

    let score = 0;

    if (qNormTitle) {
      if (canonTitle === qNormTitle) {
        score += 120;
      } else if (canonTitle.startsWith(qNormTitle)) {
        score += 75;
      } else if (canonTitle.includes(qNormTitle)) {
        score += 45;
      }

      if (canonArtist === qRaw || artistLower === qRaw) {
        score += 65;
      } else if (canonArtist.startsWith(qRaw) || artistLower.startsWith(qRaw)) {
        score += 35;
      } else if (artistLower.includes(qRaw)) {
        score += 22;
      }
    }

    if (qTokens.length > 0) {
      let overlap = 0;
      for (const tok of qTokens) {
        if (combinedTokens.has(tok)) overlap += 1;
      }
      score += (overlap / qTokens.length) * 40;
      if (overlap === qTokens.length) {
        score += 18;
      }
    }

    // Demote unrequested remix/cover/lyric clutter
    if (!queryWantsModifier) {
      if (/\b(remix|cover|karaoke|slowed|reverb|sped up|nightcore|reaction|live)\b/i.test(titleLower)) {
        score -= 18;
      }
    }

    // Subtle quality preference and original YouTube rank preservation
    score += quality * 3;
    score += Math.max(0, 10 - originalIndex * 0.35);

    return { track, score, originalIndex };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.originalIndex - b.originalIndex;
  });

  return scored.map((item) => item.track);
}

/**
 * Determines whether the query best matches an Artist or a Song.
 * Returns `{ type: 'artist' | 'track', item }` or `null`.
 */
export function detectTopResult({
  query = '',
  tracks = [],
  artists = [],
  libraryMatches = null,
} = {}) {
  const qNorm = String(query || '').trim().toLowerCase();
  const topTrack = Array.isArray(tracks) && tracks.length > 0 ? tracks[0] : null;
  const topArtist = Array.isArray(artists) && artists.length > 0 ? artists[0] : null;

  if (!topTrack && !topArtist) {
    const libTrack = libraryMatches?.likedSongs?.[0] || libraryMatches?.downloadedTracks?.[0];
    if (libTrack) return { type: 'track', item: libTrack };
    return null;
  }

  if (!qNorm) {
    return topTrack ? { type: 'track', item: topTrack } : { type: 'artist', item: topArtist };
  }

  // Exact or near-exact artist match wins if query doesn't look like a specific song title match
  const topTrackCanonTitle = topTrack
    ? (topTrack.canonicalTitle || normalizeTitle(topTrack.title || '').canonicalTitle || '')
    : '';
  const exactTitleMatch = Boolean(topTrack && topTrackCanonTitle === normalizeTitle(qNorm).canonicalTitle);

  if (topArtist && !exactTitleMatch) {
    const artistNameNorm = normalizeArtist(topArtist.name || '').canonicalArtist || String(topArtist.name || '').toLowerCase();
    const queryArtistNorm = normalizeArtist(qNorm).canonicalArtist || qNorm;
    const isExactArtist = artistNameNorm === queryArtistNorm;
    const isCloseArtist =
      artistNameNorm.startsWith(queryArtistNorm) && queryArtistNorm.length >= 3 && tokenize(qNorm).length <= 3;

    if (isExactArtist || isCloseArtist) {
      return { type: 'artist', item: topArtist };
    }
  }

  if (topTrack) {
    return { type: 'track', item: topTrack };
  }

  return topArtist ? { type: 'artist', item: topArtist } : null;
}

/**
 * Ranks related YouTube Music tracks for the `"Similar to <Song Title>"` section:
 * 1. Filters out non-songs, mixes, podcasts, karaoke, slowed+reverb via `filterCandidateTracks`.
 * 2. Excludes the anchor track and any duplicates already in direct search results.
 * 3. Boosts candidates with high acoustic feature similarity & genre overlap when available,
 *    demotes extreme vibe mismatches (< 0.35 similarity), while preserving `getRelated()` order
 *    as the base signal.
 */
export function rankSimilarSearchTracks({
  anchorTrack,
  relatedTracks = [],
  excludeVideoIds = [],
  excludeSongKeys = [],
  trackFeaturesMap = null,
  artistCentroids = null,
  limit = 16,
} = {}) {
  if (!Array.isArray(relatedTracks) || relatedTracks.length === 0) return [];

  const safeLimit = Math.max(1, Math.min(40, Math.floor(Number(limit) || 16)));
  const excludedVids = new Set(
    (Array.isArray(excludeVideoIds) ? excludeVideoIds : Array.from(excludeVideoIds || []))
      .filter(Boolean)
      .map(String)
  );
  const excludedKeys = new Set(
    (Array.isArray(excludeSongKeys) ? excludeSongKeys : Array.from(excludeSongKeys || []))
      .filter(Boolean)
      .map(String)
  );

  if (anchorTrack) {
    const aVid = getTrackVideoId(anchorTrack);
    const aKey = anchorTrack.songKey || buildSongKey(anchorTrack)?.songKey || '';
    if (aVid) excludedVids.add(aVid);
    if (aKey) excludedKeys.add(aKey);
  }

  const filtered = filterCandidateTracks(relatedTracks);
  const seenVids = new Set(excludedVids);
  const seenKeys = new Set(excludedKeys);
  const deduped = [];

  for (let i = 0; i < filtered.length; i += 1) {
    const track = filtered[i];
    const vid = getTrackVideoId(track);
    if (!vid || seenVids.has(vid)) continue;
    const built = buildSongKey(track);
    const key = track.songKey || built?.songKey || `id::${vid}`;
    if (seenKeys.has(key)) continue;
    seenVids.add(vid);
    seenKeys.add(key);
    deduped.push({
      track: {
        ...track,
        id: vid,
        videoId: vid,
        songKey: key,
        canonicalArtist: built?.canonicalArtist || '',
        canonicalTitle: built?.canonicalTitle || '',
      },
      baseIndex: i,
    });
  }

  const anchorProfile = anchorTrack
    ? getTrackFeatureEntry(anchorTrack, trackFeaturesMap, artistCentroids)
    : null;

  const scored = deduped.map(({ track, baseIndex }) => {
    // Preserve YouTube Music getRelated() order as the base score (1.0 .. ~0.0)
    const baseRankScore = 1.0 - baseIndex / Math.max(1, deduped.length + 2);
    let score = baseRankScore;
    let similarity = null;

    if (anchorProfile) {
      const candProfile = getTrackFeatureEntry(track, trackFeaturesMap, artistCentroids);
      if (candProfile) {
        const featSim = computeFeatureSimilarity(anchorProfile.vector, candProfile.vector);
        const genreOverlap = computeGenreOverlap(anchorProfile.genres, candProfile.genres);

        if (featSim !== null) {
          similarity = featSim;
          const weight = 0.75 * Math.min(anchorProfile.confidence, candProfile.confidence);
          if (featSim < 0.35) {
            // Demote extreme acoustic vibe mismatches
            score -= (0.35 - featSim) * 2.5 + 0.6;
          } else {
            score += (featSim - 0.5) * weight * 2.2;
          }
        }

        if (genreOverlap !== null) {
          score += genreOverlap * 0.35 * candProfile.confidence;
        }
      }
    }

    return {
      track: similarity !== null ? { ...track, vibeSimilarity: Math.round(similarity * 100) / 100 } : track,
      score,
      baseIndex,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.baseIndex - b.baseIndex;
  });

  return scored.slice(0, safeLimit).map((item) => item.track);
}

/**
 * Instant offline case-insensitive token search across Liked Songs,
 * Custom Playlists (playlist name + track titles/artists), and Downloaded Tracks.
 */
export function searchLocalLibrary({
  query = '',
  likedSongs = [],
  playlists = [],
  downloadedTracks = [],
} = {}) {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return {
      likedSongs: [],
      playlists: [],
      downloadedTracks: [],
      totalCount: 0,
    };
  }

  const matchesTokens = (text) => {
    const lower = String(text || '').toLowerCase();
    return tokens.every((tok) => lower.includes(tok));
  };

  const matchedLiked = (Array.isArray(likedSongs) ? likedSongs : []).filter((t) =>
    matchesTokens(`${t?.title || ''} ${t?.artist || ''} ${t?.album || ''}`)
  );

  const matchedPlaylists = (Array.isArray(playlists) ? playlists : []).filter((p) => {
    const pName = String(p?.name || p?.title || '');
    if (matchesTokens(pName)) return true;
    const tracks = Array.isArray(p?.tracks) ? p.tracks : [];
    return tracks.some((t) => matchesTokens(`${t?.title || ''} ${t?.artist || ''}`));
  });

  const matchedDownloaded = (Array.isArray(downloadedTracks) ? downloadedTracks : []).filter((t) =>
    matchesTokens(`${t?.title || ''} ${t?.artist || ''} ${t?.album || ''}`)
  );

  return {
    likedSongs: matchedLiked,
    playlists: matchedPlaylists,
    downloadedTracks: matchedDownloaded,
    totalCount: matchedLiked.length + matchedPlaylists.length + matchedDownloaded.length,
  };
}
