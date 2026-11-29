from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field


class LectureCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    title: str = Field(..., min_length=1, max_length=255)
    course: str | None = Field(default=None, max_length=120)
    language: str | None = Field(default=None, max_length=16)


class LectureUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    title: str | None = Field(default=None, min_length=1, max_length=255)
    course: str | None = Field(default=None, max_length=120)
    language: str | None = Field(default=None, max_length=16)
    vocabulary_prompt: str | None = Field(default=None, max_length=2000)


class LectureResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    course: str | None
    original_filename: str
    mime_type: str
    file_size_bytes: int
    duration_ms: int | None
    status: str
    error_message: str | None
    language: str | None
    vocabulary_prompt: str | None = None
    created_at: datetime
    updated_at: datetime


class ChunkUploadResponse(BaseModel):
    upload_id: str
    lecture_id: str | None = None
    received_bytes: int
    total_bytes: int
    completed: bool


class TranscriptSegmentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    lecture_id: str
    chunk_index: int
    start_ms: int
    end_ms: int
    text: str
    speaker: str | None
    confidence: float | None


class TranscriptSegmentUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    text: str | None = Field(default=None, min_length=1)
    speaker: str | None = Field(default=None, max_length=80)
