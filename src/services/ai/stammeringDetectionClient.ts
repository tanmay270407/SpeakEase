import path from "path";
import { spawnSync } from "child_process";

export interface PythonMLDetectedEvent {
  id: string;
  event_type:
    | "sound_repetition"
    | "syllable_repetition"
    | "word_repetition"
    | "prolongation"
    | "possible_block"
    | "interjection"
    | "natural_pause";
  category: "repetition" | "prolongation" | "block" | "pause" | "interjection";
  start_time_sec: number;
  end_time_sec: number;
  duration_sec: number;
  word?: string | null;
  confidence: number;
  evidence_source: string;
  evidence: string;
  uncertainty?: string;
  requires_slp_review?: boolean;
}

export interface ExperimentalModelWindowEvent {
  event:
    | "prolongation_present_any"
    | "block_present_any"
    | "sound_repetition_present_any"
    | "word_repetition_present_any"
    | "interjection_present_any"
    | string;
  predicted: boolean;
  model_score: number;
}

export interface ExperimentalModelWindowPrediction {
  start_seconds: number;
  end_seconds: number;
  events: ExperimentalModelWindowEvent[];
}

export interface ExperimentalModelPredictionResult {
  status: "success" | "unavailable" | "error";
  experimental: boolean;
  diagnostic: boolean;
  model_name?: string;
  model_type?: string;
  duration_seconds?: number;
  processed_windows?: number;
  score_note: string;
  reason?: string;
  error?: string;
  windows: ExperimentalModelWindowPrediction[];
}

export interface PythonMLAnalysisResponse {
  processing_status: "completed" | "insufficient_evidence" | "error";
  model_version: string;
  neural_checkpoint_loaded: boolean;
  timestamps_supported: boolean;
  timestamp_granularity: "acoustic_frame_10ms" | "window_3s" | "none";
  insufficient_evidence_reason?: string | null;
  audio_quality_warnings: string[];
  stuttering_events: PythonMLDetectedEvent[];
  non_stuttering_events: PythonMLDetectedEvent[];
  counts: {
    sound_repetition: number;
    syllable_repetition: number;
    word_repetition: number;
    prolongation: number;
    possible_block: number;
    interjection: number;
    natural_pause: number;
  };
  acoustic_metrics?: {
    total_duration_sec: number;
    active_speech_duration_sec: number;
    silent_duration_sec?: number;
    voiced_duration_sec?: number;
    unvoiced_duration_sec?: number;
    snr_db: number;
    voiced_ratio_percent: number;
    clipped_frames?: number;
  };
  experimental_model?: ExperimentalModelPredictionResult | null;
  error?: string;
}

/**
 * Invokes the SpeakEase Python Audio ML Stammering Detection Service (`ml_service/app.py`).
 *
 * 1. If `STAMMERING_ML_SERVICE_URL` is configured (e.g., `http://127.0.0.1:8001`), sends an
 *    authorized `POST /analyze-audio` HTTP request.
 * 2. Otherwise, invokes the local Python ML service (`python3 ml_service/app.py --cli-stdin`)
 *    directly over stdin/stdout so it works seamlessly inside single-container deployments.
 */
export async function analyzeAudioWithPythonMLService(params: {
  audioBuffer: Buffer;
  transcript?: string;
  wordTimestamps?: Array<{ word: string; start: number; end: number }>;
  targetPassageText?: string | null;
  authToken?: string;
}): Promise<PythonMLAnalysisResponse> {
  const payload = {
    audio_base64: params.audioBuffer.toString("base64"),
    transcript: params.transcript || "",
    word_timestamps: params.wordTimestamps || [],
    target_passage_text: params.targetPassageText || null,
  };

  const externalUrl = process.env.STAMMERING_ML_SERVICE_URL;
  if (externalUrl && externalUrl.trim().length > 0) {
    try {
      const endpoint = `${externalUrl.replace(/\/$/, "")}/analyze-audio`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: params.authToken ? `Bearer ${params.authToken}` : "Bearer internal-service",
          "X-Service-Token": process.env.ML_SERVICE_SECRET || "speakease-internal-ml",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      const data: any = await res.json().catch(() => null);
      if (data && data.processing_status) {
        return data as PythonMLAnalysisResponse;
      }
    } catch (httpErr: any) {
      console.warn("[stammering_ml_client] HTTP ML service unreachable, falling back to local Python ML runner:", httpErr.message);
    }
  }

  // Local Python ML service execution (`ml_service/app.py --cli-stdin`)
  try {
    const scriptPath = path.resolve(process.cwd(), "ml_service", "app.py");
    const proc = spawnSync("python3", [scriptPath, "--cli-stdin"], {
      input: JSON.stringify(payload),
      maxBuffer: 50 * 1024 * 1024,
      timeout: 15000,
      encoding: "utf-8",
    });

    if (proc.stdout && proc.stdout.trim().length > 0) {
      const parsed = JSON.parse(proc.stdout.trim());
      if (parsed && parsed.processing_status) {
        return parsed as PythonMLAnalysisResponse;
      }
    }

    const stderrMsg = proc.stderr ? proc.stderr.trim() : "Python ML process returned no output";
    return {
      processing_status: "error",
      model_version: "unavailable",
      neural_checkpoint_loaded: false,
      timestamps_supported: false,
      timestamp_granularity: "none",
      audio_quality_warnings: [],
      stuttering_events: [],
      non_stuttering_events: [],
      counts: {
        sound_repetition: 0,
        syllable_repetition: 0,
        word_repetition: 0,
        prolongation: 0,
        possible_block: 0,
        interjection: 0,
        natural_pause: 0,
      },
      error: stderrMsg,
    };
  } catch (err: any) {
    return {
      processing_status: "error",
      model_version: "unavailable",
      neural_checkpoint_loaded: false,
      timestamps_supported: false,
      timestamp_granularity: "none",
      audio_quality_warnings: [],
      stuttering_events: [],
      non_stuttering_events: [],
      counts: {
        sound_repetition: 0,
        syllable_repetition: 0,
        word_repetition: 0,
        prolongation: 0,
        possible_block: 0,
        interjection: 0,
        natural_pause: 0,
      },
      error: err.message || "Failed to execute Python ML service",
    };
  }
}
