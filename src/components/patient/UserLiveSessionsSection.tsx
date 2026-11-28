import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { usePortalSync } from "../../contexts/PortalSyncContext";
import { LiveSession } from "../../types/supabase";
import { PatientBookSessionModal } from "./PatientBookSessionModal";
import { LiveVideoCallModal } from "../live/LiveVideoCallModal";
import { RateSLPModal } from "../slp/RateSLPModal";
import { reviewService } from "../../services/reviewService";
import {
  sendLiveSessionNotification,
  verifyActivePatientAssignment,
  checkForSessionConflict
} from "../../lib/liveSessionUtils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../ui/Card";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Avatar } from "../Avatar";
import {
  Calendar,
  Clock,
  Video,
  CheckCircle2,
  AlertCircle,
  Check,
  X,
  XCircle,
  RefreshCw,
  Plus,
  History,
  Inbox,
  Ban,
  Star,
  Bell
} from "lucide-react";

interface UserLiveSessionsSectionProps {
  initialSubTab?: "upcoming" | "requests" | "past";
  highlightSessionId?: string | null;
  onIncomingCountChange?: (incomingSlpCount: number) => void;
}

export function UserLiveSessionsSection({
  initialSubTab,
  highlightSessionId,
  onIncomingCountChange
}: UserLiveSessionsSectionProps) {
  const { profile } = useAuth();
  const { notifyIncomingRequestResolved, refreshPendingIncomingRequests } = usePortalSync();
  const onIncomingCountChangeRef = useRef(onIncomingCountChange);
  onIncomingCountChangeRef.current = onIncomingCountChange;

  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<"upcoming" | "requests" | "past">(
    initialSubTab || "upcoming"
  );
  const userSelectedTabRef = useRef(Boolean(initialSubTab));
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error" | "info";
    message: string;
  } | null>(null);
  const [realtimeAlert, setRealtimeAlert] = useState<string | null>(null);
  const [realtimeNonce, setRealtimeNonce] = useState(0);

  // Modal state
  const [isBookModalOpen, setIsBookModalOpen] = useState(false);
  const [selectedCallSession, setSelectedCallSession] = useState<LiveSession | null>(null);
  const [cancelModalSession, setCancelModalSession] = useState<LiveSession | null>(null);
  const [rateModalSession, setRateModalSession] = useState<LiveSession | null>(null);
  const [reviewedSessionIds, setReviewedSessionIds] = useState<Record<string, boolean>>({});

  // Sync sub-tab when deep-linked from a notification
  useEffect(() => {
    if (initialSubTab) {
      setActiveTab(initialSubTab);
      userSelectedTabRef.current = true;
    }
  }, [initialSubTab, highlightSessionId]);

  const fetchUserLiveSessions = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!profile?.id) return;
      try {
        if (!options?.silent) {
          setLoading(true);
        }

        const { data, error: fetchErr } = await (supabase.from("live_sessions") as any)
          .select(`
            *,
            slp:slp_id ( id, user_id, full_name, email, profile_image, professional_title, specialization )
          `)
          .eq("patient_id", profile.id)
          .order("scheduled_start", { ascending: true });

        if (fetchErr) throw fetchErr;

        const loaded: LiveSession[] = (data || []).map((s: any) => ({
          ...s,
          slp: Array.isArray(s.slp) ? s.slp[0] : s.slp
        }));

        setSessions(loaded);

        const incomingSlpCount = loaded.filter(
          (s) => s.status === "pending" && s.requested_by === "slp"
        ).length;

        if (onIncomingCountChangeRef.current) {
          onIncomingCountChangeRef.current(incomingSlpCount);
        }

        // Auto-open Requests tab on initial load if clinician requests await patient response
        if (!userSelectedTabRef.current && incomingSlpCount > 0) {
          setActiveTab("requests");
        }
      } catch (err: any) {
        console.error("Error fetching user live sessions:", err);
        setFeedback({
          type: "error",
          message: err.message || "Failed to load appointments."
        });
      } finally {
        if (!options?.silent) {
          setLoading(false);
        }
      }
    },
    [profile?.id]
  );

  // Initial load + Realtime subscription with reconnect & polling fallback
  useEffect(() => {
    if (!profile?.id) return;
    let isActive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    fetchUserLiveSessions();

    const channel = supabase
      .channel(`user_live_sessions_realtime_${profile.id}_${Date.now()}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "live_sessions",
          filter: `patient_id=eq.${profile.id}`
        },
        (payload: any) => {
          if (!isActive) return;
          const inserted = payload?.new;
          if (inserted?.requested_by === "slp" && inserted?.status === "pending") {
            setRealtimeAlert(
              "Your clinician sent a new live session request. Review and accept or reject in Requests."
            );
          }
          fetchUserLiveSessions({ silent: true });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "live_sessions",
          filter: `patient_id=eq.${profile.id}`
        },
        (payload: any) => {
          if (!isActive) return;
          const updated = payload?.new;
          const previous = payload?.old;
          if (
            updated?.requested_by === "patient" &&
            previous?.status === "pending" &&
            updated?.status === "confirmed"
          ) {
            setRealtimeAlert(
              "Your clinician accepted your live session request! It is now in Upcoming."
            );
          } else if (
            updated?.requested_by === "patient" &&
            previous?.status === "pending" &&
            updated?.status === "rejected"
          ) {
            setRealtimeAlert(
              "Your clinician declined your live session request. The time slot is now available to rebook."
            );
          }
          fetchUserLiveSessions({ silent: true });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "live_sessions",
          filter: `patient_id=eq.${profile.id}`
        },
        () => {
          if (isActive) fetchUserLiveSessions({ silent: true });
        }
      )
      .subscribe((status) => {
        if (!isActive) return;
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            if (isActive) setRealtimeNonce((n) => n + 1);
          }, 4000);
        }
      });

    const pollInterval = setInterval(() => {
      if (isActive) fetchUserLiveSessions({ silent: true });
    }, 20000);

    return () => {
      isActive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
    };
  }, [profile?.id, realtimeNonce, fetchUserLiveSessions]);

  // Handle Accept / Reject session request from clinician or Cancel own session
  const handleUpdateStatus = async (
    session: LiveSession,
    newStatus: "confirmed" | "rejected" | "cancelled"
  ) => {
    if (!profile?.id || busySessionId) return;

    // Enforce two-way ownership rules on client (also enforced in PostgreSQL RLS + trigger)
    if (newStatus === "confirmed" || newStatus === "rejected") {
      if (session.status !== "pending" || session.requested_by !== "slp") {
        setFeedback({
          type: "error",
          message: "Only pending clinician-initiated requests can be accepted or rejected."
        });
        return;
      }
    }

    try {
      setBusySessionId(session.id);
      setFeedback(null);

      // Verify active assignment & no overlapping conflict before accepting
      if (newStatus === "confirmed") {
        const isActive = await verifyActivePatientAssignment(session.slp_id, profile.id);
        if (!isActive) {
          throw new Error(
            "Cannot accept session: You no longer have an active care connection with this clinician."
          );
        }

        const conflictMsg = await checkForSessionConflict(
          session.slp_id,
          profile.id,
          session.scheduled_start,
          session.scheduled_end,
          session.id
        );
        if (conflictMsg) {
          throw new Error(conflictMsg);
        }
      }

      let updateQuery = (supabase.from("live_sessions") as any)
        .update({
          status: newStatus,
          updated_at: new Date().toISOString()
        })
        .eq("id", session.id)
        .eq("patient_id", profile.id);

      if (newStatus === "confirmed" || newStatus === "rejected") {
        updateQuery = updateQuery.eq("status", "pending");
      }

      const { data: updatedRow, error: err } = await updateQuery
        .select("id, status")
        .maybeSingle();

      if (err) throw err;
      if (!updatedRow) {
        throw new Error(
          "This session request could not be updated because it was already processed or cancelled."
        );
      }

      // Immediately sync sidebar & Sessions tab badges in the same tab
      if (newStatus === "confirmed" || newStatus === "rejected") {
        notifyIncomingRequestResolved();
      } else {
        void refreshPendingIncomingRequests();
      }

      // Resolve SLP auth user ID and send notification linked via live_session_id
      let slpAuthUserId: string | null = (session as any).slp?.user_id || null;
      if (!slpAuthUserId && session.slp_id) {
        const { data: slpRec } = await (supabase.from("slps") as any)
          .select("user_id")
          .eq("id", session.slp_id)
          .maybeSingle();
        slpAuthUserId = slpRec?.user_id || null;
      }

      const dateStr = new Date(session.scheduled_start).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric"
      });
      const timeStr = new Date(session.scheduled_start).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit"
      });

      if (slpAuthUserId) {
        const notifTitle =
          newStatus === "confirmed"
            ? "Live Session Request Accepted"
            : newStatus === "rejected"
            ? "Live Session Request Declined"
            : "Live Session Cancelled";

        const notifMessage =
          newStatus === "confirmed"
            ? `${profile?.full_name || "Patient"} accepted your live session request for ${dateStr} at ${timeStr}.`
            : newStatus === "rejected"
            ? `${profile?.full_name || "Patient"} declined your live session request for ${dateStr} at ${timeStr}. The time slot has been released.`
            : `${profile?.full_name || "Patient"} cancelled the live session for ${dateStr} at ${timeStr}.`;

        const notifRes = await sendLiveSessionNotification({
          recipientUserId: slpAuthUserId,
          liveSessionId: session.id,
          type:
            newStatus === "confirmed"
              ? "live_session_accepted"
              : newStatus === "rejected"
              ? "live_session_rejected"
              : "live_session_cancelled",
          title: notifTitle,
          message: notifMessage
        });

        if (!notifRes.ok) {
          console.error("Session updated, but SLP notification failed:", notifRes.error);
        }
      }

      setCancelModalSession(null);
      setRealtimeAlert(null);
      setFeedback({
        type: newStatus === "cancelled" ? "info" : "success",
        message:
          newStatus === "confirmed"
            ? `Accepted live session with ${(session as any).slp?.full_name || "your clinician"} for ${dateStr} at ${timeStr}.`
            : newStatus === "rejected"
            ? `Declined live session request for ${dateStr} at ${timeStr}. The time slot has been released.`
            : "Live session cancelled and your clinician has been notified."
      });

      await fetchUserLiveSessions({ silent: true });
    } catch (err: any) {
      console.error("Status update error:", err);
      setFeedback({
        type: "error",
        message: err.message || "Failed to update appointment status."
      });
    } finally {
      setBusySessionId(null);
    }
  };

  const upcomingConfirmedSessions = sessions.filter(
    (s) => s.status === "confirmed" && new Date(s.scheduled_end) > new Date()
  );

  // Prioritize incoming SLP-initiated requests ahead of patient's outgoing requests
  const incomingSlpRequests = sessions.filter(
    (s) => s.status === "pending" && s.requested_by === "slp"
  );
  const outgoingPatientRequests = sessions.filter(
    (s) => s.status === "pending" && s.requested_by === "patient"
  );
  const pendingRequests = [...incomingSlpRequests, ...outgoingPatientRequests];

  const pastSessions = sessions
    .filter(
      (s) =>
        s.status === "completed" ||
        s.status === "cancelled" ||
        s.status === "rejected" ||
        (s.status === "confirmed" && new Date(s.scheduled_end) <= new Date())
    )
    .sort(
      (a, b) =>
        new Date(b.scheduled_start).getTime() - new Date(a.scheduled_start).getTime()
    );

  useEffect(() => {
    async function checkPastReviews() {
      const completedList = pastSessions.filter((s) => s.status === "completed");
      if (completedList.length === 0) return;

      const map: Record<string, boolean> = {};
      for (const s of completedList) {
        const rev = await reviewService.getReviewForSession(s.id);
        if (rev) map[s.id] = true;
      }
      setReviewedSessionIds(map);
    }

    if (pastSessions.length > 0) {
      checkPastReviews();
    }
  }, [pastSessions.length]);

  const formatDateTimeStr = (isoStr: string) => {
    try {
      const d = new Date(isoStr);
      return d.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
      });
    } catch {
      return isoStr;
    }
  };

  const getStatusBadge = (session: LiveSession) => {
    switch (session.status) {
      case "confirmed":
        return <Badge className="bg-emerald-100 text-emerald-800 border-emerald-200">Confirmed</Badge>;
      case "pending":
        if (session.requested_by === "patient") {
          return <Badge className="bg-amber-100 text-amber-800 border-amber-200">Requested by you</Badge>;
        }
        return (
          <Badge className="bg-indigo-100 text-indigo-800 border-indigo-200">
            SLP Request · Action Required
          </Badge>
        );
      case "completed":
        return <Badge className="bg-indigo-100 text-indigo-800 border-indigo-200">Completed</Badge>;
      case "rejected":
        return <Badge className="bg-rose-100 text-rose-800 border-rose-200">Declined</Badge>;
      case "cancelled":
        return <Badge className="bg-slate-100 text-slate-700 border-slate-200">Cancelled</Badge>;
      default:
        return <Badge className="bg-slate-100 text-slate-700">{session.status}</Badge>;
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Header Bar & Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        {/* Navigation Tabs */}
        <div className="flex items-center gap-2 p-1 bg-slate-100 rounded-xl border border-slate-200/80">
          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setActiveTab("upcoming");
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
              activeTab === "upcoming"
                ? "bg-white text-indigo-600 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span className="flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5" />
              Upcoming ({upcomingConfirmedSessions.length})
            </span>
          </button>

          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setActiveTab("requests");
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer relative ${
              activeTab === "requests"
                ? "bg-white text-indigo-600 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span className="flex items-center gap-1.5">
              <Inbox className="h-3.5 w-3.5" />
              Requests ({pendingRequests.length})
              {incomingSlpRequests.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-amber-500 text-white">
                  {incomingSlpRequests.length}
                </span>
              )}
            </span>
          </button>

          <button
            onClick={() => {
              userSelectedTabRef.current = true;
              setActiveTab("past");
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
              activeTab === "past"
                ? "bg-white text-indigo-600 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <span className="flex items-center gap-1.5">
              <History className="h-3.5 w-3.5" />
              Past Sessions ({pastSessions.length})
            </span>
          </button>
        </div>

        {/* Book Live Session Button */}
        <Button
          onClick={() => setIsBookModalOpen(true)}
          className="bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer font-medium text-xs h-9 px-4"
          id="patient-book-session-btn"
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
            {activeTab !== "requests" && incomingSlpRequests.length > 0 && (
              <Button
                size="sm"
                onClick={() => {
                  userSelectedTabRef.current = true;
                  setActiveTab("requests");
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

      {/* Prominent Incoming SLP Requests Callout when viewing another tab */}
      {incomingSlpRequests.length > 0 && activeTab !== "requests" && (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="h-4 w-4 text-amber-600 shrink-0" />
            <span>
              You have <strong>{incomingSlpRequests.length}</strong> live session{" "}
              {incomingSlpRequests.length === 1 ? "request" : "requests"} from your clinician awaiting your response.
            </span>
          </div>
          <Button
            size="sm"
            onClick={() => {
              userSelectedTabRef.current = true;
              setActiveTab("requests");
            }}
            className="bg-amber-600 hover:bg-amber-700 text-white text-xs h-7 px-3 shrink-0 cursor-pointer"
          >
            View Requests ({incomingSlpRequests.length})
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

      {/* 1. UPCOMING TAB */}
      {activeTab === "upcoming" && (
        <Card className="border-slate-200 shadow-xs">
          <CardHeader className="pb-3 border-b border-slate-100">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Video className="h-5 w-5 text-indigo-600" />
                  Confirmed Live Video Appointments
                </CardTitle>
                <CardDescription className="text-xs text-slate-500 mt-0.5">
                  Scheduled real-time therapy sessions with your speech clinician
                </CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => fetchUserLiveSessions()}
                className="text-slate-500 hover:text-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            {loading ? (
              <div className="p-8 text-center">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent mx-auto" />
              </div>
            ) : upcomingConfirmedSessions.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <div className="h-12 w-12 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mx-auto">
                  <Video className="h-6 w-6" />
                </div>
                <p className="text-sm font-semibold text-slate-800">No confirmed upcoming sessions</p>
                <p className="text-xs text-slate-500 max-w-sm mx-auto">
                  You have no active confirmed video calls. Request a new session with your clinician or view pending requests.
                </p>
                <Button
                  onClick={() => setIsBookModalOpen(true)}
                  size="sm"
                  className="bg-indigo-600 text-white hover:bg-indigo-700 mt-2 text-xs"
                >
                  Request Live Session
                </Button>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {upcomingConfirmedSessions.map((session) => {
                  const isHighlighted = highlightSessionId === session.id;
                  return (
                    <div
                      key={session.id}
                      className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-colors ${
                        isHighlighted
                          ? "bg-indigo-50/50 ring-2 ring-inset ring-indigo-400"
                          : "hover:bg-slate-50/80"
                      }`}
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <Avatar
                          src={(session as any).slp?.profile_image || (session as any).slp?.avatar_url}
                          name={(session as any).slp?.full_name || "Clinician"}
                          size="md"
                        />
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-slate-900 text-sm">
                              {(session as any).slp?.full_name || "Speech Clinician"}
                            </span>
                            {getStatusBadge(session)}
                            <span className="text-xs text-slate-500 font-medium">
                              ({session.duration} mins)
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs text-indigo-700 font-semibold">
                            <Calendar className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                            <span>{formatDateTimeStr(session.scheduled_start)}</span>
                          </div>
                          {session.purpose && (
                            <p className="text-xs text-slate-500 truncate">
                              Purpose: {session.purpose}
                            </p>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busySessionId === session.id}
                          onClick={() => setCancelModalSession(session)}
                          className="text-slate-500 hover:text-rose-600 text-xs h-8 px-2.5 cursor-pointer"
                        >
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => setSelectedCallSession(session)}
                          className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-8 px-3.5 shadow-xs cursor-pointer"
                        >
                          <Video className="h-3.5 w-3.5 mr-1.5" />
                          Join Video Call
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 2. REQUESTS TAB */}
      {activeTab === "requests" && (
        <Card className="border-slate-200 shadow-xs">
          <CardHeader className="pb-3 border-b border-slate-100">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Inbox className="h-5 w-5 text-indigo-600" />
                  Pending Session Requests
                </CardTitle>
                <CardDescription className="text-xs text-slate-500 mt-0.5">
                  Live session invitations sent by your Speech-Language Pathologist or requested by you
                </CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => fetchUserLiveSessions()}
                className="text-slate-500 hover:text-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            {loading ? (
              <div className="p-8 text-center">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent mx-auto" />
              </div>
            ) : pendingRequests.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <div className="h-12 w-12 rounded-2xl bg-amber-50 border border-amber-100 flex items-center justify-center text-amber-600 mx-auto">
                  <Inbox className="h-6 w-6" />
                </div>
                <p className="text-sm font-semibold text-slate-800">No pending session requests</p>
                <p className="text-xs text-slate-500 max-w-sm mx-auto">
                  When you or your clinician submit a live session request, it will appear here awaiting confirmation.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {pendingRequests.map((session) => {
                  const isSlpRequest = session.requested_by === "slp";
                  const isHighlighted = highlightSessionId === session.id;
                  const isBusy = busySessionId === session.id;
                  const endTimeStr = new Date(session.scheduled_end).toLocaleTimeString("en-US", {
                    hour: "numeric",
                    minute: "2-digit"
                  });

                  return (
                    <div
                      key={session.id}
                      className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-colors ${
                        isHighlighted
                          ? "bg-indigo-50/50 ring-2 ring-inset ring-indigo-400"
                          : isSlpRequest
                          ? "bg-amber-50/20 hover:bg-amber-50/40"
                          : "hover:bg-slate-50/80"
                      }`}
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <Avatar
                          src={(session as any).slp?.profile_image || (session as any).slp?.avatar_url}
                          name={(session as any).slp?.full_name || "Clinician"}
                          size="md"
                        />
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-slate-900 text-sm">
                              {(session as any).slp?.full_name || "Speech Clinician"}
                            </span>
                            {getStatusBadge(session)}
                            <span className="text-xs text-slate-500 font-medium">
                              ({session.duration} mins)
                            </span>
                          </div>
                          <div className="flex items-center gap-3 text-xs text-indigo-700 font-semibold flex-wrap">
                            <span className="flex items-center gap-1.5">
                              <Calendar className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                              {formatDateTimeStr(session.scheduled_start)}
                            </span>
                            <span className="flex items-center gap-1 text-slate-500 font-medium">
                              <Clock className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                              Ends {endTimeStr}
                            </span>
                          </div>
                          {session.purpose && (
                            <p className="text-xs text-slate-600 italic truncate">
                              Purpose: "{session.purpose}"
                            </p>
                          )}
                          <p className="text-[11px] text-slate-400 font-medium">
                            {session.requested_by === "patient"
                              ? "Requested by you · Awaiting SLP confirmation"
                              : "Requested by your clinician · Please accept or reject"}
                          </p>
                        </div>
                      </div>

                      {/* Actions: Patient can ONLY Accept/Reject SLP-initiated requests */}
                      <div className="flex items-center gap-2 shrink-0">
                        {isSlpRequest ? (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => handleUpdateStatus(session, "rejected")}
                              className="text-rose-700 border-rose-200 hover:bg-rose-50 hover:text-rose-800 text-xs h-8 px-3 font-semibold cursor-pointer"
                            >
                              <XCircle className="h-3.5 w-3.5 mr-1.5" />
                              Reject
                            </Button>
                            <Button
                              size="sm"
                              disabled={isBusy}
                              onClick={() => handleUpdateStatus(session, "confirmed")}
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
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => setCancelModalSession(session)}
                            className="text-rose-600 border-rose-200 hover:bg-rose-50 text-xs h-8 px-3 cursor-pointer"
                          >
                            <Ban className="h-3.5 w-3.5 mr-1" />
                            Cancel Request
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 3. PAST SESSIONS TAB */}
      {activeTab === "past" && (
        <Card className="border-slate-200 shadow-xs">
          <CardHeader className="pb-3 border-b border-slate-100">
            <CardTitle className="text-sm font-semibold text-slate-800">Past Live Session History</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {pastSessions.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">No past live sessions record found.</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {pastSessions.map((session) => {
                  const isCompleted = session.status === "completed";
                  const isReviewed = reviewedSessionIds[session.id];
                  const isHighlighted = highlightSessionId === session.id;

                  return (
                    <div
                      key={session.id}
                      className={`p-4 flex items-center justify-between gap-4 ${
                        isHighlighted ? "bg-indigo-50/50 ring-2 ring-inset ring-indigo-400" : ""
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Avatar
                          src={(session as any).slp?.profile_image || (session as any).slp?.avatar_url}
                          name={(session as any).slp?.full_name || "Clinician"}
                          size="sm"
                        />
                        <div>
                          <p className="text-sm font-semibold text-slate-900">{(session as any).slp?.full_name}</p>
                          <p className="text-xs text-slate-500">{formatDateTimeStr(session.scheduled_start)}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        {getStatusBadge(session)}
                        <span className="text-xs font-mono text-slate-500">{session.duration} min</span>

                        {isCompleted && (
                          isReviewed ? (
                            <span className="text-xs font-medium text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-200 inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                              Rated
                            </span>
                          ) : (
                            <Button
                              size="sm"
                              onClick={() => setRateModalSession(session)}
                              className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs h-8 px-3 shadow-2xs font-semibold"
                            >
                              <Star className="w-3.5 h-3.5 mr-1 fill-amber-300 text-amber-300" />
                              Rate SLP
                            </Button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Rate SLP Modal */}
      {rateModalSession && (
        <RateSLPModal
          isOpen={!!rateModalSession}
          onClose={() => setRateModalSession(null)}
          slpId={rateModalSession.slp_id}
          slpName={(rateModalSession as any).slp?.full_name || "Speech Clinician"}
          slpTitle={(rateModalSession as any).slp?.professional_title || "Speech-Language Pathologist"}
          slpImage={(rateModalSession as any).slp?.profile_image || (rateModalSession as any).slp?.avatar_url}
          sessionId={rateModalSession.id}
          sessionTitle={`Live Session (${formatDateTimeStr(rateModalSession.scheduled_start)})`}
          onSuccess={() => {
            if (rateModalSession) {
              setReviewedSessionIds((prev) => ({ ...prev, [rateModalSession.id]: true }));
            }
          }}
        />
      )}

      {/* Patient Book Session Modal */}
      <PatientBookSessionModal
        isOpen={isBookModalOpen}
        onClose={() => setIsBookModalOpen(false)}
        onSuccess={() => {
          void refreshPendingIncomingRequests();
          fetchUserLiveSessions({ silent: true });
        }}
      />

      {/* Cancellation Modal */}
      {cancelModalSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-xl p-6 border border-slate-200 space-y-4">
            <h3 className="text-base font-bold text-slate-900">Cancel Live Session?</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Are you sure you want to cancel this live session request/appointment? This action will inform your clinician.
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busySessionId === cancelModalSession.id}
                onClick={() => setCancelModalSession(null)}
              >
                Keep Session
              </Button>
              <Button
                size="sm"
                disabled={busySessionId === cancelModalSession.id}
                onClick={() => handleUpdateStatus(cancelModalSession, "cancelled")}
                className="bg-red-600 hover:bg-red-700 text-white text-xs"
              >
                {busySessionId === cancelModalSession.id ? "Cancelling..." : "Confirm Cancellation"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Live Video Call Room Modal */}
      {selectedCallSession && (
        <LiveVideoCallModal
          isOpen={!!selectedCallSession}
          session={selectedCallSession}
          onClose={() => {
            setSelectedCallSession(null);
            fetchUserLiveSessions({ silent: true });
          }}
          userRole="patient"
        />
      )}
    </div>
  );
}

export default UserLiveSessionsSection;

