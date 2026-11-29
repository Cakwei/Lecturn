import os
import platform
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_data_dir() -> Path:
    """Return the OS-standard per-user application data directory."""
    app_id = "com.cakwei.lecturn.desktop"
    system = platform.system()
    if system == "Darwin":
        return Path.home() / "Library" / "Application Support" / app_id
    if system == "Windows":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        return base / app_id
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg) if xdg else Path.home() / ".local" / "share"
    return base / app_id


class Settings(BaseSettings):
    """Application settings loaded from environment or .env."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_prefix="LECTURE_TRANSCRIBE_",
        extra="ignore",
    )

    app_name: str = "Lecture Transcribe API"
    version: str = "0.1.0"
    host: str = "127.0.0.1"
    port: int = 8765

    data_dir: Path = _default_data_dir()
    cors_origins: list[str] = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ]

    # Whisper defaults (used in Phase 2)
    whisper_model: str = "large-v3-turbo"
    whisper_device: str = "auto"  # auto | cuda | mps | cpu
    chunk_target_seconds: int = 480  # 8 minutes per chunk
    chunk_overlap_seconds: int = 10

    @property
    def db_path(self) -> Path:
        return self.data_dir / "lecture_transcribe.db"

    @property
    def media_dir(self) -> Path:
        return self.data_dir / "media"

    @property
    def chunks_dir(self) -> Path:
        return self.data_dir / "chunks"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"

    @property
    def bin_dir(self) -> Path:
        return self.data_dir / "bin"

    @property
    def slides_dir(self) -> Path:
        return self.data_dir / "slides"

    @property
    def ocr_models_dir(self) -> Path:
        return self.data_dir / "models" / "ocr"

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.chunks_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        self.bin_dir.mkdir(parents=True, exist_ok=True)
        self.slides_dir.mkdir(parents=True, exist_ok=True)
        self.ocr_models_dir.mkdir(parents=True, exist_ok=True)


settings = Settings()
