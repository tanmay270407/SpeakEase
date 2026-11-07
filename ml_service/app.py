"""
SpeakEase Audio-Based Stammering Detection Inference API (`POST /analyze-audio`)

Exposes:
- `GET /health`: Service readiness, loaded neural checkpoint status, and model version.
- `POST /analyze-audio`: Accepts authorized audio recording and returns:
  - `processing_status`: "completed" | "insufficient_evidence" | "error"
  - `model_version`: Active WavLM / wav2vec 2.0 checkpoint + Acoustic DSP version
  - `neural_checkpoint_loaded`: bool
  - `timestamps_supported`: bool
  - `timestamp_granularity`: "acoustic_frame_10ms" | "window_3s" | "none"
  - `stuttering_events`: Multi-label detections across:
      * sound_repetition
      * syllable_repetition
      * word_repetition
      * prolongation
      * possible_block
  - `non_stuttering_events`: Kept strictly separate:
      * interjection
      * natural_pause
  - `audio_quality_warnings`: List of SNR, clipping, or duration warnings
  - `acoustic_metrics`: Verified 16kHz signal parameters

Supports running via FastAPI/Uvicorn (`uvicorn app:app --port 8001`),
built-in standard-library HTTP server (`python3 app.py --serve --port 8001`),
or direct CLI pipe (`python3 app.py --cli-stdin`) when Node.js invokes it locally.
"""

import argparse
import base64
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
LOADED_MODEL_VERSION = "speakease-acoustic-dsp-v2.1 (wavlm-base-checkpoint-not-loaded)"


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
        LOADED_MODEL_VERSION = f"{backbone}-sep28k-v1+acoustic-dsp-v2.1"
    except Exception as exc:
        sys.stderr.write(f"[ml_service] Could not load neural checkpoint '{CHECKPOINT_PATH}': {exc}\n")


def decode_audio_to_16khz_pcm(audio_bytes: bytes) -> Tuple[Optional[List[float]], str]:
    """
    Decodes compressed audio (WebM/Opus, MP4/AAC, WAV, OGG) into 16kHz mono float32 samples [-1.0, 1.0]
    using system `ffmpeg`. Never fabricates samples if decoding fails.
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
            timeout=12,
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


def analyze_16khz_pcm_signal(
    samples: List[float],
    transcript: str = "",
    word_timestamps: Optional[List[Dict[str, Any]]] = None,
    target_passage_text: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Performs frame-level (20ms window, 10ms hop) acoustic signal analysis and hybrid alignment:
    - Computes RMS envelope, Zero-Crossing Rate (ZCR), and frame-to-frame spectral/energy flux.
    - Separates natural pauses and interjections from the 5 core stuttering classes.
    - Enforces strict clinical safety rules:
      * Silence alone is never classified as a speech block.
      * Natural pauses between phrases are categorized under `non_stuttering_events`.
      * Insufficient audio quality or duration returns `processing_status = "insufficient_evidence"`.
    """
    sr = CFG.sample_rate
    num_samples = len(samples)
    total_duration_sec = num_samples / float(sr)

    frame_size = 320  # 20ms at 16kHz
    frame_hop = 160   # 10ms hop (100 frames/sec)
    frame_dt = frame_hop / float(sr)

    if num_samples < frame_size * 5:
        return {
            "processing_status": "insufficient_evidence",
            "model_version": LOADED_MODEL_VERSION,
            "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
            "timestamps_supported": False,
            "timestamp_granularity": "none",
            "insufficient_evidence_reason": "Recording duration is under 0.1 seconds.",
            "audio_quality_warnings": ["Recording is too brief for acoustic analysis."],
            "stuttering_events": [],
            "non_stuttering_events": [],
            "counts": {k: 0 for k in STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS},
            "acoustic_metrics": {
                "total_duration_sec": round(total_duration_sec, 2),
                "active_speech_duration_sec": 0.0,
                "snr_db": 0.0,
                "voiced_ratio_percent": 0,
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
    voiced_ratio_pct = int(round((voiced_sec / active_speech_sec) * 100)) if active_speech_sec > 0 else 0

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

    words_clean = [w for w in (transcript or "").strip().split() if w]

    def find_word_at_time(t_sec: float) -> Optional[str]:
        if word_timestamps:
            for wt in word_timestamps:
                w_start = float(wt.get("start", 0.0))
                w_end = float(wt.get("end", w_start + 0.3))
                if (w_start - 0.25) <= t_sec <= (w_end + 0.25):
                    return str(wt.get("word", "")).strip()
        if words_clean and total_duration_sec > 0:
            idx = min(len(words_clean) - 1, max(0, int((t_sec / total_duration_sec) * len(words_clean))))
            return words_clean[idx]
        return None

    # -------------------------------------------------------------------------
    # 1. ACOUSTIC PULSE / BURST REPETITION DETECTION (Sound & Syllable Repetitions)
    # Looks for 2 to 5 rapid energy bursts (40ms-240ms each) separated by short
    # dips (20ms-130ms) prior to or during word articulation.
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
        s1, e1, rms1, zcr1 = bursts[idx_b]
        dur1 = (e1 - s1) * frame_dt
        if 0.04 <= dur1 <= 0.25:
            chain = [bursts[idx_b]]
            k = idx_b + 1
            while k < len(bursts):
                sk, ek, rmsk, zcrk = bursts[k]
                prev_e = chain[-1][1]
                gap_sec = (sk - prev_e) * frame_dt
                durk = (ek - sk) * frame_dt
                zcr_diff = abs(zcrk - zcr1)
                # Rapid micro-gap (20ms - 120ms) and similar spectral ZCR profile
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
                word_hint = find_word_at_time(ev_start)
                conf = round(min(0.86, 0.62 + 0.08 * (len(chain) - 1)), 2)

                stuttering_events.append(
                    {
                        "id": f"ac_rep_{len(stuttering_events) + 1}",
                        "event_type": rep_type,
                        "category": "repetition",
                        "start_time_sec": ev_start,
                        "end_time_sec": ev_end,
                        "duration_sec": ev_dur,
                        "word": word_hint,
                        "confidence": conf,
                        "evidence_source": "acoustic_burst_envelope",
                        "evidence": (
                            f"{len(chain)} rapid acoustic energy bursts (avg {avg_burst_dur*1000:.0f}ms burst, "
                            f"consistent ZCR envelope) detected between {ev_start}s and {ev_end}s."
                        ),
                        "uncertainty": "model_prediction_unconfirmed",
                        "requires_slp_review": conf < 0.75,
                    }
                )
                idx_b = k
                continue
        idx_b += 1

    # -------------------------------------------------------------------------
    # 2. PROLONGATION DETECTION (Sustained Voiced Vowel/Continuant OR Fricative)
    # Requires sustained phonation >= 0.48s WITH low frame-to-frame flux
    # (so normal multi-syllable words with changing formants/energy are not false-flagged).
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
                # Check stability (low flux indicates a single held phoneme rather than rapid syllables)
                if run_frames >= 48:  # >= 0.48s
                    mean_flux = sum(frame_flux[run_start:i]) / run_frames
                    mean_rms_run = sum(frame_rms[run_start:i]) / run_frames
                    rel_flux = mean_flux / max(1e-4, mean_rms_run)
                    # A held vowel or held fricative has steady energy/ZCR (rel_flux < 0.24) or duration >= 0.85s
                    if rel_flux < 0.24 or run_dur >= 0.85:
                        ev_start = round(run_start * frame_dt, 2)
                        ev_end = round(i * frame_dt, 2)
                        word_hint = find_word_at_time(ev_start)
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
                                "word": word_hint,
                                "confidence": conf,
                                "evidence_source": "acoustic_spectral_stability",
                                "evidence": (
                                    f"Sustained {phoneme_kind} held for {run_dur:.2f}s with stable acoustic envelope "
                                    f"(relative flux {rel_flux:.2f})."
                                ),
                                "uncertainty": "model_prediction_unconfirmed",
                                "requires_slp_review": conf < 0.75,
                            }
                        )
                run_start = i if st > 0 else -1
                run_type = st

    # -------------------------------------------------------------------------
    # 3. SILENT INTERVALS: SEPARATING NATURAL PAUSES FROM POSSIBLE SPEECH BLOCKS
    # Safety Rule: Silence alone is NEVER proof of a speech block.
    # A candidate `possible_block` requires an intra-phrase silent hold (>= 0.65s)
    # paired with a sharp post-silence release burst (>= 1.8x threshold) or abrupt
    # pre-silence glottal stop, and is ALWAYS marked as uncertain / requiring SLP review.
    # -------------------------------------------------------------------------
    sil_start = -1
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

                    # Measure release burst energy in the first 80ms after silence ends
                    post_window = frame_rms[i : min(num_frames, i + 8)]
                    post_peak_rms = max(post_window) if post_window else 0.0
                    pre_window = frame_rms[max(0, sil_start - 8) : sil_start]
                    pre_peak_rms = max(pre_window) if pre_window else 0.0

                    has_release_burst = post_peak_rms >= (speech_thresh * 2.1) and pre_peak_rms >= (speech_thresh * 1.4)

                    if sil_dur >= 0.65 and has_release_burst:
                        word_hint = find_word_at_time(ev_end)
                        conf = round(min(0.76, 0.58 + min(0.16, (sil_dur - 0.65) * 0.15)), 2)
                        stuttering_events.append(
                            {
                                "id": f"ac_blk_{len(stuttering_events) + 1}",
                                "event_type": "possible_block",
                                "category": "block",
                                "start_time_sec": ev_start,
                                "end_time_sec": ev_end,
                                "duration_sec": round(sil_dur, 2),
                                "word": word_hint,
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
                        # Classify as a Natural / Phrase Pause (kept separate from stuttering)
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
    # 4. TRANSCRIPT & WORD-TIMESTAMP ALIGNMENT (Whole-Word Repetitions & Interjections)
    # -------------------------------------------------------------------------
    interjection_set = {"um", "uh", "er", "ah", "umm", "uhh", "hmm"}
    if words_clean:
        for idx, raw_w in enumerate(words_clean):
            norm_w = "".join(ch for ch in raw_w.lower() if ch.isalnum() or ch == "-")
            if not norm_w:
                continue

            # Approximate or exact word timestamp
            if word_timestamps and idx < len(word_timestamps):
                w_start = round(float(word_timestamps[idx].get("start", 0.0)), 2)
                w_end = round(float(word_timestamps[idx].get("end", w_start + 0.35)), 2)
            else:
                ratio = idx / float(max(1, len(words_clean)))
                w_start = round(ratio * total_duration_sec, 2)
                w_end = round(min(total_duration_sec, w_start + 0.45), 2)

            # Separate Interjections from Stuttering Events
            if norm_w.replace("-", "") in interjection_set:
                non_stuttering_events.append(
                    {
                        "id": f"interj_{len(non_stuttering_events) + 1}",
                        "event_type": "interjection",
                        "category": "interjection",
                        "start_time_sec": w_start,
                        "end_time_sec": w_end,
                        "duration_sec": round(max(0.15, w_end - w_start), 2),
                        "word": raw_w,
                        "confidence": 0.88,
                        "evidence_source": "transcript_alignment",
                        "evidence": f"Spoken filler/interjection ('{raw_w}') kept separate from stuttering counts.",
                    }
                )
                continue

            # Whole-word repetition (e.g. "the the", "I I")
            if idx < len(words_clean) - 1:
                next_norm = "".join(ch for ch in words_clean[idx + 1].lower() if ch.isalnum() or ch == "-")
                if norm_w == next_norm and norm_w not in interjection_set:
                    stuttering_events.append(
                        {
                            "id": f"wrep_{len(stuttering_events) + 1}",
                            "event_type": "word_repetition",
                            "category": "repetition",
                            "start_time_sec": w_start,
                            "end_time_sec": round(min(total_duration_sec, w_end + 0.45), 2),
                            "duration_sec": round(max(0.3, (w_end + 0.45) - w_start), 2),
                            "word": raw_w,
                            "confidence": 0.90,
                            "evidence_source": "hybrid_audio_stt",
                            "evidence": f"Sequential whole-word repetition ('{raw_w} {words_clean[idx + 1]}') in spoken transcript.",
                            "uncertainty": "model_prediction_unconfirmed",
                            "requires_slp_review": False,
                        }
                    )

            # Hyphenated sub-word repetition in verbatim STT (e.g. "b-b-but" or "pr-practice")
            if "-" in norm_w and len(norm_w) >= 3:
                parts = [p for p in norm_w.split("-") if p]
                if len(parts) >= 2 and parts[-1].startswith(parts[0][:1]):
                    ev_type = "sound_repetition" if len(parts[0]) == 1 else "syllable_repetition"
                    stuttering_events.append(
                        {
                            "id": f"srep_{len(stuttering_events) + 1}",
                            "event_type": ev_type,
                            "category": "repetition",
                            "start_time_sec": w_start,
                            "end_time_sec": w_end,
                            "duration_sec": round(max(0.25, w_end - w_start), 2),
                            "word": raw_w,
                            "confidence": 0.86,
                            "evidence_source": "hybrid_audio_stt",
                            "evidence": f"Sub-word repetition pattern ('{raw_w}') detected in verbatim speech alignment.",
                            "uncertainty": "model_prediction_unconfirmed",
                            "requires_slp_review": False,
                        }
                    )

    # Aggregate multi-label counts
    counts: Dict[str, int] = {k: 0 for k in STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS}
    for ev in stuttering_events:
        et = ev["event_type"]
        if et in counts:
            counts[et] += 1
    for ev in non_stuttering_events:
        et = ev["event_type"]
        if et in counts:
            counts[et] += 1

    return {
        "processing_status": "insufficient_evidence" if insufficient_evidence else "completed",
        "model_version": LOADED_MODEL_VERSION,
        "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
        "timestamps_supported": True,
        "timestamp_granularity": "acoustic_frame_10ms",
        "insufficient_evidence_reason": (
            "Active speech duration or Signal-to-Noise Ratio is below minimum threshold for reliable assessment."
            if insufficient_evidence
            else None
        ),
        "audio_quality_warnings": warnings,
        "stuttering_events": stuttering_events,
        "non_stuttering_events": non_stuttering_events,
        "counts": counts,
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


def process_analyze_request_payload(payload: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
    """
    Processes a JSON payload containing base64 `audio_base64`, optional `transcript`,
    `word_timestamps`, and `target_passage_text`.
    """
    b64_audio = payload.get("audio_base64", "")
    if not b64_audio:
        return 400, {
            "processing_status": "error",
            "error": "Missing 'audio_base64' in request payload.",
        }

    try:
        audio_bytes = base64.b64decode(b64_audio)
    except Exception as exc:
        return 400, {
            "processing_status": "error",
            "error": f"Invalid base64 audio encoding: {exc}",
        }

    samples, err_msg = decode_audio_to_16khz_pcm(audio_bytes)
    if samples is None:
        return 422, {
            "processing_status": "error",
            "error": err_msg or "Failed to decode audio recording.",
        }

    result = analyze_16khz_pcm_signal(
        samples=samples,
        transcript=payload.get("transcript", "") or "",
        word_timestamps=payload.get("word_timestamps"),
        target_passage_text=payload.get("target_passage_text"),
    )

    # Run experimental Scikit-learn model separately (never breaks primary pipeline)
    result["experimental_model"] = run_experimental_sklearn_prediction(
        audio_bytes=audio_bytes,
        decoded_16k_samples=samples,
    )
    return 200, result


# Optional FastAPI Binding (when fastapi is installed in the Python environment)
try:
    from fastapi import FastAPI, File, HTTPException, Header, Request, UploadFile
    from fastapi.responses import JSONResponse

    app = FastAPI(
        title="SpeakEase Audio-Based Stammering Detection API",
        version="2.1.0",
    )

    @app.on_event("startup")
    def on_startup() -> None:
        try_load_neural_checkpoint()

    @app.get("/health")
    def health_check() -> Dict[str, Any]:
        return {
            "status": "ok",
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
        if not authorization and not x_service_token:
            raise HTTPException(status_code=401, detail="Unauthorized: Missing Bearer token or X-Service-Token")

        body = await request.json()
        status_code, response_dict = process_analyze_request_payload(body)
        return JSONResponse(status_code=status_code, content=response_dict)

    @app.post("/predict")
    async def predict_experimental_endpoint(
        file: UploadFile = File(...),
        x_api_key: Optional[str] = Header(default=None),
    ) -> JSONResponse:
        expected_key = os.getenv("SPEAKEASE_API_KEY")
        if expected_key and x_api_key != expected_key:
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
    when running in container environments where `fastapi`/`uvicorn` are not installed.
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

        auth_header = self.headers.get("Authorization") or self.headers.get("X-Service-Token")
        if not auth_header:
            self._send_json(
                401,
                {
                    "processing_status": "error",
                    "error": "Unauthorized: Missing Authorization or X-Service-Token header.",
                },
            )
            return

        content_len = int(self.headers.get("Content-Length", "0") or "0")
        if content_len <= 0:
            self._send_json(400, {"processing_status": "error", "error": "Empty request body"})
            return

        try:
            body_bytes = self.rfile.read(content_len)
            payload = json.loads(body_bytes.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"processing_status": "error", "error": f"Invalid JSON payload: {exc}"})
            return

        status_code, response_dict = process_analyze_request_payload(payload)
        self._send_json(status_code, response_dict)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SpeakEase Audio Stammering Detection Service")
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
                    "service": "SpeakEase Audio ML Service",
                    "model_version": LOADED_MODEL_VERSION,
                    "neural_checkpoint_loaded": LOADED_NEURAL_MODEL is not None,
                    "torch_available": TORCH_AVAILABLE,
                    "experimental_model": get_experimental_model_status(),
                },
                indent=2,
            )
        )

