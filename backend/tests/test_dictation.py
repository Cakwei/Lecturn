import array
import io
import wave
from unittest.mock import MagicMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from app.main import app
from app.stt.engine import TranscribedSegment


def _make_wav_bytes(frames: int = 1600, amplitude: int = 4000) -> bytes:
    buf = io.BytesIO()
    samples = array.array("h", [amplitude if i % 2 == 0 else -amplitude for i in range(frames)])
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(samples.tobytes())
    return buf.getvalue()


@pytest.mark.asyncio
async def test_dictation_transcribe_returns_text_and_validates_wav() -> None:
    mock_engine = MagicMock()
    mock_engine.transcribe_chunk.return_value = [
        TranscribedSegment(start_ms=0, end_ms=900, text="gradient descent", confidence=-0.2)
    ]

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        with patch("app.api.dictation.resolve_engine", return_value=mock_engine):
            resp = await client.post(
                "/api/dictation/transcribe",
                files={"audio": ("clip.wav", _make_wav_bytes(), "audio/wav")},
                data={"prompt": "MediaPlayer.tsx", "language": "en"},
            )
            assert resp.status_code == 200
            assert resp.json() == {"text": "gradient descent"}
            mock_engine.transcribe_chunk.assert_called_once()

        # Near-silent room noise should be gated out before calling Whisper
        mock_engine.reset_mock()
        with patch("app.api.dictation.resolve_engine", return_value=mock_engine):
            silent = await client.post(
                "/api/dictation/transcribe",
                files={"audio": ("silent.wav", _make_wav_bytes(amplitude=50), "audio/wav")},
            )
            assert silent.status_code == 200
            assert silent.json() == {"text": ""}
            mock_engine.transcribe_chunk.assert_not_called()

        # Low-confidence, tag, repetition, and known hallucination phrases should be filtered out
        mock_engine.transcribe_chunk.return_value = [
            TranscribedSegment(start_ms=0, end_ms=500, text="Thank you.", confidence=-0.4),
            TranscribedSegment(start_ms=500, end_ms=900, text="random noise", confidence=-1.2),
            TranscribedSegment(start_ms=900, end_ms=1100, text="[Music] ♪", confidence=-0.2),
            TranscribedSegment(start_ms=1100, end_ms=1400, text="you you you", confidence=-0.3),
        ]
        with patch("app.api.dictation.resolve_engine", return_value=mock_engine):
            filtered = await client.post(
                "/api/dictation/transcribe",
                files={"audio": ("clip.wav", _make_wav_bytes(), "audio/wav")},
            )
            assert filtered.status_code == 200
            assert filtered.json() == {"text": ""}

        # Invalid WAV should return 400
        bad = await client.post(
            "/api/dictation/transcribe",
            files={"audio": ("bad.wav", b"not-a-wav", "audio/wav")},
        )
        assert bad.status_code == 400

        # Empty upload should return 400
        empty = await client.post(
            "/api/dictation/transcribe",
            files={"audio": ("empty.wav", b"", "audio/wav")},
        )
        assert empty.status_code == 400
