"""
SpeakEase Validation & Test Evaluation Script

Computes per-class Precision, Recall, F1-score, and Macro F1 across:
- sound_repetition
- syllable_repetition
- word_repetition
- prolongation
- possible_block
while reporting auxiliary metrics for `interjection` and `natural_pause` separately.
"""

import argparse
import json
import os
import sys
from typing import Dict, Any, List

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import AudioMLConfig, STUTTERING_TARGET_LABELS, AUXILIARY_NON_STUTTERING_LABELS
from models import TORCH_AVAILABLE


def compute_binary_classification_metrics(
    y_true: List[int], y_prob: List[float], threshold: float = 0.55
) -> Dict[str, float]:
    tp = fp = fn = tn = 0
    for t, p in zip(y_true, y_prob):
        pred = 1 if p >= threshold else 0
        if pred == 1 and t == 1:
            tp += 1
        elif pred == 1 and t == 0:
            fp += 1
        elif pred == 0 and t == 1:
            fn += 1
        else:
            tn += 1

    precision = tp / float(tp + fp) if (tp + fp) > 0 else 0.0
    recall = tp / float(tp + fn) if (tp + fn) > 0 else 0.0
    f1 = (2 * precision * recall) / (precision + recall) if (precision + recall) > 0 else 0.0

    return {
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "support": tp + fn,
    }


def evaluate_model_on_loader(model: Any, loader: Any, device: Any, thresholds: Dict[str, float]) -> Dict[str, Any]:
    import torch

    model.eval()
    all_stutter_true: List[List[int]] = [[] for _ in STUTTERING_TARGET_LABELS]
    all_stutter_prob: List[List[float]] = [[] for _ in STUTTERING_TARGET_LABELS]
    all_aux_true: List[List[int]] = [[] for _ in AUXILIARY_NON_STUTTERING_LABELS]
    all_aux_prob: List[List[float]] = [[] for _ in AUXILIARY_NON_STUTTERING_LABELS]

    with torch.no_grad():
        for batch in loader:
            inputs = batch["input_values"].to(device)
            stutter_y = batch["stuttering_labels"].cpu().numpy()
            aux_y = batch["auxiliary_labels"].cpu().numpy()

            out = model(inputs)
            stutter_p = out["stuttering_probs"].cpu().numpy()
            aux_p = out["auxiliary_probs"].cpu().numpy()

            for b_idx in range(stutter_y.shape[0]):
                for c_idx in range(len(STUTTERING_TARGET_LABELS)):
                    all_stutter_true[c_idx].append(int(stutter_y[b_idx, c_idx]))
                    all_stutter_prob[c_idx].append(float(stutter_p[b_idx, c_idx]))
                for a_idx in range(len(AUXILIARY_NON_STUTTERING_LABELS)):
                    all_aux_true[a_idx].append(int(aux_y[b_idx, a_idx]))
                    all_aux_prob[a_idx].append(float(aux_p[b_idx, a_idx]))

    per_class: Dict[str, Dict[str, float]] = {}
    f1_scores: List[float] = []
    for c_idx, label_name in enumerate(STUTTERING_TARGET_LABELS):
        thresh = thresholds.get(label_name, 0.55)
        m = compute_binary_classification_metrics(all_stutter_true[c_idx], all_stutter_prob[c_idx], thresh)
        per_class[label_name] = m
        f1_scores.append(m["f1"])

    auxiliary_per_class: Dict[str, Dict[str, float]] = {}
    for a_idx, label_name in enumerate(AUXILIARY_NON_STUTTERING_LABELS):
        thresh = thresholds.get(label_name, 0.55)
        auxiliary_per_class[label_name] = compute_binary_classification_metrics(
            all_aux_true[a_idx], all_aux_prob[a_idx], thresh
        )

    macro_f1 = round(sum(f1_scores) / max(1, len(f1_scores)), 4)
    return {
        "macro_f1": macro_f1,
        "per_class": per_class,
        "auxiliary_non_stuttering": auxiliary_per_class,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Evaluate trained WavLM / wav2vec 2.0 checkpoint on speaker-disjoint split")
    parser.add_argument("--checkpoint", type=str, required=True, help="Path to .pt checkpoint")
    parser.add_argument("--manifest", type=str, default="./data/prepared_sep28k_manifest.json")
    parser.add_argument("--split", type=str, default="test", choices=["val", "test"])
    args = parser.parse_args()

    if not TORCH_AVAILABLE:
        print(
            json.dumps(
                {
                    "status": "blocked_missing_dependencies",
                    "reason": "PyTorch / torchaudio / transformers are not installed in this environment.",
                    "metrics_fabricated": False,
                },
                indent=2,
            )
        )
    elif not os.path.isfile(args.checkpoint) or not os.path.isfile(args.manifest):
        print(
            json.dumps(
                {
                    "status": "blocked_missing_artifacts",
                    "checkpoint_exists": os.path.isfile(args.checkpoint),
                    "manifest_exists": os.path.isfile(args.manifest),
                    "metrics_fabricated": False,
                },
                indent=2,
            )
        )
    else:
        import torch
        from torch.utils.data import DataLoader
        from models import SEP28kAudioDataset, StutteringAudioClassifier

        cfg = AudioMLConfig()
        with open(args.manifest, "r", encoding="utf-8") as f:
            records = [r for r in json.load(f) if r.get("split") == args.split]

        ckpt = torch.load(args.checkpoint, map_location="cpu")
        model = StutteringAudioClassifier(backbone_name=ckpt["backbone_name"])
        model.load_state_dict(ckpt["model_state_dict"])
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        model.to(device)

        ds = SEP28kAudioDataset(records, cfg)
        loader = DataLoader(ds, batch_size=cfg.batch_size, shuffle=False)
        metrics = evaluate_model_on_loader(model, loader, device, cfg.class_thresholds)
        print(json.dumps({"status": "completed", "split": args.split, "metrics": metrics}, indent=2))
