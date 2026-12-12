import { useState, useRef, useEffect } from 'react';
import { RotateCcw, LogOut, User, ShieldCheck, History, Trash2, Pencil, Check, X } from 'lucide-react';
import logo from '../assets/square_logo_black.png';

export const ChatHeader = ({ 
  onNewChat, 
  hasMessages, 
  agentEmail, 
  onLogout,
  onOpenAdmin,
  sessions = [],
  currentSessionId,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onRefreshSessions,
}) => {
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editingTitle, setEditingTitle] = useState('');
  const dropdownRef = useRef(null);
  const historyRef = useRef(null);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setIsDropdownOpen(false);
      }
      if (historyRef.current && !historyRef.current.contains(event.target)) {
        setIsHistoryOpen(false);
        setEditingId(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  return (
    <header className="px-6 py-2.5 bg-white/90 backdrop-blur-md border-b border-slate-200/80 shadow-xs z-10 shrink-0 select-none">
      <div className="w-full max-w-3xl mx-auto flex items-center justify-between">
        <div className="flex items-center gap-3">
          {/* Assistant Logo Container */}
          <div className="relative shrink-0 flex items-center justify-center py-1">
            <img src={logo} alt="SNS Square Logo" className="h-8 w-auto object-contain" />
            {/* Pulsing Status Dot */}
            <span className="absolute -top-0.5 -right-1 block h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white animate-pulse" />
          </div>

          <div>
            <h1 className="text-base font-bold text-slate-900 tracking-tight leading-none m-0">
              Returns & Refund Assistant
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-3 relative">
          {/* Past Conversations History */}
          <div className="relative" ref={historyRef}>
            <button
              onClick={() => {
                const next = !isHistoryOpen;
                setIsHistoryOpen(next);
                if (next && onRefreshSessions) onRefreshSessions();
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all duration-200 cursor-pointer bg-white text-slate-700 border-slate-200 hover:text-blue-600 hover:border-blue-300 hover:bg-blue-50/50 active:scale-[0.98] shadow-2xs"
              title="View past conversations"
            >
              <History size={14} />
              <span className="hidden sm:inline">History</span>
            </button>

            {isHistoryOpen && (
              <div className="absolute right-0 mt-2 w-80 bg-white border border-slate-200 rounded-xl shadow-lg py-2 z-50 animate-fade-in-up text-left max-h-96 flex flex-col">
                <div className="px-4 py-2 border-b border-slate-100 flex items-center justify-between">
                  <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Recent Conversations</p>
                  <span className="text-[10px] font-semibold text-slate-400">{sessions.length}</span>
                </div>
                <div className="overflow-y-auto flex-1 divide-y divide-slate-100">
                  {sessions.length === 0 ? (
                    <p className="px-4 py-6 text-xs text-slate-400 text-center">No saved conversations yet.</p>
                  ) : (
                    sessions.map((s) => {
                      const isActive = s.session_id === currentSessionId;
                      const isEditing = editingId === s.session_id;
                      return (
                        <div
                          key={s.session_id}
                          className={`px-3 py-2.5 flex items-center gap-2 hover:bg-slate-50 transition-colors ${isActive ? 'bg-blue-50/60' : ''}`}
                        >
                          {isEditing ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (editingTitle.trim() && onRenameSession) {
                                  onRenameSession(s.session_id, editingTitle.trim());
                                }
                                setEditingId(null);
                              }}
                              className="flex-1 flex items-center gap-1"
                            >
                              <input
                                value={editingTitle}
                                onChange={(e) => setEditingTitle(e.target.value)}
                                maxLength={80}
                                className="flex-1 text-xs px-2 py-1 border border-blue-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 text-slate-900"
                                autoFocus
                              />
                              <button type="submit" className="p-1 text-emerald-600 hover:bg-emerald-50 rounded cursor-pointer" title="Save">
                                <Check size={13} />
                              </button>
                              <button type="button" onClick={() => setEditingId(null)} className="p-1 text-slate-400 hover:bg-slate-100 rounded cursor-pointer" title="Cancel">
                                <X size={13} />
                              </button>
                            </form>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setIsHistoryOpen(false);
                                  onSelectSession?.(s.session_id);
                                }}
                                className="flex-1 min-w-0 text-left cursor-pointer"
                              >
                                <p className={`text-xs font-semibold truncate ${isActive ? 'text-blue-700' : 'text-slate-800'}`}>
                                  {s.title || 'Untitled conversation'}
                                </p>
                                <p className="text-[10px] text-slate-400 mt-0.5">
                                  {s.updated_at ? new Date(s.updated_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}
                                </p>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingId(s.session_id);
                                  setEditingTitle(s.title || '');
                                }}
                                className="p-1 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded cursor-pointer"
                                title="Rename"
                              >
                                <Pencil size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => onDeleteSession?.(s.session_id)}
                                className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded cursor-pointer"
                                title="Delete"
                              >
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            onClick={onNewChat}
            disabled={!hasMessages}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all duration-200 cursor-pointer ${
              hasMessages
                ? 'bg-white text-slate-700 border-slate-200 hover:text-blue-600 hover:border-blue-300 hover:bg-blue-50/50 active:scale-[0.98] shadow-2xs'
                : 'bg-slate-50 text-slate-300 border-slate-100 cursor-not-allowed'
            }`}
            title="Clear conversation and start new chat"
          >
            <RotateCcw size={14} className={hasMessages ? 'animate-spin-once' : ''} />
            <span className="hidden sm:inline">New Chat</span>
          </button>

          {/* Profile Dropdown */}
          <div className="relative" ref={dropdownRef}>
            <button
              onClick={() => setIsDropdownOpen(!isDropdownOpen)}
              className="flex items-center justify-center w-8 h-8 rounded-full bg-blue-600 text-white font-bold hover:bg-blue-700 active:scale-[0.95] transition-all border border-blue-700 cursor-pointer shadow-xs text-xs"
              title="View profile and settings"
            >
              {agentEmail ? agentEmail.charAt(0).toUpperCase() : <User size={15} />}
            </button>

            {isDropdownOpen && (
              <div className="absolute right-0 mt-2 w-64 bg-white border border-slate-200 rounded-xl shadow-lg py-2 z-50 animate-fade-in-up text-left">
                <div className="px-4 py-2 border-b border-slate-100">
                  <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Signed In As</p>
                  <p className="text-xs font-semibold text-slate-800 truncate mt-0.5" title={agentEmail}>
                    {agentEmail}
                  </p>
                </div>
                {onOpenAdmin && (
                  <button
                    onClick={() => {
                      setIsDropdownOpen(false);
                      onOpenAdmin();
                    }}
                    className="w-full text-left px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2 transition-colors cursor-pointer"
                  >
                    <ShieldCheck size={13} className="text-blue-600" />
                    Admin Business Rules
                  </button>
                )}
                <button
                  onClick={() => {
                    setIsDropdownOpen(false);
                    onLogout();
                  }}
                  className="w-full text-left px-4 py-2 text-xs font-semibold text-rose-600 hover:bg-rose-50 flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <LogOut size={13} />
                  Sign Out
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
};
