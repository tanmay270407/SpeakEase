"""
SpeakEase Audio-Based Stammering Detection Models & PyTorch Dataset Loader

Supports:
1. Primary Candidate: `microsoft/wavlm-base-plus` (WavLM Base)
2. Comparison Baseline: `facebook/wav2vec2-base-960h` (wav2vec 2.0 Base)

Architecture:
- Pretrained self-supervised speech encoder (WavLM or wav2vec 2.0)
- Attentive Statistical Pooling (weighted mean + standard deviation across temporal frames)
- Dual Multi-Label Heads:
  a) `stuttering_head`: 5 outputs -> [sound_repetition, syllable_repetition, word_repetition, prolongation, possible_block]
  b) `auxiliary_head`: 2 outputs -> [interjection, natural_pause] (explicitly separated from stuttering events)
"""

import os
import sys
from typing import Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import AudioMLConfig, STUTTERING_TARGET_LABELS, AUXILIARY_NON_STUTTERING_LABELS

try:
    import torch
    import torch.nn as nn
    import torchaudio
    from torch.utils.data import Dataset
    from transformers import AutoConfig, AutoModel, WavLMModel, Wav2Vec2Model
    TORCH_AVAILABLE = True
except ImportError:
    TORCH_AVAILABLE = False


if TORCH_AVAILABLE:

    class SEP28kAudioDataset(Dataset):
        """
        PyTorch Dataset for 3-second 16kHz mono speech clips from SEP-28k / FluencyBank.
        """

        def __init__(self, clip_records: List[ dict ], config: Optional[AudioMLConfig] = None):
            self.records = clip_records
            self.cfg = config or AudioMLConfig()
            self.target_sr = self.cfg.sample_rate
            self.target_len = self.cfg.clip_num_samples

        def __len__(self) -> int:
            return len(self.records)

        def _load_and_preprocess_audio(self, path: str) -> "torch.Tensor":
            waveform, sr = torchaudio.load(path)
            # Downmix multi-channel to mono
            if waveform.shape[0] > 1:
                waveform = torch.mean(waveform, dim=0, keepdim=True)
            # Resample to 16kHz if needed
            if sr != self.target_sr:
                resampler = torchaudio.transforms.Resample(orig_freq=sr, new_freq=self.target_sr)
                waveform = resampler(waveform)
            waveform = waveform.squeeze(0)

            # Pad or center-crop to exact 3.0s (48,000 samples)
            num_samples = waveform.shape[0]
            if num_samples < self.target_len:
                pad_amt = self.target_len - num_samples
                waveform = torch.nn.functional.pad(waveform, (0, pad_amt))
            elif num_samples > self.target_len:
                start = (num_samples - self.target_len) // 2
                waveform = waveform[start : start + self.target_len]

            # Zero-mean unit-variance normalization with epsilon guard
            mean = waveform.mean()
            std = waveform.std()
            waveform = (waveform - mean) / (std + 1e-6)
            return waveform

        def __getitem__(self, idx: int) -> Dict[str, "torch.Tensor"]:
            rec = self.records[idx]
            waveform = self._load_and_preprocess_audio(rec["audio_path"])
            labels_dict = rec["labels"]

            stutter_targets = torch.tensor(
                [float(labels_dict.get(k, 0)) for k in STUTTERING_TARGET_LABELS],
                dtype=torch.float32,
            )
            aux_targets = torch.tensor(
                [float(labels_dict.get(k, 0)) for k in AUXILIARY_NON_STUTTERING_LABELS],
                dtype=torch.float32,
            )

            return {
                "input_values": waveform,
                "stuttering_labels": stutter_targets,
                "auxiliary_labels": aux_targets,
            }

    class AttentiveStatisticsPooling(nn.Module):
        """
        Computes attention-weighted mean and standard deviation over frame-level
        representations from WavLM / wav2vec 2.0 to capture transient stuttering bursts
        as well as sustained prolongations and silent blocks.
        """

        def __init__(self, hidden_size: int):
            super().__init__()
            self.attention = nn.Sequential(
                nn.Linear(hidden_size, hidden_size // 2),
                nn.Tanh(),
                nn.Linear(hidden_size // 2, 1),
            )

        def forward(self, hidden_states: "torch.Tensor") -> Tuple["torch.Tensor", "torch.Tensor"]:
            # hidden_states: (batch, frames, hidden_size)
            attn_logits = self.attention(hidden_states)  # (batch, frames, 1)
            attn_weights = torch.softmax(attn_logits, dim=1)
            mean = torch.sum(attn_weights * hidden_states, dim=1)
            variance = torch.sum(attn_weights * (hidden_states - mean.unsqueeze(1)) ** 2, dim=1)
            std = torch.sqrt(torch.clamp(variance, min=1e-6))
            pooled = torch.cat([mean, std], dim=-1)  # (batch, hidden_size * 2)
            return pooled, attn_weights.squeeze(-1)

    class StutteringAudioClassifier(nn.Module):
        """
        Multi-Label Audio Disfluency Classifier supporting both WavLM Base and wav2vec 2.0 Base.
        """

        def __init__(
            self,
            backbone_name: str = "microsoft/wavlm-base-plus",
            freeze_feature_encoder: bool = True,
            dropout: float = 0.2,
        ):
            super().__init__()
            self.backbone_name = backbone_name
            self.encoder = AutoModel.from_pretrained(backbone_name)

            if freeze_feature_encoder and hasattr(self.encoder, "freeze_feature_encoder"):
                self.encoder.freeze_feature_encoder()

            hidden_size = self.encoder.config.hidden_size
            self.pooling = AttentiveStatisticsPooling(hidden_size)

            # Core 5-class multi-label stuttering classifier head
            self.stuttering_head = nn.Sequential(
                nn.LayerNorm(hidden_size * 2),
                nn.Dropout(dropout),
                nn.Linear(hidden_size * 2, hidden_size),
                nn.GELU(),
                nn.Dropout(dropout),
                nn.Linear(hidden_size, len(STUTTERING_TARGET_LABELS)),
            )

            # Separate 2-class auxiliary head for Interjections and Natural Pauses
            self.auxiliary_head = nn.Sequential(
                nn.LayerNorm(hidden_size * 2),
                nn.Dropout(dropout),
                nn.Linear(hidden_size * 2, len(AUXILIARY_NON_STUTTERING_LABELS)),
            )

        def forward(self, input_values: "torch.Tensor") -> Dict[str, "torch.Tensor"]:
            outputs = self.encoder(input_values=input_values)
            hidden_states = outputs.last_hidden_state
            pooled, frame_attention = self.pooling(hidden_states)

            stuttering_logits = self.stuttering_head(pooled)
            auxiliary_logits = self.auxiliary_head(pooled)

            return {
                "stuttering_logits": stuttering_logits,
                "stuttering_probs": torch.sigmoid(stuttering_logits),
                "auxiliary_logits": auxiliary_logits,
                "auxiliary_probs": torch.sigmoid(auxiliary_logits),
                "frame_attention": frame_attention,
            }
