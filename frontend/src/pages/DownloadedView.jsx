import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import {
  Download,
  Play,
  Shuffle,
  FileDown,
  Search,
  X,
  Trash2,
  RefreshCw,
  HardDrive,
} from 'lucide-react';
import { PageHeader, EmptyState, TrackRow, ConfirmDialog } from '../components/shared';
import { useLibraryStore } from '../store/useLibraryStore';
import { useAudio } from '../hooks/useAudio';
import { getOfflineAudioBlob, getOfflineStorageStats } from '../utils/indexedDbAudio';
import { StreamProxy } from '../services/nativeYtClient';
import { apiClient, API_BASE } from '../services/api';

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export default function DownloadedView() {
  const navigate = useNavigate();
  const { playTrack, enableShuffleForQueue, showToast } = useAudio();
  const downloadedTracks = useLibraryStore((s) => s.downloadedTracks);
  const downloadQueueState = useLibraryStore((s) => s.downloadQueueState);
  const cancelDownload = useLibraryStore((s) => s.cancelDownload);
  const retryFailedDownloads = useLibraryStore((s) => s.retryFailedDownloads);
  const removeAllDownloads = useLibraryStore((s) => s.removeAllDownloads);

  const [filterQuery, setFilterQuery] = useState('');
  const [showRemoveAllConfirm, setShowRemoveAllConfirm] = useState(false);
  const [stats, setStats] = useState({
    downloadsBytes: 0,
    downloadsCount: 0,
    cacheBytes: 0,
    cacheCount: 0,
  });

  useEffect(() => {
    let active = true;
    const loadStats = async () => {
      try {
        if (Capacitor.isNativePlatform() && typeof StreamProxy?.getStorageStats === 'function') {
          const nativeStats = await StreamProxy.getStorageStats();
          if (active && nativeStats) {
            setStats({
              downloadsBytes: Number(nativeStats.downloadsBytes) || 0,
              downloadsCount: Number(nativeStats.downloadsCount) || 0,
              cacheBytes: Number(nativeStats.cacheBytes) || 0,
              cacheCount: Number(nativeStats.cacheCount) || 0,
            });
            return;
          }
        }
        const webStats = await getOfflineStorageStats();
        if (active && webStats) setStats(webStats);
      } catch {
        // ignore stats error
      }
    };
    loadStats();
    return () => {
      active = false;
    };
  }, [downloadedTracks.length]);

  const queueEntries = useMemo(
    () => Object.values(downloadQueueState || {}),
    [downloadQueueState]
  );
  const activeQueue = queueEntries.filter((e) => e.status === 'queued' || e.status === 'downloading');
  const failedQueue = queueEntries.filter((e) => e.status === 'failed');

  const filteredTracks = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return downloadedTracks;
    return downloadedTracks.filter((t) => {
      const title = String(t?.title || '').toLowerCase();
      const artist = String(t?.artist || '').toLowerCase();
      return title.includes(q) || artist.includes(q);
    });
  }, [downloadedTracks, filterQuery]);

  const handlePlayAll = () => {
    if (filteredTracks.length === 0) return;
    playTrack(filteredTracks[0], filteredTracks, {
      origin: 'library',
      forceShuffle: false,
      forceMagicShuffle: false,
    });
    showToast(`Playing ${filteredTracks.length} offline tracks`);
  };

  const handleShuffleOffline = () => {
    if (filteredTracks.length === 0) return;
    const idx = Math.floor(Math.random() * filteredTracks.length);
    enableShuffleForQueue(filteredTracks[idx], filteredTracks, {
      magic: false,
      origin: 'library',
    });
    showToast(`Shuffling ${filteredTracks.length} offline tracks`);
  };

  const handleSaveFile = async (e, track) => {
    e.stopPropagation();
    const videoId = track.videoId || track.id;
    if (!videoId) return;

    try {
      showToast(`Exporting "${track.title}"...`);
      let blob = await getOfflineAudioBlob(videoId);
      if (!blob && typeof caches !== 'undefined') {
        try {
          const cache = await caches.open('sc-offline-audio');
          const match = await cache.match(`/offline-audio/${videoId}`);
          if (match) blob = await match.blob();
        } catch {
          // ignore cache lookup error
        }
      }

      if (!blob) {
        const { url } = await apiClient.music.getStreamUrl(videoId, 'aac');
        const fullAudioUrl = url.startsWith('http') ? url : `${API_BASE}${url}`;
        const res = await fetch(fullAudioUrl);
        if (res.ok) blob = await res.blob();
      }

      if (!blob) {
        showToast('Could not retrieve audio file');
        return;
      }

      const fileUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = fileUrl;
      const cleanArtist = (track.artist || 'Unknown Artist').replace(/[\\/:*?"<>|]/g, '_');
      const cleanTitle = (track.title || 'Unknown Title').replace(/[\\/:*?"<>|]/g, '_');
      link.download = `${cleanArtist} - ${cleanTitle}.m4a`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(fileUrl);
      showToast(`Saved "${cleanTitle}.m4a" to device`);
    } catch (err) {
      console.error('[DownloadedView] Save file error:', err);
      showToast('Failed to save audio file');
    }
  };

  return (
    <div className="w-full h-full flex flex-col overflow-y-auto no-scrollbar px-2 py-1 pb-24">
      <PageHeader
        title="Downloaded"
        meta="OFFLINE STORAGE"
        subtitle={
          downloadedTracks.length > 0
            ? `${downloadedTracks.length} track${downloadedTracks.length === 1 ? '' : 's'} · ${formatBytes(stats.downloadsBytes)} used`
            : 'Locally stored offline tracks and LRU audio cache.'
        }
      >
        {downloadedTracks.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handlePlayAll}
              aria-label="Play all offline tracks"
              className="sc-pill px-4 py-1.5 bg-[#1ED760] hover:bg-[#22e868] text-[#0B0B0C] font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-md shrink-0"
            >
              <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              <span>Play All</span>
            </button>

            <button
              onClick={handleShuffleOffline}
              aria-label="Shuffle offline tracks"
              className="sc-pill px-3.5 py-1.5 bg-white/10 hover:bg-white/20 text-[#F4F4F2] text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              <Shuffle className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Shuffle Offline</span>
            </button>

            <button
              onClick={() => setShowRemoveAllConfirm(true)}
              aria-label="Remove all downloaded tracks"
              className="sc-pill px-3 py-1.5 bg-white/5 hover:bg-red-500/20 text-[#8A8A8E] hover:text-red-400 border border-white/10 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Remove All</span>
            </button>
          </div>
        )}
      </PageHeader>

      {/* Storage Summary Bar */}
      <div className="sc-card p-3 mb-3 rounded-2xl flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-[#F4F4F2]">
          <HardDrive className="w-4 h-4 text-[#1ED760] shrink-0" aria-hidden="true" />
          <span>
            <strong>{downloadedTracks.length}</strong> durable tracks ({formatBytes(stats.downloadsBytes)})
          </span>
        </div>
        <span className="text-[11px] font-mono text-[#8A8A8E]">
          Auto cache: {formatBytes(stats.cacheBytes)} ({stats.cacheCount} tracks)
        </span>
      </div>

      {/* Active Download Queue Banner */}
      {(activeQueue.length > 0 || failedQueue.length > 0) && (
        <div className="sc-card p-3 mb-3 rounded-2xl border border-[#1ED760]/25 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="meta-label text-[10px] text-[#1ED760]">
              {activeQueue.length > 0
                ? `DOWNLOADING QUEUE (${activeQueue.length} REMAINING)`
                : `${failedQueue.length} DOWNLOAD${failedQueue.length === 1 ? '' : 'S'} FAILED`}
            </span>
            {failedQueue.length > 0 && (
              <button
                onClick={() => retryFailedDownloads()}
                className="sc-pill px-2.5 py-1 bg-white/10 hover:bg-white/20 text-[11px] text-white flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Retry Failed</span>
              </button>
            )}
          </div>

          <div className="space-y-1.5 max-h-36 overflow-y-auto no-scrollbar">
            {activeQueue.slice(0, 6).map((item) => (
              <div key={item.videoId} className="flex items-center gap-2 text-xs">
                <div className="flex-1 min-w-0">
                  <p className="truncate text-[#F4F4F2] text-[11px]">{item.title || item.videoId}</p>
                  <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden mt-1">
                    <div
                      className="h-full bg-[#1ED760] transition-all"
                      style={{ width: `${item.progress || 0}%` }}
                    />
                  </div>
                </div>
                <span className="font-mono text-[10px] text-[#8A8A8E] shrink-0 w-8 text-right">
                  {item.status === 'queued' ? 'Q' : `${item.progress || 0}%`}
                </span>
                <button
                  onClick={() => cancelDownload(item.videoId)}
                  aria-label={`Cancel download for ${item.title}`}
                  className="w-6 h-6 rounded-full bg-white/10 hover:bg-red-500/20 text-[#8A8A8E] hover:text-red-400 flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Search Filter */}
      {downloadedTracks.length > 3 && (
        <div className="mb-3 flex items-center gap-2 px-3.5 py-2 rounded-full bg-white/[0.06] border border-white/10 focus-within:border-[#1ED760]/50 transition">
          <Search className="w-3.5 h-3.5 text-[#8A8A8E] shrink-0" aria-hidden="true" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter offline tracks..."
            aria-label="Filter offline tracks"
            className="bg-transparent border-none outline-none text-xs text-[#F4F4F2] placeholder-[#8A8A8E] flex-1 min-w-0"
          />
          {filterQuery && (
            <button
              onClick={() => setFilterQuery('')}
              aria-label="Clear filter"
              className="text-[#8A8A8E] hover:text-white cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={showRemoveAllConfirm}
        title="Remove All Offline Tracks"
        message={`Delete all ${downloadedTracks.length} downloaded tracks from this device?`}
        confirmLabel="Remove All"
        onConfirm={async () => {
          setShowRemoveAllConfirm(false);
          await removeAllDownloads();
          showToast('Removed all offline downloads');
        }}
        onCancel={() => setShowRemoveAllConfirm(false)}
      />

      {downloadedTracks.length === 0 ? (
        <EmptyState
          icon={Download}
          title="No Offline Tracks Downloaded"
          description="Save tracks or entire playlists for offline listening. Audio is stored durably on this device with cover art and synced lyrics."
          actionLabel="Explore Library"
          onAction={() => navigate('/library')}
        />
      ) : filteredTracks.length === 0 ? (
        <EmptyState
          icon={Search}
          title="No Matching Offline Tracks"
          description={`Nothing matched "${filterQuery.trim()}".`}
        />
      ) : (
        <div className="flex flex-col gap-1.5 mt-1">
          {filteredTracks.map((track, idx) => (
            <div
              key={track.videoId || track.id || idx}
              className="relative flex items-center gap-2"
            >
              <div className="flex-1 min-w-0">
                <TrackRow
                  track={track}
                  index={idx}
                  queue={filteredTracks}
                  origin="library"
                  showIndex={true}
                  showLike={true}
                  showAdd={true}
                  showDownload={true}
                />
              </div>
              <button
                onClick={(e) => handleSaveFile(e, track)}
                aria-label={`Save ${track.title} as audio file`}
                title="Save audio file (.m4a) to disk"
                className="sc-pill min-h-[38px] px-3 py-1.5 bg-white/5 hover:bg-white/10 text-[#8A8A8E] hover:text-[#1ED760] text-xs flex items-center gap-1.5 transition cursor-pointer shrink-0 border border-white/10"
              >
                <FileDown className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Save .m4a</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
