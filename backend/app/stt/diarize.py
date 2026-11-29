import functools
import importlib.util
import os
import wave
from pathlib import Path

from app.stt.engine import TranscribedSegment


@functools.lru_cache(maxsize=1)
def _load_pyannote_pipeline(token: str):
    from pyannote.audio import Pipeline

    return Pipeline.from_pretrained(
        "pyannote/speaker-diarization-3.1", use_auth_token=token
    )


def _assign_with_pyannote(
    wav_path: Path, segments: list[TranscribedSegment]
) -> list[str | None] | None:
    """Use pyannote.audio pipeline when installed and an HF token is configured."""
    token = os.environ.get("HF_TOKEN") or os.environ.get("PYANNOTE_AUTH_TOKEN")
    if not token or importlib.util.find_spec("pyannote.audio") is None:
        return None

    try:
        pipeline = _load_pyannote_pipeline(token)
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


def _mel_filterbank(sample_rate: int, n_fft: int, n_mels: int = 26):
    import numpy as np

    low_freq = 80.0
    high_freq = min(7600.0, sample_rate / 2.0)
    low_mel = 2595.0 * np.log10(1.0 + low_freq / 700.0)
    high_mel = 2595.0 * np.log10(1.0 + high_freq / 700.0)
    mel_points = np.linspace(low_mel, high_mel, n_mels + 2)
    hz_points = 700.0 * (10.0 ** (mel_points / 2595.0) - 1.0)
    bins = np.floor((n_fft + 1) * hz_points / sample_rate).astype(int)

    fbank = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_left, f_center, f_right = bins[m - 1], bins[m], bins[m + 1]
        if f_center > f_left:
            for k in range(f_left, f_center):
                fbank[m - 1, k] = (k - f_left) / (f_center - f_left)
        if f_right > f_center:
            for k in range(f_center, f_right):
                fbank[m - 1, k] = (f_right - k) / (f_right - f_center)
    return fbank


def _extract_speaker_embedding(clip, sample_rate: int, fbank, dct_mat):
    """Extract an L2-normalized 14-D speaker embedding (13 MFCCs + F0 proxy)."""
    import numpy as np

    if clip.size < 64:
        return np.zeros(14, dtype=np.float32)

    emphasized = np.append(clip[0], clip[1:] - 0.97 * clip[:-1])
    frame_len = max(64, int(0.025 * sample_rate))
    hop_len = max(32, int(0.010 * sample_rate))
    n_fft = 512

    if emphasized.size < frame_len:
        emphasized = np.pad(emphasized, (0, frame_len - emphasized.size))

    num_frames = 1 + (emphasized.size - frame_len) // hop_len
    indices = (
        np.arange(frame_len)[None, :] + np.arange(num_frames)[:, None] * hop_len
    )
    frames = emphasized[indices]

    rms = np.sqrt(np.mean(frames**2, axis=1))
    max_rms = float(np.max(rms)) if rms.size else 0.0
    active_mask = rms >= max(1e-4, 0.15 * max_rms)
    active_frames = frames[active_mask] if np.any(active_mask) else frames

    window = np.hamming(frame_len).astype(np.float32)
    windowed = active_frames * window[None, :]

    mag = np.abs(np.fft.rfft(windowed, n=n_fft))
    power = (mag**2) / n_fft
    mel_spec = np.dot(power, fbank.T)
    mel_spec = np.where(mel_spec <= 1e-10, 1e-10, mel_spec)
    log_mel = np.log(mel_spec)

    mfccs = np.dot(log_mel, dct_mat.T)[:, 1:14]
    mfcc_mean = np.mean(mfccs, axis=0)

    loudest_idx = int(np.argmax(rms[active_mask])) if np.any(active_mask) else 0
    pitch_frame = active_frames[loudest_idx]
    pitch_frame = pitch_frame - np.mean(pitch_frame)
    ac = np.correlate(pitch_frame, pitch_frame, mode="full")[pitch_frame.size - 1 :]
    min_lag = max(1, int(sample_rate / 400.0))
    max_lag = min(ac.size - 1, int(sample_rate / 80.0))
    if max_lag > min_lag and ac[0] > 1e-8:
        best_lag = min_lag + int(np.argmax(ac[min_lag : max_lag + 1]))
        f0_hz = sample_rate / float(best_lag)
        f0_norm = (f0_hz - 80.0) / 320.0
    else:
        f0_norm = 0.0

    emb = np.append(mfcc_mean, np.float32(f0_norm * 2.0)).astype(np.float32)
    norm = float(np.linalg.norm(emb))
    if norm > 1e-8:
        emb = emb / norm
    return emb


def _assign_with_acoustic_clustering(
    wav_path: Path, segments: list[TranscribedSegment]
) -> list[str | None]:
    """
    Speaker diarizer using energy VAD, 13-band MFCCs + F0 pitch proxy,
    cosine-distance 2-means clustering, silhouette validation, and temporal smoothing.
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

    n_mels = 26
    fbank = _mel_filterbank(rate, n_fft=512, n_mels=n_mels)
    k = np.arange(14)[:, None]
    n = np.arange(n_mels)[None, :]
    dct_mat = np.cos(np.pi * k * (2 * n + 1) / (2 * n_mels)).astype(np.float32)

    embeddings = []
    for seg in segments:
        s_idx = max(0, int((seg.start_ms / 1000.0) * rate))
        e_idx = min(samples.size, max(s_idx + 1, int((seg.end_ms / 1000.0) * rate)))
        clip = samples[s_idx:e_idx]
        embeddings.append(_extract_speaker_embedding(clip, rate, fbank, dct_mat))

    emb_mat = np.vstack(embeddings)
    sim_mat = np.clip(np.dot(emb_mat, emb_mat.T), -1.0, 1.0)
    dist_mat = 1.0 - sim_mat

    i0, i1 = np.unravel_index(int(np.argmax(dist_mat)), dist_mat.shape)
    if float(dist_mat[i0, i1]) < 0.04:
        return ["Speaker 1" for _ in segments]

    c0 = emb_mat[i0].copy()
    c1 = emb_mat[i1].copy()
    labels = np.zeros(len(segments), dtype=int)
    for it in range(15):
        s0 = np.dot(emb_mat, c0)
        s1 = np.dot(emb_mat, c1)
        new_labels = (s1 > s0).astype(int)
        if np.array_equal(new_labels, labels) and it > 0:
            break
        labels = new_labels
        if np.any(labels == 0):
            m0 = np.mean(emb_mat[labels == 0], axis=0)
            n0 = float(np.linalg.norm(m0))
            c0 = m0 / n0 if n0 > 1e-8 else c0
        if np.any(labels == 1):
            m1 = np.mean(emb_mat[labels == 1], axis=0)
            n1 = float(np.linalg.norm(m1))
            c1 = m1 / n1 if n1 > 1e-8 else c1

    count0 = int(np.sum(labels == 0))
    count1 = int(np.sum(labels == 1))
    if count0 == 0 or count1 == 0 or (len(segments) >= 4 and min(count0, count1) < 2):
        return ["Speaker 1" for _ in segments]

    sil_scores = []
    for idx in range(len(segments)):
        lbl = labels[idx]
        same_mask = labels == lbl
        same_mask[idx] = False
        other_mask = labels != lbl
        a = float(np.mean(dist_mat[idx, same_mask])) if np.any(same_mask) else 0.0
        b = float(np.mean(dist_mat[idx, other_mask])) if np.any(other_mask) else 0.0
        denom = max(a, b)
        sil_scores.append((b - a) / denom if denom > 1e-8 else 0.0)

    if float(np.mean(sil_scores)) < 0.18:
        return ["Speaker 1" for _ in segments]

    smoothed = labels.copy()
    for idx in range(1, len(segments) - 1):
        if (
            smoothed[idx - 1] == smoothed[idx + 1]
            and smoothed[idx] != smoothed[idx - 1]
            and (segments[idx].end_ms - segments[idx].start_ms) < 1500
        ):
            smoothed[idx] = smoothed[idx - 1]

    first_label = int(smoothed[0])
    return [
        "Speaker 1" if int(lbl) == first_label else "Speaker 2"
        for lbl in smoothed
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
