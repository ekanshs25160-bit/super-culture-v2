import { useState, useEffect, useContext, useMemo, useRef, useCallback } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import {
  Clock,
  X,
  Search as SearchIcon,
  ChevronLeft,
  ChevronRight,
  User,
  Disc3,
  Sparkles,
  Heart,
  ListMusic,
  ArrowDownCircle,
  WifiOff,
  RefreshCw,
} from 'lucide-react';
import { AudioContext } from '../context/AudioContext';
import { useLibraryStore } from '../store/useLibraryStore';
import { PageHeader, TrackRow, EmptyState, Skeleton } from '../components/shared';
import ArtistCard from '../components/search/ArtistCard';
import TopResultCard from '../components/search/TopResultCard';
import { apiClient } from '../services/api';
import { getRecStorage } from '../recommendation/runtime';
import { buildArtistFeatureCentroids } from '../recommendation/features';
import {
  dedupeAndRankSearchTracks,
  detectTopResult,
  rankSimilarSearchTracks,
  searchLocalLibrary,
} from '../recommendation/searchRanking';

const RECENT_KEY = 'super_culture_recent_searches';
const DEFAULT_RECENTS = ['Frank Ocean', 'Burial', 'Fred again..', 'Aphex Twin', 'Synthwave'];
const GENRE_CHIPS = ['All', 'Electronic', 'Hip Hop', 'Ambient', 'Synthwave', 'Indie', 'Lo-Fi', 'Lossless Cuts', 'Tokyo Express', 'Jazz'];
const RESULT_TABS = [
  { id: 'all', label: 'All' },
  { id: 'songs', label: 'Songs' },
  { id: 'artists', label: 'Artists' },
  { id: 'library', label: 'Your Library' },
];
const PAGE_SIZE = 12;

const extractUniqueArtists = (trackList) => {
  const seen = new Set();
  const list = [];
  for (const t of trackList) {
    if (t.artist && !seen.has(t.artist.toLowerCase())) {
      seen.add(t.artist.toLowerCase());
      list.push({ id: t.artist, name: t.artist, avatar: t.cover, role: 'Artist' });
    }
    if (list.length >= 8) break;
  }
  return list;
};

const normalizeRawSearchTrack = (t) => ({
  ...t,
  id: t.videoId || t.id,
  videoId: t.videoId || t.id,
  title: t.title || 'Untitled Track',
  artist: t.artist || 'Unknown Artist',
  cover:
    t.cover ||
    t.thumbnailUrl ||
    t.albumArt ||
    'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop',
  duration: t.durationFormatted || t.duration || '3:30',
  seconds: typeof t.duration === 'number' ? t.duration : 210,
});

export default function SearchView() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get('q') || '';
  const { playTrack } = useContext(AudioContext);
  const { likedSongs, playlists, downloadedTracks } = useLibraryStore();

  const [tracks, setTracks] = useState([]);
  const [artists, setArtists] = useState([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [activeTab, setActiveTab] = useState('all');
  const [page, setPage] = useState(1);

  const [similarAnchor, setSimilarAnchor] = useState(null);
  const [similarTracks, setSimilarTracks] = useState([]);
  const [similarLoading, setSimilarLoading] = useState(false);

  const [trackFeaturesMap, setTrackFeaturesMap] = useState(null);
  const [artistCentroids, setArtistCentroids] = useState(null);

  const [recentSearches, setRecentSearches] = useState(() => {
    try {
      const stored = localStorage.getItem(RECENT_KEY);
      return stored ? JSON.parse(stored) : DEFAULT_RECENTS;
    } catch {
      return DEFAULT_RECENTS;
    }
  });

  const requestSeqRef = useRef(0);
  const similarSeqRef = useRef(0);

  // Load local acoustic feature centroids once for vibe-matching boost
  useEffect(() => {
    let active = true;
    const storage = getRecStorage();
    if (storage && typeof storage.getAllTrackFeatures === 'function') {
      storage
        .getAllTrackFeatures()
        .then((rows) => {
          if (!active || !Array.isArray(rows) || rows.length === 0) return;
          const map = new Map();
          for (const row of rows) {
            if (row?.songKey) map.set(row.songKey, row);
          }
          setTrackFeaturesMap(map);
          setArtistCentroids(buildArtistFeatureCentroids(map));
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, []);

  const saveRecentSearch = useCallback((term) => {
    const clean = String(term || '').trim();
    if (!clean) return;
    setRecentSearches((prev) => {
      const updated = [
        clean,
        ...prev.filter((s) => String(s).toLowerCase() !== clean.toLowerCase()),
      ].slice(0, 8);
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(updated));
      } catch {
        // ignore storage errors
      }
      return updated;
    });
  }, []);

  const libraryMatches = useMemo(() => {
    if (!query.trim()) {
      return { likedSongs: [], playlists: [], downloadedTracks: [], totalCount: 0 };
    }
    return searchLocalLibrary({ query, likedSongs, playlists, downloadedTracks });
  }, [query, likedSongs, playlists, downloadedTracks]);

  const fetchSimilarForAnchor = useCallback(
    async (anchor, directTracks) => {
      if (!anchor?.videoId) {
        setSimilarTracks([]);
        setSimilarLoading(false);
        return;
      }

      const seq = similarSeqRef.current + 1;
      similarSeqRef.current = seq;
      setSimilarAnchor(anchor);
      setSimilarLoading(true);

      try {
        const res = await apiClient.music.getUpNext(anchor.videoId);
        if (similarSeqRef.current !== seq) return;
        const rawRelated = Array.isArray(res?.tracks) ? res.tracks.map(normalizeRawSearchTrack) : [];
        const excludeVideoIds = (Array.isArray(directTracks) ? directTracks : [])
          .map((t) => t.videoId || t.id)
          .filter(Boolean);
        const excludeSongKeys = (Array.isArray(directTracks) ? directTracks : [])
          .map((t) => t.songKey)
          .filter(Boolean);

        const ranked = rankSimilarSearchTracks({
          anchorTrack: anchor,
          relatedTracks: rawRelated,
          excludeVideoIds,
          excludeSongKeys,
          trackFeaturesMap,
          artistCentroids,
          limit: 16,
        });
        setSimilarTracks(ranked);
      } catch {
        if (similarSeqRef.current === seq) {
          setSimilarTracks([]);
        }
      } finally {
        if (similarSeqRef.current === seq) {
          setSimilarLoading(false);
        }
      }
    },
    [trackFeaturesMap, artistCentroids]
  );

  const runSearch = useCallback(
    async (searchQuery) => {
      const trimmed = String(searchQuery || '').trim();
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;

      if (!trimmed) {
        setTracks([]);
        setArtists([]);
        setSearchError(null);
        setSimilarAnchor(null);
        setSimilarTracks([]);
        setLoading(false);
        return;
      }

      saveRecentSearch(trimmed);
      setLoading(true);
      setSearchError(null);
      setPage(1);
      setActiveTab('all');

      try {
        const json = await apiClient.music.search(trimmed, 40);
        if (requestSeqRef.current !== seq) return;

        const rawTracks = Array.isArray(json?.tracks)
          ? json.tracks
          : Array.isArray(json?.data)
          ? json.data
          : Array.isArray(json?.data?.tracks)
          ? json.data.tracks
          : Array.isArray(json)
          ? json
          : [];

        const rawArtists = Array.isArray(json?.artists)
          ? json.artists
          : Array.isArray(json?.data?.artists)
          ? json.data.artists
          : [];

        const normalizedTracks = rawTracks.map(normalizeRawSearchTrack);
        const rankedTracks = dedupeAndRankSearchTracks(normalizedTracks, trimmed);

        const foundArtists =
          rawArtists.length > 0 ? rawArtists : extractUniqueArtists(rankedTracks);

        setArtists(foundArtists);
        setTracks(rankedTracks);

        if (rankedTracks.length > 0) {
          fetchSimilarForAnchor(rankedTracks[0], rankedTracks);
        } else {
          setSimilarAnchor(null);
          setSimilarTracks([]);
        }
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        console.warn('[SearchView] Search error:', err?.message || err);
        setTracks([]);
        setArtists([]);
        setSimilarAnchor(null);
        setSimilarTracks([]);
        setSearchError(
          typeof navigator !== 'undefined' && navigator.onLine === false
            ? 'You are offline. Showing matches from your local library.'
            : 'Unable to reach catalog search right now. Showing matches from your local library.'
        );
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [fetchSimilarForAnchor, saveRecentSearch]
  );

  useEffect(() => {
    runSearch(query);
  }, [query, runSearch]);

  const removeRecentSearch = (e, term) => {
    e.stopPropagation();
    const updated = recentSearches.filter((s) => s !== term);
    setRecentSearches(updated);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(updated));
    } catch (err) {
      console.warn(err);
    }
  };

  const handleSelectGenre = (chip) => {
    if (chip === 'All') {
      setSearchParams({});
    } else {
      saveRecentSearch(chip);
      setSearchParams({ q: chip });
    }
  };

  const topResult = useMemo(
    () => detectTopResult({ query, tracks, artists, libraryMatches }),
    [query, tracks, artists, libraryMatches]
  );

  const totalPages = Math.max(1, Math.ceil(tracks.length / PAGE_SIZE));
  const paginatedTracks = tracks.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const hasAnyResults =
    tracks.length > 0 || artists.length > 0 || libraryMatches.totalCount > 0;

  return (
    <div className="sc-card p-3.5 sm:p-6 w-full h-full flex flex-col min-h-0 overflow-y-auto no-scrollbar rounded-[24px] pb-28">
      <PageHeader
        title="Search"
        meta={query ? `RESULTS FOR "${query.toUpperCase()}"` : 'EXPLORE ARCHIVE'}
      />

      {/* Horizontally Scrollable High-Contrast Genre Chips */}
      <div
        className="flex items-center gap-2 overflow-x-auto no-scrollbar snap-x scroll-smooth pb-2 pt-1 mb-4 shrink-0 px-0.5"
        style={{ scrollPaddingRight: '16px' }}
      >
        {GENRE_CHIPS.map((chip) => {
          const isSelected = (!query && chip === 'All') || query.toLowerCase() === chip.toLowerCase();
          return (
            <button
              key={chip}
              onClick={() => handleSelectGenre(chip)}
              aria-label={`Filter by ${chip}`}
              className={`sc-pill px-3.5 py-1.5 text-xs shrink-0 snap-start transition cursor-pointer ${
                isSelected
                  ? 'bg-[#F4F4F2] text-[#0B0B0C] font-semibold shadow-sm'
                  : 'bg-white/[0.08] hover:bg-white/[0.14] text-[#F4F4F2] border border-white/15 font-medium'
              }`}
            >
              {chip}
            </button>
          );
        })}
      </div>

      {/* Filter Tabs when searching */}
      {query && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-2 mb-4 shrink-0">
          {RESULT_TABS.map((tab) => {
            const isSelected = activeTab === tab.id;
            const count =
              tab.id === 'songs'
                ? tracks.length
                : tab.id === 'artists'
                ? artists.length
                : tab.id === 'library'
                ? libraryMatches.totalCount
                : null;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`sc-pill px-3 py-1.5 text-xs shrink-0 transition cursor-pointer ${
                  isSelected
                    ? 'bg-[#1ED760] text-[#0B0B0C] font-semibold'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] text-[#F4F4F2] border border-white/10'
                }`}
              >
                {tab.label}
                {typeof count === 'number' && count > 0 ? ` (${count})` : ''}
              </button>
            );
          })}
        </div>
      )}

      {/* Honest Offline / Error Banner */}
      {!loading && searchError && (
        <div className="mb-4 p-3 rounded-2xl bg-amber-500/10 border border-amber-400/25 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <WifiOff className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />
            <p className="text-xs text-amber-100 truncate">{searchError}</p>
          </div>
          <button
            onClick={() => runSearch(query)}
            className="sc-pill px-3 py-1.5 bg-white/10 hover:bg-white/20 text-[11px] text-white flex items-center gap-1.5 shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {loading && (
        <div className="space-y-3 py-2">
          <Skeleton.Row count={6} />
        </div>
      )}

      {/* Empty Search State (Recents) */}
      {!loading && !query && (
        <section className="flex-1 flex flex-col justify-start">
          <div className="flex items-center justify-between mb-3">
            <span className="meta-label text-[10px] text-[#8A8A8E] flex items-center gap-1.5">
              <Clock className="w-3 h-3 text-[#1ED760]" aria-hidden="true" />
              <span>RECENT SEARCHES</span>
            </span>
          </div>

          <div className="flex flex-wrap gap-2 mb-6">
            {recentSearches.map((term) => (
              <div
                key={term}
                onClick={() => handleSelectGenre(term)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSelectGenre(term);
                }}
                aria-label={`Search for ${term}`}
                className="sc-pill px-3 py-1.5 text-xs text-[#F4F4F2] bg-white/[0.07] hover:bg-white/[0.12] border border-white/10 flex items-center gap-2 cursor-pointer transition"
              >
                <span>{term}</span>
                <button
                  onClick={(e) => removeRecentSearch(e, term)}
                  aria-label={`Remove ${term} from recents`}
                  className="text-[#8A8A8E] hover:text-white transition cursor-pointer"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>

          <EmptyState
            icon={SearchIcon}
            title="Explore the Sonic Archive"
            description="Use the top search bar (⌘K) to explore lossless streams, full artist discographies, and vibe-matched similar songs."
          />
        </section>
      )}

      {/* Results View */}
      {!loading && query && (
        <div className="space-y-6">
          {!hasAnyResults ? (
            <EmptyState
              icon={SearchIcon}
              title="No Results Found"
              description={`No sound recordings, artists, or local library items matched "${query}".`}
              actionLabel="Clear Search"
              onAction={() => setSearchParams({})}
            />
          ) : (
            <>
              {/* ALL TAB: Spotify-style Top Result + Top Songs */}
              {activeTab === 'all' && (topResult || tracks.length > 0) && (
                <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                  {topResult?.type === 'track' && (
                    <TopResultCard
                      track={topResult.item}
                      query={query}
                      onPlay={(t) => playTrack(t, tracks.length > 0 ? tracks : [t], { origin: 'search' })}
                    />
                  )}
                  {topResult?.type === 'artist' && (
                    <div className="lg:col-span-5 flex flex-col">
                      <span className="meta-label text-[#8A8A8E] mb-2">TOP RESULT</span>
                      <div
                        onClick={() => navigate(`/artist/${encodeURIComponent(topResult.item.name)}`)}
                        className="sc-card-secondary p-5 rounded-2xl flex flex-col justify-between flex-1 cursor-pointer hover:border-white/20 transition"
                      >
                        <ArtistCard artist={topResult.item} />
                      </div>
                    </div>
                  )}

                  {tracks.length > 0 && (
                    <div className="lg:col-span-7 flex flex-col min-w-0">
                      <div className="flex items-center justify-between mb-2">
                        <span className="meta-label text-[#8A8A8E] flex items-center gap-1.5">
                          <Disc3 className="w-3.5 h-3.5 text-[#1ED760]" aria-hidden="true" />
                          <span>TOP SONGS</span>
                        </span>
                        <button
                          onClick={() => setActiveTab('songs')}
                          className="meta-label text-[10px] text-[#1ED760] hover:underline cursor-pointer"
                        >
                          SEE ALL ({tracks.length})
                        </button>
                      </div>
                      <div className="space-y-2">
                        {tracks.slice(0, 4).map((track, idx) => (
                          <TrackRow
                            key={(track.videoId || track.id) + '-top-' + idx}
                            track={track}
                            index={idx}
                            queue={tracks}
                            origin="search"
                            onPlay={() => playTrack(track, tracks, { origin: 'search' })}
                            onSimilarVibe={(t) => fetchSimilarForAnchor(t, tracks)}
                            isSimilarActive={similarAnchor?.videoId === track.videoId}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* Vibe-Matched "Similar to <Song Title>" Section (under All) */}
              {activeTab === 'all' && similarAnchor && (similarLoading || similarTracks.length > 0) && (
                <section>
                  <div className="flex items-center justify-between gap-2 mb-3 px-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <Sparkles className="w-4 h-4 text-[#1ED760] shrink-0" aria-hidden="true" />
                      <span className="meta-label text-xs text-[#F4F4F2] truncate">
                        SIMILAR TO &ldquo;{similarAnchor.title}&rdquo;
                      </span>
                    </div>
                    <span className="meta-label text-[9px] text-[#8A8A8E] shrink-0">
                      VIBE MATCH
                    </span>
                  </div>
                  {similarLoading ? (
                    <Skeleton.Row count={4} />
                  ) : (
                    <div className="space-y-2">
                      {similarTracks.slice(0, 8).map((track, idx) => (
                        <TrackRow
                          key={(track.videoId || track.id) + '-sim-' + idx}
                          track={track}
                          index={idx}
                          queue={similarTracks}
                          origin="rec_shelf"
                          onPlay={() => playTrack(track, similarTracks, { origin: 'rec_shelf' })}
                          onSimilarVibe={(t) => fetchSimilarForAnchor(t, tracks)}
                          isSimilarActive={similarAnchor?.videoId === track.videoId}
                        />
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Local Library Matches (inline under All, full under Your Library) */}
              {(activeTab === 'all' || activeTab === 'library') && libraryMatches.totalCount > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center gap-2 px-1">
                    <Heart className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
                    <span className="meta-label text-xs text-[#F4F4F2]">
                      YOUR LIBRARY ({libraryMatches.totalCount})
                    </span>
                  </div>

                  {libraryMatches.playlists.length > 0 && (
                    <div className="flex flex-wrap gap-2 px-1">
                      {libraryMatches.playlists
                        .slice(0, activeTab === 'library' ? 20 : 6)
                        .map((pl) => (
                          <button
                            key={pl.id}
                            onClick={() => navigate(`/playlist/${pl.id}`)}
                            className="sc-pill px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs text-[#F4F4F2] flex items-center gap-2 transition cursor-pointer"
                          >
                            <ListMusic className="w-3.5 h-3.5 text-[#1ED760] shrink-0" aria-hidden="true" />
                            <span className="truncate max-w-[180px]">{pl.name || pl.title}</span>
                          </button>
                        ))}
                    </div>
                  )}

                  {libraryMatches.likedSongs.length > 0 && (
                    <div className="space-y-2">
                      {libraryMatches.likedSongs
                        .slice(0, activeTab === 'library' ? 40 : 4)
                        .map((track, idx) => (
                          <TrackRow
                            key={(track.videoId || track.id) + '-liked-' + idx}
                            track={track}
                            index={idx}
                            queue={libraryMatches.likedSongs}
                            origin="library"
                          />
                        ))}
                    </div>
                  )}

                  {libraryMatches.downloadedTracks.length > 0 && (
                    <div className="space-y-2">
                      <span className="meta-label text-[10px] text-[#8A8A8E] flex items-center gap-1.5 px-1 pt-1">
                        <ArrowDownCircle className="w-3 h-3 text-[#1ED760]" aria-hidden="true" />
                        <span>OFFLINE DOWNLOADS ({libraryMatches.downloadedTracks.length})</span>
                      </span>
                      {libraryMatches.downloadedTracks
                        .slice(0, activeTab === 'library' ? 40 : 3)
                        .map((track, idx) => (
                          <TrackRow
                            key={(track.videoId || track.id) + '-dl-' + idx}
                            track={track}
                            index={idx}
                            queue={libraryMatches.downloadedTracks}
                            origin="library"
                          />
                        ))}
                    </div>
                  )}
                </section>
              )}

              {activeTab === 'library' && libraryMatches.totalCount === 0 && (
                <EmptyState
                  icon={Heart}
                  title="No Library Matches"
                  description={`No liked songs, playlists, or downloads matched "${query}".`}
                />
              )}

              {/* Artists Horizontal Row (under All and Artists) */}
              {(activeTab === 'all' || activeTab === 'artists') && artists.length > 0 && (
                <section>
                  <div className="flex items-center gap-2 mb-3 px-1">
                    <User className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
                    <span className="meta-label text-xs text-[#F4F4F2]">
                      ARTISTS ({artists.length})
                    </span>
                  </div>
                  <div className="flex overflow-x-auto gap-4 no-scrollbar pb-3 pt-1 snap-x scroll-smooth">
                    {artists.map((artist) => (
                      <ArtistCard key={artist.id || artist.name} artist={artist} />
                    ))}
                  </div>
                </section>
              )}

              {/* Full Paginated Songs Tab */}
              {activeTab === 'songs' && tracks.length > 0 && (
                <section className="flex-1 min-h-0 flex flex-col">
                  <div className="flex items-center justify-between mb-3 px-1">
                    <div className="flex items-center gap-2">
                      <Disc3 className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
                      <span className="meta-label text-xs text-[#F4F4F2]">
                        SONGS &amp; RECORDINGS ({tracks.length})
                      </span>
                    </div>
                    {totalPages > 1 && (
                      <span className="meta-label text-[10px] text-[#8A8A8E]">
                        PAGE {page} OF {totalPages}
                      </span>
                    )}
                  </div>

                  <div className="space-y-2 mb-4">
                    {paginatedTracks.map((track, idx) => {
                      const globalIndex = (page - 1) * PAGE_SIZE + idx;
                      return (
                        <TrackRow
                          key={(track.videoId || track.id) + globalIndex}
                          track={track}
                          index={globalIndex}
                          queue={tracks}
                          origin="search"
                          onPlay={() => playTrack(track, tracks, { origin: 'search' })}
                          onSimilarVibe={(t) => {
                            setActiveTab('all');
                            fetchSimilarForAnchor(t, tracks);
                          }}
                          isSimilarActive={similarAnchor?.videoId === track.videoId}
                        />
                      );
                    })}
                  </div>

                  {totalPages > 1 && (
                    <div className="flex items-center justify-center gap-3 pt-3 pb-36">
                      <button
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        disabled={page <= 1}
                        aria-label="Previous recordings page"
                        className="sc-pill px-3 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-30 text-xs text-[#F4F4F2] flex items-center gap-1 transition cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Previous</span>
                      </button>
                      <span className="text-xs font-mono text-[#8A8A8E]">
                        {page} / {totalPages}
                      </span>
                      <button
                        onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                        disabled={page >= totalPages}
                        aria-label="Next recordings page"
                        className="sc-pill px-3 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-30 text-xs text-[#F4F4F2] flex items-center gap-1 transition cursor-pointer"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </section>
              )}

              <div className="h-24 w-full shrink-0" aria-hidden="true" />
            </>
          )}
        </div>
      )}
    </div>
  );
}
