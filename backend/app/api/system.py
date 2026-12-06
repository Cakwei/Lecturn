import asyncio
import shutil
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.hardware import detect_capabilities
import app.db.database as db_mod
from app.db.database import get_db, init_db
from app.db.models import Lecture
from app.media.installer import install_ffmpeg_sync
from app.stt.engine import download_whisper_model_sync
from app.schemas.system import (
    ChunkCleanupResponse,
    StorageUsageResponse,
    SystemCapabilitiesResponse,
)

router = APIRouter(prefix="/api/system", tags=["system"])


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for p in path.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            continue
    return total


@router.get("/health")
async def health_check() -> dict[str, str]:
    """Lightweight liveness check for Tauri sidecar & mobile clients."""
    return {"status": "ok", "version": settings.version}


@router.post("/ensure-storage")
async def ensure_storage() -> dict[str, bool]:
    """Verify data directory and SQLite DB exist; recreate them if deleted."""
    db_file = db_mod.engine.url.database
    db_path = (
        Path(db_file)
        if db_file and db_file != ":memory:"
        else settings.db_path
    )
    exists = settings.data_dir.is_dir() and db_path.is_file()
    if not exists:
        await db_mod.engine.dispose()
        await db_mod.init_db()
    return {"recreated": not exists}


@router.get("/capabilities", response_model=SystemCapabilitiesResponse)
async def get_capabilities() -> SystemCapabilitiesResponse:
    """Report host OS, GPU (CUDA/MPS), CPU, and FFmpeg capabilities."""
    caps = detect_capabilities()
    return SystemCapabilitiesResponse(
        app_name=settings.app_name,
        version=settings.version,
        os_name=caps.os_name,
        arch=caps.arch,
        cpu_count=caps.cpu_count,
        ffmpeg_available=caps.ffmpeg_available,
        ffmpeg_path=caps.ffmpeg_path,
        cuda_available=caps.cuda_available,
        mps_available=caps.mps_available,
        recommended_device=caps.recommended_device,
        recommended_compute_type=caps.recommended_compute_type,
        default_whisper_model=settings.whisper_model,
    )


@router.post("/ffmpeg/install")
async def install_ffmpeg() -> dict[str, str]:
    """Download and install FFmpeg on demand into the app's local bin directory."""
    try:
        path = await asyncio.to_thread(install_ffmpeg_sync)
        return {"status": "installed", "ffmpeg_path": str(path)}
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to install FFmpeg: {exc}",
        ) from exc


class SttInstallRequest(BaseModel):
    model: str = Field(default="large-v3-turbo", min_length=1, max_length=120)


@router.post("/stt/install")
async def install_stt_model(payload: SttInstallRequest) -> dict[str, str]:
    """Pre-download a Whisper STT model into the local cache."""
    try:
        resolved = await asyncio.to_thread(download_whisper_model_sync, payload.model)
        return {"status": "installed", "model": resolved}
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to install Whisper model: {exc}",
        ) from exc


@router.get("/storage", response_model=StorageUsageResponse)
async def get_storage_usage() -> StorageUsageResponse:
    """Report disk usage across media, chunks, slides, models, and database."""
    media_bytes = _dir_size_bytes(settings.media_dir)
    chunks_bytes = _dir_size_bytes(settings.chunks_dir)
    slides_bytes = _dir_size_bytes(settings.slides_dir)
    models_bytes = _dir_size_bytes(settings.ocr_models_dir)
    db_file = db_mod.engine.url.database
    db_path = (
        Path(db_file)
        if db_file and db_file != ":memory:"
        else settings.db_path
    )
    db_bytes = db_path.stat().st_size if db_path.is_file() else 0
    total = media_bytes + chunks_bytes + slides_bytes + models_bytes + db_bytes
    return StorageUsageResponse(
        media_bytes=media_bytes,
        chunks_bytes=chunks_bytes,
        slides_bytes=slides_bytes,
        models_bytes=models_bytes,
        db_bytes=db_bytes,
        total_bytes=total,
    )


@router.post("/storage/cleanup-chunks", response_model=ChunkCleanupResponse)
async def cleanup_completed_chunks(
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ChunkCleanupResponse:
    """Remove temporary WAV chunks for lectures that have already completed."""
    res = await db.execute(select(Lecture.id).where(Lecture.status == "completed"))
    completed_ids = list(res.scalars().all())
    cleaned = 0
    freed = 0
    for lec_id in completed_ids:
        chunk_dir = settings.chunks_dir / lec_id
        if chunk_dir.exists():
            freed += _dir_size_bytes(chunk_dir)
            shutil.rmtree(chunk_dir, ignore_errors=True)
            cleaned += 1
    return ChunkCleanupResponse(cleaned_lectures=cleaned, freed_bytes=freed)
