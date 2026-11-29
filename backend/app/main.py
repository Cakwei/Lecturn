import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.ai_proxy import router as ai_router
from app.api.lectures import router as lectures_router
from app.api.slides import router as slides_router
from app.api.summaries import router as summaries_router
from app.api.system import router as system_router
from app.api.transcription import router as transcription_router
from app.core.config import settings
from app.db.database import init_db
from app.media.installer import find_ffmpeg_binary


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Ensure data directories, PATH for FFmpeg, and SQLite schema exist on startup."""
    await init_db()
    ffmpeg_bin = find_ffmpeg_binary()
    if ffmpeg_bin:
        bin_dir = str(Path(ffmpeg_bin).parent)
        current_path = os.environ.get("PATH", "")
        if bin_dir not in current_path.split(os.pathsep):
            os.environ["PATH"] = (
                f"{bin_dir}{os.pathsep}{current_path}" if current_path else bin_dir
            )
    yield


def create_app() -> FastAPI:
    app = FastAPI(
        title=settings.app_name,
        version=settings.version,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "X-API-Key"],
    )

    app.include_router(system_router)
    app.include_router(ai_router)
    app.include_router(lectures_router)
    app.include_router(slides_router)
    app.include_router(summaries_router)
    app.include_router(transcription_router)
    return app


app = create_app()
