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

export interface PythonMLPauseMetrics {
  pause_count: number;
  total_pause_duration_sec: number;
  mean_pause_duration_sec: number;
  max_pause_duration_sec: number;
  pause_frequency_per_min: number;
}

export interface PythonMLSpeechTiming {
  active_speech_duration_sec: number;
  silent_duration_sec: number;
  speech_ratio_percent: number;
  speech_segments_count: number;
  mean_speech_segment_duration_sec: number;
  longest_continuous_speech_sec: number;
  speech_continuity_ratio: number;
  speech_segment_duration_cv: number;
  acoustic_syllable_nuclei_count: number;
  estimated_syllable_rate_per_sec: number;
}

export interface PythonMLSpectralFeatures {
  rms_energy_mean: number;
  rms_energy_std: number;
  rms_energy_peak: number;
  zcr_mean: number;
  zcr_std: number;
  spectral_flux_mean: number;
  snr_db: number;
  voiced_ratio_percent: number;
  energy_stability_percent: number;
  clipped_frames: number;
  spectral_centroid_hz_mean?: number | null;
  spectral_bandwidth_hz_mean?: number | null;
  spectral_rolloff_hz_mean?: number | null;
}

export interface PythonMLModelPredictionSummary {
  supported: boolean;
  status: string;
  model_name?: string;
  model_type?: string;
  requires_transcript: boolean;
  calibrated_confidence_available: boolean;
  confidence_score: number | null;
  processed_windows?: number;
  predicted_labels: string[];
  max_model_scores: Record<string, number>;
  window_predictions: ExperimentalModelWindowPrediction[];
  reason?: string;
  note?: string;
}

export interface PythonMLAnalysisResponse {
  processing_status: "completed" | "insufficient_evidence" | "error";
  pipeline_mode?: "direct_audio" | string;
  transcript_required?: boolean;
  audio_duration_sec?: number;
  model_version: string;
  neural_checkpoint_loaded: boolean;
  timestamps_supported: boolean;
  timestamp_granularity: "acoustic_frame_10ms" | "window_3s" | "none";
  confidence_available?: boolean;
  confidence_score?: number | null;
  confidence_note?: string;
  insufficient_evidence_reason?: string | null;
  audio_quality_warnings: string[];
  stuttering_events: PythonMLDetectedEvent[];
  non_stuttering_events: PythonMLDetectedEvent[];
  detected_acoustic_patterns?: PythonMLDetectedEvent[];
  counts: {
    sound_repetition: number;
    syllable_repetition: number;
    word_repetition: number;
    prolongation: number;
    possible_block: number;
    interjection: number;
    natural_pause: number;
  };
  pause_metrics?: PythonMLPauseMetrics;
  speech_timing?: PythonMLSpeechTiming;
  speech_timing_observations?: string[];
  spectral_features?: PythonMLSpectralFeatures;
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
  model_prediction?: PythonMLModelPredictionSummary | null;
  experimental_model?: ExperimentalModelPredictionResult | null;
  error?: string;
}

function buildErrorResponse(errorMsg: string): PythonMLAnalysisResponse {
  return {
    processing_status: "error",
    pipeline_mode: "direct_audio",
    transcript_required: false,
    model_version: "unavailable",
    neural_checkpoint_loaded: false,
    timestamps_supported: false,
    timestamp_granularity: "none",
    confidence_available: false,
    confidence_score: null,
    audio_quality_warnings: [],
    stuttering_events: [],
    non_stuttering_events: [],
    detected_acoustic_patterns: [],
    counts: {
      sound_repetition: 0,
      syllable_repetition: 0,
      word_repetition: 0,
      prolongation: 0,
      possible_block: 0,
      interjection: 0,
      natural_pause: 0,
    },
    error: errorMsg,
  };
}

/**
 * Invokes the SpeakEase Python Audio ML Direct Analysis Service (`ml_service/app.py`).
 * Operates strictly on raw audio bytes (NO Speech-to-Text or transcript dependency).
 *
 * 1. If `STAMMERING_ML_SERVICE_URL` is configured (e.g., Railway FastAPI URL or `http://127.0.0.1:8001`),
 *    sends an authorized `POST /analyze-audio` HTTP request with raw base64 audio.
 * 2. Otherwise (or if remote service is unreachable), invokes the local Python ML runner
 *    (`python3 ml_service/app.py --cli-stdin`).
 */
export async function analyzeAudioWithPythonMLService(params: {
  audioBuffer: Buffer;
  authToken?: string;
}): Promise<PythonMLAnalysisResponse> {
  if (!params.audioBuffer || params.audioBuffer.length === 0) {
    return buildErrorResponse("Empty audio buffer supplied to Python ML service.");
  }

  const payload = {
    audio_base64: params.audioBuffer.toString("base64"),
  };

  const externalUrl = process.env.STAMMERING_ML_SERVICE_URL;
  if (externalUrl && externalUrl.trim().length > 0) {
    try {
      const endpoint = `${externalUrl.replace(/\/$/, "")}/analyze-audio`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (params.authToken) {
        headers["Authorization"] = `Bearer ${params.authToken}`;
      }
      if (process.env.ML_SERVICE_SECRET?.trim()) {
        headers["X-Service-Token"] = process.env.ML_SERVICE_SECRET.trim();
      }
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      const data: any = await res.json().catch(() => null);
      if (data && data.processing_status) {
        return data as PythonMLAnalysisResponse;
      }
      if (!res.ok) {
        const msg = data?.detail || data?.error || `HTTP ${res.status} from ML service`;
        if (res.status >= 400 && res.status < 500) {
          return buildErrorResponse(msg);
        }
        console.warn("[stammering_ml_client] HTTP ML service returned", res.status, msg, "— falling back to local Python ML runner.");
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
    return buildErrorResponse(stderrMsg);
  } catch (err: any) {
    return buildErrorResponse(err.message || "Failed to execute Python ML service");
  }
}
