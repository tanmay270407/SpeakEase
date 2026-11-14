import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import {
  CheckCircle,
  Clock,
  Activity,
  FileText,
  AlertCircle,
  Loader2,
  ExternalLink,
  MessageSquare,
  CheckCircle2,
  X,
  BrainCircuit,
  Sparkles,
  Check,
  Edit3,
  XCircle,
  Volume2,
} from "lucide-react";
import { AudioPlayer } from "../AudioPlayer";
import { Avatar } from "../Avatar";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { supabase } from "../../lib/supabase";
import { formatDuration } from "../../lib/utils";
import {
  calculateFluencyScore,
  calculateVerifiedSpeakingRate,
  computeSessionComparison,
  buildPracticeFeedbackText,
  extractSupportedPatternCounts,
  extractReliableSpokenWordCount,
  type FluencyScoreResult,
} from "../../lib/practiceFluency";
import { extractSlpReviewDecision } from "../../services/ai/clinicalAssistantContext";

export interface SessionReviewItem {
  id: string;
  user_id: string;
  exercise_id?: string | null;
  duration: number;
  review_status: string;
  analysis_status?: string | null;
  created_at: string;
  transcript?: string | null;
  ai_analysis?: any;
  practice_focus?: string | null;
  recommended_exercise?: string | null;
  recommended_duration?: number | null;
  profiles?: {
    id: string;
    full_name: string;
    email: string;
    avatar_url?: string;
  };
  exercises?: { name: string } | null;
  speech_metrics?: any;
}

interface SLPSessionReviewDetailProps {
  session: SessionReviewItem;
  slpId: string | null;
  onClose?: () => void;
  onStatusChanged?: (
    sessionId: string,
    newStatus: string,
    updatedNote?: string,
    updatedFields?: Partial<SessionReviewItem>
  ) => void;
}

export function SLPSessionReviewDetail({
  session,
  slpId,
  onClose,
  onStatusChanged,
}: SLPSessionReviewDetailProps) {
  const [loading, setLoading] = useState(true);
  const [metrics, setMetrics] = useState<any>(null);
  const [observation, setObservation] = useState<any>(null);
  const [aiAnalysis, setAiAnalysis] = useState<any>(null);
  const [clinicianNote, setClinicianNote] = useState<any>(null);
  const [clinicalNoteInput, setClinicalNoteInput] = useState("");
  const [previousFluency, setPreviousFluency] = useState<FluencyScoreResult | null>(null);
  const [savingNote, setSavingNote] = useState(false);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState<string | null>(null);
  const [saveErrorMsg, setSaveErrorMsg] = useState<string | null>(null);
  const [currentDuration, setCurrentDuration] = useState<number>(session.duration || 0);

  // SLP Decision state for AI-generated suggestions
  const [slpDecision, setSlpDecision] = useState<"pending" | "approved" | "modified" | "rejected">("pending");
  const [approvedFocus, setApprovedFocus] = useState("");
  const [approvedExercise, setApprovedExercise] = useState("");
  const [approvedDuration, setApprovedDuration] = useState<string>("");
  const [slpGuidance, setSlpGuidance] = useState("");

  // Sync duration if session prop updates
  useEffect(() => {
    setCurrentDuration(session.duration || 0);
  }, [session.id, session.duration]);

  // Load session metrics, observation, clinician note, and prior comparable session
  useEffect(() => {
    let isMounted = true;

    async function loadData() {
      try {
        setLoading(true);
        setSaveSuccessMsg(null);
        setSaveErrorMsg(null);

        const [mRes, oRes, nRes] = await Promise.all([
          (supabase.from("speech_metrics") as any)
            .select("*")
            .eq("session_id", session.id)
            .maybeSingle(),
          (supabase.from("ai_observations") as any)
            .select("*")
            .eq("session_id", session.id)
            .maybeSingle(),
          (supabase.from("clinician_notes") as any)
            .select("*")
            .eq("session_id", session.id)
            .maybeSingle(),
        ]);

        if (!isMounted) return;

        const resolvedMetrics = mRes.data ? mRes.data.metrics || mRes.data : null;
        setMetrics(resolvedMetrics);

        let resolvedAi: any = session.ai_analysis || null;
        if (oRes.data) {
          setObservation(oRes.data.observation_text || oRes.data.observation);
          resolvedAi =
            oRes.data.ai_analysis ||
            (oRes.data.practice_focus ? oRes.data : null) ||
            session.ai_analysis ||
            null;
          setAiAnalysis(resolvedAi);
        } else {
          setObservation(null);
          setAiAnalysis(resolvedAi);
        }

        const resolvedNote = nRes.data || null;
        if (resolvedNote) {
          setClinicianNote(resolvedNote);
          setClinicalNoteInput(resolvedNote.note || "");
        } else {
          setClinicianNote(null);
          setClinicalNoteInput("");
        }

        const existingDecision = extractSlpReviewDecision(resolvedAi, resolvedNote);
        setSlpDecision(existingDecision.decision);
        setApprovedFocus(
          existingDecision.approvedFocus ||
            resolvedAi?.practiceFocus ||
            session.practice_focus ||
            ""
        );
        setApprovedExercise(
          existingDecision.approvedExercise ||
            resolvedAi?.recommendedExercise ||
            session.recommended_exercise ||
            ""
        );
        const initialDur =
          existingDecision.approvedDuration ??
          resolvedAi?.recommendedDuration ??
          session.recommended_duration;
        setApprovedDuration(initialDur !== null && initialDur !== undefined ? String(initialDur) : "");
        setSlpGuidance(existingDecision.slpGuidance || "");

        // Fetch immediately preceding completed session for user-specific comparison
        if (session.user_id && session.created_at) {
          try {
            const { data: prevSessions } = await (supabase.from("sessions") as any)
              .select("id, duration, transcript, exercise_id, analysis_status, ai_analysis, created_at")
              .eq("user_id", session.user_id)
              .eq("analysis_status", "completed")
              .neq("id", session.id)
              .lt("created_at", session.created_at)
              .order("created_at", { ascending: false })
              .limit(10);

            const currentExerciseScope = session.exercise_id || null;
            const prevSession = Array.isArray(prevSessions)
              ? prevSessions.find(
                  (s: any) => (s.exercise_id || null) === currentExerciseScope
                ) || null
              : null;

            if (prevSession && isMounted) {
              const [prevMetricsRes, prevObsRes] = await Promise.all([
                (supabase.from("speech_metrics") as any)
                  .select("*")
                  .eq("session_id", prevSession.id)
                  .maybeSingle(),
                (supabase.from("ai_observations") as any)
                  .select("*")
                  .eq("session_id", prevSession.id)
                  .maybeSingle(),
              ]);

              const prevMetrics = prevMetricsRes.data
                ? prevMetricsRes.data.metrics || prevMetricsRes.data
                : null;
              const prevAi =
                prevObsRes.data?.ai_analysis ||
                (prevObsRes.data?.practice_focus ? prevObsRes.data : null) ||
                prevSession.ai_analysis ||
                null;

              const prevTranscript =
                prevSession.transcript ||
                prevObsRes.data?.transcript ||
                prevAi?.transcript ||
                prevMetrics?.transcript ||
                "";
              const prevWordCount = extractReliableSpokenWordCount({
                transcriptText: prevTranscript,
                aiWordCount: prevAi?.speechRate?.wordCount,
                acousticWordCount: prevAi?.acousticAnalysis?.wordCount,
              });

              const prevPatterns = extractSupportedPatternCounts(prevAi, prevMetrics);

              const prevInsufficient =
                prevAi?.processingStatus === "insufficient_evidence" ||
                prevAi?.acousticAnalysis?.processingStatus === "insufficient_evidence";

              const prevActiveSec =
                prevAi?.speechTiming?.activeSpeechDurationSec ??
                prevAi?.acousticAnalysis?.activeSpeechDurationSec;
              const prevConfidence =
                typeof prevAi?.confidence === "number"
                  ? prevAi.confidence
                  : typeof prevObsRes.data?.ai_confidence === "number"
                  ? prevObsRes.data.ai_confidence
                  : undefined;

              const prevScore = calculateFluencyScore({
                hasAnalysisCompleted: prevSession.analysis_status === "completed",
                isInsufficientEvidence: prevInsufficient,
                hasMetrics: prevMetrics !== null || prevAi !== null,
                durationSec: Number(prevSession.duration) || 0,
                wordCount: prevWordCount,
                activeSpeechDurationSec: prevActiveSec,
                repCount: prevPatterns.repCount,
                prolCount: prevPatterns.prolCount,
                blockCount: prevPatterns.blockCount,
                modelConfidence: prevConfidence,
                exerciseId: prevSession.exercise_id,
              });

              if (isMounted) setPreviousFluency(prevScore);
            } else if (isMounted) {
              setPreviousFluency(null);
            }
          } catch (prevErr) {
            console.warn("Could not load previous session for SLP comparison:", prevErr);
            if (isMounted) setPreviousFluency(null);
          }
        }
      } catch (err) {
        console.error("Error loading SLP review detail:", err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadData();

    return () => {
      isMounted = false;
    };
  }, [session.id, session.user_id, session.created_at, session.exercise_id]);

  // Handle saving clinical notes, SLP decision on AI suggestion, & review status
  const handleSaveReview = async (markAsReviewed: boolean) => {
    if (!session.id || !slpId) return;
    try {
      setSavingNote(true);
      setSaveSuccessMsg(null);
      setSaveErrorMsg(null);

      const newStatus = markAsReviewed ? "REVIEWED" : "READY_FOR_REVIEW";
      const trimmedNote = clinicalNoteInput.trim();
      const effectiveDecision: "approved" | "modified" | "rejected" | "pending" =
        slpDecision !== "pending"
          ? slpDecision
          : markAsReviewed && (aiAnalysis?.recommendedExercise || session.recommended_exercise)
          ? "approved"
          : "pending";

      const parsedDuration = approvedDuration ? Number(approvedDuration) : null;
      const validDuration =
        parsedDuration !== null && Number.isFinite(parsedDuration) && parsedDuration > 0
          ? Math.round(parsedDuration)
          : null;

      // 1. Upsert clinician note via Supabase client (ensuring client RLS persistence even if offline from custom backend)
      if (clinicianNote) {
        await (supabase.from("clinician_notes") as any)
          .update({
            note: trimmedNote,
            updated_at: new Date().toISOString(),
          })
          .eq("id", clinicianNote.id);
      } else if (trimmedNote) {
        const { data: insertedNote } = await (supabase.from("clinician_notes") as any)
          .insert({
            session_id: session.id,
            clinician_id: slpId,
            note: trimmedNote,
          })
          .select()
          .single();
        if (insertedNote) setClinicianNote(insertedNote);
      }

      // 2. Update session review status
      await (supabase.from("sessions") as any)
        .update({ review_status: newStatus })
        .eq("id", session.id);

      // 3. Create Patient In-App Notification if marked as reviewed
      if (markAsReviewed && session.user_id) {
        try {
          const { data: existingNotif } = await (supabase.from("notifications") as any)
            .select("id")
            .eq("user_id", session.user_id)
            .eq("session_id", session.id)
            .eq("type", "SLP_REVIEW")
            .maybeSingle();

          const notifBody = trimmedNote
            ? `Clinical feedback: "${trimmedNote.slice(0, 100)}${trimmedNote.length > 100 ? "..." : ""}"`
            : slpGuidance.trim()
            ? `Clinical guidance: "${slpGuidance.trim().slice(0, 100)}${slpGuidance.trim().length > 100 ? "..." : ""}"`
            : "Your speech language pathologist has reviewed your session.";

          if (!existingNotif) {
            await (supabase.from("notifications") as any).insert({
              user_id: session.user_id,
              session_id: session.id,
              type: "SLP_REVIEW",
              title: "Your SLP reviewed your practice session.",
              message: notifBody,
              is_read: false,
            });
          }
        } catch (nErr) {
          console.error("Failed to create patient notification:", nErr);
        }
      }

      // 4. Authoritative backend review & SLP AI decision persistence + Corsair Audit Sync
      let syncedReviewPayload: any = null;
      const {
        data: { session: authSess },
      } = await supabase.auth.getSession();

      if (authSess) {
        const syncRes = await fetch(`/api/corsair/sync/clinician_review`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authSess.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            sessionId: session.id,
            slpId,
            note: trimmedNote,
            status: newStatus,
            aiSuggestionDecision: effectiveDecision,
            approvedFocus: approvedFocus.trim() || null,
            approvedExercise: approvedExercise.trim() || null,
            approvedDuration: validDuration,
            slpGuidance: slpGuidance.trim() || null,
          }),
        });

        const syncJson = await syncRes.json().catch(() => ({}));
        if (!syncRes.ok) {
          throw new Error(syncJson?.error || `Failed to save clinician review (${syncRes.status})`);
        }
        syncedReviewPayload = syncJson?.slpReview || null;
      }

      const nextSlpReview = syncedReviewPayload || {
        decision: effectiveDecision,
        approvedFocus:
          effectiveDecision === "rejected"
            ? null
            : approvedFocus.trim() || aiAnalysis?.practiceFocus || session.practice_focus || null,
        approvedExercise:
          effectiveDecision === "rejected"
            ? null
            : approvedExercise.trim() || aiAnalysis?.recommendedExercise || session.recommended_exercise || null,
        approvedDuration:
          effectiveDecision === "rejected"
            ? null
            : validDuration ?? aiAnalysis?.recommendedDuration ?? session.recommended_duration ?? null,
        slpGuidance: slpGuidance.trim() || null,
        reviewedAt: new Date().toISOString(),
        reviewedBySlpId: slpId,
      };

      const nextAiAnalysis = {
        ...(aiAnalysis || {}),
        slpReview: nextSlpReview,
      };
      setAiAnalysis(nextAiAnalysis);
      setSlpDecision(nextSlpReview.decision);

      // 5. Notify parent component to update list view cleanly
      if (onStatusChanged) {
        onStatusChanged(session.id, newStatus, trimmedNote, {
          ai_analysis: nextAiAnalysis,
          practice_focus:
            effectiveDecision === "rejected" ? null : nextSlpReview.approvedFocus ?? session.practice_focus,
          recommended_exercise:
            effectiveDecision === "rejected"
              ? null
              : nextSlpReview.approvedExercise ?? session.recommended_exercise,
          recommended_duration:
            effectiveDecision === "rejected"
              ? null
              : nextSlpReview.approvedDuration ?? session.recommended_duration,
        });
      }

      setSaveSuccessMsg(
        markAsReviewed
          ? "Clinical decision, feedback, and review status saved."
          : "Clinical review draft saved successfully."
      );
    } catch (err: any) {
      console.error("Failed to save clinician review note:", err);
      setSaveErrorMsg(err?.message || "Failed to save clinical review. Please try again.");
    } finally {
      setSavingNote(false);
    }
  };

  const handleAudioDurationLoaded = (dur: number) => {
    if (dur > 0) {
      const rounded = dur < 1 ? 1 : Math.round(dur);
      if (currentDuration !== rounded) {
        setCurrentDuration(rounded);
        (supabase.from("sessions") as any)
          .update({ duration: rounded })
          .eq("id", session.id)
          .then(() => {})
          .catch((err: any) => console.warn("Failed to update session duration in db:", err));
      }
    }
  };

  // Calculations using identical patient formula
  const transcriptText =
    session.transcript ||
    aiAnalysis?.transcript ||
    metrics?.transcript ||
    observation?.transcript ||
    "";

  const supportedPatterns = extractSupportedPatternCounts(aiAnalysis, metrics);
  const repCount = supportedPatterns.repCount;
  const prolCount = supportedPatterns.prolCount;
  const blockCount = supportedPatterns.blockCount;

  const rawWordCount = extractReliableSpokenWordCount({
    transcriptText,
    aiWordCount: aiAnalysis?.speechRate?.wordCount,
    acousticWordCount: aiAnalysis?.acousticAnalysis?.wordCount,
  });

  const durationSec = currentDuration;
  const speechTiming = aiAnalysis?.speechTiming || aiAnalysis?.acousticAnalysis?.speechTiming || null;
  const pauseMeasurements = aiAnalysis?.pauseMeasurements || aiAnalysis?.acousticAnalysis?.pauseMetrics || aiAnalysis?.pauses?.metrics || null;
  const spectralFeatures = aiAnalysis?.spectralFeatures || aiAnalysis?.acousticAnalysis?.spectralFeatures || null;
  const activeSpeechDurationSec =
    speechTiming?.activeSpeechDurationSec ??
    aiAnalysis?.acousticAnalysis?.activeSpeechDurationSec ??
    null;

  const isDirectAudioMode =
    aiAnalysis?.pipelineMode === "direct_audio" ||
    aiAnalysis?.acousticAnalysis?.pipelineMode === "direct_audio" ||
    speechTiming !== null;

  const pauseCount = Number(pauseMeasurements?.pauseCount ?? metrics?.pauses ?? aiAnalysis?.pauses?.count ?? 0) || 0;
  const meanPauseDurationSec =
    typeof pauseMeasurements?.meanPauseDurationSec === "number"
      ? pauseMeasurements.meanPauseDurationSec
      : null;

  const verifiedRate = calculateVerifiedSpeakingRate({
    wordCount: rawWordCount,
    durationSec,
    activeSpeechDurationSec: activeSpeechDurationSec ?? undefined,
    storedWpm: metrics?.speech_rate ? Number(metrics.speech_rate) : aiAnalysis?.speechRate?.wpm,
  });

  const isInsufficientEvidence =
    aiAnalysis?.processingStatus === "insufficient_evidence" ||
    aiAnalysis?.acousticAnalysis?.processingStatus === "insufficient_evidence";

  const modelConfidence =
    typeof aiAnalysis?.confidence === "number" ? aiAnalysis.confidence : undefined;

  const hasAnalysisCompleted =
    !isInsufficientEvidence && (metrics !== null || session.review_status !== "PENDING");

  const fluency = calculateFluencyScore({
    hasAnalysisCompleted,
    isInsufficientEvidence,
    hasMetrics: metrics !== null || aiAnalysis !== null,
    durationSec,
    wordCount: verifiedRate.reliableWordCount ?? 0,
    activeSpeechDurationSec: activeSpeechDurationSec ?? undefined,
    repCount,
    prolCount,
    blockCount,
    wpm: verifiedRate.wpm ?? 0,
    modelConfidence,
    exerciseId: session.exercise_id,
  });

  const comparison = computeSessionComparison(fluency, previousFluency);

  const practiceFeedbackText = buildPracticeFeedbackText({
    hasAnalysisCompleted,
    isInsufficientEvidence,
    aiAnalysis,
    durationSec,
    activeSpeechDurationSec,
    wpm: verifiedRate.wpm,
    wordCount: verifiedRate.reliableWordCount,
    repCount,
    prolCount,
    blockCount,
    modelConfidence,
  });

  const feedbackStatus: string =
    aiAnalysis?.feedbackStatus ||
    (aiAnalysis?.patientFeedback ? "completed" : aiAnalysis?.groqSummary ? "partial_groq_only" : "unavailable");

  const audioQualityWarnings: string[] = Array.isArray(aiAnalysis?.audioQualityWarnings)
    ? aiAnalysis.audioQualityWarnings
    : [];
  const groqObservations: any[] = Array.isArray(aiAnalysis?.groqStructuredObservations)
    ? aiAnalysis.groqStructuredObservations
    : [];
  const modelPrediction = aiAnalysis?.modelPrediction || null;

  const patientName = session.profiles?.full_name || session.profiles?.email || "Patient";
  const formattedDateTime = new Date(session.created_at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden divide-y divide-slate-100 animate-in fade-in duration-200">
      {/* 1. Header with Patient Information & Status Badge */}
      <div className="p-5 bg-slate-50/70 flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <Avatar
            name={patientName}
            src={session.profiles?.avatar_url}
            size="lg"
            theme="indigo"
          />
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold text-slate-900">{patientName}</h2>
              <Link
                to={`/slp/patients/${session.user_id}`}
                className="text-xs text-teal-600 hover:text-teal-800 font-medium inline-flex items-center gap-0.5 hover:underline"
                title="Open full patient profile"
              >
                Profile <ExternalLink className="w-3 h-3" />
              </Link>
            </div>
            <div className="text-xs text-slate-500">{session.profiles?.email}</div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-1">
              <span>{formattedDateTime}</span>
              <span>•</span>
              <span className="flex items-center gap-1 font-mono font-medium text-slate-700">
                <Clock className="w-3 h-3 text-slate-400" />
                {durationSec > 0 ? formatDuration(durationSec) : "00:00"}
              </span>
              {isDirectAudioMode && (
                <>
                  <span>•</span>
                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100 text-[10px] font-medium">
                    Direct Audio Pipeline
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {session.review_status === "REVIEWED" ? (
            <Badge className="bg-emerald-100 text-emerald-800 font-normal">Reviewed</Badge>
          ) : (
            <Badge className="bg-amber-100 text-amber-800 font-normal">Needs Review</Badge>
          )}
          {onClose && (
            <button
              onClick={onClose}
              className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-200/60 transition-colors"
              title="Close review panel"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div className="p-6 space-y-6">
        {/* Session Context Banner */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <CheckCircle className="w-5 h-5 text-indigo-600 shrink-0" />
            <h1 className="text-lg sm:text-xl font-semibold text-slate-900">
              Clinical Session Review
            </h1>
          </div>
          {session.exercise_id && session.exercises?.name && (
            <span className="text-xs font-medium px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-100">
              {session.exercises.name}
            </span>
          )}
        </div>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-12 space-y-3">
            <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
            <p className="text-xs text-slate-500">Loading verified session analysis...</p>
          </div>
        ) : (
          <>
            {/* SECTION A: MEASURED ACOUSTIC & TIMING DATA */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-600 flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5 text-indigo-600" />
                  1. Measured Acoustic & Timing Data
                </h2>
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                  Measured Data
                </span>
              </div>

              {isDirectAudioMode || verifiedRate.wpm === null ? (
                <section aria-label="Direct Audio Timing Summary" className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-3.5 rounded-xl border border-slate-200/80 bg-white shadow-2xs">
                    <span className="text-[11px] text-slate-500 block">Duration</span>
                    <p className="text-base sm:text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {durationSec > 0 ? formatDuration(durationSec) : "00:00"}
                    </p>
                  </div>

                  <div className="p-3.5 rounded-xl border border-slate-200/80 bg-white shadow-2xs">
                    <span className="text-[11px] text-slate-500 block">Active Speech</span>
                    <p className="text-base sm:text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {typeof activeSpeechDurationSec === "number"
                        ? `${activeSpeechDurationSec.toFixed(1)}s`
                        : "—"}
                    </p>
                    {typeof speechTiming?.speechRatioPercent === "number" && (
                      <span className="text-[10px] text-slate-400">
                        {speechTiming.speechRatioPercent}% of clip
                      </span>
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl border border-slate-200/80 bg-white shadow-2xs">
                    <span className="text-[11px] text-slate-500 block">Natural Pauses</span>
                    <p className="text-base sm:text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {pauseCount}
                    </p>
                    <span className="text-[10px] text-slate-400">
                      {meanPauseDurationSec !== null
                        ? `Avg ${meanPauseDurationSec.toFixed(2)}s (normal timing)`
                        : "Normal speech timing"}
                    </span>
                  </div>

                  <div className="p-3.5 rounded-xl border border-slate-200/80 bg-white shadow-2xs">
                    <span className="text-[11px] text-slate-500 block">Signal Clarity</span>
                    <p className="text-base sm:text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                      {typeof spectralFeatures?.snrDb === "number"
                        ? `${spectralFeatures.snrDb.toFixed(1)} dB`
                        : "—"}
                    </p>
                    {typeof speechTiming?.estimatedSyllableRatePerSec === "number" && (
                      <span className="text-[10px] text-slate-400">
                        ~{speechTiming.estimatedSyllableRatePerSec.toFixed(1)} syll/s
                      </span>
                    )}
                  </div>
                </section>
              ) : (
                <section aria-label="Practice Summary" className="grid grid-cols-3 gap-3">
                  <div className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs">
                    <div className="flex items-center justify-between text-slate-400 mb-1">
                      <span className="text-xs text-slate-500">Duration</span>
                      <Clock className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    </div>
                    <p className="text-lg sm:text-xl font-semibold text-slate-900 tabular-nums">
                      {durationSec > 0 ? formatDuration(durationSec) : "00:00"}
                    </p>
                  </div>

                  <div className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs">
                    <div className="flex items-center justify-between text-slate-400 mb-1">
                      <span className="text-xs text-slate-500">Speaking Rate</span>
                      <Activity className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    </div>
                    <p className="text-lg sm:text-xl font-semibold text-slate-900 tabular-nums">
                      {verifiedRate.wpm !== null ? `${verifiedRate.wpm} WPM` : "—"}
                    </p>
                  </div>

                  <div className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs">
                    <div className="flex items-center justify-between text-slate-400 mb-1">
                      <span className="text-xs text-slate-500">Words Spoken</span>
                      <FileText className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    </div>
                    <p className="text-lg sm:text-xl font-semibold text-slate-900 tabular-nums">
                      {verifiedRate.reliableWordCount !== null ? verifiedRate.reliableWordCount : "—"}
                    </p>
                  </div>
                </section>
              )}

              {audioQualityWarnings.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold">Audio Quality Warning (Review Audio): </span>
                    <span>{audioQualityWarnings.join(" • ")}</span>
                  </div>
                </div>
              )}

              {/* Audio Recording Player */}
              <section aria-label="Patient Recording">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-600 mb-1.5">
                  <Volume2 className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Patient Audio Recording (Primary Evidence)</span>
                </div>
                <AudioPlayer
                  sessionId={session.id}
                  initialDuration={durationSec}
                  onDurationLoaded={handleAudioDurationLoaded}
                />
              </section>

              {/* Automated Pattern Indicators */}
              <section
                aria-label="Speech Pattern Indicators"
                className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">Acoustic Pattern Indicators</h3>
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                    Automated Indicators — Requires SLP Confirmation
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div className="p-3 rounded-xl bg-slate-50/80">
                    <span className="text-xs text-slate-500 block">Repetitions</span>
                    <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                      {hasAnalysisCompleted ? repCount : "—"}
                    </span>
                    {(metrics?.sound_repetitions != null || metrics?.syllable_repetitions != null) && (
                      <span className="text-[10px] text-slate-400 block mt-0.5">
                        Sound {metrics?.sound_repetitions ?? 0} · Syll {metrics?.syllable_repetitions ?? 0}
                      </span>
                    )}
                  </div>

                  <div className="p-3 rounded-xl bg-slate-50/80">
                    <span className="text-xs text-slate-500 block">Prolongations</span>
                    <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                      {hasAnalysisCompleted ? prolCount : "—"}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-slate-50/80">
                    <span className="text-xs text-slate-500 block">Possible Blocks</span>
                    <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                      {hasAnalysisCompleted ? blockCount : "—"}
                    </span>
                    {blockCount > 0 && (
                      <span className="text-[10px] text-amber-700 font-medium block mt-0.5">
                        Listen to confirm
                      </span>
                    )}
                  </div>
                </div>

                {modelPrediction && (
                  <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      ML Classifier:{" "}
                      {modelPrediction.supported && Array.isArray(modelPrediction.predicted_labels) && modelPrediction.predicted_labels.length > 0
                        ? modelPrediction.predicted_labels.join(", ")
                        : modelPrediction.supported
                        ? "No high-confidence ML label flags"
                        : "ML model unavailable for this session"}
                    </span>
                    <span className="text-[10px] text-slate-400">
                      Uncalibrated indicator — verify with audio playback
                    </span>
                  </div>
                )}
              </section>

              {/* Practice Fluency Score (honest direct-audio awareness) */}
              {!isDirectAudioMode && (
                <section
                  aria-label="Practice Fluency Score"
                  className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-2.5"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">Practice Fluency Score</h3>
                      <p className="text-[11px] text-slate-400">Non-diagnostic legacy transcript indicator</p>
                    </div>
                    <div className="text-right">
                      {fluency.available && fluency.percentage !== null ? (
                        <div className="flex items-baseline gap-2">
                          <span className="text-xs font-medium text-slate-500">{fluency.status}</span>
                          <span className="text-2xl font-semibold text-indigo-600 tabular-nums">
                            {fluency.percentage}%
                          </span>
                        </div>
                      ) : (
                        <span className="text-xs font-medium text-slate-400">Score unavailable</span>
                      )}
                    </div>
                  </div>
                  {comparison && (
                    <p
                      className={`text-xs font-medium ${
                        comparison.direction === "up"
                          ? "text-emerald-600"
                          : comparison.direction === "down"
                          ? "text-amber-600"
                          : "text-slate-500"
                      }`}
                    >
                      {comparison.text}
                    </p>
                  )}
                </section>
              )}
            </div>

            {/* SECTION B: AI INTERPRETATIONS & SUGGESTED PRACTICE */}
            <div className="space-y-3 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-600 flex items-center gap-1.5">
                  <BrainCircuit className="w-3.5 h-3.5 text-indigo-600" />
                  2. AI Interpretations & Suggested Practice
                </h2>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                    AI-Generated Interpretation
                  </span>
                  <span
                    className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${
                      slpDecision === "approved"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                        : slpDecision === "modified"
                        ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                        : slpDecision === "rejected"
                        ? "bg-slate-100 text-slate-700 border-slate-300"
                        : "bg-amber-50 text-amber-800 border-amber-200"
                    }`}
                  >
                    {slpDecision === "approved"
                      ? "SLP Approved"
                      : slpDecision === "modified"
                      ? "SLP Modified"
                      : slpDecision === "rejected"
                      ? "SLP Rejected"
                      : "Pending SLP Review"}
                  </span>
                </div>
              </div>

              <section
                aria-label="AI Interpretations"
                className="p-4 rounded-2xl border border-indigo-100/90 bg-indigo-50/30 space-y-3"
              >
                {feedbackStatus === "unavailable" && !aiAnalysis?.slpSummary ? (
                  <p className="text-xs text-slate-600 leading-relaxed">
                    {practiceFeedbackText}
                  </p>
                ) : (
                  <>
                    {feedbackStatus === "partial_groq_only" && (
                      <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-lg">
                        Partial AI output: Groq structured acoustic summary available; Gemini coaching narrative was unavailable.
                      </div>
                    )}

                    {aiAnalysis?.groqSummary && (
                      <div className="space-y-1">
                        <span className="text-[11px] font-semibold text-slate-700 block">
                          Groq Acoustic Pattern Summary
                        </span>
                        <p className="text-xs text-slate-700 leading-relaxed">{aiAnalysis.groqSummary}</p>
                      </div>
                    )}

                    {groqObservations.length > 0 && (
                      <ul className="space-y-1 text-xs text-slate-600 list-disc pl-4">
                        {groqObservations.slice(0, 5).map((obs: any, idx: number) => (
                          <li key={idx}>
                            {typeof obs === "string"
                              ? obs
                              : `${obs.category ? `[${obs.category}] ` : ""}${obs.observation || obs.summary || JSON.stringify(obs)}`}
                          </li>
                        ))}
                      </ul>
                    )}

                    {(aiAnalysis?.positiveObservation || aiAnalysis?.focusArea || aiAnalysis?.nextPracticeSuggestion) ? (
                      <div className="grid gap-2 sm:grid-cols-3 pt-2 border-t border-indigo-100/80 text-xs">
                        {aiAnalysis.positiveObservation && (
                          <div className="p-2.5 rounded-xl bg-white border border-slate-200/70">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700 block mb-0.5">
                              Positive Observation
                            </span>
                            <p className="text-slate-700 leading-relaxed">{aiAnalysis.positiveObservation}</p>
                          </div>
                        )}
                        {aiAnalysis.focusArea && (
                          <div className="p-2.5 rounded-xl bg-white border border-slate-200/70">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-700 block mb-0.5">
                              Practice Focus Area
                            </span>
                            <p className="text-slate-700 leading-relaxed">{aiAnalysis.focusArea}</p>
                          </div>
                        )}
                        {aiAnalysis.nextPracticeSuggestion && (
                          <div className="p-2.5 rounded-xl bg-white border border-slate-200/70">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-teal-700 block mb-0.5">
                              Next Exercise Suggestion
                            </span>
                            <p className="text-slate-700 leading-relaxed">{aiAnalysis.nextPracticeSuggestion}</p>
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-slate-700 leading-relaxed">{practiceFeedbackText}</p>
                    )}

                    {aiAnalysis?.slpSummary && (
                      <div className="pt-2 border-t border-indigo-100/80">
                        <span className="text-[11px] font-semibold text-slate-700 block mb-0.5">
                          AI Clinical-Support Summary
                        </span>
                        <p className="text-xs text-slate-600 leading-relaxed">{aiAnalysis.slpSummary}</p>
                      </div>
                    )}

                    {(aiAnalysis?.recommendedExercise || session.recommended_exercise) && (
                      <div className="pt-2 border-t border-indigo-100/80 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-700">
                        <span className="flex items-center gap-1.5">
                          <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                          AI Suggested Practice:{" "}
                          <strong className="font-semibold text-slate-900">
                            {aiAnalysis?.recommendedExercise || session.recommended_exercise}
                          </strong>
                          {(aiAnalysis?.recommendedDuration || session.recommended_duration) &&
                            ` (${aiAnalysis?.recommendedDuration || session.recommended_duration} min)`}
                        </span>
                        {(aiAnalysis?.practiceFocus || session.practice_focus) && (
                          <span className="text-teal-700 font-medium">
                            Focus: {aiAnalysis?.practiceFocus || session.practice_focus}
                          </span>
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>
            </div>

            {/* SECTION C: SLP CLINICAL DECISION & AUTHORITATIVE FEEDBACK */}
            <section
              aria-label="Clinician Decision & Notes"
              className="p-5 rounded-2xl border border-teal-200/80 bg-white shadow-2xs space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-teal-600" />
                  3. SLP Clinical Decision & Authoritative Feedback
                </h3>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-teal-50 text-teal-800 border border-teal-200">
                    SLP-Authored Clinical Record
                  </span>
                  {clinicianNote?.updated_at && (
                    <span className="text-[11px] text-slate-400">
                      Updated {new Date(clinicianNote.updated_at).toLocaleDateString()}
                    </span>
                  )}
                </div>
              </div>

              {/* Approve / Modify / Reject AI Suggestion controls */}
              <div className="space-y-2.5 p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <span className="text-xs font-semibold text-slate-800 block">
                  Clinician Decision on AI Practice Suggestion
                </span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setSlpDecision("approved")}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                      slpDecision === "approved"
                        ? "bg-emerald-600 text-white border-emerald-600"
                        : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    <Check className="w-3.5 h-3.5" />
                    Approve Suggestion
                  </button>
                  <button
                    type="button"
                    onClick={() => setSlpDecision("modified")}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                      slpDecision === "modified"
                        ? "bg-indigo-600 text-white border-indigo-600"
                        : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    Modify Recommendation
                  </button>
                  <button
                    type="button"
                    onClick={() => setSlpDecision("rejected")}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                      slpDecision === "rejected"
                        ? "bg-slate-800 text-white border-slate-800"
                        : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Reject AI Suggestion
                  </button>
                </div>

                {slpDecision === "modified" && (
                  <div className="grid gap-3 sm:grid-cols-3 pt-2 border-t border-slate-200/80">
                    <div>
                      <label className="text-[11px] font-medium text-slate-600 block mb-1">
                        Clinician-Approved Focus
                      </label>
                      <input
                        type="text"
                        value={approvedFocus}
                        onChange={(e) => setApprovedFocus(e.target.value)}
                        placeholder="e.g., Gentle Phrase Onset"
                        className="w-full text-xs px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-medium text-slate-600 block mb-1">
                        Clinician-Approved Exercise
                      </label>
                      <input
                        type="text"
                        value={approvedExercise}
                        onChange={(e) => setApprovedExercise(e.target.value)}
                        placeholder="e.g., Easy Onset & Gentle Voicing"
                        className="w-full text-xs px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-medium text-slate-600 block mb-1">
                        Suggested Duration (min)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={60}
                        value={approvedDuration}
                        onChange={(e) => setApprovedDuration(e.target.value)}
                        placeholder="e.g., 5"
                        className="w-full text-xs px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="text-[11px] font-medium text-slate-600 block mb-1">
                    Brief Guidance for Patient (Optional — shown alongside approved exercise)
                  </label>
                  <input
                    type="text"
                    value={slpGuidance}
                    onChange={(e) => setSlpGuidance(e.target.value)}
                    placeholder="e.g., Take an unhurried breath before starting each phrase during your next session."
                    className="w-full text-xs px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-teal-500/20"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-700 block mb-1.5">
                  Clinical Note & Session Feedback
                </label>
                <textarea
                  rows={3}
                  placeholder="Provide constructive clinical feedback, acoustic observations, or exercise guidance for the patient..."
                  value={clinicalNoteInput}
                  onChange={(e) => setClinicalNoteInput(e.target.value)}
                  className="w-full text-xs p-3 border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 transition-colors placeholder:text-slate-400"
                />
              </div>

              {saveErrorMsg && (
                <div className="p-2.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{saveErrorMsg}</span>
                </div>
              )}

              {saveSuccessMsg && (
                <div className="p-2.5 rounded-md bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{saveSuccessMsg}</span>
                </div>
              )}

              <div className="flex items-center justify-between gap-3 pt-1">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleSaveReview(false)}
                  disabled={savingNote}
                  className="text-xs text-slate-700 rounded-xl"
                >
                  {savingNote ? "Saving..." : "Save Note (Draft)"}
                </Button>
                <Button
                  size="sm"
                  onClick={() => handleSaveReview(true)}
                  disabled={savingNote}
                  className="text-xs bg-teal-600 hover:bg-teal-700 text-white font-medium gap-1.5 rounded-xl"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {savingNote ? "Saving..." : "Save & Mark as Reviewed"}
                </Button>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
