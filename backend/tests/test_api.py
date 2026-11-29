from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.config import settings
from app.db.database import Base, build_database_url
from app.main import create_app
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine


@pytest.fixture
async def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Create an isolated FastAPI test client backed by a temporary SQLite DB."""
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
async def test_health_and_capabilities(client: AsyncClient):
    res = await client.get("/api/system/health")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"

    caps = await client.get("/api/system/capabilities")
    assert caps.status_code == 200
    body = caps.json()
    assert body["recommended_device"] in {"cuda", "mps", "cpu"}
    assert body["cpu_count"] >= 1


@pytest.mark.asyncio
async def test_lecture_crud_and_range_streaming(client: AsyncClient):
    payload = b"0123456789ABCDEF"
    upload = await client.post(
        "/api/lectures",
        data={"title": "Algorithms 101", "course": "CS301"},
        files={"file": ("lecture1.mp3", payload, "audio/mpeg")},
    )
    assert upload.status_code == 201
    lecture = upload.json()
    lecture_id = lecture["id"]
    assert lecture["title"] == "Algorithms 101"
    assert lecture["file_size_bytes"] == len(payload)

    listing = await client.get("/api/lectures")
    assert listing.status_code == 200
    assert len(listing.json()) == 1

    # Range request (206 Partial Content)
    partial = await client.get(
        f"/api/lectures/{lecture_id}/media", headers={"Range": "bytes=2-6"}
    )
    assert partial.status_code == 206
    assert partial.content == b"23456"
    assert partial.headers["content-range"] == f"bytes 2-6/{len(payload)}"

    # Invalid range (416)
    invalid = await client.get(
        f"/api/lectures/{lecture_id}/media", headers={"Range": "bytes=100-200"}
    )
    assert invalid.status_code == 416

    # Update metadata
    patched = await client.patch(
        f"/api/lectures/{lecture_id}", json={"title": "Algorithms 102"}
    )
    assert patched.status_code == 200
    assert patched.json()["title"] == "Algorithms 102"

    # Delete lecture
    deleted = await client.delete(f"/api/lectures/{lecture_id}")
    assert deleted.status_code == 204
    missing = await client.get(f"/api/lectures/{lecture_id}")
    assert missing.status_code == 404


@pytest.mark.asyncio
async def test_resumable_chunked_upload(client: AsyncClient):
    part1 = b"HELLO_"
    part2 = b"WORLD_3HR"
    total = len(part1) + len(part2)

    init = await client.post(
        "/api/lectures/uploads/init",
        data={
            "filename": "long_lecture.m4a",
            "total_bytes": str(total),
            "title": "Distributed Systems",
        },
    )
    assert init.status_code == 200
    upload_id = init.json()["upload_id"]

    c1 = await client.patch(
        f"/api/lectures/uploads/{upload_id}",
        data={"offset": "0"},
        files={"chunk": ("part1", part1, "application/octet-stream")},
    )
    assert c1.status_code == 200
    assert c1.json()["completed"] is False
    assert c1.json()["received_bytes"] == len(part1)

    c2 = await client.patch(
        f"/api/lectures/uploads/{upload_id}",
        data={"offset": str(len(part1))},
        files={"chunk": ("part2", part2, "application/octet-stream")},
    )
    assert c2.status_code == 200
    body = c2.json()
    assert body["completed"] is True
    lecture_id = body["lecture_id"]
    assert lecture_id is not None

    media = await client.get(f"/api/lectures/{lecture_id}/media")
    assert media.status_code == 200
    assert media.content == part1 + part2


@pytest.mark.asyncio
async def test_update_transcript_segment(client: AsyncClient):
    from app.db.database import async_session_factory
    from app.db.models import Lecture, TranscriptSegment

    async with async_session_factory() as db:
        lec = Lecture(
            id="lec-seg-test",
            title="Segment Edit Test",
            original_filename="test.mp3",
            mime_type="audio/mpeg",
            file_size_bytes=128,
            status="completed",
        )
        seg = TranscriptSegment(
            lecture_id="lec-seg-test",
            chunk_index=0,
            start_ms=0,
            end_ms=5000,
            text="Original miss-heard text",
        )
        db.add_all([lec, seg])
        await db.commit()
        await db.refresh(seg)
        seg_id = seg.id

    res = await client.patch(
        f"/api/lectures/lec-seg-test/segments/{seg_id}",
        json={"text": "Corrected transcript text"},
    )
    assert res.status_code == 200
    assert res.json()["text"] == "Corrected transcript text"

    # Non-existent segment returns 404
    missing = await client.patch(
        "/api/lectures/lec-seg-test/segments/999999",
        json={"text": "Nope"},
    )
    assert missing.status_code == 404
