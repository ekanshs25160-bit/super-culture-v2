/**
 * Thin runtime wrapper connecting pure `lyricsService.js` to CapacitorHttp / nativeYtClient / apiClient.
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { apiClient, nativeYtClient } from './api.js';
import { useUiStore } from '../store/useUiStore.js';
import {
  getLyricsForTrack as getLyricsCore,
  searchAlternateLyrics as searchAltCore,
  saveCustomLyricsForTrack,
  saveLyricsOffset,
} from './lyricsService.js';

async function nativeHttpGet(url, headers = {}) {
  const res = await CapacitorHttp.get({ url, headers, connectTimeout: 3500, readTimeout: 3500 });
  return { status: res?.status || 0, data: res?.data };
}

export async function fetchLyricsForCurrentTrack(track, { forceRefresh = false } = {}) {
  const offlineModeEnabled = Boolean(useUiStore.getState().offlineModeEnabled);
  const isNative = Capacitor.isNativePlatform();
  return getLyricsCore(track, {
    offlineModeEnabled,
    forceRefresh,
    isNative,
    fetchWebLyrics: (params) => apiClient.music.getLyrics(params),
    fetchNativeYtLyrics: (vid, meta) => nativeYtClient.getLyrics(vid, meta),
    httpGet: isNative ? nativeHttpGet : null,
  });
}

export async function searchAlternateLyricsClient(query) {
  const isNative = Capacitor.isNativePlatform();
  return searchAltCore(query, {
    isNative,
    searchWebLyrics: (q) => apiClient.music.searchLyrics(q),
    httpGet: isNative ? nativeHttpGet : null,
  });
}

export { saveCustomLyricsForTrack, saveLyricsOffset };
