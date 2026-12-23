import React from 'react';
import { useNavigate } from 'react-router-dom';

export function NotificationsPopover() {
  return (
    <div className="sc-card p-3.5 absolute right-0 top-11 z-50 w-[min(18rem,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] backdrop-blur-2xl border border-white/15 shadow-[0_20px_50px_rgba(0,0,0,0.85)] rounded-2xl animate-in fade-in zoom-in-95 duration-150">
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-white/10">
        <span className="meta-label text-[9px] text-[#F4F4F2]">NOTIFICATIONS</span>
        <span className="meta-label text-[8px] text-[#8A8A8E]">0 UNREAD</span>
      </div>
      <div className="py-4 text-center">
        <p className="text-xs text-[#8A8A8E]">No new notifications</p>
      </div>
    </div>
  );
}

export function QuickSettingsPopover({ currentMode, onSetMode, onClose }) {
  const navigate = useNavigate();

  return (
    <div className="sc-card p-3.5 absolute right-0 top-11 z-50 w-[min(18rem,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] backdrop-blur-2xl border border-white/15 shadow-[0_20px_50px_rgba(0,0,0,0.85)] rounded-2xl animate-in fade-in zoom-in-95 duration-150">
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-white/10">
        <span className="meta-label text-[9px] text-[#F4F4F2]">QUICK SETTINGS</span>
        <span className="meta-label text-[8px] text-[#1ED760]">HI-RES 24-BIT</span>
      </div>
      <div className="space-y-2.5 text-xs">
        <div className="flex items-center justify-between">
          <span className="text-[#F4F4F2]">Lossless Audio</span>
          <span className="text-[10px] text-[#1ED760] font-mono">96kHz FLAC</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[#F4F4F2]">Session Mode</span>
          {typeof onSetMode === 'function' ? (
            <div className="inline-flex items-center p-0.5 rounded-full bg-white/10 border border-white/10">
              <button
                type="button"
                onClick={() => onSetMode('public')}
                className={`px-2 py-0.5 rounded-full text-[10px] font-medium transition cursor-pointer ${
                  currentMode === 'public'
                    ? 'bg-[#F4F4F2] text-[#0B0B0C] font-semibold'
                    : 'text-[#8A8A8E] hover:text-white'
                }`}
              >
                Public
              </button>
              <button
                type="button"
                onClick={() => onSetMode('private')}
                className={`px-2 py-0.5 rounded-full text-[10px] font-medium transition cursor-pointer ${
                  currentMode === 'private'
                    ? 'bg-[#F4F4F2] text-[#0B0B0C] font-semibold'
                    : 'text-[#8A8A8E] hover:text-white'
                }`}
              >
                Private
              </button>
            </div>
          ) : (
            <span className="text-[10px] text-[#8A8A8E] capitalize">{currentMode}</span>
          )}
        </div>
        <button
          onClick={() => {
            onClose();
            navigate('/settings');
          }}
          aria-label="Open full settings page"
          className="w-full mt-2 py-1.5 rounded-xl bg-white/10 hover:bg-[#1ED760] hover:text-black text-center text-xs font-medium text-[#F4F4F2] transition cursor-pointer"
        >
          Open Full Settings ↗
        </button>
      </div>
    </div>
  );
}

