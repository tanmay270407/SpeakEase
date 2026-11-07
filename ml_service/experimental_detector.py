"""
SpeakEase Experimental Speech Event Detector (Scikit-Learn 936-Feature Model)

Preserves the exact preprocessing, 936-feature extraction (576 rich acoustic + 360 temporal),
non-overlapping 3-second windowing, and 5-label prediction logic from `speakease_inference_api.zip`.

All outputs are strictly marked `experimental: True` and `diagnostic: False`.
Missing dependencies or model files are caught cleanly so the primary pipeline never breaks.
"""

import io
import json
import os
import subprocess
import sys
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import EXPERIMENTAL_LABELS

SAMPLE_RATE = 16000
CLIP_SAMPLES = SAMPLE_RATE * 3
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_DURATION_SECONDS = 120

LABELS: List[str] = list(EXPERIMENTAL_LABELS)

_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MODEL_PATH = os.path.join(_BASE_DIR, "speakease_stuttering_model.joblib")
DEFAULT_CONFIG_PATH = os.path.join(_BASE_DIR, "model_config.json")

try:
    import numpy as np
    import librosa
    import joblib
    import sklearn  # noqa: F401

    SKLEARN_EXPERIMENTAL_DEPS_AVAILABLE = True
    SKLEARN_IMPORT_ERROR: Optional[str] = None
except ImportError as exc:
    np = None  # type: ignore
    librosa = None  # type: ignore
    joblib = None  # type: ignore
    SKLEARN_EXPERIMENTAL_DEPS_AVAILABLE = False
    SKLEARN_IMPORT_ERROR = str(exc)

_LOADED_EXPERIMENTAL_MODEL: Any = None
_LOADED_EXPERIMENTAL_CONFIG: Optional[Dict[str, Any]] = None
_MODEL_LOAD_ERROR: Optional[str] = None


def load_experimental_model_config(config_path: Optional[str] = None) -> Dict[str, Any]:
    global _LOADED_EXPERIMENTAL_CONFIG
    if _LOADED_EXPERIMENTAL_CONFIG is not None:
        return _LOADED_EXPERIMENTAL_CONFIG

    resolved_path = config_path or DEFAULT_CONFIG_PATH
    if os.path.isfile(resolved_path):
        try:
            with open(resolved_path, "r", encoding="utf-8") as f:
                _LOADED_EXPERIMENTAL_CONFIG = json.load(f)
                return _LOADED_EXPERIMENTAL_CONFIG
        except Exception:
            pass

    _LOADED_EXPERIMENTAL_CONFIG = {
        "model_name": "SpeakEase Experimental Speech Event Detector",
        "feature_count": 936,
        "rich_feature_count": 576,
        "temporal_feature_count": 360,
        "sample_rate": SAMPLE_RATE,
        "clip_duration_seconds": 3,
        "label_columns": LABELS,
        "model_type": "StandardScaler + MultiOutputClassifier(LogisticRegression)",
    }
    return _LOADED_EXPERIMENTAL_CONFIG


def try_load_experimental_sklearn_model(model_path: Optional[str] = None) -> Any:
    """
    Lazily loads `speakease_stuttering_model.joblib` if dependencies and file exist.
    Never raises an unhandled exception if loading fails.
    """
    global _LOADED_EXPERIMENTAL_MODEL, _MODEL_LOAD_ERROR

    if _LOADED_EXPERIMENTAL_MODEL is not None:
        return _LOADED_EXPERIMENTAL_MODEL

    if not SKLEARN_EXPERIMENTAL_DEPS_AVAILABLE:
        _MODEL_LOAD_ERROR = (
            f"Required Python packages for experimental Scikit-learn model are not installed ({SKLEARN_IMPORT_ERROR})."
        )
        return None

    resolved_model_path = model_path or os.getenv("MODEL_PATH", DEFAULT_MODEL_PATH)
    if not os.path.isfile(resolved_model_path):
        _MODEL_LOAD_ERROR = f"Experimental model file not found at '{resolved_model_path}'."
        return None

    try:
        _LOADED_EXPERIMENTAL_MODEL = joblib.load(resolved_model_path)
        _MODEL_LOAD_ERROR = None
        return _LOADED_EXPERIMENTAL_MODEL
    except Exception as exc:
        _MODEL_LOAD_ERROR = f"Failed to load '{resolved_model_path}': {exc}"
        return None


def get_experimental_model_status() -> Dict[str, Any]:
    cfg = load_experimental_model_config()
    model = try_load_experimental_sklearn_model()
    return {
        "loaded": model is not None,
        "dependencies_available": SKLEARN_EXPERIMENTAL_DEPS_AVAILABLE,
        "model_name": cfg.get("model_name", "SpeakEase Experimental Speech Event Detector"),
        "model_type": cfg.get("model_type", "StandardScaler + MultiOutputClassifier(LogisticRegression)"),
        "expected_features": cfg.get("feature_count", 936),
        "labels": cfg.get("label_columns", LABELS),
        "error": _MODEL_LOAD_ERROR,
    }


# ============================================================================
# EXACT FEATURE EXTRACTION & PREPROCESSING FROM speakease_inference_api.zip
# ============================================================================

def extract_rich_features(audio: Any, sr: int):
    mfcc = librosa.feature.mfcc(
        y=audio, sr=sr, n_mfcc=40
    )
    mel = librosa.feature.melspectrogram(
        y=audio, sr=sr, n_mels=64
    )
    mel_db = librosa.power_to_db(mel)
    delta = librosa.feature.delta(mfcc)

    output = []
    for feature in [mfcc, mel_db, delta]:
        output.extend(np.mean(feature, axis=1))
        output.extend(np.std(feature, axis=1))
        output.extend(np.percentile(feature, 25, axis=1))
        output.extend(np.percentile(feature, 75, axis=1))

    return np.array(output, dtype=np.float32)


def extract_temporal_features(audio: Any, sr: int = 16000):
    features = []

    rms = librosa.feature.rms(
        y=audio,
        frame_length=1024,
        hop_length=256
    )
    zcr = librosa.feature.zero_crossing_rate(
        audio,
        frame_length=1024,
        hop_length=256
    )
    mfcc = librosa.feature.mfcc(
        y=audio,
        sr=sr,
        n_mfcc=20,
        n_fft=1024,
        hop_length=256
    )
    centroid = librosa.feature.spectral_centroid(
        y=audio,
        sr=sr,
        n_fft=1024,
        hop_length=256
    )
    bandwidth = librosa.feature.spectral_bandwidth(
        y=audio,
        sr=sr,
        n_fft=1024,
        hop_length=256
    )
    rolloff = librosa.feature.spectral_rolloff(
        y=audio,
        sr=sr,
        n_fft=1024,
        hop_length=256
    )
    delta = librosa.feature.delta(mfcc)

    for feature in [
        rms, zcr, mfcc, centroid, bandwidth, rolloff, delta
    ]:
        features.append(feature)

    return np.vstack(features).T.astype(np.float32)


def extract_combined_features(audio: Any):
    rich = extract_rich_features(audio, SAMPLE_RATE)
    temporal_sequence = extract_temporal_features(
        audio, SAMPLE_RATE
    )

    temporal_360 = []
    for segment in np.array_split(temporal_sequence, 4):
        temporal_360.extend(np.mean(segment, axis=0))
        temporal_360.extend(np.std(segment, axis=0))

    combined = np.concatenate([
        rich,
        np.asarray(temporal_360, dtype=np.float32)
    ]).astype(np.float32)

    if combined.shape != (936,):
        raise ValueError(
            f"Expected 936 features, received {combined.shape}"
        )

    if not np.isfinite(combined).all():
        raise ValueError("Feature extraction produced invalid values")

    return combined


def convert_audio_to_mono_16k(audio_bytes: bytes):
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        "-i", "pipe:0",
        "-f", "wav",
        "-ac", "1",
        "-ar", str(SAMPLE_RATE),
        "pipe:1"
    ]

    result = subprocess.run(
        command,
        input=audio_bytes,
        capture_output=True,
        timeout=30
    )

    if result.returncode != 0:
        raise ValueError("Could not decode the uploaded audio")

    audio, sr = librosa.load(
        io.BytesIO(result.stdout),
        sr=SAMPLE_RATE,
        mono=True
    )

    if len(audio) == 0:
        raise ValueError("The uploaded audio is empty")

    if len(audio) / sr > MAX_DURATION_SECONDS:
        raise ValueError("Maximum recording duration is 120 seconds")

    return audio


def run_experimental_sklearn_prediction(
    audio_bytes: Optional[bytes] = None,
    decoded_16k_samples: Optional[List[float]] = None,
) -> Dict[str, Any]:
    """
    Runs the experimental Scikit-learn model over non-overlapping 3-second windows.
    - Uses `convert_audio_to_mono_16k(audio_bytes)` when `audio_bytes` is provided,
      or `np.asarray(decoded_16k_samples, dtype=np.float32)` when already decoded to 16kHz mono PCM.
    - Never raises unhandled exceptions: returns a structured status dictionary if unavailable or on error.
    """
    cfg = load_experimental_model_config()
    model = try_load_experimental_sklearn_model()

    if model is None or not SKLEARN_EXPERIMENTAL_DEPS_AVAILABLE:
        return {
            "status": "unavailable",
            "experimental": True,
            "diagnostic": False,
            "model_name": cfg.get("model_name", "SpeakEase Experimental Speech Event Detector"),
            "model_type": cfg.get("model_type", "StandardScaler + MultiOutputClassifier(LogisticRegression)"),
            "expected_features": cfg.get("feature_count", 936),
            "labels": LABELS,
            "reason": _MODEL_LOAD_ERROR or "Experimental Scikit-learn model or dependencies are not available.",
            "score_note": (
                "Model scores are uncalibrated and must not be "
                "interpreted as clinical confidence or diagnosis."
            ),
            "windows": [],
        }

    try:
        if audio_bytes is not None and len(audio_bytes) > MAX_UPLOAD_BYTES:
            raise ValueError("File too large")

        if decoded_16k_samples is not None and len(decoded_16k_samples) > 0:
            audio = np.asarray(decoded_16k_samples, dtype=np.float32)
            if len(audio) / SAMPLE_RATE > MAX_DURATION_SECONDS:
                raise ValueError("Maximum recording duration is 120 seconds")
        elif audio_bytes is not None and len(audio_bytes) > 0:
            audio = convert_audio_to_mono_16k(audio_bytes)
        else:
            raise ValueError("The uploaded audio is empty")

        windows = []

        # Exact non-overlapping 3-second window behavior from speakease_inference_api.zip
        for start in range(0, len(audio), CLIP_SAMPLES):
            chunk = audio[start:start + CLIP_SAMPLES]

            # Skip extremely short trailing fragments
            if len(chunk) < SAMPLE_RATE * 0.5:
                continue

            if len(chunk) < CLIP_SAMPLES:
                chunk = np.pad(
                    chunk,
                    (0, CLIP_SAMPLES - len(chunk))
                )

            features = extract_combined_features(chunk)
            X = features.reshape(1, -1)

            predictions = model.predict(X)[0]
            probability_outputs = model.predict_proba(X)

            events = []
            for i, label in enumerate(LABELS):
                classes = model.named_steps[
                    "classifier"
                ].estimators_[i].classes_
                positive_index = np.where(classes == 1)[0]
                score = (
                    float(probability_outputs[i][0][positive_index[0]])
                    if len(positive_index) else 0.0
                )

                events.append({
                    "event": label,
                    "predicted": bool(predictions[i]),
                    "model_score": round(score, 5)
                })

            windows.append({
                "start_seconds": round(start / SAMPLE_RATE, 2),
                "end_seconds": round(
                    min(start + CLIP_SAMPLES, len(audio)) / SAMPLE_RATE,
                    2
                ),
                "events": events
            })

        if not windows:
            raise ValueError("No usable 3-second audio window found")

        return {
            "status": "success",
            "experimental": True,
            "diagnostic": False,
            "model_name": cfg.get("model_name", "SpeakEase Experimental Speech Event Detector"),
            "model_type": cfg.get("model_type", "StandardScaler + MultiOutputClassifier(LogisticRegression)"),
            "duration_seconds": round(len(audio) / SAMPLE_RATE, 2),
            "processed_windows": len(windows),
            "score_note": (
                "Model scores are uncalibrated and must not be "
                "interpreted as clinical confidence or diagnosis."
            ),
            "windows": windows,
        }

    except Exception as exc:
        return {
            "status": "error",
            "experimental": True,
            "diagnostic": False,
            "model_name": cfg.get("model_name", "SpeakEase Experimental Speech Event Detector"),
            "error": f"Audio analysis failed: {str(exc)}",
            "score_note": (
                "Model scores are uncalibrated and must not be "
                "interpreted as clinical confidence or diagnosis."
            ),
            "windows": [],
        }
