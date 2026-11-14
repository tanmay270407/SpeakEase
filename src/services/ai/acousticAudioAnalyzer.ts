import { spawnSync } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import { PythonMLAnalysisResponse } from "./stammeringDetectionClient";

export interface DetailedSpeechEvent {
  id: string;
  category: "repetition" | "prolongation" | "block" | "pause" | "interjection" | "flow" | "pronunciation";
  type:
    | "sound_repetition"
    | "syllable_repetition"
    | "word_repetition"
    | "initial_sound_repetition"
    | "whole_word_repetition"
    | "prolongation"
    | "target_vowel_extension"
    | "possible_extended_voiced_segment"
    | "possible_block"
    | "possible_speech_block"
    | "natural_pause"
    | "interjection"
    | string;
  title: string;
  description: string;
  startTime: number; // in seconds
  endTime: number;   // in seconds
  duration: number;  // in seconds
  word?: string | null;
  phoneme?: string;
  evidence: string;
  uncertainty?: string;
  source?: "model_prediction" | "slp_confirmed";
  detectionMethod:
    | "acoustic_vad"
    | "spectral_analysis"
    | "python_ml_service";
  confidence: number; // 0.0 - 1.0
  reviewStatus: "detected" | "unconfirmed_review_needed" | "slp_reviewed";
  replayAvailable: boolean;
}

export interface AcousticPauseMetrics {
  pauseCount: number;
  totalPauseDurationSec: number;
  meanPauseDurationSec: number;
  maxPauseDurationSec: number;
  pauseFrequencyPerMin: number;
}

export interface AcousticSpeechTiming {
  activeSpeechDurationSec: number;
  silentDurationSec: number;
  speechRatioPercent: number;
  speechSegmentsCount: number;
  meanSpeechSegmentDurationSec: number;
  longestContinuousSpeechSec: number;
  speechContinuityRatio: number;
  speechSegmentDurationCv: number;
  acousticSyllableNucleiCount: number;
  estimatedSyllableRatePerSec: number;
}

export interface AcousticSpectralFeatures {
  rmsEnergyMean: number;
  rmsEnergyStd: number;
  rmsEnergyPeak: number;
  zcrMean: number;
  zcrStd: number;
  spectralFluxMean: number;
  snrDb: number;
  voicedRatioPercent: number;
  energyStabilityPercent: number;
  clippedFrames: number;
  spectralCentroidHzMean?: number | null;
  spectralBandwidthHzMean?: number | null;
  spectralRolloffHzMean?: number | null;
}

export interface AcousticAnalysisResult {
  pipelineMode: "direct_audio";
  transcriptRequired: false;
  processingStatus: "completed" | "insufficient_evidence" | "error";
  modelVersion: string;
  neuralCheckpointLoaded: boolean;
  confidenceAvailable: boolean;
  confidenceScore: number | null;
  confidenceNote: string;
  insufficientEvidenceReason?: string | null;
  audioQualityWarnings: string[];

  totalDurationSec: number;
  activeSpeechDurationSec: number;
  silentDurationSec: number;
  voicedDurationSec: number;
  unvoicedDurationSec: number;
  speechRatioPercent: number;

  // Aggregate Counts (backward compatible)
  repetitionsCount: number;
  prolongationsCount: number;
  blocksCount: number;
  pausesCount: number;

  // Fine-Grained Multi-Label Acoustic Counts
  soundRepetitionsCount: number;
  syllableRepetitionsCount: number;
  wordRepetitionsCount: number;
  interjectionsCount: number;
  naturalPausesCount: number;

  // Statuses
  repetitionsStatus: "assessed" | "no_events" | "not_assessed" | "insufficient_evidence";
  prolongationsStatus: "assessed" | "no_events" | "not_assessed" | "insufficient_evidence";
  blocksStatus: "assessed" | "no_events" | "not_assessed" | "insufficient_evidence";
  pausesStatus: "assessed" | "no_events" | "not_assessed" | "insufficient_evidence";

  // Legacy numeric rate fields kept at 0 in direct-audio mode (WPM requires transcript)
  overallWpm: number;
  activeWpm: number;
  wordCount: number;
  rateFormula: string;

  // Acoustic Indicators
  voicedRatioPercent: number;
  signalToNoiseRatioDb: number;
  energyStability: number;
  pitchVariabilityHz: number;

  // Direct Audio Timing, Pause, Spectral & Model Outputs
  pauseMetrics: AcousticPauseMetrics;
  speechTiming: AcousticSpeechTiming;
  speechTimingObservations: string[];
  spectralFeatures: AcousticSpectralFeatures;
  modelPrediction?: PythonMLAnalysisResponse["model_prediction"];

  // Passage Comparison (not available in direct-audio mode without STT)
  passageAccuracyPercent?: number | null;
  omittedWordsCount?: number;
  addedWordsCount?: number;
  substitutedWordsCount?: number;

  // Events
  events: DetailedSpeechEvent[];

  // Pause Breakdown (Natural pauses kept separate from stuttering)
  pauseDetails: Array<{
    startTime: number;
    endTime: number;
    duration: number;
    type: "intra_phrase_pause" | "inter_phrase_pause" | "hesitation" | "natural_pause";
    location: string;
  }>;
}

/**
 * Performs direct frame-level acoustic signal analysis and Python ML service fusion
 * directly from raw audio bytes — ZERO Speech-to-Text or transcript dependency.
 *
 * Clinical safety boundaries:
 * - Natural pauses are NEVER classified as stuttering.
 * - Silence alone is NEVER treated as proof of a speech block.
 * - Model predictions are explicitly marked as unconfirmed vs SLP-reviewed.
 * - Never fabricates predictions, WPM, or confidence scores on invalid/undecodable audio.
 */
export function analyzeAudioAcoustics({
  audioBuffer,
  fallbackDurationSec = 0,
  pythonMlResult = null,
}: {
  audioBuffer: Buffer;
  /** @deprecated Ignored in direct-audio pipeline */
  transcript?: string;
  /** @deprecated Ignored in direct-audio pipeline */
  targetPassageText?: string | null;
  fallbackDurationSec?: number;
  /** @deprecated Ignored in direct-audio pipeline */
  wordTimestamps?: Array<{ word: string; start: number; end: number }>;
  pythonMlResult?: PythonMLAnalysisResponse | null;
}): AcousticAnalysisResult {
  const events: DetailedSpeechEvent[] = [];
  const pauseDetails: AcousticAnalysisResult["pauseDetails"] = [];
  const audioQualityWarnings: string[] = [
    ...(pythonMlResult?.audio_quality_warnings || []),
  ];

  // 1. Decode Audio Buffer to 16kHz Mono 16-bit PCM via ffmpeg (supports system ffmpeg or ffmpeg-static)
  let pcmData: Int16Array | null = null;
  const sampleRate = 16000;

  try {
    const ffmpegBin = ffmpegStatic || "ffmpeg";
    const ffmpegRes = spawnSync(
      ffmpegBin,
      ["-v", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"],
      { input: audioBuffer, maxBuffer: 100 * 1024 * 1024, timeout: 10000 }
    );

    if (ffmpegRes.status === 0 && ffmpegRes.stdout && ffmpegRes.stdout.length > 0) {
      const buffer = ffmpegRes.stdout;
      pcmData = new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2));
    }
  } catch (err: any) {
    console.warn("[acoustic_analyzer] ffmpeg pcm decode warning:", err.message);
  }

  const sampleCount = pcmData ? pcmData.length : 0;
  const pythonSucceeded = Boolean(pythonMlResult && pythonMlResult.processing_status !== "error");

  // If BOTH Node PCM decoding and Python ML decoding failed, fail honestly rather than fabricating metrics
  if ((!pcmData || sampleCount === 0) && !pythonSucceeded) {
    const errReason =
      pythonMlResult?.error ||
      "Audio stream could not be decoded into 16kHz PCM frames for direct acoustic analysis.";
    return {
      pipelineMode: "direct_audio",
      transcriptRequired: false,
      processingStatus: "error",
      modelVersion: pythonMlResult?.model_version || "unavailable",
      neuralCheckpointLoaded: false,
      confidenceAvailable: false,
      confidenceScore: null,
      confidenceNote: "Audio decoding failed; no analysis confidence or predictions generated.",
      insufficientEvidenceReason: errReason,
      audioQualityWarnings: [errReason],
      totalDurationSec: 0,
      activeSpeechDurationSec: 0,
      silentDurationSec: 0,
      voicedDurationSec: 0,
      unvoicedDurationSec: 0,
      speechRatioPercent: 0,
      repetitionsCount: 0,
      prolongationsCount: 0,
      blocksCount: 0,
      pausesCount: 0,
      soundRepetitionsCount: 0,
      syllableRepetitionsCount: 0,
      wordRepetitionsCount: 0,
      interjectionsCount: 0,
      naturalPausesCount: 0,
      repetitionsStatus: "not_assessed",
      prolongationsStatus: "not_assessed",
      blocksStatus: "not_assessed",
      pausesStatus: "not_assessed",
      overallWpm: 0,
      activeWpm: 0,
      wordCount: 0,
      rateFormula: "Direct audio acoustic timing only (no Speech-to-Text transcript)",
      voicedRatioPercent: 0,
      signalToNoiseRatioDb: 0,
      energyStability: 0,
      pitchVariabilityHz: 0,
      pauseMetrics: {
        pauseCount: 0,
        totalPauseDurationSec: 0,
        meanPauseDurationSec: 0,
        maxPauseDurationSec: 0,
        pauseFrequencyPerMin: 0,
      },
      speechTiming: {
        activeSpeechDurationSec: 0,
        silentDurationSec: 0,
        speechRatioPercent: 0,
        speechSegmentsCount: 0,
        meanSpeechSegmentDurationSec: 0,
        longestContinuousSpeechSec: 0,
        speechContinuityRatio: 0,
        speechSegmentDurationCv: 0,
        acousticSyllableNucleiCount: 0,
        estimatedSyllableRatePerSec: 0,
      },
      speechTimingObservations: [errReason],
      spectralFeatures: {
        rmsEnergyMean: 0,
        rmsEnergyStd: 0,
        rmsEnergyPeak: 0,
        zcrMean: 0,
        zcrStd: 0,
        spectralFluxMean: 0,
        snrDb: 0,
        voicedRatioPercent: 0,
        energyStabilityPercent: 0,
        clippedFrames: 0,
      },
      modelPrediction: pythonMlResult?.model_prediction || null,
      passageAccuracyPercent: null,
      omittedWordsCount: 0,
      addedWordsCount: 0,
      substitutedWordsCount: 0,
      events: [],
      pauseDetails: [],
    };
  }

  let totalDurationSec =
    sampleCount > 0
      ? sampleCount / sampleRate
      : pythonMlResult?.audio_duration_sec || pythonMlResult?.acoustic_metrics?.total_duration_sec || fallbackDurationSec;
  if (totalDurationSec <= 0) totalDurationSec = 1;

  // 2. If Python ML Service succeeded, ingest its validated direct-audio events
  if (pythonSucceeded && pythonMlResult) {
    for (const mlEv of pythonMlResult.stuttering_events || []) {
      const titleMap: Record<string, string> = {
        sound_repetition: "Acoustic Sound Repetition",
        syllable_repetition: "Acoustic Syllable Repetition",
        word_repetition: "Acoustic Repetition Pattern",
        prolongation: "Prolonged Sound",
        possible_block: "Possible Speech Block",
      };
      const descMap: Record<string, string> = {
        sound_repetition: `Possible initial sound repetition observed acoustically between ${mlEv.start_time_sec}s and ${mlEv.end_time_sec}s.`,
        syllable_repetition: `Possible syllable repetition observed acoustically between ${mlEv.start_time_sec}s and ${mlEv.end_time_sec}s.`,
        word_repetition: `Acoustic repetition pattern observed between ${mlEv.start_time_sec}s and ${mlEv.end_time_sec}s.`,
        prolongation: `Sustained sound held for ${mlEv.duration_sec}s (${mlEv.start_time_sec}s – ${mlEv.end_time_sec}s).`,
        possible_block: `Silent hold (${mlEv.duration_sec}s) with onset release burst observed. Requires SLP review to confirm.`,
      };

      events.push({
        id: mlEv.id || `ml_${events.length + 1}`,
        category: mlEv.category as DetailedSpeechEvent["category"],
        type: mlEv.event_type,
        title: titleMap[mlEv.event_type] || "Observed Acoustic Pattern",
        description: descMap[mlEv.event_type] || mlEv.evidence,
        startTime: mlEv.start_time_sec,
        endTime: mlEv.end_time_sec,
        duration: mlEv.duration_sec,
        word: null,
        evidence: mlEv.evidence,
        uncertainty:
          mlEv.uncertainty ||
          "Model prediction based on raw audio signal; requires SLP validation for clinical confirmation.",
        source: "model_prediction",
        detectionMethod: "python_ml_service",
        confidence: mlEv.confidence,
        reviewStatus:
          mlEv.event_type === "possible_block" || mlEv.requires_slp_review
            ? "unconfirmed_review_needed"
            : "detected",
        replayAvailable: true,
      });
    }

    for (const nonEv of pythonMlResult.non_stuttering_events || []) {
      if (nonEv.event_type === "natural_pause") {
        pauseDetails.push({
          startTime: nonEv.start_time_sec,
          endTime: nonEv.end_time_sec,
          duration: nonEv.duration_sec,
          type: "natural_pause",
          location: `Around ${nonEv.start_time_sec}s - ${nonEv.end_time_sec}s`,
        });
      }
    }
  }

  // 3. Frame-level RMS Energy, Zero Crossing Rate (ZCR), and Spectral Flux Calculation in TypeScript
  const frameSize = 320; // 20ms at 16kHz
  const frameHop = 160;  // 10ms hop
  const numFrames = pcmData && sampleCount >= frameSize ? Math.floor((sampleCount - frameSize) / frameHop) + 1 : 0;

  const frameRms = new Float32Array(numFrames);
  const frameZcr = new Float32Array(numFrames);
  const frameFlux = new Float32Array(numFrames);

  let maxRms = 0.00001;
  let clippedFrames = 0;
  for (let i = 0; i < numFrames; i++) {
    const startIdx = i * frameHop;
    let sumSq = 0;
    let zeroCrossings = 0;
    let peak = 0;

    for (let j = 0; j < frameSize; j++) {
      const sample = pcmData![startIdx + j] / 32768.0;
      const absVal = Math.abs(sample);
      if (absVal > peak) peak = absVal;
      sumSq += sample * sample;

      if (j > 0) {
        const prevSample = pcmData![startIdx + j - 1] / 32768.0;
        if ((sample >= 0 && prevSample < 0) || (sample < 0 && prevSample >= 0)) {
          zeroCrossings++;
        }
      }
    }

    if (peak >= 0.98) clippedFrames++;
    const rms = Math.sqrt(sumSq / frameSize);
    const zcr = zeroCrossings / frameSize;
    frameRms[i] = rms;
    frameZcr[i] = zcr;
    if (rms > maxRms) maxRms = rms;
    if (i > 0) {
      frameFlux[i] = Math.abs(rms - frameRms[i - 1]) + Math.abs(zcr - frameZcr[i - 1]) * 0.5;
    }
  }

  const sortedRms = Array.from(frameRms).sort((a, b) => a - b);
  const quietFrameCount = Math.max(1, Math.floor(numFrames * 0.15));
  let quietSum = 0;
  for (let i = 0; i < quietFrameCount; i++) quietSum += sortedRms[i] || 0;
  const noiseFloorRms = quietSum / quietFrameCount;

  const speechThreshold = Math.max(0.007, Math.min(maxRms * 0.3, noiseFloorRms * 2.4));

  const frameState = new Uint8Array(numFrames);
  let activeFrames = 0;
  let voicedFrames = 0;
  let unvoicedFrames = 0;

  for (let i = 0; i < numFrames; i++) {
    if (frameRms[i] >= speechThreshold) {
      activeFrames++;
      if (frameZcr[i] < 0.30) {
        frameState[i] = 1;
        voicedFrames++;
      } else {
        frameState[i] = 2;
        unvoicedFrames++;
      }
    } else {
      frameState[i] = 0;
    }
  }

  const smoothedState = new Uint8Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    if (i === 0 || i === numFrames - 1) {
      smoothedState[i] = frameState[i];
    } else {
      const p = frameState[i - 1];
      const c = frameState[i];
      const n = frameState[i + 1];
      smoothedState[i] = p === n && p !== c ? p : c;
    }
  }

  const frameTimeSec = frameHop / sampleRate; // 0.01s (10ms)
  const activeSpeechDurationSec =
    pythonMlResult?.speech_timing?.active_speech_duration_sec ??
    (numFrames > 0
      ? Number((activeFrames * frameTimeSec).toFixed(2))
      : pythonMlResult?.acoustic_metrics?.active_speech_duration_sec || 0);
  const silentDurationSec =
    pythonMlResult?.speech_timing?.silent_duration_sec ??
    Number(Math.max(0, totalDurationSec - activeSpeechDurationSec).toFixed(2));
  const voicedDurationSec =
    numFrames > 0
      ? Number((voicedFrames * frameTimeSec).toFixed(2))
      : pythonMlResult?.acoustic_metrics?.voiced_duration_sec || 0;
  const unvoicedDurationSec =
    numFrames > 0
      ? Number((unvoicedFrames * frameTimeSec).toFixed(2))
      : pythonMlResult?.acoustic_metrics?.unvoiced_duration_sec || 0;

  const signalToNoiseRatioDb =
    pythonMlResult?.spectral_features?.snr_db ??
    (noiseFloorRms > 0 && numFrames > 0
      ? Number((20 * Math.log10(maxRms / noiseFloorRms)).toFixed(1))
      : Number((pythonMlResult?.acoustic_metrics?.snr_db || 0).toFixed(1)));

  if (audioQualityWarnings.length === 0) {
    if (activeSpeechDurationSec < 1.5) {
      audioQualityWarnings.push(
        `Low active speech duration (${activeSpeechDurationSec.toFixed(1)}s). Record at least 5 seconds of clear speech for reliable analysis.`
      );
    }
    if (signalToNoiseRatioDb < 8) {
      audioQualityWarnings.push(
        `Low Signal-to-Noise Ratio (${signalToNoiseRatioDb} dB). Background noise may reduce detection reliability.`
      );
    }
  }

  const isInsufficientEvidence =
    pythonMlResult?.processing_status === "insufficient_evidence" ||
    activeSpeechDurationSec < 1.0 ||
    (signalToNoiseRatioDb < 5 && activeSpeechDurationSec < 2.0);

  // 4. If Python ML service was not used or returned error (while Node FFmpeg succeeded), run TypeScript DSP fallback
  if (!pythonSucceeded && numFrames > 0) {
    // 4a. Burst repetitions (sound / syllable)
    const bursts: Array<{ s: number; e: number; zcr: number }> = [];
    let bStart = -1;
    for (let i = 0; i <= numFrames; i++) {
      const isAct = i < numFrames && smoothedState[i] > 0;
      if (isAct) {
        if (bStart < 0) bStart = i;
      } else if (bStart >= 0) {
        const bLen = i - bStart;
        if (bLen >= 4) {
          let zSum = 0;
          for (let k = bStart; k < i; k++) zSum += frameZcr[k];
          bursts.push({ s: bStart, e: i, zcr: zSum / bLen });
        }
        bStart = -1;
      }
    }

    let bIdx = 0;
    while (bIdx < bursts.length - 1) {
      const first = bursts[bIdx];
      const dur1 = (first.e - first.s) * frameTimeSec;
      if (dur1 >= 0.04 && dur1 <= 0.25) {
        const chain = [first];
        let k = bIdx + 1;
        while (k < bursts.length) {
          const cur = bursts[k];
          const prev = chain[chain.length - 1];
          const gapSec = (cur.s - prev.e) * frameTimeSec;
          const durk = (cur.e - cur.s) * frameTimeSec;
          if (gapSec >= 0.02 && gapSec <= 0.12 && durk >= 0.04 && durk <= 0.28 && Math.abs(cur.zcr - first.zcr) <= 0.14) {
            chain.push(cur);
            k++;
          } else {
            break;
          }
        }
        if (chain.length >= 2) {
          const evStart = Number((chain[0].s * frameTimeSec).toFixed(2));
          const evEnd = Number((chain[chain.length - 1].e * frameTimeSec).toFixed(2));
          const avgBurst = chain.reduce((acc, c) => acc + (c.e - c.s) * frameTimeSec, 0) / chain.length;
          const repType = avgBurst < 0.14 ? "sound_repetition" : "syllable_repetition";
          events.push({
            id: `ac_rep_${events.length + 1}`,
            category: "repetition",
            type: repType,
            title: repType === "sound_repetition" ? "Acoustic Sound Repetition" : "Acoustic Syllable Repetition",
            description: `Rapid acoustic burst sequence observed between ${evStart}s and ${evEnd}s.`,
            startTime: evStart,
            endTime: evEnd,
            duration: Number((evEnd - evStart).toFixed(2)),
            word: null,
            evidence: `${chain.length} rapid energy bursts (avg ${(avgBurst * 1000).toFixed(0)}ms burst) detected in audio signal.`,
            uncertainty: "Acoustic indicator only; requires SLP confirmation.",
            source: "model_prediction",
            detectionMethod: "acoustic_vad",
            confidence: Number(Math.min(0.86, 0.62 + 0.08 * (chain.length - 1)).toFixed(2)),
            reviewStatus: "unconfirmed_review_needed",
            replayAvailable: true,
          });
          bIdx = k;
          continue;
        }
      }
      bIdx++;
    }

    // 4b. Silent Intervals: Separate Natural Pauses from Possible Blocks
    let silenceStartFrame = -1;
    const minSilenceFrames = 35; // 350ms minimum pause

    for (let i = 0; i <= numFrames; i++) {
      const isSil = i < numFrames ? smoothedState[i] === 0 : false;
      if (isSil) {
        if (silenceStartFrame < 0) silenceStartFrame = i;
      } else if (silenceStartFrame >= 0) {
        const silFrames = i - silenceStartFrame;
        if (silFrames >= minSilenceFrames) {
          const startTime = Number((silenceStartFrame * frameTimeSec).toFixed(2));
          const endTime = Number((i * frameTimeSec).toFixed(2));
          const duration = Number((silFrames * frameTimeSec).toFixed(2));

          const hasPrevSpeech = silenceStartFrame > 15;
          const hasNextSpeech = i < numFrames - 15;

          if (hasPrevSpeech && hasNextSpeech) {
            let postPeakRms = 0;
            for (let k = i; k < Math.min(numFrames, i + 8); k++) {
              if (frameRms[k] > postPeakRms) postPeakRms = frameRms[k];
            }
            let prePeakRms = 0;
            for (let k = Math.max(0, silenceStartFrame - 8); k < silenceStartFrame; k++) {
              if (frameRms[k] > prePeakRms) prePeakRms = frameRms[k];
            }

            const hasReleaseBurst = postPeakRms >= speechThreshold * 2.1 && prePeakRms >= speechThreshold * 1.4;

            if (duration >= 0.65 && hasReleaseBurst) {
              events.push({
                id: `block_${events.length + 1}`,
                category: "block",
                type: "possible_block",
                title: "Possible Speech Block",
                description: `Intra-phrase silent hold of ${duration}s followed by a sharp vocal release burst at ${endTime}s. Requires SLP review.`,
                startTime,
                endTime,
                duration,
                word: null,
                evidence: `Silent hold (${duration}s) paired with onset release burst (${(postPeakRms / speechThreshold).toFixed(1)}x threshold).`,
                uncertainty:
                  "Silence and release burst alone cannot confirm a physical articulatory block without clinical SLP observation.",
                source: "model_prediction",
                detectionMethod: "acoustic_vad",
                confidence: duration > 0.9 ? 0.74 : 0.64,
                reviewStatus: "unconfirmed_review_needed",
                replayAvailable: true,
              });
            } else {
              pauseDetails.push({
                startTime,
                endTime,
                duration,
                type: "natural_pause",
                location: `Around ${startTime}s - ${endTime}s`,
              });
            }
          }
        }
        silenceStartFrame = -1;
      }
    }

    // 4c. Prolongation Detection (Voiced Vowel/Continuant >= 0.48s with low spectral flux)
    let soundStartFrame = -1;
    let currentSoundType = 0;
    for (let i = 0; i <= numFrames; i++) {
      const st = i < numFrames ? smoothedState[i] : 0;
      if (st > 0 && (soundStartFrame < 0 || st === currentSoundType)) {
        if (soundStartFrame < 0) {
          soundStartFrame = i;
          currentSoundType = st;
        }
      } else if (soundStartFrame >= 0) {
        const runFrames = i - soundStartFrame;
        const durationSec = runFrames * frameTimeSec;
        if (runFrames >= 48) {
          let fluxSum = 0;
          let rmsSum = 0;
          for (let k = soundStartFrame; k < i; k++) {
            fluxSum += frameFlux[k];
            rmsSum += frameRms[k];
          }
          const relFlux = (fluxSum / runFrames) / Math.max(0.0001, rmsSum / runFrames);
          if (relFlux < 0.24 || durationSec >= 0.85) {
            const startTime = Number((soundStartFrame * frameTimeSec).toFixed(2));
            const endTime = Number((i * frameTimeSec).toFixed(2));
            events.push({
              id: `prolongation_${events.length + 1}`,
              category: "prolongation",
              type: "prolongation",
              title: "Prolonged Sound",
              description: `A continuously extended ${currentSoundType === 1 ? "voiced" : "fricative"} sound of ${durationSec.toFixed(2)}s was observed.`,
              startTime,
              endTime,
              duration: Number(durationSec.toFixed(2)),
              word: null,
              evidence: `Sustained phonation held for ${durationSec.toFixed(2)}s with stable acoustic envelope (flux=${relFlux.toFixed(2)}).`,
              uncertainty: "Model prediction from acoustic stability; unconfirmed without SLP review.",
              source: "model_prediction",
              detectionMethod: "spectral_analysis",
              confidence: Math.min(0.86, Number((0.64 + (durationSec - 0.45) * 0.25).toFixed(2))),
              reviewStatus: "unconfirmed_review_needed",
              replayAvailable: true,
            });
          }
        }
        soundStartFrame = st > 0 ? i : -1;
        currentSoundType = st;
      }
    }
  }

  // 5. Compute Speech Timing, Pause Metrics & Spectral Features (Python primary or TS fallback)
  let speechTiming: AcousticSpeechTiming;
  if (pythonMlResult?.speech_timing) {
    speechTiming = {
      activeSpeechDurationSec: pythonMlResult.speech_timing.active_speech_duration_sec,
      silentDurationSec: pythonMlResult.speech_timing.silent_duration_sec,
      speechRatioPercent: pythonMlResult.speech_timing.speech_ratio_percent,
      speechSegmentsCount: pythonMlResult.speech_timing.speech_segments_count,
      meanSpeechSegmentDurationSec: pythonMlResult.speech_timing.mean_speech_segment_duration_sec,
      longestContinuousSpeechSec: pythonMlResult.speech_timing.longest_continuous_speech_sec,
      speechContinuityRatio: pythonMlResult.speech_timing.speech_continuity_ratio,
      speechSegmentDurationCv: pythonMlResult.speech_timing.speech_segment_duration_cv,
      acousticSyllableNucleiCount: pythonMlResult.speech_timing.acoustic_syllable_nuclei_count,
      estimatedSyllableRatePerSec: pythonMlResult.speech_timing.estimated_syllable_rate_per_sec,
    };
  } else {
    const phraseActive = Array.from({ length: numFrames }, (_, idx) => smoothedState[idx] > 0);
    let gapStart = -1;
    for (let i = 0; i < numFrames; i++) {
      if (!phraseActive[i]) {
        if (gapStart < 0) gapStart = i;
      } else {
        if (gapStart >= 0 && i - gapStart < 20 && gapStart > 0) {
          for (let g = gapStart; g < i; g++) phraseActive[g] = true;
        }
        gapStart = -1;
      }
    }
    const segDurations: number[] = [];
    let segStart = -1;
    for (let i = 0; i <= numFrames; i++) {
      const isSeg = i < numFrames && phraseActive[i];
      if (isSeg) {
        if (segStart < 0) segStart = i;
      } else if (segStart >= 0) {
        if (i - segStart >= 8) segDurations.push(Number(((i - segStart) * frameTimeSec).toFixed(2)));
        segStart = -1;
      }
    }
    const segCount = segDurations.length;
    const meanSeg = segCount > 0 ? Number((segDurations.reduce((a, b) => a + b, 0) / segCount).toFixed(2)) : 0;
    const longestSeg = segDurations.length > 0 ? Math.max(...segDurations) : 0;
    const segCv =
      segCount > 1 && meanSeg > 0
        ? Number((Math.sqrt(segDurations.reduce((a, d) => a + (d - meanSeg) ** 2, 0) / segCount) / meanSeg).toFixed(2))
        : 0;

    // Acoustic syllable nuclei envelope peaks
    let peaks = 0;
    let lastPeak = -12;
    const smoothRms = new Float32Array(numFrames);
    for (let i = 0; i < numFrames; i++) {
      const lo = Math.max(0, i - 2);
      const hi = Math.min(numFrames, i + 3);
      let sum = 0;
      for (let j = lo; j < hi; j++) sum += frameRms[j];
      smoothRms[i] = sum / (hi - lo);
    }
    const peakMin = Math.max(speechThreshold * 1.15, maxRms * 0.1);
    for (let i = 1; i < numFrames - 1; i++) {
      if (
        smoothedState[i] > 0 &&
        smoothRms[i] >= peakMin &&
        smoothRms[i] >= smoothRms[i - 1] &&
        smoothRms[i] > smoothRms[i + 1] &&
        i - lastPeak >= 11
      ) {
        peaks++;
        lastPeak = i;
      }
    }
    speechTiming = {
      activeSpeechDurationSec: Number(activeSpeechDurationSec.toFixed(2)),
      silentDurationSec: Number(silentDurationSec.toFixed(2)),
      speechRatioPercent: totalDurationSec > 0 ? Number(((activeSpeechDurationSec / totalDurationSec) * 100).toFixed(1)) : 0,
      speechSegmentsCount: segCount,
      meanSpeechSegmentDurationSec: meanSeg,
      longestContinuousSpeechSec: Number(longestSeg.toFixed(2)),
      speechContinuityRatio: activeSpeechDurationSec > 0 ? Number(Math.min(1, longestSeg / activeSpeechDurationSec).toFixed(2)) : 0,
      speechSegmentDurationCv: segCv,
      acousticSyllableNucleiCount: peaks,
      estimatedSyllableRatePerSec: activeSpeechDurationSec >= 0.5 ? Number((peaks / activeSpeechDurationSec).toFixed(2)) : 0,
    };
  }

  let pauseMetrics: AcousticPauseMetrics;
  if (pythonMlResult?.pause_metrics) {
    pauseMetrics = {
      pauseCount: pythonMlResult.pause_metrics.pause_count,
      totalPauseDurationSec: pythonMlResult.pause_metrics.total_pause_duration_sec,
      meanPauseDurationSec: pythonMlResult.pause_metrics.mean_pause_duration_sec,
      maxPauseDurationSec: pythonMlResult.pause_metrics.max_pause_duration_sec,
      pauseFrequencyPerMin: pythonMlResult.pause_metrics.pause_frequency_per_min,
    };
  } else {
    const pCount = pauseDetails.length;
    const totalP = Number(pauseDetails.reduce((acc, p) => acc + p.duration, 0).toFixed(2));
    pauseMetrics = {
      pauseCount: pCount,
      totalPauseDurationSec: totalP,
      meanPauseDurationSec: pCount > 0 ? Number((totalP / pCount).toFixed(2)) : 0,
      maxPauseDurationSec: pCount > 0 ? Math.max(...pauseDetails.map((p) => p.duration)) : 0,
      pauseFrequencyPerMin: totalDurationSec >= 1 ? Number((pCount / (totalDurationSec / 60)).toFixed(1)) : 0,
    };
  }

  const speechTimingObservations: string[] =
    pythonMlResult?.speech_timing_observations && pythonMlResult.speech_timing_observations.length > 0
      ? pythonMlResult.speech_timing_observations
      : isInsufficientEvidence
      ? [`Active speech (${activeSpeechDurationSec.toFixed(1)}s) or SNR (${signalToNoiseRatioDb} dB) was below threshold for full speech timing assessment.`]
      : [
          `Active speech comprised ${speechTiming.speechRatioPercent}% (${speechTiming.activeSpeechDurationSec}s) of the ${totalDurationSec.toFixed(1)}s recording across ${speechTiming.speechSegmentsCount} speech segment(s).`,
          pauseMetrics.pauseCount > 0
            ? `Detected ${pauseMetrics.pauseCount} natural phrasing pause(s) averaging ${pauseMetrics.meanPauseDurationSec}s (${pauseMetrics.pauseFrequencyPerMin} pauses/min).`
            : `No intra-phrase natural pauses >= 0.35s detected; longest continuous speech segment lasted ${speechTiming.longestContinuousSpeechSec}s.`,
        ];

  const voicedRatioPercent =
    pythonMlResult?.spectral_features?.voiced_ratio_percent ??
    (activeSpeechDurationSec > 0
      ? Math.round((voicedDurationSec / activeSpeechDurationSec) * 100)
      : pythonMlResult?.acoustic_metrics?.voiced_ratio_percent || 0);

  let pitchVariabilityHz = 22;
  if (voicedFrames > 50) {
    let voicedSumRms = 0;
    for (let i = 0; i < numFrames; i++) {
      if (frameState[i] === 1) voicedSumRms += frameRms[i];
    }
    const meanVoicedRms = voicedSumRms / voicedFrames;
    let varSum = 0;
    for (let i = 0; i < numFrames; i++) {
      if (frameState[i] === 1) varSum += Math.pow(frameRms[i] - meanVoicedRms, 2);
    }
    const stdRms = Math.sqrt(varSum / voicedFrames);
    pitchVariabilityHz = Math.min(60, Math.max(12, Math.round((stdRms / Math.max(0.0001, meanVoicedRms)) * 100)));
  }

  const rmsMean = numFrames > 0 ? frameRms.reduce((a, b) => a + b, 0) / numFrames : 0;
  const rmsStd = numFrames > 0 ? Math.sqrt(frameRms.reduce((a, r) => a + (r - rmsMean) ** 2, 0) / numFrames) : 0;
  const zcrMean = numFrames > 0 ? frameZcr.reduce((a, b) => a + b, 0) / numFrames : 0;
  const zcrStd = numFrames > 0 ? Math.sqrt(frameZcr.reduce((a, z) => a + (z - zcrMean) ** 2, 0) / numFrames) : 0;
  const fluxMean = numFrames > 0 ? frameFlux.reduce((a, b) => a + b, 0) / numFrames : 0;
  const energyStabilityPercent =
    pythonMlResult?.spectral_features?.energy_stability_percent ??
    Math.min(100, Math.max(40, Math.round(100 - pitchVariabilityHz)));

  const spectralFeatures: AcousticSpectralFeatures = pythonMlResult?.spectral_features
    ? {
        rmsEnergyMean: pythonMlResult.spectral_features.rms_energy_mean,
        rmsEnergyStd: pythonMlResult.spectral_features.rms_energy_std,
        rmsEnergyPeak: pythonMlResult.spectral_features.rms_energy_peak,
        zcrMean: pythonMlResult.spectral_features.zcr_mean,
        zcrStd: pythonMlResult.spectral_features.zcr_std,
        spectralFluxMean: pythonMlResult.spectral_features.spectral_flux_mean,
        snrDb: pythonMlResult.spectral_features.snr_db,
        voicedRatioPercent: pythonMlResult.spectral_features.voiced_ratio_percent,
        energyStabilityPercent: pythonMlResult.spectral_features.energy_stability_percent,
        clippedFrames: pythonMlResult.spectral_features.clipped_frames,
        spectralCentroidHzMean: pythonMlResult.spectral_features.spectral_centroid_hz_mean ?? null,
        spectralBandwidthHzMean: pythonMlResult.spectral_features.spectral_bandwidth_hz_mean ?? null,
        spectralRolloffHzMean: pythonMlResult.spectral_features.spectral_rolloff_hz_mean ?? null,
      }
    : {
        rmsEnergyMean: Number(rmsMean.toFixed(5)),
        rmsEnergyStd: Number(rmsStd.toFixed(5)),
        rmsEnergyPeak: Number(maxRms.toFixed(5)),
        zcrMean: Number(zcrMean.toFixed(4)),
        zcrStd: Number(zcrStd.toFixed(4)),
        spectralFluxMean: Number(fluxMean.toFixed(5)),
        snrDb: signalToNoiseRatioDb,
        voicedRatioPercent,
        energyStabilityPercent,
        clippedFrames,
      };

  // 6. Compute Multi-Label Acoustic Breakdown Counts
  const soundRepetitionsCount = events.filter((e) => e.type === "sound_repetition" || e.type === "initial_sound_repetition").length;
  const syllableRepetitionsCount = events.filter((e) => e.type === "syllable_repetition").length;
  const wordRepetitionsCount = 0; // Whole-word repetition is lexical/transcript-dependent; excluded in direct-audio mode
  const repetitionsCount = events.filter((e) => e.category === "repetition").length;
  const prolongationsCount = events.filter((e) => e.category === "prolongation").length;
  const blocksCount = events.filter((e) => e.category === "block").length;
  const naturalPausesCount = pauseDetails.length;
  const interjectionsCount = 0;
  const pausesCount = naturalPausesCount;

  const statusValue: AcousticAnalysisResult["repetitionsStatus"] = isInsufficientEvidence
    ? "insufficient_evidence"
    : "assessed";

  return {
    pipelineMode: "direct_audio",
    transcriptRequired: false,
    processingStatus: isInsufficientEvidence ? "insufficient_evidence" : "completed",
    modelVersion: pythonMlResult?.model_version || "speakease-direct-audio-dsp-v2.2",
    neuralCheckpointLoaded: Boolean(pythonMlResult?.neural_checkpoint_loaded),
    confidenceAvailable: Boolean(pythonMlResult?.confidence_available),
    confidenceScore: pythonMlResult?.confidence_score ?? null,
    confidenceNote:
      pythonMlResult?.confidence_note ||
      "Calibrated overall clinical confidence is unavailable without a calibrated neural checkpoint; acoustic signal features and any uncalibrated 3-second ML scores are reported separately.",
    insufficientEvidenceReason: isInsufficientEvidence
      ? pythonMlResult?.insufficient_evidence_reason ||
        "Recording contains insufficient active speech or high background noise; acoustic speech patterns cannot be reliably assessed."
      : null,
    audioQualityWarnings,

    totalDurationSec: Math.round(totalDurationSec),
    activeSpeechDurationSec: Number(activeSpeechDurationSec.toFixed(1)),
    silentDurationSec: Number(silentDurationSec.toFixed(1)),
    voicedDurationSec: Number(voicedDurationSec.toFixed(1)),
    unvoicedDurationSec: Number(unvoicedDurationSec.toFixed(1)),
    speechRatioPercent: speechTiming.speechRatioPercent,

    repetitionsCount,
    prolongationsCount,
    blocksCount,
    pausesCount,

    soundRepetitionsCount,
    syllableRepetitionsCount,
    wordRepetitionsCount,
    interjectionsCount,
    naturalPausesCount,

    repetitionsStatus: statusValue,
    prolongationsStatus: statusValue,
    blocksStatus: statusValue,
    pausesStatus: statusValue,

    overallWpm: 0,
    activeWpm: 0,
    wordCount: 0,
    rateFormula: "Speech timing and acoustic syllable-nuclei rate derived directly from raw audio signal (no Speech-to-Text transcript)",

    voicedRatioPercent,
    signalToNoiseRatioDb,
    energyStability: energyStabilityPercent,
    pitchVariabilityHz,

    pauseMetrics,
    speechTiming,
    speechTimingObservations,
    spectralFeatures,
    modelPrediction: pythonMlResult?.model_prediction || null,

    passageAccuracyPercent: null,
    omittedWordsCount: 0,
    addedWordsCount: 0,
    substitutedWordsCount: 0,

    events,
    pauseDetails,
  };
}
