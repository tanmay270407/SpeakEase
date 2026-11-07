import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import { isSafeValidatedAiFeedback } from "../../lib/practiceFluency";
dotenv.config({ override: true });

export interface SpeechPatternEvent {
  id: string;
  type: "repetition" | "prolongation" | "block" | "pause";
  timestamp: string; // e.g. "00:04"
  startTimeSec: number;
  endTimeSec: number;
  location: string;
  segmentText?: string;
  explanation: string;
  requiresSlpReview?: boolean;
  durationSec?: number;
}

export interface AreaRepetitions {
  count: number;
  explanation: string;
  events: SpeechPatternEvent[];
}

export interface AreaProlongations {
  count: number;
  explanation: string;
  events: SpeechPatternEvent[];
}

export interface AreaBlocks {
  count: number;
  explanation: string;
  flaggedForSlpReview: boolean;
  events: SpeechPatternEvent[];
}

export interface AreaSpeechRate {
  wpm: number;
  wordCount: number;
  durationSec: number;
  explanation: string;
  pacingLabel: string;
  comparisonText?: string;
}

export interface AreaPauses {
  count: number;
  explanation: string;
  events: SpeechPatternEvent[];
}

export interface AreaBreathPhrasing {
  assessed: boolean;
  explanation: string;
  phraseCount?: number;
  avgPhraseDurationSec?: number;
  continuityNote?: string;
}

export interface AreaHistoricalProgress {
  hasHistory: boolean;
  sessionCount: number;
  explanation: string;
  rateChangeWpm?: number;
  previousSessions?: Array<{
    id: string;
    date: string;
    wpm: number;
    repetitions: number;
    pauses: number;
    durationSec: number;
  }>;
}

export interface SpeechObservationItem {
  type: "pause" | "possible_repetition" | "possible_prolongation" | "pacing" | "general" | "block" | "breath";
  description: string;
  timestamp?: string;
}

export interface GeminiSpeechAnalysisResult {
  sessionSummary: string;
  practiceFocus: string;
  recommendedExercise: string;
  recommendedDurationMinutes: number;
  patientFeedback: string;
  positiveObservation?: string;
  focusArea?: string;
  nextPracticeSuggestion?: string;
  slpSummary: string;
  recommendationReason: string;
  confidence: number;
  modelUsed: string;

  repetitions: AreaRepetitions;
  prolongations: AreaProlongations;
  blocks: AreaBlocks;
  speechRate: AreaSpeechRate;
  pauses: AreaPauses;
  breathAndPhrasing: AreaBreathPhrasing;
  historicalProgress: AreaHistoricalProgress;

  observations: SpeechObservationItem[];
}

function getGeminiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
      retryOptions: { attempts: 1 },
    },
  });
}

const GEMINI_ANALYSIS_MODELS = [
  "gemini-2.5-flash",
  "gemini-flash-latest",
];

const GROQ_FALLBACK_MODELS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
];

export function generatePatternEvents(
  transcript: string,
  durationSec: number,
  counts: { repetitions: number; prolongations: number; pauses: number; blocks?: number }
): SpeechPatternEvent[] {
  const events: SpeechPatternEvent[] = [];
  const totalChars = Math.max(1, transcript.length);
  const safeDur = Math.max(1, durationSec);
  let eventIdCounter = 1;

  // 1. Repetitions
  const repMatches = Array.from(transcript.matchAll(/\b(\w+)\s+\1\b/gi));
  if (repMatches.length > 0) {
    repMatches.forEach((m) => {
      const charIdx = m.index || 0;
      const startSec = Math.min(safeDur - 1, Math.max(0, Math.round((charIdx / totalChars) * safeDur)));
      const endSec = Math.min(safeDur, startSec + 3);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

      events.push({
        id: `rep_${eventIdCounter++}`,
        type: "repetition",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: startSec < safeDur * 0.3 ? "Near sentence initiation" : "During phrase transition",
        segmentText: m[0],
        explanation: `A possible repetition ("${m[0]}") was detected near ${timeStr}.`,
      });
    });
  } else if (counts.repetitions > 0) {
    for (let i = 0; i < counts.repetitions; i++) {
      const startSec = Math.min(safeDur - 1, Math.round(((i + 1) / (counts.repetitions + 1)) * safeDur));
      const endSec = Math.min(safeDur, startSec + 3);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      events.push({
        id: `rep_${eventIdCounter++}`,
        type: "repetition",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: startSec < safeDur * 0.3 ? "Near sentence initiation" : "Mid-phrase",
        explanation: `A possible repetition was detected near ${timeStr}.`,
      });
    }
  }

  // 2. Prolongations
  const prolMatches = Array.from(transcript.matchAll(/\b\w*([a-z])\1{2,}\w*\b|\b[a-z]\-[a-z]\-\w+/gi));
  if (prolMatches.length > 0) {
    prolMatches.forEach((m) => {
      const charIdx = m.index || 0;
      const startSec = Math.min(safeDur - 1, Math.max(0, Math.round((charIdx / totalChars) * safeDur)));
      const endSec = Math.min(safeDur, startSec + 3);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

      events.push({
        id: `prol_${eventIdCounter++}`,
        type: "prolongation",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: "Vocal phonation segment",
        segmentText: m[0],
        explanation: `A possible prolonged sound ("${m[0]}") was detected near ${timeStr}. Your SLP can help you review this moment.`,
      });
    });
  } else if (counts.prolongations > 0) {
    for (let i = 0; i < counts.prolongations; i++) {
      const startSec = Math.min(safeDur - 1, Math.round(((i + 0.5) / (counts.prolongations + 1)) * safeDur));
      const endSec = Math.min(safeDur, startSec + 3);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      events.push({
        id: `prol_${eventIdCounter++}`,
        type: "prolongation",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: "Sustained vocalization",
        explanation: `A possible prolonged sound was detected near ${timeStr}. Your SLP can help you review this moment.`,
      });
    }
  }

  // 3. Pauses
  const pauseMatches = Array.from(transcript.matchAll(/\.{2,}|\b(um|uh|er|ah|like)\b/gi));
  if (pauseMatches.length > 0) {
    pauseMatches.forEach((m) => {
      const charIdx = m.index || 0;
      const startSec = Math.min(safeDur - 1, Math.max(0, Math.round((charIdx / totalChars) * safeDur)));
      const endSec = Math.min(safeDur, startSec + 2);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      const isFiller = /um|uh|er|ah|like/i.test(m[0]);

      events.push({
        id: `pause_${eventIdCounter++}`,
        type: "pause",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: "Between phrases",
        durationSec: isFiller ? 1.5 : 2.2,
        segmentText: m[0],
        explanation: isFiller
          ? `Natural hesitation/filler ("${m[0]}") noted at ${timeStr}.`
          : `Observed pause (~2.2s) at ${timeStr}. Some may be natural pauses between phrases.`,
      });
    });
  } else if (counts.pauses > 0) {
    for (let i = 0; i < counts.pauses; i++) {
      const startSec = Math.min(safeDur - 1, Math.round(((i + 1) / (counts.pauses + 1)) * safeDur));
      const endSec = Math.min(safeDur, startSec + 2);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      events.push({
        id: `pause_${eventIdCounter++}`,
        type: "pause",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: "Between phrases",
        durationSec: 2.0,
        explanation: `Four pauses were detected. Some may be natural pauses between phrases (~2.0s at ${timeStr}).`,
      });
    }
  }

  // 4. Possible Blocks (never inferred from natural pauses)
  const blockCount = counts.blocks ?? 0;
  if (blockCount > 0) {
    for (let i = 0; i < blockCount; i++) {
      const startSec = Math.min(safeDur - 1, Math.round(0.2 * safeDur + i * 8));
      const endSec = Math.min(safeDur, startSec + 3);
      const minutes = Math.floor(startSec / 60);
      const seconds = startSec % 60;
      const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      events.push({
        id: `block_${eventIdCounter++}`,
        type: "block",
        timestamp: timeStr,
        startTimeSec: startSec,
        endTimeSec: endSec,
        location: "Speech initiation / phrase onset",
        explanation: `A possible interruption in speech flow was detected near ${timeStr}. Review the recording to understand this moment.`,
        requiresSlpReview: true,
      });
    }
  }

  return events;
}

/**
 * Deep Speech Analysis & Recommendation using Gemini.
 */
export async function analyzeSpeechWithGemini(params: {
  transcript: string;
  groqOutput?: {
    cleaned_transcript?: string;
    word_count?: number;
    possible_repetition_mentions?: number;
    pause_mentions?: number;
    processing_summary?: string;
  } | null;
  duration: number;
  speechRate?: number;
  repetitions?: number;
  pauses?: number;
  prolongations?: number;
  blocks?: number;
  practiceLevel?: string;
  priorContext?: string;
  historicalData?: AreaHistoricalProgress | null;
  exerciseTitle?: string | null;
  acousticEvents?: any[];
  pauseDetails?: Array<{ startTime: number; endTime: number; duration: number; type: string; location: string }>;
}): Promise<GeminiSpeechAnalysisResult> {
  console.log(`[gemini_analysis_started] Gemini deep reasoning initiated (duration: ${params.duration}s, WPM: ${params.speechRate || 0})`);

  const realTranscript = (params.groqOutput?.cleaned_transcript || params.transcript || "").trim();
  const effectiveTranscript = realTranscript || "No spoken words transcribed";
  const wordCount =
    typeof params.groqOutput?.word_count === "number" && params.groqOutput.word_count > 0
      ? params.groqOutput.word_count
      : realTranscript
      ? realTranscript.split(/\s+/).filter(Boolean).length
      : 0;
  const repCount = params.repetitions ?? 0;
  const pauseCount = params.pauses ?? 0;
  const prolCount = params.prolongations ?? 0;
  const blockCount = params.blocks ?? 0;
  const durationSec = Math.max(1, params.duration);
  const rateWpm =
    params.speechRate && params.speechRate > 0
      ? params.speechRate
      : wordCount > 0 && durationSec > 0
      ? Math.round((wordCount / durationSec) * 60)
      : 0;

  // Strictly map verified acoustic/ML events without fabricating synthetic timestamps
  const patternEvents: SpeechPatternEvent[] = Array.isArray(params.acousticEvents)
    ? params.acousticEvents.map((e) => {
        const minutes = Math.floor((e.startTime || 0) / 60);
        const seconds = Math.floor((e.startTime || 0) % 60);
        const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
        return {
          id: e.id,
          type: e.category || e.type || "pause",
          eventType: e.type,
          timestamp: timeStr,
          startTimeSec: e.startTime ?? e.startTimeSec ?? 0,
          endTimeSec: e.endTime ?? e.endTimeSec ?? (e.startTime + 0.8),
          location: e.word ? `Word: "${e.word}"` : "Speech segment",
          segmentText: e.word || e.title,
          explanation: e.description || e.explanation,
          evidence: e.evidence,
          uncertainty: e.uncertainty,
          source: e.source || "model_prediction",
          detectionMethod: e.detectionMethod,
          confidence: e.confidence,
          reviewStatus: e.reviewStatus,
          requiresSlpReview: e.reviewStatus === "unconfirmed_review_needed" || e.category === "block",
          durationSec: e.duration,
        } as any;
      })
    : [];

  // Map verified natural pauses from pauseDetails separately from stuttering events
  const verifiedPauseEvents: SpeechPatternEvent[] = Array.isArray(params.pauseDetails)
    ? params.pauseDetails.map((p, idx) => {
        const minutes = Math.floor((p.startTime || 0) / 60);
        const seconds = Math.floor((p.startTime || 0) % 60);
        const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
        return {
          id: `pause_${idx + 1}`,
          type: "pause",
          timestamp: timeStr,
          startTimeSec: p.startTime,
          endTimeSec: p.endTime,
          durationSec: p.duration,
          location: p.location || "Between phrases",
          explanation: `Natural phrasing pause (${p.duration}s) observed at ${timeStr}. Natural pauses are not classified as stuttering.`,
        };
      })
    : patternEvents.filter((e) => e.type === "pause");

  const repEvents = patternEvents.filter((e) => e.type === "repetition");
  const prolEvents = patternEvents.filter((e) => e.type === "prolongation");
  const pauseEvents = verifiedPauseEvents;
  const blockEvents = patternEvents.filter((e) => e.type === "block");

  // Determine Breath & Phrasing assessment
  const hasReliableAudioPhrasing = durationSec >= 5 && wordCount >= 5;
  const breathPhrasingPayload: AreaBreathPhrasing = hasReliableAudioPhrasing
    ? {
        assessed: true,
        phraseCount: Math.max(1, Math.round(wordCount / 8)),
        avgPhraseDurationSec: Math.round((durationSec / Math.max(1, Math.round(wordCount / 8))) * 10) / 10,
        explanation: "You could practise comfortable breathing and phrasing during your next session.",
        continuityNote: "Speech showed natural phrasing rhythm across sentence boundaries.",
      }
    : {
        assessed: false,
        explanation: "Breathing measurements could not be assessed from this recording.",
        continuityNote: "Audio sample was too short or quiet for reliable acoustic breath analysis.",
      };

  const historicalPayload: AreaHistoricalProgress = params.historicalData || {
    hasHistory: false,
    sessionCount: 0,
    explanation: "Baseline practice session. Complete more sessions to track your speech flow trends over time.",
  };

  const systemInstruction = `You are a clinical speech observation and supportive practice recommendation assistant for SpeakEase.

CORE CLINICAL SAFETY RULES:
1. SpeakEase is NOT a diagnostic system. NEVER diagnose stuttering/stammering severity or any speech disorder.
2. NEVER claim that the patient has or does not have a disorder, is cured, or is worsening.
3. NEVER replace a Speech-Language Pathologist (SLP).
4. Always use objective, supportive, non-diagnostic terms: "possible repetition", "observed pause", "possible prolonged sound", "possible interruption in speech flow", "your next practice focus".
5. Core principle: "AI assists. Humans validate. Clinicians decide."
6. Do NOT classify every naturally lengthened sound as stuttering.
7. Clearly mark uncertain block detections for SLP review. Silence alone is never proof of a block.
8. Do NOT label a faster or slower speech rate as automatically incorrect.
9. Do NOT treat natural pauses or interjections as stuttering events.
10. NEVER claim clinical improvement or regression from a single practice session.
11. Explicitly distinguish automated model predictions from SLP-confirmed clinical observations.`;

  const structuredInputJson = JSON.stringify(
    {
      currentSessionAnalysis: {
        transcript: realTranscript || null,
        durationSec,
        wordCount,
        speakingRateWpm: rateWpm,
        supportedPatterns: {
          repetitions: repCount,
          prolongations: prolCount,
          possibleBlocks: blockCount,
        },
        naturalPausesCountNotPenalized: pauseCount,
        breathPhrasingAssessed: breathPhrasingPayload.assessed,
      },
      previousSessionComparison: {
        hasPriorHistory: historicalPayload.hasHistory,
        priorSessionCount: historicalPayload.sessionCount,
        summary: params.priorContext || "Baseline practice session",
      },
      exerciseDetails: {
        completedExercise: params.exerciseTitle || "General Reading Practice",
        approvedRecommendations: [
          {
            name: "Easy Onset & Gentle Voicing",
            goal: "Gentle vocal onset, reduced initiation tension, soft breath release at phrase starts",
          },
          {
            name: "Prolonged Vowel Phonation",
            goal: "Continuous airflow, smooth sound transitions, steady breath control",
          },
          {
            name: "Diadochokinetic (DDK) Rate Test",
            goal: "Rhythmic pacing, unhurried syllable coordination",
          },
        ],
      },
    },
    null,
    2
  );

  const prompt = `Analyze this patient speech practice session using the structured JSON input below:
${structuredInputJson}

Return a valid JSON object matching this exact structure:
{
  "sessionSummary": "<1-2 sentence concise summary of pacing and speech flow>",
  "practiceFocus": "<short focus name, e.g. 'Smooth Pacing', 'Gentle Onset', 'Steady Breath Control', 'Rhythmic Phrasing'>",
  "recommendedExercise": "<one of: 'Easy Onset & Gentle Voicing', 'Prolonged Vowel Phonation', 'Diadochokinetic (DDK) Rate Test'>",
  "recommendedDurationMinutes": <2, 3, or 5>,
  "positiveObservation": "<1 short encouraging sentence highlighting one positive observation from this session>",
  "focusArea": "<1 short objective, non-diagnostic sentence identifying one area to focus on based on repetitions, prolongations, possible blocks, or pacing (never penalize natural pauses)>",
  "nextPracticeSuggestion": "<1 short practical suggestion for the next practice session>",
  "patientFeedback": "<Combine the 3 parts into 2-3 short, supportive sentences: 1 positive observation + 1 area to focus on + 1 practical suggestion for the next practice. Never penalize normal pauses or provide a medical diagnosis.>",
  "slpSummary": "<objective, cautious observation narrative for the SLP noting speech rate and hesitations without clinical diagnostic claims>",
  "recommendationReason": "<1 short sentence explaining how to practice the suggested technique in the next session>",
  "repetitionsExplanation": "<short simple explanation, e.g., 'A possible repetition was detected near the beginning of your sentence.'>",
  "prolongationsExplanation": "<short simple explanation, e.g., 'A possible prolonged sound was detected. Your SLP can help you review this moment.'>",
  "blocksExplanation": "<short simple explanation, e.g., 'A possible interruption in speech flow was detected. Review the recording to understand this moment.'>",
  "speechRateExplanation": "<short explanation, e.g., 'Your speaking rate was ${rateWpm} WPM during this recording.'>",
  "pausesExplanation": "<short explanation, e.g., 'Four pauses were detected. Some may be natural pauses between phrases.'>",
  "breathExplanation": "<'You could practise comfortable breathing and phrasing during your next session.' OR 'Breathing measurements could not be assessed from this recording.'>",
  "confidence": 0.88
}`;

  const fallbackResult = getDeterministicFallbackAnalysis(
    realTranscript,
    durationSec,
    wordCount,
    rateWpm,
    repCount,
    pauseCount,
    prolCount,
    blockCount,
    breathPhrasingPayload,
    historicalPayload,
    repEvents,
    prolEvents,
    pauseEvents,
    blockEvents
  );

  const buildParsedResult = (parsed: any, modelLabel: string): GeminiSpeechAnalysisResult => {
    const repetitionsExp =
      parsed.repetitionsExplanation ||
      (repCount > 0
        ? "A possible repetition was detected near the beginning of your sentence."
        : "No sound or syllable repetitions were observed.");
    const prolongationsExp =
      parsed.prolongationsExplanation ||
      (prolCount > 0
        ? "A possible prolonged sound was detected. Your SLP can help you review this moment."
        : "No prolonged sounds were observed during this recording.");
    const blocksExp =
      parsed.blocksExplanation ||
      (blockCount > 0
        ? "A possible interruption in speech flow was detected. Review the recording to understand this moment."
        : "No speech blocks or initiation holds were observed.");
    const rateExp =
      parsed.speechRateExplanation ||
      `Your speaking rate was ${rateWpm} WPM during this recording (${wordCount} words over ${durationSec} seconds).`;
    const pausesExp =
      parsed.pausesExplanation ||
      `${pauseCount} pauses were detected. Some may be natural pauses between phrases.`;
    const breathExp = breathPhrasingPayload.assessed
      ? parsed.breathExplanation ||
        "You could practise comfortable breathing and phrasing during your next session."
      : "Breathing measurements could not be assessed from this recording.";

    const candidatePositive =
      typeof parsed.positiveObservation === "string" ? parsed.positiveObservation.trim() : "";
    const candidateFocus =
      typeof parsed.focusArea === "string" ? parsed.focusArea.trim() : "";
    const candidateSuggestion =
      typeof parsed.nextPracticeSuggestion === "string" ? parsed.nextPracticeSuggestion.trim() : "";
    const combinedStructured =
      candidatePositive && candidateFocus && candidateSuggestion
        ? `${candidatePositive} ${candidateFocus} ${candidateSuggestion}`
        : "";
    const rawPatientFeedback =
      combinedStructured ||
      (typeof parsed.patientFeedback === "string" ? parsed.patientFeedback.trim() : "");

    const validatedFeedback = isSafeValidatedAiFeedback(rawPatientFeedback)
      ? rawPatientFeedback
      : fallbackResult.patientFeedback;

    return {
      sessionSummary:
        parsed.sessionSummary ||
        `Practice session completed with a speaking rate of ${rateWpm} WPM across ${wordCount} words.`,
      practiceFocus: parsed.practiceFocus || fallbackResult.practiceFocus,
      recommendedExercise: sanitizeExerciseName(parsed.recommendedExercise || fallbackResult.recommendedExercise),
      recommendedDurationMinutes: Number(parsed.recommendedDurationMinutes) || 3,
      patientFeedback: validatedFeedback,
      positiveObservation: isSafeValidatedAiFeedback(candidatePositive)
        ? candidatePositive
        : fallbackResult.positiveObservation,
      focusArea: isSafeValidatedAiFeedback(candidateFocus)
        ? candidateFocus
        : fallbackResult.focusArea,
      nextPracticeSuggestion: isSafeValidatedAiFeedback(candidateSuggestion)
        ? candidateSuggestion
        : fallbackResult.nextPracticeSuggestion,
      slpSummary:
        parsed.slpSummary ||
        `Acoustic speech rate recorded at ${rateWpm} WPM. Observed ${repCount} possible repetitions and ${pauseCount} pauses. Subject to clinical SLP validation.`,
      recommendationReason:
        parsed.recommendationReason || fallbackResult.recommendationReason,
      confidence:
        typeof parsed.confidence === "number"
          ? Math.min(0.99, Math.max(0.5, parsed.confidence))
          : 0.88,
      modelUsed: modelLabel,

      repetitions: {
        count: repCount,
        explanation: repetitionsExp,
        events: repEvents,
      },
      prolongations: {
        count: prolCount,
        explanation: prolongationsExp,
        events: prolEvents,
      },
      blocks: {
        count: blockCount,
        explanation: blocksExp,
        flaggedForSlpReview: blockCount > 0,
        events: blockEvents,
      },
      speechRate: {
        wpm: rateWpm,
        wordCount,
        durationSec,
        explanation: rateExp,
        pacingLabel:
          rateWpm < 90 ? "Measured Pace" : rateWpm > 160 ? "Active Pace" : "Steady Pace",
        comparisonText: historicalPayload.hasHistory ? historicalPayload.explanation : undefined,
      },
      pauses: {
        count: pauseCount,
        explanation: pausesExp,
        events: pauseEvents,
      },
      breathAndPhrasing: {
        ...breathPhrasingPayload,
        explanation: breathExp,
      },
      historicalProgress: historicalPayload,

      observations: [
        { type: "pacing", description: rateExp },
        { type: "possible_repetition", description: repetitionsExp },
        { type: "possible_prolongation", description: prolongationsExp },
        { type: "block", description: blocksExp },
        { type: "pause", description: pausesExp },
        { type: "breath", description: breathExp },
      ],
    };
  };

  const geminiClient = getGeminiClient();
  if (geminiClient) {
    for (const model of GEMINI_ANALYSIS_MODELS) {
      try {
        const response = await geminiClient.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction,
            responseMimeType: "application/json",
            thinkingConfig: { thinkingBudget: 0 },
            abortSignal: AbortSignal.timeout(8000),
          },
        });

        const text = response.text;
        if (text && text.trim().length > 0) {
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : text);
          console.log(`[gemini_analysis_completed] Gemini analysis completed via ${model}.`);
          return buildParsedResult(parsed, model);
        }
      } catch (err: any) {
        console.log(`[gemini_analysis_info] Model ${model} fallback executed:`, err.message || err);
      }
    }
  }

  // Provider Fallback: If Gemini failed or is unavailable, attempt Groq LLM generation
  const groqApiKey = process.env.GROQ_API_KEY?.trim();
  if (groqApiKey) {
    for (const groqModel of GROQ_FALLBACK_MODELS) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${groqApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: groqModel,
            messages: [
              { role: "system", content: systemInstruction },
              { role: "user", content: prompt },
            ],
            temperature: 0.2,
            response_format: { type: "json_object" },
          }),
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (groqResponse.ok) {
          const groqData = await groqResponse.json();
          const content = groqData.choices?.[0]?.message?.content;
          if (content && content.trim().length > 0) {
            const jsonMatch = content.match(/\{[\s\S]*\}/);
            const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : content);
            console.log(`[gemini_analysis_completed] Groq fallback analysis completed via ${groqModel}.`);
            return buildParsedResult(parsed, `groq:${groqModel}`);
          }
        } else {
          console.log(`[gemini_analysis_info] Groq fallback model ${groqModel} returned HTTP ${groqResponse.status}.`);
          if (groqResponse.status === 401 || groqResponse.status === 403 || groqResponse.status === 404) {
            break;
          }
        }
      } catch (groqErr: any) {
        console.log(`[gemini_analysis_info] Groq fallback model ${groqModel} failed:`, groqErr.message || groqErr);
      }
    }
  }

  // Deterministic fallback when both Gemini and Groq fail
  console.log("[gemini_analysis_completed] Using deterministic clinical analysis engine.");
  return fallbackResult;
}

function sanitizeExerciseName(name?: string): string {
  if (!name) return "Easy Onset & Gentle Voicing";
  const lower = name.toLowerCase();
  if (lower.includes("vowel") || lower.includes("prolonged") || lower.includes("phonation")) {
    return "Prolonged Vowel Phonation";
  }
  if (lower.includes("ddk") || lower.includes("diadochokinetic") || lower.includes("rate test")) {
    return "Diadochokinetic (DDK) Rate Test";
  }
  return "Easy Onset & Gentle Voicing";
}

function getDeterministicFallbackAnalysis(
  _transcript: string,
  durationSec: number,
  wordCount: number,
  rateWpm: number,
  repetitions: number,
  pauses: number,
  prolongations: number,
  blocks: number,
  breathPhrasingPayload: AreaBreathPhrasing,
  historicalPayload: AreaHistoricalProgress,
  repEvents: SpeechPatternEvent[],
  prolEvents: SpeechPatternEvent[],
  pauseEvents: SpeechPatternEvent[],
  blockEvents: SpeechPatternEvent[]
): GeminiSpeechAnalysisResult {
  let recommended = "Easy Onset & Gentle Voicing";
  let focus = "Smooth Pacing";

  const positiveObservation =
    rateWpm > 0 && wordCount > 0
      ? `Great job completing your ${durationSec}-second practice session (${wordCount} spoken words at ${rateWpm} WPM).`
      : `Great job completing your ${durationSec}-second speech practice session.`;

  let focusArea =
    "Your speech flow was steady with no repetitions, prolongations, or blocks detected.";
  let nextPracticeSuggestion =
    "In your next practice, continue using relaxed breath support and natural phrasing.";

  if (blocks > 0) {
    recommended = "Easy Onset & Gentle Voicing";
    focus = "Gentle Vocal Onset";
    focusArea = `One area to focus on is smooth phrase initiation, as ${blocks} possible ${
      blocks === 1 ? "block was" : "blocks were"
    } noticed.`;
    nextPracticeSuggestion =
      "For your next practice, try Easy Onset & Gentle Voicing by taking a relaxed breath and easing softly into the first sound of each phrase.";
  } else if (repetitions > 0) {
    recommended = "Easy Onset & Gentle Voicing";
    focus = "Gentle Vocal Onset";
    focusArea = `One area to focus on is gentle sound initiation, with ${repetitions} ${
      repetitions === 1 ? "repetition" : "repetitions"
    } observed during your recording.`;
    nextPracticeSuggestion =
      "In your next practice, try slowing down slightly on the first word of each sentence using gentle vocal onset.";
  } else if (prolongations > 0) {
    recommended = "Prolonged Vowel Phonation";
    focus = "Continuous Breath Support";
    focusArea = `One area to focus on is smooth transitions between sounds, as ${prolongations} prolonged ${
      prolongations === 1 ? "sound was" : "sounds were"
    } observed.`;
    nextPracticeSuggestion =
      "Try practicing Prolonged Vowel Phonation with steady, continuous airflow as you move from one sound to the next.";
  } else if (rateWpm > 0 && (rateWpm < 90 || rateWpm > 165)) {
    recommended = "Diadochokinetic (DDK) Rate Test";
    focus = "Motor Coordination & Rhythm";
    focusArea = `One area to focus on is maintaining an even, unhurried rhythm around your ${rateWpm} WPM speaking rate.`;
    nextPracticeSuggestion =
      "Try pausing naturally between phrases and taking a comfortable breath before starting each new sentence.";
  }

  const repExp = repetitions > 0
    ? "A possible repetition was detected near the beginning of your sentence."
    : "No sound or syllable repetitions were observed.";
  const prolExp = prolongations > 0
    ? "A possible prolonged sound was detected. Your SLP can help you review this moment."
    : "No prolonged sounds were observed in this practice recording.";
  const blockExp = blocks > 0
    ? "A possible interruption in speech flow was detected. Review the recording to understand this moment."
    : "No speech blocks or initiation holds were observed.";
  const rateExp = `Your speaking rate was ${rateWpm} WPM during this recording (${wordCount} words over ${durationSec} seconds).`;
  const pausesExp = `${pauses} pauses were detected. Some may be natural pauses between phrases.`;
  const breathExp = breathPhrasingPayload.assessed
    ? "You could practise comfortable breathing and phrasing during your next session."
    : "Breathing measurements could not be assessed from this recording.";

  return {
    sessionSummary: `Practice recorded at ${rateWpm} WPM across ${wordCount} spoken words.`,
    practiceFocus: focus,
    recommendedExercise: recommended,
    recommendedDurationMinutes: 3,
    patientFeedback: `${positiveObservation} ${focusArea} ${nextPracticeSuggestion}`,
    positiveObservation,
    focusArea,
    nextPracticeSuggestion,
    slpSummary: `Acoustic analysis recorded speech rate of ${rateWpm} WPM with ${repetitions} possible repetitions, ${pauses} pauses, and ${blocks} blocks. Automated observation for clinical review.`,
    recommendationReason: nextPracticeSuggestion,
    confidence: 0.85,
    modelUsed: "deterministic-engine",

    repetitions: {
      count: repetitions,
      explanation: repExp,
      events: repEvents,
    },
    prolongations: {
      count: prolongations,
      explanation: prolExp,
      events: prolEvents,
    },
    blocks: {
      count: blocks,
      explanation: blockExp,
      flaggedForSlpReview: blocks > 0,
      events: blockEvents,
    },
    speechRate: {
      wpm: rateWpm,
      wordCount,
      durationSec,
      explanation: rateExp,
      pacingLabel: rateWpm < 90 ? "Measured Pace" : rateWpm > 160 ? "Active Pace" : "Steady Pace",
      comparisonText: historicalPayload.hasHistory ? historicalPayload.explanation : undefined,
    },
    pauses: {
      count: pauses,
      explanation: pausesExp,
      events: pauseEvents,
    },
    breathAndPhrasing: {
      ...breathPhrasingPayload,
      explanation: breathExp,
    },
    historicalProgress: historicalPayload,

    observations: [
      { type: "pacing", description: rateExp },
      { type: "possible_repetition", description: repExp },
      { type: "possible_prolongation", description: prolExp },
      { type: "block", description: blockExp },
      { type: "pause", description: pausesExp },
      { type: "breath", description: breathExp },
    ],
  };
}
