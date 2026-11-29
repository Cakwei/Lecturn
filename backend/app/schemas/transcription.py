from pydantic import BaseModel, Field


class TranscribeRequest(BaseModel):
    model: str | None = Field(default=None, max_length=120)
    device: str | None = Field(default=None, max_length=32)  # auto | cuda | mps | cpu
    language: str | None = Field(default=None, max_length=16)
    vocabulary_prompt: str | None = Field(default=None, max_length=2000)
    diarize: bool = False


class TranscriptionProgressResponse(BaseModel):
    lecture_id: str
    status: str
    total_chunks: int
    completed_chunks: int
    failed_chunks: int
    percent: float
    error_message: str | None = None
