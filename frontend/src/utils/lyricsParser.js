/**
 * Pure, framework-agnostic LRC Lyrics Parser, Binary-Search Sync, and LRCLIB Matcher.
 * Zero React, DOM, localStorage, Capacitor, or Node built-in imports.
 */

import { normalizeTitle, normalizeArtist } from '../recommendation/normalize.js';

const TIMESTAMP_TAG_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_TAG_RE = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/i;
const META_TAG_RE = /^\s*\[(ar|ti|al|au|by|re|ve|length):.*\]\s*$/i;

/**
 * Parses standard LRC text (`[mm:ss.xx]`, `[mm:ss.xxx]`), including multi-timestamp
 * lines like `[00:12.00][01:04.50] Chorus` and `[offset:+500]` header tags.
 * Returns `{ synced: true, lines: [{ timeMs, text }], offsetMs }` sorted ascending by `timeMs`.
 */
/**
 * Strips YouTube upload noise from a track title before querying LRCLIB.
 */
export function sanitizeLyricsTitle(raw) {
  let t = String(raw || '').normalize('NFC');
  t = t.replace(/[(\[]\s*(official\s*(music\s*)?(video|audio|lyric\s*video|visualizer)|lyrics?(\s*video)?|full\s*(song|video)|audio|video|visualizer|hd|4k|hq|remastered(\s*\d{4})?)\s*[)\]]/gi, ' ');
  t = t.replace(/[(\[]\s*(feat\.?|ft\.?|featuring)\s+[^)\]]*[)\]]/gi, ' ');
  t = t.replace(/\s[-–—|]\s*(full\s*song|official.*|lyric.*|audio|video)\s*$/gi, ' ');
  t = t.replace(/\s*\|.*$/, ' ');
  t = t.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * Cleans channel noise and returns only the primary artist.
 */
export function sanitizeLyricsArtist(raw) {
  let a = String(raw || '').normalize('NFC');
  a = a.replace(/\s*-\s*topic\s*$/i, '');
  a = a.replace(/\s*vevo\s*$/i, '');
  a = a.replace(/\s*official(\s*channel)?\s*$/i, '');
  a = a.split(/\s*(?:,|&|;|\sx\s|×|\sfeat\.?\s|\sft\.?\s)\s*/i)[0] || a;
  return a.replace(/\s+/g, ' ').trim();
}

export function parseLrc(lrcText) {
  if (!lrcText || typeof lrcText !== 'string') {
    return { synced: false, lines: [], offsetMs: 0 };
  }

  let offsetMs = 0;
  const parsedLines = [];
  const rawRows = lrcText.split(/\r?\n/);

  for (const row of rawRows) {
    const offsetMatch = row.match(OFFSET_TAG_RE);
    if (offsetMatch) {
      const parsed = Number.parseInt(offsetMatch[1], 10);
      if (Number.isFinite(parsed)) {
        offsetMs = parsed;
      }
      continue;
    }

    if (META_TAG_RE.test(row)) {
      continue;
    }

    TIMESTAMP_TAG_RE.lastIndex = 0;
    const timestamps = [];
    let match = TIMESTAMP_TAG_RE.exec(row);
    while (match !== null) {
      const minutes = Number.parseInt(match[1], 10);
      const seconds = Number.parseInt(match[2], 10);
      const fracRaw = match[3] || '';
      let millis = 0;
      if (fracRaw.length === 1) millis = Number.parseInt(fracRaw, 10) * 100;
      else if (fracRaw.length === 2) millis = Number.parseInt(fracRaw, 10) * 10;
      else if (fracRaw.length === 3) millis = Number.parseInt(fracRaw, 10);
      timestamps.push(minutes * 60_000 + seconds * 1000 + millis);
      match = TIMESTAMP_TAG_RE.exec(row);
    }

    if (timestamps.length === 0) continue;

    const text = row.replace(TIMESTAMP_TAG_RE, '').trim();
    if (!text) continue;

    for (const timeMs of timestamps) {
      // Apply LRC header offset cleanly so positive offset advances lyrics
      parsedLines.push({
        timeMs: Math.max(0, timeMs - offsetMs),
        text,
      });
    }
  }

  if (parsedLines.length === 0) {
    return { synced: false, lines: [], offsetMs };
  }

  parsedLines.sort((a, b) => a.timeMs - b.timeMs);

  return {
    synced: true,
    lines: parsedLines,
    offsetMs,
  };
}

/**
 * Splits non-empty plain lyric text into unsynced line objects.
 */
export function parsePlainLyrics(text) {
  if (!text || typeof text !== 'string') {
    return { synced: false, lines: [] };
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({ timeMs: null, text: line }));

  return {
    synced: false,
    lines,
  };
}

/**
 * Binary search returning the index of the latest lyric line whose
 * `timeMs <= currentTimeMs + offsetMs`. Returns `-1` before the first line.
 */
export function getActiveLyricIndex(lines, currentTimeMs, offsetMs = 0) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  const target = (Number.isFinite(currentTimeMs) ? currentTimeMs : 0) + (Number.isFinite(offsetMs) ? offsetMs : 0);

  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const lineTime = lines[mid]?.timeMs;
    if (typeof lineTime !== 'number') {
      return -1;
    }
    if (lineTime <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return ans;
}

/**
 * Scores an LRCLIB `/api/search` candidate against track metadata.
 * Strongly prefers synced lyrics, normalized title/artist match, and duration diff <= 4s.
 */
export function scoreLrcLibCandidate(candidate, { title = '', artist = '', durationSec = 0 } = {}) {
  if (!candidate || typeof candidate !== 'object') return -Infinity;
  const hasSynced = typeof candidate.syncedLyrics === 'string' && candidate.syncedLyrics.trim().length > 0;
  const hasPlain = typeof candidate.plainLyrics === 'string' && candidate.plainLyrics.trim().length > 0;
  const isInstrumental = Boolean(candidate.instrumental);

  if (!hasSynced && !hasPlain && !isInstrumental) return -Infinity;

  let score = 0;
  if (hasSynced) score += 40;
  else if (hasPlain) score += 10;

  const targetTitle = normalizeTitle(title).canonicalTitle || String(title || '').trim().toLowerCase();
  const candTitle = normalizeTitle(candidate.trackName || candidate.name || '').canonicalTitle || '';
  if (targetTitle && candTitle) {
    if (candTitle === targetTitle) score += 50;
    else if (candTitle.includes(targetTitle) || targetTitle.includes(candTitle)) score += 28;
  }

  const targetArtist = normalizeArtist(artist).canonicalArtist || String(artist || '').trim().toLowerCase();
  const candArtist = normalizeArtist(candidate.artistName || '').canonicalArtist || '';
  if (targetArtist && candArtist) {
    if (candArtist === targetArtist) score += 35;
    else if (candArtist.includes(targetArtist) || targetArtist.includes(candArtist)) score += 20;
  }

  const targetDur = Number(durationSec) || 0;
  const candDur = Number(candidate.duration) || 0;
  if (targetDur > 0 && candDur > 0) {
    const diff = Math.abs(candDur - targetDur);
    // Mild preference only: YouTube videos often have intros, so never reject on duration.
    if (diff <= 4) score += 35;
    else if (diff <= 15) score += 15;
    else if (diff <= 40) score += 5;
  }

  return score;
}
