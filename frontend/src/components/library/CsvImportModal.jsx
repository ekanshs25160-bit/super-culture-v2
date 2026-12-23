import React, { useState, useRef } from 'react';
import {
  Upload,
  X,
  Loader2,
  Music,
  CheckCircle2,
  AlertCircle,
  ListMusic,
  Sparkles,
} from 'lucide-react';
import {
  parseCsvPlaylist,
  derivePlaylistNameFromFilename,
  normalizeTrackMetadata,
  cleanSearchTitle,
  getPrimaryArtist,
  formatDuration,
} from '../../utils/csvPlaylistParser';
import { apiClient } from '../../services/api';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useUiStore } from '../../store/useUiStore';
import { recommendationEngine } from '../../recommendation/index.js';
import { notifyRecommendationFeedRefresh } from '../../hooks/useRecommendationFeed.js';

const ANDROID_SAFE_CSV_ACCEPT =
  '.csv,text/csv,text/comma-separated-values,application/vnd.ms-excel,text/plain';

const MATCH_CONCURRENCY = 2;
const MATCH_SPACING_MS = 120;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractTracksFromResponse(res) {
  if (Array.isArray(res?.tracks)) return res.tracks;
  if (Array.isArray(res?.data)) return res.data;
  if (Array.isArray(res?.data?.tracks)) return res.data.tracks;
  if (Array.isArray(res)) return res;
  return [];
}

export default function CsvImportModal({ isOpen, onClose, onImportComplete, showToast }) {
  const [fileEntries, setFileEntries] = useState([]);
  const [singlePlaylistName, setSinglePlaylistName] = useState('');
  const [importMode, setImportMode] = useState('playlists'); // 'playlists' | 'metadata_only'
  const [parseErrors, setParseErrors] = useState([]);
  const [isImporting, setIsImporting] = useState(false);
  const [isIndexingMeta, setIsIndexingMeta] = useState(false);
  const [progress, setProgress] = useState({
    fileIndex: 0,
    fileTotal: 0,
    fileName: '',
    playlistName: '',
    current: 0,
    total: 0,
    phase: 'idle', // 'idle' | 'indexing' | 'matching' | 'saving'
  });
  const fileInputRef = useRef(null);
  const isCancelledRef = useRef(false);

  const createPlaylistWithMultipleTracks = useLibraryStore(
    (s) => s.createPlaylistWithMultipleTracks
  );

  if (!isOpen) return null;

  const totalParsedTracks = fileEntries.reduce((sum, entry) => sum + entry.tracks.length, 0);
  const totalBytes = fileEntries.reduce((sum, entry) => sum + (entry.file?.size || 0), 0);
  const previewTracks = fileEntries.flatMap((entry) => entry.tracks).slice(0, 5);
  const isBusy = isImporting || isIndexingMeta;

  const handleFileChange = async (e) => {
    const files = Array.from(e.target.files || []);
    // Reset input value so re-selecting the same CSV file still fires onChange
    e.target.value = '';
    if (files.length === 0) return;

    const entries = [];
    const allErrors = [];

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const derivedName = derivePlaylistNameFromFilename(f.name);
      try {
        const text = await f.text();
        const { tracks, errors } = parseCsvPlaylist(text);
        entries.push({
          id: `${f.name}-${f.size}-${i}`,
          file: f,
          fileName: f.name,
          playlistName: derivedName,
          tracks,
          errors,
        });
        allErrors.push(...errors);
      } catch {
        allErrors.push(`Failed reading "${f.name}"`);
      }
    }

    setFileEntries(entries);
    setSinglePlaylistName(entries.length === 1 ? entries[0].playlistName : '');
    setParseErrors(allErrors);
  };

  const indexEntriesMetadata = async (entries) => {
    let totalUpserted = 0;
    let latestLibraryCount = 0;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.tracks.length) continue;
      setProgress({
        fileIndex: i + 1,
        fileTotal: entries.length,
        fileName: entry.fileName,
        playlistName: entry.playlistName,
        current: 0,
        total: entry.tracks.length,
        phase: 'indexing',
      });
      const res = await recommendationEngine.ingestCsvMetadata(entry.tracks, {
        playlistName:
          entries.length === 1 && singlePlaylistName.trim()
            ? singlePlaylistName.trim()
            : entry.playlistName,
      });
      totalUpserted += res?.upserted || 0;
      if (typeof res?.featureLibraryCount === 'number') {
        latestLibraryCount = res.featureLibraryCount;
      }
    }

    useUiStore.getState().bumpFeaturesVersion();
    notifyRecommendationFeedRefresh();
    return {
      totalUpserted,
      uniqueCount: latestLibraryCount > 0 ? latestLibraryCount : totalUpserted,
    };
  };

  const handleIndexMetadataOnly = async () => {
    if (totalParsedTracks === 0 || isBusy) return;
    setIsIndexingMeta(true);
    try {
      const { uniqueCount } = await indexEntriesMetadata(fileEntries);
      if (showToast) {
        showToast(
          `Indexed ${uniqueCount} unique track${uniqueCount === 1 ? '' : 's'} from ${fileEntries.length} CSV file${fileEntries.length === 1 ? '' : 's'} (no playlists duplicated)`
        );
      }
      onClose();
    } catch (err) {
      console.warn('[CsvImportModal] Metadata-only indexing failed:', err);
      if (showToast) showToast('Failed to index CSV audio metadata');
    } finally {
      setIsIndexingMeta(false);
      setProgress({
        fileIndex: 0,
        fileTotal: 0,
        fileName: '',
        playlistName: '',
        current: 0,
        total: 0,
        phase: 'idle',
      });
    }
  };

  const handleCancelImport = () => {
    isCancelledRef.current = true;
    setIsImporting(false);
    if (showToast) {
      showToast('CSV import cancelled — indexed metadata saved for mixes');
    }
  };

  const matchTracksForEntry = async (entry, fileIdx, fileTotal, targetName) => {
    const rows = entry.tracks;
    const totalCount = rows.length;
    const baseImportTimestamp = Date.now();
    const matchedTracks = [];
    let currentIndex = 0;
    let completedCount = 0;

    setProgress({
      fileIndex: fileIdx + 1,
      fileTotal,
      fileName: entry.fileName,
      playlistName: targetName,
      current: 0,
      total: totalCount,
      phase: 'matching',
    });

    async function worker() {
      while (currentIndex < totalCount) {
        if (isCancelledRef.current) break;
        const idx = currentIndex++;
        const row = rows[idx];

        let matched = null;
        const cleanTitle = cleanSearchTitle(row.title);
        const primaryArtist = getPrimaryArtist(row.artist);

        // Step 1: Cleaned title + primary artist
        const query1 = `${cleanTitle} ${primaryArtist}`.trim();
        try {
          const res1 = await apiClient.music.search(query1, 1);
          const tracks1 = extractTracksFromResponse(res1);
          if (tracks1.length > 0 && (tracks1[0].videoId || tracks1[0].id)) {
            matched = tracks1[0];
          }
        } catch {
          // continue to fallback queries
        }

        // Step 2: Exact raw title + artist if different from query1
        if (!matched && !isCancelledRef.current) {
          const query2 = `${row.title} ${row.artist}`.trim();
          if (query2 !== query1) {
            try {
              const res2 = await apiClient.music.search(query2, 1);
              const tracks2 = extractTracksFromResponse(res2);
              if (tracks2.length > 0 && (tracks2[0].videoId || tracks2[0].id)) {
                matched = tracks2[0];
              }
            } catch {
              // continue to cleanTitle query
            }
          }
        }

        // Step 3: Cleaned title alone if still no match
        if (!matched && !isCancelledRef.current && cleanTitle && cleanTitle !== query1) {
          try {
            const res3 = await apiClient.music.search(cleanTitle, 1);
            const tracks3 = extractTracksFromResponse(res3);
            if (tracks3.length > 0 && (tracks3[0].videoId || tracks3[0].id)) {
              matched = tracks3[0];
            }
          } catch {
            // will fallback to preserved metadata
          }
        }

        if (matched) {
          matchedTracks.push(
            normalizeTrackMetadata(matched, {
              title: row.title,
              artist: row.artist,
              album: row.album,
              durationMs: row.durationMs,
              artworkUrl: row.artworkUrl,
              addedAt: baseImportTimestamp + idx,
            })
          );
        } else {
          // Guaranteed preservation: Never drop any CSV track. Create high-fidelity fallback track.
          const fallbackId = `csv-${baseImportTimestamp}-${fileIdx}-${idx}`;
          const formattedDur = row.durationMs ? formatDuration(row.durationMs) : '3:30';
          const durSecs = row.durationMs ? Math.round(row.durationMs / 1000) : 210;
          const cover =
            row.artworkUrl ||
            'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop';
          matchedTracks.push({
            id: fallbackId,
            videoId: fallbackId,
            title: row.title,
            artist: row.artist || 'Unknown Artist',
            album: row.album || '',
            cover,
            thumbnailUrl: cover,
            duration: formattedDur,
            durationFormatted: formattedDur,
            seconds: durSecs,
            addedAt: baseImportTimestamp + idx,
            isPendingResolution: true,
          });
        }

        completedCount++;
        setProgress({
          fileIndex: fileIdx + 1,
          fileTotal,
          fileName: entry.fileName,
          playlistName: targetName,
          current: completedCount,
          total: totalCount,
          phase: 'matching',
        });

        // Gentle pacing keeps large CSVs (e.g. 500+ rows) responsive and avoids request bursts
        if (!isCancelledRef.current && MATCH_SPACING_MS > 0) {
          await sleep(MATCH_SPACING_MS);
        }
      }
    }

    const workers = [];
    for (let w = 0; w < MATCH_CONCURRENCY; w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    matchedTracks.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    return matchedTracks;
  };

  const handleStartImport = async (e) => {
    e.preventDefault();
    if (totalParsedTracks === 0 || isBusy) {
      if (showToast && totalParsedTracks === 0) showToast('No valid tracks found to import');
      return;
    }

    if (importMode === 'metadata_only') {
      await handleIndexMetadataOnly();
      return;
    }

    setIsImporting(true);
    isCancelledRef.current = false;

    const validEntries = fileEntries.filter((entry) => entry.tracks.length > 0);

    // 1. Immediately index ALL files' audio features & genres locally before matching YouTube tracks,
    // so mixes always receive the metadata even if matching is cancelled or partially fails.
    let uniqueMetaCount = 0;
    try {
      const metaRes = await indexEntriesMetadata(validEntries);
      uniqueMetaCount = metaRes.uniqueCount;
    } catch (metaErr) {
      console.warn('[CsvImportModal] Background metadata indexing warning:', metaErr);
    }

    // 2. Sequentially match and create ONE separate playlist per CSV file
    const createdPlaylists = [];
    let totalTracksImported = 0;

    try {
      for (let i = 0; i < validEntries.length; i++) {
        if (isCancelledRef.current) break;

        const entry = validEntries[i];
        const targetName =
          validEntries.length === 1 && singlePlaylistName.trim()
            ? singlePlaylistName.trim()
            : entry.playlistName;

        const matchedTracks = await matchTracksForEntry(
          entry,
          i,
          validEntries.length,
          targetName
        );

        if (isCancelledRef.current) break;
        if (matchedTracks.length === 0) continue;

        setProgress({
          fileIndex: i + 1,
          fileTotal: validEntries.length,
          fileName: entry.fileName,
          playlistName: targetName,
          current: matchedTracks.length,
          total: matchedTracks.length,
          phase: 'saving',
        });

        const created = await createPlaylistWithMultipleTracks(targetName, matchedTracks);
        if (created) {
          createdPlaylists.push(created);
          totalTracksImported += matchedTracks.length;
        }
      }
    } catch (saveErr) {
      console.error('[CsvImportModal] Failed creating playlist:', saveErr);
      if (showToast) showToast('Failed to save one or more imported playlists');
    } finally {
      setIsImporting(false);
      setProgress({
        fileIndex: 0,
        fileTotal: 0,
        fileName: '',
        playlistName: '',
        current: 0,
        total: 0,
        phase: 'idle',
      });
    }

    useUiStore.getState().bumpFeaturesVersion();
    notifyRecommendationFeedRefresh();

    if (createdPlaylists.length > 0) {
      if (showToast) {
        if (createdPlaylists.length === 1) {
          showToast(
            `Imported ${totalTracksImported} tracks into "${createdPlaylists[0].name}"`
          );
        } else {
          showToast(
            `Created ${createdPlaylists.length} playlists (${totalTracksImported} tracks) · indexed ${uniqueMetaCount} unique for mixes`
          );
        }
      }
      if (onImportComplete) {
        onImportComplete(createdPlaylists[createdPlaylists.length - 1], createdPlaylists);
      }
      onClose();
    }
  };

  const progressPct =
    progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="csv-import-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200"
    >
      <div className="relative w-[min(100%,32rem)] max-h-[90dvh] overflow-y-auto bg-[#141416]/95 border border-white/15 rounded-3xl p-5 sm:p-6 shadow-2xl flex flex-col gap-4 text-[#F4F4F2]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <div>
            <span className="meta-label text-[10px] text-[#1ED760] font-semibold tracking-wider">
              CSV PLAYLIST IMPORTER
            </span>
            <h2 id="csv-import-modal-title" className="text-lg font-bold text-white mt-0.5">
              Import from CSV Files
            </h2>
          </div>
          <button
            onClick={() => !isBusy && onClose()}
            disabled={isBusy}
            aria-label="Close modal"
            className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center transition cursor-pointer text-[#8A8A8E] hover:text-white disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-[#8A8A8E] leading-relaxed">
          Select one or multiple Exportify / Spotify CSV files. Each file becomes its own playlist (or index metadata only to power genre mixes right away).
        </p>

        <form onSubmit={handleStartImport} className="flex flex-col gap-4">
          {/* File Picker */}
          <div>
            <input
              type="file"
              ref={fileInputRef}
              accept={ANDROID_SAFE_CSV_ACCEPT}
              multiple
              onChange={handleFileChange}
              disabled={isBusy}
              className="hidden"
              id="csv-file-input"
            />
            <label
              htmlFor="csv-file-input"
              className={`w-full flex flex-col items-center justify-center p-5 rounded-2xl border-2 border-dashed transition cursor-pointer ${
                fileEntries.length > 0
                  ? 'border-[#1ED760]/40 bg-[#1ED760]/5'
                  : 'border-white/15 bg-white/5 hover:bg-white/10 hover:border-white/25'
              } ${isBusy ? 'pointer-events-none opacity-60' : ''}`}
            >
              {fileEntries.length > 0 ? (
                <div className="flex items-center gap-3 text-left w-full">
                  <div className="w-10 h-10 rounded-xl bg-[#1ED760]/10 flex items-center justify-center text-[#1ED760] shrink-0">
                    <CheckCircle2 className="w-5 h-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-white truncate">
                      {fileEntries.length > 1
                        ? `${fileEntries.length} CSV files selected`
                        : fileEntries[0].fileName}
                    </p>
                    <p className="text-[11px] text-[#8A8A8E]">
                      {totalParsedTracks} tracks detected
                      {fileEntries.length === 1 ? ` • ${(totalBytes / 1024).toFixed(1)} KB` : ''}
                    </p>
                  </div>
                  <span className="text-xs text-[#1ED760] hover:underline shrink-0">Change</span>
                </div>
              ) : (
                <div className="flex flex-col items-center text-center">
                  <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center text-white/70 mb-2">
                    <Upload className="w-5 h-5" />
                  </div>
                  <span className="text-xs font-medium text-white">
                    Click or tap to select one or more .csv files
                  </span>
                  <span className="text-[10px] text-[#8A8A8E] mt-0.5">
                    Spotify (Exportify), TuneMyMusic, Soundiiz, generic CSV
                  </span>
                </div>
              )}
            </label>
          </div>

          {/* Import Mode Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="CSV import mode">
            <button
              type="button"
              role="radio"
              aria-checked={importMode === 'playlists'}
              disabled={isBusy}
              onClick={() => setImportMode('playlists')}
              className={`p-3 rounded-xl border text-left transition cursor-pointer flex items-start gap-2.5 ${
                importMode === 'playlists'
                  ? 'border-[#1ED760] bg-[#1ED760]/10 text-[#F4F4F2]'
                  : 'border-white/10 bg-white/5 text-[#8A8A8E] hover:bg-white/[0.08]'
              }`}
            >
              <ListMusic className="w-4 h-4 text-[#1ED760] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-[#F4F4F2]">Create playable playlists</p>
                <p className="text-[10px] text-[#8A8A8E] mt-0.5">
                  Match tracks &amp; save each CSV as a separate playlist (also indexes metadata).
                </p>
              </div>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={importMode === 'metadata_only'}
              disabled={isBusy}
              onClick={() => setImportMode('metadata_only')}
              className={`p-3 rounded-xl border text-left transition cursor-pointer flex items-start gap-2.5 ${
                importMode === 'metadata_only'
                  ? 'border-[#1ED760] bg-[#1ED760]/10 text-[#F4F4F2]'
                  : 'border-white/10 bg-white/5 text-[#8A8A8E] hover:bg-white/[0.08]'
              }`}
            >
              <Sparkles className="w-4 h-4 text-[#1ED760] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-[#F4F4F2]">Index metadata for mixes only</p>
                <p className="text-[10px] text-[#8A8A8E] mt-0.5">
                  Faster, no playlist matching or duplicates — powers mixes immediately.
                </p>
              </div>
            </button>
          </div>

          {/* Single-File Rename Input */}
          {fileEntries.length === 1 && importMode === 'playlists' && (
            <div>
              <label htmlFor="csv-playlist-name" className="block text-xs font-medium text-[#8A8A8E] mb-1.5">
                Playlist Name
              </label>
              <input
                id="csv-playlist-name"
                type="text"
                value={singlePlaylistName}
                onChange={(e) => setSinglePlaylistName(e.target.value)}
                placeholder="e.g. My Favorite Songs"
                disabled={isBusy}
                className="w-full px-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-sm text-white placeholder-white/30 focus:outline-none focus:border-[#1ED760] transition"
              />
            </div>
          )}

          {/* Multi-File Breakdown List */}
          {fileEntries.length > 1 && !isBusy && (
            <div className="bg-black/30 border border-white/5 rounded-xl p-3 max-h-36 overflow-y-auto">
              <span className="text-[10px] uppercase font-mono text-[#8A8A8E] block mb-1.5">
                {importMode === 'playlists'
                  ? `Will create ${fileEntries.length} separate playlists`
                  : `Will index metadata from ${fileEntries.length} CSV files`}
              </span>
              <div className="flex flex-col gap-1.5">
                {fileEntries.map((entry, idx) => (
                  <div key={entry.id} className="flex items-center justify-between gap-2 text-xs min-w-0">
                    <span className="text-white font-medium truncate flex-1 min-w-0">
                      {idx + 1}. {entry.playlistName}
                    </span>
                    <span className="text-[10px] font-mono text-[#8A8A8E] shrink-0">
                      {entry.tracks.length} tracks
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Single-File Track Preview */}
          {fileEntries.length === 1 && previewTracks.length > 0 && !isBusy && (
            <div className="bg-black/30 border border-white/5 rounded-xl p-3 max-h-36 overflow-y-auto">
              <span className="text-[10px] uppercase font-mono text-[#8A8A8E] block mb-1.5">
                Track Preview ({totalParsedTracks} items)
              </span>
              <div className="flex flex-col gap-1.5">
                {previewTracks.map((t, idx) => (
                  <div key={idx} className="flex items-center gap-2 text-xs truncate">
                    <Music className="w-3.5 h-3.5 text-[#1ED760] shrink-0" />
                    <span className="text-white font-medium truncate">{t.title}</span>
                    <span className="text-[#8A8A8E] truncate">— {t.artist}</span>
                  </div>
                ))}
                {totalParsedTracks > 5 && (
                  <span className="text-[11px] text-[#8A8A8E] italic pt-1">
                    ...and {totalParsedTracks - 5} more tracks
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Error Notice */}
          {parseErrors.length > 0 && !isBusy && (
            <div className="flex items-start gap-2 p-2.5 bg-yellow-500/10 border border-yellow-500/20 rounded-xl text-yellow-300 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{parseErrors.length} rows had warnings or missing fields and were skipped.</span>
            </div>
          )}

          {/* Live Per-File Progress Bar */}
          {isBusy && (
            <div className="flex flex-col gap-2 p-4 bg-white/5 border border-white/10 rounded-2xl">
              <div className="flex items-center justify-between gap-2 text-xs min-w-0">
                <span className="flex items-center gap-2 font-medium text-white truncate flex-1 min-w-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1ED760] shrink-0" />
                  <span className="truncate">
                    {progress.fileTotal > 0 ? `${progress.fileIndex}/${progress.fileTotal}: ` : ''}
                    {progress.fileName || 'Processing CSVs'}
                  </span>
                </span>
                <span className="font-mono text-[#1ED760] shrink-0">{progressPct}%</span>
              </div>
              <div className="w-full h-2 bg-white/10 rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#1ED760] transition-all duration-200 rounded-full"
                  style={{ width: `${progress.phase === 'indexing' ? 100 : progressPct}%` }}
                />
              </div>
              <p className="text-[11px] text-[#8A8A8E] truncate">
                {progress.phase === 'indexing'
                  ? `Indexing audio features & genres (${progress.total} tracks)...`
                  : progress.phase === 'saving'
                  ? `Saving playlist "${progress.playlistName}"...`
                  : `Matching tracks: ${progress.current} / ${progress.total} via YouTube Music...`}
              </p>
            </div>
          )}

          {/* Modal Action Buttons */}
          <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-white/10">
            {isImporting ? (
              <button
                type="button"
                onClick={handleCancelImport}
                className="shrink-0 min-h-[36px] sm:min-h-[40px] px-4 py-2 rounded-full text-xs font-semibold text-rose-400 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 transition cursor-pointer"
              >
                Cancel Import
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isIndexingMeta}
                  className="shrink-0 min-h-[36px] sm:min-h-[40px] px-4 py-2 rounded-full text-xs font-medium text-[#8A8A8E] hover:text-white hover:bg-white/5 transition cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={totalParsedTracks === 0 || isIndexingMeta}
                  className="shrink-0 min-h-[36px] sm:min-h-[40px] px-5 py-2 rounded-full bg-[#1ED760] hover:bg-[#22e868] disabled:opacity-40 text-[#0B0B0C] font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-md"
                >
                  <span>
                    {isIndexingMeta
                      ? 'Indexing…'
                      : importMode === 'metadata_only'
                      ? `Index ${fileEntries.length > 1 ? `${fileEntries.length} CSV Files` : 'Metadata for Mixes'}`
                      : fileEntries.length > 1
                      ? `Import ${fileEntries.length} Playlists`
                      : 'Import & Create Playlist'}
                  </span>
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
