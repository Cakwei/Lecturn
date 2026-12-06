import asyncio
import json
import mimetypes
import shutil
from pathlib import Path
from typing import Annotated
from uuid import UUID, uuid4

import aiofiles
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.database import get_db
from app.db.models import Lecture, TranscriptSegment
from app.media.streaming import build_range_response
from app.schemas.lecture import (
    ChunkUploadResponse,
    LectureResponse,
    LectureUpdate,
    LocalLectureCreate,
    TranscriptSegmentResponse,
    TranscriptSegmentUpdate,
)

router = APIRouter(prefix="/api/lectures", tags=["lectures"])

DbDep = Annotated[AsyncSession, Depends(get_db)]

MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024  # 10 GiB
MAX_CHUNK_BYTES = 64 * 1024 * 1024  # 64 MiB
_upload_locks: dict[str, asyncio.Lock] = {}


ALLOWED_MEDIA_EXTENSIONS = {
    ".mp3",
    ".wav",
    ".m4a",
    ".mp4",
    ".mkv",
    ".webm",
    ".ogg",
    ".opus",
    ".flac",
    ".aac",
    ".mov",
    ".m4v",
    ".avi",
    ".wma",
}


def _safe_filename(name: str) -> str:
    return Path(name).name or "lecture.bin"


def _validate_media_filename(name: str) -> None:
    ext = Path(name).suffix.lower()
    if ext not in ALLOWED_MEDIA_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail=f"Unsupported media format '{ext or 'unknown'}'. Allowed: {', '.join(sorted(ALLOWED_MEDIA_EXTENSIONS))}",
        )


def _sanitize_media_mime(raw_mime: str | None, filename: str) -> str:
    candidate = (raw_mime or "").split(";", 1)[0].strip().lower()
    if candidate.startswith(("audio/", "video/")):
        return candidate
    guessed = (mimetypes.guess_type(filename)[0] or "").lower()
    if guessed.startswith(("audio/", "video/")):
        return guessed
    return "application/octet-stream"


@router.get("", response_model=list[LectureResponse])
async def list_lectures(db: DbDep) -> list[Lecture]:
    """List all lectures ordered by most recently created."""
    result = await db.execute(select(Lecture).order_by(Lecture.created_at.desc()))
    return list(result.scalars().all())


@router.post("", response_model=LectureResponse, status_code=status.HTTP_201_CREATED)
async def upload_lecture(
    db: DbDep,
    file: Annotated[UploadFile, File(...)],
    title: Annotated[str, Form(...)],
    course: Annotated[str | None, Form()] = None,
    language: Annotated[str | None, Form()] = None,
) -> Lecture:
    """Direct single-request upload (suitable for desktop/LAN or smaller files)."""
    settings.ensure_dirs()
    lecture_id = str(uuid4())
    safe_name = _safe_filename(file.filename or "lecture.mp3")
    _validate_media_filename(safe_name)
    dest_path = settings.media_dir / f"{lecture_id}_{safe_name}"

    total_bytes = 0
    try:
        async with aiofiles.open(dest_path, "wb") as out:
            while chunk := await file.read(1024 * 1024):
                total_bytes += len(chunk)
                if total_bytes > MAX_UPLOAD_BYTES:
                    await out.close()
                    dest_path.unlink(missing_ok=True)
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail="Uploaded file exceeds maximum allowed size",
                    )
                await out.write(chunk)
    except HTTPException:
        raise
    except Exception as exc:
        dest_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to save uploaded media file",
        ) from exc

    mime_type = _sanitize_media_mime(file.content_type, safe_name)

    lecture = Lecture(
        id=lecture_id,
        title=title.strip(),
        course=course.strip() if course else None,
        original_filename=safe_name,
        media_path=str(dest_path),
        mime_type=mime_type,
        file_size_bytes=total_bytes,
        status="uploaded",
        language=language,
    )
    db.add(lecture)
    await db.commit()
    await db.refresh(lecture)
    return lecture


@router.post(
    "/local", response_model=LectureResponse, status_code=status.HTTP_201_CREATED
)
async def register_local_lecture(
    payload: LocalLectureCreate, db: DbDep
) -> Lecture:
    """Zero-copy import of a local media file for desktop runtime (loopback only)."""
    if settings.host not in ("127.0.0.1", "localhost", "::1"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Zero-copy local path import is disabled on non-loopback servers",
        )
    resolved = Path(payload.file_path).expanduser().resolve()
    if not resolved.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Local media file not found",
        )
    _validate_media_filename(resolved.name)
    file_size = resolved.stat().st_size
    if file_size > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Local media file exceeds maximum allowed size",
        )
    mime_type = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
    lecture = Lecture(
        id=str(uuid4()),
        title=payload.title.strip(),
        course=payload.course.strip() if payload.course else None,
        tags=json.dumps(
            list(dict.fromkeys(t.strip() for t in payload.tags if t.strip()))
        ),
        original_filename=resolved.name,
        media_path=str(resolved),
        mime_type=mime_type,
        file_size_bytes=file_size,
        status="uploaded",
        language=payload.language,
    )
    db.add(lecture)
    await db.commit()
    await db.refresh(lecture)
    return lecture


@router.post("/uploads/init", response_model=ChunkUploadResponse)
async def init_chunked_upload(
    filename: Annotated[str, Form(...)],
    total_bytes: Annotated[int, Form(..., gt=0, le=MAX_UPLOAD_BYTES)],
    title: Annotated[str, Form(...)],
    course: Annotated[str | None, Form()] = None,
    language: Annotated[str | None, Form()] = None,
    mime_type: Annotated[str | None, Form()] = None,
) -> ChunkUploadResponse:
    """Initialize a resumable chunked upload session (for 3+ hour files & mobile)."""
    settings.ensure_dirs()
    upload_id = str(uuid4())
    session_dir = settings.uploads_dir / upload_id
    session_dir.mkdir(parents=True, exist_ok=True)

    safe_name = _safe_filename(filename)
    _validate_media_filename(safe_name)
    resolved_mime = (
        mime_type or mimetypes.guess_type(safe_name)[0] or "application/octet-stream"
    )
    meta = {
        "filename": safe_name,
        "total_bytes": total_bytes,
        "title": title.strip(),
        "course": course.strip() if course else None,
        "language": language,
        "mime_type": resolved_mime,
    }
    async with aiofiles.open(session_dir / "meta.json", "w") as f:
        await f.write(json.dumps(meta))
    (session_dir / "payload.part").touch()

    return ChunkUploadResponse(
        upload_id=upload_id,
        received_bytes=0,
        total_bytes=total_bytes,
        completed=False,
    )


@router.patch("/uploads/{upload_id}", response_model=ChunkUploadResponse)
async def append_upload_chunk(
    upload_id: UUID,
    offset: Annotated[int, Form(..., ge=0)],
    chunk: Annotated[UploadFile, File(...)],
    db: DbDep,
) -> ChunkUploadResponse:
    """Append a byte chunk at `offset`; finalizes the Lecture once all bytes arrive."""
    upload_key = str(upload_id)
    uploads_root = settings.uploads_dir.resolve()
    session_dir = (uploads_root / upload_key).resolve()
    if not session_dir.is_relative_to(uploads_root):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid upload_id"
        )

    lock = _upload_locks.setdefault(upload_key, asyncio.Lock())
    async with lock:
        meta_path = session_dir / "meta.json"
        part_path = session_dir / "payload.part"
        if not meta_path.exists() or not part_path.exists():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Upload session not found",
            )

        async with aiofiles.open(meta_path, "r") as f:
            meta = json.loads(await f.read())

        current_size = part_path.stat().st_size
        if offset != current_size:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Expected offset {current_size}, got {offset}",
            )

        total_bytes = int(meta["total_bytes"])
        chunk_written = 0
        try:
            async with aiofiles.open(part_path, "ab") as out:
                while buf := await chunk.read(1024 * 1024):
                    chunk_written += len(buf)
                    if chunk_written > MAX_CHUNK_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                            detail="Chunk exceeds maximum allowed size",
                        )
                    if current_size + chunk_written > total_bytes:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Chunk exceeds declared total_bytes",
                        )
                    await out.write(buf)
        except Exception:
            with open(part_path, "r+b") as f:
                f.truncate(current_size)
            raise

        received_bytes = part_path.stat().st_size
        if received_bytes < total_bytes:
            return ChunkUploadResponse(
                upload_id=upload_key,
                received_bytes=received_bytes,
                total_bytes=total_bytes,
                completed=False,
            )

        # Finalize lecture record
        lecture_id = str(uuid4())
        dest_path = settings.media_dir / f"{lecture_id}_{meta['filename']}"
        try:
            part_path.rename(dest_path)
        except OSError:
            shutil.move(str(part_path), str(dest_path))
        meta_path.unlink(missing_ok=True)
        shutil.rmtree(session_dir, ignore_errors=True)
        _upload_locks.pop(upload_key, None)
        _upload_locks.pop(upload_key, None)

        lecture = Lecture(
            id=lecture_id,
            title=meta["title"],
            course=meta["course"],
            original_filename=meta["filename"],
            media_path=str(dest_path),
            mime_type=meta["mime_type"],
            file_size_bytes=received_bytes,
            status="uploaded",
            language=meta["language"],
        )
        db.add(lecture)
        await db.commit()

        return ChunkUploadResponse(
            upload_id=upload_key,
            lecture_id=lecture_id,
            received_bytes=received_bytes,
            total_bytes=total_bytes,
            completed=True,
        )


@router.get("/{lecture_id}", response_model=LectureResponse)
async def get_lecture(lecture_id: str, db: DbDep) -> Lecture:
    """Fetch metadata for a single lecture."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )
    return lecture


@router.patch("/{lecture_id}", response_model=LectureResponse)
async def update_lecture(
    lecture_id: str, payload: LectureUpdate, db: DbDep
) -> Lecture:
    """Update lecture title, course, or language."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    for field, value in payload.model_dump(exclude_unset=True).items():
        if field == "title" and value is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Title cannot be null",
            )
        if field == "tags":
            cleaned = list(
                dict.fromkeys(str(t).strip() for t in (value or []) if str(t).strip())
            )
            setattr(lecture, "tags", json.dumps(cleaned))
        elif field == "course":
            setattr(
                lecture,
                "course",
                value.strip() if isinstance(value, str) and value.strip() else None,
            )
        else:
            setattr(lecture, field, value)

    await db.commit()
    await db.refresh(lecture)
    return lecture


@router.delete("/{lecture_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_lecture(lecture_id: str, db: DbDep) -> None:
    """Delete a lecture, its database records, and its media file on disk."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    from app.stt.worker import job_manager

    await job_manager.cancel(lecture_id)

    if lecture.media_path:
        media_p = Path(lecture.media_path).resolve()
        if media_p.is_relative_to(settings.media_dir.resolve()):
            media_p.unlink(missing_ok=True)
    shutil.rmtree(settings.chunks_dir / lecture_id, ignore_errors=True)
    shutil.rmtree(settings.slides_dir / lecture_id, ignore_errors=True)

    await db.delete(lecture)
    await db.commit()


@router.get("/{lecture_id}/media")
async def stream_lecture_media(
    lecture_id: str, request: Request, db: DbDep
):
    """Stream lecture audio/video with HTTP 206 Range support for instant seeking."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture or not lecture.media_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture media not found"
        )
    return build_range_response(request, Path(lecture.media_path), lecture.mime_type)


@router.get("/{lecture_id}/segments", response_model=list[TranscriptSegmentResponse])
async def get_lecture_segments(
    lecture_id: str, db: DbDep
) -> list[TranscriptSegment]:
    """Return ordered transcript segments for a lecture."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    result = await db.execute(
        select(TranscriptSegment)
        .where(TranscriptSegment.lecture_id == lecture_id)
        .order_by(TranscriptSegment.start_ms.asc(), TranscriptSegment.id.asc())
    )
    return list(result.scalars().all())


@router.patch(
    "/{lecture_id}/segments/{segment_id}",
    response_model=TranscriptSegmentResponse,
)
async def update_lecture_segment(
    lecture_id: str,
    segment_id: int,
    payload: TranscriptSegmentUpdate,
    db: DbDep,
) -> TranscriptSegment:
    """Update the text of a single transcript segment."""
    segment = await db.get(TranscriptSegment, segment_id)
    if not segment or segment.lecture_id != lecture_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Transcript segment not found",
        )
    if payload.text is not None:
        segment.text = payload.text
    if payload.speaker is not None:
        segment.speaker = payload.speaker or None
    await db.commit()
    await db.refresh(segment)
    return segment
