-- Migration 00005: Two-Way Live Session Booking Hardening
-- Extends Migration 00004 without altering existing tables or breaking existing records.
-- Enforces active assignment on confirmation, active assignment for SLP booking notifications,
-- and adds privacy-preserving patient busy-slot lookup for actively assigned SLPs.

-- 1. Harden live_sessions mutation trigger to also enforce active assignment on INSERT & pending->confirmed
CREATE OR REPLACE FUNCTION public.validate_live_session_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT := COALESCE(auth.role(), '');
  v_slp_user_id UUID;
  v_has_slp_conflict BOOLEAN := FALSE;
  v_has_patient_conflict BOOLEAN := FALSE;
  v_has_active_assignment BOOLEAN := FALSE;
  v_is_slp BOOLEAN := FALSE;
  v_is_patient BOOLEAN := FALSE;
BEGIN
  -- Basic structural validation
  IF NEW.scheduled_end <= NEW.scheduled_start THEN
    RAISE EXCEPTION 'Session end time must be after start time.';
  END IF;

  IF NEW.duration IS NULL OR NEW.duration < 15 OR NEW.duration > 180 THEN
    RAISE EXCEPTION 'Session duration must be between 15 and 180 minutes.';
  END IF;

  IF NEW.requested_by NOT IN ('patient', 'slp') THEN
    RAISE EXCEPTION 'Invalid requested_by value. Must be patient or slp.';
  END IF;

  IF NEW.meeting_id IS NULL OR btrim(NEW.meeting_id) = '' THEN
    NEW.meeting_id := 'speakease-live-' || replace(gen_random_uuid()::text, '-', '');
  END IF;

  SELECT user_id INTO v_slp_user_id FROM public.slps WHERE id = NEW.slp_id;
  IF v_slp_user_id IS NULL THEN
    RAISE EXCEPTION 'Target Speech-Language Pathologist record not found.';
  END IF;

  -- Verify active care assignment for new bookings or when accepting a pending request
  IF (TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status = 'confirmed'))
     AND v_role <> 'service_role' AND v_uid IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.patient_assignments pa
      WHERE pa.patient_id = NEW.patient_id
        AND pa.slp_id = NEW.slp_id
        AND pa.status = 'ACTIVE'
    ) INTO v_has_active_assignment;

    IF NOT v_has_active_assignment THEN
      RAISE EXCEPTION 'An active patient-clinician assignment is required to book or confirm this live session.';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Prevent tampering with immutable ownership columns
    IF NEW.patient_id <> OLD.patient_id OR NEW.slp_id <> OLD.slp_id OR NEW.requested_by <> OLD.requested_by THEN
      IF v_role <> 'service_role' AND v_uid IS NOT NULL THEN
        RAISE EXCEPTION 'Cannot modify session ownership or requester metadata.';
      END IF;
    END IF;

    -- Enforce role-based status transitions for authenticated users
    IF v_role <> 'service_role' AND v_uid IS NOT NULL AND NEW.status <> OLD.status THEN
      v_is_slp := (v_slp_user_id = v_uid);
      v_is_patient := (OLD.patient_id = v_uid);

      -- Disallow reopening terminal states
      IF OLD.status IN ('rejected', 'cancelled', 'completed') THEN
        RAISE EXCEPTION 'Cannot change status of a % live session.', OLD.status;
      END IF;

      -- Pending -> Confirmed or Rejected: ONLY the recipient (non-requester) may accept/reject
      IF OLD.status = 'pending' AND NEW.status IN ('confirmed', 'rejected') THEN
        IF OLD.requested_by = 'patient' AND NOT v_is_slp THEN
          RAISE EXCEPTION 'Only the assigned Speech-Language Pathologist can accept or reject a patient booking request.';
        END IF;

        IF OLD.requested_by = 'slp' AND NOT v_is_patient THEN
          RAISE EXCEPTION 'Only the assigned patient can accept or decline a clinician booking request.';
        END IF;
      END IF;

      -- Pending -> Completed is not allowed directly
      IF OLD.status = 'pending' AND NEW.status = 'completed' THEN
        RAISE EXCEPTION 'Cannot mark a pending live session as completed before confirmation.';
      END IF;
    END IF;
  END IF;

  -- Overlap protection for active booking statuses ('pending', 'confirmed')
  -- Rejected / cancelled / completed sessions automatically release their slots
  IF NEW.status IN ('pending', 'confirmed') THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.live_sessions ls
      WHERE ls.slp_id = NEW.slp_id
        AND ls.status IN ('pending', 'confirmed')
        AND ls.id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
        AND ls.scheduled_start < NEW.scheduled_end
        AND ls.scheduled_end > NEW.scheduled_start
    ) INTO v_has_slp_conflict;

    IF v_has_slp_conflict THEN
      RAISE EXCEPTION 'Selected time slot overlaps with an existing live session or pending request for this clinician.';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM public.live_sessions ls
      WHERE ls.patient_id = NEW.patient_id
        AND ls.status IN ('pending', 'confirmed')
        AND ls.id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
        AND ls.scheduled_start < NEW.scheduled_end
        AND ls.scheduled_end > NEW.scheduled_start
    ) INTO v_has_patient_conflict;

    IF v_has_patient_conflict THEN
      RAISE EXCEPTION 'Selected time slot overlaps with an existing live session or pending request for this patient.';
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

-- 2. Privacy-preserving RPC to fetch busy slots for a connected patient without exposing other clinicians' data
CREATE OR REPLACE FUNCTION public.get_patient_busy_slots(
  p_patient_id UUID,
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ
)
RETURNS TABLE (
  id UUID,
  scheduled_start TIMESTAMPTZ,
  scheduled_end TIMESTAMPTZ,
  status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_authorized BOOLEAN := FALSE;
BEGIN
  IF v_uid IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
    RETURN;
  END IF;

  IF COALESCE(auth.role(), '') = 'service_role' OR v_uid = p_patient_id THEN
    v_authorized := TRUE;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM public.patient_assignments pa
      JOIN public.slps s ON s.id = pa.slp_id
      WHERE pa.patient_id = p_patient_id
        AND s.user_id = v_uid
        AND pa.status = 'ACTIVE'
    )
    INTO v_authorized;
  END IF;

  IF NOT v_authorized THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT ls.id, ls.scheduled_start, ls.scheduled_end, ls.status
  FROM public.live_sessions ls
  WHERE ls.patient_id = p_patient_id
    AND ls.status IN ('pending', 'confirmed')
    AND ls.scheduled_start < p_end
    AND ls.scheduled_end > p_start;
END;
$$;

REVOKE ALL ON FUNCTION public.get_patient_busy_slots(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_patient_busy_slots(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated, service_role;

-- 3. Tighten notifications_insert_policy so live_session_request / live_session_accepted from SLP requires ACTIVE assignment
DROP POLICY IF EXISTS "notifications_insert_policy" ON public.notifications;
CREATE POLICY "notifications_insert_policy"
ON public.notifications
FOR INSERT
TO authenticated
WITH CHECK (
  user_id = auth.uid()
  OR EXISTS (
    SELECT 1
    FROM public.patient_assignments pa
    JOIN public.slps s ON pa.slp_id = s.id
    WHERE pa.patient_id = notifications.user_id
      AND s.user_id = auth.uid()
      AND (
        pa.status = 'ACTIVE'
        OR COALESCE(notifications.type, '') NOT IN ('live_session_request', 'live_session_accepted')
      )
  )
  OR EXISTS (
    SELECT 1
    FROM public.patient_assignments pa
    JOIN public.slps s ON pa.slp_id = s.id
    WHERE pa.patient_id = auth.uid()
      AND s.user_id = notifications.user_id
      AND pa.status = 'ACTIVE'
  )
);
