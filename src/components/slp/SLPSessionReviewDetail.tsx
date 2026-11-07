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

export interface SessionReviewItem {
  id: string;
  user_id: string;
  exercise_id?: string | null;
  duration: number;
  review_status: string;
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
  onStatusChanged?: (sessionId: string, newStatus: string, updatedNote?: string) => void;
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
  const [currentDuration, setCurrentDuration] = useState<number>(session.duration || 0);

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

        if (oRes.data) {
          setObservation(oRes.data.observation_text || oRes.data.observation);
          setAiAnalysis(
            oRes.data.ai_analysis ||
              (oRes.data.practice_focus ? oRes.data : null) ||
              session.ai_analysis ||
              null
          );
        } else {
          setObservation(null);
          setAiAnalysis(session.ai_analysis || null);
        }

        if (nRes.data) {
          setClinicianNote(nRes.data);
          setClinicalNoteInput(nRes.data.note || "");
        } else {
          setClinicianNote(null);
          setClinicalNoteInput("");
        }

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

              const prevActiveSec = prevAi?.acousticAnalysis?.activeSpeechDurationSec;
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

  // Handle saving clinical notes & review status
  const handleSaveReview = async (markAsReviewed: boolean) => {
    if (!session.id || !slpId) return;
    try {
      setSavingNote(true);
      setSaveSuccessMsg(null);

      // 1. Upsert clinician note
      if (clinicianNote) {
        await (supabase.from("clinician_notes") as any)
          .update({
            note: clinicalNoteInput,
            updated_at: new Date().toISOString(),
          })
          .eq("id", clinicianNote.id);
      } else if (clinicalNoteInput.trim()) {
        const { data: insertedNote } = await (supabase.from("clinician_notes") as any)
          .insert({
            session_id: session.id,
            clinician_id: slpId,
            note: clinicalNoteInput,
          })
          .select()
          .single();
        if (insertedNote) setClinicianNote(insertedNote);
      }

      // 2. Update session review status
      const newStatus = markAsReviewed ? "REVIEWED" : "READY_FOR_REVIEW";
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

          if (!existingNotif) {
            await (supabase.from("notifications") as any).insert({
              user_id: session.user_id,
              session_id: session.id,
              type: "SLP_REVIEW",
              title: "Your SLP reviewed your practice session.",
              message: clinicalNoteInput.trim()
                ? `Clinical feedback: "${clinicalNoteInput.trim().slice(0, 100)}${
                    clinicalNoteInput.trim().length > 100 ? "..." : ""
                  }"`
                : "Your speech language pathologist has reviewed your session.",
              is_read: false,
            });
          }
        } catch (nErr) {
          console.error("Failed to create patient notification:", nErr);
        }
      }

      // 4. Trigger Corsair Review Sync & Event
      try {
        const {
          data: { session: authSess },
        } = await supabase.auth.getSession();
        if (authSess) {
          await fetch(`/api/corsair/sync/clinician_review`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${authSess.access_token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              sessionId: session.id,
              slpId,
              note: clinicalNoteInput.trim(),
              status: newStatus,
            }),
          });
        }
      } catch (cErr) {
        console.warn("Corsair review sync error:", cErr);
      }

      // 5. Notify parent component to update list view
      if (onStatusChanged) {
        onStatusChanged(session.id, newStatus, clinicalNoteInput);
      }

      setSaveSuccessMsg(
        markAsReviewed
          ? "Clinical review saved and marked as reviewed."
          : "Clinical note draft saved successfully."
      );
    } catch (err: any) {
      console.error("Failed to save clinician review note:", err);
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
  const activeSpeechDurationSec = aiAnalysis?.acousticAnalysis?.activeSpeechDurationSec;

  const verifiedRate = calculateVerifiedSpeakingRate({
    wordCount: rawWordCount,
    durationSec,
    activeSpeechDurationSec,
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
    activeSpeechDurationSec,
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
    wpm: verifiedRate.wpm,
    wordCount: verifiedRate.reliableWordCount,
    repCount,
    prolCount,
    blockCount,
    modelConfidence,
  });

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
            <div className="flex items-center gap-2 text-xs text-slate-500 mt-1">
              <span>{formattedDateTime}</span>
              <span>•</span>
              <span className="flex items-center gap-1 font-mono font-medium text-slate-700">
                <Clock className="w-3 h-3 text-slate-400" />
                {durationSec > 0 ? formatDuration(durationSec) : "00:00"}
              </span>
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

      <div className="p-6 space-y-5">
        {/* Practice Session Complete / Review Banner */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <CheckCircle className="w-5 h-5 text-indigo-600 shrink-0" />
            <h1 className="text-lg sm:text-xl font-semibold text-slate-900">
              Practice Session Complete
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
            {/* 1. PRACTICE SUMMARY (Duration, Speaking Rate, Words Spoken) */}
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

            {/* 2. AUDIO RECORDING PLAYER */}
            <section aria-label="Patient Recording">
              <AudioPlayer
                sessionId={session.id}
                initialDuration={durationSec}
                onDurationLoaded={handleAudioDurationLoaded}
              />
            </section>

            {/* 3. PRACTICE FLUENCY SCORE */}
            <section
              aria-label="Practice Fluency Score"
              className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-3"
            >
              <div className="flex items-baseline justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Practice Fluency Score</h2>
                  <p className="text-[11px] text-slate-400">Non-diagnostic practice indicator</p>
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
                    <span className="text-sm font-medium text-slate-400">Score unavailable</span>
                  )}
                </div>
              </div>

              <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                {fluency.available && fluency.percentage !== null && (
                  <div
                    className="h-full bg-indigo-600 rounded-full transition-all duration-300"
                    style={{ width: `${fluency.percentage}%` }}
                  />
                )}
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

            {/* 4. SPEECH PATTERNS (Repetitions, Prolongations, Possible Blocks) */}
            <section
              aria-label="Speech Patterns"
              className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-3"
            >
              <h2 className="text-sm font-semibold text-slate-900">Speech Patterns</h2>
              <div className="grid grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl bg-slate-50/80">
                  <span className="text-xs text-slate-500 block">Repetitions</span>
                  <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                    {hasAnalysisCompleted ? repCount : "—"}
                  </span>
                </div>

                <div className="p-3.5 rounded-xl bg-slate-50/80">
                  <span className="text-xs text-slate-500 block">Prolongations</span>
                  <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                    {hasAnalysisCompleted ? prolCount : "—"}
                  </span>
                </div>

                <div className="p-3.5 rounded-xl bg-slate-50/80">
                  <span className="text-xs text-slate-500 block">Possible Blocks</span>
                  <span className="text-lg font-semibold text-slate-900 tabular-nums mt-0.5 block">
                    {hasAnalysisCompleted ? blockCount : "—"}
                  </span>
                </div>
              </div>
            </section>

            {/* 5. PRACTICE FEEDBACK */}
            <section
              aria-label="Practice Feedback"
              className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-2"
            >
              <h2 className="text-sm font-semibold text-slate-900">Practice Feedback</h2>
              <p className="text-sm text-slate-600 leading-relaxed">{practiceFeedbackText}</p>
            </section>

            {/* 6. CLINICIAN REVIEW & NOTES */}
            <section
              aria-label="Clinician Review & Notes"
              className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-teal-600" />
                  Clinician Review & Notes
                </h3>
                {clinicianNote?.updated_at && (
                  <span className="text-[11px] text-slate-400">
                    Updated {new Date(clinicianNote.updated_at).toLocaleDateString()}
                  </span>
                )}
              </div>

              <textarea
                rows={3}
                placeholder="Provide constructive clinical feedback, articulation notes, or exercise guidance for the patient..."
                value={clinicalNoteInput}
                onChange={(e) => setClinicalNoteInput(e.target.value)}
                className="w-full text-xs p-3 border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 transition-colors placeholder:text-slate-400"
              />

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
