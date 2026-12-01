from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.database import get_db
from app.db.models import AudioChunk, Lecture
from app.schemas.transcription import (
    TranscribeRequest,
    TranscriptionProgressResponse,
)
from app.stt.engine import DecodingOptions
from app.stt.worker import job_manager

router = APIRouter(prefix="/api/lectures/{lecture_id}", tags=["transcription"])

DbDep = Annotated[AsyncSession, Depends(get_db)]


async def _get_progress(
    lecture_id: str, db: AsyncSession
) -> TranscriptionProgressResponse:
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    res = await db.execute(
        select(AudioChunk).where(AudioChunk.lecture_id == lecture_id)
    )
    chunks = list(res.scalars().all())
    total = len(chunks)
    completed = sum(1 for c in chunks if c.status == "completed")
    failed = sum(1 for c in chunks if c.status == "failed")
    percent = (
        100.0
        if lecture.status == "completed"
        else (round((completed / total) * 100, 1) if total > 0 else 0.0)
    )

    return TranscriptionProgressResponse(
        lecture_id=lecture_id,
        status=lecture.status,
        total_chunks=total,
        completed_chunks=completed,
        failed_chunks=failed,
        percent=percent,
        error_message=lecture.error_message,
    )


@router.post("/transcribe", response_model=TranscriptionProgressResponse)
async def start_transcription(
    lecture_id: str,
    db: DbDep,
    payload: TranscribeRequest | None = None,
) -> TranscriptionProgressResponse:
    """Start or resume chunked Whisper transcription for a lecture."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )
    if not lecture.media_path:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Lecture has no uploaded media",
        )

    req = payload or TranscribeRequest()
    is_retranscribe = lecture.status == "completed"
    if lecture.status not in ("chunking", "transcribing"):
        lecture.status = "transcribing"
        lecture.error_message = None
    if req.vocabulary_prompt is not None:
        lecture.vocabulary_prompt = req.vocabulary_prompt.strip() or None
    await db.commit()

    await job_manager.start(
        lecture_id=lecture_id,
        model_name=req.model,
        device=req.device,
        compute_type=req.compute_type,
        language=req.language,
        vocabulary_prompt=req.vocabulary_prompt,
        diarize=req.diarize,
        retranscribe=is_retranscribe,
        decoding_options=DecodingOptions(
            vad_filter=req.vad_filter,
            beam_size=req.beam_size,
            no_speech_threshold=req.no_speech_threshold,
            condition_on_previous_text=req.condition_on_previous_text,
            temperature=req.temperature,
        ),
    )
    return await _get_progress(lecture_id, db)


@router.post("/pause", response_model=TranscriptionProgressResponse)
async def pause_transcription(
    lecture_id: str, db: DbDep
) -> TranscriptionProgressResponse:
    """Request the active transcription job to pause at the next chunk boundary."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )
    job_manager.request_pause(lecture_id)
    return await _get_progress(lecture_id, db)


@router.get("/progress", response_model=TranscriptionProgressResponse)
async def get_transcription_progress(
    lecture_id: str, db: DbDep
) -> TranscriptionProgressResponse:
    """Get current chunk progress and status for a lecture."""
    return await _get_progress(lecture_id, db)


@router.get("/events")
async def stream_transcription_events(lecture_id: str, db: DbDep):
    """Stream live transcription progress via Server-Sent Events (SSE)."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    return StreamingResponse(
        job_manager.event_stream(lecture_id),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
        },
    )
