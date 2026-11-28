from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import settings
from app.db.database import Base, build_database_url
from app.main import create_app


@pytest.fixture
async def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    settings.ensure_dirs()

    test_engine = create_async_engine(build_database_url(str(tmp_path / "test.db")))
    test_session_factory = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    import app.db.database as db_mod

    monkeypatch.setattr(db_mod, "engine", test_engine)
    monkeypatch.setattr(db_mod, "async_session_factory", test_session_factory)

    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as ac:
        yield ac

    await test_engine.dispose()


@pytest.mark.asyncio
async def test_summary_crud(client: AsyncClient):
    upload = await client.post(
        "/api/lectures",
        data={"title": "Linear Algebra"},
        files={"file": ("la.mp3", b"audio", "audio/mpeg")},
    )
    lecture_id = upload.json()["id"]

    created = await client.post(
        f"/api/lectures/{lecture_id}/summaries",
        json={
            "preset": "academic_study_guide",
            "model_name": "gemini-2.5-flash",
            "content_markdown": "# Study Guide\n\n- Eigenvalues at [00:12:00]",
        },
    )
    assert created.status_code == 201
    summary = created.json()
    assert summary["preset"] == "academic_study_guide"

    listed = await client.get(f"/api/lectures/{lecture_id}/summaries")
    assert listed.status_code == 200
    assert len(listed.json()) == 1

    deleted = await client.delete(
        f"/api/lectures/{lecture_id}/summaries/{summary['id']}"
    )
    assert deleted.status_code == 204
    listed_after = await client.get(f"/api/lectures/{lecture_id}/summaries")
    assert listed_after.json() == []
