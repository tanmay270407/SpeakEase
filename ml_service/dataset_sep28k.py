"""
SpeakEase Dataset Preparation Pipeline — SEP-28k, FluencyBank, and UCLASS

Key Design Principles:
1. Inspects actual SEP-28k & FluencyBank CSV annotation schemas and 16kHz WAV clip formats.
2. Preserves speaker/episode identity (`Show` + `EpId`) and performs strict speaker-disjoint
   train/validation/test splitting so clips from the same speaker never leak across splits.
3. Separates core stuttering events (SoundRep, SyllableRep, WordRep, Prolongation, Block)
   from non-stuttering events (Interjection, NaturalPause).
4. Explicitly marks `has_precise_timestamps = False` for SEP-28k clip-level annotations
   (3-second clip votes do not provide millisecond onset/offset boundaries).
"""

import csv
import hashlib
import json
import os
import wave
import sys
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import List, Dict, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import AudioMLConfig, STUTTERING_TARGET_LABELS, AUXILIARY_NON_STUTTERING_LABELS

# Required SEP-28k annotation columns from Apple's official release:
# https://github.com/apple/ml-stuttering-events-dataset
SEP28K_REQUIRED_COLUMNS = {
    "Show",
    "EpId",
    "ClipId",
    "Start",
    "Stop",
    "Unsure",
    "PoorAudioQuality",
    "Prolongation",
    "Block",
    "SoundRep",
    "WordRep",
    "DifficultToUnderstand",
    "Interjection",
    "NoStutteredWords",
    "NaturalPause",
    "Music",
    "NoSpeech",
}


@dataclass
class PreparedAudioClip:
    clip_uid: str
    dataset_source: str  # "SEP-28k" | "FluencyBank" | "UCLASS"
    speaker_id: str      # Derived from Show + EpId (or participant ID) for speaker-disjoint split
    audio_path: str
    clip_start_sample: int
    clip_stop_sample: int
    duration_sec: float
    sample_rate: int
    split: str           # "train" | "val" | "test"
    has_precise_timestamps: bool  # False for clip-level SEP-28k annotations
    # Multi-label targets (0 or 1)
    labels: Dict[str, int]
    # Raw annotator vote counts (0..3 in SEP-28k)
    raw_votes: Dict[str, int]
    annotator_unsure: bool


@dataclass
class DatasetPreparationReport:
    dataset_name: str
    data_root: str
    annotations_csv_found: bool
    audio_clips_dir_found: bool
    total_rows_inspected: int
    excluded_poor_audio_or_music: int
    excluded_missing_wav: int
    valid_clips_prepared: int
    unique_speakers: int
    split_counts: Dict[str, int]
    speaker_counts_per_split: Dict[str, int]
    positive_label_counts: Dict[str, int]
    recommended_pos_weights: Dict[str, float]
    notes: List[str]


def assign_speaker_disjoint_split(speaker_id: str, train_ratio: float = 0.70, val_ratio: float = 0.15) -> str:
    """
    Deterministic speaker-level hash split ensuring 0% speaker overlap between
    train, validation, and test sets.
    """
    digest = hashlib.sha256(speaker_id.encode("utf-8")).hexdigest()
    bucket = (int(digest[:8], 16) % 10000) / 10000.0
    if bucket < train_ratio:
        return "train"
    elif bucket < (train_ratio + val_ratio):
        return "val"
    return "test"


def inspect_wav_header(wav_path: str) -> Optional[Tuple[int, int, float]]:
    """
    Validates WAV file format without loading full tensor into memory.
    Returns (sample_rate, num_channels, duration_sec) or None if invalid/missing.
    """
    if not os.path.isfile(wav_path):
        return None
    try:
        with wave.open(wav_path, "rb") as wf:
            sr = wf.getframerate()
            channels = wf.getnchannels()
            frames = wf.getnframes()
            duration = frames / float(sr) if sr > 0 else 0.0
            return (sr, channels, duration)
    except Exception:
        return None


def prepare_sep28k_dataset(
    labels_csv_path: str,
    clips_root_dir: str,
    dataset_name: str = "SEP-28k",
    config: Optional[AudioMLConfig] = None,
    require_existing_wav: bool = True,
) -> Tuple[List[PreparedAudioClip], DatasetPreparationReport]:
    """
    Parses SEP-28k or FluencyBank CSV annotations, filters out unusable clips
    (PoorAudioQuality, Music, NoSpeech), maps multi-label targets, and assigns
    speaker-disjoint splits.
    """
    cfg = config or AudioMLConfig()
    notes: List[str] = []

    csv_exists = os.path.isfile(labels_csv_path)
    clips_dir_exists = os.path.isdir(clips_root_dir)

    if not csv_exists:
        notes.append(
            f"Annotation CSV not found at '{labels_csv_path}'. "
            "Download SEP-28k_labels.csv from https://github.com/apple/ml-stuttering-events-dataset "
            "and extract 3-second WAV clips before running full training."
        )
        return [], DatasetPreparationReport(
            dataset_name=dataset_name,
            data_root=clips_root_dir,
            annotations_csv_found=False,
            audio_clips_dir_found=clips_dir_exists,
            total_rows_inspected=0,
            excluded_poor_audio_or_music=0,
            excluded_missing_wav=0,
            valid_clips_prepared=0,
            unique_speakers=0,
            split_counts={"train": 0, "val": 0, "test": 0},
            speaker_counts_per_split={"train": 0, "val": 0, "test": 0},
            positive_label_counts={k: 0 for k in STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS},
            recommended_pos_weights={k: 1.0 for k in STUTTERING_TARGET_LABELS},
            notes=notes,
        )

    prepared_clips: List[PreparedAudioClip] = []
    total_rows = 0
    excluded_quality = 0
    excluded_missing_wav = 0

    speakers_by_split: Dict[str, set] = {"train": set(), "val": set(), "test": set()}
    split_counts: Dict[str, int] = {"train": 0, "val": 0, "test": 0}
    pos_counts: Dict[str, int] = {
        k: 0 for k in STUTTERING_TARGET_LABELS + AUXILIARY_NON_STUTTERING_LABELS
    }

    with open(labels_csv_path, mode="r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        fieldnames = set(reader.fieldnames or [])
        missing_cols = SEP28K_REQUIRED_COLUMNS - fieldnames
        if missing_cols:
            raise ValueError(f"SEP-28k CSV is missing required columns: {sorted(missing_cols)}")

        for row in reader:
            total_rows += 1
            show = row["Show"].strip()
            ep_id = row["EpId"].strip()
            clip_id = row["ClipId"].strip()

            poor_audio = int(row.get("PoorAudioQuality", 0) or 0)
            music = int(row.get("Music", 0) or 0)
            no_speech = int(row.get("NoSpeech", 0) or 0)
            unsure = int(row.get("Unsure", 0) or 0)

            # Exclude corrupted, music-contaminated, or non-speech clips
            if poor_audio >= 2 or music >= 2 or no_speech >= 2:
                excluded_quality += 1
                continue

            # Standard SEP-28k directory layout: <clips_root>/<Show>/<EpId>/<Show>_<EpId>_<ClipId>.wav
            rel_wav_path = os.path.join(show, ep_id, f"{show}_{ep_id}_{clip_id}.wav")
            full_wav_path = os.path.join(clips_root_dir, rel_wav_path)

            sr = cfg.sample_rate
            duration_sec = cfg.clip_duration_sec

            if require_existing_wav:
                wav_info = inspect_wav_header(full_wav_path)
                if wav_info is None:
                    excluded_missing_wav += 1
                    continue
                sr, _, duration_sec = wav_info

            # Extract raw vote counts (0 to 3 annotators)
            sound_rep_votes = int(row.get("SoundRep", 0) or 0)
            word_rep_votes = int(row.get("WordRep", 0) or 0)
            prolong_votes = int(row.get("Prolongation", 0) or 0)
            block_votes = int(row.get("Block", 0) or 0)
            interj_votes = int(row.get("Interjection", 0) or 0)
            nat_pause_votes = int(row.get("NaturalPause", 0) or 0)

            # Note on SEP-28k schema:
            # SEP-28k groups sub-word (sound and syllable) repetitions under `SoundRep`
            # unless further sub-annotated. If an explicit `SyllableRep` column is present
            # in an extended CSV, use it; otherwise track sub-word repetition via `SoundRep`.
            syllable_rep_votes = int(row.get("SyllableRep", 0) or 0)

            v_thresh = cfg.min_annotator_votes
            labels = {
                "sound_repetition": 1 if sound_rep_votes >= v_thresh else 0,
                "syllable_repetition": 1 if syllable_rep_votes >= v_thresh else 0,
                "word_repetition": 1 if word_rep_votes >= v_thresh else 0,
                "prolongation": 1 if prolong_votes >= v_thresh else 0,
                "possible_block": 1 if block_votes >= v_thresh else 0,
                "interjection": 1 if interj_votes >= v_thresh else 0,
                "natural_pause": 1 if nat_pause_votes >= v_thresh else 0,
            }

            speaker_id = f"{dataset_name}:{show}:{ep_id}"
            split = assign_speaker_disjoint_split(speaker_id)

            speakers_by_split[split].add(speaker_id)
            split_counts[split] += 1

            if split == "train":
                for k, val in labels.items():
                    pos_counts[k] += val

            clip_obj = PreparedAudioClip(
                clip_uid=f"{show}_{ep_id}_{clip_id}",
                dataset_source=dataset_name,
                speaker_id=speaker_id,
                audio_path=full_wav_path,
                clip_start_sample=int(row.get("Start", 0) or 0),
                clip_stop_sample=int(row.get("Stop", 0) or 0),
                duration_sec=round(duration_sec, 2),
                sample_rate=sr,
                split=split,
                has_precise_timestamps=False,
                labels=labels,
                raw_votes={
                    "SoundRep": sound_rep_votes,
                    "SyllableRep": syllable_rep_votes,
                    "WordRep": word_rep_votes,
                    "Prolongation": prolong_votes,
                    "Block": block_votes,
                    "Interjection": interj_votes,
                    "NaturalPause": nat_pause_votes,
                },
                annotator_unsure=(unsure >= 1),
            )
            prepared_clips.append(clip_obj)

    # Compute positive class weights for BCEWithLogitsLoss from the training split:
    # pos_weight_c = N_neg_c / max(1, N_pos_c), clamped to [1.0, 15.0] for stability
    n_train = max(1, split_counts["train"])
    recommended_pos_weights: Dict[str, float] = {}
    for label_name in STUTTERING_TARGET_LABELS:
        n_pos = pos_counts.get(label_name, 0)
        n_neg = max(0, n_train - n_pos)
        if n_pos > 0:
            raw_weight = n_neg / float(n_pos)
            recommended_pos_weights[label_name] = round(min(15.0, max(1.0, raw_weight)), 3)
        else:
            recommended_pos_weights[label_name] = 1.0

    all_speakers = speakers_by_split["train"] | speakers_by_split["val"] | speakers_by_split["test"]
    notes.append(
        "SEP-28k provides 3-second clip-level rater votes (0-3), NOT millisecond event boundaries. "
        "Clip-level supervision cannot predict sub-second start/end timestamps without windowing or frame alignment."
    )
    notes.append(
        "FluencyBank and UCLASS require adherence to TalkBank/UCL research data sharing licenses "
        "and are configured as external evaluation resources."
    )

    report = DatasetPreparationReport(
        dataset_name=dataset_name,
        data_root=clips_root_dir,
        annotations_csv_found=True,
        audio_clips_dir_found=clips_dir_exists,
        total_rows_inspected=total_rows,
        excluded_poor_audio_or_music=excluded_quality,
        excluded_missing_wav=excluded_missing_wav,
        valid_clips_prepared=len(prepared_clips),
        unique_speakers=len(all_speakers),
        split_counts=split_counts,
        speaker_counts_per_split={k: len(v) for k, v in speakers_by_split.items()},
        positive_label_counts=pos_counts,
        recommended_pos_weights=recommended_pos_weights,
        notes=notes,
    )
    return prepared_clips, report


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Prepare SEP-28k / FluencyBank dataset splits.")
    parser.add_argument("--csv", type=str, default="./data/SEP-28k_labels.csv", help="Path to SEP-28k_labels.csv")
    parser.add_argument("--clips-dir", type=str, default="./data/clips", help="Directory containing WAV clips")
    parser.add_argument("--output-manifest", type=str, default="./data/prepared_sep28k_manifest.json")
    parser.add_argument("--allow-missing-wav", action="store_true", help="Inspect CSV schema/splits even before WAV extraction")
    args = parser.parse_args()

    clips, prep_report = prepare_sep28k_dataset(
        labels_csv_path=args.csv,
        clips_root_dir=args.clips_dir,
        require_existing_wav=not args.allow_missing_wav,
    )
    print(json.dumps(asdict(prep_report), indent=2))
    if clips:
        Path(args.output_manifest).parent.mkdir(parents=True, exist_ok=True)
        with open(args.output_manifest, "w", encoding="utf-8") as out_f:
            json.dump([asdict(c) for c in clips], out_f, indent=2)
        print(f"Saved {len(clips)} prepared clip entries to {args.output_manifest}")
