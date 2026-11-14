export interface FluencyScoreInput {
  hasAnalysisCompleted: boolean;
  isInsufficientEvidence: boolean;
  hasMetrics: boolean;
  durationSec: number;
  wordCount?: number;
  activeSpeechDurationSec?: number;
  repCount: number;
  prolCount: number;
  blockCount: number;
  pauseCount?: number;
  wpm?: number;
  modelConfidence?: number | null;
  exerciseId?: string | null;
}

export interface FluencyScoreResult {
  available: boolean;
  percentage: number | null;
  status: string;
  scoringMethod: "fluent_speech_ratio_v1";
  exerciseScope: string;
  isClinicallyValidated: false;
  reasonUnavailable?: string;
}

export interface SessionComparisonResult {
  delta: number;
  direction: "up" | "down" | "same";
  text: string;
  isBaseline: boolean;
}

export interface VerifiedSpeechRateResult {
  wpm: number | null;
  articulationWpm: number | null;
  reliableWordCount: number | null;
  formula: string;
}

export interface SupportedPatternCounts {
  repCount: number;
  prolCount: number;
  blockCount: number;
  confirmedCount: number;
  modelPredictedCount: number;
  lowConfidenceExcludedCount: number;
}

const MIN_SUPPORTED_EVENT_CONFIDENCE = 0.55;
const MIN_OVERALL_ANALYSIS_CONFIDENCE = 0.55;

/**
 * Extracts supported speech pattern counts (Repetitions, Prolongations, Possible Blocks),
 * distinguishing SLP-confirmed events from model-predicted events and filtering out
 * low-confidence (< 0.55) unconfirmed noise.
 * Never converts 3-second experimental window predictions into event counts.
 * Never counts natural pauses or interjections as stuttering events.
 */
export function extractSupportedPatternCounts(
  aiAnalysisOrParams?: any,
  metricsArg?: any
): SupportedPatternCounts & { slpConfirmedCount: number; excludedLowConfidenceCount: number } {
  const hasWrapperKeys =
    aiAnalysisOrParams &&
    typeof aiAnalysisOrParams === "object" &&
    ("aiAnalysis" in aiAnalysisOrParams || "metrics" in aiAnalysisOrParams) &&
    metricsArg === undefined;

  const aiAnalysis = hasWrapperKeys ? aiAnalysisOrParams.aiAnalysis : aiAnalysisOrParams;
  const metrics = hasWrapperKeys ? aiAnalysisOrParams.metrics : metricsArg;

  let confirmedCount = 0;
  let modelPredictedCount = 0;
  let lowConfidenceExcludedCount = 0;

  const filterSupportedEvents = (events: any[] | undefined): number => {
    if (!Array.isArray(events) || events.length === 0) return -1;
    let count = 0;
    for (const ev of events) {
      if (!ev || ev.type === "pause" || ev.type === "natural_pause" || ev.type === "interjection") {
        continue;
      }
      const isConfirmed =
        ev.source === "slp_confirmed" || ev.reviewStatus === "slp_reviewed";
      const conf = typeof ev.confidence === "number" ? ev.confidence : 0.75;

      if (isConfirmed) {
        confirmedCount++;
        count++;
      } else if (conf >= MIN_SUPPORTED_EVENT_CONFIDENCE) {
        modelPredictedCount++;
        count++;
      } else {
        lowConfidenceExcludedCount++;
      }
    }
    return count;
  };

  const repFromEvents = filterSupportedEvents(aiAnalysis?.repetitions?.events);
  const prolFromEvents = filterSupportedEvents(aiAnalysis?.prolongations?.events);
  const blockFromEvents = filterSupportedEvents(aiAnalysis?.blocks?.events);

  const repCount =
    repFromEvents >= 0
      ? repFromEvents
      : Math.max(0, Math.round(Number(metrics?.repetitions ?? aiAnalysis?.repetitions?.count ?? 0) || 0));
  const prolCount =
    prolFromEvents >= 0
      ? prolFromEvents
      : Math.max(0, Math.round(Number(metrics?.prolongations ?? aiAnalysis?.prolongations?.count ?? 0) || 0));
  const blockCount =
    blockFromEvents >= 0
      ? blockFromEvents
      : Math.max(0, Math.round(Number(metrics?.blocks ?? aiAnalysis?.blocks?.count ?? 0) || 0));

  return {
    repCount,
    prolCount,
    blockCount,
    confirmedCount,
    slpConfirmedCount: confirmedCount,
    modelPredictedCount,
    lowConfidenceExcludedCount,
    excludedLowConfidenceCount: lowConfidenceExcludedCount,
  };
}

/**
 * Extracts reliable spoken word count from verbatim session transcript or validated acoustic analysis,
 * rejecting placeholder strings (such as "Speech practice recording") and accounting for repeated tokens.
 */
export function extractReliableSpokenWordCount(params: {
  transcriptText?: string | null;
  sessionTranscript?: string | null;
  observationTranscript?: string | null;
  aiAnalysis?: any;
  metrics?: any;
  aiWordCount?: number | null;
  acousticWordCount?: number | null;
}): number {
  const candidates = [
    params.transcriptText,
    params.sessionTranscript,
    params.observationTranscript,
    params.aiAnalysis?.transcript,
    params.metrics?.transcript,
  ];

  let sawPlaceholderOnly = false;

  for (const raw of candidates) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (
        lower === "speech practice recording" ||
        lower === "no spoken words transcribed" ||
        lower === "n/a"
      ) {
        sawPlaceholderOnly = true;
        continue;
      }
      const tokens = trimmed
        .split(/\s+/)
        .map((t) => t.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ""))
        .filter(Boolean);
      return tokens.length;
    }
  }

  if (sawPlaceholderOnly) {
    return 0;
  }

  const fallbackAcoustic =
    Number(params.acousticWordCount ?? params.aiAnalysis?.acousticAnalysis?.wordCount ?? params.aiWordCount ?? 0) || 0;
  if (fallbackAcoustic > 0) {
    return Math.round(fallbackAcoustic);
  }

  return 0;
}

/**
 * Verifies and calculates Speaking Rate (WPM) consistently against reliable spoken word count
 * and actual recording duration:
 *   Speaking Rate (WPM) = Math.round((reliableWordCount / durationSec) * 60)
 *
 * Ensures displayed WPM is 100% consistent with displayed Duration and Words Spoken.
 * Never invents missing values.
 */
export function calculateVerifiedSpeakingRate(params: {
  wordCount: number;
  durationSec: number;
  activeSpeechDurationSec?: number;
  storedWpm?: number;
}): VerifiedSpeechRateResult {
  const { wordCount, durationSec, activeSpeechDurationSec } = params;
  const safeDuration = Number(durationSec) || 0;
  const safeWords = Math.max(0, Math.round(Number(wordCount) || 0));

  if (safeDuration < 1 || safeWords < 1) {
    return {
      wpm: null,
      articulationWpm: null,
      reliableWordCount: safeWords >= 1 ? safeWords : null,
      formula: "Speaking Rate (WPM) = (spoken words ÷ total recording duration in seconds) × 60",
    };
  }

  const computedWpm = Math.round((safeWords / safeDuration) * 60);
  if (computedWpm <= 0 || computedWpm > 320) {
    return {
      wpm: null,
      articulationWpm: null,
      reliableWordCount: null,
      formula: "Speaking Rate (WPM) = (spoken words ÷ total recording duration in seconds) × 60",
    };
  }

  const safeActiveSec = Number(activeSpeechDurationSec) || 0;
  const computedArticulationWpm =
    safeActiveSec >= 1
      ? Math.min(350, Math.round((safeWords / safeActiveSec) * 60))
      : null;

  return {
    wpm: computedWpm,
    articulationWpm: computedArticulationWpm,
    reliableWordCount: safeWords,
    formula: "Speaking Rate (WPM) = (spoken words ÷ total recording duration in seconds) × 60",
  };
}

/**
 * Dynamically calculates the non-diagnostic Practice Fluency Score (`fluent_speech_ratio_v1`)
 * from actual, verified session analysis data.
 *
 * Documented Calculation:
 *   stammeringEvents = supportedRepetitions + supportedProlongations + supportedPossibleBlocks
 *   fluentUnits = Math.max(0, reliableWordCount - stammeringEvents)
 *   percentage = Math.round((fluentUnits / reliableWordCount) * 100)
 *
 * Documented Limitations & Safety Boundaries:
 * - Non-diagnostic practice indicator only (not a pass percentage, severity grade, or clinical diagnosis).
 * - Not clinically validated without Speech-Language Pathologist (SLP) review.
 * - Natural pauses are never counted in `stammeringEvents` and never reduce the score.
 * - Does not convert 3-second experimental window predictions into event counts.
 * - Returns `available: false` ("Score unavailable") if analysis is incomplete, confidence < 0.55,
 *   duration < 3s, active speech < 1.5s, or spoken word count < 3.
 */
export function calculateFluencyScore(params: FluencyScoreInput): FluencyScoreResult {
  const {
    hasAnalysisCompleted,
    isInsufficientEvidence,
    hasMetrics,
    durationSec,
    wordCount,
    activeSpeechDurationSec,
    repCount,
    prolCount,
    blockCount,
    modelConfidence,
    exerciseId,
  } = params;

  const exerciseScope = exerciseId ? `exercise:${exerciseId}` : "general_reading_practice";
  const safeDuration = Number(durationSec) || 0;
  const safeWords = Math.max(0, Math.round(Number(wordCount) || 0));
  const safeActiveSec =
    activeSpeechDurationSec !== undefined && activeSpeechDurationSec !== null
      ? Number(activeSpeechDurationSec)
      : null;

  if (!hasAnalysisCompleted || isInsufficientEvidence || !hasMetrics) {
    return {
      available: false,
      percentage: null,
      status: "Score unavailable",
      scoringMethod: "fluent_speech_ratio_v1",
      exerciseScope,
      isClinicallyValidated: false,
      reasonUnavailable: "Speech analysis is incomplete or audio evidence is insufficient.",
    };
  }

  if (
    typeof modelConfidence === "number" &&
    !Number.isNaN(modelConfidence) &&
    modelConfidence < MIN_OVERALL_ANALYSIS_CONFIDENCE
  ) {
    return {
      available: false,
      percentage: null,
      status: "Score unavailable",
      scoringMethod: "fluent_speech_ratio_v1",
      exerciseScope,
      isClinicallyValidated: false,
      reasonUnavailable: "Analysis model confidence is below the minimum reliability threshold.",
    };
  }

  if (!Number.isFinite(safeDuration) || safeDuration < 3) {
    return {
      available: false,
      percentage: null,
      status: "Score unavailable",
      scoringMethod: "fluent_speech_ratio_v1",
      exerciseScope,
      isClinicallyValidated: false,
      reasonUnavailable: "Recording must be at least 3 seconds long.",
    };
  }

  if (safeActiveSec !== null && safeActiveSec > 0 && safeActiveSec < 1.5) {
    return {
      available: false,
      percentage: null,
      status: "Score unavailable",
      scoringMethod: "fluent_speech_ratio_v1",
      exerciseScope,
      isClinicallyValidated: false,
      reasonUnavailable: "Insufficient active speech detected in recording.",
    };
  }

  if (safeWords < 3) {
    return {
      available: false,
      percentage: null,
      status: "Score unavailable",
      scoringMethod: "fluent_speech_ratio_v1",
      exerciseScope,
      isClinicallyValidated: false,
      reasonUnavailable: "Too few spoken words captured to compute a reliable fluency score.",
    };
  }

  const safeReps = Math.max(0, Math.round(Number(repCount) || 0));
  const safeProls = Math.max(0, Math.round(Number(prolCount) || 0));
  const safeBlocks = Math.max(0, Math.round(Number(blockCount) || 0));

  // Natural pauses are strictly excluded from stammering events
  const stammeringEvents = safeReps + safeProls + safeBlocks;
  const fluentUnits = Math.max(0, safeWords - stammeringEvents);
  const percentage = Math.max(0, Math.min(100, Math.round((fluentUnits / safeWords) * 100)));

  let status = "Steady Practice";
  if (percentage >= 90) {
    status = "Smooth Flow";
  } else if (percentage >= 75) {
    status = "Steady Practice";
  } else {
    status = "Building Rhythm";
  }

  return {
    available: true,
    percentage,
    status,
    scoringMethod: "fluent_speech_ratio_v1",
    exerciseScope,
    isClinicallyValidated: false,
  };
}

/**
 * Compares the current session Practice Fluency Score against the user's previous comparable
 * practice session.
 * - Requires both sessions to belong to the same exercise scope (`exerciseScope` match:
 *   same `exercise_id` or both general reading practice) and use the same scoring method.
 * - Returns `null` for a first-time user (when no prior comparable session exists), establishing
 *   the first valid session as the user's personal baseline without showing a comparison label.
 */
export function computeSessionComparison(
  current: FluencyScoreResult,
  previous: FluencyScoreResult | null | undefined
): SessionComparisonResult | null {
  if (
    !current.available ||
    current.percentage === null ||
    !previous ||
    !previous.available ||
    previous.percentage === null ||
    current.scoringMethod !== previous.scoringMethod ||
    current.exerciseScope !== previous.exerciseScope
  ) {
    return null;
  }

  const delta = current.percentage - previous.percentage;
  const absDelta = Math.abs(delta);
  const unit = absDelta === 1 ? "percentage point" : "percentage points";

  if (delta > 0) {
    return {
      delta,
      direction: "up",
      text: `${delta} ${unit} higher than your last session.`,
      isBaseline: false,
    };
  }
  if (delta < 0) {
    return {
      delta,
      direction: "down",
      text: `${absDelta} ${unit} lower than your last session.`,
      isBaseline: false,
    };
  }
  return {
    delta: 0,
    direction: "same",
    text: "Same score as your last session.",
    isBaseline: false,
  };
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Validates AI-generated feedback to ensure it contains no medical diagnosis,
 * promises of cure/recovery, penalties for natural pauses, or raw JSON/code blocks.
 */
export function isSafeValidatedAiFeedback(text: string): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length < 15 || trimmed.length > 1000) return false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.includes("```")) {
    return false;
  }
  const normalized = trimmed.replace(/\bnon-?diagnostic\b/gi, "").replace(/\bnot\s+a\s+(medical\s+)?diagnosis\b/gi, "");
  const forbiddenPatterns = [
    /\bdiagnos(is|ed|es|ing|tic)\b/i,
    /\bcure(d|s)?\b/i,
    /\bfully recovered\b/i,
    /\bguarantee(d)?\b/i,
    /\b(stuttering|speech)\s+disorder\b/i,
    /\b(mild|moderate|severe)\s+(stutter|stammer)(ing)?\b/i,
    /\byou\s+(have|suffer\s+from)\s+(a\s+)?(stutter|stammer|disorder)\b/i,
    /\bpathological\b/i,
    /\btoo many pauses\b/i,
    /\bpenaliz(e|ed) for paus/i,
  ];
  if (forbiddenPatterns.some((re) => re.test(normalized))) {
    return false;
  }
  if (
    /\bconfirmed\s+stutter(ing|s)?\b/i.test(normalized) &&
    !/\b(no|not|never|without)\s+confirmed\s+stutter(ing|s)?\b/i.test(normalized)
  ) {
    return false;
  }
  return true;
}

/**
 * Stricter safety validator for generated AI outputs that also guards against
 * fabricated progress/improvement claims when no supporting prior session history exists.
 */
export function isClinicallySafeText(
  text: string,
  options?: { allowHistoryClaim?: boolean }
): boolean {
  if (!isSafeValidatedAiFeedback(text)) return false;
  if (!options?.allowHistoryClaim) {
    const unsupportedProgressPatterns = [
      /\byou('ve| have)\s+(significantly\s+)?improved\b/i,
      /\bshows?\s+(clear\s+|significant\s+)?improvement\s+(over|since)\b/i,
      /\bmore\s+fluent\s+than\s+(last\s+time|previous|before)\b/i,
      /\bworse\s+than\s+(last\s+time|previous|before)\b/i,
    ];
    if (unsupportedProgressPatterns.some((re) => re.test(text))) {
      return false;
    }
  }
  return true;
}

/**
 * Builds short, supportive, personalized practice feedback containing:
 * 1. One positive observation.
 * 2. One area to focus on.
 * 3. One practical suggestion for the next practice.
 *
 * Shows a neutral fallback message if analysis data is insufficient or AI feedback providers are unavailable.
 * Never fabricates AI practice recommendations when providers fail.
 */
export function buildPracticeFeedbackText(params: {
  hasAnalysisCompleted: boolean;
  isInsufficientEvidence: boolean;
  aiAnalysis?: any;
  durationSec: number;
  activeSpeechDurationSec?: number | null;
  wpm: number | null;
  wordCount: number | null;
  repCount: number;
  prolCount: number;
  blockCount: number;
  modelConfidence?: number | null;
}): string {
  const {
    hasAnalysisCompleted,
    isInsufficientEvidence,
    aiAnalysis,
    durationSec,
    activeSpeechDurationSec,
    wpm,
    wordCount,
    repCount,
    prolCount,
    blockCount,
    modelConfidence,
  } = params;

  const isLowConfidence =
    typeof modelConfidence === "number" &&
    !Number.isNaN(modelConfidence) &&
    modelConfidence < MIN_OVERALL_ANALYSIS_CONFIDENCE;

  const isDirectAudioSession =
    aiAnalysis?.pipelineMode === "direct_audio" ||
    aiAnalysis?.acousticAnalysis?.pipelineMode === "direct_audio" ||
    (typeof activeSpeechDurationSec === "number" && activeSpeechDurationSec >= 1.5);

  const hasEnoughSpeechEvidence =
    (typeof wordCount === "number" && wordCount >= 3) || isDirectAudioSession;

  if (
    !hasAnalysisCompleted ||
    isInsufficientEvidence ||
    isLowConfidence ||
    durationSec < 3 ||
    !hasEnoughSpeechEvidence
  ) {
    return "There was not enough clear speech audio in this recording to generate detailed practice feedback. When you are ready for your next session, try reading the passage aloud at a comfortable volume in a quiet space.";
  }

  // 1. Check structured feedback fields if present on aiAnalysis (from Gemini)
  const posField =
    typeof aiAnalysis?.positiveObservation === "string"
      ? aiAnalysis.positiveObservation.trim()
      : "";
  const focusField =
    typeof aiAnalysis?.focusArea === "string" ? aiAnalysis.focusArea.trim() : "";
  const suggField =
    typeof aiAnalysis?.nextPracticeSuggestion === "string"
      ? aiAnalysis.nextPracticeSuggestion.trim()
      : "";

  if (posField && focusField && suggField) {
    const combinedStructured = `${posField} ${focusField} ${suggField}`.replace(/\s+/g, " ").trim();
    if (isSafeValidatedAiFeedback(combinedStructured)) {
      return splitSentences(combinedStructured).slice(0, 3).join(" ");
    }
  }

  // 2. Check patientFeedback + recommendationReason (from Gemini or partial Groq)
  const rawPositive =
    typeof aiAnalysis?.patientFeedback === "string"
      ? aiAnalysis.patientFeedback.trim()
      : "";
  const rawSuggestion =
    typeof aiAnalysis?.recommendationReason === "string"
      ? aiAnalysis.recommendationReason.trim()
      : "";

  const positiveSentences = isSafeValidatedAiFeedback(rawPositive)
    ? splitSentences(rawPositive)
    : [];
  const suggestionSentences = isSafeValidatedAiFeedback(rawSuggestion)
    ? splitSentences(rawSuggestion)
    : [];

  if (positiveSentences.length >= 2) {
    return positiveSentences.slice(0, 3).join(" ");
  }

  if (positiveSentences.length === 1 && suggestionSentences.length >= 1) {
    const first = positiveSentences[0];
    const next = suggestionSentences.find(
      (s) => s.toLowerCase() !== first.toLowerCase()
    );
    if (next) {
      return `${first} ${next}`;
    }
    return first;
  }

  if (positiveSentences.length === 1) {
    return positiveSentences[0];
  }

  // 3. When AI feedback providers were unavailable in the direct-audio pipeline,
  // NEVER fabricate AI coaching or exercise recommendations — return factual status only.
  const safeReps = Math.max(0, Number(repCount) || 0);
  const safeProls = Math.max(0, Number(prolCount) || 0);
  const safeBlocks = Math.max(0, Number(blockCount) || 0);
  const activeSecDisplay =
    typeof activeSpeechDurationSec === "number" && activeSpeechDurationSec > 0
      ? `${activeSpeechDurationSec.toFixed(1)}s active speech`
      : `${durationSec}s recording`;

  if (
    aiAnalysis?.feedbackStatus === "unavailable" ||
    aiAnalysis?.aiFeedbackAvailable === false ||
    isDirectAudioSession
  ) {
    return `AI personalized feedback is currently unavailable. Your measured direct-audio observations (${activeSecDisplay}, ${safeReps} repetition indicator(s), ${safeProls} prolongation indicator(s), ${safeBlocks} possible block(s)) have been preserved for your session history and SLP review.`;
  }

  // 4. Legacy non-direct-audio fallback (strictly for historical sessions missing AI fields):
  const positiveObservation =
    wordCount && wordCount >= 3
      ? wpm && wpm >= 90 && wpm <= 160
        ? `You maintained a steady speaking rate of ${wpm} WPM across ${wordCount} words.`
        : `You completed ${wordCount} spoken words over ${durationSec} seconds of active practice.`
      : `Acoustic analysis processed ${activeSecDisplay} in this ${durationSec}-second recording.`;

  if (safeBlocks > 0) {
    const focusArea = `Our analysis noted ${safeBlocks} possible ${safeBlocks === 1 ? "block" : "blocks"} where phrase initiation felt interrupted.`;
    const suggestion =
      "In your next practice, try Easy Onset & Gentle Voicing by releasing a soft breath just before starting the first sound of each sentence.";
    return `${positiveObservation} ${focusArea} ${suggestion}`;
  }

  if (safeReps > 0) {
    const focusArea = `A good area to focus on next is smoothing out sound and syllable transitions (${safeReps} ${safeReps === 1 ? "repetition" : "repetitions"} observed).`;
    const suggestion =
      "For your next session, try slowing down slightly at phrase starts using a gentle vocal onset.";
    return `${positiveObservation} ${focusArea} ${suggestion}`;
  }

  if (safeProls > 0) {
    const focusArea = `Your next focus area is maintaining relaxed transitions between stretched sounds (${safeProls} prolonged ${safeProls === 1 ? "sound" : "sounds"} observed).`;
    const suggestion =
      "Try practicing Prolonged Vowel Phonation with smooth, continuous airflow as you move from one sound to the next.";
    return `${positiveObservation} ${focusArea} ${suggestion}`;
  }

  const focusArea =
    wpm && (wpm < 90 || wpm > 165)
      ? "Your next focus area is keeping an even, comfortable cadence across longer sentences."
      : "Your speech showed smooth acoustic flow with no repetitions, prolongations, or blocks detected.";
  const suggestion =
    "In your next session, continue taking a calm breath before each phrase to support steady, relaxed pacing.";

  return `${positiveObservation} ${focusArea} ${suggestion}`;
}
