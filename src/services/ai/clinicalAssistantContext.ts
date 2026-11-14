export interface SlpSuggestionReview {
  decision: "approved" | "modified" | "rejected" | "pending";
  approvedFocus: string | null;
  approvedExercise: string | null;
  approvedDuration: number | null;
  slpGuidance: string | null;
  reviewedAt: string | null;
  reviewedBySlpId?: string | null;
}

export interface StructuredDirectAudioSessionRecord {
  session_id: string;
  patient_id: string;
  patient_name: string;
  created_at: string;
  duration_sec: number;
  review_status: string;
  analysis_status: string;
  exercise_name: string;
  exercise_category: string | null;
  pipeline_mode: "direct_audio" | "legacy";
  measured_acoustic_data: {
    audio_duration_sec: number;
    active_speech_duration_sec: number | null;
    speech_ratio_percent: number | null;
    speech_segments_count: number | null;
    longest_continuous_speech_sec: number | null;
    estimated_syllable_rate_per_sec: number | null;
    pause_metrics: {
      pause_count: number;
      total_pause_duration_sec: number | null;
      mean_pause_duration_sec: number | null;
      longest_pause_sec: number | null;
      pause_frequency_per_min: number | null;
    };
    spectral_features: {
      snr_db: number | null;
      voiced_ratio_percent: number | null;
      energy_stability_percent: number | null;
      speech_band_energy_ratio: number | null;
      mean_spectral_flatness: number | null;
      spectral_flux_mean: number | null;
    };
    acoustic_pattern_indicators: {
      repetitions: number;
      sound_repetitions: number | null;
      syllable_repetitions: number | null;
      prolongations: number;
      possible_blocks: number;
      natural_pauses: number;
      confirmation_status: "unconfirmed_indicators_require_slp_review";
      events_preview: Array<{
        type: string;
        category: string;
        timestamp: string;
        confidence: number | null;
        evidence: string | null;
      }>;
    };
    audio_quality_warnings: string[];
    processing_status: string;
    speech_rate_wpm: number | null;
  };
  ai_interpretations: {
    feedback_status: "completed" | "partial_groq_only" | "unavailable";
    groq_pattern_summary: string | null;
    groq_structured_observations: any[];
    gemini_positive_observation: string | null;
    gemini_focus_area: string | null;
    gemini_next_practice_suggestion: string | null;
    patient_feedback: string | null;
    patient_friendly_explanation: string | null;
    slp_summary: string | null;
    practice_focus: string | null;
    recommended_exercise: string | null;
    recommended_duration: number | null;
    recommendation_reason: string | null;
    requires_slp_review: boolean;
    model_prediction: {
      supported: boolean;
      predicted_labels: string[];
      processed_windows: number | null;
      uncalibrated_notice: string;
    } | null;
  };
  slp_review: SlpSuggestionReview & {
    clinician_note: string | null;
  };
}

function firstRelation<T>(val: T | T[] | null | undefined): T | null {
  if (!val) return null;
  return Array.isArray(val) ? (val[0] ?? null) : val;
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function extractSlpReviewDecision(
  aiAnalysis: any,
  noteRow: any
): SlpSuggestionReview {
  const fromNote = noteRow?.slp_decision && typeof noteRow.slp_decision === "object"
    ? noteRow.slp_decision
    : null;
  const fromAi = aiAnalysis?.slpReview && typeof aiAnalysis.slpReview === "object"
    ? aiAnalysis.slpReview
    : null;
  const src = fromAi || fromNote || null;

  const rawDecision = src?.decision;
  const decision: SlpSuggestionReview["decision"] =
    rawDecision === "approved" || rawDecision === "modified" || rawDecision === "rejected"
      ? rawDecision
      : "pending";

  return {
    decision,
    approvedFocus: typeof src?.approvedFocus === "string" ? src.approvedFocus : null,
    approvedExercise: typeof src?.approvedExercise === "string" ? src.approvedExercise : null,
    approvedDuration: toFiniteNumber(src?.approvedDuration),
    slpGuidance: typeof src?.slpGuidance === "string" ? src.slpGuidance : null,
    reviewedAt: typeof src?.reviewedAt === "string" ? src.reviewedAt : (noteRow?.updated_at || null),
    reviewedBySlpId: typeof src?.reviewedBySlpId === "string" ? src.reviewedBySlpId : null,
  };
}

/**
 * Formats a raw session row (with metrics, AI observations, clinician notes) into
 * a privacy-safe structured clinical record. Never includes raw audio buffers or API keys.
 */
export function formatSessionForAssistant(s: any): StructuredDirectAudioSessionRecord {
  const metrics = firstRelation<any>(s.speech_metrics);
  const obs = firstRelation<any>(s.ai_observations);
  const note = firstRelation<any>(s.clinician_notes);
  const aiAnalysis = obs?.ai_analysis || s.ai_analysis || null;
  const acoustic = aiAnalysis?.acousticAnalysis || null;
  const timing = aiAnalysis?.speechTiming || acoustic?.speechTiming || null;
  const pauseObj = aiAnalysis?.pauseMeasurements || acoustic?.pauseMetrics || aiAnalysis?.pauses?.metrics || null;
  const spectral = aiAnalysis?.spectralFeatures || acoustic?.spectralFeatures || null;

  const isDirectAudio =
    aiAnalysis?.pipelineMode === "direct_audio" ||
    acoustic?.pipelineMode === "direct_audio" ||
    timing !== null;

  const durationSec = toFiniteNumber(aiAnalysis?.audioDurationSec) ?? toFiniteNumber(s.duration) ?? 0;
  const repCount =
    toFiniteNumber(metrics?.repetitions) ??
    toFiniteNumber(aiAnalysis?.repetitions?.count) ??
    toFiniteNumber(acoustic?.repetitionsCount) ??
    0;
  const prolCount =
    toFiniteNumber(metrics?.prolongations) ??
    toFiniteNumber(aiAnalysis?.prolongations?.count) ??
    toFiniteNumber(acoustic?.prolongationsCount) ??
    0;
  const blockCount =
    toFiniteNumber(metrics?.blocks) ??
    toFiniteNumber(aiAnalysis?.blocks?.count) ??
    toFiniteNumber(acoustic?.blocksCount) ??
    0;
  const pauseCount =
    toFiniteNumber(pauseObj?.pauseCount) ??
    toFiniteNumber(metrics?.pauses) ??
    toFiniteNumber(aiAnalysis?.pauses?.count) ??
    0;

  const feedbackStatusRaw = aiAnalysis?.feedbackStatus;
  const feedbackStatus: "completed" | "partial_groq_only" | "unavailable" =
    feedbackStatusRaw === "completed" || feedbackStatusRaw === "partial_groq_only"
      ? feedbackStatusRaw
      : obs?.patient_feedback || aiAnalysis?.patientFeedback
      ? "completed"
      : aiAnalysis?.groqSummary
      ? "partial_groq_only"
      : "unavailable";

  const rawEvents = Array.isArray(aiAnalysis?.detectedAcousticPatterns)
    ? aiAnalysis.detectedAcousticPatterns
    : Array.isArray(acoustic?.events)
    ? acoustic.events
    : [];

  const eventsPreview = rawEvents.slice(0, 12).map((ev: any) => ({
    type: String(ev.type || "acoustic_indicator"),
    category: String(ev.category || "indicator"),
    timestamp: String(
      ev.timestamp ||
        (typeof ev.startTimeSec === "number"
          ? `${ev.startTimeSec.toFixed(1)}s–${(ev.endTimeSec ?? ev.startTimeSec).toFixed(1)}s`
          : "unspecified")
    ),
    confidence: toFiniteNumber(ev.confidence),
    evidence: typeof ev.evidence === "string" ? ev.evidence : null,
  }));

  const warnings: string[] = Array.isArray(aiAnalysis?.audioQualityWarnings)
    ? aiAnalysis.audioQualityWarnings.filter((w: any) => typeof w === "string")
    : [];

  const modelPred = aiAnalysis?.modelPrediction || null;
  const slpDecision = extractSlpReviewDecision(aiAnalysis, note);

  return {
    session_id: s.id,
    patient_id: s.user_id,
    patient_name: s.profiles?.full_name || "Patient",
    created_at: s.created_at,
    duration_sec: durationSec,
    review_status: s.review_status || "NOT_REVIEWED",
    analysis_status: s.analysis_status || "completed",
    exercise_name: s.exercises?.name || s.passage_title || "General Speech Practice",
    exercise_category: s.exercises?.category || null,
    pipeline_mode: isDirectAudio ? "direct_audio" : "legacy",
    measured_acoustic_data: {
      audio_duration_sec: durationSec,
      active_speech_duration_sec: toFiniteNumber(timing?.activeSpeechDurationSec),
      speech_ratio_percent: toFiniteNumber(timing?.speechRatioPercent),
      speech_segments_count: toFiniteNumber(timing?.speechSegmentsCount),
      longest_continuous_speech_sec: toFiniteNumber(timing?.longestContinuousSpeechSec),
      estimated_syllable_rate_per_sec: toFiniteNumber(timing?.estimatedSyllableRatePerSec),
      pause_metrics: {
        pause_count: pauseCount,
        total_pause_duration_sec: toFiniteNumber(pauseObj?.totalPauseDurationSec),
        mean_pause_duration_sec: toFiniteNumber(pauseObj?.meanPauseDurationSec),
        longest_pause_sec: toFiniteNumber(pauseObj?.longestPauseSec),
        pause_frequency_per_min: toFiniteNumber(pauseObj?.pauseFrequencyPerMin),
      },
      spectral_features: {
        snr_db: toFiniteNumber(spectral?.snrDb),
        voiced_ratio_percent: toFiniteNumber(spectral?.voicedRatioPercent),
        energy_stability_percent: toFiniteNumber(spectral?.energyStabilityPercent),
        speech_band_energy_ratio: toFiniteNumber(spectral?.speechBandEnergyRatio),
        mean_spectral_flatness: toFiniteNumber(spectral?.meanSpectralFlatness),
        spectral_flux_mean: toFiniteNumber(spectral?.spectralFluxMean),
      },
      acoustic_pattern_indicators: {
        repetitions: repCount,
        sound_repetitions: toFiniteNumber(metrics?.sound_repetitions) ?? toFiniteNumber(aiAnalysis?.multiLabelCounts?.sound_repetition),
        syllable_repetitions: toFiniteNumber(metrics?.syllable_repetitions) ?? toFiniteNumber(aiAnalysis?.multiLabelCounts?.syllable_repetition),
        prolongations: prolCount,
        possible_blocks: blockCount,
        natural_pauses: pauseCount,
        confirmation_status: "unconfirmed_indicators_require_slp_review",
        events_preview: eventsPreview,
      },
      audio_quality_warnings: warnings,
      processing_status: String(aiAnalysis?.processingStatus || s.analysis_status || "completed"),
      speech_rate_wpm: isDirectAudio ? null : toFiniteNumber(metrics?.speech_rate),
    },
    ai_interpretations: {
      feedback_status: feedbackStatus,
      groq_pattern_summary: typeof aiAnalysis?.groqSummary === "string" ? aiAnalysis.groqSummary : null,
      groq_structured_observations: Array.isArray(aiAnalysis?.groqStructuredObservations)
        ? aiAnalysis.groqStructuredObservations.slice(0, 8)
        : [],
      gemini_positive_observation: typeof aiAnalysis?.positiveObservation === "string" ? aiAnalysis.positiveObservation : null,
      gemini_focus_area: typeof aiAnalysis?.focusArea === "string" ? aiAnalysis.focusArea : null,
      gemini_next_practice_suggestion: typeof aiAnalysis?.nextPracticeSuggestion === "string" ? aiAnalysis.nextPracticeSuggestion : null,
      patient_feedback: obs?.patient_feedback || aiAnalysis?.patientFeedback || null,
      patient_friendly_explanation: aiAnalysis?.patientFriendlyExplanation || null,
      slp_summary: obs?.slp_summary || aiAnalysis?.slpSummary || obs?.observation_text || obs?.observation || null,
      practice_focus: s.practice_focus || obs?.practice_focus || aiAnalysis?.practiceFocus || null,
      recommended_exercise: s.recommended_exercise || obs?.recommended_exercise || aiAnalysis?.recommendedExercise || null,
      recommended_duration:
        toFiniteNumber(s.recommended_duration) ??
        toFiniteNumber(obs?.recommended_duration) ??
        toFiniteNumber(aiAnalysis?.recommendedDuration),
      recommendation_reason: obs?.recommendation_reason || aiAnalysis?.recommendationReason || null,
      requires_slp_review: Boolean(
        aiAnalysis?.requiresSlpReview ||
          blockCount > 0 ||
          warnings.length > 0 ||
          aiAnalysis?.processingStatus === "insufficient_evidence"
      ),
      model_prediction: modelPred
        ? {
            supported: Boolean(modelPred.supported),
            predicted_labels: Array.isArray(modelPred.predicted_labels) ? modelPred.predicted_labels : [],
            processed_windows: toFiniteNumber(modelPred.processed_windows),
            uncalibrated_notice: "ML scores are uncalibrated indicators requiring SLP audio review.",
          }
        : null,
    },
    slp_review: {
      ...slpDecision,
      clinician_note: note?.note || null,
    },
  };
}

/**
 * Builds an honest patient summary from historical direct-audio and legacy sessions.
 * Never fabricates WPM in direct-audio mode and never invents progress percentages.
 */
export function buildPatientClinicalSummary(patientProfile: any, sessionRows: any[]) {
  const formattedSessions = (sessionRows || []).map(formatSessionForAssistant);

  const avg = (nums: number[]): number | null =>
    nums.length > 0 ? Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(1)) : null;

  const durations = formattedSessions.map((s) => s.duration_sec).filter((v) => v > 0);
  const activeDurs = formattedSessions
    .map((s) => s.measured_acoustic_data.active_speech_duration_sec)
    .filter((v): v is number => v !== null);
  const pauseCounts = formattedSessions.map((s) => s.measured_acoustic_data.pause_metrics.pause_count);
  const pauseFreqs = formattedSessions
    .map((s) => s.measured_acoustic_data.pause_metrics.pause_frequency_per_min)
    .filter((v): v is number => v !== null);
  const reps = formattedSessions.map((s) => s.measured_acoustic_data.acoustic_pattern_indicators.repetitions);
  const prols = formattedSessions.map((s) => s.measured_acoustic_data.acoustic_pattern_indicators.prolongations);
  const blocks = formattedSessions.map((s) => s.measured_acoustic_data.acoustic_pattern_indicators.possible_blocks);
  const legacyRates = formattedSessions
    .filter((s) => s.pipeline_mode === "legacy" && typeof s.measured_acoustic_data.speech_rate_wpm === "number")
    .map((s) => s.measured_acoustic_data.speech_rate_wpm as number);

  const flaggedSessions = formattedSessions.filter(
    (s) => s.ai_interpretations.requires_slp_review || s.review_status !== "REVIEWED"
  );

  const attentionAreas = new Set<string>();
  const latest = formattedSessions[0] || null;
  if (latest) {
    if (latest.measured_acoustic_data.acoustic_pattern_indicators.possible_blocks > 0) {
      attentionAreas.add("Possible blocks detected in recent audio — recommend clinician listening check.");
    }
    if (latest.measured_acoustic_data.acoustic_pattern_indicators.repetitions > 0) {
      attentionAreas.add("Acoustic sound/syllable repetition indicators observed.");
    }
    if (latest.measured_acoustic_data.acoustic_pattern_indicators.prolongations > 0) {
      attentionAreas.add("Acoustic prolongation indicators observed.");
    }
    if (latest.measured_acoustic_data.audio_quality_warnings.length > 0) {
      attentionAreas.add(`Signal quality note: ${latest.measured_acoustic_data.audio_quality_warnings.join("; ")}`);
    }
    if (latest.ai_interpretations.practice_focus) {
      attentionAreas.add(`AI-suggested focus (pending SLP judgment): ${latest.ai_interpretations.practice_focus}`);
    }
  }

  return {
    patient_id: patientProfile?.id || null,
    patient_name: patientProfile?.full_name || "Patient",
    practice_goal: patientProfile?.practice_goal || "Speech Fluency & Articulation",
    total_recorded_sessions: formattedSessions.length,
    direct_audio_sessions_count: formattedSessions.filter((s) => s.pipeline_mode === "direct_audio").length,
    sessions_flagged_for_review: flaggedSessions.length,
    average_duration_sec: avg(durations),
    average_active_speech_duration_sec: avg(activeDurs),
    average_natural_pauses_per_session: avg(pauseCounts),
    average_pause_frequency_per_min: avg(pauseFreqs),
    average_repetitions_per_session: avg(reps),
    average_prolongations_per_session: avg(prols),
    average_possible_blocks_per_session: avg(blocks),
    average_speech_rate_wpm: legacyRates.length > 0 ? avg(legacyRates) : "N/A (Direct Audio Mode)",
    areas_for_slp_attention: Array.from(attentionAreas),
    latest_groq_summary: latest?.ai_interpretations.groq_pattern_summary || null,
    latest_gemini_recommendation: latest?.ai_interpretations.recommended_exercise
      ? `${latest.ai_interpretations.recommended_exercise}${
          latest.ai_interpretations.recommended_duration
            ? ` (${latest.ai_interpretations.recommended_duration} min)`
            : ""
        }`
      : null,
    latest_clinical_observation: latest?.ai_interpretations.slp_summary || "No observations recorded yet.",
    latest_clinician_note:
      formattedSessions.find((s) => s.slp_review.clinician_note)?.slp_review.clinician_note ||
      "No clinician notes recorded.",
    latest_slp_decision: latest?.slp_review || null,
    recent_sessions: formattedSessions,
  };
}

/**
 * Builds privacy-safe structured text for vector RAG indexing (`clinical_embeddings`),
 * excluding raw audio or transcripts.
 */
export function buildEmbeddingDocument(s: any): string {
  const formatted = formatSessionForAssistant(s);
  const m = formatted.measured_acoustic_data;
  const p = m.acoustic_pattern_indicators;
  const ai = formatted.ai_interpretations;
  const parts = [
    `Practice Session (${formatted.pipeline_mode}): ${formatted.exercise_name}, ${formatted.duration_sec}s total (${
      m.active_speech_duration_sec !== null ? `${m.active_speech_duration_sec}s active speech` : "legacy mode"
    }), ${m.pause_metrics.pause_count} natural pause(s), recorded ${new Date(formatted.created_at).toLocaleDateString()}. Review status: ${formatted.review_status}.`,
    `Acoustic Pattern Indicators (unconfirmed): ${p.repetitions} repetition(s), ${p.prolongations} prolongation(s), ${p.possible_blocks} possible block(s).`,
  ];

  if (m.audio_quality_warnings.length > 0) {
    parts.push(`Audio Quality Warnings: ${m.audio_quality_warnings.join("; ")}`);
  }
  if (ai.groq_pattern_summary) {
    parts.push(`Groq Pattern Summary: ${ai.groq_pattern_summary}`);
  }
  if (ai.slp_summary) {
    parts.push(`AI Clinical-Support Summary: ${ai.slp_summary}`);
  }
  if (ai.recommended_exercise) {
    parts.push(
      `AI Recommended Exercise: ${ai.recommended_exercise}${
        ai.recommended_duration ? ` (${ai.recommended_duration} min)` : ""
      } — Focus: ${ai.practice_focus || "General Fluency"}`
    );
  }
  if (formatted.slp_review.decision !== "pending") {
    parts.push(
      `SLP Decision: ${formatted.slp_review.decision}${
        formatted.slp_review.approvedExercise ? ` (${formatted.slp_review.approvedExercise})` : ""
      }`
    );
  }
  if (formatted.slp_review.clinician_note) {
    parts.push(`SLP Clinician Note: ${formatted.slp_review.clinician_note}`);
  }
  return parts.join("\n");
}

/**
 * Deterministic factual fallback when both Groq and Gemini reasoning providers are unavailable.
 * Never fabricates diagnoses, predictions, or absent AI recommendations.
 */
export function buildDeterministicAssistantFallback(params: {
  slpFullName: string;
  stats: { total_patients: number; active_today: number; needing_review: number; inactive: number };
  recentSessions: StructuredDirectAudioSessionRecord[];
  patientSummary?: ReturnType<typeof buildPatientClinicalSummary> | null;
}): string {
  const { slpFullName, stats, recentSessions, patientSummary } = params;

  if (patientSummary && patientSummary.patient_name) {
    const latest = patientSummary.recent_sessions[0];
    const lines: string[] = [
      `**Factual Clinical Record Summary — ${patientSummary.patient_name}** *(Live AI reasoning is temporarily unavailable; displaying verified database measurements only)*`,
      `• **Total Recorded Sessions:** ${patientSummary.total_recorded_sessions} (${patientSummary.sessions_flagged_for_review} needing/flagged for SLP review)`,
    ];
    if (patientSummary.average_active_speech_duration_sec !== null) {
      lines.push(
        `• **Average Timing:** ${patientSummary.average_duration_sec ?? "—"}s total / ${patientSummary.average_active_speech_duration_sec}s active speech • Avg ${patientSummary.average_natural_pauses_per_session ?? 0} natural pause(s)`
      );
    }
    lines.push(
      `• **Mean Acoustic Indicators per Session (Unconfirmed):** ${patientSummary.average_repetitions_per_session ?? 0} rep • ${patientSummary.average_prolongations_per_session ?? 0} prol • ${patientSummary.average_possible_blocks_per_session ?? 0} possible block(s)`
    );
    if (latest) {
      const m = latest.measured_acoustic_data;
      lines.push(
        `• **Latest Session (${new Date(latest.created_at).toLocaleDateString()}):** ${latest.exercise_name} (${latest.duration_sec}s${
          m.active_speech_duration_sec !== null ? `, ${m.active_speech_duration_sec}s active` : ""
        })`
      );
      if (latest.ai_interpretations.groq_pattern_summary) {
        lines.push(`• **Groq Pattern Summary:** ${latest.ai_interpretations.groq_pattern_summary}`);
      }
      if (latest.ai_interpretations.slp_summary) {
        lines.push(`• **Stored Clinical-Support Observation:** ${latest.ai_interpretations.slp_summary}`);
      }
      if (latest.ai_interpretations.recommended_exercise) {
        lines.push(
          `• **Stored AI Suggestion (${latest.slp_review.decision}):** ${latest.ai_interpretations.recommended_exercise}`
        );
      }
      if (latest.slp_review.clinician_note) {
        lines.push(`• **Latest SLP Note:** ${latest.slp_review.clinician_note}`);
      }
    }
    lines.push(
      `\n*Note: Automated acoustic indicators require clinician review and do not constitute a diagnosis.*`
    );
    return lines.join("\n");
  }

  const lines: string[] = [
    `**SpeakEase Dashboard Summary for ${slpFullName}** *(Live AI reasoning is temporarily unavailable; displaying verified database records)*`,
    `• **Connected Patients:** ${stats.total_patients} (${stats.active_today} active today, ${stats.needing_review} session(s) awaiting review)`,
  ];
  if (recentSessions.length > 0) {
    lines.push(`\n**Recent Sessions:**`);
    for (const s of recentSessions.slice(0, 5)) {
      const p = s.measured_acoustic_data.acoustic_pattern_indicators;
      lines.push(
        `• **${s.patient_name}** — ${s.exercise_name} (${s.duration_sec}s, rep ${p.repetitions} / prol ${p.prolongations} / blk ${p.possible_blocks}) — ${s.review_status}`
      );
    }
  } else {
    lines.push(`• No recent sessions found for your connected patients.`);
  }
  return lines.join("\n");
}
