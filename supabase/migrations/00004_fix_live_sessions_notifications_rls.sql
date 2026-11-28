-- Migration 00004: Fix Patient-to-SLP Live Session Booking, Notifications, Realtime & RLS
-- Safe, idempotent migration preserving all existing tables, columns, and records.

-- 1. Add dedicated live_session_id column to notifications (without breaking existing session_id FK -> sessions)
ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS live_session_id UUID REFERENCES public.live_sessions(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON public.notifications (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_live_session_id
  ON public.notifications (live_session_id)
  WHERE live_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_live_sessions_slp_status_start
  ON public.live_sessions (slp_id, status, scheduled_start);

CREATE INDEX IF NOT EXISTS idx_live_sessions_patient_status_start
  ON public.live_sessions (patient_id, status, scheduled_start);

-- Ensure meeting_id is unique across live_sessions (safe if already unique)
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_sessions_meeting_id_unique
  ON public.live_sessions (meeting_id);

-- 2. Enable Realtime publication membership safely & set REPLICA IDENTITY FULL for filtered updates
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'live_sessions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.live_sessions;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'notifications'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.notifications;
  END IF;
END $$;

ALTER TABLE public.live_sessions REPLICA IDENTITY FULL;
ALTER TABLE public.notifications REPLICA IDENTITY FULL;

-- 3. Database-level validation, overlap protection & state-transition enforcement trigger on live_sessions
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

DROP TRIGGER IF EXISTS trg_validate_live_session_mutation ON public.live_sessions;
CREATE TRIGGER trg_validate_live_session_mutation
  BEFORE INSERT OR UPDATE ON public.live_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_live_session_mutation();

-- 4. Privacy-preserving RPC to fetch busy slots for an SLP without exposing other patients' private data
CREATE OR REPLACE FUNCTION public.get_slp_busy_slots(
  p_slp_id UUID,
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

  IF COALESCE(auth.role(), '') = 'service_role' THEN
    v_authorized := TRUE;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM public.slps s
      WHERE s.id = p_slp_id AND s.user_id = v_uid
    )
    OR EXISTS (
      SELECT 1 FROM public.patient_assignments pa
      WHERE pa.slp_id = p_slp_id
        AND pa.patient_id = v_uid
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
  WHERE ls.slp_id = p_slp_id
    AND ls.status IN ('pending', 'confirmed')
    AND ls.scheduled_start < p_end
    AND ls.scheduled_end > p_start;
END;
$$;

REVOKE ALL ON FUNCTION public.get_slp_busy_slots(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_slp_busy_slots(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated, service_role;

-- 5. Audit & Harden RLS Policies on live_sessions and notifications (strictly maintaining least privilege)
ALTER TABLE public.live_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

-- live_sessions INSERT: enforce active assignment AND requested_by/status consistency
DROP POLICY IF EXISTS "live_sessions_insert_policy" ON public.live_sessions;
CREATE POLICY "live_sessions_insert_policy"
ON public.live_sessions
FOR INSERT
TO authenticated
WITH CHECK (
  (
    patient_id = auth.uid()
    AND requested_by = 'patient'
    AND status = 'pending'
    AND EXISTS (
      SELECT 1
      FROM public.patient_assignments pa
      WHERE pa.patient_id = auth.uid()
        AND pa.slp_id = live_sessions.slp_id
        AND pa.status = 'ACTIVE'
    )
  )
  OR (
    slp_id IN (SELECT s.id FROM public.slps s WHERE s.user_id = auth.uid())
    AND requested_by = 'slp'
    AND status = 'pending'
    AND EXISTS (
      SELECT 1
      FROM public.patient_assignments pa
      WHERE pa.patient_id = live_sessions.patient_id
        AND pa.slp_id = live_sessions.slp_id
        AND pa.status = 'ACTIVE'
    )
  )
);

-- live_sessions SELECT: only the session's patient or assigned SLP
DROP POLICY IF EXISTS "live_sessions_select_policy" ON public.live_sessions;
CREATE POLICY "live_sessions_select_policy"
ON public.live_sessions
FOR SELECT
TO authenticated
USING (
  patient_id = auth.uid()
  OR slp_id IN (SELECT s.id FROM public.slps s WHERE s.user_id = auth.uid())
);

-- live_sessions UPDATE: only the session's patient or assigned SLP, with matching WITH CHECK
DROP POLICY IF EXISTS "live_sessions_update_policy" ON public.live_sessions;
CREATE POLICY "live_sessions_update_policy"
ON public.live_sessions
FOR UPDATE
TO authenticated
USING (
  patient_id = auth.uid()
  OR slp_id IN (SELECT s.id FROM public.slps s WHERE s.user_id = auth.uid())
)
WITH CHECK (
  patient_id = auth.uid()
  OR slp_id IN (SELECT s.id FROM public.slps s WHERE s.user_id = auth.uid())
);

-- live_sessions DELETE: only the session's SLP
DROP POLICY IF EXISTS "live_sessions_delete_policy" ON public.live_sessions;
CREATE POLICY "live_sessions_delete_policy"
ON public.live_sessions
FOR DELETE
TO authenticated
USING (
  slp_id IN (SELECT s.id FROM public.slps s WHERE s.user_id = auth.uid())
);

-- notifications INSERT: allow self, SLP -> assigned patient, or actively assigned patient -> SLP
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
