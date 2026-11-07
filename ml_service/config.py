"""
SpeakEase Audio-Based Stammering Detection Engine — Model & Dataset Configuration
Supports WavLM Base (primary candidate) and wav2vec 2.0 Base (comparison baseline).
"""

from dataclasses import dataclass, field
from typing import List, Dict

# Primary Stuttering Target Classes (Multi-Label)
# Note: Interjections and Natural Pauses are tracked in a separate auxiliary namespace
# so they are never conflated with core stuttering disfluencies.
STUTTERING_TARGET_LABELS: List[str] = [
    "sound_repetition",
    "syllable_repetition",
    "word_repetition",
    "prolongation",
    "possible_block",
]

AUXILIARY_NON_STUTTERING_LABELS: List[str] = [
    "interjection",
    "natural_pause",
]

ALL_MODEL_LABELS: List[str] = STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS

# Exact 5 Output Labels from model_config.json (Experimental Scikit-learn Model)
EXPERIMENTAL_LABELS: List[str] = [
    "prolongation_present_any",
    "block_present_any",
    "sound_repetition_present_any",
    "word_repetition_present_any",
    "interjection_present_any",
]


@dataclass
class AudioMLConfig:
    # Candidate Backbones
    primary_backbone: str = "microsoft/wavlm-base-plus"
    baseline_backbone: str = "facebook/wav2vec2-base-960h"

    # Experimental Scikit-learn Model Artifacts
    experimental_model_filename: str = "speakease_stuttering_model.joblib"
    experimental_config_filename: str = "model_config.json"
    experimental_feature_count: int = 936
    experimental_rich_feature_count: int = 576
    experimental_temporal_feature_count: int = 360

    # Audio Preprocessing Constants (SEP-28k / FluencyBank standard)
    sample_rate: int = 16000
    clip_duration_sec: float = 3.0
    clip_num_samples: int = 48000  # 3.0s * 16000 Hz

    # Sliding Window Inference Parameters for variable-length Practice Recordings
    window_duration_sec: float = 3.0
    window_hop_sec: float = 1.5
    min_active_speech_sec: float = 1.5
    min_snr_db: float = 8.0

    # Reproducible Training Hyperparameters
    random_seed: int = 42
    batch_size: int = 16
    learning_rate: float = 3e-5
    weight_decay: float = 0.01
    num_epochs: int = 15
    warmup_ratio: float = 0.1
    freeze_feature_encoder: bool = True

    # SEP-28k / FluencyBank Annotator Agreement Threshold
    # Each clip in SEP-28k is rated by 3 annotators (0 to 3 votes).
    # A threshold of >= 2 votes represents majority inter-annotator agreement.
    min_annotator_votes: int = 2

    # Class-specific probability thresholds for inference
    class_thresholds: Dict[str, float] = field(
        default_factory=lambda: {
            "sound_repetition": 0.55,
            "syllable_repetition": 0.55,
            "word_repetition": 0.55,
            "prolongation": 0.55,
            "possible_block": 0.65,  # Higher threshold + uncertainty flag for blocks
            "interjection": 0.55,
            "natural_pause": 0.50,
        }
    )
