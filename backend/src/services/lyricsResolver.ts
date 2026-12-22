import axios from 'axios';
import { ytService } from './ytService.js';

export const LRCLIB_USER_AGENT =
  'SuperCulture/2.0.0 (https://github.com/ekanshs25160-bit/super-culture-v2)';
const LRCLIB_TIMEOUT_MS = 3000;
const LRCLIB_COOLDOWN_MS = 5 * 60 * 1000;

let lrclibCooldownUntil = 0;

/** Clears the LRCLIB network-timeout circuit breaker cooldown. */
export function resetLrclibCircuit(): void {
  lrclibCooldownUntil = 0;
}

export interface LyricsPayload {
  synced: boolean;
  syncedLyrics: string | null;
  plainLyrics: string | null;
  instrumental: boolean;
  source: 'lrclib' | 'ytmusic' | 'none';
  lineCount?: number;
}

export interface LyricsResolution {
  payload: LyricsPayload;
  /** true only when providers legitimately answered (hit or definitive no-lyrics); false if errors made the result unreliable */
  cacheable: boolean;
}

/** Strips YouTube upload noise from a track title before querying LRCLIB. */
export function sanitizeLyricsTitle(raw: string): string {
  let t = String(raw || '').normalize('NFC');
  t = t.replace(/[\(\[]\s*(official\s*(music\s*)?(video|audio|lyric\s*video|visualizer)|lyric(s)?(\s*video)?|full\s*(song|video)|audio|video|visualizer|hd|4k|hq|remastered(\s*\d{4})?)\s*[\)\]]/gi, ' ');
  t = t.replace(/[\(\[]\s*(feat\.?|ft\.?|featuring)\s+[^\)\]]*[\)\]]/gi, ' ');
  t = t.replace(/\s[-–—|]\s*(full\s*song|official.*|lyric.*|audio|video)\s*$/gi, ' ');
  t = t.replace(/\s*\|.*$/, ' ');
  t = t.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

/** Cleans channel noise and returns only the primary artist. */
export function sanitizeLyricsArtist(raw: string): string {
  let a = String(raw || '').normalize('NFC');
  a = a.replace(/\s*-\s*topic\s*$/i, '');
  a = a.replace(/\s*vevo\s*$/i, '');
  a = a.replace(/\s*official(\s*channel)?\s*$/i, '');
  a = a.split(/\s*(?:,|&|;|\sx\s|×|\sfeat\.?\s|\sft\.?\s)\s*/i)[0] || a;
  return a.replace(/\s+/g, ' ').trim();
}

function normalizeForMatch(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function scoreCandidate(
  cand: any,
  want: { title: string; artist: string; duration: number }
): number {
  const hasSynced = Boolean(cand?.syncedLyrics);
  const hasPlain = Boolean(cand?.plainLyrics);
  if (!hasSynced && !hasPlain && !cand?.instrumental) return -Infinity;
  let score = hasSynced ? 40 : hasPlain ? 10 : 0;
  const ct = normalizeForMatch(cand?.trackName || cand?.name);
  const wt = normalizeForMatch(want.title);
  if (ct && wt) {
    if (ct === wt) score += 50;
    else if (ct.includes(wt) || wt.includes(ct)) score += 28;
  }
  const ca = normalizeForMatch(cand?.artistName);
  const wa = normalizeForMatch(want.artist);
  if (ca && wa) {
    if (ca === wa) score += 35;
    else if (ca.includes(wa) || wa.includes(ca)) score += 20;
  }
  // Never hard-reject on duration: YouTube videos often carry intros/outros. Only mild preference.
  const cd = Number(cand?.duration) || 0;
  if (want.duration > 0 && cd > 0) {
    const diff = Math.abs(cd - want.duration);
    if (diff <= 4) score += 25;
    else if (diff <= 15) score += 10;
    else if (diff <= 40) score += 3;
  }
  return score;
}

function toPayload(d: any): LyricsPayload | null {
  if (!d) return null;
  if (d.instrumental === true) {
    return { synced: false, syncedLyrics: null, plainLyrics: null, instrumental: true, source: 'lrclib' };
  }
  if (d.syncedLyrics || d.plainLyrics) {
    return {
      synced: Boolean(d.syncedLyrics),
      syncedLyrics: d.syncedLyrics || null,
      plainLyrics: d.plainLyrics || null,
      instrumental: false,
      source: 'lrclib',
    };
  }
  return null;
}

interface StepResult {
  payload: LyricsPayload | null;
  errored: boolean;
}

async function lrclibGet(url: string, params: Record<string, any>): Promise<{ status: number; data: any } | null> {
  try {
    const res = await axios.get(url, {
      params,
      headers: { 'User-Agent': LRCLIB_USER_AGENT, Accept: 'application/json' },
      timeout: LRCLIB_TIMEOUT_MS,
      validateStatus: () => true,
    });
    return { status: res.status, data: res.data };
  } catch {
    // Trip circuit breaker only on network error / timeout (never on HTTP 404/200)
    lrclibCooldownUntil = Date.now() + LRCLIB_COOLDOWN_MS;
    return null;
  }
}

async function runLrclibChain(
  title: string,
  artist: string,
  duration: number,
  forceRefresh = false
): Promise<StepResult> {
  if (!forceRefresh && Date.now() < lrclibCooldownUntil) {
    return { payload: null, errored: true };
  }

  let errored = false;
  let networkDown = false;
  const mark = (res: { status: number; data: any } | null) => {
    if (!res) {
      errored = true;
      networkDown = true;
    } else if (res.status >= 500 || res.status === 429) {
      errored = true;
    }
  };

  // Step A: exact get whenever title & artist are present (attach duration only if > 0)
  if (title && artist) {
    const params: Record<string, any> = {
      track_name: title,
      artist_name: artist,
      ...(duration > 0 ? { duration: Math.round(duration) } : {}),
    };
    const res = await lrclibGet('https://lrclib.net/api/get', params);
    mark(res);
    if (res && res.status === 200) {
      const p = toPayload(res.data);
      if (p) return { payload: p, errored };
    }
  }

  const pickBest = (list: any[]): LyricsPayload | null => {
    let best: any = null;
    let bestScore = -Infinity;
    for (const cand of list) {
      const s = scoreCandidate(cand, { title, artist, duration });
      if (s > bestScore) {
        bestScore = s;
        best = cand;
      }
    }
    return best ? toPayload(best) : null;
  };

  const toList = (data: any): any[] => {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') return [data];
    return [];
  };

  // Step B: structured search
  if (!networkDown && title) {
    const res = await lrclibGet('https://lrclib.net/api/search', {
      track_name: title,
      ...(artist ? { artist_name: artist } : {}),
    });
    mark(res);
    if (res && res.status === 200) {
      const list = toList(res.data);
      if (list.length > 0) {
        const p = pickBest(list);
        if (p) return { payload: p, errored };
      }
    }
  }

  // Step C: free-text search
  if (!networkDown && (title || artist)) {
    const res = await lrclibGet('https://lrclib.net/api/search', {
      q: `${title} ${artist}`.trim(),
    });
    mark(res);
    if (res && res.status === 200) {
      const list = toList(res.data);
      if (list.length > 0) {
        const p = pickBest(list);
        if (p) return { payload: p, errored };
      }
    }
  }

  return { payload: null, errored };
}

/**
 * LRCLIB (3-step chain with circuit breaker) falling back to YouTube Music ONLY when
 * LRCLIB returns no payload (never called when LRCLIB hits or flags instrumental: true).
 */
export async function resolveLyrics(input: {
  videoId: string;
  title: string;
  artist: string;
  duration: number;
  forceRefresh?: boolean;
}): Promise<LyricsResolution> {
  if (input.forceRefresh) {
    resetLrclibCircuit();
  }

  const title = sanitizeLyricsTitle(input.title);
  const artist = sanitizeLyricsArtist(input.artist);

  const lrc = await runLrclibChain(title, artist, input.duration, Boolean(input.forceRefresh));
  const withCount = (p: LyricsPayload): LyricsPayload => {
    const text = p.syncedLyrics || p.plainLyrics || '';
    return { ...p, lineCount: text ? text.split(/\r?\n/).filter((l) => l.trim()).length : 0 };
  };

  if (lrc.payload) {
    return { payload: withCount(lrc.payload), cacheable: true };
  }

  const yt = input.videoId
    ? await ytService.getLyrics(input.videoId, { title, artist }).catch(() => null)
    : null;
  if (yt?.plainLyrics) {
    return {
      payload: withCount({
        synced: false,
        syncedLyrics: null,
        plainLyrics: yt.plainLyrics,
        instrumental: false,
        source: 'ytmusic',
      }),
      cacheable: true,
    };
  }

  return {
    payload: {
      synced: false,
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: false,
      source: 'none',
      lineCount: 0,
    },
    // If LRCLIB errored (timeout / 5xx), the "miss" is unreliable and must not be cached.
    cacheable: !lrc.errored,
  };
}
