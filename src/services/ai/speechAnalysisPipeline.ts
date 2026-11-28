import { spawnSync } from "child_process";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { analyzeAudioAcoustics } from "./acousticAudioAnalyzer";
import { analyzeAudioWithPythonMLService } from "./stammeringDetectionClient";
import { processDirectAudioWithGroq, type DirectAudioGroqResult } from "./groqService";
import {
  generateDirectAudioFeedbackWithGemini,
  type DirectAudioGeminiResult,
  type DirectAudioPriorSessionSummary,
} from "./geminiService";
import { getExerciseDetailsById } from "../../data/exerciseDetailsData";

export interface SpeechAnalysisPipelineInput {
  sessionId: string;
  user: { id: string; email?: string };
  audioBuffer: Buffer;
  mimeType: string;
  sessionInfo: {
    id?: string;
    duration?: number;
    exercise_id?: string | null;
    user_id?: string;
    target_passage_text?: string | null;
    passage_title?: string | null;
    practice_focus?: string | null;
  };
  supabase: any;
  pool?: any;
  isRetry?: boolean;
  aiProviders?: {
    mlAnalyzer?: typeof analyzeAudioWithPythonMLService;
    groqProcessor?: typeof processDirectAudioWithGroq;
    geminiGenerator?: typeof generateDirectAudioFeedbackWithGemini;
  };
}

export interface SpeechAnalysisPipelineOutput {
  success: boolean;
  sessionId: string;
  pipelineMode: "direct_audio";
  transcript: string | null;
  audioDurationSec: number;
  processingStatus: "completed" | "insufficient_evidence" | "error";
  feedbackStatus: "completed" | "partial_groq_only" | "unavailable";
  aiFeedbackAvailable: boolean;
  speechMetrics: {
    speechRate: number | null;
    pauses: number;
    possibleRepetitions: number;
    possibleProlongations: number;
    possibleBlocks: number;
  };
  detectedAcousticPatterns: any[];
  pauseMeasurements: any;
  speechTiming: any;
  speechTimingObservations: string[];
  spectralFeatures: any;
  modelPrediction: any;
  confidenceAvailable: boolean;
  confidenceScore: number | null;
  aiAnalysis: Record<string, any>;
  practiceLevel: string;
  observation: string;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { "User-Agent": "aistudio-build" },
      retryOptions: { attempts: 1 },
    },
  });
}

export function calculatePracticeLevel(metrics?: {
  repetitions?: number | null;
  pauses?: number | null;
  prolongations?: number | null;
  blocks?: number | null;
  speech_rate?: number | string | null;
} | null): { level: string; score: number; description: string } {
  if (!metrics) {
    return { level: "Developing", score: 2, description: "Based on this practice session." };
  }
  const rep = Number(metrics.repetitions) || 0;
  const prol = Number(metrics.prolongations) || 0;
  const blk = Number(metrics.blocks) || 0;
  const rate = Number(metrics.speech_rate) || 0;

  let score = 4;
  if (rep >= 4 || prol >= 3 || blk >= 2) {
    score -= 2;
  } else if (rep >= 2 || prol >= 1 || blk >= 1) {
    score -= 1;
  }
  // Natural pauses are never penalized
  if (rate > 0 && (rate < 80 || rate > 175)) {
    score -= 1;
  }
  score = Math.max(1, Math.min(4, score));

  switch (score) {
    case 4:
      return { level: "Strong Progress", score: 4, description: "Steady pacing and smooth speech flow observed." };
    case 3:
      return { level: "Good Progress", score: 3, description: "Good speech control with minor hesitations observed." };
    case 2:
      return { level: "Developing", score: 2, description: "Consistent practice will help build steady pacing and gentle phrase initiation." };
    case 1:
    default:
      return { level: "Needs Practice", score: 1, description: "Focus on relaxed breathing and taking your time between sentences." };
  }
}

/**
 * Retained helper for offline dataset evaluation tools (`disfluencyDatasetEvaluator.ts`).
 * NOT used in the live patient speech analysis pipeline (`runSpeechAnalysisPipeline`).
 */
export async function fallbackGeminiTranscription(audioBuffer: Buffer, mimeType: string) {
  const gemini = getGeminiClient();
  if (!gemini) return null;
  const base64Audio = audioBuffer.toString("base64");
  const effectiveMime = mimeType ? mimeType.split(";")[0].trim() : "audio/webm";

  const sttPrompt = `You are a verbatim speech-to-text transcriber for SpeakEase speech practice.
Transcribe only what is spoken in the audio (preserving any repeated words or syllables verbatim) and return valid JSON:
{
  "transcript": "<verbatim spoken words or empty string>"
}`;

  const models = ["gemini-3.5-transcribe", "gemini-4-hydrogen"];
  for (const model of models) {
    try {
      const response = await gemini.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              { text: sttPrompt },
              { inlineData: { mimeType: effectiveMime, data: base64Audio } },
            ],
          },
        ],
        config: {
          responseMimeType: "application/json",
          ...(model === "gemini-4-hydrogen"
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          abortSignal: AbortSignal.timeout(20000),
        },
      });

      const text = response.text;
      if (text && text.trim().length > 0) {
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : text);
        return {
          transcript: parsed.transcript || "",
        };
      }
    } catch (err: any) {
      console.warn(`[transcription_notice] Gemini model ${model} fallback:`, err.message || err);
    }
  }
  return null;
}

/**
 * Central Orchestration Service for the SpeakEase Direct Audio Analysis Pipeline:
 *   USER AUDIO -> SECURE UPLOAD -> PYTHON DIRECT AUDIO ML SERVICE -> ACOUSTIC SIGNAL FEATURES & COMPATIBLE ML MODEL -> SUPABASE
 *
 * Operates strictly on raw audio without Speech-to-Text transcription.
 */
export async function runSpeechAnalysisPipeline({
  sessionId,
  user,
  audioBuffer,
  mimeType,
  sessionInfo,
  supabase,
  pool,
  isRetry = false,
  aiProviders,
}: SpeechAnalysisPipelineInput): Promise<SpeechAnalysisPipelineOutput> {
  console.log(`[PIPELINE_START] Beginning Direct Audio Analysis pipeline for session ${sessionId}`);

  // STAGE 1: AUDIO VALIDATION & SECURE PERSISTENCE
  if (!audioBuffer || audioBuffer.length === 0) {
    console.error(`[ai_pipeline_failed] Audio buffer is empty for session ${sessionId}`);
    throw new Error("AUDIO_RETRIEVAL_FAILED: Audio buffer is empty or missing.");
  }

  try {
    await supabase.from("sessions").update({ analysis_status: "processing" }).eq("id", sessionId);
    if (pool) {
      await pool.query("UPDATE sessions SET analysis_status = 'processing' WHERE id = $1", [sessionId]);
    }
  } catch (statusErr: any) {
    console.warn("Could not set processing status:", statusErr.message);
  }

  const cleanMime = (mimeType || "audio/webm").split(";")[0].trim();
  const ext = cleanMime.includes("mp4") || cleanMime.includes("m4a")
    ? "mp4"
    : cleanMime.includes("ogg")
    ? "ogg"
    : cleanMime.includes("wav")
    ? "wav"
    : "webm";
  const storagePath = `${user.id}/${sessionId}.${ext}`;

  if (!isRetry) {
    let savedToDbOrStorage = false;

    if (pool) {
      try {
        await pool.query(
          `INSERT INTO session_audio (session_id, audio_data, content_type) 
           VALUES ($1, $2, $3) 
           ON CONFLICT (session_id) DO UPDATE SET audio_data = EXCLUDED.audio_data, content_type = EXCLUDED.content_type`,
          [sessionId, audioBuffer, mimeType || "audio/webm"]
        );

        const verifyRes = await pool.query(
          "SELECT octet_length(audio_data) as len FROM session_audio WHERE session_id = $1",
          [sessionId]
        );
        if (!verifyRes.rows.length || !verifyRes.rows[0].len || Number(verifyRes.rows[0].len) === 0) {
          throw new Error("AUDIO_STORAGE_FAILED: Verification of saved audio failed in database");
        }
        savedToDbOrStorage = true;
        console.log(`[AUDIO_SAVED] Audio verified in database for session ${sessionId} (${verifyRes.rows[0].len} bytes)`);

        try {
          await pool.query(
            `UPDATE session_audio SET file_size = $1, storage_path = $2 WHERE session_id = $3`,
            [audioBuffer.length, storagePath, sessionId]
          );
          await pool.query(
            `UPDATE sessions 
             SET audio_mime_type = $1, 
                 audio_file_size = $2, 
                 audio_storage_path = $3,
                 target_passage_text = COALESCE($4, target_passage_text),
                 passage_title = COALESCE($5, passage_title)
             WHERE id = $6`,
            [
              mimeType || "audio/webm",
              audioBuffer.length,
              storagePath,
              sessionInfo.target_passage_text || null,
              sessionInfo.passage_title || null,
              sessionId,
            ]
          );
        } catch (metaErr: any) {
          console.warn("Metadata column update notice:", metaErr.message);
        }
      } catch (audioErr: any) {
        console.warn("[AUDIO_DB_STORAGE_NOTICE] Direct Postgres session_audio write failed, falling back to Supabase Storage:", audioErr.message);
      }
    }

    try {
      const { error: uploadErr } = await supabase.storage.from("session_audio").upload(
        storagePath,
        audioBuffer,
        { contentType: cleanMime, upsert: true }
      );
      if (!uploadErr) {
        savedToDbOrStorage = true;
      } else {
        console.warn("Supabase storage upload notice:", uploadErr.message);
      }
    } catch (storageErr: any) {
      console.warn("Supabase storage sync notice:", storageErr.message);
    }

    if (!savedToDbOrStorage) {
      throw new Error("AUDIO_STORAGE_FAILED: Could not persist audio recording to storage.");
    }
  }

  // Determine Authoritative Duration via ffprobe
  let authoritativeDuration = sessionInfo.duration || 0;
  try {
    const probeResult = spawnSync(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        "-",
      ],
      { input: audioBuffer, timeout: 5000 }
    );
    const out = probeResult.stdout?.toString().trim();
    const durSec = parseFloat(out);
    if (!isNaN(durSec) && durSec > 0) {
      authoritativeDuration = durSec < 1 ? 1 : Math.round(durSec);
    }
  } catch (ffErr: any) {
    console.warn("ffprobe inspection notice:", ffErr.message);
  }

  if (authoritativeDuration <= 0) authoritativeDuration = 1;

  // STAGE 2: DIRECT PYTHON AUDIO ML PROCESSING (NO SPEECH-TO-TEXT)
  const mlAnalyzer = aiProviders?.mlAnalyzer || analyzeAudioWithPythonMLService;
  const pythonMlResult = await mlAnalyzer({
    audioBuffer,
  });

  // STAGE 3: UNIFIED DIRECT ACOUSTIC & TEMPORAL SIGNAL ANALYSIS
  const acousticResult = analyzeAudioAcoustics({
    audioBuffer,
    fallbackDurationSec: authoritativeDuration,
    pythonMlResult,
  });

  if (acousticResult.processingStatus === "error") {
    throw new Error(
      `INVALID_AUDIO: ${
        acousticResult.insufficientEvidenceReason ||
        pythonMlResult?.error ||
        "Recorded audio could not be decoded for direct acoustic analysis."
      }`
    );
  }

  const finalMetrics = {
    repetitions: acousticResult.repetitionsCount,
    pauses: acousticResult.pausesCount,
    prolongations: acousticResult.prolongationsCount,
    blocks: acousticResult.blocksCount,
    speech_rate: null as number | null, // WPM requires transcript; not computed in direct-audio pipeline
  };

  const practiceLevelResult = calculatePracticeLevel({
    repetitions: finalMetrics.repetitions,
    pauses: finalMetrics.pauses,
    prolongations: finalMetrics.prolongations,
    blocks: finalMetrics.blocks,
    speech_rate: null,
  });

  const repEvents = acousticResult.events.filter((e) => e.category === "repetition");
  const prolEvents = acousticResult.events.filter((e) => e.category === "prolongation");
  const blockEvents = acousticResult.events.filter((e) => e.category === "block");

  const baseStructuredObservations: Array<{ type: string; certainty?: string; description: string }> = [
    ...acousticResult.speechTimingObservations.map((text) => ({
      type: "timing",
      certainty: "measured",
      description: text,
    })),
    ...acousticResult.events.map((ev) => ({
      type: ev.type,
      certainty: "possible_interpretation",
      description: ev.evidence,
    })),
  ];

  const factualSummary =
    acousticResult.processingStatus === "insufficient_evidence"
      ? acousticResult.insufficientEvidenceReason ||
        "Active speech duration or signal clarity was below threshold for full acoustic assessment."
      : `Direct audio analysis processed ${acousticResult.totalDurationSec}s recording (${acousticResult.speechTiming.activeSpeechDurationSec}s active speech across ${acousticResult.speechTiming.speechSegmentsCount} segment(s), ${acousticResult.pauseMetrics.pauseCount} natural pause(s)). Acoustic indicators observed: ${finalMetrics.repetitions} repetition(s), ${finalMetrics.prolongations} prolongation(s), ${finalMetrics.blocks} possible block(s).`;

  const mlRuntimeNote = acousticResult.modelPrediction?.supported
    ? `Audio-only ML window model evaluated ${acousticResult.modelPrediction.processed_windows ?? 0} window(s) (predicted labels: ${
        acousticResult.modelPrediction.predicted_labels.length > 0
          ? acousticResult.modelPrediction.predicted_labels.join(", ")
          : "none"
      }; uncalibrated scores require SLP review).`
    : `Audio-only ML window model was unavailable in the current runtime (${acousticResult.modelPrediction?.reason || "optional ML dependencies not loaded"}); frame-level acoustic signal analysis completed.`;

  // Fetch strictly factual prior completed sessions (no WPM / no transcript) so Gemini never invents progress claims
  let priorSessionsContext: DirectAudioPriorSessionSummary = {
    hasHistory: false,
    priorSessionCount: 0,
    summary: "No comparable prior completed sessions available.",
  };
  try {
    let priorRows: any[] = [];
    if (pool) {
      const pRes = await pool.query(
        `SELECT s.id, s.duration, s.created_at, m.repetitions, m.prolongations, m.blocks, m.pauses
         FROM sessions s
         LEFT JOIN speech_metrics m ON m.session_id = s.id
         WHERE s.user_id = $1 AND s.id <> $2 AND s.analysis_status = 'completed'
         ORDER BY s.created_at DESC
         LIMIT 5`,
        [sessionInfo.user_id || user.id, sessionId]
      );
      priorRows = pRes.rows || [];
    } else if (supabase) {
      const { data: sRows } = await supabase
        .from("sessions")
        .select("id, duration, created_at")
        .eq("user_id", sessionInfo.user_id || user.id)
        .neq("id", sessionId)
        .eq("analysis_status", "completed")
        .order("created_at", { ascending: false })
        .limit(5);
      if (Array.isArray(sRows) && sRows.length > 0) {
        const ids = sRows.map((r: any) => r.id);
        const { data: mRows } = await supabase
          .from("speech_metrics")
          .select("session_id, repetitions, prolongations, blocks, pauses")
          .in("session_id", ids);
        const mMap = new Map<string, any>((mRows || []).map((m: any) => [m.session_id, m]));
        priorRows = sRows.map((s: any) => {
          const m = mMap.get(s.id) || {};
          return { ...s, ...m };
        });
      }
    }

    if (priorRows.length > 0) {
      priorSessionsContext = {
        hasHistory: true,
        priorSessionCount: priorRows.length,
        summary: `Patient has ${priorRows.length} prior completed session(s) on record (factual acoustic counts supplied for reference only).`,
        sessions: priorRows.map((r: any) => ({
          date: r.created_at ? new Date(r.created_at).toISOString().split("T")[0] : "unknown",
          durationSec: Number(r.duration) || 0,
          repetitions: Number(r.repetitions) || 0,
          prolongations: Number(r.prolongations) || 0,
          possibleBlocks: Number(r.blocks) || 0,
          naturalPauses: Number(r.pauses) || 0,
        })),
      };
    }
  } catch (histErr: any) {
    console.warn("[pipeline_history_notice] Skipping prior session lookup:", histErr?.message || "unavailable");
  }

  const resolvedExerciseTitle =
    sessionInfo.passage_title ||
    (sessionInfo.exercise_id ? getExerciseDetailsById(sessionInfo.exercise_id)?.title : null) ||
    null;

  const acousticCounts = {
    repetitions: finalMetrics.repetitions,
    soundRepetitions: acousticResult.soundRepetitionsCount,
    syllableRepetitions: acousticResult.syllableRepetitionsCount,
    prolongations: finalMetrics.prolongations,
    possibleBlocks: finalMetrics.blocks,
    naturalPauses: acousticResult.naturalPausesCount,
  };

  // STAGE 4: GROQ FAST AI PROCESSING OF STRUCTURED DIRECT-AUDIO RESULTS (NO STT)
  const groqProcessor = aiProviders?.groqProcessor || processDirectAudioWithGroq;
  let groqResult: DirectAudioGroqResult = {
    ok: false,
    provider: "none",
    model: null,
    patternSummary: null,
    structuredObservations: [],
    potentialPracticeFocusAreas: [],
    conciseFeedback: null,
    slpReviewNotes: null,
    errorReason: "Not executed",
  };
  try {
    groqResult = await groqProcessor({
      audioDurationSec: acousticResult.totalDurationSec,
      processingStatus: acousticResult.processingStatus,
      audioQualityWarnings: acousticResult.audioQualityWarnings || [],
      pauseMetrics: acousticResult.pauseMetrics,
      speechTiming: acousticResult.speechTiming,
      speechTimingObservations: acousticResult.speechTimingObservations,
      spectralFeatures: acousticResult.spectralFeatures,
      detectedAcousticPatterns: acousticResult.events,
      counts: acousticCounts,
      modelPrediction: acousticResult.modelPrediction || pythonMlResult?.model_prediction || null,
      exerciseTitle: resolvedExerciseTitle,
    });
  } catch (groqErr: any) {
    console.warn("[pipeline_groq_notice] Groq stage failed cleanly; falling back to Gemini directly:", groqErr?.message || "error");
  }

  // STAGE 5: GOOGLE GEMINI PERSONALIZED FEEDBACK & CLINICAL-SUPPORT INTERPRETATION
  const geminiGenerator = aiProviders?.geminiGenerator || generateDirectAudioFeedbackWithGemini;
  let geminiResult: DirectAudioGeminiResult = {
    ok: false,
    provider: "none",
    modelUsed: null,
    positiveObservation: null,
    focusArea: null,
    nextPracticeSuggestion: null,
    patientFeedback: null,
    patientFriendlyExplanation: null,
    slpSummary: null,
    practiceFocus: null,
    recommendedExercise: null,
    recommendedDuration: null,
    recommendationReason: null,
    observations: [],
    requiresSlpReview: finalMetrics.blocks > 0 || acousticResult.processingStatus === "insufficient_evidence",
    errorReason: "Not executed",
  };
  try {
    geminiResult = await geminiGenerator({
      audioDurationSec: acousticResult.totalDurationSec,
      processingStatus: acousticResult.processingStatus,
      audioQualityWarnings: acousticResult.audioQualityWarnings || [],
      pauseMetrics: acousticResult.pauseMetrics,
      speechTiming: acousticResult.speechTiming,
      speechTimingObservations: acousticResult.speechTimingObservations,
      spectralFeatures: acousticResult.spectralFeatures,
      detectedAcousticPatterns: acousticResult.events,
      counts: acousticCounts,
      modelPrediction: acousticResult.modelPrediction || pythonMlResult?.model_prediction || null,
      groqResult: groqResult.ok ? groqResult : null,
      priorSessionsContext,
      exerciseTitle: resolvedExerciseTitle,
    });
  } catch (geminiErr: any) {
    console.warn("[pipeline_gemini_notice] Gemini stage failed cleanly:", geminiErr?.message || "error");
  }

  // STAGE 6: ERROR-SAFE CONSOLIDATION (NEVER FABRICATE FEEDBACK IF BOTH PROVIDERS FAIL)
  let feedbackStatus: "completed" | "partial_groq_only" | "unavailable" = "unavailable";
  let aiFeedbackAvailable = false;
  let aiModelLabel = "direct-audio-ml";
  let processingModelLabel = "python-direct-audio-ml";

  let positiveObservation: string | null = null;
  let focusArea: string | null = null;
  let nextPracticeSuggestion: string | null = null;
  let patientFeedback: string | null = null;
  let patientFriendlyExplanation: string | null = null;
  let practiceFocus: string | null = null;
  let recommendedExercise: string | null = null;
  let recommendedDuration: number | null = null;
  let recommendationReason: string | null = null;
  let slpSummary: string;
  let combinedObservations: Array<{ type: string; certainty?: string; description: string }> = [
    ...baseStructuredObservations,
  ];
  let requiresSlpReview = Boolean(
    finalMetrics.blocks > 0 ||
      acousticResult.processingStatus === "insufficient_evidence" ||
      acousticResult.modelPrediction?.supported
  );

  if (geminiResult.ok) {
    feedbackStatus = "completed";
    aiFeedbackAvailable = true;
    aiModelLabel = geminiResult.modelUsed || "gemini-4-hydrogen";
    processingModelLabel = groqResult.ok && groqResult.model ? `groq:${groqResult.model}` : "gemini-direct-fallback";

    positiveObservation = geminiResult.positiveObservation;
    focusArea = geminiResult.focusArea;
    nextPracticeSuggestion = geminiResult.nextPracticeSuggestion;
    patientFeedback = geminiResult.patientFeedback;
    patientFriendlyExplanation = geminiResult.patientFriendlyExplanation;
    practiceFocus = geminiResult.practiceFocus;
    recommendedExercise = geminiResult.recommendedExercise;
    recommendedDuration = geminiResult.recommendedDuration;
    recommendationReason = geminiResult.recommendationReason;
    slpSummary = `${factualSummary} ${mlRuntimeNote} AI Clinical-Support Interpretation (${aiModelLabel}): ${geminiResult.slpSummary}`;
    requiresSlpReview = requiresSlpReview || geminiResult.requiresSlpReview;

    if (geminiResult.observations.length > 0) {
      combinedObservations = [
        ...baseStructuredObservations,
        ...geminiResult.observations,
      ];
    }
  } else if (groqResult.ok) {
    // Gemini failed, Groq succeeded: preserve measured acoustic results + Groq structured observations only
    feedbackStatus = "partial_groq_only";
    aiFeedbackAvailable = true;
    aiModelLabel = groqResult.model ? `groq:${groqResult.model}` : "groq";
    processingModelLabel = aiModelLabel;

    patientFeedback = groqResult.conciseFeedback;
    patientFriendlyExplanation = groqResult.conciseFeedback;
    practiceFocus = groqResult.potentialPracticeFocusAreas[0] || null;
    focusArea = groqResult.potentialPracticeFocusAreas[0] || null;
    slpSummary = `${factualSummary} ${mlRuntimeNote} Groq Structured Summary (${groqResult.model}): ${groqResult.patternSummary}${
      groqResult.slpReviewNotes ? ` ${groqResult.slpReviewNotes}` : ""
    } (Gemini personalized feedback unavailable.)`;

    if (groqResult.structuredObservations.length > 0) {
      combinedObservations = [
        ...baseStructuredObservations,
        ...groqResult.structuredObservations.map((o) => ({
          type: o.category,
          certainty: o.evidenceType === "indicator" ? "possible_interpretation" : "measured",
          description: o.observation,
        })),
      ];
    }
  } else {
    // BOTH Groq and Gemini failed or were unconfigured:
    // Preserve structured acoustic results ONLY — NEVER fabricate personalized coaching or recommendations.
    feedbackStatus = "unavailable";
    aiFeedbackAvailable = false;
    slpSummary = `${factualSummary} ${mlRuntimeNote} AI narrative feedback is currently unavailable; review measured acoustic features and audio recording directly.`;
  }

  const observationText = slpSummary;

  // STAGE 7: SINGLE CLEAN PERSISTENCE INTO POSTGRES OR SUPABASE
  console.log(
    `[ai_analysis_saved] Persisting direct-audio results (feedbackStatus=${feedbackStatus}) for session ${sessionId}`
  );

  const aiAnalysisPayload = {
    pipelineMode: "direct_audio",
    transcriptRequired: false,
    transcript: null,
    transcriptionProvider: null,
    aiModel: aiModelLabel,
    processingModel: processingModelLabel,
    stammeringModelVersion: acousticResult.modelVersion,
    processingStatus: acousticResult.processingStatus,
    feedbackStatus,
    aiFeedbackAvailable,
    aiFeedbackUnavailableReason:
      feedbackStatus === "unavailable"
        ? "AI feedback providers unavailable; measured acoustic results preserved."
        : feedbackStatus === "partial_groq_only"
        ? "Gemini interpretation unavailable; measured acoustic results and Groq structuring preserved."
        : null,
    audioDurationSec: acousticResult.totalDurationSec,
    confidenceAvailable: acousticResult.confidenceAvailable,
    confidence: acousticResult.confidenceScore,
    confidenceNote: acousticResult.confidenceNote,
    audioQualityWarnings: acousticResult.audioQualityWarnings || [],
    insufficientEvidenceReason: acousticResult.insufficientEvidenceReason || null,

    summary: factualSummary,
    positiveObservation,
    focusArea,
    nextPracticeSuggestion,
    patientFeedback,
    patientFriendlyExplanation,
    slpSummary,
    practiceFocus,
    recommendedExercise,
    recommendedDuration,
    recommendationReason,
    requiresSlpReview,
    groqSummary: groqResult.ok ? groqResult.patternSummary : null,
    groqStructuredObservations: groqResult.ok ? groqResult.structuredObservations : [],
    groqPotentialFocusAreas: groqResult.ok ? groqResult.potentialPracticeFocusAreas : [],
    observations: combinedObservations,

    detectedAcousticPatterns: acousticResult.events,
    pauseMeasurements: acousticResult.pauseMetrics,
    speechTiming: acousticResult.speechTiming,
    speechTimingObservations: acousticResult.speechTimingObservations,
    spectralFeatures: acousticResult.spectralFeatures,

    multiLabelCounts: {
      sound_repetition: acousticResult.soundRepetitionsCount,
      syllable_repetition: acousticResult.syllableRepetitionsCount,
      word_repetition: 0,
      prolongation: acousticResult.prolongationsCount,
      possible_block: acousticResult.blocksCount,
      interjection: 0,
      natural_pause: acousticResult.naturalPausesCount,
    },

    modelPrediction: acousticResult.modelPrediction || pythonMlResult?.model_prediction || null,
    experimentalModel: pythonMlResult?.experimental_model || null,
    acousticAnalysis: acousticResult,
    events: acousticResult.events,
    pauseDetails: acousticResult.pauseDetails,

    repetitions: {
      count: finalMetrics.repetitions,
      label: finalMetrics.repetitions > 0 ? `${finalMetrics.repetitions} observed` : "0 observed",
      events: repEvents,
    },
    prolongations: {
      count: finalMetrics.prolongations,
      label: finalMetrics.prolongations > 0 ? `${finalMetrics.prolongations} observed` : "0 observed",
      events: prolEvents,
    },
    blocks: {
      count: finalMetrics.blocks,
      label: finalMetrics.blocks > 0 ? `${finalMetrics.blocks} possible` : "0 observed",
      events: blockEvents,
    },
    pauses: {
      count: finalMetrics.pauses,
      details: acousticResult.pauseDetails,
      metrics: acousticResult.pauseMetrics,
    },
    speechRate: {
      wpm: null,
      articulationWpm: null,
      wordCount: null,
      acousticSyllableRatePerSec: acousticResult.speechTiming.estimatedSyllableRatePerSec,
      note: "Speaking rate (WPM) is unavailable without Speech-to-Text; acoustic syllable pulse rate is provided in speechTiming.",
    },
  };

  let persistedViaPool = false;
  if (pool) {
    try {
      try {
        await pool.query(
          `INSERT INTO speech_metrics (
             session_id, repetitions, pauses, prolongations, blocks,
             sound_repetitions, syllable_repetitions, word_repetitions, interjections,
             speech_rate, model_version, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
           ON CONFLICT (session_id) DO UPDATE SET 
             repetitions = EXCLUDED.repetitions,
             pauses = EXCLUDED.pauses,
             prolongations = EXCLUDED.prolongations,
             blocks = EXCLUDED.blocks,
             sound_repetitions = EXCLUDED.sound_repetitions,
             syllable_repetitions = EXCLUDED.syllable_repetitions,
             word_repetitions = EXCLUDED.word_repetitions,
             interjections = EXCLUDED.interjections,
             speech_rate = EXCLUDED.speech_rate,
             model_version = EXCLUDED.model_version,
             created_at = NOW()`,
          [
            sessionId,
            finalMetrics.repetitions,
            finalMetrics.pauses,
            finalMetrics.prolongations,
            finalMetrics.blocks,
            acousticResult.soundRepetitionsCount,
            acousticResult.syllableRepetitionsCount,
            0,
            0,
            null,
            acousticResult.modelVersion,
          ]
        );
      } catch (metricErr: any) {
        console.warn("speech_metrics fallback:", metricErr.message);
        await pool.query("DELETE FROM speech_metrics WHERE session_id = $1", [sessionId]);
        await pool.query(
          `INSERT INTO speech_metrics (session_id, repetitions, pauses, prolongations, speech_rate, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW())`,
          [sessionId, finalMetrics.repetitions, finalMetrics.pauses, finalMetrics.prolongations, null]
        );
      }

      try {
        await pool.query(
          `INSERT INTO ai_observations (
             session_id, observation, observation_text, transcript, ai_analysis,
             practice_focus, recommended_exercise, recommended_duration, patient_feedback,
             slp_summary, recommendation_reason, ai_model, processing_model,
             transcription_provider, ai_confidence, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
           ON CONFLICT (session_id) DO UPDATE SET 
             observation = EXCLUDED.observation,
             observation_text = EXCLUDED.observation_text,
             transcript = EXCLUDED.transcript,
             ai_analysis = EXCLUDED.ai_analysis,
             practice_focus = EXCLUDED.practice_focus,
             recommended_exercise = EXCLUDED.recommended_exercise,
             recommended_duration = EXCLUDED.recommended_duration,
             patient_feedback = EXCLUDED.patient_feedback,
             slp_summary = EXCLUDED.slp_summary,
             recommendation_reason = EXCLUDED.recommendation_reason,
             ai_model = EXCLUDED.ai_model,
             processing_model = EXCLUDED.processing_model,
             transcription_provider = EXCLUDED.transcription_provider,
             ai_confidence = EXCLUDED.ai_confidence,
             created_at = NOW()`,
          [
            sessionId,
            observationText,
            observationText,
            null,
            JSON.stringify(aiAnalysisPayload),
            practiceFocus,
            recommendedExercise,
            recommendedDuration,
            patientFeedback,
            slpSummary,
            recommendationReason,
            aiModelLabel,
            processingModelLabel,
            null,
            acousticResult.confidenceAvailable ? acousticResult.confidenceScore : null,
          ]
        );
      } catch (obsErr: any) {
        console.warn("ai_observations fallback:", obsErr.message);
        await pool.query("DELETE FROM ai_observations WHERE session_id = $1", [sessionId]);
        await pool.query(
          `INSERT INTO ai_observations (
             session_id, observation, observation_text, transcript, ai_analysis,
             practice_focus, recommended_exercise, recommended_duration, patient_feedback,
             slp_summary, recommendation_reason, ai_model, processing_model,
             transcription_provider, ai_confidence, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())`,
          [
            sessionId,
            observationText,
            observationText,
            null,
            JSON.stringify(aiAnalysisPayload),
            practiceFocus,
            recommendedExercise,
            recommendedDuration,
            patientFeedback,
            slpSummary,
            recommendationReason,
            aiModelLabel,
            processingModelLabel,
            null,
            acousticResult.confidenceAvailable ? acousticResult.confidenceScore : null,
          ]
        );
      }

      await pool.query(
        `UPDATE sessions 
         SET review_status = CASE WHEN review_status = 'REVIEWED' THEN review_status ELSE 'READY_FOR_REVIEW' END, 
             analysis_status = 'completed', 
             practice_level = $1,
             analyzed_at = NOW(),
             duration = COALESCE($2, duration),
             transcript = $3,
             ai_analysis = $4,
             practice_focus = $5,
             recommended_exercise = $6,
             recommended_duration = $7
         WHERE id = $8`,
        [
          practiceLevelResult.level,
          authoritativeDuration,
          null,
          JSON.stringify(aiAnalysisPayload),
          practiceFocus,
          recommendedExercise,
          recommendedDuration,
          sessionId,
        ]
      );

      persistedViaPool = true;

      try {
        const timestamp = new Date().toISOString();
        const accountId = "default";
        const metricEntityId = `metric_${sessionId}`;
        const metricPayload = {
          session_id: sessionId,
          pipeline_mode: "direct_audio",
          feedback_status: feedbackStatus,
          repetitions: finalMetrics.repetitions,
          pauses: finalMetrics.pauses,
          prolongations: finalMetrics.prolongations,
          blocks: finalMetrics.blocks,
          speech_rate: null,
          practice_level: practiceLevelResult.level,
          practice_focus: practiceFocus,
          recommended_exercise: recommendedExercise,
          observation: observationText,
          ai_analysis: aiAnalysisPayload,
          created_at: timestamp,
        };
        await pool.query(
          `INSERT INTO corsair_entities (id, created_at, updated_at, account_id, entity_id, entity_type, version, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET updated_at = $3, data = $8;`,
          [metricEntityId, timestamp, timestamp, accountId, sessionId, "speech_metric", "1", JSON.stringify(metricPayload)]
        );

        await pool.query(
          "INSERT INTO audit_logs (event_type, description) VALUES ($1, $2)",
          [
            "WORKFLOW_EXECUTION",
            JSON.stringify({
              workflow: "Direct Audio Analysis Pipeline",
              status: "Success",
              feedbackStatus,
              sessionId,
              metrics: finalMetrics,
              practice_level: practiceLevelResult.level,
              practice_focus: practiceFocus,
              recommended_exercise: recommendedExercise,
            }),
          ]
        );
      } catch (auditErr: any) {
        console.warn("Corsair sync notice:", auditErr.message);
      }
    } catch (poolPersistErr: any) {
      console.warn("[STAGE_7_POOL_FALLBACK] Postgres pool persistence failed, falling back to Supabase SDK:", poolPersistErr.message);
    }
  }

  if (!persistedViaPool) {
    await supabase.from("speech_metrics").upsert(
      {
        session_id: sessionId,
        repetitions: finalMetrics.repetitions,
        pauses: finalMetrics.pauses,
        prolongations: finalMetrics.prolongations,
        blocks: finalMetrics.blocks,
        sound_repetitions: acousticResult.soundRepetitionsCount,
        syllable_repetitions: acousticResult.syllableRepetitionsCount,
        word_repetitions: 0,
        interjections: 0,
        speech_rate: null,
        model_version: acousticResult.modelVersion,
      },
      { onConflict: "session_id" }
    );

    await supabase.from("ai_observations").upsert(
      {
        session_id: sessionId,
        observation: observationText,
        observation_text: observationText,
        transcript: null,
        ai_analysis: aiAnalysisPayload,
        practice_focus: practiceFocus,
        recommended_exercise: recommendedExercise,
        recommended_duration: recommendedDuration,
        patient_feedback: patientFeedback,
        slp_summary: slpSummary,
        recommendation_reason: recommendationReason,
        ai_model: aiModelLabel,
        processing_model: processingModelLabel,
        transcription_provider: null,
        ai_confidence: acousticResult.confidenceAvailable ? acousticResult.confidenceScore : null,
      },
      { onConflict: "session_id" }
    );

    await supabase
      .from("sessions")
      .update({
        review_status: "READY_FOR_REVIEW",
        analysis_status: "completed",
        practice_level: practiceLevelResult.level,
        analyzed_at: new Date().toISOString(),
        duration: authoritativeDuration,
        transcript: null,
        ai_analysis: aiAnalysisPayload,
        practice_focus: practiceFocus,
        recommended_exercise: recommendedExercise,
        recommended_duration: recommendedDuration,
      })
      .eq("id", sessionId);
  }

  console.log(`[PIPELINE_SUCCESS] Successfully analyzed raw audio and saved session ${sessionId} (feedbackStatus=${feedbackStatus})`);

  return {
    success: true,
    sessionId,
    pipelineMode: "direct_audio",
    transcript: null,
    audioDurationSec: acousticResult.totalDurationSec,
    processingStatus: acousticResult.processingStatus,
    feedbackStatus,
    aiFeedbackAvailable,
    speechMetrics: {
      speechRate: null,
      pauses: finalMetrics.pauses,
      possibleRepetitions: finalMetrics.repetitions,
      possibleProlongations: finalMetrics.prolongations,
      possibleBlocks: finalMetrics.blocks,
    },
    detectedAcousticPatterns: acousticResult.events,
    pauseMeasurements: acousticResult.pauseMetrics,
    speechTiming: acousticResult.speechTiming,
    speechTimingObservations: acousticResult.speechTimingObservations,
    spectralFeatures: acousticResult.spectralFeatures,
    modelPrediction: acousticResult.modelPrediction || null,
    confidenceAvailable: acousticResult.confidenceAvailable,
    confidenceScore: acousticResult.confidenceScore,
    aiAnalysis: aiAnalysisPayload,
    practiceLevel: practiceLevelResult.level,
    observation: observationText,
  };
}
