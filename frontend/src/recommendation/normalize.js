/**
 * Pure, deterministic track, artist, title, script, mood, and time-bucket
 * normalization utilities for Super Culture's on-device recommendation engine.
 *
 * Framework-agnostic ES module with zero runtime or platform dependencies.
 */

const PLACEHOLDER_ARTISTS = new Set([
  'unknown artist',
  'unknown',
  'n/a',
]);

const PLACEHOLDER_TITLES = new Set([
  'unknown title',
  'untitled',
  'untitled track',
]);

export const CANONICAL_MOODS = Object.freeze([
  'energetic',
  'calm',
  'happy',
  'sad',
  'focus',
  'party',
  'romantic',
  'unspecified',
]);

export const TIME_BUCKETS = Object.freeze([
  'morning',
  'afternoon',
  'evening',
  'late_night',
]);

export const SCRIPT_BUCKETS = Object.freeze([
  'devanagari',
  'latin',
  'mixed',
  'other',
]);

const MOOD_SYNONYM_MAP = Object.freeze({
  // Energetic (includes MagicVibe 'Energetic' & 'Tokyo Drive' / 'tokyo-drift', Settings 'Energetic', Backend 'energetic')
  energetic: 'energetic',
  energy: 'energetic',
  workout: 'energetic',
  gym: 'energetic',
  hype: 'energetic',
  hyped: 'energetic',
  pump: 'energetic',
  pumped: 'energetic',
  active: 'energetic',
  intense: 'energetic',
  adrenaline: 'energetic',
  boost: 'energetic',
  drive: 'energetic',
  driving: 'energetic',
  'tokyo-drift': 'energetic',
  'tokyo drift': 'energetic',
  'tokyo drive': 'energetic',
  'tokyo-drive': 'energetic',
  tokyodrift: 'energetic',
  tokyodrive: 'energetic',

  // Calm (includes MagicVibe 'Chill' & 'OLED Cinema' / 'cinema', Settings 'Chill', Backend 'chill')
  calm: 'calm',
  chill: 'calm',
  chilled: 'calm',
  relax: 'calm',
  relaxed: 'calm',
  relaxing: 'calm',
  peaceful: 'calm',
  ambient: 'calm',
  serene: 'calm',
  mellow: 'calm',
  soothing: 'calm',
  sleep: 'calm',
  sleepy: 'calm',
  lofi: 'calm',
  'lo-fi': 'calm',
  'lo fi': 'calm',
  cinema: 'calm',
  'oled cinema': 'calm',
  'oled-cinema': 'calm',
  oledcinema: 'calm',
  acoustic: 'calm',
  zen: 'calm',
  unwind: 'calm',

  // Happy (includes standalone Android overview default 'Euphoric')
  happy: 'happy',
  joy: 'happy',
  joyful: 'happy',
  cheerful: 'happy',
  upbeat: 'happy',
  euphoric: 'happy',
  euphoria: 'happy',
  'feel good': 'happy',
  'feel-good': 'happy',
  feelgood: 'happy',
  'good vibes': 'happy',
  'good-vibes': 'happy',
  positive: 'happy',
  sunny: 'happy',
  bright: 'happy',

  // Sad (includes MagicVibe/Settings 'Melancholic', Backend 'melancholy')
  sad: 'sad',
  melancholic: 'sad',
  melancholy: 'sad',
  heartbreak: 'sad',
  heartbroken: 'sad',
  gloomy: 'sad',
  blue: 'sad',
  blues: 'sad',
  somber: 'sad',
  emotional: 'sad',
  moody: 'sad',
  lonely: 'sad',
  grief: 'sad',
  rainy: 'sad',

  // Focus (includes MagicVibe/Settings 'Focused', Backend 'focus')
  focus: 'focus',
  focused: 'focus',
  study: 'focus',
  studying: 'focus',
  work: 'focus',
  working: 'focus',
  coding: 'focus',
  'deep work': 'focus',
  'deep-work': 'focus',
  deepwork: 'focus',
  concentration: 'focus',
  concentrate: 'focus',
  productive: 'focus',
  productivity: 'focus',
  flow: 'focus',
  reading: 'focus',

  // Party
  party: 'party',
  dance: 'party',
  dancing: 'party',
  club: 'party',
  clubbing: 'party',
  celebrate: 'party',
  celebration: 'party',
  rave: 'party',
  festival: 'party',
  'turn up': 'party',
  'turn-up': 'party',

  // Romantic
  romantic: 'romantic',
  romance: 'romantic',
  love: 'romantic',
  intimate: 'romantic',
  sensual: 'romantic',
  date: 'romantic',
  'date night': 'romantic',
  'date-night': 'romantic',
  passion: 'romantic',
  affection: 'romantic',

  // Explicit unspecified / fallbacks
  unspecified: 'unspecified',
  unknown: 'unspecified',
  none: 'unspecified',
  any: 'unspecified',
  default: 'unspecified',
  expired: 'unspecified',
  'avant-garde curated': 'unspecified',
});

function sanitizeBaseText(str) {
  if (typeof str !== 'string') return '';
  return str
    .normalize('NFC')
    .replace(/[\u2018\u2019\u201B\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function stripArtistChannelNoise(name) {
  let cleaned = sanitizeBaseText(name);
  if (!cleaned) return '';

  let prev;
  do {
    prev = cleaned;
    // Strip trailing YouTube auto-generated "- Topic"
    cleaned = cleaned.replace(/\s*[-–—]\s*topic$/iu, '').trim();

    // Strip trailing Official / Official Channel / Official Artist Channel / Official Music
    cleaned = cleaned
      .replace(
        /\s*(?:[-–—|]\s*)?official(?:\s+(?:youtube\s+)?(?:artist\s+)?channel|\s+music|\s+audio|\s+video)?$/iu,
        (match, offset) => (offset > 0 ? '' : match)
      )
      .trim();

    // Strip VEVO suffix (both attached like "DrakeVEVO" and spaced like "Drake VEVO")
    cleaned = cleaned.replace(/^(.{2,}?)\s*vevo$/iu, '$1').trim();

    // Trim stray leading/trailing separators while preserving symbols inside names (e.g. KR$NA, P!nk)
    cleaned = cleaned.replace(/^[\s\-–—|:;,]+|[\s\-–—|:;,]+$/gu, '').trim();
  } while (cleaned !== prev);

  return cleaned;
}

function canonicalizeArtistToken(displayArtist) {
  const cleaned = stripArtistChannelNoise(displayArtist);
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase().replace(/\s+/gu, ' ').trim();
  if (PLACEHOLDER_ARTISTS.has(lower)) return '';
  return lower;
}

function splitArtistCollaborations(rawSegment) {
  let text = sanitizeBaseText(rawSegment);
  if (!text) return [];

  const extractedBracketed = [];
  // Extract parenthesized/bracketed collaborations first so brackets do not leak into names
  text = text.replace(
    /[([{]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]}]+)[)\]}]/giu,
    (_, inner) => {
      extractedBracketed.push(inner);
      return ' ';
    }
  );

  // Split remaining text on collaboration delimiters:
  // feat., ft., featuring, &, comma, semicolon (Exportify), " x ", " × ", " with "
  const collabSplitRegex =
    /\s+(?:feat\.?|ft\.?|featuring|with|x|×)\s+|\s*&\s*|\s*[,;]\s*/iu;

  const mainParts = text
    .split(collabSplitRegex)
    .map((p) => stripArtistChannelNoise(p))
    .filter(Boolean);

  const bracketParts = extractedBracketed
    .flatMap((seg) => seg.split(collabSplitRegex))
    .map((p) => stripArtistChannelNoise(p))
    .filter(Boolean);

  return [...mainParts, ...bracketParts];
}

/**
 * Normalizes an artist string, artist object, or array of artist objects/strings.
 * Preserves Unicode scripts (Devanagari, Punjabi, Tamil, CJK, etc.).
 *
 * @param {string | Array<string|object> | object | null | undefined} rawArtist
 * @returns {{ primaryArtist: string, canonicalArtist: string, featuredArtists: string[] }}
 */
export function normalizeArtist(rawArtist) {
  if (!rawArtist) {
    return { primaryArtist: '', canonicalArtist: '', featuredArtists: [] };
  }

  let segments = [];

  if (Array.isArray(rawArtist)) {
    for (const entry of rawArtist) {
      if (typeof entry === 'string') {
        segments.push(...splitArtistCollaborations(entry));
      } else if (entry && typeof entry === 'object') {
        const label = entry.name || entry.artist || entry.title || '';
        if (typeof label === 'string') {
          segments.push(...splitArtistCollaborations(label));
        }
      }
    }
  } else if (typeof rawArtist === 'object') {
    const label = rawArtist.name || rawArtist.artist || rawArtist.title || '';
    if (typeof label === 'string') {
      segments = splitArtistCollaborations(label);
    }
  } else if (typeof rawArtist === 'string') {
    segments = splitArtistCollaborations(rawArtist);
  }

  const validParts = [];
  for (const part of segments) {
    const canonical = canonicalizeArtistToken(part);
    if (canonical) {
      validParts.push({ display: part, canonical });
    }
  }

  if (validParts.length === 0) {
    return { primaryArtist: '', canonicalArtist: '', featuredArtists: [] };
  }

  const primaryArtist = validParts[0].display;
  const canonicalArtist = validParts[0].canonical;
  const seen = new Set([canonicalArtist]);
  const featuredArtists = [];

  for (let i = 1; i < validParts.length; i++) {
    const featCanonical = validParts[i].canonical;
    if (featCanonical && !seen.has(featCanonical)) {
      seen.add(featCanonical);
      featuredArtists.push(featCanonical);
    }
  }

  return {
    primaryArtist,
    canonicalArtist,
    featuredArtists,
  };
}

// Bracketed YouTube upload wrappers such as (Official Audio), [Lyrics], (4K), (Full Song), etc.
const BRACKETED_WRAPPER_REGEX = new RegExp(
  String.raw`[\(\[\{]\s*(?:` +
    [
      String.raw`official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?(?:\s*video)?|visualizer|hd|4k)?`,
      String.raw`music\s*video`,
      String.raw`lyric(?:s)?(?:\s*video)?`,
      String.raw`with\s*lyrics`,
      String.raw`full\s*(?:video|audio|song)(?:\s*song)?`,
      String.raw`(?:video|audio)\s*song`,
      String.raw`original\s*audio`,
      String.raw`audio(?:\s*only)?`,
      String.raw`video`,
      String.raw`visualizer`,
      String.raw`vertical\s*video`,
      String.raw`performance\s*video`,
      String.raw`hd`,
      String.raw`hq`,
      String.raw`4k(?:\s*(?:uhd|hdr|remaster(?:ed)?|video))?`,
      String.raw`8k`,
      String.raw`1080p(?:60)?`,
      String.raw`720p`,
      String.raw`uhd`,
      String.raw`dolby\s*atmos`,
    ].join('|') +
    String.raw`)\s*[\)\]\}]`,
  'giu'
);

const TRAILING_DASH_WRAPPER_REGEX = new RegExp(
  String.raw`\s+[-–—]\s*(?:` +
    [
      String.raw`official\s+(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer)`,
      String.raw`music\s+video`,
      String.raw`lyric(?:s)?(?:\s+video)?`,
      String.raw`full\s+(?:video|audio|song)(?:\s+song)?`,
      String.raw`audio(?:\s+only)?`,
      String.raw`visualizer`,
      String.raw`4k(?:\s+uhd)?`,
      String.raw`hd`,
    ].join('|') +
    String.raw`)\s*$`,
  'giu'
);

/**
 * Normalizes a track title: NFC Unicode normalization, featured artist extraction,
 * YouTube upload wrapper removal, pipe channel suffix removal, whitespace collapse, and lowercasing.
 *
 * @param {string | null | undefined} rawTitle
 * @returns {{ canonicalTitle: string, extractedFeatured: string[] }}
 */
export function normalizeTitle(rawTitle) {
  if (typeof rawTitle !== 'string') {
    return { canonicalTitle: '', extractedFeatured: [] };
  }

  let text = sanitizeBaseText(rawTitle);
  if (!text || PLACEHOLDER_TITLES.has(text.toLowerCase())) {
    return { canonicalTitle: '', extractedFeatured: [] };
  }

  const rawFeaturedChunks = [];

  // 1. Extract bracketed featured artists: (feat. X), [ft. X], (featuring X), (with X)
  text = text.replace(
    /[([{]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]}]+)[)\]}]/giu,
    (_, guests) => {
      rawFeaturedChunks.push(guests);
      return ' ';
    }
  );

  // 2. Strip bracketed YouTube upload wrappers repeatedly (handles stacked tags like "[Lyrics] (4K)")
  let prev;
  do {
    prev = text;
    text = text.replace(BRACKETED_WRAPPER_REGEX, ' ');
  } while (text !== prev);

  // 3. Strip "| ..." trailing channel / film / label suffixes (only when non-empty title precedes "|")
  text = text.replace(/^([^|]+?)\s*\|.*$/u, '$1');
  text = text.replace(/^\|+\s*/u, '');

  // 4. Extract unbracketed inline featured artists: "Song feat. Guest", "Song - ft. Guest"
  text = text.replace(
    /(?:\s+[-–—]\s*|\s+)(?:feat\.?|ft\.?|featuring)\s+([^([{|]+)/giu,
    (_, guests) => {
      rawFeaturedChunks.push(guests);
      return ' ';
    }
  );

  // 5. Strip trailing dash wrappers (e.g., "Song - Official Music Video")
  do {
    prev = text;
    text = text.replace(TRAILING_DASH_WRAPPER_REGEX, '');
  } while (text !== prev);

  // 6. Remove empty brackets and stray leading/trailing separators, collapse whitespace, lowercase
  text = text
    .replace(/[([{]\s*[)\]}]/gu, ' ')
    .replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

  if (!text || PLACEHOLDER_TITLES.has(text)) {
    return { canonicalTitle: '', extractedFeatured: [] };
  }

  // Normalize & deduplicate extracted featured artists
  const seenFeatured = new Set();
  const extractedFeatured = [];
  for (const chunk of rawFeaturedChunks) {
    // Strip any wrapper text that might have trailed inside an unbracketed chunk
    const cleanChunk = chunk.replace(TRAILING_DASH_WRAPPER_REGEX, '').trim();
    const parsed = normalizeArtist(cleanChunk);
    const candidates = [parsed.canonicalArtist, ...parsed.featuredArtists].filter(Boolean);
    for (const c of candidates) {
      if (!seenFeatured.has(c)) {
        seenFeatured.add(c);
        extractedFeatured.push(c);
      }
    }
  }

  return {
    canonicalTitle: text,
    extractedFeatured,
  };
}

/**
 * Inspects characters in text and classifies script into:
 * 'devanagari', 'latin', 'mixed' (when both Devanagari and Latin are meaningfully present), or 'other'.
 *
 * @param {string | null | undefined} text
 * @returns {'devanagari' | 'latin' | 'mixed' | 'other'}
 */
export function detectScriptBucket(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return 'other';
  }

  const normalized = text.normalize('NFC');
  const devanagariMatches = normalized.match(/\p{Script=Devanagari}/gu);
  const latinMatches = normalized.match(/\p{Script=Latin}/gu);

  const devCount = devanagariMatches ? devanagariMatches.length : 0;
  const latCount = latinMatches ? latinMatches.length : 0;

  if (devCount === 0 && latCount === 0) {
    return 'other';
  }

  const bothMeaningful =
    (devCount >= 2 && latCount >= 2) || (devCount === 1 && latCount === 1);

  if (bothMeaningful) {
    return 'mixed';
  }

  if (devCount > latCount) {
    return 'devanagari';
  }

  return 'latin';
}

function resolveRawArtistInput(track) {
  if (!track || typeof track !== 'object') return '';

  const hasValidArtistStr =
    typeof track.artist === 'string' &&
    track.artist.trim() !== '' &&
    !PLACEHOLDER_ARTISTS.has(track.artist.trim().toLowerCase());

  if (hasValidArtistStr) {
    // If `track.artists` array has additional collaborators beyond `track.artist`, append them
    if (Array.isArray(track.artists) && track.artists.length > 1) {
      return [track.artist, ...track.artists];
    }
    return track.artist;
  }

  if (Array.isArray(track.artists) && track.artists.length > 0) {
    return track.artists;
  }

  if (track.author) {
    return typeof track.author === 'string' ? track.author : track.author.name || '';
  }

  if (typeof track.channelTitle === 'string' && track.channelTitle.trim()) {
    return track.channelTitle;
  }

  if (typeof track.artist === 'string') {
    return track.artist;
  }

  return '';
}

/**
 * Resolves a human-readable display artist string from any track metadata variant.
 *
 * @param {object} track
 * @returns {string}
 */
export function resolveTrackArtistDisplay(track) {
  if (!track || typeof track !== 'object') return '';
  if (typeof track.artist === 'string' && track.artist.trim()) {
    return sanitizeBaseText(track.artist);
  }
  if (Array.isArray(track.artists) && track.artists.length > 0) {
    const joined = track.artists
      .map((a) => (typeof a === 'string' ? a : a?.name || ''))
      .map((s) => sanitizeBaseText(s))
      .filter(Boolean)
      .join(', ');
    if (joined) return joined;
  }
  if (track.author) {
    const authorName = typeof track.author === 'string' ? track.author : track.author.name || '';
    if (authorName.trim()) return sanitizeBaseText(authorName);
  }
  if (typeof track.channelTitle === 'string' && track.channelTitle.trim()) {
    return sanitizeBaseText(track.channelTitle);
  }
  return '';
}

/**
 * Resolves a human-readable display title string from any track metadata variant.
 *
 * @param {object} track
 * @returns {string}
 */
export function resolveTrackTitleDisplay(track) {
  if (!track || typeof track !== 'object') return '';
  const raw = track.title ?? track.name ?? '';
  return typeof raw === 'string' ? sanitizeBaseText(raw) : '';
}

/**
 * Builds a canonical deduplication key and normalized metadata record for any track shape.
 *
 * @param {object} track
 * @returns {{
 *   videoId: string,
 *   songKey: string,
 *   canonicalArtist: string,
 *   canonicalTitle: string,
 *   featuredArtists: string[],
 *   scriptBucket: 'devanagari' | 'latin' | 'mixed' | 'other'
 * }}
 */
export function buildSongKey(track) {
  const safeTrack = track && typeof track === 'object' ? track : {};

  const rawVideoId = safeTrack.videoId ?? safeTrack.video_id ?? safeTrack.id ?? '';
  const videoId =
    typeof rawVideoId === 'string' || typeof rawVideoId === 'number'
      ? String(rawVideoId).trim()
      : '';

  const rawTitle = safeTrack.title ?? safeTrack.name ?? '';
  const rawArtist = resolveRawArtistInput(safeTrack);

  const { canonicalArtist, featuredArtists: artistFeatured } = normalizeArtist(rawArtist);
  const { canonicalTitle, extractedFeatured } = normalizeTitle(
    typeof rawTitle === 'string' ? rawTitle : ''
  );

  // Merge featured artists without duplicating primary canonicalArtist
  const seenFeatured = new Set();
  const featuredArtists = [];
  for (const feat of [...artistFeatured, ...extractedFeatured]) {
    if (feat && feat !== canonicalArtist && !seenFeatured.has(feat)) {
      seenFeatured.add(feat);
      featuredArtists.push(feat);
    }
  }

  const songKey =
    canonicalArtist && canonicalTitle
      ? `${canonicalArtist}::${canonicalTitle}`
      : `id::${videoId}`;

  const scriptText = [canonicalTitle, canonicalArtist, ...featuredArtists]
    .filter(Boolean)
    .join(' ');
  const fallbackScriptText = `${typeof rawTitle === 'string' ? rawTitle : ''} ${resolveTrackArtistDisplay(safeTrack)}`;
  const scriptBucket = detectScriptBucket(scriptText || fallbackScriptText);

  return {
    videoId,
    songKey,
    canonicalArtist,
    canonicalTitle,
    featuredArtists,
    scriptBucket,
  };
}

/**
 * Builds a relaxed deduplication key (`primaryArtist::coreTitle`) for matching Exportify CSV
 * rows (e.g. `"Bandzo3rd;Seedhe Maut;K28"` / `"Ya Hit (feat. Drake, Travis Scott & Loe Shimmy)"`)
 * against YouTube/library tracks (e.g. `"Bandzo3rd, Seedhe Maut & K28"` / `"Ya Hit"`).
 * Unicode-safe: preserves Devanagari, Punjabi, Tamil, and other non-Latin scripts.
 *
 * @param {object} track
 * @returns {string}
 */
export function buildRelaxedSongKey(track) {
  const safeTrack = track && typeof track === 'object' ? track : {};
  const rawTitle = safeTrack.title ?? safeTrack.name ?? '';
  const rawArtist = resolveRawArtistInput(safeTrack);

  const { canonicalArtist } = normalizeArtist(rawArtist);
  let { canonicalTitle } = normalizeTitle(
    typeof rawTitle === 'string' ? rawTitle : ''
  );

  if (canonicalTitle) {
    // Strip remaining bracketed/parenthesized remix, edit, remaster, live, version tags
    canonicalTitle = canonicalTitle
      .replace(
        /[([{][^)\]}]*(?:remix|rework|edit|remaster(?:ed)?|version|acoustic|instrumental|unplugged|live|slowed|reverb|sped\s*up|mono|stereo|deluxe|bonus|explicit|clean|demo|mix)[^)\]}]*[)\]}]/giu,
        ' '
      )
      .replace(
        /\s*[-–—]\s*(?:(?:19|20)\d{2}\s+)?(?:remaster(?:ed)?|remix|radio\s+edit|edit|acoustic|instrumental|unplugged|live(?:\s+at|\s+from)?.*|version.*|bonus\s+track.*|deluxe.*|explicit|clean|single\s+version|album\s+version)$/giu,
        ''
      )
      // Collapse punctuation to spaces while keeping Unicode letters, combining marks (matras), and numbers
      .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  const relaxedArtist = canonicalArtist
    ? canonicalArtist
        .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
    : '';

  if (!relaxedArtist || !canonicalTitle) {
    return '';
  }
  return `${relaxedArtist}::${canonicalTitle}`;
}

/**
 * Maps all app mood labels, mood objects, and common synonyms to canonical slugs:
 * 'energetic', 'calm', 'happy', 'sad', 'focus', 'party', 'romantic', or 'unspecified'.
 *
 * @param {string | object | null | undefined} rawMood
 * @returns {'energetic' | 'calm' | 'happy' | 'sad' | 'focus' | 'party' | 'romantic' | 'unspecified'}
 */
export function normalizeMood(rawMood) {
  if (rawMood === null || rawMood === undefined) {
    return 'unspecified';
  }

  let moodStr;
  if (typeof rawMood === 'object') {
    if (rawMood.expired === true) return 'unspecified';
    if (typeof rawMood.expiresAt === 'number' && Number.isFinite(rawMood.expiresAt) && rawMood.expiresAt <= Date.now()) {
      return 'unspecified';
    }
    const candidates = [
      rawMood.slug,
      rawMood.mood,
      rawMood.name,
      rawMood.label,
      rawMood.id,
    ];
    moodStr = candidates.find((c) => typeof c === 'string' && c.trim() !== '') || '';
  } else if (typeof rawMood === 'string') {
    moodStr = rawMood;
  } else {
    return 'unspecified';
  }

  const cleaned = sanitizeBaseText(moodStr)
    .toLowerCase()
    // Strip leading/trailing emojis or decorative punctuation if a UI pill string like "⚡ Energetic" is passed
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/[_\s]+/gu, ' ')
    .trim();

  if (!cleaned) {
    return 'unspecified';
  }

  if (Object.prototype.hasOwnProperty.call(MOOD_SYNONYM_MAP, cleaned)) {
    return MOOD_SYNONYM_MAP[cleaned];
  }

  const hyphenNormalized = cleaned.replace(/-+/g, ' ').replace(/\s+/g, ' ').trim();
  if (Object.prototype.hasOwnProperty.call(MOOD_SYNONYM_MAP, hyphenNormalized)) {
    return MOOD_SYNONYM_MAP[hyphenNormalized];
  }

  return 'unspecified';
}

function classifyHourToBucket(hour) {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h >= 5 && h <= 11) return 'morning';
  if (h >= 12 && h <= 16) return 'afternoon';
  if (h >= 17 && h <= 21) return 'evening';
  return 'late_night';
}

/**
 * Derives local time-of-day bucket from a timestamp (ms), Date instance, or explicit override:
 * - 'morning'    (05:00–11:59)
 * - 'afternoon'  (12:00–16:59)
 * - 'evening'    (17:00–21:59)
 * - 'late_night' (22:00–04:59)
 *
 * Supports deterministic testing via:
 * - `timezoneOffsetMinutes` (number matching JS `Date.prototype.getTimezoneOffset()`, e.g. `0` for UTC, `-330` for UTC+05:30)
 * - `Date` instance as first or second argument
 * - `{ localHour }` / `{ hour }` / `{ date }` / `{ timezoneOffsetMinutes }` / `{ utcOffsetMinutes }` options object as second argument
 *
 * @param {number | Date} [timestampMs]
 * @param {number | Date | { localHour?: number, hour?: number, date?: Date, timezoneOffsetMinutes?: number, utcOffsetMinutes?: number }} [timezoneOffsetMinutes]
 * @returns {'morning' | 'afternoon' | 'evening' | 'late_night'}
 */
export function getTimeBucket(timestampMs, timezoneOffsetMinutes) {
  // Options object override for deterministic unit tests
  if (timezoneOffsetMinutes && typeof timezoneOffsetMinutes === 'object') {
    if (timezoneOffsetMinutes instanceof Date) {
      return classifyHourToBucket(timezoneOffsetMinutes.getHours());
    }
    const explicitHour = timezoneOffsetMinutes.localHour ?? timezoneOffsetMinutes.hour;
    if (typeof explicitHour === 'number' && Number.isFinite(explicitHour)) {
      return classifyHourToBucket(explicitHour);
    }
    if (timezoneOffsetMinutes.date instanceof Date) {
      return classifyHourToBucket(timezoneOffsetMinutes.date.getHours());
    }
    if (
      typeof timezoneOffsetMinutes.utcOffsetMinutes === 'number' &&
      Number.isFinite(timezoneOffsetMinutes.utcOffsetMinutes)
    ) {
      const baseMs =
        timestampMs instanceof Date
          ? timestampMs.getTime()
          : Number.isFinite(Number(timestampMs))
          ? Number(timestampMs)
          : Date.now();
      const shifted = new Date(baseMs + timezoneOffsetMinutes.utcOffsetMinutes * 60000);
      return classifyHourToBucket(shifted.getUTCHours());
    }
    if (
      typeof timezoneOffsetMinutes.timezoneOffsetMinutes === 'number' &&
      Number.isFinite(timezoneOffsetMinutes.timezoneOffsetMinutes)
    ) {
      return getTimeBucket(timestampMs, timezoneOffsetMinutes.timezoneOffsetMinutes);
    }
  }

  // Date instance passed directly without numeric offset
  if (timestampMs instanceof Date && typeof timezoneOffsetMinutes !== 'number') {
    return classifyHourToBucket(timestampMs.getHours());
  }

  const baseMs =
    timestampMs instanceof Date
      ? timestampMs.getTime()
      : timestampMs !== null && timestampMs !== undefined && Number.isFinite(Number(timestampMs))
      ? Number(timestampMs)
      : Date.now();

  if (typeof timezoneOffsetMinutes === 'number' && Number.isFinite(timezoneOffsetMinutes)) {
    const shifted = new Date(baseMs - timezoneOffsetMinutes * 60000);
    return classifyHourToBucket(shifted.getUTCHours());
  }

  return classifyHourToBucket(new Date(baseMs).getHours());
}
