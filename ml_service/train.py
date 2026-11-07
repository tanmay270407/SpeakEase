"""
SpeakEase Reproducible Multi-Label Training Pipeline (WavLM Base vs wav2vec 2.0 Baseline)

Features:
- Deterministic seed initialization across Python, NumPy, and PyTorch.
- Speaker-disjoint train/val splits loaded from prepared SEP-28k manifest.
- Class-weighted `BCEWithLogitsLoss(pos_weight=...)` to address class imbalance.
- Saves best model checkpoint (`best_wavlm_sep28k.pt` or `best_wav2vec2_sep28k.pt`)
  along with training history and validation metrics.
- Never fabricates metrics if GPU, PyTorch, or dataset WAV files are missing.
"""

import argparse
import json
import os
import random
import sys
from pathlib import Path
from typing import Dict, Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import AudioMLConfig, STUTTERING_TARGET_LABELS, AUXILIARY_NON_STUTTERING_LABELS
from dataset_sep28k import prepare_sep28k_dataset
from models import TORCH_AVAILABLE


def set_reproducible_seed(seed: int = 42) -> None:
    random.seed(seed)
    os.environ["PYTHONHASHSEED"] = str(seed)
    if TORCH_AVAILABLE:
        import numpy as np
        import torch

        np.random.seed(seed)
        torch.manual_seed(seed)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)


def run_training(
    backbone: str,
    manifest_path: str,
    csv_path: str,
    clips_dir: str,
    output_dir: str,
    epochs: int,
    batch_size: int,
    lr: float,
) -> Dict[str, Any]:
    cfg = AudioMLConfig(
        num_epochs=epochs,
        batch_size=batch_size,
        learning_rate=lr,
    )
    set_reproducible_seed(cfg.random_seed)

    if not TORCH_AVAILABLE:
        status = {
            "status": "blocked_missing_dependencies",
            "reason": "PyTorch / torchaudio / transformers are not installed in this runtime environment.",
            "backbone_requested": backbone,
            "metrics_fabricated": False,
        }
        print(json.dumps(status, indent=2))
        return status

    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader
    from models import SEP28kAudioDataset, StutteringAudioClassifier
    from evaluate import evaluate_model_on_loader

    # Load or prepare manifest
    if os.path.isfile(manifest_path):
        with open(manifest_path, "r", encoding="utf-8") as f:
            records = json.load(f)
        prep_report = None
    else:
        clips, prep_report = prepare_sep28k_dataset(csv_path, clips_dir, config=cfg)
        records = [c.__dict__ for c in clips]

    train_records = [r for r in records if r.get("split") == "train"]
    val_records = [r for r in records if r.get("split") == "val"]

    if not train_records or not val_records:
        status = {
            "status": "blocked_missing_dataset",
            "reason": (
                f"No prepared training/validation audio clips found at '{clips_dir}' "
                f"(CSV: '{csv_path}'). Download SEP-28k WAV clips to run model training."
            ),
            "backbone_requested": backbone,
            "train_clips_found": len(train_records),
            "val_clips_found": len(val_records),
            "metrics_fabricated": False,
        }
        print(json.dumps(status, indent=2))
        return status

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    # Compute positive class weights on training split to handle class imbalance
    pos_counts = [0] * len(STUTTERING_TARGET_LABELS)
    for r in train_records:
        for idx, k in enumerate(STUTTERING_TARGET_LABELS):
            pos_counts[idx] += int(r["labels"].get(k, 0))

    n_train = len(train_records)
    pos_weights = []
    for c in pos_counts:
        n_neg = max(0, n_train - c)
        w = min(15.0, max(1.0, n_neg / float(max(1, c))))
        pos_weights.append(w)

    pos_weight_tensor = torch.tensor(pos_weights, dtype=torch.float32, device=device)

    train_ds = SEP28kAudioDataset(train_records, cfg)
    val_ds = SEP28kAudioDataset(val_records, cfg)
    train_loader = DataLoader(train_ds, batch_size=cfg.batch_size, shuffle=True, num_workers=2)
    val_loader = DataLoader(val_ds, batch_size=cfg.batch_size, shuffle=False, num_workers=2)

    model = StutteringAudioClassifier(
        backbone_name=backbone,
        freeze_feature_encoder=cfg.freeze_feature_encoder,
    ).to(device)

    stutter_criterion = nn.BCEWithLogitsLoss(pos_weight=pos_weight_tensor)
    aux_criterion = nn.BCEWithLogitsLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=cfg.learning_rate, weight_decay=cfg.weight_decay)

    Path(output_dir).mkdir(parents=True, exist_ok=True)
    short_tag = "wavlm" if "wavlm" in backbone.lower() else "wav2vec2"
    best_ckpt_path = os.path.join(output_dir, f"best_{short_tag}_sep28k.pt")

    best_macro_f1 = -1.0
    history = []

    for epoch in range(1, cfg.num_epochs + 1):
        model.train()
        running_loss = 0.0
        for batch in train_loader:
            optimizer.zero_grad()
            inputs = batch["input_values"].to(device)
            stutter_y = batch["stuttering_labels"].to(device)
            aux_y = batch["auxiliary_labels"].to(device)

            out = model(inputs)
            loss_stutter = stutter_criterion(out["stuttering_logits"], stutter_y)
            loss_aux = aux_criterion(out["auxiliary_logits"], aux_y)
            total_loss = loss_stutter + 0.3 * loss_aux

            total_loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            running_loss += float(total_loss.item())

        val_metrics = evaluate_model_on_loader(model, val_loader, device, cfg.class_thresholds)
        epoch_record = {
            "epoch": epoch,
            "train_loss": round(running_loss / max(1, len(train_loader)), 4),
            "val_macro_f1": val_metrics["macro_f1"],
            "val_per_class": val_metrics["per_class"],
        }
        history.append(epoch_record)
        print(json.dumps(epoch_record))

        if val_metrics["macro_f1"] > best_macro_f1:
            best_macro_f1 = val_metrics["macro_f1"]
            torch.save(
                {
                    "backbone_name": backbone,
                    "model_state_dict": model.state_dict(),
                    "config": cfg.__dict__,
                    "pos_weights": pos_weights,
                    "val_metrics": val_metrics,
                    "epoch": epoch,
                },
                best_ckpt_path,
            )

    summary = {
        "status": "completed",
        "backbone": backbone,
        "device": str(device),
        "best_checkpoint": best_ckpt_path,
        "best_val_macro_f1": best_macro_f1,
        "history": history,
    }
    with open(os.path.join(output_dir, f"training_summary_{short_tag}.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)

    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train WavLM Base or wav2vec 2.0 on SEP-28k")
    parser.add_argument(
        "--backbone",
        type=str,
        default="microsoft/wavlm-base-plus",
        choices=["microsoft/wavlm-base-plus", "facebook/wav2vec2-base-960h"],
    )
    parser.add_argument("--manifest", type=str, default="./data/prepared_sep28k_manifest.json")
    parser.add_argument("--csv", type=str, default="./data/SEP-28k_labels.csv")
    parser.add_argument("--clips-dir", type=str, default="./data/clips")
    parser.add_argument("--output-dir", type=str, default="./checkpoints")
    parser.add_argument("--epochs", type=int, default=15)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--lr", type=float, default=3e-5)
    args = parser.parse_args()

    run_training(
        backbone=args.backbone,
        manifest_path=args.manifest,
        csv_path=args.csv,
        clips_dir=args.clips_dir,
        output_dir=args.output_dir,
        epochs=args.epochs,
        batch_size=args.batch_size,
        lr=args.lr,
    )
