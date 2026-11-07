import { spawnSync } from "child_process";
import { GoogleGenAI } from "@google/genai";
import { processTranscriptWithGroq, transcribeAudioWithGroqWhisper, WhisperWordTimestamp } from "./groqService";
import {
  analyzeSpeechWithGemini,
  GeminiSpeechAnalysisResult,
  AreaHistoricalProgress,
} from "./geminiService";
import { analyzeAudioAcoustics } from "./acousticAudioAnalyzer";
import { analyzeAudioWithPythonMLService } from "./stammeringDetectionClient";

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
}

export interface SpeechAnalysisPipelineOutput {
  success: boolean;
  sessionId: string;
  transcript: string;
  speechMetrics: {
    speechRate: number;
    pauses: number;
    possibleRepetitions: number;
    possibleProlongations: number;
  };
  aiAnalysis: {
    summary: string;
    practiceFocus: string;
    recommendedExercise: string;
    recommendedDuration: number;
    patientFeedback: string;
    slpSummary: string;
    recommendationReason: string;
    observations: Array<{ type: string; description: string }>;
    confidence: number;
    aiModel: string;
    processingModel: string;
    transcriptionProvider: string;
  };
  practiceLevel: string;
  observation: string;
}

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
        retryOptions: { attempts: 1 },
      },
    })
  : null;

function normalizeCount(val: any): number {
  if (val === null || val === undefined) return 0;
  if (Array.isArray(val)) return val.length;
  if (typeof val === "number") return isNaN(val) ? 0 : Math.max(0, Math.round(val));
  if (typeof val === "string") {
    const parsed = parseFloat(val);
    return isNaN(parsed) ? 0 : Math.max(0, Math.round(parsed));
  }
  return 0;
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
 * Fallback Gemini Multimodal Audio Transcriber if Groq Whisper is unavailable or fails.
 * Strictly performs verbatim speech-to-text transcription only (never used as an acoustic stammering detector).
 */
export async function fallbackGeminiTranscription(audioBuffer: Buffer, mimeType: string) {
  if (!ai) return null;
  const base64Audio = audioBuffer.toString("base64");
  const effectiveMime = mimeType ? mimeType.split(";")[0].trim() : "audio/webm";

  const sttPrompt = `You are a verbatim speech-to-text transcriber for SpeakEase speech practice.
Transcribe only what is spoken in the audio (preserving any repeated words or syllables verbatim) and return valid JSON:
{
  "transcript": "<verbatim spoken words or empty string>"
}`;

  for (const model of ["gemini-2.5-flash", "gemini-flash-latest"]) {
    try {
      const response = await ai.models.generateContent({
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
          thinkingConfig: { thinkingBudget: 0 },
          abortSignal: AbortSignal.timeout(8000),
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
 * Central Orchestration Service for the SpeakEase Multi-AI Processing Pipeline:
 * PATIENT VOICE -> GROQ WHISPER (Primary STT) / GEMINI (Fallback STT) -> GROQ (Fast Structuring) -> GEMINI (Deep Clinical Analysis) -> SUPABASE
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
}: SpeechAnalysisPipelineInput): Promise<SpeechAnalysisPipelineOutput> {
  console.log(`[PIPELINE_START] Beginning Multi-AI processing pipeline for session ${sessionId}`);

  // STAGE 1: AUDIO VALIDATION & SECURE PERSISTENCE
  if (!audioBuffer || audioBuffer.length === 0) {
    console.error(`[ai_pipeline_failed] Audio buffer is empty for session ${sessionId}`);
    throw new Error("AUDIO_RETRIEVAL_FAILED: Audio buffer is empty or missing.");
  }

  // Update session status to processing
  try {
    await supabase.from("sessions").update({ analysis_status: "processing" }).eq("id", sessionId);
    if (pool) {
      await pool.query("UPDATE sessions SET analysis_status = 'processing' WHERE id = $1", [sessionId]);
    }
  } catch (statusErr: any) {
    console.warn("Could not set processing status:", statusErr.message);
  }

  // Save raw audio to Postgres session_audio table and Supabase storage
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

        // Verify saved audio
        const verifyRes = await pool.query(
          "SELECT octet_length(audio_data) as len FROM session_audio WHERE session_id = $1",
          [sessionId]
        );
        if (!verifyRes.rows.length || !verifyRes.rows[0].len || Number(verifyRes.rows[0].len) === 0) {
          throw new Error("AUDIO_STORAGE_FAILED: Verification of saved audio failed in database");
        }
        savedToDbOrStorage = true;
        console.log(`[AUDIO_SAVED] Audio verified in database for session ${sessionId} (${verifyRes.rows[0].len} bytes)`);

        // Save optional metadata columns on session_audio and sessions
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
        // Also try default .webm path if custom extension wasn't used previously
        console.warn("Supabase storage upload notice:", uploadErr.message);
      }
    } catch (storageErr: any) {
      console.warn("Supabase storage sync notice:", storageErr.message);
    }

    if (!savedToDbOrStorage) {
      throw new Error("AUDIO_STORAGE_FAILED: Could not persist audio recording to storage.");
    }
  }

  // Determine Authoritative Duration
  let authoritativeDuration = sessionInfo.duration || 0;
  try {
    const probeResult = spawnSync("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      "-"
    ], { input: audioBuffer, timeout: 5000 });
    const out = probeResult.stdout?.toString().trim();
    const durSec = parseFloat(out);
    if (!isNaN(durSec) && durSec > 0) {
      authoritativeDuration = durSec < 1 ? 1 : Math.round(durSec);
    }
  } catch (ffErr: any) {
    console.warn("ffprobe inspection notice:", ffErr.message);
  }

  if (authoritativeDuration <= 0) authoritativeDuration = 1;

  // STAGE 2: VOICE-TO-TEXT (GROQ WHISPER PRIMARY -> GEMINI MULTIMODAL FALLBACK)
  let transcript = "";
  let transcriptionProvider = "groq-whisper";
  let wordTimestamps: WhisperWordTimestamp[] = [];

  const groqWhisperResult = await transcribeAudioWithGroqWhisper(audioBuffer, mimeType).catch((groqErr) => {
    console.warn("[transcription_notice] Primary Groq Whisper encountered an issue:", groqErr?.message || groqErr);
    return null;
  });

  if (groqWhisperResult?.words && groqWhisperResult.words.length > 0) {
    wordTimestamps = groqWhisperResult.words;
  }

  if (groqWhisperResult && groqWhisperResult.transcript && groqWhisperResult.transcript.trim().length > 0) {
    transcript = groqWhisperResult.transcript.trim();
    transcriptionProvider = "groq-whisper";
  } else {
    // Fallback to Gemini multimodal verbatim speech transcription
    console.log(`[transcription_notice] Groq Whisper unavailable or empty, engaging resilient Gemini verbatim transcriber for session ${sessionId}`);
    const fallbackStt = await fallbackGeminiTranscription(audioBuffer, mimeType).catch((gemErr) => {
      console.warn("[transcription_notice] Gemini fallback transcriber error:", gemErr?.message || gemErr);
      return null;
    });

    if (fallbackStt && fallbackStt.transcript && fallbackStt.transcript.trim().length > 0) {
      transcript = fallbackStt.transcript.trim();
      transcriptionProvider = "gemini-fallback";
    }
  }

  // Ensure transcription failures produce a clear, actionable error rather than generating misleading results
  if (!transcript || transcript.trim().length === 0) {
    throw new Error(
      "TRANSCRIPTION_FAILED: Could not transcribe spoken audio from this recording. Please ensure your microphone is working and speak clearly."
    );
  }

  // Fetch reading passage text if assigned exercise or general practice session
  let targetPassageText: string | null = sessionInfo.target_passage_text || null;
  let exerciseTitle: string | null = sessionInfo.passage_title || null;
  if (sessionInfo.exercise_id) {
    try {
      const { data: exData } = await supabase
        .from("exercises")
        .select("name, plain_practice_text")
        .eq("id", sessionInfo.exercise_id)
        .maybeSingle();
      if (exData) {
        if (exData.name) exerciseTitle = exData.name;
        if (exData.plain_practice_text) targetPassageText = exData.plain_practice_text;
      }
    } catch (exErr: any) {
      console.warn("Could not fetch exercise info:", exErr.message);
    }
  }

  // STAGE 2.5: PYTHON AUDIO ML SERVICE + DEEP ACOUSTIC SIGNAL ANALYSIS
  const pythonMlResult = await analyzeAudioWithPythonMLService({
    audioBuffer,
    transcript,
    wordTimestamps,
    targetPassageText,
  });

  const acousticResult = analyzeAudioAcoustics({
    audioBuffer,
    transcript,
    targetPassageText,
    fallbackDurationSec: authoritativeDuration,
    wordTimestamps,
    pythonMlResult,
  });

  // Calculate Speaking Rate (WPM = spoken words / total recording duration in minutes)
  // Articulation rate (activeWpm) is kept separate inside acousticResult
  const wordCount = acousticResult.wordCount;
  const calculatedWpm = acousticResult.overallWpm;

  // STAGE 3: FAST PROCESSING LAYER (GROQ)
  let groqResult = await processTranscriptWithGroq(transcript, {
    repetitions: acousticResult.repetitionsCount,
    pauses: acousticResult.pausesCount,
    speech_rate: calculatedWpm,
  });

  const processingModel = groqResult?.provider === "groq" ? "groq/llama-3.3-70b" : "fast-parser";

  // STAGE 4: HISTORICAL PATIENT CONTEXT & TREND COMPARISON (Same user & comparable exercise scope only)
  let priorContext = "Baseline practice session (no prior comparable recorded session).";
  let historicalData: AreaHistoricalProgress = {
    hasHistory: false,
    sessionCount: 0,
    explanation: "Baseline practice session. Complete more practice sessions to view your progress trends over time.",
  };

  try {
    const currentExerciseId = sessionInfo?.exercise_id || null;
    const { data: rawPriorSessions } = await supabase
      .from("sessions")
      .select("id, created_at, duration, exercise_id, analysis_status")
      .eq("user_id", user.id)
      .neq("id", sessionId)
      .order("created_at", { ascending: false })
      .limit(10);

    const priorSessions = (rawPriorSessions || [])
      .filter(
        (s: any) =>
          (s.exercise_id || null) === currentExerciseId &&
          (!s.analysis_status || s.analysis_status === "completed")
      )
      .slice(0, 5);

    if (priorSessions.length > 0) {
      const priorSessionIds = priorSessions.map((s: any) => s.id);
      const { data: priorMetricsList } = await supabase
        .from("speech_metrics")
        .select("session_id, repetitions, pauses, prolongations, speech_rate, created_at")
        .in("session_id", priorSessionIds);

      const metricsMap = new Map((priorMetricsList || []).map((m: any) => [m.session_id, m]));
      const formattedPrevious: Array<{
        id: string;
        date: string;
        wpm: number;
        repetitions: number;
        pauses: number;
        durationSec: number;
      }> = [];

      priorSessions.forEach((s: any) => {
        const m = metricsMap.get(s.id) as any;
        if (m) {
          formattedPrevious.push({
            id: s.id,
            date: new Date(s.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
            wpm: Number(m.speech_rate) || 0,
            repetitions: Number(m.repetitions) || 0,
            pauses: Number(m.pauses) || 0,
            durationSec: Number(s.duration) || 0,
          });
        }
      });

      if (formattedPrevious.length > 0) {
        const lastSession = formattedPrevious[0];
        const rateDiff = calculatedWpm - lastSession.wpm;
        const rateDiffStr = rateDiff > 0 ? `+${rateDiff} WPM` : `${rateDiff} WPM`;

        priorContext = `Prior comparable session on ${lastSession.date}: Speech rate ${lastSession.wpm} WPM, repetitions ${lastSession.repetitions}, pauses ${lastSession.pauses}.`;
        historicalData = {
          hasHistory: true,
          sessionCount: formattedPrevious.length,
          rateChangeWpm: rateDiff,
          explanation: `Your speaking rate changed from ${lastSession.wpm} WPM in your previous session on ${lastSession.date} to ${calculatedWpm} WPM today (${rateDiffStr}). Review both recordings to compare your pacing.`,
          previousSessions: formattedPrevious,
        };
      }
    }
  } catch (priorErr: any) {
    console.warn("Could not load prior session context:", priorErr.message);
  }

  // Consolidate metrics
  const finalMetrics = {
    repetitions: acousticResult.repetitionsCount,
    pauses: acousticResult.pausesCount,
    prolongations: acousticResult.prolongationsCount,
    blocks: acousticResult.blocksCount,
    speech_rate: calculatedWpm,
  };

  const practiceLevelResult = calculatePracticeLevel(finalMetrics);

  // STAGE 5: DEEP REASONING & PERSONALIZED RECOMMENDATIONS (GEMINI)
  const geminiResult: GeminiSpeechAnalysisResult = await analyzeSpeechWithGemini({
    transcript,
    groqOutput: groqResult,
    duration: authoritativeDuration,
    speechRate: finalMetrics.speech_rate,
    repetitions: finalMetrics.repetitions,
    pauses: finalMetrics.pauses,
    prolongations: finalMetrics.prolongations,
    blocks: finalMetrics.blocks,
    practiceLevel: practiceLevelResult.level,
    priorContext,
    historicalData,
    exerciseTitle,
    acousticEvents: acousticResult.events,
    pauseDetails: acousticResult.pauseDetails,
  });

  const observationText = geminiResult.slpSummary || geminiResult.sessionSummary;

  // STAGE 6: PERSISTENCE INTO SUPABASE & POSTGRES (SOURCE OF TRUTH)
  console.log(`[ai_analysis_saved] Persisting multi-AI results to Supabase for session ${sessionId}`);

  const aiAnalysisPayload = {
    summary: geminiResult.sessionSummary,
    practiceFocus: geminiResult.practiceFocus,
    recommendedExercise: geminiResult.recommendedExercise,
    recommendedDuration: geminiResult.recommendedDurationMinutes,
    patientFeedback: geminiResult.patientFeedback,
    slpSummary: geminiResult.slpSummary,
    recommendationReason: geminiResult.recommendationReason,
    observations: geminiResult.observations,
    confidence: geminiResult.confidence,
    aiModel: geminiResult.modelUsed,
    processingModel,
    transcriptionProvider,

    // Phase 2 Audio ML & Acoustic Metadata
    stammeringModelVersion: acousticResult.modelVersion,
    processingStatus: acousticResult.processingStatus,
    audioQualityWarnings: acousticResult.audioQualityWarnings || [],
    insufficientEvidenceReason: acousticResult.insufficientEvidenceReason || null,
    multiLabelCounts: {
      sound_repetition: acousticResult.soundRepetitionsCount || 0,
      syllable_repetition: acousticResult.syllableRepetitionsCount || 0,
      word_repetition: acousticResult.wordRepetitionsCount || 0,
      prolongation: acousticResult.prolongationsCount || 0,
      possible_block: acousticResult.blocksCount || 0,
      interjection: acousticResult.interjectionsCount || 0,
      natural_pause: acousticResult.naturalPausesCount || 0,
    },

    // Separate Experimental Scikit-Learn Model Output (Non-Diagnostic, Uncalibrated)
    experimentalModel: pythonMlResult?.experimental_model || null,

    // Deep Unified Acoustic Analysis Data
    acousticAnalysis: acousticResult,
    events: acousticResult.events,
    pauseDetails: acousticResult.pauseDetails,

    // Area-Specific Structures
    repetitions: geminiResult.repetitions,
    prolongations: geminiResult.prolongations,
    blocks: geminiResult.blocks,
    speechRate: geminiResult.speechRate,
    pauses: geminiResult.pauses,
    breathAndPhrasing: geminiResult.breathAndPhrasing,
    historicalProgress: geminiResult.historicalProgress,
    transcript,
  };

  let persistedViaPool = false;
  if (pool) {
    try {
      // Upsert speech_metrics (including blocks and fine-grained counts when columns exist)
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
            acousticResult.soundRepetitionsCount || 0,
            acousticResult.syllableRepetitionsCount || 0,
            acousticResult.wordRepetitionsCount || 0,
            acousticResult.interjectionsCount || 0,
            finalMetrics.speech_rate,
            acousticResult.modelVersion || "speakease-acoustic-dsp-v2.1",
          ]
        );
      } catch (metricErr: any) {
        console.warn("speech_metrics fallback:", metricErr.message);
        await pool.query("DELETE FROM speech_metrics WHERE session_id = $1", [sessionId]);
        await pool.query(
          `INSERT INTO speech_metrics (session_id, repetitions, pauses, prolongations, speech_rate, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW())`,
          [sessionId, finalMetrics.repetitions, finalMetrics.pauses, finalMetrics.prolongations, finalMetrics.speech_rate]
        );
      }

      // Upsert ai_observations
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
            transcript,
            JSON.stringify(aiAnalysisPayload),
            geminiResult.practiceFocus,
            geminiResult.recommendedExercise,
            geminiResult.recommendedDurationMinutes,
            geminiResult.patientFeedback,
            geminiResult.slpSummary,
            geminiResult.recommendationReason,
            geminiResult.modelUsed,
            processingModel,
            transcriptionProvider,
            geminiResult.confidence,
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
            transcript,
            JSON.stringify(aiAnalysisPayload),
            geminiResult.practiceFocus,
            geminiResult.recommendedExercise,
            geminiResult.recommendedDurationMinutes,
            geminiResult.patientFeedback,
            geminiResult.slpSummary,
            geminiResult.recommendationReason,
            geminiResult.modelUsed,
            processingModel,
            transcriptionProvider,
            geminiResult.confidence,
          ]
        );
      }

      // Update sessions table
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
          transcript,
          JSON.stringify(aiAnalysisPayload),
          geminiResult.practiceFocus,
          geminiResult.recommendedExercise,
          geminiResult.recommendedDurationMinutes,
          sessionId,
        ]
      );

      persistedViaPool = true;

      // Sync to corsair_entities & audit_logs
      try {
        const timestamp = new Date().toISOString();
        const accountId = "default";
        const metricEntityId = `metric_${sessionId}`;
        const metricPayload = {
          session_id: sessionId,
          repetitions: finalMetrics.repetitions,
          pauses: finalMetrics.pauses,
          prolongations: finalMetrics.prolongations,
          speech_rate: finalMetrics.speech_rate,
          practice_level: practiceLevelResult.level,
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
              workflow: "Multi-AI Speech Analysis Pipeline",
              status: "Success",
              sessionId,
              metrics: finalMetrics,
              practice_level: practiceLevelResult.level,
              aiAnalysis: aiAnalysisPayload,
            }),
          ]
        );
      } catch (auditErr: any) {
        console.warn("Corsair sync notice:", auditErr.message);
      }
    } catch (poolPersistErr: any) {
      console.warn("[STAGE_6_POOL_FALLBACK] Postgres pool persistence failed, falling back to Supabase SDK:", poolPersistErr.message);
    }
  }

  if (!persistedViaPool) {
    // Supabase JS SDK direct upsert
    await supabase.from("speech_metrics").upsert({
      session_id: sessionId,
      repetitions: finalMetrics.repetitions,
      pauses: finalMetrics.pauses,
      prolongations: finalMetrics.prolongations,
      speech_rate: finalMetrics.speech_rate,
    }, { onConflict: "session_id" });

    await supabase.from("ai_observations").upsert({
      session_id: sessionId,
      observation: observationText,
      observation_text: observationText,
      transcript,
      ai_analysis: aiAnalysisPayload,
      practice_focus: geminiResult.practiceFocus,
      recommended_exercise: geminiResult.recommendedExercise,
      recommended_duration: geminiResult.recommendedDurationMinutes,
      patient_feedback: geminiResult.patientFeedback,
      slp_summary: geminiResult.slpSummary,
      recommendation_reason: geminiResult.recommendationReason,
      ai_model: geminiResult.modelUsed,
      processing_model: processingModel,
      transcription_provider: transcriptionProvider,
      ai_confidence: geminiResult.confidence,
    }, { onConflict: "session_id" });

    await supabase.from("sessions").update({
      review_status: "READY_FOR_REVIEW",
      analysis_status: "completed",
      practice_level: practiceLevelResult.level,
      analyzed_at: new Date().toISOString(),
      duration: authoritativeDuration,
      transcript,
      ai_analysis: aiAnalysisPayload,
      practice_focus: geminiResult.practiceFocus,
      recommended_exercise: geminiResult.recommendedExercise,
      recommended_duration: geminiResult.recommendedDurationMinutes,
    }).eq("id", sessionId);
  }

  console.log(`[PIPELINE_SUCCESS] Successfully analyzed and saved session ${sessionId}`);

  return {
    success: true,
    sessionId,
    transcript,
    speechMetrics: {
      speechRate: finalMetrics.speech_rate,
      pauses: finalMetrics.pauses,
      possibleRepetitions: finalMetrics.repetitions,
      possibleProlongations: finalMetrics.prolongations,
    },
    aiAnalysis: aiAnalysisPayload,
    practiceLevel: practiceLevelResult.level,
    observation: observationText,
  };
}
