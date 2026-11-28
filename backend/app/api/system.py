import asyncio

from fastapi import APIRouter, HTTPException, status

from app.core.config import settings
from app.core.hardware import detect_capabilities
from app.media.installer import install_ffmpeg_sync
from app.schemas.system import SystemCapabilitiesResponse

router = APIRouter(prefix="/api/system", tags=["system"])


@router.get("/health")
async def health_check() -> dict[str, str]:
    """Lightweight liveness check for Tauri sidecar & mobile clients."""
    return {"status": "ok", "version": settings.version}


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
