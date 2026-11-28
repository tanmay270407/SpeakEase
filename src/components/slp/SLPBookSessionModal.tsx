import { useState, useEffect, useRef } from "react";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { SLPAvailability, LiveSession } from "../../types/supabase";
import {
  generateDaySlotsWithAvailability,
  verifyActivePatientAssignment,
  checkForSessionConflict,
  createCustomTimeSlot,
  validateCustomTimeSlot,
  calculateDynamicDefaultCustomStartTime,
  getLocalDateString,
  generateUniqueMeetingId,
  fetchBusySessionsForDate,
  sendLiveSessionNotification,
  TimeSlot,
  SlotWithAvailability,
  DAY_NAMES
} from "../../lib/liveSessionUtils";
import { Button } from "../ui/Button";
import { Avatar } from "../Avatar";
import {
  Calendar as CalendarIcon,
  Clock,
  X,
  AlertCircle,
  CheckCircle2,
  Send,
  Info,
  ArrowLeft
} from "lucide-react";

interface PatientOption {
  id: string; // Patient profile ID
  full_name: string;
  email: string;
  avatar_url?: string;
  connected_at?: string;
}

interface SLPBookSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  preselectedPatientId?: string | null;
  onSuccess?: () => void;
}

export function SLPBookSessionModal({
  isOpen,
  onClose,
  preselectedPatientId,
  onSuccess
}: SLPBookSessionModalProps) {
  const { profile } = useAuth();
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [showConfirmation, setShowConfirmation] = useState(false);

  // Clinician & Assigned Patients state
  const [slpInfo, setSlpInfo] = useState<{ id: string; full_name: string } | null>(null);
  const [assignedPatients, setAssignedPatients] = useState<PatientOption[]>([]);
  const [selectedPatientId, setSelectedPatientId] = useState<string>("");

  // Booking details state
  const [selectedDate, setSelectedDate] = useState<string>(() => {
    return calculateDynamicDefaultCustomStartTime().dateStr;
  });
  const [duration, setDuration] = useState<number>(30);
  const [purpose, setPurpose] = useState<string>("");

  // Availability & Slots state
  const [availabilities, setAvailabilities] = useState<SLPAvailability[]>([]);
  const [existingSessions, setExistingSessions] = useState<LiveSession[]>([]);
  const [daySlots, setDaySlots] = useState<SlotWithAvailability[]>([]);
  const [selectedSlot, setSelectedSlot] = useState<TimeSlot | null>(null);

  // Custom Time Mode state
  const [timeSelectionMode, setTimeSelectionMode] = useState<"slots" | "custom">("slots");
  const [customStartTime, setCustomStartTime] = useState<string>(() => {
    return calculateDynamicDefaultCustomStartTime().time24Str;
  });
  const [customValidationError, setCustomValidationError] = useState<string | null>(null);

  const availableSlotCount = daySlots.filter((s) => s.isAvailable).length;
  const busySlotCount = daySlots.filter((s) => !s.isAvailable).length;

  // Handler to enter custom time mode with dynamically calculated +10m default
  const handleSelectCustomTimeMode = () => {
    setTimeSelectionMode("custom");
    setShowConfirmation(false);
    const dynamicStart = calculateDynamicDefaultCustomStartTime();
    setCustomStartTime(dynamicStart.time24Str);

    const todayLocal = getLocalDateString();
    if (selectedDate < dynamicStart.dateStr || (selectedDate <= todayLocal && dynamicStart.didCrossMidnight)) {
      setSelectedDate(dynamicStart.dateStr);
    }
  };

  // Reset confirmation/warning/past date when modal opens or closes
  useEffect(() => {
    if (!isOpen) {
      setShowConfirmation(false);
      setWarning(null);
      setError(null);
      return;
    }
    const dynamicStart = calculateDynamicDefaultCustomStartTime();
    const todayLocal = getLocalDateString();
    if (!selectedDate || selectedDate < todayLocal) {
      setSelectedDate(dynamicStart.dateStr);
    }
  }, [isOpen]);

  // Initialize Clinician and Assigned Patients
  useEffect(() => {
    if (!isOpen || !profile?.id) return;

    async function initData() {
      try {
        setLoading(true);
        setError(null);
        setWarning(null);
        setShowConfirmation(false);

        // 1. Get current SLP record
        const { data: slpData, error: slpErr } = await (supabase.from("slps") as any)
          .select("id, full_name")
          .eq("user_id", profile.id)
          .single();

        if (slpErr || !slpData) {
          throw new Error("Clinician account not found.");
        }
        setSlpInfo(slpData);

        // 2. Fetch ACTIVE patient assignments for this SLP
        const { data: assignments, error: assignErr } = await (supabase.from(
          "patient_assignments"
        ) as any)
          .select(`
            patient_id,
            status,
            assigned_at,
            profiles:patient_id ( id, full_name, email, avatar_url )
          `)
          .eq("slp_id", slpData.id)
          .eq("status", "ACTIVE");

        if (assignErr) throw assignErr;

        const patientMap = new Map<string, PatientOption>();
        for (const a of assignments || []) {
          const prof = Array.isArray(a.profiles) ? a.profiles[0] : a.profiles;
          if (prof?.id && !patientMap.has(prof.id)) {
            patientMap.set(prof.id, {
              id: prof.id,
              full_name: prof.full_name || prof.email || "Assigned Patient",
              email: prof.email || "",
              avatar_url: prof.avatar_url,
              connected_at: a.assigned_at
            });
          }
        }
        const patientList = Array.from(patientMap.values());
        setAssignedPatients(patientList);

        if (preselectedPatientId && patientList.some((p) => p.id === preselectedPatientId)) {
          setSelectedPatientId(preselectedPatientId);
        } else if (patientList.length > 0) {
          setSelectedPatientId(patientList[0].id);
        } else {
          setSelectedPatientId("");
        }

        // 3. Fetch SLP's weekly availability records
        const { data: availData, error: availErr } = await (supabase.from(
          "slp_availability"
        ) as any)
          .select("*")
          .eq("slp_id", slpData.id);

        if (availErr) throw availErr;
        setAvailabilities(availData || []);
      } catch (err: any) {
        console.error("Error loading booking modal data:", err);
        setError(err.message || "Failed to initialize booking session.");
      } finally {
        setLoading(false);
      }
    }

    initData();
  }, [isOpen, profile?.id, preselectedPatientId]);

  // Load existing sessions for selected date to compute conflicts (using local day bounds)
  useEffect(() => {
    if (!isOpen || !slpInfo?.id || !selectedDate) return;

    let cancelled = false;
    async function loadDateSessions() {
      try {
        const busySessions = await fetchBusySessionsForDate(
          slpInfo.id,
          selectedPatientId || null,
          selectedDate
        );
        if (!cancelled) {
          setExistingSessions(busySessions);
        }
      } catch (err) {
        console.error("Error checking date sessions:", err);
      }
    }

    loadDateSessions();
    return () => {
      cancelled = true;
    };
  }, [isOpen, slpInfo?.id, selectedDate, selectedPatientId]);

  // Recalculate available & busy slots whenever date, duration, availability, or existing sessions change
  useEffect(() => {
    if (!selectedDate || availabilities.length === 0) {
      setDaySlots([]);
      if (timeSelectionMode === "slots") setSelectedSlot(null);
      return;
    }

    const slots = generateDaySlotsWithAvailability(
      selectedDate,
      duration,
      availabilities,
      existingSessions
    );

    setDaySlots(slots);
    if (timeSelectionMode === "slots") setSelectedSlot(null);
  }, [selectedDate, duration, availabilities, existingSessions, timeSelectionMode]);

  // Custom time validation hook
  useEffect(() => {
    if (timeSelectionMode !== "custom") return;

    if (!customStartTime) {
      setCustomValidationError("Please enter a valid start time.");
      setSelectedSlot(null);
      return;
    }

    const customSlot = createCustomTimeSlot(selectedDate, customStartTime, duration);
    if (!customSlot) {
      setCustomValidationError("Invalid start time format.");
      setSelectedSlot(null);
      return;
    }

    const validation = validateCustomTimeSlot(
      customSlot,
      selectedDate,
      availabilities,
      existingSessions
    );

    if (validation.isValid) {
      setCustomValidationError(null);
      setSelectedSlot(customSlot);
    } else {
      setCustomValidationError(validation.error);
      setSelectedSlot(null);
    }
  }, [timeSelectionMode, customStartTime, selectedDate, duration, availabilities, existingSessions]);

  const handleReviewBeforeSend = () => {
    setError(null);
    if (!selectedPatientId) {
      setError("Please select a connected patient.");
      return;
    }
    if (![30, 45, 60].includes(duration)) {
      setError("Please select a valid session duration (30, 45, or 60 minutes).");
      return;
    }
    if (timeSelectionMode === "custom" && customValidationError) {
      setError(customValidationError);
      return;
    }
    if (!selectedSlot || !selectedSlot.startISO || !selectedSlot.endISO) {
      setError("Please select an available time slot or valid custom time.");
      return;
    }
    setShowConfirmation(true);
  };

  const handleSendBookingRequest = async () => {
    if (isSubmittingRef.current || submitting) return;
    if (!slpInfo?.id) return;
    if (!selectedPatientId) {
      setError("Please select a connected patient.");
      setShowConfirmation(false);
      return;
    }

    if (![30, 45, 60].includes(duration)) {
      setError("Please select a valid session duration (30, 45, or 60 minutes).");
      setShowConfirmation(false);
      return;
    }

    if (timeSelectionMode === "custom" && customValidationError) {
      setError(customValidationError);
      setShowConfirmation(false);
      return;
    }

    if (!selectedSlot) {
      setError("Please select an available time slot or valid custom time.");
      setShowConfirmation(false);
      return;
    }

    isSubmittingRef.current = true;
    try {
      setSubmitting(true);
      setError(null);
      setWarning(null);

      // Step 1: Verify active patient assignment relationship
      const isActiveAssignment = await verifyActivePatientAssignment(
        slpInfo.id,
        selectedPatientId
      );

      if (!isActiveAssignment) {
        throw new Error("Cannot book session: Patient is not actively connected to you.");
      }

      // Step 2: Authoritative overlapping session conflict check
      const conflictMsg = await checkForSessionConflict(
        slpInfo.id,
        selectedPatientId,
        selectedSlot.startISO,
        selectedSlot.endISO
      );

      if (conflictMsg) {
        throw new Error(conflictMsg);
      }

      // Step 3: Insert into live_sessions with status 'pending' and requested_by 'slp'
      const meetingId = generateUniqueMeetingId();

      const { data: newSession, error: insertErr } = await (supabase.from(
        "live_sessions"
      ) as any)
        .insert({
          slp_id: slpInfo.id,
          patient_id: selectedPatientId,
          scheduled_start: selectedSlot.startISO,
          scheduled_end: selectedSlot.endISO,
          duration: duration,
          status: "pending",
          requested_by: "slp",
          purpose: purpose.trim() || null,
          meeting_id: meetingId
        })
        .select()
        .single();

      if (insertErr || !newSession) {
        throw new Error(insertErr?.message || "Failed to create live session booking.");
      }

      // Step 4: Insert notification for the patient linked via live_session_id
      const formattedDateStr = new Date(selectedSlot.startISO).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric"
      });

      const notifMessage = `${slpInfo.full_name} requested a ${duration}-min live session for ${formattedDateStr} at ${selectedSlot.startTimeStr}.`;

      const notifRes = await sendLiveSessionNotification({
        recipientUserId: selectedPatientId,
        liveSessionId: newSession.id,
        type: "live_session_request",
        title: "New Live Session Request",
        message: notifMessage
      });

      setPurpose("");
      setSelectedSlot(null);
      setShowConfirmation(false);
      if (onSuccess) onSuccess();

      if (!notifRes.ok) {
        // Booking is already saved in live_sessions and visible via Realtime; do not retry booking insert
        console.error("SLP booking created, but patient notification failed:", notifRes.error);
        setWarning(
          "Your booking request was saved and sent to the patient's Pending Requests, though the alert notification could not be delivered."
        );
        setTimeout(() => {
          setWarning(null);
          onClose();
        }, 2200);
      } else {
        onClose();
      }
    } catch (err: any) {
      console.error("Booking failed:", err);
      setShowConfirmation(false);
      setError(err.message || "Failed to send booking request.");
    } finally {
      isSubmittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  const todayStr = getLocalDateString();
  const selectedPatientObj = assignedPatients.find((p) => p.id === selectedPatientId);

  const selectedDayName = selectedDate
    ? DAY_NAMES[new Date(selectedDate + "T00:00:00").getDay()]
    : "";

  const formattedConfirmDate = selectedDate
    ? new Date(selectedDate + "T00:00:00").toLocaleDateString("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
        year: "numeric"
      })
    : selectedDate;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150">
      <div className="relative w-full max-w-xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50/80 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-100">
              <CalendarIcon className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                {showConfirmation ? "Confirm Live Session Request" : "Book Session with Patient"}
              </h2>
              <p className="text-xs text-slate-500">
                {showConfirmation
                  ? "Review the details below before sending this invitation"
                  : "Send a live video session request to a connected patient"}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1">
          {error && (
            <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm flex items-start gap-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-red-600" />
              <span>{error}</span>
            </div>
          )}

          {warning && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-sm flex items-start gap-2.5">
              <Info className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
              <span>{warning}</span>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-12">
              <div className="h-8 w-8 animate-spin rounded-full border-3 border-indigo-600 border-t-transparent" />
            </div>
          ) : assignedPatients.length === 0 ? (
            <div className="p-6 text-center rounded-xl bg-amber-50/60 border border-amber-200/60 space-y-2">
              <Info className="h-8 w-8 text-amber-600 mx-auto" />
              <p className="text-sm font-semibold text-amber-900">No Active Patients Found</p>
              <p className="text-xs text-amber-700">
                You can only schedule live sessions with patients who have an active patient-clinician assignment.
              </p>
            </div>
          ) : showConfirmation && selectedPatientObj && selectedSlot ? (
            /* Confirmation Review Step */
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-indigo-50/60 border border-indigo-200 space-y-3">
                <div className="flex items-center gap-3 pb-3 border-b border-indigo-100">
                  <Avatar
                    src={selectedPatientObj.avatar_url}
                    name={selectedPatientObj.full_name}
                    size="md"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-slate-900 truncate">
                        {selectedPatientObj.full_name}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-800">
                        Active Patient
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 truncate">{selectedPatientObj.email}</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-2.5 rounded-lg bg-white border border-indigo-100">
                    <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold block">
                      Date
                    </span>
                    <span className="text-sm font-semibold text-slate-900 mt-0.5 block">
                      {formattedConfirmDate}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-lg bg-white border border-indigo-100">
                    <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold block">
                      Time & Duration
                    </span>
                    <span className="text-sm font-semibold text-slate-900 mt-0.5 block">
                      {selectedSlot.startTimeStr} – {selectedSlot.endTimeStr} ({duration} min)
                    </span>
                  </div>
                </div>

                {purpose.trim() && (
                  <div className="p-2.5 rounded-lg bg-white border border-indigo-100 text-xs">
                    <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold block">
                      Purpose / Message
                    </span>
                    <p className="text-slate-700 mt-0.5 italic">"{purpose.trim()}"</p>
                  </div>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 flex items-start gap-2">
                <Info className="h-4 w-4 text-indigo-600 shrink-0 mt-0.5" />
                <span>
                  This request will be created with status <strong>Pending</strong>. The patient will receive a real-time notification and can accept or decline the session.
                </span>
              </div>
            </div>
          ) : (
            <>
              {/* Patient Selector */}
              <div className="space-y-2">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Connected Patient
                </label>
                {!preselectedPatientId && (
                  <select
                    value={selectedPatientId}
                    onChange={(e) => {
                      setSelectedPatientId(e.target.value);
                      setSelectedSlot(null);
                    }}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 shadow-2xs focus:border-indigo-500 focus:outline-hidden"
                  >
                    {assignedPatients.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.full_name} ({p.email})
                      </option>
                    ))}
                  </select>
                )}

                {selectedPatientObj && (
                  <div className="flex items-center justify-between gap-3 p-3 rounded-xl border border-indigo-100 bg-indigo-50/40">
                    <div className="flex items-center gap-3 min-w-0">
                      <Avatar
                        src={selectedPatientObj.avatar_url}
                        name={selectedPatientObj.full_name}
                        size="sm"
                      />
                      <div className="flex flex-col min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900 truncate">
                            {selectedPatientObj.full_name}
                          </span>
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-800 shrink-0">
                            Active Connection
                          </span>
                        </div>
                        <span className="text-xs text-slate-500 truncate">
                          {selectedPatientObj.email}
                          {selectedPatientObj.connected_at
                            ? ` · Connected ${new Date(selectedPatientObj.connected_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                            : ""}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Date & Duration Row */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Date Picker */}
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Date ({selectedDayName})
                  </label>
                  <input
                    type="date"
                    min={todayStr}
                    value={selectedDate}
                    onChange={(e) => setSelectedDate(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 shadow-2xs focus:border-indigo-500 focus:outline-hidden"
                  />
                </div>

                {/* Duration Picker */}
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Duration
                  </label>
                  <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200">
                    {[30, 45, 60].map((dur) => (
                      <button
                        key={dur}
                        type="button"
                        onClick={() => setDuration(dur)}
                        className={`py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                          duration === dur
                            ? "bg-white text-indigo-700 shadow-xs"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        {dur} min
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Time Selection Mode Toggle & Options */}
              <div className="space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Time Selection
                  </label>
                  <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setTimeSelectionMode("slots");
                        setSelectedSlot(null);
                      }}
                      className={`px-3 py-1 font-semibold rounded-lg transition-all cursor-pointer ${
                        timeSelectionMode === "slots"
                          ? "bg-white text-indigo-700 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      Available Slots ({availableSlotCount})
                    </button>
                    <button
                      type="button"
                      onClick={handleSelectCustomTimeMode}
                      className={`px-3 py-1 font-semibold rounded-lg transition-all cursor-pointer ${
                        timeSelectionMode === "custom"
                          ? "bg-white text-indigo-700 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      Choose Custom Time
                    </button>
                  </div>
                </div>

                {timeSelectionMode === "slots" ? (
                  /* Standard Available + Busy Slots Grid */
                  availabilities.length === 0 ? (
                    <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs text-slate-500 space-y-1">
                      <p className="font-medium text-slate-700">No availability configured</p>
                      <p>Please configure your weekly working schedule in "My Availability" first.</p>
                    </div>
                  ) : daySlots.length === 0 ? (
                    <div className="p-4 rounded-xl bg-amber-50/50 border border-amber-200/60 text-center text-xs text-amber-800 space-y-1">
                      <p className="font-semibold text-amber-900">No slots on {selectedDayName}</p>
                      <p>There are no working hours or future slots remaining for this date.</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {busySlotCount > 0 && (
                        <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                          <span>
                            {availableSlotCount} available · {busySlotCount} unavailable/busy
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="h-2 w-2 rounded-full bg-slate-300 inline-block" />
                            Busy slots cannot be double-booked
                          </span>
                        </div>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-48 overflow-y-auto p-1.5 border rounded-xl border-slate-200 bg-slate-50/50">
                        {daySlots.map((slot) => {
                          const isSelected = selectedSlot?.startISO === slot.startISO;
                          if (!slot.isAvailable) {
                            return (
                              <button
                                key={slot.startISO}
                                type="button"
                                disabled
                                title="This time slot overlaps an existing pending or confirmed session"
                                className="p-2 rounded-xl border border-slate-200 bg-slate-100/90 text-slate-400 text-xs font-medium text-center cursor-not-allowed flex flex-col items-center justify-center gap-0.5"
                              >
                                <span className="line-through">
                                  {slot.startTimeStr} – {slot.endTimeStr}
                                </span>
                                <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                                  {slot.conflictStatus === "pending" ? "Pending" : "Busy"}
                                </span>
                              </button>
                            );
                          }

                          return (
                            <button
                              key={slot.startISO}
                              type="button"
                              onClick={() => setSelectedSlot(slot)}
                              className={`p-2.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer text-center ${
                                isSelected
                                  ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                                  : "bg-white text-slate-800 border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/30"
                              }`}
                            >
                              {slot.startTimeStr} – {slot.endTimeStr}
                            </button>
                          );
                        })}
                      </div>
                      {availableSlotCount === 0 && (
                        <p className="text-xs text-amber-700 font-medium px-1">
                          All working-hour slots on {selectedDayName} are currently busy. Try another date or a shorter duration.
                        </p>
                      )}
                    </div>
                  )
                ) : (
                  /* Custom Start Time Selection UI */
                  <div className="p-4 rounded-xl border border-indigo-100 bg-indigo-50/30 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
                          <Clock className="h-3.5 w-3.5 text-indigo-600" />
                          Exact Start Time
                        </label>
                        <input
                          type="time"
                          value={customStartTime}
                          onChange={(e) => setCustomStartTime(e.target.value)}
                          className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-900 shadow-2xs focus:border-indigo-500 focus:outline-hidden"
                        />
                      </div>

                      <div className="space-y-1">
                        <label className="text-xs font-medium text-slate-500">
                          Calculated End Time
                        </label>
                        <div className="px-3.5 py-2.5 rounded-xl bg-white border border-slate-200 text-sm font-semibold text-slate-800 flex items-center justify-between">
                          <span>
                            {createCustomTimeSlot(selectedDate, customStartTime, duration)?.endTimeStr || "--:--"}
                          </span>
                          <span className="text-xs font-normal text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-md">
                            +{duration} min
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Quick Picks */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] font-medium text-slate-500 mr-1">Quick Picks:</span>
                      <button
                        type="button"
                        onClick={handleSelectCustomTimeMode}
                        className="px-2 py-0.5 rounded-lg text-xs font-semibold bg-indigo-100 text-indigo-800 border border-indigo-200 hover:bg-indigo-200 transition-colors cursor-pointer"
                        title="Set start time to 10 minutes from right now"
                      >
                        ⚡ Now +10m
                      </button>
                      {["09:15", "10:40", "11:40", "13:20", "14:45", "16:15"].map((timeVal) => (
                        <button
                          key={timeVal}
                          type="button"
                          onClick={() => setCustomStartTime(timeVal)}
                          className={`px-2 py-0.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                            customStartTime === timeVal
                              ? "bg-indigo-600 text-white font-semibold"
                              : "bg-white text-slate-700 border border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/50"
                          }`}
                        >
                          {createCustomTimeSlot(selectedDate, timeVal, 30)?.startTimeStr || timeVal}
                        </button>
                      ))}
                    </div>

                    {/* Validation Status */}
                    {customValidationError ? (
                      <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-start gap-2">
                        <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-semibold">Custom Time Unavailable</p>
                          <p className="mt-0.5">{customValidationError}</p>
                        </div>
                      </div>
                    ) : selectedSlot ? (
                      <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between">
                        <div className="flex items-center gap-2 font-medium">
                          <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                          <span>Custom slot available: <strong>{selectedSlot.startTimeStr} – {selectedSlot.endTimeStr}</strong></span>
                        </div>
                        <span className="text-[11px] bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full font-semibold">
                          Validated
                        </span>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Purpose / Note */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Purpose / Message <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. Fluency evaluation, Weekly articulation check"
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value)}
                  maxLength={120}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-2xs focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/50 shrink-0">
          {showConfirmation ? (
            <>
              <Button
                variant="outline"
                onClick={() => setShowConfirmation(false)}
                disabled={submitting}
                className="cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4 mr-1.5" />
                Back to Edit
              </Button>
              <Button
                onClick={handleSendBookingRequest}
                disabled={submitting || !selectedSlot || !selectedPatientId}
                className="bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer"
              >
                {submitting ? (
                  <span className="flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    Sending Request...
                  </span>
                ) : (
                  <span className="flex items-center gap-2">
                    <Send className="h-4 w-4" />
                    Confirm & Send Request
                  </span>
                )}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={submitting}>
                Cancel
              </Button>
              <Button
                onClick={handleReviewBeforeSend}
                disabled={submitting || !selectedSlot || !selectedPatientId}
                className="bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <Send className="h-4 w-4" />
                  Review & Send Request
                </span>
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

