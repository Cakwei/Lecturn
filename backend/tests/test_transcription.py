import asyncio
import struct
import wave
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import settings
from app.db.database import Base, build_database_url
from app.db.models import AudioChunk, Lecture
from app.main import create_app
from app.media.chunker import (
    compute_chunk_boundaries,
    parse_duration_ms,
    parse_silence_midpoints_ms,
    resolve_ffmpeg_path,
)
from app.stt.engine import TranscribedSegment
from app.stt.worker import job_manager


def _write_silent_wav(path: Path, duration_sec: float = 1.0, rate: int = 16000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = int(duration_sec * rate)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(struct.pack("<" + "h" * frames, *([0] * frames)))


def test_ffmpeg_stderr_parsers():
    sample = (
        "Input #0, mp3, from 'lecture.mp3':\n"
        "  Duration: 03:15:30.50, start: 0.000000, bitrate: 128 kb/s\n"
        "[silencedetect @ 0x1] silence_start: 478.2\n"
        "[silencedetect @ 0x1] silence_end: 480.2 | silence_duration: 2.0\n"
    )
    assert parse_duration_ms(sample) == (3 * 3600 + 15 * 60 + 30.5) * 1000
    assert parse_silence_midpoints_ms(sample) == [479_200]


def test_compute_chunk_boundaries_long_lecture():
    # 3.5 hours = 12,600,000 ms, 8-minute target (480,000 ms), 10s overlap
    total_ms = 12_600_000
    silences = [475_000, 962_000, 1_445_000]
    windows = compute_chunk_boundaries(
        total_duration_ms=total_ms,
        silence_midpoints_ms=silences,
        target_ms=480_000,
        overlap_ms=10_000,
    )
    assert len(windows) >= 25
    assert windows[0].start_ms == 0
    assert windows[0].end_ms == 475_000 + 10_000  # snapped to first silence + overlap
    assert windows[1].start_ms == 475_000
    assert windows[-1].end_ms == total_ms


def test_resolve_managed_ffmpeg(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    settings.ensure_dirs()
    from app.media.installer import managed_ffmpeg_path

    fake_bin = managed_ffmpeg_path()
    fake_bin.write_text("#!/bin/sh\n")
    assert resolve_ffmpeg_path() == str(fake_bin)


def test_select_btbn_asset_url():
    from app.media.installer import select_btbn_asset_url

    release = {
        "assets": [
            {
                "name": "ffmpeg-n7.1-latest-win64-gpl-shared-7.1.zip",
                "browser_download_url": "https://example.com/shared.zip",
            },
            {
                "name": "ffmpeg-n7.1-latest-win64-gpl-7.1.zip",
                "browser_download_url": "https://example.com/static-win64.zip",
            },
        ]
    }
    assert (
        select_btbn_asset_url(release, "win64-gpl-7.1.zip")
        == "https://example.com/static-win64.zip"
    )
    # Also matches generic suffix while skipping -shared builds
    release2 = {
        "assets": [
            {
                "name": "ffmpeg-master-latest-win64-gpl.zip",
                "browser_download_url": "https://example.com/master-win64.zip",
            }
        ]
    }
    assert (
        select_btbn_asset_url(release2, "win64-gpl.zip")
        == "https://example.com/master-win64.zip"
    )


def test_load_pcm16_wav_as_float32(tmp_path: Path):
    from app.stt.engine import FasterWhisperEngine

    wav_file = tmp_path / "sample.wav"
    _write_silent_wav(wav_file, duration_sec=0.1, rate=16000)
    arr = FasterWhisperEngine._load_pcm16_wav_as_float32(wav_file)
    assert arr.shape == (1600,)
    assert str(arr.dtype) == "float32"


def test_mlx_repo_resolution():
    from app.stt.engine import MlxWhisperEngine

    assert (
        MlxWhisperEngine.resolve_hf_repo("large-v3-turbo")
        == "mlx-community/whisper-large-v3-turbo"
    )
    assert (
        MlxWhisperEngine.resolve_hf_repo("large-v3")
        == "mlx-community/whisper-large-v3-mlx"
    )
    assert MlxWhisperEngine.resolve_hf_repo("custom/repo") == "custom/repo"


@pytest.mark.asyncio
async def test_transcription_pipeline_and_resume(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    settings.ensure_dirs()

    test_engine = create_async_engine(build_database_url(str(tmp_path / "test.db")))
    test_session_factory = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    import app.db.database as db_mod

    monkeypatch.setattr(db_mod, "engine", test_engine)
    monkeypatch.setattr(db_mod, "async_session_factory", test_session_factory)

    # Seed a lecture with 2 pre-planned chunks: chunk 0 already completed, chunk 1 pending
    wav_path = tmp_path / "media" / "lec1.wav"
    _write_silent_wav(wav_path, duration_sec=0.5)
    chunk0_wav = tmp_path / "chunks" / "lec-1" / "chunk_0000.wav"
    chunk1_wav = tmp_path / "chunks" / "lec-1" / "chunk_0001.wav"
    _write_silent_wav(chunk0_wav, duration_sec=0.2)
    _write_silent_wav(chunk1_wav, duration_sec=0.2)

    async with test_session_factory() as db:
        db.add(
            Lecture(
                id="lec-1",
                title="3hr Physics",
                original_filename="lec1.wav",
                media_path=str(wav_path),
                mime_type="audio/wav",
                file_size_bytes=wav_path.stat().st_size,
                duration_ms=600_000,
                status="paused",
            )
        )
        db.add(
            AudioChunk(
                lecture_id="lec-1",
                chunk_index=0,
                file_path=str(chunk0_wav),
                offset_ms=0,
                duration_ms=300_000,
                status="completed",
            )
        )
        db.add(
            AudioChunk(
                lecture_id="lec-1",
                chunk_index=1,
                file_path=str(chunk1_wav),
                offset_ms=300_000,
                duration_ms=300_000,
                status="pending",
            )
        )
        await db.commit()

    processed_paths: list[str] = []

    class FakeEngine:
        def transcribe_chunk(self, wav_path: Path, language: str | None = None):
            processed_paths.append(wav_path.name)
            return [
                TranscribedSegment(
                    start_ms=1_500,
                    end_ms=4_200,
                    text="Quantum entanglement explanation.",
                    confidence=-0.12,
                )
            ]

    monkeypatch.setattr(job_manager, "engine_factory", lambda _m, _d: FakeEngine())

    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        res = await client.post("/api/lectures/lec-1/transcribe", json={"device": "cpu"})
        assert res.status_code == 200

        # Wait briefly for background asyncio task to finish
        for _ in range(30):
            prog = await client.get("/api/lectures/lec-1/progress")
            if prog.json()["status"] == "completed":
                break
            await asyncio.sleep(0.05)

        prog_body = prog.json()
        assert prog_body["status"] == "completed"
        assert prog_body["completed_chunks"] == 2
        assert prog_body["percent"] == 100.0

        # Chunk 0 was skipped because it was already completed!
        assert processed_paths == ["chunk_0001.wav"]

        segs = await client.get("/api/lectures/lec-1/segments")
        assert segs.status_code == 200
        items = segs.json()
        assert len(items) == 1
        # Global timestamp = chunk1 offset (300_000) + segment start (1_500)
        assert items[0]["start_ms"] == 301_500
        assert items[0]["end_ms"] == 304_200
        assert items[0]["text"] == "Quantum entanglement explanation."

    await test_engine.dispose()


def test_acoustic_diarizer_assigns_speakers(tmp_path: Path):
    from app.stt.diarize import assign_speakers
    from app.stt.engine import TranscribedSegment

    wav_file = tmp_path / "diarize.wav"
    _write_silent_wav(wav_file, duration_sec=0.2, rate=16000)
    segs = [
        TranscribedSegment(start_ms=0, end_ms=90, text="Hello class"),
        TranscribedSegment(start_ms=100, end_ms=190, text="Any questions?"),
    ]
    labels = assign_speakers(wav_file, segs)
    assert len(labels) == 2
    assert all(lbl in ("Speaker 1", "Speaker 2") for lbl in labels)


@pytest.mark.asyncio
async def test_retranscribe_toggles_diarization(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

    import app.db.database as db_mod
    from app.core.config import settings
    from app.db.database import Base, build_database_url
    from app.db.models import AudioChunk, Lecture
    from app.main import create_app
    from app.stt.engine import TranscribedSegment
    from app.stt.worker import job_manager

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    settings.ensure_dirs()

    test_engine = create_async_engine(build_database_url(str(tmp_path / "test.db")))
    test_session_factory = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    monkeypatch.setattr(db_mod, "engine", test_engine)
    monkeypatch.setattr(db_mod, "async_session_factory", test_session_factory)

    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    media_file = tmp_path / "lecture.wav"
    _write_silent_wav(media_file, duration_sec=0.2, rate=16000)
    chunk_wav = settings.chunks_dir / "lec-retrans" / "chunk_0000.wav"
    chunk_wav.parent.mkdir(parents=True, exist_ok=True)
    _write_silent_wav(chunk_wav, duration_sec=0.2, rate=16000)

    async with test_session_factory() as db:
        db.add(
            Lecture(
                id="lec-retrans",
                title="Re-transcribe Test",
                original_filename="lecture.wav",
                media_path=str(media_file),
                status="completed",
            )
        )
        db.add(
            AudioChunk(
                lecture_id="lec-retrans",
                chunk_index=0,
                file_path=str(chunk_wav),
                offset_ms=0,
                duration_ms=200,
                status="completed",
            )
        )
        await db.commit()

    class FakeEngine:
        def transcribe_chunk(self, wav_path: Path, language: str | None = None):
            return [TranscribedSegment(start_ms=0, end_ms=150, text="Hello world")]

    monkeypatch.setattr(job_manager, "engine_factory", lambda _m, _d: FakeEngine())

    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 1. Re-transcribe with diarize=True -> adds speaker
        r1 = await client.post("/api/lectures/lec-retrans/transcribe", json={"diarize": True})
        assert r1.status_code == 200
        for _ in range(30):
            prog = await client.get("/api/lectures/lec-retrans/progress")
            if prog.json()["status"] == "completed":
                break
            await asyncio.sleep(0.05)

        segs1 = (await client.get("/api/lectures/lec-retrans/segments")).json()
        assert segs1[0]["speaker"] == "Speaker 1"

        # 2. Re-transcribe with diarize=False -> removes speaker
        r2 = await client.post("/api/lectures/lec-retrans/transcribe", json={"diarize": False})
        assert r2.status_code == 200
        for _ in range(30):
            prog = await client.get("/api/lectures/lec-retrans/progress")
            if prog.json()["status"] == "completed":
                break
            await asyncio.sleep(0.05)

        segs2 = (await client.get("/api/lectures/lec-retrans/segments")).json()
        assert segs2[0]["speaker"] is None

    await test_engine.dispose()


def test_diarizer_edge_cases(tmp_path: Path):
    import numpy as np

    from app.stt.diarize import assign_speakers

    rate = 16000
    # 1. Empty and single-segment inputs
    silent_wav = tmp_path / "silent.wav"
    with wave.open(str(silent_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(np.zeros(rate, dtype=np.int16).tobytes())

    assert assign_speakers(silent_wav, []) == []
    assert assign_speakers(
        silent_wav, [TranscribedSegment(start_ms=0, end_ms=500, text="one")]
    ) == ["Speaker 1"]

    # 2. Single-speaker recording with varying amplitude should stay 1 speaker
    t = np.linspace(0, 4.0, rate * 4, endpoint=False)
    mono = (0.3 * np.sin(2 * np.pi * 190 * t) + 0.1 * np.sin(2 * np.pi * 380 * t))
    mono[rate : rate * 2] *= 0.4  # quieter middle section, same speaker
    pcm = (mono * 32767).astype(np.int16).tobytes()
    single_wav = tmp_path / "single.wav"
    with wave.open(str(single_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(pcm)

    segs = [
        TranscribedSegment(start_ms=0, end_ms=900, text="a"),
        TranscribedSegment(start_ms=1000, end_ms=1900, text="b"),
        TranscribedSegment(start_ms=2000, end_ms=2900, text="c"),
        TranscribedSegment(start_ms=3000, end_ms=3900, text="d"),
    ]
    labels = assign_speakers(single_wav, segs)
    assert labels == ["Speaker 1", "Speaker 1", "Speaker 1", "Speaker 1"]
