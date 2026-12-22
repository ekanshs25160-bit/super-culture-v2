import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Mic2, Search, X, RotateCcw, Minus, Plus, Music2, WifiOff, Loader2 } from 'lucide-react';
import { useAudio, useAudioProgress } from '../../hooks/useAudio';
import { useUiStore } from '../../store/useUiStore';
import { parseLrc, parsePlainLyrics, getActiveLyricIndex } from '../../utils/lyricsParser';
import {
  fetchLyricsForCurrentTrack,
  searchAlternateLyricsClient,
  saveCustomLyricsForTrack,
  saveLyricsOffset,
} from '../../services/lyricsClient';

export default function LyricsPanel({ onClose, compact = false }) {
  const { currentTrack, seekTo, showToast } = useAudio();
  const { currentTime } = useAudioProgress();
  const offlineModeEnabled = useUiStore((s) => s.offlineModeEnabled);

  const videoId = currentTrack?.videoId || currentTrack?.id || '';
  const [record, setRecord] = useState(null);
  const [loading, setLoading] = useState(false);
  const [offsetMs, setOffsetMs] = useState(0);
  const [autoScroll, setAutoScroll] = useState(true);
  const [showPicker, setShowPicker] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);

  const scrollRef = useRef(null);
  const activeLineRef = useRef(null);
  const autoScrollTimerRef = useRef(null);
  const reqSeqRef = useRef(0);
  const trackRef = useRef(currentTrack);
  trackRef.current = currentTrack;

  const loadLyrics = useCallback(
    (forceRefresh = false) => {
      const track = trackRef.current;
      const vid = track?.videoId || track?.id || '';
      if (!vid) {
        setRecord(null);
        setOffsetMs(0);
        return;
      }

      const seq = reqSeqRef.current + 1;
      reqSeqRef.current = seq;
      setLoading(true);
      setShowPicker(false);
      setSearchResults([]);
      setAutoScroll(true);

      fetchLyricsForCurrentTrack(track, { forceRefresh })
        .then((res) => {
          if (reqSeqRef.current !== seq) return;
          setRecord(res);
          setOffsetMs(Number(res?.offsetMs) || 0);
        })
        .catch(() => {
          if (reqSeqRef.current === seq) setRecord({ failed: true, source: 'none' });
        })
        .finally(() => {
          if (reqSeqRef.current === seq) setLoading(false);
        });
    },
    []
  );

  useEffect(() => {
    loadLyrics(false);
  }, [videoId, loadLyrics]);

  const parsed = useMemo(() => {
    if (!record) return { synced: false, lines: [] };
    if (record.synced && record.syncedLyrics) {
      return parseLrc(record.syncedLyrics);
    }
    if (record.plainLyrics) {
      return parsePlainLyrics(record.plainLyrics);
    }
    return { synced: false, lines: [] };
  }, [record]);

  const activeIndex = useMemo(() => {
    if (!parsed.synced || parsed.lines.length === 0) return -1;
    return getActiveLyricIndex(parsed.lines, currentTime * 1000, offsetMs);
  }, [parsed, currentTime, offsetMs]);

  useEffect(() => {
    if (!autoScroll || !parsed.synced || activeIndex < 0) return;
    activeLineRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [activeIndex, autoScroll, parsed.synced]);

  useEffect(() => {
    return () => {
      if (autoScrollTimerRef.current) clearTimeout(autoScrollTimerRef.current);
    };
  }, []);

  const handleManualScroll = useCallback(() => {
    if (!parsed.synced) return;
    setAutoScroll(false);
    if (autoScrollTimerRef.current) clearTimeout(autoScrollTimerRef.current);
    autoScrollTimerRef.current = setTimeout(() => {
      setAutoScroll(true);
    }, 4000);
  }, [parsed.synced]);

  const handleResync = () => {
    if (autoScrollTimerRef.current) clearTimeout(autoScrollTimerRef.current);
    setAutoScroll(true);
    activeLineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const handleOffsetChange = async (deltaMs) => {
    if (!videoId) return;
    const next = Math.max(-10000, Math.min(10000, offsetMs + deltaMs));
    setOffsetMs(next);
    await saveLyricsOffset(videoId, next);
  };

  const handleOffsetReset = async () => {
    if (!videoId) return;
    setOffsetMs(0);
    await saveLyricsOffset(videoId, 0);
  };

  const handleLineClick = (line) => {
    if (!parsed.synced || typeof line?.timeMs !== 'number') return;
    const targetSec = Math.max(0, (line.timeMs - offsetMs) / 1000);
    seekTo(targetSec);
  };

  const handleSearchAlternate = async (e) => {
    e?.preventDefault?.();
    const q = (searchQuery || `${currentTrack?.title || ''} ${currentTrack?.artist || ''}`).trim();
    if (!q) return;
    setSearching(true);
    try {
      const results = await searchAlternateLyricsClient(q);
      setSearchResults(results);
    } finally {
      setSearching(false);
    }
  };

  const handleBindAlternate = async (candidate) => {
    if (!videoId || !candidate) return;
    const saved = await saveCustomLyricsForTrack(videoId, candidate);
    if (saved) {
      setRecord({ ...saved, cached: false });
      setShowPicker(false);
      setAutoScroll(true);
      showToast('Updated lyrics for this track');
    }
  };

  const sourceLabel = (() => {
    if (!record) return '';
    if (record.source === 'offline_miss') return 'Offline';
    if (record.cached && record.source === 'lrclib') {
      return record.synced ? 'Offline Cached · LRCLIB' : 'Offline Cached';
    }
    if (record.source === 'lrclib') return record.synced ? 'LRCLIB Synced' : 'LRCLIB Plain';
    if (record.source === 'ytmusic') return 'YouTube Music';
    return 'No Source';
  })();

  if (!currentTrack) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center text-[#8A8A8E]">
        <Mic2 className="w-8 h-8 mb-3 opacity-50" aria-hidden="true" />
        <p className="text-sm font-medium text-[#F4F4F2]">No Track Playing</p>
        <p className="text-xs mt-1">Play a song to view synced lyrics.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 w-full relative">
      {/* Header */}
      {!compact && (
        <div className="flex items-center justify-between gap-2 pb-3 mb-2 border-b border-white/10 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Mic2 className="w-4 h-4 text-[#1ED760] shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[#F4F4F2] truncate">{currentTrack.title}</p>
              <p className="text-[11px] text-[#8A8A8E] truncate">{currentTrack.artist}</p>
            </div>
          </div>
          {onClose && (
            <button
              onClick={onClose}
              aria-label="Close lyrics panel"
              className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#F4F4F2] shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Wrong Lyrics Search Drawer */}
      {showPicker && (
        <div className="mb-3 p-3 rounded-2xl bg-white/[0.06] border border-white/10 shrink-0 space-y-2.5">
          <form onSubmit={handleSearchAlternate} className="flex items-center gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`${currentTrack.title} ${currentTrack.artist}`}
              className="flex-1 min-w-0 bg-black/40 border border-white/15 rounded-full px-3 py-1.5 text-xs text-[#F4F4F2] outline-none focus:border-[#1ED760]"
            />
            <button
              type="submit"
              disabled={searching || offlineModeEnabled}
              className="sc-pill px-3 py-1.5 bg-[#1ED760] text-[#0B0B0C] text-xs font-semibold shrink-0 cursor-pointer disabled:opacity-40"
            >
              {searching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Find'}
            </button>
            <button
              type="button"
              onClick={() => setShowPicker(false)}
              className="w-7 h-7 rounded-full bg-white/10 flex items-center justify-center text-[#8A8A8E] hover:text-white shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </form>

          {offlineModeEnabled && (
            <p className="text-[11px] text-amber-300 flex items-center gap-1.5">
              <WifiOff className="w-3 h-3 shrink-0" />
              <span>Disable Offline Mode to search alternate lyrics.</span>
            </p>
          )}

          {searchResults.length > 0 && (
            <div className="max-h-40 overflow-y-auto no-scrollbar space-y-1">
              {searchResults.map((cand) => (
                <button
                  key={`${cand.id}-${cand.trackName}`}
                  onClick={() => handleBindAlternate(cand)}
                  className="w-full text-left p-2 rounded-xl bg-white/[0.04] hover:bg-white/10 transition flex items-center justify-between gap-2 cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-[#F4F4F2] truncate">{cand.trackName}</p>
                    <p className="text-[10px] text-[#8A8A8E] truncate">
                      {cand.artistName}
                      {cand.duration ? ` · ${Math.round(cand.duration)}s` : ''}
                    </p>
                  </div>
                  <span
                    className={`text-[9px] px-1.5 py-0.5 rounded-full shrink-0 ${
                      cand.synced
                        ? 'bg-[#1ED760]/20 text-[#1ED760]'
                        : 'bg-white/10 text-[#8A8A8E]'
                    }`}
                  >
                    {cand.instrumental ? 'Instrumental' : cand.synced ? 'Synced' : 'Plain'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Lyrics Canvas */}
      <div
        ref={scrollRef}
        onScroll={handleManualScroll}
        onTouchStart={handleManualScroll}
        className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-2 py-6 relative"
      >
        {loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-[#8A8A8E]">
            <Loader2 className="w-6 h-6 animate-spin text-[#1ED760]" />
            <p className="text-xs">Loading lyrics...</p>
          </div>
        ) : record?.instrumental ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-center">
            <div className="w-12 h-12 rounded-full bg-[#1ED760]/15 border border-[#1ED760]/30 flex items-center justify-center">
              <Music2 className="w-6 h-6 text-[#1ED760]" />
            </div>
            <p className="text-sm font-semibold text-[#F4F4F2]">Instrumental Track</p>
            <p className="text-xs text-[#8A8A8E]">No vocals detected for this recording.</p>
          </div>
        ) : parsed.lines.length > 0 ? (
          <div className="space-y-4 pb-12">
            {parsed.lines.map((line, idx) => {
              const isActive = parsed.synced && idx === activeIndex;
              const isPast = parsed.synced && activeIndex > -1 && idx < activeIndex;
              return (
                <p
                  key={`${idx}-${line.timeMs ?? 'plain'}`}
                  ref={isActive ? activeLineRef : null}
                  onClick={() => handleLineClick(line)}
                  className={`transition-all duration-200 leading-relaxed select-text ${
                    parsed.synced ? 'cursor-pointer hover:text-[#F4F4F2]' : ''
                  } ${
                    isActive
                      ? 'text-lg sm:text-xl font-bold text-[#F4F4F2] scale-[1.01] origin-left'
                      : isPast
                      ? 'text-base sm:text-lg font-medium text-[#8A8A8E]/70'
                      : 'text-base sm:text-lg font-medium text-[#8A8A8E]'
                  }`}
                >
                  {line.text}
                </p>
              );
            })}
          </div>
        ) : (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-center px-4">
            <Mic2 className="w-8 h-8 text-[#8A8A8E]/50" />
            <p className="text-sm font-medium text-[#F4F4F2]">
              {record?.source === 'offline_miss'
                ? 'Lyrics Not Cached Offline'
                : record?.failed
                ? 'Could Not Load Lyrics'
                : 'No Lyrics Found'}
            </p>
            <p className="text-xs text-[#8A8A8E]">
              {record?.source === 'offline_miss'
                ? 'Disable Offline Mode or play online once to cache lyrics.'
                : record?.failed
                ? 'Lyrics providers were unreachable. Check your connection and retry.'
                : 'Try Retry, or search manually with "Wrong lyrics?" below.'}
            </p>
            {record?.source !== 'offline_miss' && (
              <button
                onClick={() => loadLyrics(true)}
                className="mt-2 sc-pill px-4 py-1.5 bg-[#1ED760] text-[#0B0B0C] text-xs font-semibold cursor-pointer"
              >
                Retry
              </button>
            )}
          </div>
        )}
      </div>

      {/* Floating Re-sync Pill */}
      {parsed.synced && !autoScroll && (
        <button
          onClick={handleResync}
          className="absolute bottom-14 right-3 sc-pill px-3 py-1.5 bg-[#1ED760] text-[#0B0B0C] text-[11px] font-semibold shadow-lg cursor-pointer"
        >
          Sync
        </button>
      )}

      {/* Footer Controls */}
      <div className="pt-2.5 mt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          {sourceLabel && (
            <span className="px-2 py-0.5 rounded-full bg-white/10 border border-white/10 text-[10px] font-mono text-[#8A8A8E] truncate">
              {sourceLabel}
            </span>
          )}
          <button
            onClick={() => {
              setSearchQuery(`${currentTrack.title} ${currentTrack.artist}`);
              setShowPicker((prev) => !prev);
            }}
            className="text-[11px] text-[#1ED760] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <Search className="w-3 h-3" aria-hidden="true" />
            <span>Wrong lyrics?</span>
          </button>
          <button
            onClick={() => loadLyrics(true)}
            title="Reload lyrics"
            aria-label="Reload lyrics"
            className="w-6 h-6 rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-[#8A8A8E] hover:text-[#F4F4F2] shrink-0 cursor-pointer transition"
          >
            <RotateCcw className="w-3 h-3" aria-hidden="true" />
          </button>
        </div>

        {parsed.synced && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => handleOffsetChange(-200)}
              aria-label="Delay lyrics by 0.2 seconds"
              className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#F4F4F2] cursor-pointer"
            >
              <Minus className="w-3 h-3" />
            </button>
            <button
              onClick={handleOffsetReset}
              title="Reset lyrics offset"
              className="px-2 py-1 rounded-full bg-white/5 hover:bg-white/10 font-mono text-[10px] text-[#F4F4F2] flex items-center gap-1 cursor-pointer"
            >
              <span>{(offsetMs / 1000).toFixed(1)}s</span>
              {offsetMs !== 0 && <RotateCcw className="w-2.5 h-2.5 text-[#8A8A8E]" />}
            </button>
            <button
              onClick={() => handleOffsetChange(200)}
              aria-label="Advance lyrics by 0.2 seconds"
              className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-[#F4F4F2] cursor-pointer"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
