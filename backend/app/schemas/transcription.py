from pydantic import BaseModel, Field


class TranscribeRequest(BaseModel):
    model: str | None = Field(default=None, max_length=120)
    device: str | None = Field(default=None, max_length=32)  # auto | cuda | mps | cpu
    compute_type: str | None = Field(default=None, max_length=16)  # auto | int8 | float16 | float32
    language: str | None = Field(default=None, max_length=16)
    vocabulary_prompt: str | None = Field(default=None, max_length=2000)
    diarize: bool = False
    vad_filter: bool = False
    beam_size: int = Field(default=5, ge=1, le=10)
    no_speech_threshold: float = Field(default=0.8, ge=0.0, le=1.0)
    condition_on_previous_text: bool = False
    temperature: float | None = Field(default=None, ge=0.0, le=1.0)


class TranscriptionProgressResponse(BaseModel):
    lecture_id: str
    status: str
    total_chunks: int
    completed_chunks: int
    failed_chunks: int
    percent: float
    error_message: str | None = None
