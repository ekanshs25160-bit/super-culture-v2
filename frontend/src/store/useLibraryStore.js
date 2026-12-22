import { create } from 'zustand';
import { apiClient, API_BASE } from '../services/api.js';
import {
  MOODS_LIST,
  normalizeTrack,
  loadSavedTracks,
  persistTracks,
  loadFollowedArtists,
  saveFollowedArtists,
  loadDownloadedTracks,
  saveDownloadedTracks,
} from './libraryHelpers.js';
import { Capacitor } from '@capacitor/core';
import {
  saveOfflineAudioBlob,
  deleteOfflineAudioBlob,
  saveOfflineArtworkBlob,
  clearOfflineAudioDB,
} from '../utils/indexedDbAudio.js';
import { createDownloadQueue } from '../utils/downloadQueue.js';
import { StreamProxy } from '../services/nativeYtClient.js';
import { fetchLyricsForCurrentTrack } from '../services/lyricsClient.js';
import { useUiStore } from './useUiStore.js';
import { recordLibraryFeedback } from '../recommendation/runtime.js';
import { recommendationEngine } from '../recommendation/index.js';
import { buildSongKey } from '../recommendation/normalize.js';

const GENERATED_MIX_META_KEY = 'superculture_generated_mix_meta_v1';

let sharedDownloadQueue = null;
function getSharedDownloadQueue(get, set) {
  if (!sharedDownloadQueue) {
    sharedDownloadQueue = createDownloadQueue({
      concurrency: 2,
      worker: (track, { reportProgress }) => get().downloadTrack(track, { reportProgress }),
      onCancel: (videoId) => {
        if (Capacitor.isNativePlatform() && typeof StreamProxy?.cancelDownload === 'function') {
          StreamProxy.cancelDownload({ videoId }).catch(() => {});
        }
      },
      onUpdate: (snapshot) => {
        set({ downloadQueueState: snapshot });
      },
    });
  }
  return sharedDownloadQueue;
}

function loadGeneratedMixMetaMap() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(GENERATED_MIX_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveGeneratedMixMetaMap(map) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(GENERATED_MIX_META_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function markPlaylistAsGeneratedMix(playlistId, clusterId = '') {
  if (!playlistId) return;
  const map = loadGeneratedMixMetaMap();
  map[playlistId] = {
    isGeneratedMix: true,
    generatedClusterId: typeof clusterId === 'string' ? clusterId : '',
  };
  saveGeneratedMixMetaMap(map);
}

function removeGeneratedMixMeta(playlistId) {
  if (!playlistId) return;
  const map = loadGeneratedMixMetaMap();
  if (Object.prototype.hasOwnProperty.call(map, playlistId)) {
    delete map[playlistId];
    saveGeneratedMixMetaMap(map);
  }
}

function applyGeneratedMixMeta(playlist) {
  if (!playlist || typeof playlist !== 'object') return playlist;
  if (playlist.isGeneratedMix === true) return playlist;
  const map = loadGeneratedMixMetaMap();
  const meta = map[playlist.id];
  if (meta?.isGeneratedMix) {
    return {
      ...playlist,
      isGeneratedMix: true,
      generatedClusterId: meta.generatedClusterId || playlist.generatedClusterId || '',
    };
  }
  return playlist;
}

export const useLibraryStore = create((set, get) => ({
  likedSongs: [],
  likedSongIds: new Set(),
  likedCount: 0,
  playlists: [],
  followedArtists: loadFollowedArtists(),
  downloadedTracks: loadDownloadedTracks(),
  downloadingIds: new Set(),
  downloadProgressMap: {},
  downloadQueueState: {},
  mood: MOODS_LIST[0],
  mode: 'public',
  loading: false,
  error: null,

  isLiked: (videoId) => {
    if (!videoId) return false;
    return (
      get().likedSongIds.has(videoId) ||
      get().likedSongs.some((s) => s.videoId === videoId || s.id === videoId)
    );
  },

  isDownloaded: (videoId) => {
    if (!videoId) return false;
    return get().downloadedTracks.some((t) => (t.videoId || t.id) === videoId);
  },

  isDownloading: (videoId) => {
    if (!videoId) return false;
    return get().downloadingIds.has(videoId);
  },

  fetchLibraryOverview: async () => {
    set({ loading: true, error: null });
    try {
      const data = await apiClient.library.getOverview();
      const serverLikedIds = new Set((data.likedSongs || []).map((s) => s.videoId || s.id));

      let activeMood = get().mood;
      if (data.user?.mood) {
        const found = MOODS_LIST.find((m) => m.name.toLowerCase() === data.user.mood.toLowerCase());
        if (found) activeMood = found;
      }

      const serverPlaylists = Array.isArray(data.playlists) ? data.playlists : [];
      const mergedPlaylists = serverPlaylists.map((p) => {
        const localTracks = loadSavedTracks(p.id);
        const rawTracks = Array.isArray(p.tracks) && p.tracks.length > 0 ? p.tracks : localTracks;
        return applyGeneratedMixMeta({
          ...p,
          tracks: rawTracks.map((t, idx) =>
            normalizeTrack(t, {
              addedAt: t.addedAt !== undefined ? t.addedAt : (1000000 + idx),
            })
          ),
        });
      });

      const currentList = get().playlists;
      for (const cur of currentList) {
        if (!mergedPlaylists.some((p) => p.id === cur.id)) {
          mergedPlaylists.push(applyGeneratedMixMeta(cur));
        }
      }

      const nextLikedList = Array.isArray(data.likedSongs) ? data.likedSongs : [];
      set({
        likedSongs: nextLikedList,
        likedSongIds: serverLikedIds,
        likedCount: data.likedSongs?.length ?? 0,
        playlists: mergedPlaylists,
        mood: activeMood,
        mode: data.user?.mode || 'public',
        loading: false,
      });

      recommendationEngine
        .syncLibrarySnapshot({
          likedTracks: nextLikedList,
          playlistTracks: mergedPlaylists
            .filter((p) => !p?.isGeneratedMix)
            .flatMap((p) => (Array.isArray(p?.tracks) ? p.tracks : [])),
        })
        .catch(() => {});
    } catch (err) {
      console.warn('[LibraryStore] Failed to fetch overview:', err.message);
      set({ loading: false, error: err.message });
    }
  },

  toggleLike: async (track) => {
    if (!track) return;
    const videoId = track.videoId || track.id;
    if (!videoId) return;

    const prevLikedIds = new Set(get().likedSongIds);
    const prevLikedSongs = [...get().likedSongs];
    const prevCount = get().likedCount;

    const wasLiked = prevLikedIds.has(videoId);
    const nextLikedIds = new Set(prevLikedIds);
    let nextLikedSongs = [...prevLikedSongs];
    let nextCount;

    if (wasLiked) {
      nextLikedIds.delete(videoId);
      nextLikedSongs = nextLikedSongs.filter((s) => (s.videoId || s.id) !== videoId);
      nextCount = Math.max(0, prevCount - 1);
    } else {
      nextLikedIds.add(videoId);
      nextLikedSongs.unshift({
        videoId,
        id: videoId,
        title: track.title,
        artist: track.artist,
        thumbnailUrl: track.cover || track.thumbnailUrl || track.thumbnail_url,
        cover: track.cover || track.thumbnailUrl || track.thumbnail_url,
        duration: track.seconds || 210,
        seconds: track.seconds || 210,
      });
      nextCount = prevCount + 1;
    }

    set({
      likedSongIds: nextLikedIds,
      likedSongs: nextLikedSongs,
      likedCount: nextCount,
    });

    const isNowLiked = !wasLiked;
    recordLibraryFeedback({
      track: { ...track, videoId },
      action: isNowLiked ? 'like' : 'unlike',
      origin: 'library',
    }).catch(() => {});

    try {
      const res = await apiClient.library.toggleLike(videoId, {
        videoId,
        title: track.title,
        artist: track.artist,
        thumbnailUrl: track.cover || track.thumbnailUrl || track.thumbnail_url,
        duration: track.seconds || 210,
      });

      if (typeof res?.likedSongsCount === 'number') {
        set({ likedCount: res.likedSongsCount });
      }
    } catch (err) {
      console.error('[LibraryStore] toggleLike failed, rolling back:', err);
      set({
        likedSongIds: prevLikedIds,
        likedSongs: prevLikedSongs,
        likedCount: prevCount,
        error: 'Failed to update like status',
      });
    }
  },

  createPlaylist: async (name, description = '', options = {}) => {
    if (!name?.trim()) return null;

    const isGeneratedMix = Boolean(options?.isGeneratedMix);
    const generatedClusterId =
      typeof options?.generatedClusterId === 'string'
        ? options.generatedClusterId
        : '';

    const tempId = `temp-playlist-${Date.now()}`;
    const tempPlaylist = {
      id: tempId,
      name: name.trim(),
      description,
      coverUrl: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop',
      tracks: [],
      createdAt: new Date().toISOString(),
      ...(isGeneratedMix ? { isGeneratedMix: true, generatedClusterId } : {}),
    };

    const prevPlaylists = [...get().playlists];
    set({ playlists: [tempPlaylist, ...prevPlaylists] });

    try {
      const res = await apiClient.library.createPlaylist(name, description);
      const serverPlaylist = res.playlist || res;
      const normalized = {
        ...serverPlaylist,
        tracks: Array.isArray(serverPlaylist.tracks) ? serverPlaylist.tracks : [],
        ...(isGeneratedMix ? { isGeneratedMix: true, generatedClusterId } : {}),
      };
      if (isGeneratedMix && normalized.id) {
        markPlaylistAsGeneratedMix(normalized.id, generatedClusterId);
      }
      set({
        playlists: [normalized, ...prevPlaylists],
      });
      return normalized;
    } catch (err) {
      console.error('[LibraryStore] createPlaylist failed, rolling back:', err);
      set({ playlists: prevPlaylists, error: 'Failed to create playlist' });
      return null;
    }
  },

  addTrackToPlaylist: (playlistId, track) => {
    if (!playlistId || !track) return { added: false, reason: 'invalid_args' };
    const playlists = get().playlists;
    const target = playlists.find((p) => p.id === playlistId);
    if (!target) return { added: false, reason: 'not_found' };

    const existingTracks = Array.isArray(target.tracks) ? target.tracks : [];
    const baseTimestamp = Date.now();
    const normalized = normalizeTrack(track, {
      addedAt: baseTimestamp + existingTracks.length,
    });
    if (!normalized?.videoId) return { added: false, reason: 'invalid_track' };
    const isDuplicate = existingTracks.some(
      (t) => (t.videoId && t.videoId === normalized.videoId) || t.id === normalized.id
    );

    const playlistName = target.name || target.title || 'Playlist';
    if (isDuplicate) {
      return { added: false, reason: 'duplicate', playlistName };
    }

    const nextTracks = [...existingTracks, normalized];
    const nextPlaylists = playlists.map((p) =>
      p.id === playlistId ? { ...p, tracks: nextTracks } : p
    );

    persistTracks(playlistId, nextTracks);
    set({ playlists: nextPlaylists });

    recordLibraryFeedback({
      track: normalized,
      action: 'add_to_playlist',
      origin: 'playlist',
    }).catch(() => {});

    // Persist to backend SQLite when not a local temporary playlist
    if (!playlistId.startsWith('temp-playlist-') && apiClient.library?.addTrackToPlaylist) {
      apiClient.library.addTrackToPlaylist(playlistId, normalized).catch((err) => {
        console.warn('[LibraryStore] Failed to save track to backend playlist:', err?.message);
      });
    }

    return { added: true, playlistName };
  },

  removeTrackFromPlaylist: async (playlistId, videoId) => {
    if (!playlistId || !videoId) return { removed: false };
    const playlists = get().playlists;
    const target = playlists.find((p) => p.id === playlistId);
    if (!target) return { removed: false };

    const existingTracks = Array.isArray(target.tracks) ? target.tracks : [];
    const nextTracks = existingTracks.filter(
      (t) => (t.videoId || t.id) !== videoId
    );

    const playlistName = target.name || target.title || 'Playlist';
    const nextPlaylists = playlists.map((p) =>
      p.id === playlistId ? { ...p, tracks: nextTracks } : p
    );

    persistTracks(playlistId, nextTracks);
    set({ playlists: nextPlaylists });

    if (!playlistId.startsWith('temp-playlist-')) {
      try {
        await apiClient.library.removeTrackFromPlaylist(playlistId, videoId);
      } catch (err) {
        console.error('[LibraryStore] removeTrackFromPlaylist API error:', err);
        persistTracks(playlistId, existingTracks);
        set({ playlists });
        return { removed: false, playlistName };
      }
    }

    return { removed: true, playlistName };
  },

  deletePlaylist: async (id) => {
    if (!id || id === 'liked-songs') return false;

    const prevPlaylists = [...get().playlists];
    const nextPlaylists = prevPlaylists.filter((p) => p.id !== id);
    set({ playlists: nextPlaylists });

    try {
      localStorage.removeItem(`superculture_playlist_tracks_${id}`);
    } catch {
      // ignore
    }
    removeGeneratedMixMeta(id);

    if (id.startsWith('temp-playlist-')) {
      return true;
    }

    try {
      await apiClient.library.deletePlaylist(id);
      return true;
    } catch (err) {
      console.error('[LibraryStore] deletePlaylist failed, rolling back:', err);
      set({ playlists: prevPlaylists, error: 'Failed to delete playlist' });
      return false;
    }
  },

  updatePlaylistMeta: async (playlistId, { name, description } = {}) => {
    if (!playlistId) return false;
    const prevPlaylists = get().playlists;
    const target = prevPlaylists.find((p) => p.id === playlistId);
    if (!target) return false;

    const patch = {};
    if (name !== undefined && String(name).trim()) {
      patch.name = String(name).trim().slice(0, 120);
    }
    if (description !== undefined) {
      patch.description = String(description).slice(0, 500);
    }
    if (Object.keys(patch).length === 0) return true;

    const nextPlaylists = prevPlaylists.map((p) =>
      p.id === playlistId ? { ...p, ...patch, updatedAt: new Date().toISOString() } : p
    );
    set({ playlists: nextPlaylists });

    if (playlistId.startsWith('temp-playlist-') || !apiClient.library?.updatePlaylist) {
      return true;
    }

    try {
      await apiClient.library.updatePlaylist(playlistId, patch);
      return true;
    } catch (err) {
      console.error('[LibraryStore] updatePlaylistMeta failed, rolling back:', err);
      set({ playlists: prevPlaylists, error: 'Failed to update playlist' });
      return false;
    }
  },

  updatePlaylistName: (playlistId, newName) =>
    get().updatePlaylistMeta(playlistId, { name: newName }),

  reorderPlaylistTracks: async (playlistId, fromIndex, toIndex) => {
    if (!playlistId) return false;
    const prevPlaylists = get().playlists;
    const target = prevPlaylists.find((p) => p.id === playlistId);
    if (!target || !Array.isArray(target.tracks)) return false;

    const list = [...target.tracks];
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= list.length ||
      toIndex >= list.length ||
      fromIndex === toIndex
    ) {
      return false;
    }

    const [moved] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, moved);

    const nextPlaylists = prevPlaylists.map((p) =>
      p.id === playlistId ? { ...p, tracks: list } : p
    );
    persistTracks(playlistId, list);
    set({ playlists: nextPlaylists });

    if (playlistId.startsWith('temp-playlist-') || !apiClient.library?.reorderPlaylistTracks) {
      return true;
    }

    try {
      const videoIds = list.map((t) => t.videoId || t.id).filter(Boolean);
      await apiClient.library.reorderPlaylistTracks(playlistId, videoIds);
      return true;
    } catch (err) {
      console.error('[LibraryStore] reorderPlaylistTracks failed, rolling back:', err);
      persistTracks(playlistId, target.tracks);
      set({ playlists: prevPlaylists, error: 'Failed to reorder playlist' });
      return false;
    }
  },

  deduplicatePlaylist: async (playlistId) => {
    if (!playlistId) return { removedCount: 0 };
    const playlists = get().playlists;
    const target = playlists.find((p) => p.id === playlistId);
    if (!target || !Array.isArray(target.tracks)) return { removedCount: 0 };

    const seenIds = new Set();
    const seenKeys = new Set();
    const uniqueTracks = [];
    const removedVideoIds = [];

    for (const track of target.tracks) {
      const vid = track?.videoId || track?.id || '';
      const key = track?.songKey || buildSongKey(track)?.songKey || '';
      const isDupId = Boolean(vid && seenIds.has(vid));
      const isDupKey = Boolean(key && seenKeys.has(key));
      if (isDupId || isDupKey) {
        if (vid) removedVideoIds.push(vid);
        continue;
      }
      if (vid) seenIds.add(vid);
      if (key) seenKeys.add(key);
      uniqueTracks.push(track);
    }

    const removedCount = target.tracks.length - uniqueTracks.length;
    if (removedCount === 0) return { removedCount: 0 };

    const nextPlaylists = playlists.map((p) =>
      p.id === playlistId ? { ...p, tracks: uniqueTracks } : p
    );
    persistTracks(playlistId, uniqueTracks);
    set({ playlists: nextPlaylists });

    if (!playlistId.startsWith('temp-playlist-')) {
      const uniqueRemovedIds = Array.from(new Set(removedVideoIds));
      for (const vid of uniqueRemovedIds) {
        // Only delete from backend if videoId no longer appears in kept tracks
        const stillKept = uniqueTracks.some((t) => (t.videoId || t.id) === vid);
        if (!stillKept && apiClient.library?.removeTrackFromPlaylist) {
          apiClient.library.removeTrackFromPlaylist(playlistId, vid).catch(() => {});
        }
      }
      if (apiClient.library?.reorderPlaylistTracks) {
        const videoIds = uniqueTracks.map((t) => t.videoId || t.id).filter(Boolean);
        apiClient.library.reorderPlaylistTracks(playlistId, videoIds).catch(() => {});
      }
    }

    return { removedCount };
  },

  duplicatePlaylist: async (playlistId) => {
    if (!playlistId) return null;
    const target = get().playlists.find((p) => p.id === playlistId);
    if (!target) return null;
    const baseName = (target.name || target.title || 'Playlist').trim();
    const copyName = `${baseName} (Copy)`;
    const tracks = Array.isArray(target.tracks) ? target.tracks : [];
    // Never inherit isGeneratedMix: true since the user explicitly copied it
    return get().createPlaylistWithMultipleTracks(copyName, tracks, {
      description: target.description || '',
      isGeneratedMix: false,
    });
  },

  createPlaylistWithTrack: async (name, track) => {
    const created = await get().createPlaylist(name);
    if (created && track) {
      get().addTrackToPlaylist(created.id, track);
      return {
        ...created,
        tracks: [normalizeTrack(track)],
      };
    }
    return created;
  },

  createPlaylistWithMultipleTracks: async (name, tracks = [], options = {}) => {
    if (!name?.trim()) return null;
    const created = await get().createPlaylist(
      name.trim(),
      options?.description || '',
      options
    );
    if (!created) return null;

    const isGeneratedMix = Boolean(options?.isGeneratedMix || created.isGeneratedMix);
    const generatedClusterId =
      typeof options?.generatedClusterId === 'string'
        ? options.generatedClusterId
        : created.generatedClusterId || '';

    if (Array.isArray(tracks) && tracks.length > 0) {
      const baseTimestamp = Date.now();
      const normalizedList = tracks
        .map((t, idx) =>
          normalizeTrack(t, {
            addedAt: t.addedAt !== undefined ? t.addedAt : (baseTimestamp + idx),
          })
        )
        .filter(Boolean);
      const firstCover = normalizedList[0]?.cover || normalizedList[0]?.thumbnailUrl;
      const playlists = get().playlists;
      const nextPlaylists = playlists.map((p) =>
        p.id === created.id
          ? {
              ...p,
              coverUrl: firstCover || p.coverUrl,
              tracks: normalizedList,
              ...(isGeneratedMix ? { isGeneratedMix: true, generatedClusterId } : {}),
            }
          : p
      );
      persistTracks(created.id, normalizedList);
      set({ playlists: nextPlaylists });

      // Persist to backend SQLite when not a local temporary playlist
      if (created.id && !created.id.startsWith('temp-playlist-') && apiClient.library?.addTracksBatch) {
        try {
          await apiClient.library.addTracksBatch(created.id, normalizedList);
        } catch (batchErr) {
          console.warn('[LibraryStore] Failed to save batch tracks to backend:', batchErr?.message);
        }
      }

      // Background sync to ensure store and server are 100% aligned
      get().fetchLibraryOverview().catch(() => {});

      return {
        ...created,
        coverUrl: firstCover || created.coverUrl,
        tracks: normalizedList,
        ...(isGeneratedMix ? { isGeneratedMix: true, generatedClusterId } : {}),
      };
    }
    return created;
  },

  saveGeneratedMixAsPlaylist: async ({ name, tracks = [], clusterId = '' } = {}) => {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) return null;
    const safeClusterId = typeof clusterId === 'string' ? clusterId : '';
    return get().createPlaylistWithMultipleTracks(cleanName, tracks, {
      description: 'Saved from Recommendations · excluded from baseline playlist weighting',
      isGeneratedMix: true,
      generatedClusterId: safeClusterId,
    });
  },

  downloadTrack: async (track, { reportProgress } = {}) => {
    if (!track) return false;
    const videoId = track.videoId || track.id;
    if (!videoId) return false;
    if (get().isDownloaded(videoId)) return true;

    if (useUiStore.getState().offlineModeEnabled) {
      set({ error: 'Disable Offline Mode to download new tracks' });
      return false;
    }

    const currentDownloading = new Set(get().downloadingIds);
    currentDownloading.add(videoId);
    set({
      downloadingIds: currentDownloading,
      downloadProgressMap: { ...get().downloadProgressMap, [videoId]: 0 },
    });

    let progressHandle = null;
    try {
      const updatePct = (pct) => {
        const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        set({
          downloadProgressMap: { ...get().downloadProgressMap, [videoId]: clamped },
        });
        reportProgress?.(clamped);
      };

      const isNative = Capacitor.isNativePlatform();
      if (isNative && typeof StreamProxy?.downloadTrackToDisk === 'function') {
        if (typeof StreamProxy.addListener === 'function') {
          try {
            progressHandle = await StreamProxy.addListener('downloadProgress', (ev) => {
              if (ev?.videoId === videoId) updatePct(ev.percent);
            });
          } catch {
            // ignore listener errors
          }
        }
        const streamMeta = await apiClient.music.getStreamUrl(videoId, 'aac');
        const resolvedUrl = streamMeta?.url || '';
        const fullAudioUrl = resolvedUrl.startsWith('http') ? resolvedUrl : `${API_BASE}${resolvedUrl}`;
        await StreamProxy.downloadTrackToDisk({
          videoId,
          url: fullAudioUrl,
        });
        updatePct(100);
      } else {
        // Desktop Web: single durable copy in IndexedDB (no duplicate Cache API audio write)
        const { url } = await apiClient.music.getStreamUrl(videoId, 'aac');
        const fullAudioUrl = url.startsWith('http') ? url : `${API_BASE}${url}`;

        const audioRes = await fetch(fullAudioUrl);
        if (!audioRes.ok) {
          throw new Error(`Stream fetch failed with status ${audioRes.status}`);
        }
        const audioBlob = await audioRes.blob();
        const saved = await saveOfflineAudioBlob(
          videoId,
          audioBlob,
          audioRes.headers.get('Content-Type') || 'audio/mp4'
        );
        if (!saved) {
          throw new Error('Failed to save audio blob to IndexedDB');
        }
        updatePct(100);
      }

      // Prefetch cover artwork into IndexedDB offline_artwork (never duplicating audio in Cache API)
      const coverUrl = track.cover || track.thumbnailUrl || track.albumArt;
      if (coverUrl && coverUrl.startsWith('http')) {
        fetch(coverUrl, { mode: 'cors' })
          .then((imgRes) => (imgRes.ok ? imgRes.blob() : null))
          .then((imgBlob) => (imgBlob ? saveOfflineArtworkBlob(videoId, imgBlob, imgBlob.type) : null))
          .catch(() => {});
      }

      // Prefetch lyrics so downloaded tracks work with synced lyrics completely offline
      fetchLyricsForCurrentTrack(track).catch(() => {});

      const normalized = normalizeTrack(track);
      const nextDownloaded = [
        normalized,
        ...get().downloadedTracks.filter((t) => (t.videoId || t.id) !== videoId),
      ];
      saveDownloadedTracks(nextDownloaded);

      const nextDownloading = new Set(get().downloadingIds);
      nextDownloading.delete(videoId);
      const nextProgress = { ...get().downloadProgressMap };
      delete nextProgress[videoId];
      set({
        downloadedTracks: nextDownloaded,
        downloadingIds: nextDownloading,
        downloadProgressMap: nextProgress,
      });
      return true;
    } catch (err) {
      console.error('[LibraryStore] downloadTrack failed:', err);
      const nextDownloading = new Set(get().downloadingIds);
      nextDownloading.delete(videoId);
      const nextProgress = { ...get().downloadProgressMap };
      delete nextProgress[videoId];
      set({
        downloadingIds: nextDownloading,
        downloadProgressMap: nextProgress,
        error: `Failed to download "${track.title || 'track'}"`,
      });
      return false;
    } finally {
      progressHandle?.remove?.();
    }
  },

  downloadPlaylist: (tracks = []) => {
    if (!Array.isArray(tracks) || tracks.length === 0) return 0;
    if (useUiStore.getState().offlineModeEnabled) {
      set({ error: 'Disable Offline Mode to download playlists' });
      return 0;
    }
    const queue = getSharedDownloadQueue(get, set);
    const missing = tracks.filter((t) => {
      const vid = t?.videoId || t?.id;
      return vid && !get().isDownloaded(vid);
    });
    return queue.enqueue(missing);
  },

  cancelDownload: (videoId) => {
    if (!videoId) return;
    const queue = getSharedDownloadQueue(get, set);
    queue.cancel(videoId);
    if (Capacitor.isNativePlatform() && typeof StreamProxy?.cancelDownload === 'function') {
      StreamProxy.cancelDownload({ videoId }).catch(() => {});
    }
    const nextDownloading = new Set(get().downloadingIds);
    nextDownloading.delete(videoId);
    const nextProgress = { ...get().downloadProgressMap };
    delete nextProgress[videoId];
    set({ downloadingIds: nextDownloading, downloadProgressMap: nextProgress });
  },

  retryFailedDownloads: () => {
    const queue = getSharedDownloadQueue(get, set);
    return queue.retryFailed();
  },

  removeDownloadedTrack: async (videoId) => {
    if (!videoId) return;

    if (Capacitor.isNativePlatform() && typeof StreamProxy?.deleteLocalDownload === 'function') {
      try {
        await StreamProxy.deleteLocalDownload({ videoId });
      } catch (nativeErr) {
        console.warn('[LibraryStore] Native deleteLocalDownload error:', nativeErr);
      }
    }

    try {
      await deleteOfflineAudioBlob(videoId);
    } catch (idbErr) {
      console.warn('[LibraryStore] IndexedDB audio delete error:', idbErr);
    }

    // Legacy cleanup if previously stored in Cache API
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open('sc-offline-audio');
        await cache.delete(`/offline-audio/${videoId}`);
        await cache.delete(`/offline-art/${videoId}`);
      } catch (err) {
        console.warn('[LibraryStore] Cache deletion error:', err);
      }
    }

    const nextDownloaded = get().downloadedTracks.filter((t) => (t.videoId || t.id) !== videoId);
    saveDownloadedTracks(nextDownloaded);
    set({ downloadedTracks: nextDownloaded });
  },

  removeAllDownloads: async () => {
    const tracks = [...get().downloadedTracks];
    if (Capacitor.isNativePlatform() && typeof StreamProxy?.deleteLocalDownload === 'function') {
      for (const t of tracks) {
        const vid = t.videoId || t.id;
        if (vid) await StreamProxy.deleteLocalDownload({ videoId: vid }).catch(() => {});
      }
    }
    await clearOfflineAudioDB();
    saveDownloadedTracks([]);
    set({ downloadedTracks: [], downloadingIds: new Set(), downloadProgressMap: {} });
  },

  isFollowingArtist: (artistName) => {
    if (!artistName) return false;
    const clean = artistName.trim().toLowerCase();
    return get().followedArtists.some((a) => a.name.toLowerCase() === clean);
  },

  toggleFollowArtist: (artist) => {
    if (!artist) return false;
    const artistName = typeof artist === 'string' ? artist.trim() : (artist.name || '').trim();
    if (!artistName) return false;

    const prev = get().followedArtists;
    const clean = artistName.toLowerCase();
    const isFollowing = prev.some((a) => a.name.toLowerCase() === clean);

    let next;
    if (isFollowing) {
      next = prev.filter((a) => a.name.toLowerCase() !== clean);
    } else {
      const entry = typeof artist === 'object' ? {
        id: `artist-${Date.now()}`,
        name: artistName,
        avatar: artist.avatar || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop',
        genre: artist.genre || 'Electronic',
        followedAt: new Date().toISOString(),
      } : {
        id: `artist-${Date.now()}`,
        name: artistName,
        avatar: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop',
        genre: 'Electronic',
        followedAt: new Date().toISOString(),
      };
      next = [entry, ...prev];
    }

    saveFollowedArtists(next);
    set({ followedArtists: next });
    return !isFollowing;
  },

  setMood: async (index, name) => {
    const nextMood = { index, name };
    set({ mood: nextMood });
    if (name) {
      useUiStore.getState().setMood(name);
    }
    try {
      await apiClient.vibe.updateMoodOrMode({ mood: name.toLowerCase() });
    } catch (err) {
      console.warn('[LibraryStore] updateMood failed on server:', err);
    }
  },

  setMode: async (mode) => {
    set({ mode });
    try {
      await apiClient.vibe.updateMoodOrMode({ mode });
    } catch (err) {
      console.warn('[LibraryStore] updateMode failed on server:', err);
    }
  },
}));
