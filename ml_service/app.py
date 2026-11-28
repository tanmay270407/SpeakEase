"""
SpeakEase Direct Audio-Based Speech & Stammering Analysis API (`POST /analyze-audio`)

Pipeline (No Speech-to-Text / No Transcript Dependency):
  Raw Audio -> FFmpeg 16kHz Mono PCM -> Direct Acoustic & Temporal Feature Extraction
            -> Existing Compatible ML Model (Scikit-learn 936-feature model / WavLM if loaded)
            -> Structured Audio Analysis Results

Exposes:
- `GET /health`: Service readiness, neural/sklearn model load status, and model version.
- `POST /analyze-audio`: Accepts authorized audio recording (JSON `audio_base64` or `multipart/form-data` audio file) and returns:
  - `processing_status`: "completed" | "insufficient_evidence" | "error"
  - `pipeline_mode`: "direct_audio"
  - `transcript_required`: False
  - `audio_duration_sec`: float
  - `pause_metrics`: Silence & pause measurements + frequency
  - `speech_timing`: Speech continuity, segment rhythm, and acoustic syllable-nuclei pacing
  - `speech_timing_observations`: Objective factual timing observations
  - `spectral_features`: RMS energy, ZCR, spectral flux, SNR, optional librosa spectral stats
  - `stuttering_events`: Acoustic detections across sound_repetition, syllable_repetition, prolongation, possible_block
  - `non_stuttering_events`: Natural pauses kept strictly separate from stuttering events
  - `model_prediction`: Predictions from compatible audio-only ML model (only when supported/loaded)
  - `confidence_available`: bool (True only if genuinely calibrated confidence is available)
  - `confidence_score`: Optional[float] (None when uncalibrated)
  - `audio_quality_warnings`: List of SNR, clipping, or duration warnings
  - `acoustic_metrics`: Verified 16kHz signal parameters

Supports running via FastAPI/Uvicorn (`uvicorn app:app --host 0.0.0.0 --port ${PORT:-8001}`),
built-in standard-library HTTP server (`python3 app.py --serve --port 8001`),
or direct CLI pipe (`python3 app.py --cli-stdin`) when Node.js invokes it locally.
"""

import argparse
import base64
import hmac
import json
import math
import os
import struct
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import AudioMLConfig, STUTTERING_TARGET_LABELS, AUXILIARY_NON_STUTTERING_LABELS
from experimental_detector import (
    get_experimental_model_status,
    run_experimental_sklearn_prediction,
    try_load_experimental_sklearn_model,
)
from models import TORCH_AVAILABLE

CFG = AudioMLConfig()
CHECKPOINT_PATH = os.environ.get("STAMMERING_MODEL_CHECKPOINT", "./checkpoints/best_wavlm_sep28k.pt")
LOADED_NEURAL_MODEL = None
LOADED_MODEL_VERSION = "speakease-direct-audio-dsp-v2.2 (wavlm-checkpoint-not-loaded)"


def try_load_neural_checkpoint() -> None:
    global LOADED_NEURAL_MODEL, LOADED_MODEL_VERSION
    try_load_experimental_sklearn_model()
    if not TORCH_AVAILABLE:
        return
    if not os.path.isfile(CHECKPOINT_PATH):
        return
    try:
        import torch
        from models import StutteringAudioClassifier

        ckpt = torch.load(CHECKPOINT_PATH, map_location="cpu")
        backbone = ckpt.get("backbone_name", CFG.primary_backbone)
        model = StutteringAudioClassifier(backbone_name=backbone)
        model.load_state_dict(ckpt["model_state_dict"])
        model.eval()
        LOADED_NEURAL_MODEL = model
        LOADED_MODEL_VERSION = f"{backbone}-sep28k-v1+direct-audio-dsp-v2.2"
    except Exception as exc:
        sys.stderr.write(f"[ml_service] Could not load neural checkpoint '{CHECKPOINT_PATH}': {exc}\n")


def decode_audio_to_16khz_pcm(audio_bytes: bytes) -> Tuple[Optional[List[float]], str]:
    """
    Decodes compressed or uncompressed audio (WebM/Opus, MP4/AAC, WAV, OGG) into
    16kHz mono float32 samples [-1.0, 1.0] using system `ffmpeg`.
    Never fabricates samples if decoding fails.
    """
    if not audio_bytes or len(audio_bytes) < 64:
        return None, "Audio payload is empty or truncated (< 64 bytes)."

    try:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                "pipe:0",
                "-f",
                "s16le",
                "-ac",
                "1",
                "-ar",
                str(CFG.sample_rate),
                "pipe:1",
            ],
            input=audio_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout or len(proc.stdout) < 320:
            err_text = proc.stderr.decode("utf-8", errors="replace").strip()
            return None, f"FFmpeg audio decode failed: {err_text or 'empty PCM output'}"

        raw_pcm = proc.stdout
        num_samples = len(raw_pcm) // 2
        int_samples = struct.unpack(f"<{num_samples}h", raw_pcm[: num_samples * 2])
        float_samples = [s / 32768.0 for s in int_samples]
        return float_samples, ""
    except Exception as exc:
        return None, f"Exception while decoding audio: {exc}"


def _extract_optional_librosa_spectral(samples: List[float], sr: int) -> Optional[Dict[str, Optional[float]]]:
    """
    Extracts additional spectral centroid, bandwidth, and rolloff statistics when
    numpy + librosa are available in the Python runtime (e.g., Railway ML container).
    Returns None cleanly if optional packages are absent.
    """
    try:
        import numpy as np
        import librosa

        y = np.asarray(samples, dtype=np.float32)
        if len(y) < 1024:
            return None
        centroid = librosa.feature.spectral_centroid(y=y, sr=sr, n_fft=1024, hop_length=256)
        bandwidth = librosa.feature.spectral_bandwidth(y=y, sr=sr, n_fft=1024, hop_length=256)
        rolloff = librosa.feature.spectral_rolloff(y=y, sr=sr, n_fft=1024, hop_length=256)
        return {
            "spectral_centroid_hz_mean": round(float(np.mean(centroid)), 1),
            "spectral_bandwidth_hz_mean": round(float(np.mean(bandwidth)), 1),
            "spectral_rolloff_hz_mean": round(float(np.mean(rolloff)), 1),
        }
    except Exception:
        return None


def analyze_16khz_pcm_signal(samples: List[float]) -> Dict[str, Any]:
    """
    Performs direct frame-level (20ms window, 10ms hop) acoustic and temporal analysis
    directly from 16kHz mono PCM samples — ZERO transcript or STT dependency.

    Extracts:
    - Speech duration & voicing breakdown
    - Silence & pause duration + pause frequency
    - Speech continuity, segment rhythm, and acoustic syllable-nuclei pacing
    - Spectral & acoustic features (RMS energy, ZCR, spectral flux, SNR, clipping)
    - Acoustic pattern candidates: sound_repetition, syllable_repetition, prolongation, possible_block
    - Natural pauses kept strictly separate in `non_stuttering_events`
    """
    sr = CFG.sample_rate
    num_samples = len(samples)
    total_duration_sec = num_samples / float(sr)

    frame_size = 320  # 20ms at 16kHz
    frame_hop = 160   # 10ms hop (100 frames/sec)
    frame_dt = frame_hop / float(sr)

    empty_counts = {k: 0 for k in STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS}

    if num_samples < frame_size * 5:
        return {
            "processing_status": "insufficient_evidence",
            "pipeline_mode": "direct_audio",
            "transcript_required": False,
            "model_version": LOADED_MODEL_VERSION,
            "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
            "timestamps_supported": False,
            "timestamp_granularity": "none",
            "audio_duration_sec": round(total_duration_sec, 2),
            "confidence_available": False,
            "confidence_score": None,
            "confidence_note": "Recording duration is too brief for acoustic analysis.",
            "insufficient_evidence_reason": "Recording duration is under 0.1 seconds.",
            "audio_quality_warnings": ["Recording is too brief for acoustic analysis."],
            "stuttering_events": [],
            "non_stuttering_events": [],
            "detected_acoustic_patterns": [],
            "counts": empty_counts,
            "pause_metrics": {
                "pause_count": 0,
                "total_pause_duration_sec": 0.0,
                "mean_pause_duration_sec": 0.0,
                "max_pause_duration_sec": 0.0,
                "pause_frequency_per_min": 0.0,
            },
            "speech_timing": {
                "active_speech_duration_sec": 0.0,
                "silent_duration_sec": round(total_duration_sec, 2),
                "speech_ratio_percent": 0.0,
                "speech_segments_count": 0,
                "mean_speech_segment_duration_sec": 0.0,
                "longest_continuous_speech_sec": 0.0,
                "speech_continuity_ratio": 0.0,
                "speech_segment_duration_cv": 0.0,
                "acoustic_syllable_nuclei_count": 0,
                "estimated_syllable_rate_per_sec": 0.0,
            },
            "speech_timing_observations": [
                "Recording duration is under 0.1 seconds; speech timing cannot be assessed."
            ],
            "spectral_features": {
                "rms_energy_mean": 0.0,
                "rms_energy_std": 0.0,
                "rms_energy_peak": 0.0,
                "zcr_mean": 0.0,
                "zcr_std": 0.0,
                "spectral_flux_mean": 0.0,
                "snr_db": 0.0,
                "voiced_ratio_percent": 0,
                "energy_stability_percent": 0,
                "clipped_frames": 0,
            },
            "acoustic_metrics": {
                "total_duration_sec": round(total_duration_sec, 2),
                "active_speech_duration_sec": 0.0,
                "silent_duration_sec": round(total_duration_sec, 2),
                "voiced_duration_sec": 0.0,
                "unvoiced_duration_sec": 0.0,
                "snr_db": 0.0,
                "voiced_ratio_percent": 0,
                "clipped_frames": 0,
            },
        }

    num_frames = (num_samples - frame_size) // frame_hop + 1
    frame_rms: List[float] = [0.0] * num_frames
    frame_zcr: List[float] = [0.0] * num_frames
    frame_flux: List[float] = [0.0] * num_frames
    clipped_frames = 0
    max_rms = 1e-6

    for i in range(num_frames):
        base = i * frame_hop
        sum_sq = 0.0
        zc = 0
        peak = 0.0
        prev = samples[base]
        for j in range(frame_size):
            val = samples[base + j]
            abs_val = abs(val)
            if abs_val > peak:
                peak = abs_val
            sum_sq += val * val
            if j > 0 and ((val >= 0.0 and prev < 0.0) or (val < 0.0 and prev >= 0.0)):
                zc += 1
            prev = val

        if peak >= 0.98:
            clipped_frames += 1

        rms = math.sqrt(sum_sq / frame_size)
        zcr = zc / float(frame_size)
        frame_rms[i] = rms
        frame_zcr[i] = zcr
        if rms > max_rms:
            max_rms = rms
        if i > 0:
            frame_flux[i] = abs(rms - frame_rms[i - 1]) + abs(zcr - frame_zcr[i - 1]) * 0.5

    # Estimate noise floor from quietest 15% of frames
    sorted_rms = sorted(frame_rms)
    quiet_n = max(1, int(num_frames * 0.15))
    noise_floor = sum(sorted_rms[:quiet_n]) / float(quiet_n)
    snr_db = 20.0 * math.log10(max_rms / max(1e-6, noise_floor)) if max_rms > noise_floor else 0.0

    speech_thresh = max(0.007, min(max_rms * 0.30, noise_floor * 2.4))

    # Frame states: 0 = silence, 1 = voiced, 2 = unvoiced/fricative
    frame_state = [0] * num_frames
    active_frames = 0
    voiced_frames = 0
    unvoiced_frames = 0

    for i in range(num_frames):
        if frame_rms[i] >= speech_thresh:
            active_frames += 1
            if frame_zcr[i] < 0.30:
                frame_state[i] = 1
                voiced_frames += 1
            else:
                frame_state[i] = 2
                unvoiced_frames += 1

    # 3-frame median smoothing
    smoothed_state = list(frame_state)
    for i in range(1, num_frames - 1):
        if frame_state[i - 1] == frame_state[i + 1] and frame_state[i] != frame_state[i - 1]:
            smoothed_state[i] = frame_state[i - 1]

    active_speech_sec = active_frames * frame_dt
    voiced_sec = voiced_frames * frame_dt
    unvoiced_sec = unvoiced_frames * frame_dt
    silent_sec = max(0.0, total_duration_sec - active_speech_sec)
    speech_ratio_pct = round((active_speech_sec / total_duration_sec) * 100.0, 1) if total_duration_sec > 0 else 0.0
    voiced_ratio_pct = int(round((voiced_sec / active_speech_sec) * 100)) if active_speech_sec > 0 else 0

    # Spectral summary statistics across frames
    rms_mean = sum(frame_rms) / float(num_frames)
    rms_var = sum((r - rms_mean) ** 2 for r in frame_rms) / float(num_frames)
    rms_std = math.sqrt(max(0.0, rms_var))
    zcr_mean = sum(frame_zcr) / float(num_frames)
    zcr_var = sum((z - zcr_mean) ** 2 for z in frame_zcr) / float(num_frames)
    zcr_std = math.sqrt(max(0.0, zcr_var))
    flux_mean = sum(frame_flux) / float(num_frames)

    if voiced_frames > 0:
        voiced_rms_vals = [frame_rms[idx] for idx in range(num_frames) if frame_state[idx] == 1]
        v_mean = sum(voiced_rms_vals) / float(len(voiced_rms_vals))
        v_std = math.sqrt(sum((r - v_mean) ** 2 for r in voiced_rms_vals) / float(len(voiced_rms_vals)))
        cv_pct = min(60.0, (v_std / max(1e-5, v_mean)) * 100.0)
        energy_stability_pct = int(round(max(40.0, min(100.0, 100.0 - cv_pct))))
    else:
        energy_stability_pct = 0

    # Audio Quality Warnings & Insufficient Evidence Check
    warnings: List[str] = []
    if total_duration_sec < 2.5:
        warnings.append(f"Short recording duration ({total_duration_sec:.1f}s). At least 5s is recommended.")
    if active_speech_sec < CFG.min_active_speech_sec:
        warnings.append(f"Low active speech duration ({active_speech_sec:.1f}s). Speak clearly near the microphone.")
    if snr_db < CFG.min_snr_db:
        warnings.append(f"Low Signal-to-Noise Ratio ({snr_db:.1f} dB). Background noise may mask subtle speech events.")
    if clipped_frames > num_frames * 0.02:
        warnings.append("Audio clipping detected. Consider lowering microphone input gain.")

    insufficient_evidence = (active_speech_sec < 1.0) or (snr_db < 5.0 and active_speech_sec < 2.0)

    stuttering_events: List[Dict[str, Any]] = []
    non_stuttering_events: List[Dict[str, Any]] = []

    # -------------------------------------------------------------------------
    # 1. ACOUSTIC PULSE / BURST REPETITION DETECTION (Sound & Syllable Repetitions)
    # Looks for 2+ rapid energy bursts (40ms-250ms each) separated by short
    # dips (20ms-120ms) with consistent ZCR envelope. Purely signal-based.
    # -------------------------------------------------------------------------
    bursts: List[Tuple[int, int, float, float]] = []  # (start_frame, end_frame, mean_rms, mean_zcr)
    b_start = -1
    for i in range(num_frames + 1):
        is_active = (i < num_frames) and (smoothed_state[i] > 0)
        if is_active:
            if b_start < 0:
                b_start = i
        else:
            if b_start >= 0:
                b_len = i - b_start
                if b_len >= 4:  # >= 40ms
                    m_rms = sum(frame_rms[b_start:i]) / b_len
                    m_zcr = sum(frame_zcr[b_start:i]) / b_len
                    bursts.append((b_start, i, m_rms, m_zcr))
                b_start = -1

    idx_b = 0
    while idx_b < len(bursts) - 1:
        s1, e1, _rms1, zcr1 = bursts[idx_b]
        dur1 = (e1 - s1) * frame_dt
        if 0.04 <= dur1 <= 0.25:
            chain = [bursts[idx_b]]
            k = idx_b + 1
            while k < len(bursts):
                sk, ek, _rmsk, zcrk = bursts[k]
                prev_e = chain[-1][1]
                gap_sec = (sk - prev_e) * frame_dt
                durk = (ek - sk) * frame_dt
                zcr_diff = abs(zcrk - zcr1)
                if 0.02 <= gap_sec <= 0.12 and 0.04 <= durk <= 0.28 and zcr_diff <= 0.14:
                    chain.append(bursts[k])
                    k += 1
                else:
                    break

            if len(chain) >= 2:
                ev_start = round(chain[0][0] * frame_dt, 2)
                ev_end = round(chain[-1][1] * frame_dt, 2)
                ev_dur = round(ev_end - ev_start, 2)
                avg_burst_dur = sum((c[1] - c[0]) * frame_dt for c in chain) / len(chain)
                rep_type = "sound_repetition" if avg_burst_dur < 0.14 else "syllable_repetition"
                conf = round(min(0.86, 0.62 + 0.08 * (len(chain) - 1)), 2)

                stuttering_events.append(
                    {
                        "id": f"ac_rep_{len(stuttering_events) + 1}",
                        "event_type": rep_type,
                        "category": "repetition",
                        "start_time_sec": ev_start,
                        "end_time_sec": ev_end,
                        "duration_sec": ev_dur,
                        "word": None,
                        "confidence": conf,
                        "evidence_source": "acoustic_burst_envelope",
                        "evidence": (
                            f"{len(chain)} rapid acoustic energy bursts (avg {avg_burst_dur*1000:.0f}ms burst, "
                            f"consistent ZCR envelope) detected between {ev_start}s and {ev_end}s."
                        ),
                        "uncertainty": "acoustic_indicator_unconfirmed",
                        "requires_slp_review": conf < 0.75,
                    }
                )
                idx_b = k
                continue
        idx_b += 1

    # -------------------------------------------------------------------------
    # 2. PROLONGATION DETECTION (Sustained Voiced Vowel/Continuant OR Fricative)
    # Requires sustained phonation >= 0.48s WITH low frame-to-frame flux.
    # -------------------------------------------------------------------------
    run_start = -1
    run_type = 0
    for i in range(num_frames + 1):
        st = smoothed_state[i] if i < num_frames else 0
        if st > 0 and (run_start < 0 or st == run_type):
            if run_start < 0:
                run_start = i
                run_type = st
        else:
            if run_start >= 0:
                run_frames = i - run_start
                run_dur = run_frames * frame_dt
                if run_frames >= 48:  # >= 0.48s
                    mean_flux = sum(frame_flux[run_start:i]) / run_frames
                    mean_rms_run = sum(frame_rms[run_start:i]) / run_frames
                    rel_flux = mean_flux / max(1e-4, mean_rms_run)
                    if rel_flux < 0.24 or run_dur >= 0.85:
                        ev_start = round(run_start * frame_dt, 2)
                        ev_end = round(i * frame_dt, 2)
                        phoneme_kind = "voiced phoneme" if run_type == 1 else "fricative/sibilant sound"
                        conf = round(min(0.88, 0.64 + min(0.22, (run_dur - 0.45) * 0.3)), 2)

                        stuttering_events.append(
                            {
                                "id": f"ac_prol_{len(stuttering_events) + 1}",
                                "event_type": "prolongation",
                                "category": "prolongation",
                                "start_time_sec": ev_start,
                                "end_time_sec": ev_end,
                                "duration_sec": round(run_dur, 2),
                                "word": None,
                                "confidence": conf,
                                "evidence_source": "acoustic_spectral_stability",
                                "evidence": (
                                    f"Sustained {phoneme_kind} held for {run_dur:.2f}s with stable acoustic envelope "
                                    f"(relative flux {rel_flux:.2f})."
                                ),
                                "uncertainty": "acoustic_indicator_unconfirmed",
                                "requires_slp_review": conf < 0.75,
                            }
                        )
                run_start = i if st > 0 else -1
                run_type = st

    # -------------------------------------------------------------------------
    # 3. SILENT INTERVALS: SEPARATING NATURAL PAUSES FROM POSSIBLE SPEECH BLOCKS
    # Safety Rule: Silence alone is NEVER proof of a speech block.
    # -------------------------------------------------------------------------
    sil_start = -1
    natural_pause_durations: List[float] = []
    for i in range(num_frames + 1):
        is_sil = (i < num_frames) and (smoothed_state[i] == 0)
        if is_sil:
            if sil_start < 0:
                sil_start = i
        else:
            if sil_start >= 0:
                sil_frames = i - sil_start
                sil_dur = sil_frames * frame_dt
                has_prev_speech = sil_start > 15
                has_next_speech = i < (num_frames - 15)

                if sil_dur >= 0.35 and has_prev_speech and has_next_speech:
                    ev_start = round(sil_start * frame_dt, 2)
                    ev_end = round(i * frame_dt, 2)

                    post_window = frame_rms[i : min(num_frames, i + 8)]
                    post_peak_rms = max(post_window) if post_window else 0.0
                    pre_window = frame_rms[max(0, sil_start - 8) : sil_start]
                    pre_peak_rms = max(pre_window) if pre_window else 0.0

                    has_release_burst = (
                        post_peak_rms >= (speech_thresh * 2.1)
                        and pre_peak_rms >= (speech_thresh * 1.4)
                    )

                    if sil_dur >= 0.65 and has_release_burst:
                        conf = round(min(0.76, 0.58 + min(0.16, (sil_dur - 0.65) * 0.15)), 2)
                        stuttering_events.append(
                            {
                                "id": f"ac_blk_{len(stuttering_events) + 1}",
                                "event_type": "possible_block",
                                "category": "block",
                                "start_time_sec": ev_start,
                                "end_time_sec": ev_end,
                                "duration_sec": round(sil_dur, 2),
                                "word": None,
                                "confidence": conf,
                                "evidence_source": "acoustic_hold_and_release_burst",
                                "evidence": (
                                    f"Intra-phrase silent hold of {sil_dur:.2f}s followed by a high-energy onset "
                                    f"release burst ({post_peak_rms / max(1e-5, speech_thresh):.1f}x threshold)."
                                ),
                                "uncertainty": (
                                    "Audio-only candidate: silence and onset release burst cannot confirm an "
                                    "articulatory block without SLP clinical observation."
                                ),
                                "requires_slp_review": True,
                            }
                        )
                    else:
                        natural_pause_durations.append(round(sil_dur, 2))
                        non_stuttering_events.append(
                            {
                                "id": f"pause_{len(non_stuttering_events) + 1}",
                                "event_type": "natural_pause",
                                "category": "pause",
                                "start_time_sec": ev_start,
                                "end_time_sec": ev_end,
                                "duration_sec": round(sil_dur, 2),
                                "confidence": 0.85,
                                "evidence_source": "acoustic_vad",
                                "evidence": f"Silent phrasing pause of {sil_dur:.2f}s without abnormal onset struggle.",
                            }
                        )
                sil_start = -1

    # -------------------------------------------------------------------------
    # 4. SPEECH TIMING, RHYTHM, CONTINUITY & ACOUSTIC SYLLABLE-NUCLEI PACING
    # Purely signal-based: groups active speech segments separated by >=200ms silences
    # and detects smoothed RMS energy peaks for acoustic rhythm estimation.
    # -------------------------------------------------------------------------
    # Bridge micro-silences shorter than 200ms (20 frames) to measure phrase-level speech continuity
    phrase_active = [smoothed_state[i] > 0 for i in range(num_frames)]
    gap_start = -1
    for i in range(num_frames):
        if not phrase_active[i]:
            if gap_start < 0:
                gap_start = i
        else:
            if gap_start >= 0 and (i - gap_start) < 20 and gap_start > 0:
                for g in range(gap_start, i):
                    phrase_active[g] = True
            gap_start = -1

    speech_segment_durations: List[float] = []
    seg_start = -1
    for i in range(num_frames + 1):
        is_seg = (i < num_frames) and phrase_active[i]
        if is_seg:
            if seg_start < 0:
                seg_start = i
        else:
            if seg_start >= 0:
                seg_len = i - seg_start
                if seg_len >= 8:  # >= 80ms speech segment
                    speech_segment_durations.append(round(seg_len * frame_dt, 2))
                seg_start = -1

    speech_segments_count = len(speech_segment_durations)
    mean_speech_seg_dur = (
        round(sum(speech_segment_durations) / float(speech_segments_count), 2)
        if speech_segments_count > 0
        else 0.0
    )
    longest_speech_sec = max(speech_segment_durations) if speech_segment_durations else 0.0
    if speech_segments_count > 1 and mean_speech_seg_dur > 0:
        seg_var = sum((d - mean_speech_seg_dur) ** 2 for d in speech_segment_durations) / float(speech_segments_count)
        speech_seg_cv = round(math.sqrt(max(0.0, seg_var)) / mean_speech_seg_dur, 2)
    else:
        speech_seg_cv = 0.0

    continuity_ratio = (
        round(min(1.0, longest_speech_sec / max(0.01, active_speech_sec)), 2)
        if active_speech_sec > 0
        else 0.0
    )

    # Smoothed 5-frame RMS envelope for acoustic syllable-nuclei peak counting
    smooth_rms = [0.0] * num_frames
    for i in range(num_frames):
        lo = max(0, i - 2)
        hi = min(num_frames, i + 3)
        smooth_rms[i] = sum(frame_rms[lo:hi]) / float(hi - lo)

    peak_min_amp = max(speech_thresh * 1.15, max_rms * 0.10)
    syllable_peaks = 0
    last_peak_frame = -12
    for i in range(1, num_frames - 1):
        if (
            smoothed_state[i] > 0
            and smooth_rms[i] >= peak_min_amp
            and smooth_rms[i] >= smooth_rms[i - 1]
            and smooth_rms[i] > smooth_rms[i + 1]
            and (i - last_peak_frame) >= 11  # >= 110ms spacing
        ):
            syllable_peaks += 1
            last_peak_frame = i

    est_syllable_rate = (
        round(syllable_peaks / active_speech_sec, 2) if active_speech_sec >= 0.5 else 0.0
    )

    # Pause metrics
    pause_count = len(natural_pause_durations)
    total_pause_sec = round(sum(natural_pause_durations), 2)
    mean_pause_sec = round(total_pause_sec / float(pause_count), 2) if pause_count > 0 else 0.0
    max_pause_sec = max(natural_pause_durations) if natural_pause_durations else 0.0
    pause_freq_per_min = (
        round(pause_count / (total_duration_sec / 60.0), 1) if total_duration_sec >= 1.0 else 0.0
    )

    # Objective, factual speech timing observations (never diagnostic, never transcript-dependent)
    timing_observations: List[str] = []
    if insufficient_evidence:
        timing_observations.append(
            f"Active speech ({active_speech_sec:.1f}s) or SNR ({snr_db:.1f} dB) was below threshold for full speech timing assessment."
        )
    else:
        timing_observations.append(
            f"Active speech comprised {speech_ratio_pct:.1f}% ({active_speech_sec:.1f}s) of the {total_duration_sec:.1f}s recording across {speech_segments_count} speech segment(s)."
        )
        if pause_count > 0:
            timing_observations.append(
                f"Detected {pause_count} natural phrasing pause(s) averaging {mean_pause_sec:.2f}s ({pause_freq_per_min:.1f} pauses/min)."
            )
        else:
            timing_observations.append(
                f"No intra-phrase natural pauses >= 0.35s detected; longest continuous speech segment lasted {longest_speech_sec:.2f}s."
            )
        if est_syllable_rate > 0:
            timing_observations.append(
                f"Acoustic intensity envelope indicated ~{syllable_peaks} vocal pulse/syllable nuclei (~{est_syllable_rate:.1f} pulses/sec during active speech)."
            )

    # Aggregate multi-label counts (no transcript-derived word_repetition or interjection here)
    counts: Dict[str, int] = dict(empty_counts)
    for ev in stuttering_events:
        et = ev["event_type"]
        if et in counts:
            counts[et] += 1
    for ev in non_stuttering_events:
        et = ev["event_type"]
        if et in counts:
            counts[et] += 1

    spectral_features: Dict[str, Any] = {
        "rms_energy_mean": round(rms_mean, 5),
        "rms_energy_std": round(rms_std, 5),
        "rms_energy_peak": round(max_rms, 5),
        "zcr_mean": round(zcr_mean, 4),
        "zcr_std": round(zcr_std, 4),
        "spectral_flux_mean": round(flux_mean, 5),
        "snr_db": round(snr_db, 1),
        "voiced_ratio_percent": voiced_ratio_pct,
        "energy_stability_percent": energy_stability_pct,
        "clipped_frames": clipped_frames,
    }
    optional_librosa_spec = _extract_optional_librosa_spectral(samples, sr)
    if optional_librosa_spec:
        spectral_features.update(optional_librosa_spec)

    return {
        "processing_status": "insufficient_evidence" if insufficient_evidence else "completed",
        "pipeline_mode": "direct_audio",
        "transcript_required": False,
        "model_version": LOADED_MODEL_VERSION,
        "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
        "timestamps_supported": True,
        "timestamp_granularity": "acoustic_frame_10ms",
        "audio_duration_sec": round(total_duration_sec, 2),
        "confidence_available": False,
        "confidence_score": None,
        "confidence_note": (
            "Overall calibrated model confidence is unavailable without a calibrated neural checkpoint; "
            "acoustic signal indicators and any uncalibrated 3-second ML window scores are reported separately."
        ),
        "insufficient_evidence_reason": (
            "Active speech duration or Signal-to-Noise Ratio is below minimum threshold for reliable assessment."
            if insufficient_evidence
            else None
        ),
        "audio_quality_warnings": warnings,
        "stuttering_events": stuttering_events,
        "non_stuttering_events": non_stuttering_events,
        "detected_acoustic_patterns": stuttering_events,
        "counts": counts,
        "pause_metrics": {
            "pause_count": pause_count,
            "total_pause_duration_sec": total_pause_sec,
            "mean_pause_duration_sec": mean_pause_sec,
            "max_pause_duration_sec": max_pause_sec,
            "pause_frequency_per_min": pause_freq_per_min,
        },
        "speech_timing": {
            "active_speech_duration_sec": round(active_speech_sec, 2),
            "silent_duration_sec": round(silent_sec, 2),
            "speech_ratio_percent": speech_ratio_pct,
            "speech_segments_count": speech_segments_count,
            "mean_speech_segment_duration_sec": mean_speech_seg_dur,
            "longest_continuous_speech_sec": round(longest_speech_sec, 2),
            "speech_continuity_ratio": continuity_ratio,
            "speech_segment_duration_cv": speech_seg_cv,
            "acoustic_syllable_nuclei_count": syllable_peaks,
            "estimated_syllable_rate_per_sec": est_syllable_rate,
        },
        "speech_timing_observations": timing_observations,
        "spectral_features": spectral_features,
        "acoustic_metrics": {
            "total_duration_sec": round(total_duration_sec, 2),
            "active_speech_duration_sec": round(active_speech_sec, 2),
            "silent_duration_sec": round(silent_sec, 2),
            "voiced_duration_sec": round(voiced_sec, 2),
            "unvoiced_duration_sec": round(unvoiced_sec, 2),
            "snr_db": round(snr_db, 1),
            "voiced_ratio_percent": voiced_ratio_pct,
            "clipped_frames": clipped_frames,
        },
    }


def _build_model_prediction_summary(experimental_res: Dict[str, Any]) -> Dict[str, Any]:
    """
    Summarizes the compatible audio-only ML model prediction (`speakease_stuttering_model.joblib`)
    honestly: never fabricates predictions or calibrated confidence when unavailable or uncalibrated.
    """
    status = experimental_res.get("status", "unavailable")
    if status == "success":
        windows = experimental_res.get("windows") or []
        predicted_labels_set = set()
        max_scores: Dict[str, float] = {}
        for win in windows:
            for ev in win.get("events", []):
                label = ev.get("event")
                score = float(ev.get("model_score", 0.0))
                if label:
                    if label not in max_scores or score > max_scores[label]:
                        max_scores[label] = score
                    if ev.get("predicted"):
                        predicted_labels_set.add(label)

        return {
            "supported": True,
            "status": "completed",
            "model_name": experimental_res.get("model_name"),
            "model_type": experimental_res.get("model_type"),
            "requires_transcript": False,
            "calibrated_confidence_available": False,
            "confidence_score": None,
            "processed_windows": experimental_res.get("processed_windows", len(windows)),
            "predicted_labels": sorted(predicted_labels_set),
            "max_model_scores": max_scores,
            "window_predictions": windows,
            "note": experimental_res.get("score_note"),
        }

    return {
        "supported": False,
        "status": status,
        "model_name": experimental_res.get("model_name"),
        "model_type": experimental_res.get("model_type"),
        "requires_transcript": False,
        "calibrated_confidence_available": False,
        "confidence_score": None,
        "predicted_labels": [],
        "max_model_scores": {},
        "window_predictions": [],
        "reason": experimental_res.get("reason") or experimental_res.get("error") or "Model unavailable in current runtime.",
        "note": experimental_res.get("score_note"),
    }


def process_audio_bytes_request(audio_bytes: bytes) -> Tuple[int, Dict[str, Any]]:
    """
    Runs the complete direct-audio processing pipeline on raw audio bytes
    (no transcript or speech-to-text conversion).
    """
    if not audio_bytes or len(audio_bytes) < 64:
        return 400, {
            "processing_status": "error",
            "pipeline_mode": "direct_audio",
            "error": "Missing or truncated audio payload (< 64 bytes).",
        }

    samples, err_msg = decode_audio_to_16khz_pcm(audio_bytes)
    if samples is None:
        return 422, {
            "processing_status": "error",
            "pipeline_mode": "direct_audio",
            "error": err_msg or "Failed to decode audio recording.",
        }

    result = analyze_16khz_pcm_signal(samples=samples)

    # Run compatible 936-feature Scikit-learn audio model (never requires transcript)
    experimental_res = run_experimental_sklearn_prediction(
        audio_bytes=audio_bytes,
        decoded_16k_samples=samples,
    )
    result["experimental_model"] = experimental_res
    result["model_prediction"] = _build_model_prediction_summary(experimental_res)
    return 200, result


def process_analyze_request_payload(payload: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
    """
    Processes a JSON payload containing base64 `audio_base64`.
    Any legacy `transcript` fields are ignored in direct-audio mode.
    """
    b64_audio = payload.get("audio_base64", "")
    if not b64_audio:
        return 400, {
            "processing_status": "error",
            "pipeline_mode": "direct_audio",
            "error": "Missing 'audio_base64' in request payload.",
        }

    try:
        audio_bytes = base64.b64decode(b64_audio, validate=True)
    except Exception as exc:
        return 400, {
            "processing_status": "error",
            "pipeline_mode": "direct_audio",
            "error": f"Invalid base64 audio encoding: {exc}",
        }

    return process_audio_bytes_request(audio_bytes)


# Optional FastAPI Binding (when fastapi is installed in the Python environment)
try:
    from fastapi import FastAPI, File, HTTPException, Header, Request, UploadFile
    from fastapi.responses import JSONResponse

    app = FastAPI(
        title="SpeakEase Direct Audio Analysis API",
        version="2.2.0",
    )

    @app.on_event("startup")
    def on_startup() -> None:
        try_load_neural_checkpoint()

    @app.get("/health")
    def health_check() -> Dict[str, Any]:
        return {
            "status": "ok",
            "pipeline_mode": "direct_audio",
            "transcript_required": False,
            "model_version": LOADED_MODEL_VERSION,
            "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
            "torch_available": TORCH_AVAILABLE,
            "experimental_model": get_experimental_model_status(),
        }

    @app.post("/analyze-audio")
    async def analyze_audio_endpoint(
        request: Request,
        authorization: Optional[str] = Header(default=None),
        x_service_token: Optional[str] = Header(default=None),
    ) -> JSONResponse:
        expected_secret = os.getenv("ML_SERVICE_SECRET")
        if expected_secret:
            if not x_service_token or not hmac.compare_digest(x_service_token, expected_secret):
                raise HTTPException(status_code=401, detail="Unauthorized: Invalid or missing X-Service-Token")
        elif not authorization and not x_service_token:
            raise HTTPException(status_code=401, detail="Unauthorized: Missing Bearer token or X-Service-Token")

        content_type = (request.headers.get("content-type") or "").lower()
        if "multipart/form-data" in content_type:
            form = await request.form()
            upload = form.get("audio") or form.get("file")
            if upload is None or not hasattr(upload, "read"):
                return JSONResponse(
                    status_code=400,
                    content={
                        "processing_status": "error",
                        "pipeline_mode": "direct_audio",
                        "error": "Missing 'audio' or 'file' field in multipart form upload.",
                    },
                )
            audio_bytes = await upload.read()
            status_code, response_dict = process_audio_bytes_request(audio_bytes)
            return JSONResponse(status_code=status_code, content=response_dict)

        try:
            body = await request.json()
        except Exception as exc:
            return JSONResponse(
                status_code=400,
                content={
                    "processing_status": "error",
                    "pipeline_mode": "direct_audio",
                    "error": f"Invalid JSON request body: {exc}",
                },
            )

        status_code, response_dict = process_analyze_request_payload(body)
        return JSONResponse(status_code=status_code, content=response_dict)

    @app.post("/predict")
    async def predict_experimental_endpoint(
        file: UploadFile = File(...),
        x_api_key: Optional[str] = Header(default=None),
    ) -> JSONResponse:
        expected_key = os.getenv("SPEAKEASE_API_KEY")
        if expected_key and (not x_api_key or not hmac.compare_digest(x_api_key, expected_key)):
            raise HTTPException(status_code=401, detail="Unauthorized")

        content = await file.read()
        await file.close()
        if not content:
            raise HTTPException(status_code=400, detail="Empty upload")

        exp_res = run_experimental_sklearn_prediction(audio_bytes=content)
        if exp_res.get("status") == "error":
            raise HTTPException(status_code=422, detail=exp_res.get("error", "Audio analysis failed"))
        return JSONResponse(status_code=200, content=exp_res)

except ImportError:
    app = None


class StdlibInferenceHandler(BaseHTTPRequestHandler):
    """
    Lightweight standard-library HTTP handler for `GET /health` and `POST /analyze-audio`
    when running in environments where `fastapi`/`uvicorn` are not installed.
    """

    def log_message(self, format: str, *args: Any) -> None:
        return  # Keep stdout clean

    def _send_json(self, status_code: int, data: Dict[str, Any]) -> None:
        raw = json.dumps(data).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path.startswith("/health"):
            self._send_json(
                200,
                {
                    "status": "ok",
                    "pipeline_mode": "direct_audio",
                    "transcript_required": False,
                    "model_version": LOADED_MODEL_VERSION,
                    "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
                    "torch_available": TORCH_AVAILABLE,
                    "experimental_model": get_experimental_model_status(),
                },
            )
        else:
            self._send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:
        if not self.path.startswith("/analyze-audio"):
            self._send_json(404, {"error": "Endpoint not found"})
            return

        expected_secret = os.getenv("ML_SERVICE_SECRET")
        service_token = self.headers.get("X-Service-Token")
        auth_header = self.headers.get("Authorization") or service_token
        if expected_secret:
            if not service_token or not hmac.compare_digest(service_token, expected_secret):
                self._send_json(
                    401,
                    {
                        "processing_status": "error",
                        "pipeline_mode": "direct_audio",
                        "error": "Unauthorized: Invalid or missing X-Service-Token.",
                    },
                )
                return
        elif not auth_header:
            self._send_json(
                401,
                {
                    "processing_status": "error",
                    "pipeline_mode": "direct_audio",
                    "error": "Unauthorized: Missing Authorization or X-Service-Token header.",
                },
            )
            return

        content_len = int(self.headers.get("Content-Length", "0") or "0")
        max_body_bytes = 35 * 1024 * 1024
        if content_len <= 0 or content_len > max_body_bytes:
            self._send_json(
                413 if content_len > max_body_bytes else 400,
                {
                    "processing_status": "error",
                    "pipeline_mode": "direct_audio",
                    "error": "Request body too large" if content_len > max_body_bytes else "Empty request body",
                },
            )
            return

        try:
            body_bytes = self.rfile.read(content_len)
            payload = json.loads(body_bytes.decode("utf-8"))
        except Exception as exc:
            self._send_json(
                400,
                {
                    "processing_status": "error",
                    "pipeline_mode": "direct_audio",
                    "error": f"Invalid JSON payload: {exc}",
                },
            )
            return

        status_code, response_dict = process_analyze_request_payload(payload)
        self._send_json(status_code, response_dict)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SpeakEase Direct Audio Analysis Service")
    parser.add_argument("--cli-stdin", action="store_true", help="Read JSON request from stdin and write JSON to stdout")
    parser.add_argument("--serve", action="store_true", help="Run HTTP inference server on --port")
    parser.add_argument("--port", type=int, default=8001, help="Port for HTTP server")
    args = parser.parse_args()

    try_load_neural_checkpoint()

    if args.cli_stdin:
        try:
            raw_in = sys.stdin.read()
            req_data = json.loads(raw_in) if raw_in.strip() else {}
            code, res_data = process_analyze_request_payload(req_data)
            res_data["http_status"] = code
            sys.stdout.write(json.dumps(res_data))
            sys.exit(0 if code == 200 else 1)
        except Exception as e:
            sys.stdout.write(
                json.dumps(
                    {
                        "processing_status": "error",
                        "pipeline_mode": "direct_audio",
                        "http_status": 500,
                        "error": f"Python ML service exception: {str(e)}",
                    }
                )
            )
            sys.exit(1)
    elif args.serve:
        server = HTTPServer(("127.0.0.1", args.port), StdlibInferenceHandler)
        print(f"[ml_service] Listening on http://127.0.0.1:{args.port} (model={LOADED_MODEL_VERSION})", flush=True)
        server.serve_forever()
    else:
        print(
            json.dumps(
                {
                    "service": "SpeakEase Direct Audio ML Service",
                    "pipeline_mode": "direct_audio",
                    "transcript_required": False,
                    "model_version": LOADED_MODEL_VERSION,
                    "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
                    "torch_available": TORCH_AVAILABLE,
                    "experimental_model": get_experimental_model_status(),
                },
                indent=2,
            )
        )
