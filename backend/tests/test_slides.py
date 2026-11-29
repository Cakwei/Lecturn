from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

import app.db.database as db_mod
from app.core.config import settings
from app.db.database import Base, build_database_url
from app.db.models import Lecture, SlideFrame
from app.main import create_app
from app.media.slides import parse_showinfo_timestamps_ms


def test_parse_showinfo_timestamps_ms():
    stderr = (
        "[Parsed_showinfo_1 @ 0x1] n:   0 pts: 0 pts_time:0.000   pos: 0\n"
        "[Parsed_showinfo_1 @ 0x1] n:   1 pts: 120 pts_time:12.345 pos: 100\n"
    )
    assert parse_showinfo_timestamps_ms(stderr) == [0, 12345]


@pytest.mark.asyncio
async def test_slides_crud_and_image_containment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    settings.ensure_dirs()

    test_engine = create_async_engine(build_database_url(str(tmp_path / "test.db")))
    test_session_factory = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    monkeypatch.setattr(db_mod, "engine", test_engine)
    monkeypatch.setattr(db_mod, "async_session_factory", test_session_factory)

    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    slide_dir = settings.slides_dir / "lec-slide"
    slide_dir.mkdir(parents=True, exist_ok=True)
    img_file = slide_dir / "slide_0000_5000.jpg"
    img_file.write_bytes(b"\xff\xd8\xff\xe0FAKEJPEG")

    async with test_session_factory() as db:
        db.add(
            Lecture(
                id="lec-slide",
                title="Slide Test",
                original_filename="video.mp4",
                mime_type="video/mp4",
                status="completed",
            )
        )
        db.add(
            SlideFrame(
                id="slide-1",
                lecture_id="lec-slide",
                timestamp_ms=5000,
                image_path=str(img_file),
                extracted_text="E = mc^2",
                is_edited=False,
            )
        )
        await db.commit()

    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        ocr = await client.get("/api/system/ocr/status")
        assert ocr.status_code == 200
        assert "available" in ocr.json()

        listed = await client.get("/api/lectures/lec-slide/slides")
        assert listed.status_code == 200
        assert len(listed.json()) == 1
        assert listed.json()[0]["extracted_text"] == "E = mc^2"

        img = await client.get("/api/lectures/lec-slide/slides/slide-1/image")
        assert img.status_code == 200
        assert img.content.startswith(b"\xff\xd8\xff")

        patched = await client.patch(
            "/api/lectures/lec-slide/slides/slide-1",
            json={"extracted_text": "E = mc^2 + pc"},
        )
        assert patched.status_code == 200
        assert patched.json()["extracted_text"] == "E = mc^2 + pc"
        assert patched.json()["is_edited"] is True

        deleted = await client.delete("/api/lectures/lec-slide/slides/slide-1")
        assert deleted.status_code == 204
        assert not img_file.exists()

    await test_engine.dispose()
