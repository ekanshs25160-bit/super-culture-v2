import React, { useState } from 'react';
import { Clock, Trash2 } from 'lucide-react';
import { PageHeader, TrackRow, EmptyState, AdaptiveButton } from '../components/shared';
import { useAudio } from '../hooks/useAudio';

const HISTORY_KEY = 'super_culture_playback_history';

export default function RecentsView() {
  const { currentTrack, showToast } = useAudio();
  const [history, setHistory] = useState(() => {
    try {
      const stored = localStorage.getItem(HISTORY_KEY);
      const parsed = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      console.warn('Failed to parse history:', e);
      return [];
    }
  });

  // Combine currentTrack at the top if active
  const displayedHistory = React.useMemo(() => {
    if (!currentTrack || !currentTrack.title) return history;
    const exists = history.some((t) => (t.videoId || t.id) === (currentTrack.videoId || currentTrack.id));
    if (exists) return history;
    return [currentTrack, ...history];
  }, [currentTrack, history]);

  const handleClearHistory = () => {
    setHistory([]);
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch (e) {
      console.warn('Failed to clear history:', e);
    }
    showToast('Listening history cleared');
  };

  return (
    <div className="w-full h-full flex flex-col overflow-y-auto overflow-x-hidden no-scrollbar px-2 py-1 pb-[calc(7rem+env(safe-area-inset-bottom,0px))] lg:pb-28">
      <PageHeader
        title="Recents"
        meta={`${displayedHistory.length} SESSIONS`}
        subtitle="Recent playback memory synced across your active guest session."
      >
        {displayedHistory.length > 0 && (
          <AdaptiveButton
            icon={Trash2}
            label="Clear"
            ariaLabel="Clear listening history"
            expandAt="@sm"
            variant="ghost"
            onClick={handleClearHistory}
          />
        )}
      </PageHeader>

      <div className="space-y-2">
        {displayedHistory.length > 0 ? (
          displayedHistory.map((t, idx) => (
            <TrackRow
              key={(t.videoId || t.id) + idx}
              track={t}
              index={idx}
              queue={displayedHistory}
              origin="library"
            />
          ))
        ) : (
          <EmptyState
            icon={Clock}
            title="No Listening History"
            description="Tracks you play will appear here automatically as your sonic taste profile evolves."
          />
        )}
      </div>
    </div>
  );
}
