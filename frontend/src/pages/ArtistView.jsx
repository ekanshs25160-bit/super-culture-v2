import React, { useState, useEffect, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { Play, ArrowLeft, UserCheck, UserPlus, Disc3, ChevronLeft, ChevronRight } from 'lucide-react';
import { TrackRow, CoverImage, EmptyState, Skeleton, AdaptiveButton } from '../components/shared';
import { useAudio } from '../hooks/useAudio';
import { useLibraryStore } from '../store/useLibraryStore';
import { apiClient } from '../services/api';

const PAGE_SIZE = 12;

export default function ArtistView() {
  const { artistName: rawArtistName } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { playTrack, showToast } = useAudio();

  const artistName = useMemo(() => {
    try {
      return decodeURIComponent(rawArtistName || '');
    } catch {
      return rawArtistName || '';
    }
  }, [rawArtistName]);

  const passedAvatar = location.state?.avatar;
  const passedGenre = location.state?.genre;

  const [tracks, setTracks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);

  const isFollowing = useLibraryStore((s) => s.isFollowingArtist(artistName));
  const toggleFollowArtist = useLibraryStore((s) => s.toggleFollowArtist);

  useEffect(() => {
    let isMounted = true;

    const fetchArtistTracks = async () => {
      setLoading(true);
      setPage(1);
      try {
        const json = await apiClient.music.getArtist(artistName);
        const rawList = Array.isArray(json.tracks)
          ? json.tracks
          : Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.data?.tracks)
          ? json.data.tracks
          : Array.isArray(json)
          ? json
          : [];

        const normalized = rawList.map((t) => ({
          ...t,
          id: t.videoId || t.id,
          videoId: t.videoId || t.id,
          title: t.title || 'Untitled Recording',
          artist: t.artist || artistName,
          cover: t.cover || t.thumbnailUrl || t.thumbnail_url || t.albumArt || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop',
          duration: t.durationFormatted || t.duration || '3:30',
          seconds: typeof t.duration === 'number' ? t.duration : 210,
        }));

        if (isMounted) setTracks(normalized);
      } catch (err) {
        console.warn('[ArtistView] Fetch error:', err.message);
        if (isMounted) setTracks([]);
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    if (artistName) {
      fetchArtistTracks();
    }

    return () => {
      isMounted = false;
    };
  }, [artistName]);

  const avatarUrl =
    passedAvatar ||
    tracks[0]?.cover ||
    'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=544&h=544&fit=crop';

  const handlePlayArtist = () => {
    if (tracks.length > 0) {
      playTrack(tracks[0], tracks);
      showToast(`Playing discography: ${artistName}`);
    } else {
      showToast('No tracks found for this artist');
    }
  };

  const handleToggleFollow = () => {
    const isNowFollowing = toggleFollowArtist({
      name: artistName,
      avatar: avatarUrl,
      genre: passedGenre || 'Electronic',
    });
    showToast(isNowFollowing ? `Now following ${artistName}` : `Unfollowed ${artistName}`);
  };

  const totalPages = Math.max(1, Math.ceil(tracks.length / PAGE_SIZE));
  const paginatedTracks = tracks.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="w-full h-full flex flex-col overflow-y-auto overflow-x-hidden no-scrollbar px-2 py-1 pb-[calc(7rem+env(safe-area-inset-bottom,0px))] lg:pb-28">
      {/* Top Back Navigation Bar */}
      <div className="@container flex flex-wrap items-center gap-3 mb-4 shrink-0">
        <AdaptiveButton
          icon={ArrowLeft}
          label="Back"
          ariaLabel="Go back"
          expandAt="@sm"
          variant="ghost"
          onClick={() => navigate(-1)}
        />
        <span className="meta-label text-[10px] text-[#8A8A8E]">ARTIST DISCOGRAPHY</span>
      </div>

      {/* Hero Header Card */}
      <section className="sc-card @container p-4 sm:p-6 mb-5 rounded-2xl flex flex-col @md:flex-row items-center @md:items-end gap-4 sm:gap-6 relative overflow-hidden">
        <div className="relative w-28 h-28 sm:w-36 sm:h-36 rounded-2xl overflow-hidden border border-white/15 bg-black/50 shadow-2xl shrink-0">
          <CoverImage
            src={avatarUrl}
            alt={artistName}
            iconSize="w-10 h-10"
            className="w-full h-full object-cover"
          />
        </div>

        <div className="flex-1 min-w-0 text-center sm:text-left">
          <span className="meta-label text-[10px] text-[#1ED760] mb-1.5 block">
            VERIFIED ARTIST • ARCHIVE CATALOG
          </span>
          <h1 className="font-serif italic text-2xl sm:text-3xl lg:text-4xl font-semibold text-[#F4F4F2] tracking-tight leading-tight mb-2 truncate">
            {artistName}
          </h1>
          <p className="text-xs text-[#8A8A8E] mb-4">
            {passedGenre ? `${passedGenre} • ` : ''}{tracks.length} recordings indexed in archive
          </p>

          <div className="flex flex-wrap items-center justify-center @md:justify-start gap-2.5">
            <AdaptiveButton
              icon={Play}
              label="Play Catalog"
              shortLabel="Play"
              ariaLabel={`Play ${artistName}`}
              expandAt="@sm"
              variant="primary"
              iconClassName="fill-current ml-0.5"
              disabled={tracks.length === 0}
              onClick={handlePlayArtist}
            />

            <AdaptiveButton
              icon={isFollowing ? UserCheck : UserPlus}
              label={isFollowing ? 'Following' : 'Follow'}
              ariaLabel={isFollowing ? `Unfollow ${artistName}` : `Follow ${artistName}`}
              expandAt="@sm"
              variant="secondary"
              iconClassName={isFollowing ? 'text-[#1ED760]' : ''}
              onClick={handleToggleFollow}
              className={
                isFollowing
                  ? '!bg-white/15 !text-[#1ED760] !border-[#1ED760]/40'
                  : ''
              }
            />
          </div>
        </div>
      </section>

      {/* Songs Section */}
      <section className="flex-1 min-h-0 flex flex-col">
        <div className="flex items-center justify-between mb-3 px-1">
          <div className="flex items-center gap-2">
            <Disc3 className="w-4 h-4 text-[#1ED760]" aria-hidden="true" />
            <h2 className="meta-label text-xs text-[#F4F4F2]">
              TOP RECORDINGS ({tracks.length})
            </h2>
          </div>
          {totalPages > 1 && (
            <span className="meta-label text-[10px] text-[#8A8A8E]">
              PAGE {page} OF {totalPages}
            </span>
          )}
        </div>

        {loading ? (
          <div className="space-y-2">
            <Skeleton.Row count={6} />
          </div>
        ) : tracks.length > 0 ? (
          <>
            <div className="space-y-2 mb-4">
              {paginatedTracks.map((track, idx) => {
                const globalIndex = (page - 1) * PAGE_SIZE + idx;
                return (
                  <TrackRow
                    key={(track.videoId || track.id) + globalIndex}
                    track={track}
                    index={globalIndex}
                    queue={tracks}
                  />
                );
              })}
            </div>

            {/* Pagination Controls */}
            {totalPages > 1 && (
              <div className="@container flex flex-wrap items-center justify-center gap-3 pt-3 pb-6">
                <AdaptiveButton
                  icon={ChevronLeft}
                  label="Previous"
                  ariaLabel="Previous recordings page"
                  expandAt="@sm"
                  variant="ghost"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                />
                <span className="text-xs font-mono text-[#8A8A8E]">
                  {page} / {totalPages}
                </span>
                <AdaptiveButton
                  icon={ChevronRight}
                  label="Next"
                  ariaLabel="Next recordings page"
                  expandAt="@sm"
                  variant="ghost"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                />
              </div>
            )}
          </>
        ) : (
          <EmptyState
            title={`No Recordings Found for ${artistName}`}
            description="We could not find any catalog recordings for this artist in the live index."
          />
        )}
      </section>
    </div>
  );
}
