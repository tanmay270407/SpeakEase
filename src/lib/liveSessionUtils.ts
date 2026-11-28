import { supabase } from "./supabase";
import { SLPAvailability, LiveSession } from "../types/supabase";

export const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday"
];

export interface TimeSlot {
  startTimeStr: string; // e.g. "10:00 AM"
  endTimeStr: string;   // e.g. "10:30 AM"
  startISO: string;     // ISO 8601 string for DB
  endISO: string;       // ISO 8601 string for DB
}

export interface SlotWithAvailability extends TimeSlot {
  isAvailable: boolean;
  conflictStatus?: "pending" | "confirmed";
}

/**
 * Format string "HH:MM:SS" or "HH:MM" into "hh:mm AM/PM"
 */
export function formatTime24to12(timeStr: string): string {
  if (!timeStr) return "";
  const parts = timeStr.split(":");
  let hours = parseInt(parts[0], 10);
  const minutes = parts[1] || "00";
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  hours = hours ? hours : 12; // 0 becomes 12
  return `${hours}:${minutes.padStart(2, "0")} ${ampm}`;
}

/**
 * Convert Date object to "HH:MM:SS"
 */
export function formatTimeFromDate(d: Date): string {
  const hours = String(d.getHours()).padStart(2, "0");
  const mins = String(d.getMinutes()).padStart(2, "0");
  const secs = String(d.getSeconds()).padStart(2, "0");
  return `${hours}:${mins}:${secs}`;
}

/**
 * Convert Date object to local calendar date string "YYYY-MM-DD"
 */
export function getLocalDateString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Generate all future working-hour slots for a date, marking occupied slots as busy/unavailable
 * so both SLPs and patients can see available and busy time slots clearly.
 */
export function generateDaySlotsWithAvailability(
  dateStr: string, // "YYYY-MM-DD"
  durationMinutes: number, // 30, 45, 60
  availabilities: SLPAvailability[],
  existingSessions: LiveSession[]
): SlotWithAvailability[] {
  if (!dateStr) return [];

  const [year, month, day] = dateStr.split("-").map(Number);
  if (!year || !month || !day) return [];

  const targetDate = new Date(year, month - 1, day);
  const dayOfWeek = targetDate.getDay();

  const dayAvailabilities = availabilities.filter(
    (a) => a.day_of_week === dayOfWeek && a.is_available
  );

  if (dayAvailabilities.length === 0) return [];

  const now = new Date();
  const minStartAllowed = new Date(now.getTime() + 2 * 60 * 1000);
  const slots: SlotWithAvailability[] = [];
  const seenStarts = new Set<string>();

  for (const avail of dayAvailabilities) {
    if (!avail.start_time || !avail.end_time) continue;

    const [startH, startM] = avail.start_time.split(":").map(Number);
    const [endH, endM] = avail.end_time.split(":").map(Number);

    const windowStart = new Date(year, month - 1, day, startH, startM, 0, 0);
    const windowEnd = new Date(year, month - 1, day, endH, endM, 0, 0);

    if (windowEnd <= windowStart) continue;

    const stepMs = 30 * 60 * 1000;
    const durationMs = durationMinutes * 60 * 1000;
    let currentStartMs = windowStart.getTime();

    while (currentStartMs + durationMs <= windowEnd.getTime()) {
      const slotStart = new Date(currentStartMs);
      const slotEnd = new Date(currentStartMs + durationMs);
      const startISO = slotStart.toISOString();

      if (slotStart >= minStartAllowed && !seenStarts.has(startISO)) {
        seenStarts.add(startISO);

        const conflictingSession = existingSessions.find((session) => {
          if (
            session.status === "cancelled" ||
            session.status === "rejected" ||
            session.status === "completed"
          ) {
            return false;
          }
          const sessStart = new Date(session.scheduled_start).getTime();
          const sessEnd = new Date(session.scheduled_end).getTime();
          return slotStart.getTime() < sessEnd && slotEnd.getTime() > sessStart;
        });

        slots.push({
          startTimeStr: formatTime24to12(formatTimeFromDate(slotStart)),
          endTimeStr: formatTime24to12(formatTimeFromDate(slotEnd)),
          startISO,
          endISO: slotEnd.toISOString(),
          isAvailable: !conflictingSession,
          conflictStatus:
            conflictingSession?.status === "confirmed" || conflictingSession?.status === "pending"
              ? conflictingSession.status
              : undefined
        });
      }

      currentStartMs += stepMs;
    }
  }

  return slots.sort(
    (a, b) => new Date(a.startISO).getTime() - new Date(b.startISO).getTime()
  );
}

/**
 * Generate discrete available time slots from SLP weekly availability & existing booked sessions.
 */
export function generateAvailableSlots(
  dateStr: string, // "YYYY-MM-DD"
  durationMinutes: number, // 30, 45, 60
  availabilities: SLPAvailability[],
  existingSessions: LiveSession[]
): TimeSlot[] {
  return generateDaySlotsWithAvailability(
    dateStr,
    durationMinutes,
    availabilities,
    existingSessions
  )
    .filter((s) => s.isAvailable)
    .map(({ startTimeStr, endTimeStr, startISO, endISO }) => ({
      startTimeStr,
      endTimeStr,
      startISO,
      endISO
    }));
}

/**
 * Calculate dynamic default custom appointment start time.
 * Adds 10 minutes to current local time and rounds up to the next full minute
 * if seconds/milliseconds are non-zero, ensuring at least 10 minutes of lead time.
 * Correctly accounts for midnight rollover by advancing the date.
 */
export function calculateDynamicDefaultCustomStartTime(baseDate: Date = new Date()): {
  dateStr: string; // "YYYY-MM-DD"
  time24Str: string; // "HH:mm" (24-hour format for <input type="time">)
  time12Str: string; // e.g. "12:54 PM"
  fullDate: Date;
  didCrossMidnight: boolean;
} {
  const now = new Date(baseDate);
  const hasSubMinute = now.getSeconds() > 0 || now.getMilliseconds() > 0;

  // Clone date and add 10 minutes
  const target = new Date(now.getTime() + 10 * 60 * 1000);

  if (hasSubMinute) {
    target.setSeconds(0, 0);
    target.setMinutes(target.getMinutes() + 1);
  } else {
    target.setSeconds(0, 0);
  }

  // Check if midnight was crossed relative to baseDate local day
  const didCrossMidnight =
    target.getFullYear() !== now.getFullYear() ||
    target.getMonth() !== now.getMonth() ||
    target.getDate() !== now.getDate();

  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, "0");
  const day = String(target.getDate()).padStart(2, "0");
  const dateStr = `${year}-${month}-${day}`;

  const hours = String(target.getHours()).padStart(2, "0");
  const minutes = String(target.getMinutes()).padStart(2, "0");
  const time24Str = `${hours}:${minutes}`;

  const time12Str = formatTime24to12(time24Str);

  return {
    dateStr,
    time24Str,
    time12Str,
    fullDate: target,
    didCrossMidnight,
  };
}

/**
 * Create a TimeSlot object for a custom start time (e.g. "11:40") and duration
 */
export function createCustomTimeSlot(
  dateStr: string, // "YYYY-MM-DD"
  time24Str: string, // "11:40"
  durationMinutes: number // 30, 45, 60
): TimeSlot | null {
  if (!dateStr || !time24Str) return null;

  const [year, month, day] = dateStr.split("-").map(Number);
  const timeParts = time24Str.split(":").map(Number);
  if (timeParts.length < 2) return null;

  const hours = timeParts[0];
  const minutes = timeParts[1];

  if (isNaN(year) || isNaN(month) || isNaN(day) || isNaN(hours) || isNaN(minutes)) {
    return null;
  }

  const slotStart = new Date(year, month - 1, day, hours, minutes, 0, 0);
  const durationMs = durationMinutes * 60 * 1000;
  const slotEnd = new Date(slotStart.getTime() + durationMs);

  return {
    startTimeStr: formatTime24to12(formatTimeFromDate(slotStart)),
    endTimeStr: formatTime24to12(formatTimeFromDate(slotEnd)),
    startISO: slotStart.toISOString(),
    endISO: slotEnd.toISOString()
  };
}

/**
 * Validate a custom time slot against SLP working hours, past time, and existing sessions.
 */
export function validateCustomTimeSlot(
  slot: TimeSlot | null,
  dateStr: string,
  availabilities: SLPAvailability[],
  existingSessions: LiveSession[],
  minLeadMinutes: number = 10
): { isValid: boolean; error: string | null } {
  if (!slot || !dateStr) {
    return { isValid: false, error: "Please enter a valid start time." };
  }

  const [year, month, day] = dateStr.split("-").map(Number);
  if (!year || !month || !day) {
    return { isValid: false, error: "Invalid date selected." };
  }

  const targetDate = new Date(year, month - 1, day);
  const dayOfWeek = targetDate.getDay();

  // 1. Check if clinician has working hours on this day
  const dayAvailabilities = availabilities.filter(
    (a) => a.day_of_week === dayOfWeek && a.is_available
  );

  if (dayAvailabilities.length === 0) {
    return {
      isValid: false,
      error: `Clinician is not available on ${DAY_NAMES[dayOfWeek]}s.`
    };
  }

  const slotStart = new Date(slot.startISO);
  const slotEnd = new Date(slot.endISO);
  const now = new Date();

  // 2. Rule: Must satisfy minimum lead time (at least 10 minutes from now)
  // 45-second grace window to absorb minute-level precision in <input type="time">
  const minStartAllowed = new Date(now.getTime() + (minLeadMinutes * 60 - 45) * 1000);
  if (slotStart.getTime() < minStartAllowed.getTime()) {
    if (slotStart.getTime() <= now.getTime()) {
      return {
        isValid: false,
        error: "Selected time is in the past. Please select a future time."
      };
    }
    return {
      isValid: false,
      error: `Selected start time must be at least ${minLeadMinutes} minutes in the future.`
    };
  }

  // 3. Rule: Slot must fall within clinician availability window(s)
  let fitsInWorkingHours = false;
  let formattedWorkingHours = "";

  for (const avail of dayAvailabilities) {
    if (!avail.start_time || !avail.end_time) continue;

    const [startH, startM] = avail.start_time.split(":").map(Number);
    const [endH, endM] = avail.end_time.split(":").map(Number);

    const windowStart = new Date(year, month - 1, day, startH, startM, 0, 0);
    const windowEnd = new Date(year, month - 1, day, endH, endM, 0, 0);

    const start12 = formatTime24to12(avail.start_time);
    const end12 = formatTime24to12(avail.end_time);
    formattedWorkingHours = formattedWorkingHours
      ? `${formattedWorkingHours}, ${start12} – ${end12}`
      : `${start12} – ${end12}`;

    if (slotStart.getTime() >= windowStart.getTime() && slotEnd.getTime() <= windowEnd.getTime()) {
      fitsInWorkingHours = true;
      break;
    }
  }

  if (!fitsInWorkingHours) {
    return {
      isValid: false,
      error: `Selected time (${slot.startTimeStr} – ${slot.endTimeStr}) is outside clinician working hours (${formattedWorkingHours}).`
    };
  }

  // 4. Rule: No overlap with existing pending/confirmed sessions
  const conflict = existingSessions.find((session) => {
    if (session.status === "cancelled" || session.status === "rejected") {
      return false;
    }
    const sessStart = new Date(session.scheduled_start).getTime();
    const sessEnd = new Date(session.scheduled_end).getTime();

    // Overlap check
    return slotStart.getTime() < sessEnd && slotEnd.getTime() > sessStart;
  });

  if (conflict) {
    return {
      isValid: false,
      error: "Selected custom time conflicts with an existing appointment or pending request."
    };
  }

  return { isValid: true, error: null };
}

/**
 * Fetch patient active connection check
 */
export async function verifyActivePatientAssignment(
  slpId: string,
  patientId: string
): Promise<boolean> {
  const { data, error } = await (supabase.from("patient_assignments") as any)
    .select("id")
    .eq("slp_id", slpId)
    .eq("patient_id", patientId)
    .eq("status", "ACTIVE")
    .maybeSingle();

  if (error || !data) return false;
  return true;
}

/**
 * Generate a collision-resistant unique meeting ID for a live session.
 */
export function generateUniqueMeetingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `speakease-live-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `speakease-live-${ts}-${rand}`;
}

/**
 * Compute UTC ISO boundaries corresponding to a local calendar date "YYYY-MM-DD".
 * Prevents missing sessions near midnight UTC in non-UTC timezones.
 */
export function getLocalDayRangeISO(dateStr: string): { startISO: string; endISO: string } {
  const [year, month, day] = dateStr.split("-").map(Number);
  if (!year || !month || !day) {
    return {
      startISO: `${dateStr}T00:00:00.000Z`,
      endISO: `${dateStr}T23:59:59.999Z`
    };
  }
  const startLocal = new Date(year, month - 1, day, 0, 0, 0, 0);
  const endLocal = new Date(year, month - 1, day, 23, 59, 59, 999);
  return {
    startISO: startLocal.toISOString(),
    endISO: endLocal.toISOString()
  };
}

/**
 * Fetch busy sessions (pending/confirmed) for a specific local date for both SLP and patient.
 * Uses the privacy-preserving get_slp_busy_slots RPC so patients can see occupied clinician
 * slots without accessing other patients' private session details.
 */
export async function fetchBusySessionsForDate(
  slpId: string,
  patientId: string | null | undefined,
  dateStr: string
): Promise<LiveSession[]> {
  const { startISO, endISO } = getLocalDayRangeISO(dateStr);
  const mergedMap = new Map<string, LiveSession>();

  // 1. Fetch SLP busy slots via secure RPC (with graceful fallback to direct table query)
  try {
    const { data: rpcSlots, error: rpcErr } = await (supabase as any).rpc("get_slp_busy_slots", {
      p_slp_id: slpId,
      p_start: startISO,
      p_end: endISO
    });

    if (!rpcErr && Array.isArray(rpcSlots)) {
      for (const slot of rpcSlots) {
        mergedMap.set(slot.id, {
          id: slot.id,
          slp_id: slpId,
          patient_id: "",
          scheduled_start: slot.scheduled_start,
          scheduled_end: slot.scheduled_end,
          duration: 30,
          status: slot.status,
          requested_by: "patient"
        });
      }
    } else {
      const { data: directSlp } = await (supabase.from("live_sessions") as any)
        .select("id, slp_id, patient_id, scheduled_start, scheduled_end, duration, status, requested_by")
        .eq("slp_id", slpId)
        .in("status", ["pending", "confirmed"])
        .lt("scheduled_start", endISO)
        .gt("scheduled_end", startISO);

      for (const s of directSlp || []) {
        mergedMap.set(s.id, s);
      }
    }
  } catch (err) {
    console.warn("Error fetching SLP busy slots:", err);
  }

  // 2. Fetch patient's busy sessions for that day via privacy-safe RPC (with direct query fallback)
  if (patientId && patientId.trim() !== "") {
    try {
      const { data: patRpcSlots, error: patRpcErr } = await (supabase as any).rpc(
        "get_patient_busy_slots",
        {
          p_patient_id: patientId,
          p_start: startISO,
          p_end: endISO
        }
      );

      if (!patRpcErr && Array.isArray(patRpcSlots)) {
        for (const slot of patRpcSlots) {
          mergedMap.set(slot.id, {
            id: slot.id,
            slp_id: slpId,
            patient_id: patientId,
            scheduled_start: slot.scheduled_start,
            scheduled_end: slot.scheduled_end,
            duration: 30,
            status: slot.status,
            requested_by: "slp"
          });
        }
      } else {
        const { data: patSessions } = await (supabase.from("live_sessions") as any)
          .select("id, slp_id, patient_id, scheduled_start, scheduled_end, duration, status, requested_by")
          .eq("patient_id", patientId)
          .in("status", ["pending", "confirmed"])
          .lt("scheduled_start", endISO)
          .gt("scheduled_end", startISO);

        for (const s of patSessions || []) {
          mergedMap.set(s.id, s);
        }
      }
    } catch (err) {
      console.warn("Error fetching patient busy slots:", err);
    }
  }

  return Array.from(mergedMap.values());
}

/**
 * Send a live-session notification linked via notifications.live_session_id (NOT session_id,
 * which references practice sessions(id)). Never silently ignores insertion errors.
 */
export async function sendLiveSessionNotification(params: {
  recipientUserId: string;
  liveSessionId: string;
  type:
    | "live_session_request"
    | "live_session_accepted"
    | "live_session_rejected"
    | "live_session_cancelled"
    | "live_session_status";
  title: string;
  message: string;
}): Promise<{ ok: boolean; error?: string }> {
  const { recipientUserId, liveSessionId, type, title, message } = params;

  if (!recipientUserId || !recipientUserId.trim()) {
    const errMsg = "Missing recipient user ID for live session notification.";
    console.error("[LiveSessionNotification]", errMsg, params);
    return { ok: false, error: errMsg };
  }

  try {
    const { error } = await (supabase.from("notifications") as any).insert({
      user_id: recipientUserId,
      session_id: null,
      live_session_id: liveSessionId,
      type,
      title,
      message,
      is_read: false
    });

    if (error) {
      console.error("[LiveSessionNotification] Insert failed:", error.message, error);
      return { ok: false, error: error.message || "Notification delivery failed." };
    }

    return { ok: true };
  } catch (err: any) {
    console.error("[LiveSessionNotification] Unexpected exception:", err);
    return { ok: false, error: err?.message || "Notification delivery failed." };
  }
}

/**
 * Perform authoritative backend availability & conflict check before creating or confirming
 */
export async function checkForSessionConflict(
  slpId: string,
  patientId: string,
  startISO: string,
  endISO: string,
  excludeSessionId?: string
): Promise<string | null> {
  const start = new Date(startISO);
  const end = new Date(endISO);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
    return "Invalid session start or end time.";
  }

  const startIsoStr = start.toISOString();
  const endIsoStr = end.toISOString();

  // 1. Verify not in past and satisfies minimum 10-minute lead time (only for new bookings)
  if (!excludeSessionId) {
    const now = new Date();
    // 45-second grace window to absorb form filling, network and clock skew latency
    const minLeadTimeMs = (10 * 60 - 45) * 1000;
    if (start.getTime() < now.getTime() + minLeadTimeMs) {
      if (start.getTime() <= now.getTime()) {
        return "The requested session start time is in the past. Please select a future time.";
      }
      return "The requested session start time must be at least 10 minutes in the future.";
    }

    // 2. Authoritative Working Hours Check against slp_availability in database
    const dayOfWeek = start.getDay();
    const { data: availData, error: availErr } = await (supabase.from(
      "slp_availability"
    ) as any)
      .select("*")
      .eq("slp_id", slpId)
      .eq("day_of_week", dayOfWeek)
      .eq("is_available", true);

    if (availErr) {
      return "Failed to verify clinician working hours.";
    }

    if (!availData || availData.length === 0) {
      return `The clinician has no available working hours listed on ${DAY_NAMES[dayOfWeek]}s.`;
    }

    const year = start.getFullYear();
    const month = start.getMonth();
    const day = start.getDate();

    let isWithinWorkingHours = false;
    let availTimesFormatted = "";

    for (const avail of availData) {
      if (!avail.start_time || !avail.end_time) continue;
      const [sH, sM] = avail.start_time.split(":").map(Number);
      const [eH, eM] = avail.end_time.split(":").map(Number);

      const winStart = new Date(year, month, day, sH, sM, 0, 0);
      const winEnd = new Date(year, month, day, eH, eM, 0, 0);

      const s12 = formatTime24to12(avail.start_time);
      const e12 = formatTime24to12(avail.end_time);
      availTimesFormatted = availTimesFormatted ? `${availTimesFormatted}, ${s12} – ${e12}` : `${s12} – ${e12}`;

      if (start.getTime() >= winStart.getTime() && end.getTime() <= winEnd.getTime()) {
        isWithinWorkingHours = true;
        break;
      }
    }

    if (!isWithinWorkingHours) {
      return `The requested time falls outside clinician working hours for ${DAY_NAMES[dayOfWeek]} (${availTimesFormatted}).`;
    }
  }

  // 3. Authoritative Overlapping Conflict Query for SLP (uses privacy-safe RPC so cross-patient overlaps are caught)
  const { data: rpcConflicts, error: rpcErr } = await (supabase as any).rpc("get_slp_busy_slots", {
    p_slp_id: slpId,
    p_start: startIsoStr,
    p_end: endIsoStr
  });

  if (!rpcErr && Array.isArray(rpcConflicts)) {
    const filteredSlpConflicts = excludeSessionId
      ? rpcConflicts.filter((s: any) => s.id !== excludeSessionId)
      : rpcConflicts;
    if (filteredSlpConflicts.length > 0) {
      return "The clinician already has another live session scheduled or pending at this time.";
    }
  } else {
    let slpQuery = (supabase.from("live_sessions") as any)
      .select("id, scheduled_start, scheduled_end, status")
      .eq("slp_id", slpId)
      .in("status", ["pending", "confirmed"])
      .lt("scheduled_start", endIsoStr)
      .gt("scheduled_end", startIsoStr);

    if (excludeSessionId) {
      slpQuery = slpQuery.neq("id", excludeSessionId);
    }

    const { data: slpSessions, error: slpErr } = await slpQuery;
    if (slpErr) return "Failed to check clinician schedule conflict.";
    if (slpSessions && slpSessions.length > 0) {
      return "The clinician already has another live session scheduled or pending at this time.";
    }
  }

  // 4. Authoritative Overlapping Conflict Query for Patient (via privacy-safe RPC with fallback)
  const { data: patRpcConflicts, error: patRpcErr } = await (supabase as any).rpc(
    "get_patient_busy_slots",
    {
      p_patient_id: patientId,
      p_start: startIsoStr,
      p_end: endIsoStr
    }
  );

  if (!patRpcErr && Array.isArray(patRpcConflicts)) {
    const filteredPatConflicts = excludeSessionId
      ? patRpcConflicts.filter((s: any) => s.id !== excludeSessionId)
      : patRpcConflicts;
    if (filteredPatConflicts.length > 0) {
      return "The patient already has another live session scheduled or pending at this time.";
    }
  } else {
    let patQuery = (supabase.from("live_sessions") as any)
      .select("id, scheduled_start, scheduled_end, status")
      .eq("patient_id", patientId)
      .in("status", ["pending", "confirmed"])
      .lt("scheduled_start", endIsoStr)
      .gt("scheduled_end", startIsoStr);

    if (excludeSessionId) {
      patQuery = patQuery.neq("id", excludeSessionId);
    }

    const { data: patientSessions, error: patErr } = await patQuery;

    if (patErr) return "Failed to check patient schedule conflict.";
    if (patientSessions && patientSessions.length > 0) {
      return "The patient already has another live session scheduled or pending at this time.";
    }
  }

  return null;
}
