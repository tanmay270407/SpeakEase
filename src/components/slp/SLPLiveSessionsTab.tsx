import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { usePortalSync } from "../../contexts/PortalSyncContext";
import { LiveSession, Profile } from "../../types/supabase";
import { SLPBookSessionModal } from "./SLPBookSessionModal";
import { LiveVideoCallModal } from "../live/LiveVideoCallModal";
import {
  verifyActivePatientAssignment,
  checkForSessionConflict,
  sendLiveSessionNotification
} from "../../lib/liveSessionUtils";
import { Card, CardContent } from "../ui/Card";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Avatar } from "../Avatar";
import {
  Video,
  Calendar,
  Clock,
  Plus,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Ban,
  RefreshCw,
  Bell,
  Check,
  X
} from "lucide-react";

interface ExtendedLiveSession extends LiveSession {
  profiles?: Profile;
  patient?: Profile;
}

interface SLPLiveSessionsTabProps {
  initialSubTab?: "upcoming" | "requests" | "history";
  highlightSessionId?: string | null;
  onPendingCountChange?: (incomingCount: number, totalPendingCount: number) => void;
}

export function SLPLiveSessionsTab({
  initialSubTab,
  highlightSessionId,
  onPendingCountChange
}: SLPLiveSessionsTabProps) {
  const { profile } = useAuth();
  const { notifyIncomingRequestResolved, refreshPendingIncomingRequests } = usePortalSync();
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  onPendingCountChangeRef.current = onPendingCountChange;

  const [loading, setLoading] = useState(true);
  const [slpId, setSlpId] = useState<string | null>(null);
  const [slpName, setSlpName] = useState<string>("Your clinician");
  const [sessions, setSessions] = useState<ExtendedLiveSession[]>([]);
  const [subTab, setSubTab] = useState<"upcoming" | "requests" | "history">(
    initialSubTab || "upcoming"
  );
  const userSelectedTabRef = useRef(Boolean(initialSubTab));

  const [isBookModalOpen, setIsBookModalOpen] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [cancelTargetSession, setCancelTargetSession] = useState<ExtendedLiveSession | null>(null);
  const [activeCallSession, setActiveCallSession] = useState<ExtendedLiveSession | null>(null);

  const [feedback, setFeedback] = useState<{
    type: "success" | "error" | "info";
    message: string;
  } | null>(null);
  const [realtimeAlert, setRealtimeAlert] = useState<string | null>(null);
  const [realtimeNonce, setRealtimeNonce] = useState(0);

  // Sync sub-tab if parent navigation changes it (e.g., clicking a notification)
  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
      userSelectedTabRef.current = true;
    }
  }, [initialSubTab, highlightSessionId]);

  const fetchLiveSessions = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!profile?.id) return;
      try {
        if (!options?.silent) {
          setLoading(true);
        }

        // 1. Resolve SLP record ID via slps.user_id = auth.uid() (profile.id)
        const { data: slpData, error: slpErr } = await (supabase.from("slps") as any)
          .select("id, full_name")
          .eq("user_id", profile.id)
          .maybeSingle();

        if (slpErr) throw slpErr;
        if (!slpData?.id) {
          setSessions([]);
          return;
        }

        setSlpId(slpData.id);
        if (slpData.full_name) {
          setSlpName(slpData.full_name);
        }

        // 2. Fetch live sessions for this SLP using live_sessions.slp_id = slps.id
        const { data: sessionData, error: sessErr } = await (supabase.from(
          "live_sessions"
        ) as any)
          .select(`
            *,
            profiles:patient_id ( id, full_name, email, avatar_url )
          `)
          .eq("slp_id", slpData.id)
          .order("scheduled_start", { ascending: true });

        if (sessErr) throw sessErr;

        let loadedSessions: ExtendedLiveSession[] = (sessionData || []).map((s: any) => ({
          ...s,
          profiles: Array.isArray(s.profiles) ? s.profiles[0] : s.profiles
        }));

        // Fallback profile enrichment if embedded join returned null for any patient
        const missingPatientIds = Array.from(
          new Set(
            loadedSessions
              .filter((s) => !s.profiles && s.patient_id)
              .map((s) => s.patient_id)
          )
        );
        if (missingPatientIds.length > 0) {
          const { data: extraProfiles } = await (supabase.from("profiles") as any)
            .select("id, full_name, email, avatar_url")
            .in("id", missingPatientIds);

          if (extraProfiles && extraProfiles.length > 0) {
            const profMap = new Map(extraProfiles.map((p: any) => [p.id, p]));
            loadedSessions = loadedSessions.map((s) =>
              !s.profiles && profMap.has(s.patient_id)
                ? { ...s, profiles: profMap.get(s.patient_id) as Profile }
                : s
            );
          }
        }

        setSessions(loadedSessions);

        const incomingCount = loadedSessions.filter(
          (s) => s.status === "pending" && s.requested_by === "patient"
        ).length;
        const totalPendingCount = loadedSessions.filter((s) => s.status === "pending").length;

        if (onPendingCountChangeRef.current) {
          onPendingCountChangeRef.current(incomingCount, totalPendingCount);
        }

        // Automatically spotlight Pending Requests on initial open when patient requests await review
        if (!userSelectedTabRef.current && incomingCount > 0) {
          setSubTab("requests");
        }
      } catch (err: any) {
        console.error("Error fetching SLP live sessions:", err);
        setFeedback({
          type: "error",
          message: err?.message || "Failed to load live sessions."
        });
      } finally {
        if (!options?.silent) {
          setLoading(false);
        }
      }
    },
    [profile?.id]
  );

  // Initial load
  useEffect(() => {
    fetchLiveSessions();
  }, [fetchLiveSessions]);

  // Supabase Realtime subscription scoped to this SLP's live_sessions rows (with reconnect & cleanup)
  useEffect(() => {
    if (!profile?.id || !slpId) return;

    let isActive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const channelName = `slp_live_sessions_${slpId}_${Date.now()}`;

    const channel = supabase
      .channel(channelName)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "live_sessions",
          filter: `slp_id=eq.${slpId}`
        },
        (payload: any) => {
          if (!isActive) return;
          const inserted = payload?.new;
          if (inserted?.requested_by === "patient" && inserted?.status === "pending") {
            setRealtimeAlert(
              "A patient has requested a new live session. Review and respond in Pending Requests."
            );
          }
          fetchLiveSessions({ silent: true });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "live_sessions",
          filter: `slp_id=eq.${slpId}`
        },
        (payload: any) => {
          if (!isActive) return;
          const updated = payload?.new;
          const previous = payload?.old;
          if (
            updated?.requested_by === "slp" &&
            previous?.status === "pending" &&
            updated?.status === "confirmed"
          ) {
            setRealtimeAlert(
              "A patient accepted your live session request. It is now in Upcoming Sessions."
            );
          } else if (
            updated?.requested_by === "slp" &&
            previous?.status === "pending" &&
            updated?.status === "rejected"
          ) {
            setRealtimeAlert(
              "A patient declined your live session request. The time slot has been released."
            );
          }
          fetchLiveSessions({ silent: true });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "live_sessions",
          filter: `slp_id=eq.${slpId}`
        },
        () => {
          if (!isActive) return;
          fetchLiveSessions({ silent: true });
        }
      )
      .subscribe((status) => {
        if (!isActive) return;
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            if (isActive) {
              setRealtimeNonce((n) => n + 1);
            }
          }, 4000);
        }
      });

    const pollInterval = setInterval(() => {
      if (isActive) fetchLiveSessions({ silent: true });
    }, 20000);

    return () => {
      isActive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
    };
  }, [profile?.id, slpId, realtimeNonce, fetchLiveSessions]);

  // Accept or Reject an incoming patient request
  const handleRespondToPatientRequest = async (
    session: ExtendedLiveSession,
    decision: "confirmed" | "rejected"
  ) => {
    if (!slpId || busySessionId) return;
    if (session.status !== "pending" || session.requested_by !== "patient") {
      setFeedback({
        type: "error",
        message: "Only pending patient-initiated requests can be accepted or rejected."
      });
      return;
    }

    try {
      setBusySessionId(session.id);
      setFeedback(null);

      // Verify active care assignment before accepting
      if (decision === "confirmed") {
        const isActive = await verifyActivePatientAssignment(slpId, session.patient_id);
        if (!isActive) {
          throw new Error(
            "Cannot accept request: This patient does not have an active assignment with you."
          );
        }

        const conflictMsg = await checkForSessionConflict(
          slpId,
          session.patient_id,
          session.scheduled_start,
          session.scheduled_end,
          session.id
        );
        if (conflictMsg) {
          throw new Error(conflictMsg);
        }
      }

      // Update the existing live_sessions record strictly scoped to this SLP & pending status
      const { data: updatedRow, error: updateErr } = await (supabase.from(
        "live_sessions"
      ) as any)
        .update({
          status: decision,
          updated_at: new Date().toISOString()
        })
        .eq("id", session.id)
        .eq("slp_id", slpId)
        .eq("status", "pending")
        .select("id, status")
        .maybeSingle();

      if (updateErr) throw updateErr;
      if (!updatedRow) {
        throw new Error(
          "This request could not be updated because it was already processed or cancelled."
        );
      }

      // Immediately sync sidebar & tab badges in the same tab (independent of notifications)
      notifyIncomingRequestResolved();

      // Notify patient about SLP decision
      const dateStr = new Date(session.scheduled_start).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric"
      });
      const timeStr = new Date(session.scheduled_start).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit"
      });

      const notifRes = await sendLiveSessionNotification({
        recipientUserId: session.patient_id,
        liveSessionId: session.id,
        type: decision === "confirmed" ? "live_session_accepted" : "live_session_rejected",
        title:
          decision === "confirmed"
            ? "Live Session Request Accepted"
            : "Live Session Request Declined",
        message:
          decision === "confirmed"
            ? `${slpName} accepted your live session request for ${dateStr} at ${timeStr}.`
            : `${slpName} declined your live session request for ${dateStr} at ${timeStr}. The time slot is now available for rebooking.`
      });

      if (!notifRes.ok) {
        console.error("Session updated, but patient notification failed:", notifRes.error);
      }

      setRealtimeAlert(null);
      setFeedback({
        type: "success",
        message:
          decision === "confirmed"
            ? `Accepted live session request from ${session.profiles?.full_name || "patient"} for ${dateStr} at ${timeStr}.`
            : `Declined live session request from ${session.profiles?.full_name || "patient"}. The slot has been released.`
      });

      await fetchLiveSessions({ silent: true });
    } catch (err: any) {
      console.error("Failed to respond to live session request:", err);
      setFeedback({
        type: "error",
        message: err?.message || "Failed to update live session request."
      });
    } finally {
      setBusySessionId(null);
    }
  };

  const handleConfirmCancel = async () => {
    if (!cancelTargetSession || !slpId || busySessionId) return;
    try {
      setBusySessionId(cancelTargetSession.id);
      setFeedback(null);

      const { error: cancelErr } = await (supabase.from("live_sessions") as any)
        .update({
          status: "cancelled",
          updated_at: new Date().toISOString()
        })
        .eq("id", cancelTargetSession.id)
        .eq("slp_id", slpId);

      if (cancelErr) throw cancelErr;

      // Notify patient via live_session_id
      const dateStr = new Date(cancelTargetSession.scheduled_start).toLocaleDateString(
        "en-US",
        { weekday: "short", month: "short", day: "numeric" }
      );
      const timeStr = new Date(cancelTargetSession.scheduled_start).toLocaleTimeString(
        "en-US",
        { hour: "numeric", minute: "2-digit" }
      );

      const notifRes = await sendLiveSessionNotification({
        recipientUserId: cancelTargetSession.patient_id,
        liveSessionId: cancelTargetSession.id,
        type: "live_session_cancelled",
        title: "Live Session Cancelled",
        message: `${slpName} cancelled the scheduled live session for ${dateStr} at ${timeStr}.`
      });

      if (!notifRes.ok) {
        console.error("Session cancelled, but patient notification failed:", notifRes.error);
      }

      setCancelTargetSession(null);
      setFeedback({
        type: "info",
        message: "Live session cancelled and the patient has been notified."
      });
      void refreshPendingIncomingRequests();
      await fetchLiveSessions({ silent: true });
    } catch (err: any) {
      console.error("Failed to cancel live session:", err);
      setFeedback({
        type: "error",
        message: err?.message || "Failed to cancel live session."
      });
    } finally {
      setBusySessionId(null);
    }
  };

  const now = new Date();

  const upcomingSessions = sessions.filter(
    (s) => s.status === "confirmed" && new Date(s.scheduled_end) > now
  );

  // Prioritize incoming patient requests ahead of outgoing SLP invitations
  const incomingPatientRequests = sessions.filter(
    (s) => s.status === "pending" && s.requested_by === "patient"
  );
  const outgoingSlpRequests = sessions.filter(
    (s) => s.status === "pending" && s.requested_by === "slp"
  );
  const pendingRequests = [...incomingPatientRequests, ...outgoingSlpRequests];

  const historySessions = sessions
    .filter(
      (s) =>
        s.status === "completed" ||
        s.status === "rejected" ||
        s.status === "cancelled" ||
        (s.status === "confirmed" && new Date(s.scheduled_end) <= now)
    )
    .sort(
      (a, b) =>
        new Date(b.scheduled_start).getTime() - new Date(a.scheduled_start).getTime()
    );

  const displayedSessions =
    subTab === "upcoming"
      ? upcomingSessions
      : subTab === "requests"
      ? pendingRequests
      : historySessions;

  return (
    <div className="space-y-5">
      {/* Top Banner Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-5 rounded-2xl bg-slate-900 text-white shadow-sm">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Video className="h-5 w-5 text-indigo-400" />
            <h3 className="text-base font-bold text-white">Live Video Telehealth Sessions</h3>
          </div>
          <p className="text-xs text-slate-300">
            Review patient booking requests, schedule sessions, and conduct live video consultations.
          </p>
        </div>
        <Button
          onClick={() => setIsBookModalOpen(true)}
          className="bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shadow-xs cursor-pointer text-xs h-10 px-4 shrink-0"
        >
          <Plus className="h-4 w-4 mr-1.5" />
          Book Live Session
        </Button>
      </div>

      {/* Live Realtime Arrival Banner */}
      {realtimeAlert && (
        <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-900 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <Bell className="h-4 w-4 text-indigo-600 shrink-0" />
            <span className="font-semibold">{realtimeAlert}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {subTab !== "requests" && (
              <Button
                size="sm"
                onClick={() => {
                  userSelectedTabRef.current = true;
                  setSubTab("requests");
                  setRealtimeAlert(null);
                }}
                className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs h-7 px-3"
              >
                Review Request
              </Button>
            )}
            <button
              type="button"
              onClick={() => setRealtimeAlert(null)}
              className="p-1 text-indigo-500 hover:text-indigo-700 rounded cursor-pointer"
              aria-label="Dismiss notification"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Prominent Incoming Patient Requests Callout when viewing another sub-tab */}
      {incomingPatientRequests.length > 0 && subTab !== "requests" && (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="h-4 w-4 text-amber-600 shrink-0" />
            <span>
              You have <strong>{incomingPatientRequests.length}</strong> incoming patient live session{" "}
              {incomingPatientRequests.length === 1 ? "request" : "requests"} awaiting your response.
            </span>
          </div>
          <Button
            size="sm"
            onClick={() => {
              userSelectedTabRef.current = true;
              setSubTab("requests");
            }}
            className="bg-amber-600 hover:bg-amber-700 text-white text-xs h-7 px-3 shrink-0 cursor-pointer"
          >
            View Pending Requests ({incomingPatientRequests.length})
          </Button>
        </div>
      )}

      {/* Action Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            feedback.type === "error"
              ? "bg-red-50 border-red-200 text-red-700"
              : feedback.type === "success"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800"
              : "bg-slate-50 border-slate-200 text-slate-700"
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === "error" ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-red-600" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            )}
            <span className="font-medium">{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
            aria-label="Dismiss message"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Sub-tabs filter */}
      <div className="flex items-center justify-between border-b border-slate-200 pb-2 flex-wrap gap-3">
        <div className="flex items-center gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200">
          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setSubTab("requests");
            }}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-2 ${
              subTab === "requests"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span>Pending Requests</span>
            {pendingRequests.length > 0 && (
              <Badge
                className={`text-[10px] px-1.5 py-0 ${
                  incomingPatientRequests.length > 0
                    ? "bg-amber-500 text-white hover:bg-amber-500"
                    : "bg-amber-100 text-amber-800 hover:bg-amber-100"
                }`}
              >
                {pendingRequests.length}
              </Badge>
            )}
          </button>

          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setSubTab("upcoming");
            }}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-2 ${
              subTab === "upcoming"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span>Upcoming Sessions</span>
            {upcomingSessions.length > 0 && (
              <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100 text-[10px] px-1.5 py-0">
                {upcomingSessions.length}
              </Badge>
            )}
          </button>

          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setSubTab("history");
            }}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
              subTab === "history"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Past & History ({historySessions.length})
          </button>
        </div>

        <button
          onClick={() => fetchLiveSessions()}
          title="Refresh list"
          className="p-2 text-slate-500 hover:text-indigo-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>

      {/* Content List */}
      {loading && sessions.length === 0 ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : displayedSessions.length === 0 ? (
        <Card className="border border-slate-200 bg-white">
          <CardContent className="p-8 text-center space-y-3">
            <div className="p-3 bg-indigo-50 text-indigo-600 rounded-2xl w-fit mx-auto border border-indigo-100">
              <Calendar className="h-6 w-6" />
            </div>
            <h4 className="text-sm font-bold text-slate-900">
              {subTab === "upcoming"
                ? "No Upcoming Confirmed Sessions"
                : subTab === "requests"
                ? "No Pending Booking Requests"
                : "No Past Session Records"}
            </h4>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {subTab === "upcoming"
                ? "Schedule a live video appointment with an actively connected patient or accept an incoming patient request."
                : subTab === "requests"
                ? "Incoming live session requests from your assigned patients and invitations you send will appear here in real time."
                : "Historical completed, declined, and cancelled live sessions will appear here."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {displayedSessions.map((session) => {
            const dateStr = new Date(session.scheduled_start).toLocaleDateString("en-US", {
              weekday: "short",
              month: "short",
              day: "numeric",
              year: "numeric"
            });
            const startTimeStr = new Date(session.scheduled_start).toLocaleTimeString("en-US", {
              hour: "numeric",
              minute: "2-digit"
            });
            const endTimeStr = new Date(session.scheduled_end).toLocaleTimeString("en-US", {
              hour: "numeric",
              minute: "2-digit"
            });

            const isPatientRequest =
              session.status === "pending" && session.requested_by === "patient";
            const isSlpRequest =
              session.status === "pending" && session.requested_by === "slp";
            const isHighlighted = highlightSessionId === session.id;
            const isBusy = busySessionId === session.id;
            const patientName =
              session.profiles?.full_name || session.profiles?.email || "Assigned Patient";

            return (
              <Card
                key={session.id}
                className={`border transition-all overflow-hidden ${
                  isHighlighted
                    ? "border-indigo-400 ring-2 ring-indigo-500/20 bg-indigo-50/30 shadow-xs"
                    : isPatientRequest
                    ? "border-amber-200 bg-amber-50/20 shadow-2xs hover:border-amber-300"
                    : "border-slate-200 bg-white shadow-2xs hover:border-slate-300"
                }`}
              >
                <CardContent className="p-4 sm:p-5">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <Avatar
                        src={session.profiles?.avatar_url}
                        name={patientName}
                        size="md"
                      />
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          {session.status === "confirmed" && (
                            <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100 font-semibold text-xs border border-emerald-200">
                              Confirmed
                            </Badge>
                          )}
                          {isPatientRequest && (
                            <Badge className="bg-amber-100 text-amber-900 hover:bg-amber-100 font-semibold text-xs border border-amber-300">
                              Patient Request · Action Required
                            </Badge>
                          )}
                          {isSlpRequest && (
                            <Badge className="bg-indigo-100 text-indigo-800 hover:bg-indigo-100 font-semibold text-xs border border-indigo-200">
                              Sent by You · Awaiting Patient
                            </Badge>
                          )}
                          {session.status === "completed" && (
                            <Badge className="bg-indigo-100 text-indigo-800 hover:bg-indigo-100 font-semibold text-xs border border-indigo-200">
                              Completed
                            </Badge>
                          )}
                          {session.status === "rejected" && (
                            <Badge className="bg-red-100 text-red-800 hover:bg-red-100 font-semibold text-xs border border-red-200">
                              {session.requested_by === "patient"
                                ? "Declined by SLP"
                                : "Declined by Patient"}
                            </Badge>
                          )}
                          {session.status === "cancelled" && (
                            <Badge className="bg-slate-100 text-slate-700 hover:bg-slate-100 font-semibold text-xs border border-slate-200">
                              Cancelled
                            </Badge>
                          )}
                          <span className="text-xs text-slate-500 font-medium">
                            {session.duration} min duration
                          </span>
                        </div>

                        <h4 className="text-sm font-bold text-slate-900 truncate">
                          Patient: {patientName}
                        </h4>

                        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 font-medium">
                          <span className="flex items-center gap-1.5">
                            <Calendar className="h-3.5 w-3.5 text-indigo-600" />
                            {dateStr}
                          </span>
                          <span className="flex items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5 text-indigo-600" />
                            {startTimeStr} – {endTimeStr}
                          </span>
                        </div>

                        {session.purpose && (
                          <p className="text-xs text-slate-600 italic pt-0.5">
                            Purpose: "{session.purpose}"
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Action controls */}
                    <div className="flex items-center gap-2 shrink-0 pt-2 md:pt-0">
                      {isPatientRequest && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => handleRespondToPatientRequest(session, "rejected")}
                            className="text-xs text-rose-700 border-rose-200 hover:bg-rose-50 hover:text-rose-800 h-8 px-3 font-semibold cursor-pointer"
                          >
                            <XCircle className="h-3.5 w-3.5 mr-1.5" />
                            Reject
                          </Button>
                          <Button
                            size="sm"
                            disabled={isBusy}
                            onClick={() => handleRespondToPatientRequest(session, "confirmed")}
                            className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-8 px-3.5 font-semibold cursor-pointer shadow-2xs"
                          >
                            {isBusy ? (
                              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
                            ) : (
                              <>
                                <Check className="h-3.5 w-3.5 mr-1.5" />
                                Accept Request
                              </>
                            )}
                          </Button>
                        </>
                      )}

                      {(session.status === "confirmed" || isSlpRequest) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => setCancelTargetSession(session)}
                          className="text-xs text-slate-500 hover:text-red-600 hover:bg-red-50 h-8 px-2.5 cursor-pointer"
                        >
                          <Ban className="h-3.5 w-3.5 mr-1" />
                          Cancel
                        </Button>
                      )}

                      {session.status === "confirmed" && new Date(session.scheduled_end) > now && (
                        <Button
                          onClick={() => setActiveCallSession(session)}
                          className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-8 px-3.5 font-semibold cursor-pointer shadow-2xs"
                        >
                          <Video className="h-3.5 w-3.5 mr-1.5" />
                          Start Live Call
                        </Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Book Live Session Modal */}
      <SLPBookSessionModal
        isOpen={isBookModalOpen}
        onClose={() => setIsBookModalOpen(false)}
        onSuccess={() => {
          void refreshPendingIncomingRequests();
          fetchLiveSessions({ silent: true });
        }}
      />

      {/* Live Video Call Room Modal */}
      {activeCallSession && (
        <LiveVideoCallModal
          isOpen={!!activeCallSession}
          session={{
            ...activeCallSession,
            patient: activeCallSession.patient || activeCallSession.profiles
          }}
          onClose={() => {
            setActiveCallSession(null);
            fetchLiveSessions({ silent: true });
          }}
          userRole="slp"
        />
      )}

      {/* Cancel Confirmation Modal */}
      {cancelTargetSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-xl p-6 border border-slate-200 space-y-4">
            <h3 className="text-base font-bold text-slate-900">Cancel Live Session?</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Are you sure you want to cancel the live session with{" "}
              <strong className="text-slate-900">
                {cancelTargetSession.profiles?.full_name || "Patient"}
              </strong>
              ? A cancellation notification will be sent to the patient.
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCancelTargetSession(null)}
                disabled={busySessionId === cancelTargetSession.id}
              >
                Keep Session
              </Button>
              <Button
                size="sm"
                onClick={handleConfirmCancel}
                disabled={busySessionId === cancelTargetSession.id}
                className="bg-red-600 hover:bg-red-700 text-white"
              >
                {busySessionId === cancelTargetSession.id ? "Cancelling..." : "Confirm Cancel"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
