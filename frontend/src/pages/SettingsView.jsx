import React, { useState, useContext, useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { Volume2, Shield, Smile, Trash2, Check, Copy, Radio, Download, Smartphone, RefreshCw, HardDrive, WifiOff } from 'lucide-react';
import { PageHeader, AdaptiveButton } from '../components/shared';
import RecommendationsPrivacySection from '../components/recommendation/RecommendationsPrivacySection';
import { AudioContext } from '../context/AudioContext';
import { useLibraryStore } from '../store/useLibraryStore';
import { useUiStore } from '../store/useUiStore';
import { usePwaInstall } from '../hooks/usePwaInstall';
import { getGuestId } from '../services/api';
import { APP_VERSION, GITHUB_REPO, checkForUpdate, openExternal } from '../services/updateService';
import { getOfflineStorageStats, clearStreamCache } from '../utils/indexedDbAudio';
import { StreamProxy } from '../services/nativeYtClient';

const CACHE_SIZE_OPTIONS = [
  { label: 'Off', bytes: 0 },
  { label: '128 MB', bytes: 128 * 1024 * 1024 },
  { label: '256 MB', bytes: 256 * 1024 * 1024 },
  { label: '512 MB', bytes: 512 * 1024 * 1024 },
  { label: '1 GB', bytes: 1024 * 1024 * 1024 },
];

function formatStorageBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const PLAYBACK_ENGINES = [
  { id: 'Auto', label: 'Auto', desc: 'Background audio on mobile, YouTube on desktop' },
  { id: 'Audio stream', label: 'Audio stream', desc: 'Native audio element with lock-screen controls' },
  { id: 'YouTube player', label: 'YouTube player', desc: 'Official YouTube IFrame player' },
];

const AUDIO_QUALITIES = [
  { id: '24bit', label: '24-Bit / 96kHz', desc: 'Hi-Res Lossless FLAC / bit-perfect' },
  { id: '16bit', label: '16-Bit / 44.1kHz', desc: 'CD Quality Lossless ALAC' },
  { id: '320k', label: '320 kbps AAC', desc: 'Optimized high-efficiency stream' },
];

const MOOD_OPTIONS = [
  { index: 0, name: 'Energetic', icon: '⚡' },
  { index: 1, name: 'Chill', icon: '☕' },
  { index: 2, name: 'Melancholic', icon: '🌧️' },
  { index: 3, name: 'Focused', icon: '🎯' },
];

export default function SettingsView() {
  const { privacyMode, setPrivacyMode, showToast } = useContext(AudioContext);
  const { mood, mode, setMood, setMode } = useLibraryStore();
  const {
    playbackEngine,
    setPlaybackEngine,
    allowMobileCompatFallback,
    setAllowMobileCompatFallback,
    activeEngine,
    lastFallbackReason,
    offlineModeEnabled,
    setOfflineModeEnabled,
    audioCacheMaxBytes,
    setAudioCacheMaxBytes,
  } = useUiStore();
  const [storageStats, setStorageStats] = useState({
    downloadsBytes: 0,
    downloadsCount: 0,
    cacheBytes: 0,
    cacheCount: 0,
  });

  const refreshStorageStats = async () => {
    try {
      if (Capacitor.isNativePlatform() && typeof StreamProxy?.getStorageStats === 'function') {
        const s = await StreamProxy.getStorageStats();
        if (s) {
          setStorageStats({
            downloadsBytes: Number(s.downloadsBytes) || 0,
            downloadsCount: Number(s.downloadsCount) || 0,
            cacheBytes: Number(s.cacheBytes) || 0,
            cacheCount: Number(s.cacheCount) || 0,
          });
          return;
        }
      }
      const ws = await getOfflineStorageStats();
      if (ws) setStorageStats(ws);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    refreshStorageStats();
  }, []);

  const handleSelectCacheSize = async (bytes) => {
    setAudioCacheMaxBytes(bytes);
    if (Capacitor.isNativePlatform() && typeof StreamProxy?.setAudioCacheMaxBytes === 'function') {
      try {
        await StreamProxy.setAudioCacheMaxBytes({ maxBytes: bytes });
      } catch {
        // ignore
      }
    }
    await refreshStorageStats();
    showToast(`Auto stream cache set to ${bytes === 0 ? 'Off' : formatStorageBytes(bytes)}`);
  };

  const handleClearStreamCache = async () => {
    if (Capacitor.isNativePlatform() && typeof StreamProxy?.clearAudioCache === 'function') {
      try {
        await StreamProxy.clearAudioCache();
      } catch {
        // ignore
      }
    }
    await clearStreamCache();
    await refreshStorageStats();
    showToast('Cleared stream cache (durable downloads preserved)');
  };
  const { canInstall, isIosSafari, isStandalone, promptInstall } = usePwaInstall();

  const [selectedQuality, setSelectedQuality] = useState('24bit');
  const [crossfade, setCrossfade] = useState(2);
  const guestId = getGuestId();
  const [updateInfo, setUpdateInfo] = useState(null);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState('');

  const handleCheckUpdate = async () => {
    setIsCheckingUpdate(true);
    setUpdateError('');
    try {
      setUpdateInfo(await checkForUpdate({ force: true }));
    } catch (e) {
      setUpdateError(e?.message || 'Could not reach GitHub');
    } finally {
      setIsCheckingUpdate(false);
    }
  };

  const handleCopyGuestId = () => {
    navigator.clipboard?.writeText(guestId);
    showToast('Guest Session ID copied to clipboard');
  };

  const handleClearHistory = () => {
    try {
      localStorage.removeItem('super_culture_playback_history');
      localStorage.removeItem('super_culture_recent_searches');
    } catch (e) {
      console.warn('Failed to clear local caches:', e);
    }
    showToast('All playback & search history cleared');
  };

  const currentMode = mode || privacyMode;

  return (
    <div className="w-full h-full flex flex-col overflow-y-auto overflow-x-hidden no-scrollbar px-2 py-1 pb-[calc(7rem+env(safe-area-inset-bottom,0px))] lg:pb-28">
      <PageHeader
        title="Settings"
        meta="AUDIO & PROFILE"
        subtitle="Configure audio buffer quality, session privacy, and taste presets."
      />

      <div className="space-y-4">
        {/* 1. Playback Engine Architecture */}
        <section className="sc-card p-4 rounded-2xl">
          <div className="flex items-center gap-2 mb-3">
            <Radio className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
              Playback Engine
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-2">
            {PLAYBACK_ENGINES.map((eng) => {
              const isSelected = playbackEngine === eng.id;
              return (
                <button
                  key={eng.id}
                  onClick={() => {
                    setPlaybackEngine(eng.id);
                    showToast(`Playback engine set to ${eng.label}`);
                  }}
                  aria-label={`Select ${eng.label}`}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer flex flex-col justify-between ${
                    isSelected
                      ? 'border-[#1ED760] bg-[#1ED760]/10 text-[#F4F4F2]'
                      : 'border-white/10 bg-white/5 text-[#8A8A8E] hover:text-[#F4F4F2] hover:bg-white/[0.08]'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-xs text-[#F4F4F2]">{eng.label}</span>
                    {isSelected && <Check className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />}
                  </div>
                  <span className="text-[10px] text-[#8A8A8E]">{eng.desc}</span>
                </button>
              );
            })}
          </div>

          {/* Active Engine Diagnostics & Status */}
          <div className="mt-3 pt-3 border-t border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="text-[#8A8A8E]">Active engine:</span>
              <span className="font-mono text-[#1ED760] font-medium bg-[#1ED760]/10 px-2 py-0.5 rounded-md border border-[#1ED760]/20">
                {activeEngine === 'audio' ? 'Audio stream (HTMLAudioElement)' : 'YouTube player (IFrame)'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[#8A8A8E]">Last fallback reason:</span>
              <span className="font-mono text-[#F4F4F2] bg-white/5 px-2 py-0.5 rounded-md border border-white/10">
                {lastFallbackReason || 'None'}
              </span>
            </div>
          </div>

          {/* Mobile Compatibility Fallback Opt-in (Off by default to protect lock-screen playback) */}
          <div className="mt-3 pt-3 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-[#F4F4F2]">
                Allow YouTube compatibility mode on mobile
              </p>
              <p className="text-[11px] text-[#8A8A8E] mt-0.5">
                Off by default so lock-screen and background playback stay protected. When off, restricted streams are skipped instead of opening the YouTube iframe.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(allowMobileCompatFallback)}
              aria-label="Allow YouTube compatibility mode on mobile"
              onClick={() => {
                const next = !allowMobileCompatFallback;
                setAllowMobileCompatFallback(next);
                showToast(
                  next
                    ? 'Mobile YouTube compatibility mode enabled'
                    : 'Mobile YouTube compatibility mode disabled'
                );
              }}
              className={`sc-pill shrink-0 px-3 py-1.5 text-xs font-semibold cursor-pointer transition ${
                allowMobileCompatFallback
                  ? '!bg-[#1ED760] !text-[#0B0B0C]'
                  : 'bg-white/10 hover:bg-white/20 text-[#F4F4F2]'
              }`}
            >
              {allowMobileCompatFallback ? 'ON' : 'OFF'}
            </button>
          </div>
        </section>

        {/* 2. PWA Application Installation */}
        <section className="sc-card @container p-4 rounded-2xl">
          <div className="flex items-center gap-2 mb-2">
            <Smartphone className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
              App Installation & Offline
            </h2>
          </div>
          <p className="text-xs text-[#8A8A8E] mb-3">
            Install Super Culture as a standalone PWA on mobile or desktop for background playback, lock-screen controls, and offline capabilities.
          </p>

          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3 rounded-xl bg-white/[0.04] border border-white/10">
            <div className="min-w-0">
              {isStandalone ? (
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[#1ED760] animate-pulse" />
                  <span className="text-xs font-semibold text-[#F4F4F2]">Installed (Standalone Mode)</span>
                </div>
              ) : canInstall ? (
                <div>
                  <span className="text-xs font-semibold text-[#F4F4F2]">Install Available</span>
                  <p className="text-[11px] text-[#8A8A8E]">Ready to install directly to your device home screen or dock.</p>
                </div>
              ) : isIosSafari ? (
                <div>
                  <span className="text-xs font-semibold text-[#F4F4F2]">iOS Safari Installation</span>
                  <p className="text-[11px] text-[#8A8A8E]">Tap <span className="text-white font-medium">Share</span> then <span className="text-white font-medium">&apos;Add to Home Screen&apos;</span></p>
                </div>
              ) : (
                <div>
                  <span className="text-xs font-semibold text-[#F4F4F2]">Web Browser Mode</span>
                  <p className="text-[11px] text-[#8A8A8E]">Supported on Chrome, Edge, and iOS Safari for home screen install.</p>
                </div>
              )}
            </div>

            {canInstall && (
              <AdaptiveButton
                icon={Download}
                label="Install App"
                shortLabel="Install"
                ariaLabel="Install Super Culture application"
                expandAt="@sm"
                variant="primary"
                onClick={promptInstall}
              />
            )}
          </div>
        </section>

        {/* 2. Audio Engine & Quality */}
        <section className="sc-card p-4 rounded-2xl">
          <div className="flex items-center gap-2 mb-3">
            <Volume2 className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
              Audio Streaming Quality
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-4">
            {AUDIO_QUALITIES.map((q) => {
              const isSelected = selectedQuality === q.id;
              return (
                <button
                  key={q.id}
                  onClick={() => {
                    setSelectedQuality(q.id);
                    showToast(`Audio set to ${q.label}`);
                  }}
                  aria-label={`Select ${q.label}`}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer flex flex-col justify-between ${
                    isSelected
                      ? 'border-[#1ED760] bg-[#1ED760]/10 text-[#F4F4F2]'
                      : 'border-white/10 bg-white/5 text-[#8A8A8E] hover:text-[#F4F4F2] hover:bg-white/[0.08]'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-xs text-[#F4F4F2]">{q.label}</span>
                    {isSelected && <Check className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />}
                  </div>
                  <span className="text-[10px] text-[#8A8A8E]">{q.desc}</span>
                </button>
              );
            })}
          </div>

          {/* Crossfade Transition Slider */}
          <div className="pt-3 border-t border-white/5">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-[#F4F4F2]">Crossfade Duration</span>
              <span className="font-mono text-xs text-[#1ED760]">{crossfade}s</span>
            </div>
            <input
              type="range"
              min="0"
              max="12"
              value={crossfade}
              onChange={(e) => setCrossfade(Number(e.target.value))}
              aria-label="Crossfade duration in seconds"
              className="w-full accent-[#1ED760] cursor-pointer"
            />
          </div>
        </section>

        {/* 2. Public vs Private Session Mode */}
        <section className="sc-card p-4 rounded-2xl">
          <div className="flex items-center gap-2 mb-2">
            <Shield className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
              Session Privacy
            </h2>
          </div>
          <p className="text-xs text-[#8A8A8E] mb-3">
            Choose whether your live audio telemetry and queue are broadcast to friends and live rooms.
          </p>

          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => {
                setMode('public');
                setPrivacyMode('public');
                showToast('Switched to Public Mode');
              }}
              aria-label="Set mode to Public"
              className={`sc-pill flex-1 min-w-[140px] py-2 px-3 text-xs font-medium transition cursor-pointer ${
                currentMode === 'public'
                  ? '!bg-[#F4F4F2] !text-[#0B0B0C] font-semibold'
                  : 'bg-white/5 hover:bg-white/10 text-[#8A8A8E] hover:text-[#F4F4F2]'
              }`}
            >
              Public Mode
            </button>
            <button
              onClick={() => {
                setMode('private');
                setPrivacyMode('private');
                showToast('Switched to Private Mode');
              }}
              aria-label="Set mode to Private"
              className={`sc-pill flex-1 min-w-[140px] py-2 px-3 text-xs font-medium transition cursor-pointer ${
                currentMode === 'private'
                  ? '!bg-[#F4F4F2] !text-[#0B0B0C] font-semibold'
                  : 'bg-white/5 hover:bg-white/10 text-[#8A8A8E] hover:text-[#F4F4F2]'
              }`}
            >
              Private Session (Incognito)
            </button>
          </div>
        </section>

        {/* 3. Default Mood Selector */}
        <section className="sc-card p-4 rounded-2xl">
          <div className="flex items-center gap-2 mb-2">
            <Smile className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
              Default Mood Preset
            </h2>
          </div>
          <p className="text-xs text-[#8A8A8E] mb-3">
            Pre-conditions Gemini 2.0 AI smart shuffle and editorial homepage recommendations.
          </p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {MOOD_OPTIONS.map((m) => {
              const isSelected = (mood?.name || '').toLowerCase() === m.name.toLowerCase();
              return (
                <button
                  key={m.name}
                  onClick={() => {
                    setMood(m.index, m.name);
                    showToast(`Default mood set to ${m.name}`);
                  }}
                  aria-label={`Set default mood to ${m.name}`}
                  className={`sc-pill py-2 text-xs flex items-center justify-center gap-2 transition cursor-pointer ${
                    isSelected
                      ? '!bg-[#F4F4F2] !text-[#0B0B0C] font-semibold'
                      : 'bg-white/5 hover:bg-white/10 text-[#8A8A8E] hover:text-[#F4F4F2]'
                  }`}
                >
                  <span>{m.icon}</span>
                  <span>{m.name}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* 3b. Recommendations & Privacy */}
        <RecommendationsPrivacySection />

        {/* 3c. Offline & Storage (Two-Tier Downloads + LRU Cache) */}
        <section className="sc-card @container p-4 rounded-2xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <HardDrive className="w-4 h-4 text-[#1ED760] shrink-0" aria-hidden="true" />
              <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider truncate">
                Offline & Storage
              </h2>
            </div>
            <span className="text-[10px] font-mono text-[#8A8A8E] shrink-0">
              {formatStorageBytes(storageStats.downloadsBytes)} saved · {formatStorageBytes(storageStats.cacheBytes)} cache
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl bg-white/[0.04] border border-white/10">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[#F4F4F2] flex items-center gap-1.5">
                <WifiOff className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
                <span>True Offline Mode</span>
              </p>
              <p className="text-[11px] text-[#8A8A8E]">
                Blocks network streams and lyrics lookups — plays only local downloads and cached audio.
              </p>
            </div>
            <button
              onClick={() => {
                const next = !offlineModeEnabled;
                setOfflineModeEnabled(next);
                showToast(next ? 'Offline Mode enabled' : 'Offline Mode disabled');
              }}
              aria-label="Toggle True Offline Mode"
              className={`sc-pill px-3 py-1.5 text-xs font-semibold shrink-0 cursor-pointer transition ${
                offlineModeEnabled
                  ? '!bg-amber-400 !text-[#0B0B0C]'
                  : 'bg-white/10 hover:bg-white/20 text-[#F4F4F2]'
              }`}
            >
              {offlineModeEnabled ? 'ON' : 'OFF'}
            </button>
          </div>

          <div>
            <p className="text-xs text-[#F4F4F2] mb-2">Auto Stream Cache Limit (LRU)</p>
            <div className="flex flex-wrap gap-1.5">
              {CACHE_SIZE_OPTIONS.map((opt) => {
                const active = audioCacheMaxBytes === opt.bytes;
                return (
                  <button
                    key={opt.label}
                    onClick={() => handleSelectCacheSize(opt.bytes)}
                    className={`sc-pill px-3 py-1.5 text-xs transition cursor-pointer ${
                      active
                        ? '!bg-[#1ED760] !text-[#0B0B0C] font-semibold'
                        : 'bg-white/5 hover:bg-white/15 text-[#F4F4F2] border border-white/10'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
            <span className="text-[11px] text-[#8A8A8E]">
              Durable downloads ({storageStats.downloadsCount} tracks) are never auto-evicted.
            </span>
            <AdaptiveButton
              icon={Trash2}
              label="Clear Cache"
              shortLabel="Clear"
              expandAt="@sm"
              variant="danger"
              onClick={handleClearStreamCache}
            />
          </div>
        </section>

        {/* 4. Vault Storage & Clear History */}
        <section className="sc-card @container p-4 rounded-2xl">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
                Playback Cache & Session ID
              </h2>
              <p className="text-xs text-[#8A8A8E] mt-0.5">
                Manage your persisted guest token and offline playback cache.
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 p-2.5 rounded-xl bg-white/[0.04] border border-white/10">
            <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto">
              <span className="meta-label text-[9px] text-[#1ED760]">GUEST ID</span>
              <span className="font-mono text-xs text-[#F4F4F2] truncate">{guestId}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <AdaptiveButton
                icon={Copy}
                label="Copy ID"
                shortLabel="Copy"
                ariaLabel="Copy guest session ID"
                expandAt="@sm"
                variant="secondary"
                onClick={handleCopyGuestId}
              />

              <AdaptiveButton
                icon={Trash2}
                label="Clear History"
                shortLabel="Clear"
                ariaLabel="Clear listening history and search cache"
                expandAt="@sm"
                variant="danger"
                onClick={handleClearHistory}
              />
            </div>
          </div>
        </section>

        {/* 5. App Updates (GitHub Releases) */}
        <section className="sc-card @container p-4 rounded-2xl">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">App Updates</h2>
              <p className="text-xs text-[#8A8A8E] mt-0.5 truncate">
                Version {APP_VERSION} · {GITHUB_REPO}
              </p>
            </div>
            <AdaptiveButton
              icon={RefreshCw}
              loading={isCheckingUpdate}
              label={isCheckingUpdate ? 'Checking…' : 'Check for Updates'}
              shortLabel="Updates"
              ariaLabel="Check for app updates"
              expandAt="@sm"
              variant="secondary"
              onClick={handleCheckUpdate}
            />
          </div>

          {updateError && (
            <div className="space-y-2">
              <p className="text-xs text-red-400">Update check failed: {updateError}</p>
              <button
                onClick={() => openExternal(`https://github.com/${GITHUB_REPO}/releases/latest`)}
                aria-label="Open GitHub Releases page"
                className="sc-pill min-h-[36px] px-3.5 py-1.5 bg-white/10 hover:bg-white/20 text-xs text-[#F4F4F2] flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
                <span>Open Releases Page</span>
              </button>
            </div>
          )}
          {updateInfo && !updateInfo.hasUpdate && (
            <p className="text-xs text-[#1ED760]">You're up to date (v{updateInfo.currentVersion}).</p>
          )}
          {updateInfo?.hasUpdate && (
            <div className="p-3 rounded-xl bg-white/[0.04] border border-white/10 space-y-2">
              <p className="text-sm text-[#F4F4F2] font-semibold">Version {updateInfo.latestVersion} is available</p>
              {updateInfo.notes && <p className="text-xs text-[#8A8A8E] break-words">{updateInfo.notes}</p>}
              <button
                onClick={() => openExternal(updateInfo.apkUrl || updateInfo.releaseUrl)}
                aria-label="Download latest APK"
                className="sc-pill min-h-[36px] px-4 py-1.5 !bg-[#1ED760] !text-[#0B0B0C] text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{updateInfo.apkUrl ? 'Download Latest APK' : 'Open Release Page'}</span>
              </button>
            </div>
          )}
        </section>

        {/* 6. Android Mobile App (Desktop Web only) */}
        {!Capacitor.isNativePlatform() && (
          <section className="sc-card @container p-4 rounded-2xl">
            <div className="flex items-center gap-2 mb-2">
              <Smartphone className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
              <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
                Android Mobile App
              </h2>
            </div>
            <p className="text-xs text-[#8A8A8E] mb-3">
              Experience Super Culture on your Android device with native background playback, lock-screen controls, safe-area edge-to-edge support, and offline audio caching.
            </p>
            <div className="flex flex-wrap items-center gap-2.5">
              <AdaptiveButton
                icon={Download}
                label="Download Android APK"
                shortLabel="Get APK"
                ariaLabel="Download Android APK"
                expandAt="@md"
                variant="primary"
                onClick={() => openExternal(`https://github.com/${GITHUB_REPO}/releases/latest`)}
              />
              <button
                onClick={() => openExternal(`https://github.com/${GITHUB_REPO}/releases`)}
                aria-label="View All Releases on GitHub"
                className="sc-pill min-h-[36px] px-3.5 py-1.5 bg-white/10 hover:bg-white/15 text-[#F4F4F2] text-xs font-medium flex items-center gap-1.5 transition cursor-pointer border border-white/10 shrink-0"
              >
                <span>Release Notes</span>
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
