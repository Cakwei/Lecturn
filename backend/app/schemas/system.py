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
