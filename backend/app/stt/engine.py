import importlib.util
import threading
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from app.core.config import settings
from app.core.hardware import detect_capabilities


@dataclass(frozen=True)
class TranscribedSegment:
    """Single transcribed segment relative to the chunk's start (in ms)."""

    start_ms: int
    end_ms: int
    text: str
    confidence: float | None = None


class TranscriptionEngine(Protocol):
    """Abstract STT engine interface for Whisper backends."""

    def transcribe_chunk(
        self,
        wav_path: Path,
        language: str | None = None,
        initial_prompt: str | None = None,
    ) -> list[TranscribedSegment]:
        ...


class FasterWhisperEngine:
    """Cross-platform Whisper engine powered by CTranslate2 (CUDA GPU & CPU)."""

    _model_cache: dict[tuple[str, str, str], object] = {}
    _cache_lock = threading.Lock()

    def __init__(
        self,
        model_name: str,
        device: str = "cpu",
        compute_type: str = "int8",
    ) -> None:
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type

    def _get_model(self):
        if importlib.util.find_spec("faster_whisper") is None:
            raise RuntimeError(
                "faster-whisper is not installed. Run: "
                "pip install -r backend/requirements-stt.txt"
            )
        from faster_whisper import WhisperModel

        key = (self.model_name, self.device, self.compute_type)
        with self._cache_lock:
            if key not in self._model_cache:
                self._model_cache.clear()
                self._model_cache[key] = WhisperModel(
                    self.model_name,
                    device=self.device,
                    compute_type=self.compute_type,
                )
            return self._model_cache[key]

    @staticmethod
    def _load_pcm16_wav_as_float32(wav_path: Path):
        """
        Read a 16kHz mono 16-bit PCM WAV via stdlib `wave` -> float32 ndarray.
        Passing a numpy array directly to faster-whisper avoids PyAV `av.open`
        version incompatibilities (e.g. `metadata_errors` removed in PyAV 19+).
        """
        import numpy as np

        with wave.open(str(wav_path), "rb") as wf:
            frames = wf.readframes(wf.getnframes())
        return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0

    def transcribe_chunk(
        self,
        wav_path: Path,
        language: str | None = None,
        initial_prompt: str | None = None,
    ) -> list[TranscribedSegment]:
        model = self._get_model()
        audio = self._load_pcm16_wav_as_float32(wav_path)
        segments_iter, _info = model.transcribe(
            audio,
            language=language or None,
            initial_prompt=initial_prompt or None,
            vad_filter=False,
            no_speech_threshold=0.8,
            condition_on_previous_text=False,
            beam_size=5,
        )
        results: list[TranscribedSegment] = []
        for seg in segments_iter:
            text = (seg.text or "").strip()
            if not text:
                continue
            results.append(
                TranscribedSegment(
                    start_ms=int(round(seg.start * 1000)),
                    end_ms=int(round(seg.end * 1000)),
                    text=text,
                    confidence=getattr(seg, "avg_logprob", None),
                )
            )
        return results


class MlxWhisperEngine:
    """Apple Silicon GPU-accelerated Whisper engine via mlx-whisper (macOS arm64)."""

    _HF_REPOS: dict[str, str] = {
        "tiny": "mlx-community/whisper-tiny-mlx",
        "base": "mlx-community/whisper-base-mlx",
        "small": "mlx-community/whisper-small-mlx",
        "medium": "mlx-community/whisper-medium-mlx",
        "large-v3": "mlx-community/whisper-large-v3-mlx",
        "large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
    }

    def __init__(self, model_name: str) -> None:
        self.model_name = model_name

    @classmethod
    def resolve_hf_repo(cls, model_name: str) -> str:
        if "/" in model_name:
            return model_name
        return cls._HF_REPOS.get(model_name, f"mlx-community/whisper-{model_name}")

    def transcribe_chunk(
        self,
        wav_path: Path,
        language: str | None = None,
        initial_prompt: str | None = None,
    ) -> list[TranscribedSegment]:
        if importlib.util.find_spec("mlx_whisper") is None:
            raise RuntimeError(
                "mlx-whisper is not installed. Run: pip install mlx-whisper"
            )
        import mlx_whisper

        repo = self.resolve_hf_repo(self.model_name)
        audio = FasterWhisperEngine._load_pcm16_wav_as_float32(wav_path)
        result = mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=repo,
            language=language or None,
            initial_prompt=initial_prompt or None,
            no_speech_threshold=0.8,
            condition_on_previous_text=False,
        )
        segments: list[TranscribedSegment] = []
        for seg in result.get("segments", []):
            text = str(seg.get("text", "")).strip()
            if not text:
                continue
            segments.append(
                TranscribedSegment(
                    start_ms=int(round(float(seg["start"]) * 1000)),
                    end_ms=int(round(float(seg["end"]) * 1000)),
                    text=text,
                    confidence=seg.get("avg_logprob"),
                )
            )
        return segments


def resolve_engine(
    model_name: str | None = None,
    device: str | None = None,
) -> TranscriptionEngine:
    """
    Pick the best Whisper engine for the host OS/GPU or honor explicit override.
    """
    chosen_model = model_name or settings.whisper_model
    chosen_device = (device or settings.whisper_device).lower()
    caps = detect_capabilities()

    if chosen_device == "auto":
        chosen_device = caps.recommended_device

    if chosen_device == "mps" and importlib.util.find_spec("mlx_whisper") is not None:
        return MlxWhisperEngine(model_name=chosen_model)

    if chosen_device == "cuda" and caps.cuda_available:
        return FasterWhisperEngine(
            model_name=chosen_model,
            device="cuda",
            compute_type="float16",
        )

    # Cross-platform CPU fallback (Windows, macOS, Linux) using int8 quantization
    return FasterWhisperEngine(
        model_name=chosen_model,
        device="cpu",
        compute_type="int8",
    )
