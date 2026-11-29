import importlib.util
import os
import wave
from pathlib import Path

from app.stt.engine import TranscribedSegment


def _assign_with_pyannote(
    wav_path: Path, segments: list[TranscribedSegment]
) -> list[str | None] | None:
    """Use pyannote.audio pipeline when installed and an HF token is configured."""
    token = os.environ.get("HF_TOKEN") or os.environ.get("PYANNOTE_AUTH_TOKEN")
    if not token or importlib.util.find_spec("pyannote.audio") is None:
        return None

    try:
        from pyannote.audio import Pipeline

        pipeline = Pipeline.from_pretrained(
            "pyannote/speaker-diarization-3.1", use_auth_token=token
        )
        diarization = pipeline(str(wav_path))
        turns = [
            (int(round(turn.start * 1000)), int(round(turn.end * 1000)), speaker)
            for turn, _, speaker in diarization.itertracks(yield_label=True)
        ]
        if not turns:
            return None

        label_map: dict[str, str] = {}
        assigned: list[str | None] = []
        for seg in segments:
            mid = (seg.start_ms + seg.end_ms) // 2
            raw_speaker = None
            best_overlap = 0
            for t_start, t_end, spk in turns:
                overlap = min(seg.end_ms, t_end) - max(seg.start_ms, t_start)
                if overlap > best_overlap:
                    best_overlap = overlap
                    raw_speaker = spk
                elif raw_speaker is None and t_start <= mid <= t_end:
                    raw_speaker = spk
            if raw_speaker is None:
                assigned.append(None)
            else:
                if raw_speaker not in label_map:
                    label_map[raw_speaker] = f"Speaker {len(label_map) + 1}"
                assigned.append(label_map[raw_speaker])
        return assigned
    except Exception:
        return None


def _assign_with_acoustic_clustering(
    wav_path: Path, segments: list[TranscribedSegment]
) -> list[str | None]:
    """
    Lightweight fallback diarizer using zero-crossing rate & spectral centroid
    on the 16kHz mono WAV to distinguish up to 2 speakers (e.g. Lecturer vs Student).
    """
    import numpy as np

    if not segments:
        return []
    if len(segments) == 1:
        return ["Speaker 1"]

    with wave.open(str(wav_path), "rb") as wf:
        rate = wf.getframerate() or 16000
        raw = wf.readframes(wf.getnframes())
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if samples.size == 0:
        return ["Speaker 1" for _ in segments]

    features: list[np.ndarray] = []
    for seg in segments:
        s_idx = max(0, int((seg.start_ms / 1000.0) * rate))
        e_idx = min(samples.size, max(s_idx + 1, int((seg.end_ms / 1000.0) * rate)))
        clip = samples[s_idx:e_idx]
        if clip.size < 32:
            features.append(np.array([0.0, 0.0], dtype=np.float32))
            continue
        zcr = float(np.mean(np.abs(np.diff(np.signbit(clip)))))
        mag = np.abs(np.fft.rfft(clip))
        freqs = np.fft.rfftfreq(clip.size, d=1.0 / rate)
        mag_sum = float(np.sum(mag)) + 1e-8
        centroid = float(np.sum(freqs * mag) / mag_sum) / 4000.0
        features.append(np.array([zcr * 4.0, centroid], dtype=np.float32))

    feat_mat = np.vstack(features)
    # Check if variance is large enough to warrant 2 speakers
    spread = float(np.max(np.linalg.norm(feat_mat - np.mean(feat_mat, axis=0), axis=1)))
    if spread < 0.12:
        return ["Speaker 1" for _ in segments]

    # Simple 2-means clustering seeded by min/max feature norm
    norms = np.linalg.norm(feat_mat, axis=1)
    c0 = feat_mat[int(np.argmin(norms))].copy()
    c1 = feat_mat[int(np.argmax(norms))].copy()
    labels = np.zeros(len(segments), dtype=int)
    for _ in range(8):
        d0 = np.linalg.norm(feat_mat - c0, axis=1)
        d1 = np.linalg.norm(feat_mat - c1, axis=1)
        labels = (d1 < d0).astype(int)
        if np.any(labels == 0):
            c0 = np.mean(feat_mat[labels == 0], axis=0)
        if np.any(labels == 1):
            c1 = np.mean(feat_mat[labels == 1], axis=0)

    # Ensure the first speaker in the chunk is always "Speaker 1"
    first_label = int(labels[0])
    return [
        "Speaker 1" if int(lbl) == first_label else "Speaker 2"
        for lbl in labels
    ]


def assign_speakers(
    wav_path: Path, segments: list[TranscribedSegment]
) -> list[str | None]:
    """Assign speaker labels to transcribed segments for a WAV chunk."""
    if not segments:
        return []
    pyannote_labels = _assign_with_pyannote(wav_path, segments)
    if pyannote_labels is not None:
        return pyannote_labels
    return _assign_with_acoustic_clustering(wav_path, segments)
