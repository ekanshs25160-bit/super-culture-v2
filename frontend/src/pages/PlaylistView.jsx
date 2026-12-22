import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Play,
  Shuffle,
  Sparkles,
  Heart,
  Trash2,
  ArrowUpDown,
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
} from 'lucide-react';
import { PageHeader, TrackRow, CoverStack, EmptyState, ConfirmDialog } from '../components/shared';
import { useAudio } from '../hooks/useAudio';
import { useLibraryStore } from '../store/useLibraryStore';
import { loadSavedTracks } from '../store/libraryHelpers';
import { normalizeTrackMetadata, sortPlaylistTracks } from '../utils/csvPlaylistParser';
import { buildSongKey } from '../recommendation/normalize';

export default function PlaylistView() {
  const { playlistId } = useParams();
  const navigate = useNavigate();
  const { playTrack, enableShuffleForQueue, isMagicShuffle, showToast } = useAudio();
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
  const [showActionsMenu, setShowActionsMenu] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [isReorderMode, setIsReorderMode] = useState(false);
  const [dragIndex, setDragIndex] = useState(null);
  const menuRef = useRef(null);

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
    setIsEditingName(false);
    setIsEditingDesc(false);
    setShowActionsMenu(false);
    setIsReorderMode(false);
    setDragIndex(null);
  }, [playlistId]);

  // Close actions menu on outside click
  useEffect(() => {
    if (!showActionsMenu) return undefined;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setShowActionsMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showActionsMenu]);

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

  if (isLikedSongs) {
    title = 'Liked Songs';
    description = 'All your saved tracks, synchronized directly with your personal guest session.';
  } else if (customPlaylist) {
    title = customPlaylist.name || customPlaylist.title;
    description = customPlaylist.description || 'Custom playlist created on Super Culture.';
  } else if (playlistId) {
    title = playlistId.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  const rawTracks = useMemo(() => {
    if (isLikedSongs) {
      return likedSongs.map((s, idx) =>
        normalizeTrackMetadata(s, {
          addedAt: s.addedAt !== undefined ? s.addedAt : (1000000 + idx),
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
          addedAt: t.addedAt !== undefined ? t.addedAt : (1000000 + idx),
        })
      );
    }
    const fallbackList = loadSavedTracks(playlistId);
    if (fallbackList.length > 0) {
      return fallbackList.map((t, idx) =>
        normalizeTrackMetadata(t, {
          addedAt: t.addedAt !== undefined ? t.addedAt : (1000000 + idx),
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
    if (isLikedSongs) return rawTracks.map((t) => t.cover).filter(Boolean);
    if (customPlaylist?.coverUrl) return [customPlaylist.coverUrl];
    if (rawTracks.length > 0 && rawTracks[0].cover) return [rawTracks[0].cover];
    return [];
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

  const canReorder = Boolean(customPlaylist && sortKey === 'custom' && !filterQuery.trim() && sortedTracks.length > 1);

  const handlePlayAll = () => {
    if (displayedTracks.length > 0) {
      playTrack(displayedTracks[0], displayedTracks, {
        origin: 'playlist',
        forceShuffle: false,
        forceMagicShuffle: false,
      });
      showToast(`Playing ${title}`);
    } else {
      showToast('No tracks in this playlist yet');
    }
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
      if (ok) {
        showToast(`Renamed playlist to "${trimmed}"`);
      } else {
        showToast('Failed to rename playlist');
      }
    }
    setIsEditingName(false);
  };

  const handleDescSave = async () => {
    const trimmed = editDesc.trim();
    if (customPlaylist && trimmed !== (customPlaylist.description || '')) {
      const ok = await updatePlaylistMeta(customPlaylist.id, { description: trimmed });
      if (ok) {
        showToast('Updated playlist description');
      } else {
        showToast('Failed to update description');
      }
    }
    setIsEditingDesc(false);
  };

  const handleDuplicate = async () => {
    setShowActionsMenu(false);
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
    setShowActionsMenu(false);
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

  return (
    <div className="w-full h-full flex flex-col overflow-y-auto no-scrollbar px-2 py-1 pb-24">
      <PageHeader
        title={title}
        backTo="/library"
        backLabel="Library"
        meta={`${displayedTracks.length}${filterQuery.trim() ? ` OF ${sortedTracks.length}` : ''} TRACKS`}
      />

      {/* Playlist Hero Header Banner */}
      <div className="sc-card p-5 mb-4 rounded-2xl flex flex-col sm:flex-row items-center sm:items-end gap-5">
        {isLikedSongs ? (
          <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-2xl bg-[#17171A] border border-white/10 flex items-center justify-center shadow-2xl shrink-0">
            <Heart className="w-10 h-10 sm:w-12 sm:h-12 text-[#1ED760] fill-current" aria-hidden="true" />
          </div>
        ) : (
          <CoverStack covers={covers} />
        )}

        <div className="flex-1 min-w-0 text-center sm:text-left">
          <span className="meta-label text-[10px] text-[#1ED760] mb-1.5 block">
            {isLikedSongs ? 'PINNED VAULT' : 'PLAYLIST ARCHIVE'}
          </span>

          {customPlaylist && isEditingName ? (
            <input
              type="text"
              autoFocus
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={handleNameSave}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleNameSave();
                if (e.key === 'Escape') {
                  setEditName(customPlaylist.name);
                  setIsEditingName(false);
                }
              }}
              className="bg-black/50 border border-white/20 text-2xl sm:text-3xl font-serif text-white px-3 py-1 rounded-lg outline-none focus:border-[#1ED760] mb-1 w-full max-w-md"
            />
          ) : (
            <h2
              onClick={() => {
                if (customPlaylist) {
                  setEditName(customPlaylist.name || title);
                  setIsEditingName(true);
                }
              }}
              className={`font-serif italic text-2xl sm:text-3xl font-semibold text-[#F4F4F2] tracking-tight mb-1 truncate ${
                customPlaylist ? 'cursor-pointer hover:text-[#1ED760] transition-colors' : ''
              }`}
              title={customPlaylist ? 'Click to rename' : undefined}
            >
              {title}
            </h2>
          )}

          {customPlaylist && isEditingDesc ? (
            <input
              type="text"
              autoFocus
              value={editDesc}
              maxLength={500}
              onChange={(e) => setEditDesc(e.target.value)}
              onBlur={handleDescSave}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleDescSave();
                if (e.key === 'Escape') {
                  setEditDesc(customPlaylist.description || '');
                  setIsEditingDesc(false);
                }
              }}
              placeholder="Add a description..."
              className="bg-black/50 border border-white/20 text-xs text-[#F4F4F2] px-2.5 py-1.5 rounded-lg outline-none focus:border-[#1ED760] mb-4 w-full max-w-xl"
            />
          ) : (
            <p
              onClick={() => {
                if (customPlaylist) {
                  setEditDesc(customPlaylist.description || '');
                  setIsEditingDesc(true);
                }
              }}
              title={customPlaylist ? 'Click to edit description' : undefined}
              className={`text-xs text-[#8A8A8E] line-clamp-2 mb-4 max-w-xl ${
                customPlaylist ? 'cursor-pointer hover:text-[#F4F4F2] transition-colors' : ''
              }`}
            >
              {description}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 sm:gap-2.5">
            <button
              onClick={handlePlayAll}
              disabled={displayedTracks.length === 0}
              aria-label={`Play all tracks in ${title}`}
              className="sc-pill min-h-[36px] sm:min-h-[40px] px-4 py-2 bg-[#1ED760] hover:bg-[#22e868] disabled:opacity-40 text-[#0B0B0C] font-semibold text-xs flex items-center gap-2 transition cursor-pointer shrink-0"
            >
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
              <span>Play All</span>
            </button>

            <button
              onClick={handleShufflePlay}
              disabled={displayedTracks.length === 0}
              aria-label={`Shuffle play ${title}`}
              className="sc-pill min-h-[36px] sm:min-h-[40px] px-3.5 py-2 bg-white/10 hover:bg-white/20 disabled:opacity-40 text-[#F4F4F2] text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              <Shuffle className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Shuffle</span>
            </button>

            <button
              onClick={handleMagicShufflePlay}
              disabled={displayedTracks.length === 0}
              aria-label={`Magic Shuffle ${title}`}
              title="Shuffles playlist and adds 1 vibe-matched discovery every 5 songs"
              className={`sc-pill min-h-[36px] sm:min-h-[40px] px-3.5 py-2 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0 border disabled:opacity-40 ${
                isMagicShuffle
                  ? 'bg-[#1ED760]/15 border-[#1ED760]/45 text-[#1ED760]'
                  : 'bg-white/10 hover:bg-[#1ED760]/15 border-white/15 hover:border-[#1ED760]/35 text-[#F4F4F2]'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
              <Shuffle className="w-3 h-3" aria-hidden="true" />
              <span>Magic</span>
            </button>

            <button
              onClick={handleDownloadPlaylist}
              disabled={sortedTracks.length === 0}
              aria-label={`Download ${title} for offline listening`}
              className="sc-pill min-h-[36px] sm:min-h-[40px] px-3.5 py-2 bg-white/10 hover:bg-white/20 disabled:opacity-40 border border-white/15 text-[#F4F4F2] text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              {playlistDownloadingCount > 0 ? (
                <Loader2 className="w-3.5 h-3.5 text-[#1ED760] animate-spin" aria-hidden="true" />
              ) : (
                <Download className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
              )}
              <span>{playlistDownloadingCount > 0 ? `Saving (${playlistDownloadingCount})` : 'Download'}</span>
            </button>

            {/* Sort Selector Dropdown */}
            <div className="flex items-center gap-1.5 shrink-0 bg-white/10 hover:bg-white/15 border border-white/15 rounded-full px-3 py-1.5 min-h-[36px] sm:min-h-[40px] text-xs text-[#F4F4F2] transition">
              <ArrowUpDown className="w-3.5 h-3.5 text-[#1ED760] shrink-0" aria-hidden="true" />
              <label htmlFor="playlist-sort-select" className="sr-only">Sort tracks</label>
              <select
                id="playlist-sort-select"
                value={sortKey}
                onChange={(e) => handleSortChange(e.target.value)}
                aria-label="Sort playlist tracks"
                className="bg-transparent text-xs text-[#F4F4F2] font-medium outline-none cursor-pointer pr-1"
              >
                <option value="custom" className="bg-[#121215] text-[#F4F4F2]">Playlist Order</option>
                <option value="date_desc" className="bg-[#121215] text-[#F4F4F2]">Date Added (Newest)</option>
                <option value="date_asc" className="bg-[#121215] text-[#F4F4F2]">Date Added (Oldest)</option>
                <option value="title_asc" className="bg-[#121215] text-[#F4F4F2]">Title (A–Z)</option>
                <option value="artist_asc" className="bg-[#121215] text-[#F4F4F2]">Artist (A–Z)</option>
                <option value="duration_asc" className="bg-[#121215] text-[#F4F4F2]">Duration (Shortest)</option>
              </select>
            </div>

            {canReorder && (
              <button
                onClick={() => setIsReorderMode((prev) => !prev)}
                aria-label={isReorderMode ? 'Finish reordering tracks' : 'Reorder tracks'}
                className={`sc-pill min-h-[36px] sm:min-h-[40px] px-3 py-2 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shrink-0 border ${
                  isReorderMode
                    ? 'bg-[#1ED760]/15 border-[#1ED760]/40 text-[#1ED760]'
                    : 'bg-white/10 hover:bg-white/20 border-white/15 text-[#F4F4F2]'
                }`}
              >
                <GripVertical className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isReorderMode ? 'Done' : 'Reorder'}</span>
              </button>
            )}

            {/* Playlist Actions Menu (⋯) */}
            {!isLikedSongs && customPlaylist && (
              <div ref={menuRef} className="relative shrink-0">
                <button
                  onClick={() => setShowActionsMenu((prev) => !prev)}
                  aria-label="Playlist actions"
                  aria-expanded={showActionsMenu}
                  className="sc-pill min-w-[36px] sm:min-w-[40px] min-h-[36px] sm:min-h-[40px] bg-white/10 hover:bg-white/20 border border-white/15 text-[#F4F4F2] flex items-center justify-center transition cursor-pointer shrink-0"
                >
                  <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
                </button>

                {showActionsMenu && (
                  <div className="absolute right-0 sm:left-0 sm:right-auto mt-2 w-52 rounded-2xl bg-[#151518] border border-white/15 shadow-2xl py-1.5 z-30">
                    <button
                      onClick={handleDuplicate}
                      className="w-full px-3.5 py-2.5 text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center gap-2.5 transition cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
                      <span>Duplicate Playlist</span>
                    </button>

                    <button
                      onClick={handleDeduplicate}
                      className="w-full px-3.5 py-2.5 text-left text-xs text-[#F4F4F2] hover:bg-white/10 flex items-center justify-between gap-2 transition cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5">
                        <Layers className="w-3.5 h-3.5 text-[#8A8A8E]" aria-hidden="true" />
                        <span>Remove Duplicates</span>
                      </span>
                      {duplicateCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full bg-[#1ED760]/20 text-[#1ED760] text-[10px] font-mono">
                          {duplicateCount}
                        </span>
                      )}
                    </button>

                    <div className="my-1 border-t border-white/10" />

                    <button
                      onClick={() => {
                        setShowActionsMenu(false);
                        setShowDeleteConfirm(true);
                      }}
                      className="w-full px-3.5 py-2.5 text-left text-xs text-[#FF5A5F] hover:bg-[#FF5A5F]/15 flex items-center gap-2.5 transition cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Delete Playlist</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* In-Playlist Search Filter (shown when > 5 tracks) */}
      {rawTracks.length > 5 && (
        <div className="mb-3 flex items-center gap-2 px-3.5 py-2 rounded-full bg-white/[0.06] border border-white/10 focus-within:border-[#1ED760]/50 transition">
          <Search className="w-3.5 h-3.5 text-[#8A8A8E] shrink-0" aria-hidden="true" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter songs or artists..."
            aria-label="Filter songs or artists in playlist"
            className="bg-transparent border-none outline-none text-xs text-[#F4F4F2] placeholder-[#8A8A8E] flex-1 min-w-0"
          />
          {filterQuery && (
            <button
              onClick={() => setFilterQuery('')}
              aria-label="Clear playlist filter"
              className="text-[#8A8A8E] hover:text-white transition cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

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

      {/* Track List */}
      <div className="space-y-2">
        {displayedTracks.length > 0 ? (
          displayedTracks.map((t, idx) => (
            <div
              key={(t.id || t.videoId) + '-' + idx}
              draggable={canReorder}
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
              className={`flex items-center gap-1.5 min-w-0 ${
                canReorder && dragIndex === idx ? 'opacity-60' : ''
              }`}
            >
              {canReorder && isReorderMode && (
                <div className="flex flex-col gap-1 shrink-0">
                  <button
                    onClick={() => handleMoveTrack(idx, idx - 1)}
                    disabled={idx === 0}
                    aria-label={`Move ${t.title} up`}
                    className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-25 flex items-center justify-center text-[#F4F4F2] cursor-pointer shrink-0"
                  >
                    <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    onClick={() => handleMoveTrack(idx, idx + 1)}
                    disabled={idx === displayedTracks.length - 1}
                    aria-label={`Move ${t.title} down`}
                    className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-25 flex items-center justify-center text-[#F4F4F2] cursor-pointer shrink-0"
                  >
                    <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              <div className="flex-1 min-w-0">
                <TrackRow
                  track={t}
                  index={idx}
                  queue={displayedTracks}
                  origin="playlist"
                  showRemove={Boolean(customPlaylist)}
                  onRemove={handleRemoveTrack}
                />
              </div>
            </div>
          ))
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
    </div>
  );
}
