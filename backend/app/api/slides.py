import asyncio
import json
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.database import get_db
from app.db.models import Lecture, SlideFrame
from app.media.slides import (
    extract_slide_frames,
    get_ocr_status,
    install_ocr_models_sync,
)
from app.schemas.slide import (
    OcrStatusResponse,
    SlideFrameResponse,
    SlideFrameUpdate,
)

router = APIRouter(tags=["slides"])

DbDep = Annotated[AsyncSession, Depends(get_db)]


@router.get("/api/system/ocr/status", response_model=OcrStatusResponse)
async def ocr_status() -> OcrStatusResponse:
    """Report PaddleOCR runtime and downloaded model availability."""
    available, engine, installed = get_ocr_status()
    return OcrStatusResponse(
        available=available,
        engine=engine,
        models_dir=str(settings.ocr_models_dir),
        installed_files=installed,
    )


@router.post("/api/system/ocr/install/stream")
async def install_ocr_stream():
    """Download PaddleOCR ONNX models on demand while streaming NDJSON progress."""
    queue: asyncio.Queue[dict | None] = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def _on_progress(payload: dict) -> None:
        loop.call_soon_threadsafe(queue.put_nowait, payload)

    async def _worker() -> None:
        try:
            await asyncio.to_thread(install_ocr_models_sync, _on_progress)
        except Exception as exc:
            await queue.put({"stage": "error", "detail": str(exc)})
        finally:
            await queue.put(None)

    task = asyncio.create_task(_worker())

    async def _gen():
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield json.dumps(item) + "\n"
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(_gen(), media_type="application/x-ndjson")


@router.get(
    "/api/lectures/{lecture_id}/slides",
    response_model=list[SlideFrameResponse],
)
async def list_lecture_slides(
    lecture_id: str, db: DbDep
) -> list[SlideFrame]:
    """List extracted slide/whiteboard frames ordered by timestamp."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )
    res = await db.execute(
        select(SlideFrame)
        .where(SlideFrame.lecture_id == lecture_id)
        .order_by(SlideFrame.timestamp_ms.asc(), SlideFrame.id.asc())
    )
    return list(res.scalars().all())


@router.post(
    "/api/lectures/{lecture_id}/slides/extract",
    response_model=list[SlideFrameResponse],
)
async def extract_lecture_slides(
    lecture_id: str, db: DbDep
) -> list[SlideFrame]:
    """Extract deduplicated slide frames via FFmpeg and run PaddleOCR."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture or not lecture.media_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture media not found"
        )

    try:
        captured = await extract_slide_frames(Path(lecture.media_path), lecture_id)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Slide capture failed: {exc}",
        ) from exc

    await db.execute(
        delete(SlideFrame).where(SlideFrame.lecture_id == lecture_id)
    )
    rows: list[SlideFrame] = []
    for item in captured:
        row = SlideFrame(
            lecture_id=lecture_id,
            timestamp_ms=item.timestamp_ms,
            image_path=str(item.image_path),
            extracted_text=item.extracted_text,
            is_edited=False,
        )
        db.add(row)
        rows.append(row)

    await db.commit()
    for row in rows:
        await db.refresh(row)
    return rows


@router.get("/api/lectures/{lecture_id}/slides/{slide_id}/image")
async def get_slide_image(lecture_id: str, slide_id: str, db: DbDep):
    """Serve an extracted slide frame image."""
    slide = await db.get(SlideFrame, slide_id)
    if not slide or slide.lecture_id != lecture_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Slide not found"
        )
    img_path = Path(slide.image_path).resolve()
    slides_root = settings.slides_dir.resolve()
    if not img_path.is_relative_to(slides_root) or not img_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Slide image not found"
        )
    return FileResponse(img_path, media_type="image/jpeg")


@router.patch(
    "/api/lectures/{lecture_id}/slides/{slide_id}",
    response_model=SlideFrameResponse,
)
async def update_slide_text(
    lecture_id: str,
    slide_id: str,
    payload: SlideFrameUpdate,
    db: DbDep,
) -> SlideFrame:
    """Update extracted slide/whiteboard text after manual user correction."""
    slide = await db.get(SlideFrame, slide_id)
    if not slide or slide.lecture_id != lecture_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Slide not found"
        )
    slide.extracted_text = payload.extracted_text
    slide.is_edited = True
    await db.commit()
    await db.refresh(slide)
    return slide


@router.delete(
    "/api/lectures/{lecture_id}/slides/{slide_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_slide(lecture_id: str, slide_id: str, db: DbDep) -> None:
    """Delete a captured slide frame and its image file."""
    slide = await db.get(SlideFrame, slide_id)
    if not slide or slide.lecture_id != lecture_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Slide not found"
        )
    img_p = Path(slide.image_path).resolve()
    if img_p.is_relative_to(settings.slides_dir.resolve()):
        img_p.unlink(missing_ok=True)
    await db.delete(slide)
    await db.commit()
