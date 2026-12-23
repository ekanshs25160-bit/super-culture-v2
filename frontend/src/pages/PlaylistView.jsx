import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Sparkles,
  Heart,
  Trash2,
  MoreHorizontal,
  Copy,
  Layers,
  Search,
  X,
  ArrowUp,
  ArrowDown,
  GripVertical,
  Download,
  Loader2,
  Check,
  Plus,
  ListPlus,
  Pencil,
  AlignLeft,
} from 'lucide-react';
import {
  PlaylistHero,
  EmptyState,
  ConfirmDialog,
  CoverImage,
} from '../components/shared';
import {
  DEFAULT_PLAYLIST_SORT_OPTIONS,
  getTrackDurationSeconds,
  formatPlaylistSummary,
} from '../components/shared/PlaylistHero';
import { useAudio } from '../hooks/useAudio';
import { useLibraryStore } from '../store/useLibraryStore';
import { useUiStore } from '../store/useUiStore';
import { loadSavedTracks } from '../store/libraryHelpers';
import { normalizeTrackMetadata, sortPlaylistTracks, formatDuration } from '../utils/csvPlaylistParser';
import { buildSongKey } from '../recommendation/normalize';

function PlaylistTrackRow({
  track,
  index,
  queue,
  canReorder,
  isReorderMode,
  totalCount,
  showRemove,
  onPlayTrack,
  onMoveUp,
  onMoveDown,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  isDragging,
}) {
  const { currentTrack, isPlaying, togglePlay, addToQueue, showToast, unlock } = useAudio();
  const isLiked = useLibraryStore((s) => s.isLiked(track?.videoId || track?.id));
  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const isDownloaded = useLibraryStore((s) => s.isDownloaded(track?.videoId || track?.id));
  const isDownloading = useLibraryStore((s) => s.isDownloading(track?.videoId || track?.id));
  const downloadTrack = useLibraryStore((s) => s.downloadTrack);
  const removeDownloadedTrack = useLibraryStore((s) => s.removeDownloadedTrack);
  const openAddToPlaylist = useUiStore((s) => s.openAddToPlaylist);

  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!isMenuOpen) return undefined;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setIsMenuOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setIsMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isMenuOpen]);

  if (!track) return null;

  const trackId = track.videoId || track.id;
  const isCurrent = Boolean(
    currentTrack && (currentTrack.videoId === trackId || currentTrack.id === trackId)
  );
  const isCurrentPlaying = isCurrent && isPlaying;

  const coverUrl =
    track.cover ||
    track.thumbnailUrl ||
    track.thumbnail_url ||
    track.albumArt ||
    '';

  const durationStr =
    track.durationFormatted ||
    formatDuration(track.duration) ||
    formatDuration(track.seconds) ||
    formatDuration(track.durationMs) ||
    '';

  const handleRowClick = () => {
    unlock?.();
    if (isCurrent) {
      togglePlay();
    } else {
      onPlayTrack(track, queue);
    }
  };

  const handleLikeAction = () => {
    setIsMenuOpen(false);
    toggleLike(track);
    showToast(
      !isLiked
        ? `Saved "${track.title}" to Liked Songs`
        : `Removed "${track.title}" from Liked Songs`
    );
  };

  const handleAddToQueueAction = () => {
    setIsMenuOpen(false);
    addToQueue?.(track);
  };

  const handleAddToPlaylistAction = () => {
    setIsMenuOpen(false);
    openAddToPlaylist(track);
  };

  const handleDownloadAction = async () => {
    setIsMenuOpen(false);
    if (isDownloading) return;
    if (isDownloaded) {
      await removeDownloadedTrack(trackId);
      showToast(`Removed "${track.title}" from offline downloads`);
    } else {
      showToast(`Downloading "${track.title}" for offline playback...`);
      const ok = await downloadTrack(track);
      showToast(
        ok
          ? `Saved "${track.title}" for offline listening`
          : `Failed to download "${track.title}"`
      );
    }
  };

  const renderMenuItems = () => (
    <div className="flex flex-col gap-0.5">
      <button
        type="button"
        role="menuitem"
        onClick={handleLikeAction}
        className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer"
      >
        <Heart
          className={`w-4 h-4 shrink-0 ${isLiked ? 'text-[#1ED760] fill-current' : 'text-[#8A8A8E]'}`}
          aria-hidden="true"
        />
        <span className="truncate">{isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={handleAddToQueueAction}
        className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer"
      >
        <ListPlus className="w-4 h-4 shrink-0 text-[#8A8A8E]" aria-hidden="true" />
        <span className="truncate">Add to Queue</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={handleAddToPlaylistAction}
        className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer"
      >
        <Plus className="w-4 h-4 shrink-0 text-[#8A8A8E]" aria-hidden="true" />
        <span className="truncate">Add to Playlist</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={handleDownloadAction}
        disabled={isDownloading}
        className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer disabled:opacity-50"
      >
        {isDownloading ? (
          <Loader2 className="w-4 h-4 shrink-0 animate-spin text-[#1ED760]" aria-hidden="true" />
        ) : isDownloaded ? (
          <Check className="w-4 h-4 shrink-0 text-[#1ED760]" aria-hidden="true" />
        ) : (
          <Download className="w-4 h-4 shrink-0 text-[#8A8A8E]" aria-hidden="true" />
        )}
        <span className="truncate">
          {isDownloading ? 'Downloading…' : isDownloaded ? 'Remove Offline Copy' : 'Download Offline'}
        </span>
      </button>

      {canReorder && (
        <>
          <div className="my-1 border-t border-white/10" />
          <button
            type="button"
            role="menuitem"
            disabled={index === 0}
            onClick={() => {
              setIsMenuOpen(false);
              onMoveUp?.();
            }}
            className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
          >
            <ArrowUp className="w-4 h-4 shrink-0 text-[#8A8A8E]" aria-hidden="true" />
            <span className="truncate">Move Up</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={index >= totalCount - 1}
            onClick={() => {
              setIsMenuOpen(false);
              onMoveDown?.();
            }}
            className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
          >
            <ArrowDown className="w-4 h-4 shrink-0 text-[#8A8A8E]" aria-hidden="true" />
            <span className="truncate">Move Down</span>
          </button>
        </>
      )}

      {showRemove && onRemove && (
        <>
          <div className="my-1 border-t border-white/10" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setIsMenuOpen(false);
              onRemove(track);
            }}
            className="w-full min-h-[40px] md:min-h-[36px] px-3 py-1.5 rounded-xl text-left text-xs text-[#FF5A5F] hover:bg-[#FF5A5F]/15 flex items-center gap-2.5 transition cursor-pointer"
          >
            <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="truncate">Remove from Playlist</span>
          </button>
        </>
      )}
    </div>
  );

  return (
    <div
      draggable={canReorder}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onClick={handleRowClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleRowClick();
        }
      }}
      aria-label={`Play ${track.title} by ${track.artist || 'Unknown Artist'}`}
      className={`group flex items-center gap-2.5 sm:gap-3 px-2 sm:px-3 py-2.5 sm:py-2 hover:bg-white/[0.04] transition cursor-pointer select-none ${
        isCurrent ? 'bg-white/[0.05]' : ''
      } ${isDragging ? 'opacity-50' : ''}`}
    >
      {/* Left: Clean muted track index or green playing indicator */}
      <div className="w-6 text-center text-xs font-mono text-[#8A8A8E] shrink-0 flex items-center justify-center">
        {isCurrentPlaying ? (
          <div className="flex items-end gap-[2px] h-3.5" aria-hidden="true">
            <span className="w-[2px] bg-[#1ED760] rounded-full eq-bar-1 motion-reduce:animate-none" />
            <span className="w-[2px] bg-[#1ED760] rounded-full eq-bar-2 motion-reduce:animate-none" />
            <span className="w-[2px] bg-[#1ED760] rounded-full eq-bar-3 motion-reduce:animate-none" />
          </div>
        ) : (
          <span className={isCurrent ? 'text-[#1ED760] font-semibold' : ''}>
            {index + 1}
          </span>
        )}
      </div>

      {/* Optional compact thumbnail on Tablet/Desktop */}
      <div className="hidden sm:block w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-black/40 border border-white/10">
        <CoverImage
          src={coverUrl}
          alt=""
          iconSize="w-4 h-4"
          className="w-full h-full object-cover"
          loading="lazy"
        />
      </div>

      {/* Title & Artist */}
      <div className="min-w-0 flex-1">
        <p
          className={`text-sm font-medium truncate leading-snug ${
            isCurrent ? 'text-[#1ED760]' : 'text-[#F4F4F2]'
          }`}
        >
          {track.title}
        </p>
        <p className="text-xs text-[#8A8A8E] truncate mt-0.5">
          {track.artist || 'Unknown Artist'}
        </p>
      </div>

      {/* Inline quick reorder buttons when Reorder mode is toggled ON */}
      {canReorder && isReorderMode && (
        <div
          className="flex items-center gap-1 shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={onMoveUp}
            disabled={index === 0}
            aria-label={`Move ${track.title} up`}
            title="Move up"
            className="w-9 h-9 rounded-full bg-white/[0.08] hover:bg-white/[0.16] disabled:opacity-25 flex items-center justify-center text-[#F4F4F2] cursor-pointer shrink-0"
          >
            <ArrowUp className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onMoveDown}
            disabled={index >= totalCount - 1}
            aria-label={`Move ${track.title} down`}
            title="Move down"
            className="w-9 h-9 rounded-full bg-white/[0.08] hover:bg-white/[0.16] disabled:opacity-25 flex items-center justify-center text-[#F4F4F2] cursor-pointer shrink-0"
          >
            <ArrowDown className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Duration (Tablet/Desktop) */}
      {durationStr && (
        <span className="hidden sm:inline text-xs font-mono text-[#8A8A8E] tabular-nums shrink-0 pr-1">
          {durationStr}
        </span>
      )}

      {/* Right: Compact overflow menu button (⋯) */}
      <div
        ref={menuRef}
        className="relative shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => setIsMenuOpen((prev) => !prev)}
          aria-label={`More options for ${track.title}`}
          title={`More options for ${track.title}`}
          aria-expanded={isMenuOpen}
          aria-haspopup="menu"
          className="min-w-[40px] min-h-[40px] sm:min-w-[36px] sm:min-h-[36px] shrink-0 rounded-full hover:bg-white/10 text-[#8A8A8E] hover:text-[#F4F4F2] flex items-center justify-center transition cursor-pointer"
        >
          <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
        </button>

        {/* Desktop Popover */}
        {isMenuOpen && (
          <div
            role="menu"
            aria-label={`Track options for ${track.title}`}
            className="hidden md:block absolute right-0 top-10 w-56 max-h-[70dvh] overflow-y-auto no-scrollbar rounded-2xl bg-[#16171a]/95 border border-white/15 shadow-2xl p-1.5 z-40"
          >
            {renderMenuItems()}
          </div>
        )}

        {/* Mobile Bottom Sheet */}
        {isMenuOpen && (
          <div
            onClick={() => setIsMenuOpen(false)}
            className="fixed inset-0 z-50 bg-black/70 flex items-end md:hidden"
          >
            <div
              role="menu"
              aria-label={`Track options for ${track.title}`}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-h-[80dvh] overflow-y-auto no-scrollbar rounded-t-3xl bg-[#16171a] border-t border-white/15 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] shadow-2xl"
            >
              <div className="flex items-center justify-between gap-2 pb-3 mb-2 border-b border-white/10">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[#F4F4F2] truncate">{track.title}</p>
                  <p className="text-xs text-[#8A8A8E] truncate">{track.artist || 'Unknown Artist'}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsMenuOpen(false)}
                  aria-label="Close track menu"
                  title="Close menu"
                  className="w-10 h-10 shrink-0 rounded-full bg-white/10 flex items-center justify-center text-[#F4F4F2] cursor-pointer"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
              {renderMenuItems()}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function PlaylistView() {
  const { playlistId } = useParams();
  const navigate = useNavigate();
  const {
    currentTrack,
    isPlaying,
    isShuffle,
    isMagicShuffle,
    playTrack,
    togglePlay,
    enableShuffleForQueue,
    showToast,
  } = useAudio();
  const {
    likedSongs,
    playlists: storePlaylists,
    removeTrackFromPlaylist,
    updatePlaylistMeta,
    reorderPlaylistTracks,
    deduplicatePlaylist,
    duplicatePlaylist,
    deletePlaylist,
    downloadPlaylist,
    downloadingIds,
  } = useLibraryStore();

  const isLikedSongs = playlistId === 'liked-songs';
  const customPlaylist = storePlaylists.find((p) => p.id === playlistId);

  const [isEditingName, setIsEditingName] = useState(false);
  const [editName, setEditName] = useState('');
  const [isEditingDesc, setIsEditingDesc] = useState(false);
  const [editDesc, setEditDesc] = useState('');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [isReorderMode, setIsReorderMode] = useState(false);
  const [dragIndex, setDragIndex] = useState(null);

  const readSavedSortKey = (id) => {
    try {
      return localStorage.getItem(`sc_playlist_sort_${id}`) || 'custom';
    } catch {
      return 'custom';
    }
  };

  const [sortKey, setSortKey] = useState(() => readSavedSortKey(playlistId));

  // Sync sortKey and reset transient UI state whenever playlistId changes
  useEffect(() => {
    setSortKey(readSavedSortKey(playlistId));
    setFilterQuery('');
    setIsSearchOpen(false);
    setIsEditingName(false);
    setIsEditingDesc(false);
    setIsReorderMode(false);
    setDragIndex(null);
  }, [playlistId]);

  const handleSortChange = (newKey) => {
    setSortKey(newKey);
    if (newKey !== 'custom') setIsReorderMode(false);
    try {
      localStorage.setItem(`sc_playlist_sort_${playlistId}`, newKey);
    } catch {
      // ignore storage access restrictions
    }
  };

  let title = 'Playlist';
  let description = 'Personal playlist collection.';
  let creatorLabel = 'Your Playlist';

  if (isLikedSongs) {
    title = 'Liked Songs';
    creatorLabel = 'Pinned Vault';
    description = 'All your saved tracks, synchronized directly with your personal guest session.';
  } else if (customPlaylist) {
    title = customPlaylist.name || customPlaylist.title;
    creatorLabel = 'Your Playlist';
    description = customPlaylist.description || '';
  } else if (playlistId) {
    title = playlistId.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  const rawTracks = useMemo(() => {
    if (isLikedSongs) {
      return likedSongs.map((s, idx) =>
        normalizeTrackMetadata(s, {
          addedAt: s.addedAt !== undefined ? s.addedAt : 1000000 + idx,
        })
      );
    }
    if (customPlaylist) {
      const list =
        Array.isArray(customPlaylist.tracks) && customPlaylist.tracks.length > 0
          ? customPlaylist.tracks
          : loadSavedTracks(playlistId);
      return list.map((t, idx) =>
        normalizeTrackMetadata(t, {
          addedAt: t.addedAt !== undefined ? t.addedAt : 1000000 + idx,
        })
      );
    }
    const fallbackList = loadSavedTracks(playlistId);
    if (fallbackList.length > 0) {
      return fallbackList.map((t, idx) =>
        normalizeTrackMetadata(t, {
          addedAt: t.addedAt !== undefined ? t.addedAt : 1000000 + idx,
        })
      );
    }
    return [];
  }, [isLikedSongs, likedSongs, customPlaylist, playlistId]);

  const duplicateCount = useMemo(() => {
    if (!customPlaylist || rawTracks.length < 2) return 0;
    const seenIds = new Set();
    const seenKeys = new Set();
    let dups = 0;
    for (const track of rawTracks) {
      const vid = track?.videoId || track?.id || '';
      const key = track?.songKey || buildSongKey(track)?.songKey || '';
      if ((vid && seenIds.has(vid)) || (key && seenKeys.has(key))) {
        dups += 1;
      } else {
        if (vid) seenIds.add(vid);
        if (key) seenKeys.add(key);
      }
    }
    return dups;
  }, [customPlaylist, rawTracks]);

  const covers = useMemo(() => {
    if (isLikedSongs) return [];
    if (customPlaylist?.coverUrl) return [customPlaylist.coverUrl];
    const unique = [];
    const seen = new Set();
    for (const t of rawTracks) {
      const url = t?.cover || t?.thumbnailUrl || '';
      if (url && !seen.has(url)) {
        seen.add(url);
        unique.push(url);
        if (unique.length >= 4) break;
      }
    }
    return unique;
  }, [isLikedSongs, rawTracks, customPlaylist]);

  const sortedTracks = useMemo(() => {
    return sortPlaylistTracks(rawTracks, sortKey);
  }, [rawTracks, sortKey]);

  const displayedTracks = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return sortedTracks;
    return sortedTracks.filter((t) => {
      const tTitle = String(t?.title || '').toLowerCase();
      const tArtist = String(t?.artist || '').toLowerCase();
      return tTitle.includes(q) || tArtist.includes(q);
    });
  }, [sortedTracks, filterQuery]);

  const totalDurationSeconds = useMemo(
    () => displayedTracks.reduce((sum, t) => sum + getTrackDurationSeconds(t), 0),
    [displayedTracks]
  );

  const isPlaylistCurrentlyPlaying = useMemo(() => {
    if (!isPlaying || !currentTrack || displayedTracks.length === 0) return false;
    const cid = currentTrack.videoId || currentTrack.id;
    return displayedTracks.some((t) => (t.videoId || t.id) === cid);
  }, [isPlaying, currentTrack, displayedTracks]);

  const canReorder = Boolean(
    customPlaylist && sortKey === 'custom' && !filterQuery.trim() && sortedTracks.length > 1
  );

  const handlePlayAll = () => {
    if (displayedTracks.length === 0) {
      showToast('No tracks in this playlist yet');
      return;
    }
    if (isPlaylistCurrentlyPlaying) {
      togglePlay();
      return;
    }
    playTrack(displayedTracks[0], displayedTracks, {
      origin: 'playlist',
      forceShuffle: false,
      forceMagicShuffle: false,
    });
    showToast(`Playing ${title}`);
  };

  const handleShufflePlay = () => {
    if (displayedTracks.length > 0) {
      const randomIndex = Math.floor(Math.random() * displayedTracks.length);
      enableShuffleForQueue(displayedTracks[randomIndex], displayedTracks, {
        magic: false,
        origin: 'playlist',
      });
      showToast(`Shuffling ${title}`);
    } else {
      showToast('No tracks in this playlist yet');
    }
  };

  const handleMagicShufflePlay = () => {
    if (displayedTracks.length > 0) {
      const randomIndex = Math.floor(Math.random() * displayedTracks.length);
      enableShuffleForQueue(displayedTracks[randomIndex], displayedTracks, {
        magic: true,
        origin: 'playlist',
      });
    } else {
      showToast('No tracks in this playlist yet');
    }
  };

  const handleDownloadPlaylist = () => {
    if (sortedTracks.length === 0) {
      showToast('No tracks in this playlist yet');
      return;
    }
    const added = downloadPlaylist(sortedTracks);
    if (added > 0) {
      showToast(`Queued ${added} track${added === 1 ? '' : 's'} for offline download`);
    } else {
      showToast('All tracks in this playlist are already downloaded or queued');
    }
  };

  const playlistDownloadingCount = useMemo(() => {
    if (!downloadingIds || sortedTracks.length === 0) return 0;
    return sortedTracks.filter((t) => downloadingIds.has(t.videoId || t.id)).length;
  }, [downloadingIds, sortedTracks]);

  const handleRemoveTrack = async (track) => {
    if (!customPlaylist) return;
    const res = await removeTrackFromPlaylist(customPlaylist.id, track.videoId || track.id);
    if (res?.removed) {
      showToast(`Removed "${track.title}" from ${res.playlistName}`);
    }
  };

  const handleNameSave = async () => {
    const trimmed = editName.trim();
    if (customPlaylist && trimmed && trimmed !== customPlaylist.name) {
      const ok = await updatePlaylistMeta(customPlaylist.id, { name: trimmed });
      showToast(ok ? `Renamed playlist to "${trimmed}"` : 'Failed to rename playlist');
    }
    setIsEditingName(false);
  };

  const handleDescSave = async () => {
    const trimmed = editDesc.trim();
    if (customPlaylist && trimmed !== (customPlaylist.description || '')) {
      const ok = await updatePlaylistMeta(customPlaylist.id, { description: trimmed });
      showToast(ok ? 'Updated playlist description' : 'Failed to update description');
    }
    setIsEditingDesc(false);
  };

  const handleDuplicate = async () => {
    if (!customPlaylist) return;
    const copy = await duplicatePlaylist(customPlaylist.id);
    if (copy?.id) {
      showToast(`Created "${copy.name}"`);
      navigate(`/playlist/${copy.id}`);
    } else {
      showToast('Failed to duplicate playlist');
    }
  };

  const handleDeduplicate = async () => {
    if (!customPlaylist) return;
    const { removedCount } = await deduplicatePlaylist(customPlaylist.id);
    if (removedCount > 0) {
      showToast(`Removed ${removedCount} duplicate${removedCount === 1 ? '' : 's'}`);
    } else {
      showToast('No duplicate tracks found');
    }
  };

  const handleMoveTrack = async (fromIdx, toIdx) => {
    if (!customPlaylist || toIdx < 0 || toIdx >= sortedTracks.length || fromIdx === toIdx) return;
    await reorderPlaylistTracks(customPlaylist.id, fromIdx, toIdx);
  };

  const heroMenuItems = (() => {
    if (isLikedSongs || !customPlaylist) return [];
    const items = [
      {
        id: 'rename',
        label: 'Rename Playlist',
        icon: Pencil,
        onClick: () => {
          setEditName(customPlaylist.name || title);
          setIsEditingName(true);
        },
      },
      {
        id: 'edit-desc',
        label: 'Edit Description',
        icon: AlignLeft,
        onClick: () => {
          setEditDesc(customPlaylist.description || '');
          setIsEditingDesc(true);
        },
      },
    ];
    if (canReorder) {
      items.push({
        id: 'reorder',
        label: isReorderMode ? 'Done Reordering' : 'Reorder Tracks',
        icon: GripVertical,
        active: isReorderMode,
        onClick: () => setIsReorderMode((prev) => !prev),
      });
    }
    items.push(
      {
        id: 'duplicate',
        label: 'Duplicate Playlist',
        icon: Copy,
        onClick: handleDuplicate,
      },
      {
        id: 'dedupe',
        label: 'Remove Duplicates',
        icon: Layers,
        badge: duplicateCount,
        onClick: handleDeduplicate,
      },
      { divider: true },
      {
        id: 'delete',
        label: 'Delete Playlist',
        icon: Trash2,
        danger: true,
        onClick: () => setShowDeleteConfirm(true),
      }
    );
    return items;
  })();

  return (
    <div className="@container w-full h-full flex flex-col overflow-y-auto overflow-x-hidden no-scrollbar px-1.5 sm:px-2 py-1 pb-[calc(7.5rem+env(safe-area-inset-bottom,0px))] lg:pb-28">
      <PlaylistHero
        title={title}
        creatorLabel={creatorLabel}
        metaText={formatPlaylistSummary(displayedTracks.length, totalDurationSeconds)}
        description={description}
        covers={covers}
        isLikedSongs={isLikedSongs}
        backLabel="Library"
        onBack={() => navigate('/library')}
        isPlaying={isPlaylistCurrentlyPlaying}
        isShuffleActive={isShuffle && !isMagicShuffle}
        playDisabled={displayedTracks.length === 0}
        onPlay={handlePlayAll}
        onShuffle={handleShufflePlay}
        rightAction={{
          icon: Sparkles,
          label: 'Magic Shuffle',
          title: 'Magic Shuffle (1 discovery every 5 songs)',
          active: isMagicShuffle,
          disabled: displayedTracks.length === 0,
          onClick: handleMagicShufflePlay,
        }}
        showSearchToggle={rawTracks.length > 5}
        isSearchOpen={isSearchOpen}
        onToggleSearch={() => {
          setIsSearchOpen((prev) => {
            if (prev) setFilterQuery('');
            return !prev;
          });
        }}
        onDownload={handleDownloadPlaylist}
        downloadLoadingCount={playlistDownloadingCount}
        downloadDisabled={sortedTracks.length === 0}
        sortOptions={DEFAULT_PLAYLIST_SORT_OPTIONS}
        sortKey={sortKey}
        onSortChange={handleSortChange}
        menuItems={heroMenuItems}
        isEditingName={isEditingName}
        editName={editName}
        onEditNameChange={setEditName}
        onSaveName={handleNameSave}
        onCancelEditName={() => {
          setEditName(customPlaylist?.name || title);
          setIsEditingName(false);
        }}
        onStartEditName={
          customPlaylist
            ? () => {
                setEditName(customPlaylist.name || title);
                setIsEditingName(true);
              }
            : undefined
        }
        isEditingDescription={isEditingDesc}
        editDescription={editDesc}
        onEditDescriptionChange={setEditDesc}
        onSaveDescription={handleDescSave}
        onCancelEditDescription={() => {
          setEditDesc(customPlaylist?.description || '');
          setIsEditingDesc(false);
        }}
      >
        {/* Collapsible In-Playlist Search Filter */}
        {isSearchOpen && rawTracks.length > 5 && (
          <div className="mt-4 flex items-center gap-2 px-3.5 py-2 rounded-full bg-black/35 border border-white/15 focus-within:border-[#1ED760]/60 transition">
            <Search className="w-4 h-4 text-[#8A8A8E] shrink-0" aria-hidden="true" />
            <input
              type="text"
              autoFocus
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Find in playlist..."
              aria-label="Filter songs or artists in playlist"
              className="bg-transparent border-none outline-none text-xs sm:text-sm text-[#F4F4F2] placeholder-[#8A8A8E] flex-1 min-w-0"
            />
            {filterQuery && (
              <button
                type="button"
                onClick={() => setFilterQuery('')}
                aria-label="Clear playlist filter"
                className="w-7 h-7 rounded-full hover:bg-white/10 text-[#8A8A8E] hover:text-white flex items-center justify-center transition cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </PlaylistHero>

      {/* Delete Playlist Confirmation Dialog */}
      <ConfirmDialog
        open={showDeleteConfirm}
        title="Delete Playlist"
        message={`Are you sure you want to delete "${title}"? This cannot be undone.`}
        confirmLabel="Delete"
        onConfirm={async () => {
          setShowDeleteConfirm(false);
          const ok = await deletePlaylist(playlistId);
          if (ok) {
            showToast('Playlist deleted');
            navigate('/library');
          } else {
            showToast('Failed to delete playlist');
          }
        }}
        onCancel={() => setShowDeleteConfirm(false)}
      />

      {/* Sleek Apple-Music-Style Hairline-Divided Track List */}
      {displayedTracks.length > 0 ? (
        <>
          <div className="rounded-2xl bg-white/[0.02] border border-white/[0.06] divide-y divide-white/[0.07] overflow-visible">
            {displayedTracks.map((t, idx) => (
              <PlaylistTrackRow
                key={`${t.id || t.videoId}-${idx}`}
                track={t}
                index={idx}
                queue={displayedTracks}
                canReorder={canReorder}
                isReorderMode={isReorderMode}
                totalCount={displayedTracks.length}
                showRemove={Boolean(customPlaylist)}
                onPlayTrack={(track, list) =>
                  playTrack(track, list, { origin: 'playlist' })
                }
                onMoveUp={() => handleMoveTrack(idx, idx - 1)}
                onMoveDown={() => handleMoveTrack(idx, idx + 1)}
                onRemove={handleRemoveTrack}
                onDragStart={() => {
                  if (canReorder) setDragIndex(idx);
                }}
                onDragOver={(e) => {
                  if (canReorder) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (!canReorder) return;
                  e.preventDefault();
                  if (dragIndex !== null && dragIndex !== idx) {
                    handleMoveTrack(dragIndex, idx);
                  }
                  setDragIndex(null);
                }}
                onDragEnd={() => setDragIndex(null)}
                isDragging={canReorder && dragIndex === idx}
              />
            ))}
          </div>

          <footer className="px-3 pt-4 pb-2 text-xs text-[#8A8A8E] font-medium">
            {formatPlaylistSummary(displayedTracks.length, totalDurationSeconds, { long: true })}
          </footer>
        </>
      ) : (
        <EmptyState
          title={filterQuery.trim() ? 'No Matching Tracks' : 'No Tracks In This Playlist'}
          description={
            filterQuery.trim()
              ? `No songs or artists matched "${filterQuery.trim()}".`
              : 'Add tracks to this playlist from Search or your player controls.'
          }
        />
      )}
    </div>
  );
}
