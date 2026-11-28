from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field


class SummaryCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    preset: str = Field(default="academic_study_guide", max_length=64)
    model_name: str = Field(..., min_length=1, max_length=120)
    content_markdown: str = Field(..., min_length=1)


class SummaryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    lecture_id: str
    preset: str
    model_name: str
    content_markdown: str
    created_at: datetime
