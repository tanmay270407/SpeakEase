import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode
} from "react";
import { supabase } from "../lib/supabase";
import { useAuth } from "./AuthContext";
import { Notification } from "../types/supabase";

export type PortalRole = "slp" | "patient";

interface PortalSyncContextValue {
  role: PortalRole;
  // Independent State A: Notifications (Bell + Dashboard Notifications)
  notifications: Notification[];
  unreadNotificationCount: number;
  liveToast: Notification | null;
  dismissLiveToast: () => void;
  markNotificationRead: (notifId: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  refreshNotifications: () => Promise<void>;

  // Independent State B: Unresolved Incoming Live Session Requests (Sidebar + Tabs + Banner)
  slpId: string | null;
  slpProfileImage: string | null;
  pendingIncomingRequestCount: number;
  refreshPendingIncomingRequests: () => Promise<void>;
  notifyIncomingRequestResolved: () => void;
}

const defaultPortalSyncValue: PortalSyncContextValue = {
  role: "patient",
  notifications: [],
  unreadNotificationCount: 0,
  liveToast: null,
  dismissLiveToast: () => {},
  markNotificationRead: async () => {},
  markAllNotificationsRead: async () => {},
  refreshNotifications: async () => {},
  slpId: null,
  slpProfileImage: null,
  pendingIncomingRequestCount: 0,
  refreshPendingIncomingRequests: async () => {},
  notifyIncomingRequestResolved: () => {}
};

const PortalSyncContext = createContext<PortalSyncContextValue>(defaultPortalSyncValue);

interface PortalSyncProviderProps {
  role: PortalRole;
  children: ReactNode;
}

const NOTIFICATIONS_FETCH_LIMIT = 30;
const RECONNECT_BACKOFF_MS = 4000;
const POLLING_INTERVAL_MS = 20000;
const TOAST_DURATION_MS = 8000;

export function PortalSyncProvider({ role, children }: PortalSyncProviderProps) {
  const { profile } = useAuth();
  const userId = profile?.id ?? null;

  // --- State A: Notifications (completely independent of pendingIncomingRequestCount) ---
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  const [liveToast, setLiveToast] = useState<Notification | null>(null);
  const [notifRealtimeNonce, setNotifRealtimeNonce] = useState(0);

  // --- State B: Incoming Pending Live Session Requests (completely independent of notifications) ---
  const [slpId, setSlpId] = useState<string | null>(null);
  const [slpProfileImage, setSlpProfileImage] = useState<string | null>(null);
  const [pendingIncomingRequestCount, setPendingIncomingRequestCount] = useState(0);
  const [liveReqRealtimeNonce, setLiveReqRealtimeNonce] = useState(0);

  const notificationsRef = useRef<Notification[]>([]);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Reset portal state cleanly when user or role changes
  useEffect(() => {
    setNotifications([]);
    setUnreadNotificationCount(0);
    setLiveToast(null);
    setPendingIncomingRequestCount(0);
    setSlpId(null);
    setSlpProfileImage(null);
  }, [userId, role]);

  // Resolve slps.id & profile_image when in SLP portal
  useEffect(() => {
    if (role !== "slp" || !userId) {
      setSlpId(null);
      setSlpProfileImage(null);
      return;
    }

    let isActive = true;
    (supabase.from("slps") as any)
      .select("id, profile_image")
      .eq("user_id", userId)
      .maybeSingle()
      .then(({ data, error }: any) => {
        if (!isActive || error || !data) return;
        setSlpId(data.id ?? null);
        setSlpProfileImage(data.profile_image ?? null);
      })
      .catch(() => {});

    return () => {
      isActive = false;
    };
  }, [role, userId]);

  const dismissLiveToast = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setLiveToast(null);
  }, []);

  // =========================================================================
  // A. AUTHORITATIVE NOTIFICATION FETCH & MUTATIONS
  // =========================================================================
  const refreshNotifications = useCallback(async () => {
    if (!userId) return;
    try {
      const [listRes, countRes] = await Promise.all([
        (supabase.from("notifications") as any)
          .select("*")
          .eq("user_id", userId)
          .order("created_at", { ascending: false })
          .limit(NOTIFICATIONS_FETCH_LIMIT),
        (supabase.from("notifications") as any)
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .eq("is_read", false)
      ]);

      if (!isMountedRef.current) return;

      if (!listRes.error && Array.isArray(listRes.data)) {
        setNotifications(listRes.data as Notification[]);
      }

      if (!countRes.error && typeof countRes.count === "number") {
        setUnreadNotificationCount(countRes.count);
      } else if (!listRes.error && Array.isArray(listRes.data)) {
        setUnreadNotificationCount(
          (listRes.data as Notification[]).filter((n) => !n.is_read).length
        );
      }
    } catch (err) {
      console.warn(`[PortalSync:${role}] Failed to refresh notifications:`, err);
    }
  }, [userId, role]);

  const markNotificationRead = useCallback(
    async (notifId: string) => {
      if (!userId || !notifId) return;

      const existing = notificationsRef.current.find((n) => n.id === notifId);
      const wasUnread = existing ? !existing.is_read : true;

      // Optimistic immediate UI update (never touches pendingIncomingRequestCount)
      if (wasUnread) {
        setNotifications((prev) =>
          prev.map((n) => (n.id === notifId ? { ...n, is_read: true } : n))
        );
        setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
      }

      try {
        const { error } = await (supabase.from("notifications") as any)
          .update({ is_read: true })
          .eq("id", notifId)
          .eq("user_id", userId);

        if (error) {
          console.warn(`[PortalSync:${role}] Failed to persist notification read:`, error);
        }
      } catch (err) {
        console.warn(`[PortalSync:${role}] Exception marking notification read:`, err);
      } finally {
        // Reconcile with database so UI matches DB exactly
        await refreshNotifications();
      }
    },
    [userId, role, refreshNotifications]
  );

  const markAllNotificationsRead = useCallback(async () => {
    if (!userId) return;

    // Optimistic immediate UI update (never touches pendingIncomingRequestCount)
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    setUnreadNotificationCount(0);

    try {
      const { error } = await (supabase.from("notifications") as any)
        .update({ is_read: true })
        .eq("user_id", userId)
        .eq("is_read", false);

      if (error) {
        console.warn(`[PortalSync:${role}] Failed to mark all notifications read:`, error);
      }
    } catch (err) {
      console.warn(`[PortalSync:${role}] Exception marking all notifications read:`, err);
    } finally {
      await refreshNotifications();
    }
  }, [userId, role, refreshNotifications]);

  // Realtime subscription + reconnect backoff + polling for notifications
  useEffect(() => {
    if (!userId) return;

    let isActive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    refreshNotifications();

    const channel = supabase
      .channel(`portal_notifs_${role}_${userId}_${Date.now()}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${userId}`
        },
        (payload: any) => {
          if (!isActive) return;
          const inserted = payload?.new as Notification | undefined;
          if (inserted && inserted.id) {
            const alreadyPresent = notificationsRef.current.some(
              (n) => n.id === inserted.id
            );
            setNotifications((prev) => {
              if (prev.some((n) => n.id === inserted.id)) return prev;
              return [inserted, ...prev].slice(0, NOTIFICATIONS_FETCH_LIMIT);
            });
            if (!alreadyPresent && !inserted.is_read) {
              setUnreadNotificationCount((prev) => prev + 1);
            }
            setLiveToast(inserted);
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            toastTimerRef.current = setTimeout(() => {
              if (isMountedRef.current) setLiveToast(null);
            }, TOAST_DURATION_MS);
          }
          // Reconcile exact DB count
          refreshNotifications();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${userId}`
        },
        (payload: any) => {
          if (!isActive) return;
          const updated = payload?.new as Notification | undefined;
          if (updated && updated.id) {
            setNotifications((prev) =>
              prev.map((n) => (n.id === updated.id ? { ...n, ...updated } : n))
            );
          }
          refreshNotifications();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${userId}`
        },
        (payload: any) => {
          if (!isActive) return;
          const deleted = payload?.old as Partial<Notification> | undefined;
          if (deleted?.id) {
            setNotifications((prev) => prev.filter((n) => n.id !== deleted.id));
          }
          refreshNotifications();
        }
      )
      .subscribe((status) => {
        if (!isActive) return;
        if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            if (isActive) setNotifRealtimeNonce((n) => n + 1);
          }, RECONNECT_BACKOFF_MS);
        }
      });

    const pollInterval = setInterval(() => {
      if (isActive) refreshNotifications();
    }, POLLING_INTERVAL_MS);

    return () => {
      isActive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
    };
  }, [userId, role, notifRealtimeNonce, refreshNotifications]);

  // =========================================================================
  // B. AUTHORITATIVE PENDING INCOMING LIVE SESSION REQUESTS
  //    - SLP Portal:     live_sessions where slp_id = slps.id AND status = 'pending' AND requested_by = 'patient'
  //    - Patient Portal: live_sessions where patient_id = auth.uid() AND status = 'pending' AND requested_by = 'slp'
  // =========================================================================
  const liveSessionScopeId = role === "slp" ? slpId : userId;

  const refreshPendingIncomingRequests = useCallback(async () => {
    if (!liveSessionScopeId) return;
    try {
      const query = (supabase.from("live_sessions") as any)
        .select("id", { count: "exact", head: true })
        .eq("status", "pending");

      const scopedQuery =
        role === "slp"
          ? query.eq("slp_id", liveSessionScopeId).eq("requested_by", "patient")
          : query.eq("patient_id", liveSessionScopeId).eq("requested_by", "slp");

      const { count, error } = await scopedQuery;

      if (!error && isMountedRef.current && typeof count === "number") {
        setPendingIncomingRequestCount(count);
      }
    } catch (err) {
      console.warn(
        `[PortalSync:${role}] Failed to refresh pending incoming live requests:`,
        err
      );
    }
  }, [liveSessionScopeId, role]);

  const notifyIncomingRequestResolved = useCallback(() => {
    // Immediately decrement optimistically, then confirm exact DB count
    setPendingIncomingRequestCount((prev) => Math.max(0, prev - 1));
    void refreshPendingIncomingRequests();
  }, [refreshPendingIncomingRequests]);

  // Realtime subscription + reconnect backoff + polling for incoming live_sessions requests
  useEffect(() => {
    if (!liveSessionScopeId) return;

    let isActive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const filterColumn = role === "slp" ? "slp_id" : "patient_id";

    refreshPendingIncomingRequests();

    const channel = supabase
      .channel(`portal_live_pending_${role}_${liveSessionScopeId}_${Date.now()}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "live_sessions",
          filter: `${filterColumn}=eq.${liveSessionScopeId}`
        },
        () => {
          if (isActive) refreshPendingIncomingRequests();
        }
      )
      .subscribe((status) => {
        if (!isActive) return;
        if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            if (isActive) setLiveReqRealtimeNonce((n) => n + 1);
          }, RECONNECT_BACKOFF_MS);
        }
      });

    const pollInterval = setInterval(() => {
      if (isActive) refreshPendingIncomingRequests();
    }, POLLING_INTERVAL_MS);

    return () => {
      isActive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
    };
  }, [liveSessionScopeId, role, liveReqRealtimeNonce, refreshPendingIncomingRequests]);

  // Catch-up refresh when user returns to browser tab
  useEffect(() => {
    if (!userId) return;
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        void refreshNotifications();
        void refreshPendingIncomingRequests();
      }
    };
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    return () => {
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [userId, refreshNotifications, refreshPendingIncomingRequests]);

  return (
    <PortalSyncContext.Provider
      value={{
        role,
        notifications,
        unreadNotificationCount,
        liveToast,
        dismissLiveToast,
        markNotificationRead,
        markAllNotificationsRead,
        refreshNotifications,
        slpId,
        slpProfileImage,
        pendingIncomingRequestCount,
        refreshPendingIncomingRequests,
        notifyIncomingRequestResolved
      }}
    >
      {children}
    </PortalSyncContext.Provider>
  );
}

export function usePortalSync() {
  return useContext(PortalSyncContext);
}
