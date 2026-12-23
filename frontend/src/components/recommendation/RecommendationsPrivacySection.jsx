import React, { useState, useEffect, useContext, useRef, useCallback } from 'react';
import { Capacitor } from '@capacitor/core';
import { Brain, Download, Upload, Trash2, Users, Activity } from 'lucide-react';
import { AudioContext } from '../../context/AudioContext';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useUiStore } from '../../store/useUiStore';
import { recommendationEngine } from '../../recommendation/index.js';
import { getRecStorage, syncRuntimeAbDayToggle } from '../../recommendation/runtime.js';
import {
  MOOD_DISPLAY_META,
  buildRecOverviewStats,
  serializeExportPayload,
  parseAndImportRecBackup,
} from '../../recommendation/uiHelpers.js';
import { notifyRecommendationFeedRefresh } from '../../hooks/useRecommendationFeed.js';
import { parseCsvPlaylist } from '../../utils/csvPlaylistParser.js';
import { SeedArtistsPickerModal } from './ColdStartCard.jsx';
import AdaptiveButton from '../shared/AdaptiveButton.jsx';

const ANDROID_SAFE_CSV_ACCEPT =
  '.csv,text/csv,text/comma-separated-values,application/vnd.ms-excel,text/plain';

function Toggle({ checked, onChange, label, helper, id }) {
  return (
    <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-white/[0.04] border border-white/10">
      <div className="flex-1 min-w-0">
        <label htmlFor={id} className="text-xs font-semibold text-[#F4F4F2] block truncate">
          {label}
        </label>
        <p className="text-[11px] text-[#8A8A8E] mt-0.5 break-words">{helper}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`shrink-0 relative w-11 h-6 rounded-full border transition cursor-pointer ${
          checked ? 'bg-[#22c55e] border-[#22c55e]' : 'bg-white/10 border-white/15'
        }`}
      >
        <span
          className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${
            checked ? 'left-[22px]' : 'left-0.5'
          }`}
        />
      </button>
    </div>
  );
}

function pct(v) {
  return v === null || v === undefined ? '—' : `${(v * 100).toFixed(0)}%`;
}

function MetricsColumn({ title, m }) {
  if (!m) return null;
  const lowSample = (m.playCount || 0) < 30;
  return (
    <div className="p-3 rounded-xl bg-white/[0.04] border border-white/10 min-w-0">
      <p className="text-[11px] font-semibold text-[#22c55e] mb-1.5 truncate">{title}</p>
      <dl className="text-[11px] text-[#8A8A8E] space-y-0.5">
        <div className="flex justify-between gap-2"><dt>Impressions</dt><dd className="text-[#F4F4F2] font-mono">{m.impressionItems}</dd></div>
        <div className="flex justify-between gap-2"><dt>CTR</dt><dd className="text-[#F4F4F2] font-mono">{pct(m.ctr)}</dd></div>
        <div className="flex justify-between gap-2"><dt>50%+ play rate</dt><dd className="text-[#F4F4F2] font-mono">{pct(m.halfPlayRate)}</dd></div>
        <div className="flex justify-between gap-2"><dt>Skip rate</dt><dd className="text-[#F4F4F2] font-mono">{pct(m.skipRate)}</dd></div>
        <div className="flex justify-between gap-2"><dt>👍 / 👎</dt><dd className="text-[#F4F4F2] font-mono">{m.thumbsUp}/{m.thumbsDown} ({pct(m.positiveFeedbackRatio)})</dd></div>
        <div className="flex justify-between gap-2"><dt>Plays</dt><dd className="text-[#F4F4F2] font-mono">{m.playCount}</dd></div>
      </dl>
      {lowSample && (
        <p className="text-[10px] text-amber-400/90 mt-1.5">Small sample (&lt; 30 plays) — noisy.</p>
      )}
    </div>
  );
}

export default function RecommendationsPrivacySection() {
  const { autoplayRecsEnabled, setAutoplayRecsEnabled, showToast } = useContext(AudioContext);
  const likedSongs = useLibraryStore((s) => s.likedSongs);
  const playlists = useLibraryStore((s) => s.playlists);
  const moodSlug = useUiStore((s) => s.moodState?.mood);

  const [stats, setStats] = useState(null);
  const [topPlayedByMood, setTopPlayedByMood] = useState([]);
  const [seedArtists, setSeedArtists] = useState([]);
  const [moodTagLookupEnabled, setMoodTagLookupEnabled] = useState(false);
  const [abDayToggleEnabled, setAbDayToggleEnabled] = useState(true);
  const [isSeedModalOpen, setIsSeedModalOpen] = useState(false);
  const [isClearOpen, setIsClearOpen] = useState(false);
  const [evalState, setEvalState] = useState({ running: false, result: null, error: '' });
  const [status, setStatus] = useState('');
  const [featureLibraryCount, setFeatureLibraryCount] = useState(0);
  const fileInputRef = useRef(null);
  const csvInputRef = useRef(null);

  const playlistTracks = (Array.isArray(playlists) ? playlists : [])
    .filter((p) => !p?.isGeneratedMix)
    .flatMap((p) => (Array.isArray(p?.tracks) ? p.tracks : []));

  const loadStats = useCallback(async () => {
    try {
      const storage = getRecStorage();
      const [storageStats, events, tagFlag, abFlag, seeds] = await Promise.all([
        storage.getStorageStats(),
        storage.getEvents(),
        storage.getMeta('moodTagLookupEnabled', false),
        storage.getMeta('abDayToggleEnabled', true),
        storage.getMeta('seedArtists', []),
      ]);
      let profileSummary = null;
      try {
        profileSummary = await recommendationEngine.getProfileSummary({
          activeMood: moodSlug,
        });
      } catch {
        profileSummary = null;
      }
      setMoodTagLookupEnabled(Boolean(tagFlag));
      setAbDayToggleEnabled(typeof abFlag === 'boolean' ? abFlag : true);
      setSeedArtists(Array.isArray(seeds) ? seeds : []);
      setFeatureLibraryCount(
        Number(storageStats?.trackFeaturesCount ?? profileSummary?.featureLibraryCount) || 0
      );
      setTopPlayedByMood(
        Array.isArray(profileSummary?.mostPlayedGlobal)
          ? profileSummary.mostPlayedGlobal.slice(0, 5)
          : []
      );
      setStats(
        buildRecOverviewStats({
          storageStats,
          events,
          profileSummary,
          abDayToggleEnabled: typeof abFlag === 'boolean' ? abFlag : true,
        })
      );
    } catch (err) {
      setStatus(`Could not load stats: ${err?.message || err}`);
    }
  }, [moodSlug]);

  useEffect(() => {
    const timer = setTimeout(loadStats, 0);
    return () => clearTimeout(timer);
  }, [loadStats]);

  const handleToggleMoodTags = async (next) => {
    setMoodTagLookupEnabled(next);
    await getRecStorage().setMeta('moodTagLookupEnabled', next);
    notifyRecommendationFeedRefresh();
  };

  const handleToggleAb = async (next) => {
    setAbDayToggleEnabled(next);
    syncRuntimeAbDayToggle(next, { persist: true });
    notifyRecommendationFeedRefresh();
    loadStats();
  };

  const handleSaveSeeds = async (artists) => {
    await recommendationEngine.setSeedArtists(artists);
    notifyRecommendationFeedRefresh();
    showToast?.('Seed artists updated');
    loadStats();
  };

  const handleExport = async () => {
    try {
      const { fileName, jsonText } = await serializeExportPayload(recommendationEngine, {
        includeImpressions: true,
      });

      if (Capacitor.isNativePlatform()) {
        try {
          if (typeof navigator !== 'undefined' && navigator.share && typeof File !== 'undefined') {
            const file = new File([jsonText], fileName, { type: 'application/json' });
            if (!navigator.canShare || navigator.canShare({ files: [file] })) {
              await navigator.share({ files: [file], title: fileName });
              setStatus(`Shared ${fileName}`);
              return;
            }
          }
        } catch {
          // fall through to clipboard
        }
        await navigator.clipboard?.writeText(jsonText);
        setStatus('Copied JSON to clipboard (paste it into a file to keep a backup).');
        showToast?.('Recommendation JSON copied to clipboard');
        return;
      }

      const blob = new Blob([jsonText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(`Exported ${fileName}`);
    } catch (err) {
      setStatus(`Export failed: ${err?.message || err}`);
    }
  };

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await parseAndImportRecBackup(text, recommendationEngine, {
        likedTracks: likedSongs,
        playlistTracks,
      });
      setStatus(`Imported ${file.name}`);
      showToast?.('Listening data imported');
      notifyRecommendationFeedRefresh();
      loadStats();
    } catch (err) {
      setStatus(`Import failed: ${err?.message || err}`);
    }
  };

  const handleImportCsvMetadata = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    try {
      let totalUpserted = 0;
      let latestLibraryCount = featureLibraryCount;
      for (const file of files) {
        const text = await file.text();
        const { tracks } = parseCsvPlaylist(text);
        if (tracks.length === 0) continue;
        const playlistName = file.name.replace(/\.[^/.]+$/, '').trim();
        const res = await recommendationEngine.ingestCsvMetadata(tracks, { playlistName });
        totalUpserted += res?.upserted || 0;
        if (typeof res?.featureLibraryCount === 'number') {
          latestLibraryCount = res.featureLibraryCount;
        }
      }
      setFeatureLibraryCount(latestLibraryCount);
      const uniqueCount =
        latestLibraryCount > 0 ? latestLibraryCount : totalUpserted;
      setStatus(
        `Indexed ${uniqueCount} unique track${uniqueCount === 1 ? '' : 's'} from ${files.length} CSV file${files.length === 1 ? '' : 's'} (no playlists duplicated)`
      );
      showToast?.(
        `Indexed ${uniqueCount} track${uniqueCount === 1 ? '' : 's'} from ${files.length} CSV file${files.length === 1 ? '' : 's'}`
      );
      useUiStore.getState().bumpFeaturesVersion();
      notifyRecommendationFeedRefresh();
      loadStats();
    } catch (err) {
      setStatus(`CSV metadata import failed: ${err?.message || err}`);
    }
  };

  const handleClear = async (keepPreferences) => {
    setIsClearOpen(false);
    try {
      await recommendationEngine.clearAllHistory({ keepPreferences });
      if (!keepPreferences) {
        setAutoplayRecsEnabled?.(true);
        setFeatureLibraryCount(0);
        useUiStore.getState().clearMood();
      }
      setEvalState({ running: false, result: null, error: '' });
      setTopPlayedByMood([]);
      setStatus(keepPreferences ? 'History cleared (preferences kept).' : 'Everything cleared.');
      notifyRecommendationFeedRefresh();
      loadStats();
    } catch (err) {
      setStatus(`Clear failed: ${err?.message || err}`);
    }
  };

  const handleRunEval = async () => {
    setEvalState({ running: true, result: null, error: '' });
    try {
      const result = await recommendationEngine.runEvaluation({ likes: likedSongs });
      setEvalState({ running: false, result, error: '' });
    } catch (err) {
      setEvalState({ running: false, result: null, error: err?.message || String(err) });
    }
  };

  const sm = evalState.result?.sessionMetrics;

  return (
    <section className="sc-card @container p-4 rounded-2xl" aria-label="Recommendations and privacy">
      <div className="flex items-center gap-2 mb-1">
        <Brain className="w-4 h-4 text-[#22c55e]" aria-hidden="true" />
        <h2 className="text-xs font-semibold text-[#F4F4F2] uppercase tracking-wider">
          Recommendations &amp; Privacy
        </h2>
      </div>
      <p className="text-xs text-[#8A8A8E] mb-3">
        Taste learning runs entirely on this device. Nothing about your listening leaves it.
      </p>

      {/* Overview */}
      <div className="p-3 rounded-xl bg-white/[0.04] border border-white/10 mb-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span className="text-[#8A8A8E]">Events: <b className="text-[#F4F4F2] font-mono">{stats?.totalEvents ?? 0}</b></span>
          <span className="text-[#8A8A8E]">Feed mode: <b className="text-[#22c55e]">{stats?.feedModeLabel || 'Mood Blended'}</b></span>
          <span className="text-[#8A8A8E]">Mood confidence: <b className="text-[#F4F4F2] font-mono">{stats?.alphaPct ?? 0}%</b></span>
          <span className="text-[#8A8A8E]">Acoustic Metadata Indexed: <b className="text-[#F4F4F2] font-mono">{featureLibraryCount} {featureLibraryCount === 1 ? 'track' : 'tracks'}</b></span>
          <span className="text-[#8A8A8E] truncate">
            Last compaction: <b className="text-[#F4F4F2] font-mono">{stats?.lastCompactionAt ? new Date(stats.lastCompactionAt).toLocaleString() : 'never'}</b>
          </span>
        </div>
        {stats?.moodBadges?.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {stats.moodBadges.map((b) => (
              <span key={b.slug} className="px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-[10px] text-[#F4F4F2]">
                {b.emoji} {b.label}: {b.count}
              </span>
            ))}
          </div>
        )}
        {topPlayedByMood.length > 0 && (
          <div className="mt-3 pt-2.5 border-t border-white/10">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-[#8A8A8E] mb-1.5">
              Top Played by Mood
            </p>
            <ul className="space-y-1">
              {topPlayedByMood.map((item, idx) => {
                const slug = item.topMood && item.topMood !== 'unspecified' ? item.topMood : null;
                const meta = slug ? MOOD_DISPLAY_META[slug] : null;
                const moodLabel =
                  meta?.label ||
                  (slug ? `${slug.charAt(0).toUpperCase()}${slug.slice(1)}` : '');
                return (
                  <li
                    key={`${item.songKey || item.videoId}-${idx}`}
                    className="flex items-center justify-between gap-2 text-xs min-w-0"
                  >
                    <span className="flex-1 min-w-0 truncate text-[#F4F4F2]">
                      {item.title}
                      <span className="text-[#8A8A8E]">
                        {' '}— {item.totalPlays} {item.totalPlays === 1 ? 'play' : 'plays'}
                      </span>
                    </span>
                    {slug && (
                      <span className="shrink-0 px-2 py-0.5 rounded-full bg-[#22c55e]/15 border border-[#22c55e]/30 text-[10px] font-medium text-[#22c55e]">
                        {meta?.emoji ? `${meta.emoji} ` : ''}
                        {moodLabel}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      {/* Toggles */}
      <div className="space-y-2 mb-3">
        <Toggle
          id="rec-autoplay"
          label="Autoplay similar tracks"
          helper="When the queue ends, keep playing recommended tracks (works with the screen locked)."
          checked={Boolean(autoplayRecsEnabled)}
          onChange={(v) => setAutoplayRecsEnabled?.(v)}
        />
        <Toggle
          id="rec-mb"
          label="Mood tag lookup (MusicBrainz)"
          helper="Queries public MusicBrainz tags (<=1 req/s, cached 30 days locally) to refine mood matching. Off by default."
          checked={moodTagLookupEnabled}
          onChange={handleToggleMoodTags}
        />
        <Toggle
          id="rec-ab"
          label="Daily mood vs. global comparison"
          helper="Alternates odd/even days between Mood Blended and Global Only feeds so quality can be compared. Turn off to always use Mood Blended."
          checked={abDayToggleEnabled}
          onChange={handleToggleAb}
        />
      </div>

      {/* Data controls */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <AdaptiveButton
          icon={Users}
          label={`Edit Seed Artists (${seedArtists.length})`}
          shortLabel={`Seeds (${seedArtists.length})`}
          expandAt="@md"
          variant="secondary"
          onClick={() => setIsSeedModalOpen(true)}
        />
        <AdaptiveButton
          icon={Download}
          label="Export listening data (.json)"
          shortLabel="Export"
          expandAt="@md"
          variant="secondary"
          onClick={handleExport}
        />
        <AdaptiveButton
          icon={Upload}
          label="Import Exportify CSV Metadata"
          shortLabel="Import CSV"
          expandAt="@md"
          variant="secondary"
          iconClassName="text-[#22c55e]"
          onClick={() => csvInputRef.current?.click()}
        />
        <input
          ref={csvInputRef}
          type="file"
          accept={ANDROID_SAFE_CSV_ACCEPT}
          multiple
          onChange={handleImportCsvMetadata}
          className="hidden"
          aria-label="Import Exportify CSV metadata files"
        />
        <AdaptiveButton
          icon={Upload}
          label="Import listening data (.json)"
          shortLabel="Import JSON"
          expandAt="@md"
          variant="secondary"
          onClick={() => fileInputRef.current?.click()}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          onChange={handleImportFile}
          className="hidden"
          aria-label="Import listening data JSON file"
        />
        <AdaptiveButton
          icon={Trash2}
          label="Clear recommendation history"
          shortLabel="Clear"
          expandAt="@md"
          variant="danger"
          onClick={() => setIsClearOpen(true)}
        />
      </div>
      {status && <p role="status" className="text-xs text-[#8A8A8E] mb-3 break-words">{status}</p>}

      {/* Diagnostics */}
      <div className="pt-3 border-t border-white/10">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-2 min-w-0">
            <Activity className="w-4 h-4 text-[#22c55e] shrink-0" aria-hidden="true" />
            <span className="text-xs font-semibold text-[#F4F4F2] truncate">Quality &amp; Diagnostics</span>
          </div>
          <AdaptiveButton
            icon={Activity}
            loading={evalState.running}
            label={evalState.running ? 'Running…' : 'Run Quality Check'}
            shortLabel="Check"
            expandAt="@sm"
            variant="secondary"
            onClick={handleRunEval}
          />
        </div>
        {evalState.error && <p className="text-xs text-red-400">{evalState.error}</p>}
        {evalState.result && (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <MetricsColumn title="Mood Blended" m={sm?.byVariant?.mood_blended} />
              <MetricsColumn title="Global Only" m={sm?.byVariant?.global_only} />
            </div>
            {sm?.note && <p className="text-[11px] text-[#8A8A8E]">{sm.note}</p>}
            <div className="p-3 rounded-xl bg-white/[0.04] border border-white/10 text-xs">
              <p className="font-semibold text-[#F4F4F2] mb-0.5">Recall@50 sanity check</p>
              {evalState.result.recall?.eligible ? (
                <p className="text-[#8A8A8E]">
                  <b className="text-[#22c55e] font-mono">
                    {evalState.result.recall.hitCount}/{evalState.result.recall.holdoutSize} (
                    {pct(evalState.result.recall.recallAtK)})
                  </b>{' '}
                  — {evalState.result.recall.note}
                </p>
              ) : (
                <p className="text-[#8A8A8E]">{evalState.result.recall?.note}</p>
              )}
            </div>
          </div>
        )}
      </div>

      <SeedArtistsPickerModal
        open={isSeedModalOpen}
        seedArtists={seedArtists}
        onSave={handleSaveSeeds}
        onClose={() => setIsSeedModalOpen(false)}
      />

      {isClearOpen && (
        <div
          onClick={() => setIsClearOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-recs-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md animate-in fade-in duration-150"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="sc-card w-[min(100%,28rem)] max-h-[90dvh] overflow-y-auto rounded-2xl p-5 sm:p-6 border border-white/15 bg-[#111113] shadow-[0_24px_50px_rgba(0,0,0,0.85)] flex flex-col gap-3 select-none"
          >
            <h3
              id="clear-recs-dialog-title"
              className="text-sm sm:text-base font-semibold text-[#F4F4F2]"
            >
              Clear recommendation history?
            </h3>
            <p className="text-xs text-[#8A8A8E] leading-relaxed">
              <b className="text-[#F4F4F2]">Keep Preferences</b> removes play history, feedback events, and caches while retaining your toggles and seed artists.{' '}
              <b className="text-[#F4F4F2]">Clear Everything</b> also resets preferences, seed artists, and hidden track/artist blocks across IndexedDB and backup storage.
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsClearOpen(false)}
                className="sc-pill shrink-0 min-h-[36px] px-4 py-1.5 text-xs font-medium text-[#8A8A8E] hover:text-[#F4F4F2] bg-white/5 hover:bg-white/10 border border-white/10 rounded-full transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleClear(true)}
                className="sc-pill shrink-0 min-h-[36px] px-4 py-1.5 text-xs font-semibold text-[#F4F4F2] bg-white/10 hover:bg-white/20 border border-white/20 rounded-full transition cursor-pointer"
              >
                Clear History (Keep Preferences)
              </button>
              <button
                type="button"
                onClick={() => handleClear(false)}
                className="shrink-0 min-h-[36px] px-4 py-1.5 text-xs font-semibold text-white bg-[#FF5A5F] hover:bg-[#ff7377] rounded-full transition cursor-pointer shadow-[0_4px_16px_rgba(255,90,95,0.3)]"
              >
                Clear Everything
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
