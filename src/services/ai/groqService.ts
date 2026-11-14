import dotenv from "dotenv";
dotenv.config({ override: true });

export interface GroqFastProcessingResult {
  cleaned_transcript: string;
  word_count: number;
  possible_repetition_mentions: number;
  pause_mentions: number;
  processing_summary: string;
  provider: "groq" | "fallback";
}

export interface WhisperWordTimestamp {
  word: string;
  start: number;
  end: number;
}

export async function transcribeAudioWithGroqWhisper(
  audioBuffer: Buffer,
  mimeType: string = "audio/webm"
): Promise<{
  transcript: string;
  wordCount: number;
  durationSec: number;
  speechRate: number;
  words?: WhisperWordTimestamp[];
} | null> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey || apiKey.trim() === "" || apiKey === "YOUR_GROQ_API_KEY") {
    return null;
  }
  console.log(`[groq_whisper_started] Groq Whisper-large-v3-turbo STT initiated (${audioBuffer.length} bytes)`);
  try {
    const effectiveMime = mimeType ? mimeType.split(";")[0].trim() : "audio/webm";
    const formData = new FormData();
    formData.append("file", new Blob([audioBuffer], { type: effectiveMime }), "recording.webm");
    formData.append("model", "whisper-large-v3-turbo");
    formData.append("response_format", "verbose_json");
    formData.append("timestamp_granularities[]", "word");
    formData.append("timestamp_granularities[]", "segment");
    formData.append(
      "prompt",
      "Transcribe speech verbatim including any stuttered syllables, sound repetitions, word repetitions, prolongations, and hesitations, e.g., I I I, s-s-see, th-that, um, uh."
    );

    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
      signal: AbortSignal.timeout(12000),
    });

    if (!response.ok) {
      console.warn(`[groq_whisper_notice] Groq Whisper returned HTTP ${response.status}`);
      return null;
    }

    const data: any = await response.json();
    const transcript = (data.text || "").trim();
    if (!transcript) return null;

    const durationSec = typeof data.duration === "number" && data.duration > 0 ? data.duration : 0;
    const words = transcript.split(/\s+/).filter(Boolean);
    const speechRate = durationSec > 0 ? Math.round((words.length / durationSec) * 60) : 0;
    const wordTimestamps: WhisperWordTimestamp[] = Array.isArray(data.words)
      ? data.words
          .filter((w: any) => w && typeof w.word === "string" && typeof w.start === "number")
          .map((w: any) => ({
            word: w.word.trim(),
            start: Number(w.start),
            end: typeof w.end === "number" ? Number(w.end) : Number(w.start) + 0.3,
          }))
      : [];

    console.log(`[groq_whisper_completed] Groq Whisper transcribed ${words.length} words (${wordTimestamps.length} word timestamps).`);
    return {
      transcript,
      wordCount: words.length,
      durationSec,
      speechRate,
      words: wordTimestamps,
    };
  } catch (err: any) {
    console.warn("[groq_whisper_notice] Groq Whisper error:", err.message || err);
    return null;
  }
}

/**
 * Groq Fast Processing Layer.
 * Performs fast language processing, transcript cleaning, word count extraction,
 * and preliminary hesitation detection to prepare structured context for Gemini.
 * Strictly non-diagnostic and computational only.
 */
export async function processTranscriptWithGroq(
  transcript: string,
  acousticMetrics?: {
    repetitions?: number;
    pauses?: number;
    speech_rate?: number;
  }
): Promise<GroqFastProcessingResult | null> {
  const apiKey = process.env.GROQ_API_KEY;
  console.log(`[groq_processing_started] Fast transcript structuring initiated for: "${transcript.substring(0, 60)}..."`);

  if (!transcript || transcript.trim().length === 0) {
    return {
      cleaned_transcript: "",
      word_count: 0,
      possible_repetition_mentions: 0,
      pause_mentions: 0,
      processing_summary: "No spoken transcript detected in this practice session.",
      provider: "fallback",
    };
  }

  if (!apiKey || apiKey.trim() === "" || apiKey === "YOUR_GROQ_API_KEY") {
    console.log("[groq_processing_notice] GROQ_API_KEY not configured, utilizing built-in fast parser.");
    return fallbackLocalParser(transcript, acousticMetrics);
  }

  try {
    const prompt = `You are a fast language processing engine for speech practice transcripts in SpeakEase.
Perform lightweight linguistic structuring on this transcript.

CRITICAL RULES:
- DO NOT make any medical or clinical diagnoses.
- DO NOT claim any speech disorder.
- Only perform fast computational language processing.

TRANSCRIPT:
"${transcript}"

ACOUSTIC HINTS (if any):
- Repetitions: ${acousticMetrics?.repetitions ?? 0}
- Pauses: ${acousticMetrics?.pauses ?? 0}
- Speech Rate: ${acousticMetrics?.speech_rate ?? 0} WPM

Return a valid JSON object with this exact structure:
{
  "cleaned_transcript": "<cleaned transcript with normalized punctuation and spacing>",
  "word_count": <integer word count>,
  "possible_repetition_mentions": <integer count of repeated words/syllables observed in text, e.g. 'I... I'>,
  "pause_mentions": <integer count of explicit hesitation indicators in text, e.g. ellipses '...'>,
  "processing_summary": "<short 1-sentence objective factual summary of transcript features>"
}`;

    const candidateModels = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
    let response: Response | null = null;

    for (const modelName of candidateModels) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelName,
            messages: [
              {
                role: "system",
                content: "You are a fast computational text processor. Respond only in valid JSON format.",
              },
              {
                role: "user",
                content: prompt,
              },
            ],
            response_format: { type: "json_object" },
            temperature: 0.1,
            max_tokens: 350,
          }),
          signal: AbortSignal.timeout(4500),
        });

        if (res.ok) {
          response = res;
          break;
        } else {
          console.log(`[groq_processing_info] Groq model '${modelName}' returned status ${res.status}`);
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            break;
          }
        }
      } catch (e) {
        console.log(`[groq_processing_info] Groq request for '${modelName}' failed, trying fallback.`);
      }
    }

    if (!response || !response.ok) {
      console.log("[groq_processing_info] Groq API unavailable or model unsupported. Using local fast parser fallback.");
      return fallbackLocalParser(transcript, acousticMetrics);
    }

    const json: any = await response.json();
    const content = json.choices?.[0]?.message?.content;
    if (!content) {
      return fallbackLocalParser(transcript, acousticMetrics);
    }

    const parsed = JSON.parse(content);
    console.log(`[groq_processing_completed] Groq fast structuring completed (${parsed.word_count || 0} words).`);

    return {
      cleaned_transcript: parsed.cleaned_transcript || transcript,
      word_count: typeof parsed.word_count === "number" ? parsed.word_count : transcript.split(/\s+/).filter(Boolean).length,
      possible_repetition_mentions: typeof parsed.possible_repetition_mentions === "number" ? parsed.possible_repetition_mentions : 0,
      pause_mentions: typeof parsed.pause_mentions === "number" ? parsed.pause_mentions : 0,
      processing_summary: parsed.processing_summary || "Transcript processed for clinical analysis.",
      provider: "groq",
    };
  } catch (err: any) {
    console.log("[groq_processing_info] Groq fast processing fallback executed:", err?.message || err);
    return fallbackLocalParser(transcript, acousticMetrics);
  }
}

function fallbackLocalParser(
  transcript: string,
  acousticMetrics?: { repetitions?: number; pauses?: number; speech_rate?: number }
): GroqFastProcessingResult {
  const words = transcript.split(/\s+/).filter(Boolean);
  
  // Fast regex-based repetition and pause mention detection
  let repCount = acousticMetrics?.repetitions ?? 0;
  const wordRepMatches = transcript.match(/\b(\w+)\s+\1\b/gi);
  if (wordRepMatches) {
    repCount = Math.max(repCount, wordRepMatches.length);
  }

  let pauseCount = acousticMetrics?.pauses ?? 0;
  const ellipsisMatches = transcript.match(/\.{2,}|\b(um|uh|er|ah)\b/gi);
  if (ellipsisMatches) {
    pauseCount = Math.max(pauseCount, ellipsisMatches.length);
  }

  const cleaned = transcript.replace(/\s+/g, " ").trim();

  let summary = `Transcript contains ${words.length} words.`;
  if (repCount > 0 && pauseCount > 0) {
    summary = `Transcript contains ${words.length} words with ${repCount} possible repetition(s) and ${pauseCount} observed pause(s).`;
  } else if (repCount > 0) {
    summary = `Transcript contains ${words.length} words with ${repCount} possible repeated word(s).`;
  } else if (pauseCount > 0) {
    summary = `Transcript contains ${words.length} words with ${pauseCount} observed pause(s).`;
  }

  return {
    cleaned_transcript: cleaned,
    word_count: words.length,
    possible_repetition_mentions: repCount,
    pause_mentions: pauseCount,
    processing_summary: summary,
    provider: "fallback",
  };
}

import { isClinicallySafeText } from "../../lib/practiceFluency";
import type {
  AcousticPauseMetrics,
  AcousticSpeechTiming,
  AcousticSpectralFeatures,
  DetailedSpeechEvent,
} from "./acousticAudioAnalyzer";
import type { PythonMLModelPredictionSummary } from "./stammeringDetectionClient";

export interface DirectAudioGroqInput {
  audioDurationSec: number;
  processingStatus: "completed" | "insufficient_evidence" | "error";
  audioQualityWarnings: string[];
  pauseMetrics: AcousticPauseMetrics;
  speechTiming: AcousticSpeechTiming;
  speechTimingObservations: string[];
  spectralFeatures: AcousticSpectralFeatures;
  detectedAcousticPatterns: DetailedSpeechEvent[];
  counts: {
    repetitions: number;
    soundRepetitions: number;
    syllableRepetitions: number;
    prolongations: number;
    possibleBlocks: number;
    naturalPauses: number;
  };
  modelPrediction?: PythonMLModelPredictionSummary | null;
  exerciseTitle?: string | null;
}

export interface DirectAudioStructuredObservation {
  category: "timing" | "pauses" | "acoustic_patterns" | "spectral" | "ml_model" | "quality";
  observation: string;
  evidenceType: "measured" | "indicator";
}

export interface DirectAudioGroqResult {
  ok: boolean;
  provider: "groq" | "none";
  model: string | null;
  patternSummary: string | null;
  structuredObservations: DirectAudioStructuredObservation[];
  potentialPracticeFocusAreas: string[];
  conciseFeedback: string | null;
  slpReviewNotes: string | null;
  errorReason?: string;
}

const GROQ_DIRECT_AUDIO_MODELS = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];

/**
 * Groq Fast AI Processing Layer for Direct-Audio Analysis.
 * Processes structured pause metrics, speech timing, spectral features,
 * detected acoustic pattern indicators, audio duration, and supported ML predictions
 * WITHOUT Speech-to-Text transcription or fabricating measurements.
 *
 * Returns `{ ok: false, provider: "none" }` if GROQ_API_KEY is missing or the API fails —
 * never fabricates feedback locally.
 */
export async function processDirectAudioWithGroq(
  input: DirectAudioGroqInput
): Promise<DirectAudioGroqResult> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey || apiKey === "YOUR_GROQ_API_KEY") {
    console.warn("[groq_direct_audio_notice] GROQ_API_KEY is not configured; skipping Groq processing.");
    return {
      ok: false,
      provider: "none",
      model: null,
      patternSummary: null,
      structuredObservations: [],
      potentialPracticeFocusAreas: [],
      conciseFeedback: null,
      slpReviewNotes: null,
      errorReason: "GROQ_API_KEY is not configured.",
    };
  }

  // Strictly structured acoustic payload — NO raw audio bytes and NO transcript fields
  const structuredPayload = {
    audioDurationSec: input.audioDurationSec,
    processingStatus: input.processingStatus,
    exerciseTitle: input.exerciseTitle || "General Speech Practice",
    audioQualityWarnings: input.audioQualityWarnings,
    pauseMetrics: input.pauseMetrics,
    speechTiming: input.speechTiming,
    speechTimingObservations: input.speechTimingObservations,
    spectralFeatures: input.spectralFeatures,
    counts: input.counts,
    detectedAcousticPatterns: input.detectedAcousticPatterns.slice(0, 15).map((ev) => ({
      type: ev.type,
      category: ev.category,
      startTimeSec: ev.startTime,
      endTimeSec: ev.endTime,
      durationSec: ev.duration,
      detectionMethod: ev.detectionMethod,
      confidence: ev.confidence,
      reviewStatus: ev.reviewStatus,
      evidence: ev.evidence,
    })),
    modelPrediction: input.modelPrediction
      ? {
          supported: input.modelPrediction.supported,
          status: input.modelPrediction.status,
          modelName: input.modelPrediction.model_name || null,
          processedWindows: input.modelPrediction.processed_windows ?? 0,
          predictedLabels: input.modelPrediction.predicted_labels || [],
          maxModelScores: input.modelPrediction.max_model_scores || {},
          calibratedConfidenceAvailable: input.modelPrediction.calibrated_confidence_available,
          note: input.modelPrediction.note || input.modelPrediction.reason || null,
        }
      : null,
  };

  const systemPrompt = `You are a fast clinical-support speech signal structuring assistant for SpeakEase.
Analyze ONLY the provided structured acoustic and ML direct-audio measurements. Respond strictly with valid JSON.

CLINICAL SAFETY & DATA INTEGRITY RULES:
1. SpeakEase is a non-diagnostic speech-support platform. NEVER diagnose a speech disorder or classify severity.
2. NEVER generate, assume, or reference a speech transcript or WPM (there is no transcript).
3. NEVER invent measurements, timestamps, counts, or predictions beyond what is in the input JSON.
4. NEVER claim improvement or regression (there is no prior-session comparison in this payload).
5. Present heuristic acoustic indicators (repetitions, prolongations, possible_block) as unconfirmed indicators requiring SLP validation, NOT confirmed clinical stuttering events.
6. Natural pauses must NOT be penalized or framed as errors.
7. Flag uncertain findings (such as possible_block, low SNR, insufficient evidence, or uncalibrated ML window scores) for SLP review.`;

  const userPrompt = `Summarize and structure these direct-audio speech analysis results:
${JSON.stringify(structuredPayload, null, 2)}

Return a valid JSON object with this exact schema:
{
  "patternSummary": "<concise 1-2 sentence objective summary of observed timing, pauses, and acoustic pattern indicators>",
  "structuredObservations": [
    {
      "category": "<one of: timing, pauses, acoustic_patterns, spectral, ml_model, quality>",
      "observation": "<1 short factual sentence grounded strictly in input values>",
      "evidenceType": "<measured or indicator>"
    }
  ],
  "potentialPracticeFocusAreas": ["<1 to 3 short, supportive focus areas grounded in observed patterns, e.g. 'Gentle Vocal Onset', 'Continuous Breath Support', 'Steady Phrase Pacing'>"],
  "conciseFeedback": "<1-2 concise, patient-friendly non-diagnostic sentences highlighting observed effort/timing and any gentle practice focus>",
  "slpReviewNotes": "<1 short objective note for the SLP summarizing uncertain acoustic/ML indicators needing clinical validation>"
}`;

  let lastErrorReason = "Groq API request failed.";

  for (const modelName of GROQ_DIRECT_AUDIO_MODELS) {
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: modelName,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          response_format: { type: "json_object" },
          temperature: 0.15,
          max_tokens: 550,
        }),
        signal: AbortSignal.timeout(6000),
      });

      if (!res.ok) {
        lastErrorReason = `Groq HTTP ${res.status} on ${modelName}`;
        console.warn(`[groq_direct_audio_notice] Model '${modelName}' returned HTTP ${res.status}`);
        if (res.status === 401 || res.status === 403) {
          break;
        }
        continue;
      }

      const data: any = await res.json();
      const rawContent = data?.choices?.[0]?.message?.content;
      if (!rawContent || typeof rawContent !== "string") {
        lastErrorReason = `Empty content returned by ${modelName}`;
        continue;
      }

      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent);

      const patternSummary =
        typeof parsed.patternSummary === "string" ? parsed.patternSummary.trim() : "";
      const conciseFeedback =
        typeof parsed.conciseFeedback === "string" ? parsed.conciseFeedback.trim() : "";
      const slpReviewNotes =
        typeof parsed.slpReviewNotes === "string" ? parsed.slpReviewNotes.trim() : "";

      if (
        !isClinicallySafeText(patternSummary, { allowHistoryClaim: false }) ||
        !isClinicallySafeText(conciseFeedback, { allowHistoryClaim: false })
      ) {
        lastErrorReason = `Groq output failed clinical safety validation on ${modelName}`;
        console.warn(`[groq_direct_audio_notice] ${lastErrorReason}`);
        continue;
      }

      const allowedCategories = new Set([
        "timing",
        "pauses",
        "acoustic_patterns",
        "spectral",
        "ml_model",
        "quality",
      ]);
      const structuredObservations: DirectAudioStructuredObservation[] = Array.isArray(
        parsed.structuredObservations
      )
        ? parsed.structuredObservations
            .filter(
              (item: any) =>
                item &&
                typeof item.observation === "string" &&
                item.observation.trim().length > 0 &&
                isClinicallySafeText(item.observation.trim(), { allowHistoryClaim: false })
            )
            .slice(0, 8)
            .map((item: any) => ({
              category: allowedCategories.has(item.category) ? item.category : "timing",
              observation: item.observation.trim(),
              evidenceType: item.evidenceType === "indicator" ? "indicator" : "measured",
            }))
        : [];

      const potentialPracticeFocusAreas: string[] = Array.isArray(parsed.potentialPracticeFocusAreas)
        ? parsed.potentialPracticeFocusAreas
            .filter((s: any) => typeof s === "string" && s.trim().length >= 3 && s.trim().length <= 80)
            .map((s: string) => s.trim())
            .slice(0, 3)
        : [];

      console.log(`[groq_direct_audio_completed] Structured acoustic summary generated via ${modelName}.`);
      return {
        ok: true,
        provider: "groq",
        model: modelName,
        patternSummary,
        structuredObservations,
        potentialPracticeFocusAreas,
        conciseFeedback,
        slpReviewNotes:
          slpReviewNotes && isClinicallySafeText(slpReviewNotes, { allowHistoryClaim: false })
            ? slpReviewNotes
            : null,
      };
    } catch (err: any) {
      lastErrorReason = err?.name === "TimeoutError" ? `Groq timeout on ${modelName}` : `Groq error on ${modelName}`;
      console.warn(`[groq_direct_audio_notice] ${lastErrorReason}:`, err?.message || "request failed");
    }
  }

  return {
    ok: false,
    provider: "none",
    model: null,
    patternSummary: null,
    structuredObservations: [],
    potentialPracticeFocusAreas: [],
    conciseFeedback: null,
    slpReviewNotes: null,
    errorReason: lastErrorReason,
  };
}

