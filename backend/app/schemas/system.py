from pydantic import BaseModel


class SystemCapabilitiesResponse(BaseModel):
    app_name: str
    version: str
    os_name: str
    arch: str
    cpu_count: int
    ffmpeg_available: bool
    ffmpeg_path: str | None
    cuda_available: bool
    mps_available: bool
    recommended_device: str
    recommended_compute_type: str
    default_whisper_model: str


class StorageUsageResponse(BaseModel):
    media_bytes: int
    chunks_bytes: int
    slides_bytes: int
    models_bytes: int
    db_bytes: int
    total_bytes: int


class ChunkCleanupResponse(BaseModel):
    cleaned_lectures: int
    freed_bytes: int
