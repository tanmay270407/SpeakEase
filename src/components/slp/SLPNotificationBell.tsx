import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, Calendar, CheckCheck, X } from "lucide-react";
import { usePortalSync } from "../../contexts/PortalSyncContext";
import { Notification } from "../../types/supabase";

export function SLPNotificationBell() {
  const navigate = useNavigate();
  const {
    notifications,
    unreadNotificationCount,
    liveToast,
    dismissLiveToast,
    markNotificationRead,
    markAllNotificationsRead
  } = usePortalSync();
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [open]);

  const unreadCount = unreadNotificationCount;

  const handleMarkAllRead = async () => {
    if (unreadCount === 0) return;
    await markAllNotificationsRead();
  };

  const handleClickNotification = async (notif: Notification) => {
    if (!notif.is_read) {
      await markNotificationRead(notif.id);
    }
    setOpen(false);
    dismissLiveToast();

    if (notif.live_session_id || notif.type?.startsWith("live_session")) {
      const subtab =
        notif.type === "live_session_request"
          ? "requests"
          : notif.type === "live_session_accepted"
          ? "upcoming"
          : notif.type === "live_session_rejected" || notif.type === "live_session_cancelled"
          ? "history"
          : "requests";
      const params = new URLSearchParams({
        tab: "live_sessions",
        subtab
      });
      if (notif.live_session_id) {
        params.set("liveSessionId", notif.live_session_id);
      }
      navigate(`/slp/sessions?${params.toString()}`);
    } else if (notif.session_id) {
      navigate(`/slp/sessions?sessionId=${notif.session_id}`);
    } else {
      navigate("/slp/sessions?tab=live_sessions&subtab=requests");
    }
  };

  const formatTimestamp = (iso: string) => {
    try {
      const d = new Date(iso);
      return d.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
      });
    } catch {
      return "";
    }
  };

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="relative p-2 rounded-lg text-slate-500 hover:text-indigo-700 hover:bg-indigo-50 transition-colors cursor-pointer"
        aria-label="Notifications"
        title="Notifications"
      >
        <Bell className="h-5 w-5" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold flex items-center justify-center shadow-xs">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {/* Live Toast on Real-Time Arrival */}
      {liveToast && !open && (
        <div className="fixed bottom-5 right-5 z-50 w-80 max-w-[calc(100vw-2rem)] bg-white border border-indigo-200 rounded-xl shadow-xl p-4 animate-in fade-in slide-in-from-bottom-2 duration-200">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="p-1.5 rounded-lg bg-indigo-50 text-indigo-600 shrink-0 mt-0.5">
                <Calendar className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900">{liveToast.title}</p>
                <p className="text-xs text-slate-600 mt-0.5 leading-snug">{liveToast.message}</p>
                <button
                  type="button"
                  onClick={() => handleClickNotification(liveToast)}
                  className="mt-2 text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer"
                >
                  {liveToast.type === "live_session_request" ? "Review Request →" : "View Live Session →"}
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={dismissLiveToast}
              className="text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
              aria-label="Close alert"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Notifications Dropdown */}
      {open && (
        <div className="absolute right-0 mt-2 w-80 sm:w-96 bg-white rounded-xl shadow-xl border border-slate-200 z-50 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/80 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-slate-900">Notifications</span>
              {unreadCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-700">
                  {unreadCount} new
                </span>
              )}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1 cursor-pointer"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                Mark all read
              </button>
            )}
          </div>

          <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
            {notifications.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                <Bell className="h-6 w-6 text-slate-300 mx-auto mb-2" />
                <p className="font-medium text-slate-600">No notifications yet</p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Live session requests and patient updates will appear here.
                </p>
              </div>
            ) : (
              notifications.map((notif) => (
                <button
                  key={notif.id}
                  type="button"
                  onClick={() => handleClickNotification(notif)}
                  className={`w-full text-left px-4 py-3 transition-colors cursor-pointer flex items-start gap-3 ${
                    !notif.is_read
                      ? "bg-indigo-50/40 hover:bg-indigo-50/80"
                      : "hover:bg-slate-50"
                  }`}
                >
                  <div
                    className={`mt-1 h-2 w-2 rounded-full shrink-0 ${
                      !notif.is_read ? "bg-indigo-600" : "bg-transparent"
                    }`}
                  />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p
                      className={`text-xs truncate ${
                        !notif.is_read
                          ? "font-bold text-slate-900"
                          : "font-medium text-slate-700"
                      }`}
                    >
                      {notif.title}
                    </p>
                    <p className="text-xs text-slate-600 line-clamp-2 leading-snug">
                      {notif.message}
                    </p>
                    <p className="text-[10px] text-slate-400 font-medium pt-0.5">
                      {formatTimestamp(notif.created_at)}
                    </p>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
