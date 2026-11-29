from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field


class SlideFrameResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    lecture_id: str
    timestamp_ms: int
    extracted_text: str
    is_edited: bool
    created_at: datetime


class SlideFrameUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    extracted_text: str = Field(..., max_length=20_000)


class OcrStatusResponse(BaseModel):
    available: bool
    engine: str
    models_dir: str
    installed_files: list[str]
