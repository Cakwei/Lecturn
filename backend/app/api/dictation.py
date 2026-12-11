import array
import asyncio
import math
import re
import tempfile
import wave
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, File, Form, HTTPException, UploadFile, status
from pydantic import BaseModel

from app.stt.engine import DecodingOptions, resolve_engine

router = APIRouter(prefix="/api/dictation", tags=["dictation"])

MAX_SNIPPET_BYTES = 1_500_000  # ~45s of 16kHz mono PCM16 WAV
MIN_SNIPPET_RMS = 0.012  # Skip pure room noise / silence before invoking Whisper
MIN_CONFIDENCE_LOGPROB = -0.85

_NON_SPEECH_TAG_RE = re.compile(r"\[[^\]]*\]|\([^\)]*\)|♪+")
_REPEATED_WORD_RE = re.compile(r"\b(\w+)(?:\s+\1){2,}\b", re.IGNORECASE)

HALLUCINATION_PHRASES = frozenset(
    {
        "thank you",
        "thank you.",
        "thanks",
        "thanks.",
        "thanks for watching",
        "thanks for watching.",
        "thank you for watching",
        "thank you for watching.",
        "please subscribe",
        "subscribe",
        "bye",
        "bye.",
        "bye-bye",
        "you",
        "okay",
        "ok",
        "yeah",
        "hmm",
        "hm",
        "uh",
        "um",
        "subtitles by",
        "amara.org",
        "...",
    }
)


def _compute_wav_rms(wav_path: Path) -> tuple[int, float]:
    """Return (frame_count, normalized_rms) for a PCM16 WAV file."""
    with wave.open(str(wav_path), "rb") as wf:
        frames = wf.getnframes()
        if frames == 0:
            return 0, 0.0
        raw = wf.readframes(frames)
        if wf.getsampwidth() != 2:
            # Non-16-bit WAV: skip RMS gating and let engine handle it
            return frames, 1.0
    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])
    if not samples:
        return frames, 0.0
    sum_sq = sum(s * s for s in samples)
    rms = math.sqrt(sum_sq / len(samples)) / 32768.0
    return frames, rms


def _clean_segment_text(raw_text: str) -> str:
    """Strip non-speech tags and reject common Whisper ghosting/repetitions."""
    cleaned = _NON_SPEECH_TAG_RE.sub(" ", raw_text)
    cleaned = " ".join(cleaned.split()).strip()
    if not cleaned:
        return ""
    lowered = cleaned.lower()
    if lowered in HALLUCINATION_PHRASES:
        return ""
    if _REPEATED_WORD_RE.search(lowered):
        return ""
    return cleaned


class DictationTranscribeResponse(BaseModel):
    text: str


@router.post("/transcribe", response_model=DictationTranscribeResponse)
async def transcribe_dictation_snippet(
    audio: Annotated[UploadFile, File(...)],
    prompt: Annotated[str | None, Form()] = None,
    language: Annotated[str | None, Form()] = "en",
) -> DictationTranscribeResponse:
    """
    Transcribe a short 16kHz mono PCM16 WAV microphone snippet for real-time
    teleprompter word-similarity matching using the local Whisper engine.
    """
    data = await audio.read(MAX_SNIPPET_BYTES + 1)
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Empty audio snippet",
        )
    if len(data) > MAX_SNIPPET_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="Audio snippet too large",
        )

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp.write(data)
            tmp_path = Path(tmp.name)

        # Validate WAV container and reject near-silent room-noise clips before STT
        try:
            frames, rms = _compute_wav_rms(tmp_path)
            if frames == 0 or rms < MIN_SNIPPET_RMS:
                return DictationTranscribeResponse(text="")
        except wave.Error as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid WAV audio snippet",
            ) from exc

        safe_prompt = prompt.strip()[:240] if prompt else None
        safe_lang = (language or "en").strip()[:16] or None

        engine = resolve_engine()
        segments = await asyncio.to_thread(
            engine.transcribe_chunk,
            tmp_path,
            safe_lang,
            safe_prompt,
            DecodingOptions(
                beam_size=2,
                vad_filter=True,
                no_speech_threshold=0.72,
                temperature=0.0,
            ),
        )
        kept: list[str] = []
        for seg in segments:
            if seg.confidence is not None and seg.confidence < MIN_CONFIDENCE_LOGPROB:
                continue
            cleaned = _clean_segment_text(seg.text)
            if cleaned:
                kept.append(cleaned)
        return DictationTranscribeResponse(text=" ".join(kept).strip())
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)
