import asyncio
import inspect
import json
from collections import defaultdict
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select

import app.db.database as db_mod
from app.core.config import settings
from app.db.models import AudioChunk, Lecture, TranscriptSegment
from app.media.chunker import (
    compute_chunk_boundaries,
    extract_wav_chunk,
    probe_and_detect_silences,
)
from app.stt.diarize import assign_speakers
from app.stt.engine import DecodingOptions, TranscriptionEngine, resolve_engine

EngineFactory = Callable[[str | None, str | None], TranscriptionEngine]


class TranscriptionJobManager:
    """Manages background chunked transcription jobs with pause/resume & SSE events."""

    def __init__(self) -> None:
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._pause_flags: set[str] = set()
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = defaultdict(
            set
        )
        self.engine_factory: EngineFactory = resolve_engine

    def is_running(self, lecture_id: str) -> bool:
        task = self._tasks.get(lecture_id)
        return task is not None and not task.done()

    def subscribe(self, lecture_id: str) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=256)
        self._subscribers[lecture_id].add(queue)
        return queue

    def unsubscribe(
        self, lecture_id: str, queue: asyncio.Queue[dict[str, Any]]
    ) -> None:
        subs = self._subscribers.get(lecture_id)
        if subs:
            subs.discard(queue)
            if not subs:
                self._subscribers.pop(lecture_id, None)

    async def _emit(self, lecture_id: str, event: str, data: dict[str, Any]) -> None:
        payload = {"event": event, "data": data}
        for queue in list(self._subscribers.get(lecture_id, ())):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            await queue.put(payload)

    async def start(
        self,
        lecture_id: str,
        model_name: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
        language: str | None = None,
        vocabulary_prompt: str | None = None,
        diarize: bool = False,
        retranscribe: bool = False,
        decoding_options: DecodingOptions | None = None,
    ) -> None:
        """Start or resume transcription for `lecture_id`."""
        self._pause_flags.discard(lecture_id)
        if self.is_running(lecture_id):
            return

        task = asyncio.create_task(
            self._run_job(
                lecture_id,
                model_name,
                device,
                language,
                vocabulary_prompt,
                diarize,
                retranscribe,
                compute_type,
                decoding_options,
            ),
            name=f"transcribe-{lecture_id}",
        )
        self._tasks[lecture_id] = task

    def request_pause(self, lecture_id: str) -> bool:
        """Signal an active job to pause after the current chunk finishes."""
        if not self.is_running(lecture_id):
            return False
        self._pause_flags.add(lecture_id)
        return True

    async def cancel(self, lecture_id: str) -> None:
        """Cancel and await any active transcription job for `lecture_id`."""
        self._pause_flags.discard(lecture_id)
        task = self._tasks.pop(lecture_id, None)
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _prepare_chunks(self, lecture: Lecture, db) -> list[AudioChunk]:
        """Return existing chunks if resuming, or probe & plan new chunks."""
        existing_res = await db.execute(
            select(AudioChunk)
            .where(AudioChunk.lecture_id == lecture.id)
            .order_by(AudioChunk.chunk_index.asc())
        )
        existing = list(existing_res.scalars().all())
        if existing:
            return existing

        if not lecture.media_path:
            raise RuntimeError("Lecture has no media file on disk")

        media_path = Path(lecture.media_path)
        lecture.status = "chunking"
        lecture.error_message = None
        await db.commit()
        await self._emit(
            lecture.id,
            "status",
            {"lecture_id": lecture.id, "status": "chunking"},
        )

        duration_ms, silences = await probe_and_detect_silences(media_path)
        lecture.duration_ms = duration_ms
        windows = compute_chunk_boundaries(duration_ms, silences)

        chunk_dir = settings.chunks_dir / lecture.id
        chunk_dir.mkdir(parents=True, exist_ok=True)

        chunks: list[AudioChunk] = []
        for w in windows:
            chunk = AudioChunk(
                lecture_id=lecture.id,
                chunk_index=w.index,
                file_path=str(chunk_dir / f"chunk_{w.index:04d}.wav"),
                offset_ms=w.start_ms,
                duration_ms=w.duration_ms,
                status="pending",
            )
            db.add(chunk)
            chunks.append(chunk)

        await db.commit()
        return chunks

    async def _run_job(
        self,
        lecture_id: str,
        model_name: str | None,
        device: str | None,
        language: str | None,
        vocabulary_prompt: str | None = None,
        diarize: bool = False,
        retranscribe: bool = False,
        compute_type: str | None = None,
        decoding_options: DecodingOptions | None = None,
    ) -> None:
        try:
            async with db_mod.async_session_factory() as db:
                lecture = await db.get(Lecture, lecture_id)
                if not lecture:
                    return

                if language:
                    lecture.language = language
                if vocabulary_prompt is not None:
                    lecture.vocabulary_prompt = vocabulary_prompt.strip() or None
                effective_prompt = lecture.vocabulary_prompt

                chunks = await self._prepare_chunks(lecture, db)
                if retranscribe:
                    for c in chunks:
                        c.status = "pending"
                        c.error_message = None
                    await db.commit()
                total_chunks = len(chunks)

                lecture.status = "transcribing"
                lecture.error_message = None
                await db.commit()
                await self._emit(
                    lecture_id,
                    "status",
                    {
                        "lecture_id": lecture_id,
                        "status": "transcribing",
                        "total_chunks": total_chunks,
                    },
                )

                factory_params = inspect.signature(self.engine_factory).parameters
                if "compute_type" in factory_params:
                    engine = self.engine_factory(model_name, device, compute_type)
                else:
                    engine = self.engine_factory(model_name, device)
                media_path = Path(lecture.media_path or "")

                for chunk in chunks:
                    if lecture_id in self._pause_flags:
                        lecture.status = "paused"
                        await db.commit()
                        await self._emit(
                            lecture_id,
                            "paused",
                            {"lecture_id": lecture_id, "status": "paused"},
                        )
                        return

                    if chunk.status == "completed":
                        continue

                    chunk.status = "processing"
                    chunk.error_message = None
                    await db.commit()

                    wav_path = Path(chunk.file_path)
                    if not wav_path.exists():
                        await extract_wav_chunk(
                            media_path=media_path,
                            out_wav_path=wav_path,
                            start_ms=chunk.offset_ms,
                            duration_ms=chunk.duration_ms,
                        )

                    # Run blocking Whisper inference in worker thread
                    sig_params = inspect.signature(engine.transcribe_chunk).parameters
                    if "options" in sig_params:
                        segments = await asyncio.to_thread(
                            engine.transcribe_chunk,
                            wav_path,
                            lecture.language,
                            effective_prompt,
                            decoding_options,
                        )
                    elif "initial_prompt" in sig_params:
                        segments = await asyncio.to_thread(
                            engine.transcribe_chunk,
                            wav_path,
                            lecture.language,
                            effective_prompt,
                        )
                    else:
                        segments = await asyncio.to_thread(
                            engine.transcribe_chunk,
                            wav_path,
                            lecture.language,
                        )

                    speakers: list[str | None] = (
                        await asyncio.to_thread(assign_speakers, wav_path, segments)
                        if diarize and segments
                        else [None for _ in segments]
                    )

                    # Idempotent segment replacement for this chunk
                    await db.execute(
                        delete(TranscriptSegment).where(
                            TranscriptSegment.lecture_id == lecture_id,
                            TranscriptSegment.chunk_index == chunk.chunk_index,
                        )
                    )
                    for seg, spk in zip(segments, speakers, strict=True):
                        db.add(
                            TranscriptSegment(
                                lecture_id=lecture_id,
                                chunk_index=chunk.chunk_index,
                                start_ms=chunk.offset_ms + seg.start_ms,
                                end_ms=chunk.offset_ms + seg.end_ms,
                                text=seg.text,
                                speaker=spk,
                                confidence=seg.confidence,
                            )
                        )

                    chunk.status = "completed"
                    await db.commit()

                    completed_count = sum(1 for c in chunks if c.status == "completed")
                    await self._emit(
                        lecture_id,
                        "chunk_done",
                        {
                            "lecture_id": lecture_id,
                            "chunk_index": chunk.chunk_index,
                            "completed_chunks": completed_count,
                            "total_chunks": total_chunks,
                            "percent": round(
                                (completed_count / total_chunks) * 100, 1
                            )
                            if total_chunks
                            else 100.0,
                        },
                    )

                lecture.status = "completed"
                await db.commit()
                await self._emit(
                    lecture_id,
                    "completed",
                    {
                        "lecture_id": lecture_id,
                        "status": "completed",
                        "total_chunks": total_chunks,
                    },
                )
        except Exception as exc:
            async with db_mod.async_session_factory() as err_db:
                lecture = await err_db.get(Lecture, lecture_id)
                if lecture:
                    lecture.status = "failed"
                    lecture.error_message = str(exc)
                    await err_db.commit()
            await self._emit(
                lecture_id,
                "error",
                {"lecture_id": lecture_id, "status": "failed", "detail": str(exc)},
            )
        finally:
            self._pause_flags.discard(lecture_id)
            self._tasks.pop(lecture_id, None)

    async def event_stream(self, lecture_id: str) -> AsyncIterator[str]:
        """Yield SSE-formatted frames for a lecture's transcription progress."""
        queue = self.subscribe(lecture_id)
        try:
            while True:
                item = await queue.get()
                event_name = item["event"]
                data_json = json.dumps(item["data"])
                yield f"event: {event_name}\ndata: {data_json}\n\n"
                if event_name in {"completed", "paused", "error"}:
                    break
        finally:
            self.unsubscribe(lecture_id, queue)


job_manager = TranscriptionJobManager()
