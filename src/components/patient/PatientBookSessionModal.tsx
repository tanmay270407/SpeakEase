import { useState, useEffect, useRef } from "react";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { SLPAvailability, LiveSession } from "../../types/supabase";
import { connectionService } from "../../services/connectionService";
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
import { Link } from "react-router-dom";
import {
  Calendar as CalendarIcon,
  Clock,
  User,
  X,
  AlertCircle,
  CheckCircle2,
  Send,
  Info,
  Search,
  Stethoscope,
  Sparkles
} from "lucide-react";

interface PatientBookSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export function PatientBookSessionModal({
  isOpen,
  onClose,
  onSuccess
}: PatientBookSessionModalProps) {
  const { profile } = useAuth();
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  // Active SLP state
  const [activeAssignment, setActiveAssignment] = useState<any | null>(null);
  const [slpInfo, setSlpInfo] = useState<any | null>(null);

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
  const availableSlotCount = daySlots.filter((s) => s.isAvailable).length;
  const busySlotCount = daySlots.filter((s) => !s.isAvailable).length;

  // Custom Time Mode state
  const [timeSelectionMode, setTimeSelectionMode] = useState<"slots" | "custom">("slots");
  const [customStartTime, setCustomStartTime] = useState<string>(() => {
    return calculateDynamicDefaultCustomStartTime().time24Str;
  });
  const [customValidationError, setCustomValidationError] = useState<string | null>(null);

  // Handler to enter custom time mode with dynamically calculated +10m default
  const handleSelectCustomTimeMode = () => {
    setTimeSelectionMode("custom");
    const dynamicStart = calculateDynamicDefaultCustomStartTime();
    setCustomStartTime(dynamicStart.time24Str);

    const todayLocal = getLocalDateString();
    // If default crosses midnight, or current selectedDate is today/past, advance date to next day
    if (selectedDate < dynamicStart.dateStr || (selectedDate <= todayLocal && dynamicStart.didCrossMidnight)) {
      setSelectedDate(dynamicStart.dateStr);
    }
  };

  // Reset/align date when modal is opened if previous date was in the past
  useEffect(() => {
    if (!isOpen) return;
    const dynamicStart = calculateDynamicDefaultCustomStartTime();
    const todayLocal = getLocalDateString();
    if (!selectedDate || selectedDate < todayLocal) {
      setSelectedDate(dynamicStart.dateStr);
    }
  }, [isOpen]);

  // 1. Fetch active assigned SLP & Availability
  useEffect(() => {
    if (!isOpen || !profile?.id) return;

    async function initData() {
      try {
        setLoading(true);
        setError(null);

        // Fetch active assignment for current patient
        const assignment = await connectionService.getPatientActiveSLP(profile.id);
        setActiveAssignment(assignment);

        if (!assignment || !assignment.slps) {
          setSlpInfo(null);
          return;
        }

        const slp = assignment.slps;
        setSlpInfo(slp);

        // Fetch SLP's weekly availability records
        const { data: availData, error: availErr } = await (supabase.from(
          "slp_availability"
        ) as any)
          .select("*")
          .eq("slp_id", slp.id);

        if (availErr) throw availErr;
        setAvailabilities(availData || []);
      } catch (err: any) {
        console.error("Error initializing patient booking modal:", err);
        setError(err.message || "Failed to load clinician availability.");
      } finally {
        setLoading(false);
      }
    }

    initData();
  }, [isOpen, profile?.id]);

  // 2. Fetch existing sessions for selected date to prevent conflicts (using local day range & privacy-safe busy slots RPC)
  useEffect(() => {
    if (!isOpen || !slpInfo?.id || !selectedDate || !profile?.id) return;

    let cancelled = false;
    async function loadDateSessions() {
      try {
        const busySessions = await fetchBusySessionsForDate(
          slpInfo.id,
          profile.id,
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
  }, [isOpen, slpInfo?.id, selectedDate, profile?.id]);

  // 3. Recalculate available & busy slots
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

  // 4. Handle Custom Time recalculation & validation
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

  const handleSendBookingRequest = async () => {
    // Prevent duplicate rapid submissions
    if (isSubmittingRef.current || submitting) return;
    if (!profile?.id) return;
    if (!slpInfo?.id) {
      setError("No active Speech-Language Pathologist connected.");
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

    isSubmittingRef.current = true;
    try {
      setSubmitting(true);
      setError(null);
      setWarning(null);

      // Step 1: Verify active assignment authorization (slpInfo.id = slps.id, profile.id = auth.uid())
      const isActiveAssignment = await verifyActivePatientAssignment(
        slpInfo.id,
        profile.id
      );

      if (!isActiveAssignment) {
        throw new Error("Cannot book session: You do not have an active care relationship with this SLP.");
      }

      // Step 2: Authoritative schedule & conflict check immediately before saving
      const conflictMsg = await checkForSessionConflict(
        slpInfo.id,
        profile.id,
        selectedSlot.startISO,
        selectedSlot.endISO
      );

      if (conflictMsg) {
        throw new Error(conflictMsg);
      }

      // Step 3: Insert into live_sessions (status: 'pending', requested_by: 'patient')
      const meetingId = generateUniqueMeetingId();

      const { data: newSession, error: insertErr } = await (supabase.from(
        "live_sessions"
      ) as any)
        .insert({
          slp_id: slpInfo.id,
          patient_id: profile.id,
          scheduled_start: selectedSlot.startISO,
          scheduled_end: selectedSlot.endISO,
          duration: duration,
          status: "pending",
          requested_by: "patient",
          purpose: purpose.trim() || null,
          meeting_id: meetingId
        })
        .select()
        .single();

      if (insertErr || !newSession) {
        throw new Error(insertErr?.message || "Failed to create session booking request.");
      }

      // Step 4: Notify assigned SLP using slps.user_id (auth user ID) & notifications.live_session_id
      let slpAuthUserId: string | null = slpInfo.user_id || null;
      if (!slpAuthUserId) {
        const { data: slpLookup } = await (supabase.from("slps") as any)
          .select("user_id")
          .eq("id", slpInfo.id)
          .maybeSingle();
        slpAuthUserId = slpLookup?.user_id || null;
      }

      let notificationFailed = false;
      if (slpAuthUserId) {
        const notifRes = await sendLiveSessionNotification({
          recipientUserId: slpAuthUserId,
          liveSessionId: newSession.id,
          type: "live_session_request",
          title: "New Live Session Request",
          message: "A patient has requested a live session. Please review and respond to the request."
        });

        if (!notifRes.ok) {
          notificationFailed = true;
          console.error("Booking created, but SLP notification insert failed:", notifRes.error);
        }
      } else {
        notificationFailed = true;
        console.error("Booking created, but assigned SLP user_id could not be resolved for slp_id:", slpInfo.id);
      }

      // Reset form state so duplicate submission cannot occur
      setPurpose("");
      setSelectedSlot(null);

      if (onSuccess) onSuccess();

      if (notificationFailed) {
        // Booking is already saved in live_sessions and visible via Realtime; do not retry booking insert
        setWarning("Your booking request was saved and sent to your SLP's Pending Requests, though the alert notification could not be delivered.");
        setTimeout(() => {
          setWarning(null);
          onClose();
        }, 2200);
      } else {
        onClose();
      }
    } catch (err: any) {
      console.error("Patient booking request failed:", err);
      setError(err.message || "Failed to send live session request.");
    } finally {
      isSubmittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  const todayStr = getLocalDateString();
  const selectedDayName = selectedDate
    ? DAY_NAMES[new Date(selectedDate + "T00:00:00").getDay()]
    : "";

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
              <h2 className="text-lg font-bold text-slate-900">Request Live Session</h2>
              <p className="text-xs text-slate-500">Book an appointment with your Speech-Language Pathologist</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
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
          ) : !slpInfo ? (
            <div className="p-8 text-center rounded-2xl bg-slate-50 border border-dashed border-slate-200 space-y-4">
              <div className="h-14 w-14 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mx-auto">
                <Stethoscope className="h-7 w-7" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-bold text-slate-900">No Active SLP Connected</h3>
                <p className="text-xs text-slate-500 max-w-sm mx-auto leading-relaxed">
                  You can only request live appointments with your assigned clinician. Connect with a Speech-Language Pathologist to start booking.
                </p>
              </div>
              <div className="pt-2">
                <Link to="/find-slps" onClick={onClose}>
                  <Button className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs h-9 px-4 font-semibold">
                    <Search className="h-3.5 w-3.5 mr-1.5" />
                    Find an SLP
                  </Button>
                </Link>
              </div>
            </div>
          ) : (
            <>
              {/* Clinician Card */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Target Clinician
                </label>
                <div className="flex items-center gap-3.5 p-3.5 rounded-xl border border-indigo-100 bg-indigo-50/40">
                  <Avatar
                    src={slpInfo.profile_image}
                    name={slpInfo.full_name}
                    size="md"
                  />
                  <div className="flex flex-col min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-slate-900 truncate">
                        {slpInfo.full_name}
                      </span>
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-800">
                        Active Care Connection
                      </span>
                    </div>
                    <span className="text-xs text-slate-500 truncate mt-0.5">
                      {slpInfo.professional_title || "Speech-Language Pathologist"} · {slpInfo.specialization || "Clinical Care"}
                    </span>
                  </div>
                </div>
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
                <div className="flex items-center justify-between">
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
                      <p className="font-medium text-slate-700">No working hours listed</p>
                      <p>Your clinician has not set active availability for this schedule yet.</p>
                    </div>
                  ) : daySlots.length === 0 ? (
                    <div className="p-4 rounded-xl bg-amber-50/50 border border-amber-200/60 text-center text-xs text-amber-800 space-y-1">
                      <p className="font-semibold text-amber-900">No slots on {selectedDayName}</p>
                      <p>No clinician working hours remain for this date. Try "Choose Custom Time" or pick another date.</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {busySlotCount > 0 && (
                        <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                          <span>
                            {availableSlotCount} available · {busySlotCount} unavailable/busy
                          </span>
                          <span>Busy slots cannot be booked</span>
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
                                title="This time slot is unavailable"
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
                          All working hours on {selectedDayName} are currently occupied. Try another date or a shorter duration.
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

                    {/* Preset buttons for convenience */}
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

                    {/* Custom Time Validation Status */}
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
                  Purpose / Notes <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. Discuss progress, review exercise feedback"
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
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          {slpInfo && (
            <Button
              onClick={handleSendBookingRequest}
              disabled={submitting || !selectedSlot}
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
                  Send Live Session Request
                </span>
              )}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export default PatientBookSessionModal;
