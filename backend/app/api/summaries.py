from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.database import get_db
from app.db.models import Lecture, Summary
from app.schemas.summary import SummaryCreate, SummaryResponse

router = APIRouter(prefix="/api/lectures/{lecture_id}/summaries", tags=["summaries"])

DbDep = Annotated[AsyncSession, Depends(get_db)]


@router.get("", response_model=list[SummaryResponse])
async def list_summaries(lecture_id: str, db: DbDep) -> list[Summary]:
    """List saved summaries for a lecture, newest first."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    res = await db.execute(
        select(Summary)
        .where(Summary.lecture_id == lecture_id)
        .order_by(Summary.created_at.desc())
    )
    return list(res.scalars().all())


@router.post("", response_model=SummaryResponse, status_code=status.HTTP_201_CREATED)
async def create_summary(
    lecture_id: str, payload: SummaryCreate, db: DbDep
) -> Summary:
    """Persist a generated lecture summary."""
    lecture = await db.get(Lecture, lecture_id)
    if not lecture:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Lecture not found"
        )

    summary = Summary(
        lecture_id=lecture_id,
        preset=payload.preset,
        model_name=payload.model_name,
        content_markdown=payload.content_markdown,
    )
    db.add(summary)
    await db.commit()
    await db.refresh(summary)
    return summary


@router.delete("/{summary_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_summary(lecture_id: str, summary_id: str, db: DbDep) -> None:
    """Delete a saved summary."""
    summary = await db.get(Summary, summary_id)
    if not summary or summary.lecture_id != lecture_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Summary not found"
        )

    await db.delete(summary)
    await db.commit()
