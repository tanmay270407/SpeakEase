import { useEffect, useState } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  CheckCircle,
  Clock,
  Activity,
  AlertCircle,
  Loader2,
  RotateCcw,
  FileText,
  MessageSquare,
} from "lucide-react";
import { AudioPlayer } from "../../components/AudioPlayer";
import { Button } from "../../components/ui/Button";
import { useAuth } from "../../contexts/AuthContext";
import { supabase } from "../../lib/supabase";
import { formatDuration } from "../../lib/utils";
import { extractSlpReviewDecision } from "../../services/ai/clinicalAssistantContext";
import {
  calculateFluencyScore,
  calculateVerifiedSpeakingRate,
  computeSessionComparison,
  buildPracticeFeedbackText,
  extractSupportedPatternCounts,
  extractReliableSpokenWordCount,
  type FluencyScoreResult,
} from "../../lib/practiceFluency";

export {
  calculateFluencyScore,
  calculateVerifiedSpeakingRate,
  computeSessionComparison,
  buildPracticeFeedbackText,
  extractSupportedPatternCounts,
  extractReliableSpokenWordCount,
};

function parseClockStringToSeconds(str: string): number {
  const clean = str.replace(/[^0-9:.]/g, "");
  if (!clean) return NaN;
  const parts = clean.split(":");
  if (parts.length === 2) {
    const min = parseFloat(parts[0]);
    const sec = parseFloat(parts[1]);
    return !isNaN(min) && !isNaN(sec) ? min * 60 + sec : NaN;
  }
  const direct = parseFloat(clean);
  return isNaN(direct) ? NaN : direct;
}

export function parseEventTimestamps(evt: any): { startTimeSec: number; endTimeSec: number } {
  let start = NaN;
  let end = NaN;

  if (typeof evt.startTimeSec === "number" && !isNaN(evt.startTimeSec)) {
    start = evt.startTimeSec;
  } else if (typeof evt.startTime === "number" && !isNaN(evt.startTime)) {
    start = evt.startTime;
  } else if (typeof evt.startTimeSec === "string") {
    start = parseFloat(evt.startTimeSec);
  } else if (typeof evt.startTime === "string") {
    start = parseFloat(evt.startTime);
  }

  if (typeof evt.endTimeSec === "number" && !isNaN(evt.endTimeSec)) {
    end = evt.endTimeSec;
  } else if (typeof evt.endTime === "number" && !isNaN(evt.endTime)) {
    end = evt.endTime;
  } else if (typeof evt.endTimeSec === "string") {
    end = parseFloat(evt.endTimeSec);
  } else if (typeof evt.endTime === "string") {
    end = parseFloat(evt.endTime);
  }

  if (isNaN(start) && typeof evt.timestamp === "string") {
    const parts = evt.timestamp.split("-").map((s: string) => s.trim());
    if (parts[0]) start = parseClockStringToSeconds(parts[0]);
    if (parts[1] && isNaN(end)) end = parseClockStringToSeconds(parts[1]);
  }

  if (isNaN(end) || end <= start) {
    const dur =
      typeof evt.durationSec === "number"
        ? evt.durationSec
        : typeof evt.duration === "number"
        ? evt.duration
        : parseFloat(evt.duration || "0.8");
    end = (isNaN(start) ? 0 : start) + (isNaN(dur) || dur <= 0 ? 0.8 : dur);
  }

  const safeStart = isNaN(start) ? 0 : Math.max(0, start);
  const safeEnd =
    isNaN(end) || end <= safeStart ? safeStart + 0.8 : Math.max(safeStart + 0.2, end);

  return {
    startTimeSec: safeStart,
    endTimeSec: safeEnd,
  };
}

export function SessionResultPage() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  useAuth();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [session, setSession] = useState<any>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<any>(null);
  const [observation, setObservation] = useState<any>(null);
  const [aiAnalysis, setAiAnalysis] = useState<any>(null);
  const [clinicianNote, setClinicianNote] = useState<any>(null);
  const [previousFluency, setPreviousFluency] = useState<FluencyScoreResult | null>(null);
  const [previousSummary, setPreviousSummary] = useState<{
    durationSec: number;
    activeSpeechSec: number | null;
    repCount: number;
    prolCount: number;
    blockCount: number;
  } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [analysisTimeout, setAnalysisTimeout] = useState(false);

  const loadResults = async (silent: boolean = false) => {
    try {
      if (!silent) setLoading(true);
      if (!sessionId) throw new Error("No session ID provided.");

      const [sessionRes, metricsRes, obsRes, noteRes] = await Promise.all([
        (supabase.from("sessions") as any).select("*").eq("id", sessionId).single(),
        (supabase.from("speech_metrics") as any).select("*").eq("session_id", sessionId).maybeSingle(),
        (supabase.from("ai_observations") as any).select("*").eq("session_id", sessionId).maybeSingle(),
        (supabase.from("clinician_notes") as any)
          .select("*")
          .eq("session_id", sessionId)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

      if (sessionRes.error) throw sessionRes.error;

      const currentSession = sessionRes.data;
      setSession(currentSession);

      if (metricsRes.data) {
        setMetrics(metricsRes.data.metrics || metricsRes.data);
      } else {
        setMetrics(null);
      }

      if (obsRes.data) {
        setObservation(obsRes.data.observation_text || obsRes.data.observation);
        setAiAnalysis(
          obsRes.data.ai_analysis ||
            (obsRes.data.practice_focus ? obsRes.data : null) ||
            currentSession?.ai_analysis ||
            null
        );
      } else {
        setObservation(null);
        setAiAnalysis(currentSession?.ai_analysis || null);
      }

      setClinicianNote(noteRes.data || null);

      // Load immediately preceding comparable completed session for the same user
      if (currentSession?.user_id && currentSession?.created_at) {
        try {
          const { data: prevSessions } = await (supabase.from("sessions") as any)
            .select("id, duration, transcript, exercise_id, analysis_status, ai_analysis, created_at")
            .eq("user_id", currentSession.user_id)
            .eq("analysis_status", "completed")
            .neq("id", sessionId)
            .lt("created_at", currentSession.created_at)
            .order("created_at", { ascending: false })
            .limit(10);

          const currentExerciseScope = currentSession.exercise_id || null;
          const prevSession = Array.isArray(prevSessions)
            ? prevSessions.find(
                (s: any) => (s.exercise_id || null) === currentExerciseScope
              ) || null
            : null;

          if (prevSession) {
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

            const prevMetrics = prevMetricsRes.data ? prevMetricsRes.data.metrics || prevMetricsRes.data : null;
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
              prevAi?.acousticAnalysis?.activeSpeechDurationSec ??
              null;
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
              activeSpeechDurationSec: prevActiveSec ?? undefined,
              repCount: prevPatterns.repCount,
              prolCount: prevPatterns.prolCount,
              blockCount: prevPatterns.blockCount,
              modelConfidence: prevConfidence,
              exerciseId: prevSession.exercise_id,
            });
            setPreviousFluency(prevScore);
            setPreviousSummary({
              durationSec: Number(prevSession.duration) || 0,
              activeSpeechSec: typeof prevActiveSec === "number" ? prevActiveSec : null,
              repCount: prevPatterns.repCount,
              prolCount: prevPatterns.prolCount,
              blockCount: prevPatterns.blockCount,
            });
          } else {
            setPreviousFluency(null);
            setPreviousSummary(null);
          }
        } catch (prevErr) {
          console.warn("Could not load previous session for comparison:", prevErr);
          setPreviousFluency(null);
          setPreviousSummary(null);
        }
      } else {
        setPreviousFluency(null);
        setPreviousSummary(null);
      }
    } catch (err: any) {
      console.error(err);
      if (!silent) setError(err.message || "Failed to load session results.");
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    loadResults();
  }, [sessionId]);

  useEffect(() => {
    const isAnalyzing =
      session?.analysis_status === "analyzing" ||
      session?.analysis_status === "processing" ||
      session?.analysis_status === "saving";
    if (!isAnalyzing) {
      setAnalysisTimeout(false);
      return;
    }

    const timeout = setTimeout(() => {
      setAnalysisTimeout(true);
    }, 30000);

    const interval = setInterval(() => {
      loadResults(true);
    }, 2500);

    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [session?.analysis_status, sessionId]);

  const handleRetryAnalysis = async () => {
    if (!sessionId) return;
    try {
      setRetrying(true);
      setRetryError(null);
      const {
        data: { session: authSession },
      } = await supabase.auth.getSession();
      if (!authSession?.access_token) throw new Error("Not authenticated");

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort("request_timeout"), 90000);

      let response: Response;
      try {
        response = await fetch(`/api/sessions/${sessionId}/retry-analysis`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authSession.access_token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const rawText = await response.text();
      let parsedJson: any = null;
      if (contentType.includes("application/json")) {
        try {
          parsedJson = rawText ? JSON.parse(rawText) : null;
        } catch (_) {
          parsedJson = null;
        }
      }

      if (!response.ok) {
        throw new Error(
          parsedJson?.error ||
            parsedJson?.details ||
            `Speech analysis failed (HTTP ${response.status}).`
        );
      }

      if (!contentType.includes("application/json") || !parsedJson || !parsedJson.success) {
        throw new Error(
          parsedJson?.error ||
            "The speech analysis server returned an unexpected response format. Please try again."
        );
      }

      await loadResults();
    } catch (err: any) {
      console.warn("Retry analysis notice:", err);
      const isAbort =
        err === "request_timeout" ||
        err?.name === "AbortError" ||
        err?.name === "TimeoutError" ||
        (typeof err?.message === "string" && err.message.toLowerCase().includes("aborted"));
      setRetryError(
        isAbort
          ? "Speech analysis timed out. Your recording is safely saved—please try again."
          : err?.message || "Speech analysis is temporarily unavailable."
      );
    } finally {
      setRetrying(false);
    }
  };

  const handleAudioDurationLoaded = (audioDur: number) => {
    if (audioDur > 0) {
      const rounded = audioDur < 1 ? 1 : Math.round(audioDur);
      setSession((prev: any) => {
        if (!prev) return prev;
        if (prev.duration !== rounded) {
          (supabase.from("sessions") as any)
            .update({ duration: rounded })
            .eq("id", sessionId)
            .then(() => {})
            .catch((err: any) => console.warn("Failed to update session duration in db:", err));
          return { ...prev, duration: rounded };
        }
        return prev;
      });
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[380px] space-y-3">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
        <p className="text-sm text-slate-500">Loading session results...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="max-w-xl mx-auto py-16 px-4">
        <div className="p-6 rounded-2xl border border-red-200/80 bg-white text-center space-y-4 shadow-2xs">
          <AlertCircle className="w-7 h-7 text-red-600 mx-auto" />
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">Unable to load session</h2>
            <p className="text-sm text-slate-600">{error}</p>
          </div>
          <Link
            to="/dashboard"
            className="inline-flex h-10 px-5 py-2 border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-xl items-center justify-center text-xs font-semibold transition-colors bg-white"
          >
            Return to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  const isAnalyzing =
    !analysisTimeout &&
    (retrying ||
      session?.analysis_status === "analyzing" ||
      session?.analysis_status === "processing" ||
      session?.analysis_status === "saving");
  const hasAnalysisCompleted =
    !isAnalyzing &&
    !audioError &&
    session?.analysis_status !== "failed" &&
    (metrics !== null || session?.analysis_status === "completed");

  const transcriptText =
    session?.transcript || aiAnalysis?.transcript || metrics?.transcript || observation?.transcript;

  const supportedPatterns = extractSupportedPatternCounts(aiAnalysis, metrics);
  const repCount = supportedPatterns.repCount;
  const prolCount = supportedPatterns.prolCount;
  const blockCount = supportedPatterns.blockCount;

  const rawWordCount = extractReliableSpokenWordCount({
    transcriptText,
    aiWordCount: aiAnalysis?.speechRate?.wordCount,
    acousticWordCount: aiAnalysis?.acousticAnalysis?.wordCount,
  });

  const durationSec = Number(session?.duration) || 0;
  const speechTiming = aiAnalysis?.speechTiming || aiAnalysis?.acousticAnalysis?.speechTiming || null;
  const pauseMeasurements = aiAnalysis?.pauseMeasurements || aiAnalysis?.acousticAnalysis?.pauseMetrics || aiAnalysis?.pauses?.metrics || null;
  const activeSpeechDurationSec =
    speechTiming?.activeSpeechDurationSec ??
    aiAnalysis?.acousticAnalysis?.activeSpeechDurationSec ??
    null;
  const pauseCount = Number(pauseMeasurements?.pauseCount ?? metrics?.pauses ?? aiAnalysis?.pauses?.count ?? 0) || 0;
  const isDirectAudioMode =
    aiAnalysis?.pipelineMode === "direct_audio" ||
    aiAnalysis?.acousticAnalysis?.pipelineMode === "direct_audio" ||
    speechTiming !== null;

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
    exerciseId: session?.exercise_id,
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

  const slpRev = extractSlpReviewDecision(aiAnalysis, clinicianNote);
  const isSlpApprovedOrModified = slpRev.decision === "approved" || slpRev.decision === "modified";
  const effectiveNextExercise = isSlpApprovedOrModified
    ? slpRev.approvedExercise || aiAnalysis?.recommendedExercise || session?.recommended_exercise
    : aiAnalysis?.recommendedExercise || session?.recommended_exercise;
  const effectiveNextFocus = isSlpApprovedOrModified
    ? slpRev.approvedFocus || aiAnalysis?.practiceFocus || session?.practice_focus
    : aiAnalysis?.practiceFocus || session?.practice_focus;
  const effectiveNextDuration = isSlpApprovedOrModified
    ? slpRev.approvedDuration || aiAnalysis?.recommendedDuration || session?.recommended_duration
    : aiAnalysis?.recommendedDuration || session?.recommended_duration;

  if (isAnalyzing) {
    return (
      <div className="max-w-xl mx-auto py-20 px-4 text-center space-y-4">
        <div className="w-11 h-11 rounded-full bg-indigo-50 flex items-center justify-center mx-auto">
          <Loader2 className="w-5 h-5 text-indigo-600 animate-spin" />
        </div>
        <h1 className="text-lg font-semibold text-slate-900">Analyzing your practice...</h1>
        <p className="text-xs font-mono tabular-nums text-slate-400">
          Duration: {session ? formatDuration(session.duration) : "00:00"}
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-xl mx-auto py-8 px-4 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <CheckCircle className="w-5 h-5 text-indigo-600 shrink-0" />
          <h1 className="text-lg sm:text-xl font-semibold text-slate-900">
            Practice Session Complete
          </h1>
        </div>
        {!hasAnalysisCompleted && (
          <Button
            variant="outline"
            size="sm"
            onClick={handleRetryAnalysis}
            disabled={retrying}
            className="h-8 px-3 text-xs gap-1.5 rounded-xl bg-white"
          >
            {retrying ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
            ) : (
              <RotateCcw className="w-3.5 h-3.5 text-indigo-600" />
            )}
            <span>Retry Analysis</span>
          </Button>
        )}
      </div>

      {retryError && <p className="text-xs text-red-600">{retryError}</p>}

      {/* 1. PRACTICE SUMMARY */}
      {isDirectAudioMode || verifiedRate.wpm === null ? (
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
              <span className="text-xs text-slate-500">Active Speech</span>
              <Activity className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            </div>
            <p className="text-lg sm:text-xl font-semibold text-slate-900 tabular-nums">
              {typeof activeSpeechDurationSec === "number" ? `${activeSpeechDurationSec.toFixed(1)}s` : "—"}
            </p>
          </div>

          <div className="p-4 rounded-2xl border border-slate-200/80 bg-white shadow-2xs">
            <div className="flex items-center justify-between text-slate-400 mb-1">
              <span className="text-xs text-slate-500">Natural Pauses</span>
              <FileText className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            </div>
            <p className="text-lg sm:text-xl font-semibold text-slate-900 tabular-nums">
              {hasAnalysisCompleted ? pauseCount : "—"}
            </p>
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

      {/* 2. YOUR RECORDING */}
      <section aria-label="Your Recording">
        <AudioPlayer
          sessionId={sessionId!}
          initialDuration={session?.duration}
          onDurationLoaded={handleAudioDurationLoaded}
          onError={(err) => setAudioError(err)}
        />
      </section>

      {/* 3. PRACTICE FLUENCY SCORE (Legacy transcript sessions only) */}
      {!isDirectAudioMode && (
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
      )}

      {/* 4. SPEECH PATTERNS (Repetitions, Prolongations, Possible Blocks) */}
      <section
        aria-label="Speech Patterns"
        className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Speech Pattern Indicators</h2>
          <span className="text-[11px] text-slate-400">Non-diagnostic acoustic summary</span>
        </div>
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
        {isDirectAudioMode && previousSummary && (
          <p className="text-xs text-slate-500 pt-1">
            Prior practice session: {formatDuration(previousSummary.durationSec)}
            {previousSummary.activeSpeechSec !== null ? ` (${previousSummary.activeSpeechSec.toFixed(1)}s active)` : ""}
            {" · "}Rep {previousSummary.repCount} · Prol {previousSummary.prolCount} · Blocks {previousSummary.blockCount}
          </p>
        )}
      </section>

      {/* YOUR PRACTICE FEEDBACK */}
      <section
        aria-label="Your Practice Feedback"
        className="p-5 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Your Practice Feedback</h2>
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
            AI-Generated Guidance
          </span>
        </div>
        <p className="text-sm text-slate-600 leading-relaxed">{practiceFeedbackText}</p>
        {hasAnalysisCompleted &&
          aiAnalysis?.patientFriendlyExplanation &&
          aiAnalysis.patientFriendlyExplanation !== practiceFeedbackText && (
            <p className="text-xs text-slate-500 leading-relaxed pt-1 border-t border-slate-100">
              {aiAnalysis.patientFriendlyExplanation}
            </p>
          )}
        {hasAnalysisCompleted &&
          (slpRev.decision === "rejected" ? (
            <div className="pt-2 border-t border-slate-100 text-xs text-slate-500 italic">
              Your clinician has reviewed this session and is guiding your next practice focus directly below.
            </div>
          ) : (
            effectiveNextExercise &&
            aiAnalysis?.feedbackStatus !== "unavailable" && (
              <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-slate-600">
                  {isSlpApprovedOrModified ? "SLP-Approved Next Practice: " : "Suggested Next Practice: "}
                  <strong className="font-semibold text-slate-900">{effectiveNextExercise}</strong>
                  {effectiveNextDuration ? ` (${effectiveNextDuration} min)` : ""}
                </span>
                {effectiveNextFocus && (
                  <span className="text-indigo-600 font-medium">{effectiveNextFocus}</span>
                )}
              </div>
            )
          ))}
      </section>

      {/* SLP CLINICAL REVIEW & FEEDBACK */}
      {(clinicianNote || slpRev.decision !== "pending") && (
        <section
          aria-label="SLP Clinical Feedback"
          className="p-5 rounded-2xl border border-teal-200 bg-teal-50/50 shadow-2xs space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-teal-950 flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-teal-600" />
              Clinician Review & Guidance
            </h2>
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-teal-100 text-teal-800">
              {slpRev.decision === "modified"
                ? "SLP Modified & Reviewed"
                : slpRev.decision === "approved"
                ? "SLP Approved & Reviewed"
                : "Reviewed by SLP"}
            </span>
          </div>
          {slpRev.slpGuidance && (
            <p className="text-xs font-medium text-teal-900 bg-white/80 p-2.5 rounded-lg border border-teal-100">
              {slpRev.slpGuidance}
            </p>
          )}
          {clinicianNote?.note && (
            <p className="text-sm text-teal-950 leading-relaxed whitespace-pre-wrap">
              {clinicianNote.note}
            </p>
          )}
        </section>
      )}

      {/* START PRACTICE AGAIN BUTTON */}
      <div className="pt-1">
        <Button
          type="button"
          onClick={() => navigate("/practice")}
          className="w-full h-11 rounded-2xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold shadow-2xs transition-colors"
        >
          Start Practice Again
        </Button>
      </div>
    </div>
  );
}


