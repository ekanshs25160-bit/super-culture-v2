import { useState, useContext, useEffect, useRef, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Search, Bell, Settings, Maximize2, Minimize2, Globe, Lock, Heart, ListMusic, X, WifiOff } from 'lucide-react';
import { AudioContext } from '../context/AudioContext';
import { useLibraryStore } from '../store/useLibraryStore';
import { useUiStore } from '../store/useUiStore';
import { apiClient } from '../services/api';
import { searchLocalLibrary } from '../recommendation/searchRanking';
import { NotificationsPopover, QuickSettingsPopover } from './TopBarPopovers';
import Wordmark from './Wordmark';
import CoverImage from './shared/CoverImage';

const RECENT_SEARCHES_KEY = 'super_culture_recent_searches';

function TelemetryClock({ modeLabel }) {
  const [localTime, setLocalTime] = useState(() => new Date().toTimeString().split(' ')[0]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 1280px)') : null;
    let timer = null;

    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    const sync = () => {
      const isDesktop = mq ? mq.matches : true;
      const isVisible = document.visibilityState === 'visible';
      stop();
      if (isDesktop && isVisible) {
        setLocalTime(new Date().toTimeString().split(' ')[0]);
        timer = setInterval(() => {
          setLocalTime(new Date().toTimeString().split(' ')[0]);
        }, 1000);
      }
    };

    sync();
    document.addEventListener('visibilitychange', sync);
    mq?.addEventListener?.('change', sync);

    return () => {
      stop();
      document.removeEventListener('visibilitychange', sync);
      mq?.removeEventListener?.('change', sync);
    };
  }, []);

  return (
    <span id="mode-telemetry" className="meta-label text-[#F4F4F2]/90">
      {`${modeLabel} • LOCAL ${localTime || '12:00:00'}`}
    </span>
  );
}

function saveRecentSearchTerm(term) {
  const clean = String(term || '').trim();
  if (!clean) return;
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    const existing = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(existing) ? existing : [];
    const updated = [
      clean,
      ...list.filter((s) => String(s).toLowerCase() !== clean.toLowerCase()),
    ].slice(0, 8);
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(updated));
  } catch {
    // ignore storage errors
  }
}

export default function TopBar() {
  const location = useLocation();
  const { privacyMode, setPrivacyMode, isAiDjActive, playTrack } = useContext(AudioContext);
  const { mode, setMode, likedSongs, playlists, downloadedTracks } = useLibraryStore();
  const { isMobileMenuOpen, toggleMobileMenu, offlineModeEnabled } = useUiStore();

  const navigate = useNavigate();
  const searchInputRef = useRef(null);
  const searchWrapRef = useRef(null);
  const suggestReqRef = useRef(0);

  const [typedVal, setTypedVal] = useState(null);
  const qParam = location.pathname === '/search'
    ? new URLSearchParams(location.search).get('q') || ''
    : '';
  const searchVal = typedVal !== null ? typedVal : qParam;

  const [isSuggestOpen, setIsSuggestOpen] = useState(false);
  const [liveSuggestions, setLiveSuggestions] = useState([]);
  const [activeIndex, setActiveIndex] = useState(-1);

  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(Boolean(document.fullscreenElement));

  const notifRef = useRef(null);
  const settingsRef = useRef(null);

  // Instant offline library matches for the dropdown
  const localMatches = useMemo(() => {
    const q = searchVal.trim();
    if (!q || !isSuggestOpen) {
      return { likedSongs: [], playlists: [], downloadedTracks: [], totalCount: 0 };
    }
    return searchLocalLibrary({ query: q, likedSongs, playlists, downloadedTracks });
  }, [searchVal, isSuggestOpen, likedSongs, playlists, downloadedTracks]);

  const dropdownItems = useMemo(() => {
    const items = [];
    for (const term of liveSuggestions.slice(0, 6)) {
      items.push({ kind: 'suggestion', key: `sug-${term}`, label: term, value: term });
    }
    for (const track of localMatches.likedSongs.slice(0, 2)) {
      items.push({
        kind: 'track',
        key: `lib-${track.videoId || track.id}`,
        label: track.title,
        subtitle: track.artist,
        track,
      });
    }
    for (const pl of localMatches.playlists.slice(0, 2)) {
      items.push({
        kind: 'playlist',
        key: `pl-${pl.id}`,
        label: pl.name || pl.title,
        subtitle: `${pl.tracks?.length || 0} tracks`,
        playlistId: pl.id,
      });
    }
    return items;
  }, [liveSuggestions, localMatches]);

  // Debounced YouTube Music search suggestions (250ms)
  useEffect(() => {
    const trimmed = searchVal.trim();
    if (!isSuggestOpen || trimmed.length < 2) {
      setLiveSuggestions([]);
      setActiveIndex(-1);
      return undefined;
    }

    const reqId = suggestReqRef.current + 1;
    suggestReqRef.current = reqId;
    const timer = setTimeout(async () => {
      try {
        const res = await apiClient.music.getSuggestions(trimmed);
        if (suggestReqRef.current !== reqId) return;
        const list = Array.isArray(res?.suggestions) ? res.suggestions : [];
        setLiveSuggestions(list);
        setActiveIndex(-1);
      } catch {
        if (suggestReqRef.current === reqId) setLiveSuggestions([]);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [searchVal, isSuggestOpen]);

  // Track Fullscreen changes
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  // ⌘K shortcut listener & click-outside to close popovers
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        setIsSuggestOpen(true);
      }
      if (e.key === 'Escape') {
        setIsNotifOpen(false);
        setIsSettingsOpen(false);
        setIsSuggestOpen(false);
        setActiveIndex(-1);
      }
    };

    const handleClickOutside = (e) => {
      if (notifRef.current && !notifRef.current.contains(e.target)) {
        setIsNotifOpen(false);
      }
      if (settingsRef.current && !settingsRef.current.contains(e.target)) {
        setIsSettingsOpen(false);
      }
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target)) {
        setIsSuggestOpen(false);
        setActiveIndex(-1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  const executeSearch = (term) => {
    const clean = String(term || '').trim();
    setTypedVal(null);
    setIsSuggestOpen(false);
    setActiveIndex(-1);
    if (clean) {
      saveRecentSearchTerm(clean);
      navigate(`/search?q=${encodeURIComponent(clean)}`);
    } else {
      navigate('/search');
    }
  };

  const handleSelectDropdownItem = (item) => {
    if (!item) return;
    if (item.kind === 'suggestion') {
      executeSearch(item.value);
    } else if (item.kind === 'track' && item.track) {
      setIsSuggestOpen(false);
      setActiveIndex(-1);
      playTrack(item.track, { origin: 'library' });
    } else if (item.kind === 'playlist' && item.playlistId) {
      setIsSuggestOpen(false);
      setActiveIndex(-1);
      navigate(`/playlist/${item.playlistId}`);
    }
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    if (activeIndex >= 0 && dropdownItems[activeIndex]) {
      handleSelectDropdownItem(dropdownItems[activeIndex]);
      return;
    }
    executeSearch(searchVal);
  };

  const handleInputKeyDown = (e) => {
    if (!isSuggestOpen || dropdownItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % dropdownItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? dropdownItems.length - 1 : prev - 1));
    }
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  const getTelemetryModeLabel = () => {
    if (isAiDjActive) return 'AI DJ ACTIVE';
    const active = mode || privacyMode;
    if (active === 'private') return 'PRIVATE SESSION';
    return 'PUBLIC MODE';
  };

  const currentMode = mode || privacyMode;

  return (
    <header
      style={{
        paddingTop: 'max(0.5rem, env(safe-area-inset-top, 0px))',
        paddingLeft: 'max(0.75rem, env(safe-area-inset-left, 0px))',
        paddingRight: 'max(0.75rem, env(safe-area-inset-right, 0px))',
      }}
      className="relative z-30 flex items-center justify-between gap-2 sm:gap-3 px-3 sm:px-5 pb-2 shrink-0 select-none"
    >
      {/* Left: Hamburger (Mobile) + Wordmark + Frosted Pill Search */}
      <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
        {/* Animated Hamburger-to-Cross Button (Mobile/Tablet only) */}
        <button
          onClick={toggleMobileMenu}
          aria-label={isMobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
          className="lg:hidden w-11 h-11 sc-pill flex items-center justify-center text-[#F4F4F2] transition cursor-pointer shrink-0"
        >
          <div className="relative w-4 h-3.5 flex flex-col justify-between">
            <span
              className={`block h-0.5 w-full bg-white rounded-full transition-all duration-300 origin-center ${
                isMobileMenuOpen ? 'rotate-45 translate-y-[5.5px]' : ''
              }`}
            />
            <span
              className={`block h-0.5 w-full bg-white rounded-full transition-all duration-300 ${
                isMobileMenuOpen ? 'opacity-0 scale-x-0' : 'opacity-100'
              }`}
            />
            <span
              className={`block h-0.5 w-full bg-white rounded-full transition-all duration-300 origin-center ${
                isMobileMenuOpen ? '-rotate-45 -translate-y-[5.5px]' : ''
              }`}
            />
          </div>
        </button>

        {/* Compact Editorial Wordmark */}
        <div className="shrink-0 mr-0.5">
          <Wordmark variant="compact" />
        </div>

        {/* Frosted Pill Search Input Form + Suggestions Dropdown */}
        <div ref={searchWrapRef} className="relative">
          <form
            onSubmit={handleSearchSubmit}
            className="sc-pill flex items-center gap-2 px-3 sm:px-4 h-9 sm:h-10 w-[140px] xs:w-[180px] sm:w-[260px] md:w-[310px] focus-within:border-white/30 focus-within:bg-white/14"
          >
            <Search className="w-3.5 h-3.5 text-[#8A8A8E] shrink-0" aria-hidden="true" />
            <input
              ref={searchInputRef}
              id="global-search"
              type="text"
              value={searchVal}
              onFocus={() => setIsSuggestOpen(true)}
              onChange={(e) => {
                setTypedVal(e.target.value);
                setIsSuggestOpen(true);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder="Search catalog..."
              aria-label="Global music search"
              aria-expanded={isSuggestOpen && dropdownItems.length > 0}
              aria-autocomplete="list"
              autoComplete="off"
              className="bg-transparent border-none outline-none text-xs text-[#F4F4F2] placeholder-[#8A8A8E] w-full font-normal min-w-0"
            />
            {searchVal ? (
              <button
                type="button"
                onClick={() => {
                  setTypedVal('');
                  setLiveSuggestions([]);
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search query"
                className="text-[#8A8A8E] hover:text-white transition cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            ) : (
              <kbd className="hidden md:inline-block meta-label text-[9px] text-[#8A8A8E] bg-white/5 px-1.5 py-0.5 rounded border border-white/10 shrink-0">
                ⌘K
              </kbd>
            )}
          </form>

          {isSuggestOpen && searchVal.trim().length > 0 && dropdownItems.length > 0 && (
            <div
              role="listbox"
              aria-label="Search suggestions"
              className="absolute left-0 right-0 sm:right-auto sm:w-[330px] mt-2 rounded-2xl bg-[#141418]/98 backdrop-blur-xl border border-white/15 shadow-2xl py-1.5 z-50 max-h-[340px] overflow-y-auto no-scrollbar"
            >
              {dropdownItems.map((item, idx) => {
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleSelectDropdownItem(item)}
                    className={`w-full px-3.5 py-2 text-left flex items-center gap-2.5 text-xs transition cursor-pointer ${
                      isActive ? 'bg-white/15 text-white' : 'text-[#F4F4F2] hover:bg-white/10'
                    }`}
                  >
                    {item.kind === 'suggestion' && (
                      <Search className="w-3.5 h-3.5 text-[#8A8A8E] shrink-0" aria-hidden="true" />
                    )}
                    {item.kind === 'track' && (
                      <Heart className="w-3.5 h-3.5 text-[#1ED760] shrink-0 fill-current" aria-hidden="true" />
                    )}
                    {item.kind === 'playlist' && (
                      <ListMusic className="w-3.5 h-3.5 text-[#1ED760] shrink-0" aria-hidden="true" />
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="truncate font-medium">{item.label}</p>
                      {item.subtitle && (
                        <p className="truncate text-[10px] text-[#8A8A8E]">{item.subtitle}</p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Center Active Mode Pill (Desktop OLED Pill) */}
      <div className="hidden xl:flex items-center gap-2 shrink-0">
        {offlineModeEnabled && (
          <div className="flex items-center gap-1.5 px-3 py-1.5 sc-pill border border-amber-400/35 bg-amber-500/15 text-amber-200 shrink-0">
            <WifiOff className="w-3 h-3" aria-hidden="true" />
            <span className="meta-label text-[10px]">OFFLINE MODE</span>
          </div>
        )}
        <div id="ai-status-banner" className="flex items-center gap-2.5 px-3.5 py-1.5 sc-pill shadow-[0_4px_20px_rgba(0,0,0,0.85)] shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-[#1ED760] glow-green-sm animate-pulse" aria-hidden="true" />
          <TelemetryClock modeLabel={getTelemetryModeLabel()} />
        </div>
      </div>

      {/* Right: Segmented Pill "Public | Private" + Utility Pill + Fullscreen */}
      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        {/* Segmented Pill: Public | Private (Hidden on small mobile) */}
        <div className="hidden sm:flex sc-pill p-1 items-center h-9 sm:h-10">
          <button
            id="btn-mode-public"
            onClick={() => { setMode('public'); setPrivacyMode('public'); }}
            aria-label="Set session mode to public"
            className={`h-7 sm:h-8 px-2.5 sm:px-3.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
              currentMode === 'public'
                ? 'bg-[#F4F4F2] text-[#0B0B0C] shadow-sm font-semibold'
                : 'text-[#8A8A8E] hover:text-[#F4F4F2]'
            }`}
          >
            <Globe className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Public</span>
          </button>
          <button
            id="btn-mode-private"
            onClick={() => { setMode('private'); setPrivacyMode('private'); }}
            aria-label="Set session mode to private"
            className={`h-7 sm:h-8 px-2.5 sm:px-3.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
              currentMode === 'private'
                ? 'bg-[#F4F4F2] text-[#0B0B0C] shadow-sm font-semibold'
                : 'text-[#8A8A8E] hover:text-[#F4F4F2]'
            }`}
          >
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Private</span>
          </button>
        </div>

        {/* Dark Utility Pill with Popovers */}
        <div className="relative flex items-center gap-1.5">
          <div className="sc-pill h-9 sm:h-10 px-2 sm:px-2.5 flex items-center gap-1.5 sm:gap-2">
            {/* Notification Bell */}
            <div ref={notifRef} className="relative">
              <button
                onClick={() => { setIsNotifOpen((prev) => !prev); setIsSettingsOpen(false); }}
                aria-label="Notifications"
                className="relative w-6 h-6 sm:w-7 sm:h-7 rounded-full hover:bg-white/10 flex items-center justify-center text-[#F4F4F2]/85 hover:text-white transition cursor-pointer"
              >
                <Bell className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#1ED760] ring-2 ring-[#141416]" />
              </button>
              {isNotifOpen && <NotificationsPopover />}
            </div>

            {/* Settings Gear */}
            <div ref={settingsRef} className="relative">
              <button
                onClick={() => { setIsSettingsOpen((prev) => !prev); setIsNotifOpen(false); }}
                aria-label="Settings"
                className="w-6 h-6 sm:w-7 sm:h-7 rounded-full hover:bg-white/10 flex items-center justify-center text-[#F4F4F2]/85 hover:text-white transition cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
              </button>
              {isSettingsOpen && (
                <QuickSettingsPopover
                  currentMode={currentMode}
                  onClose={() => setIsSettingsOpen(false)}
                />
              )}
            </div>

            {/* User Avatar */}
            <button
              onClick={() => navigate('/library')}
              aria-label="Go to library profile"
              className="w-6 h-6 sm:w-7 sm:h-7 rounded-full overflow-hidden border border-white/25 hover:border-[#1ED760] transition cursor-pointer"
            >
              <CoverImage
                src="https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=160&q=80"
                alt=""
                iconSize="w-3.5 h-3.5"
                className="w-full h-full object-cover grayscale contrast-125"
              />
            </button>
          </div>
        </div>

        {/* Fullscreen Button in TopBar */}
        <button
          onClick={toggleFullscreen}
          aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
          className="sc-pill w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center text-[#F4F4F2]/80 hover:text-white transition cursor-pointer"
        >
          {isFullscreen ? (
            <Minimize2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
          ) : (
            <Maximize2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
          )}
        </button>
      </div>
    </header>
  );
}
