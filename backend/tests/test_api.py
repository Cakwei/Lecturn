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


@pytest.mark.asyncio
async def test_storage_cleanup_and_local_import(client: AsyncClient, tmp_path: Path):
    import app.db.database as db_mod
    from app.db.models import Lecture

    done_chunks = settings.chunks_dir / "lec-done-cleanup"
    done_chunks.mkdir(parents=True, exist_ok=True)
    (done_chunks / "0.wav").write_bytes(b"a" * 1024)

    pending_chunks = settings.chunks_dir / "lec-pending-keep"
    pending_chunks.mkdir(parents=True, exist_ok=True)
    (pending_chunks / "0.wav").write_bytes(b"b" * 512)

    async with db_mod.async_session_factory() as db:
        db.add_all(
            [
                Lecture(
                    id="lec-done-cleanup",
                    title="Done Lecture",
                    original_filename="done.wav",
                    mime_type="audio/wav",
                    file_size_bytes=1024,
                    status="completed",
                ),
                Lecture(
                    id="lec-pending-keep",
                    title="Pending Lecture",
                    original_filename="pending.wav",
                    mime_type="audio/wav",
                    file_size_bytes=512,
                    status="queued",
                ),
            ]
        )
        await db.commit()

    storage_res = await client.get("/api/system/storage")
    assert storage_res.status_code == 200
    storage = storage_res.json()
    assert storage["chunks_bytes"] == 1536
    assert (
        storage["total_bytes"]
        == storage["media_bytes"]
        + storage["chunks_bytes"]
        + storage["slides_bytes"]
        + storage["models_bytes"]
        + storage["db_bytes"]
    )

    cleanup_res = await client.post("/api/system/storage/cleanup-chunks")
    assert cleanup_res.status_code == 200
    cleanup = cleanup_res.json()
    assert cleanup["cleaned_lectures"] == 1
    assert cleanup["freed_bytes"] == 1024
    assert not done_chunks.exists()
    assert pending_chunks.exists()

    external_dir = tmp_path / "external_media"
    external_dir.mkdir(parents=True, exist_ok=True)
    external_file = external_dir / "local_lecture.mp4"
    external_file.write_bytes(b"local-video-data")

    local_res = await client.post(
        "/api/lectures/local",
        json={"file_path": str(external_file), "title": "Local Zero Copy"},
    )
    assert local_res.status_code == 201
    local_data = local_res.json()
    assert local_data["title"] == "Local Zero Copy"
    assert local_data["file_size_bytes"] == len(b"local-video-data")

    media_res = await client.get(f"/api/lectures/{local_data['id']}/media")
    assert media_res.status_code == 200
    assert media_res.content == b"local-video-data"

    del_res = await client.delete(f"/api/lectures/{local_data['id']}")
    assert del_res.status_code == 204
    assert external_file.exists()


@pytest.mark.asyncio
async def test_unsupported_media_format_rejected(client: AsyncClient, tmp_path: Path):
    res_upload = await client.post(
        "/api/lectures",
        data={"title": "Notes PDF"},
        files={"file": ("notes.pdf", b"%PDF-1.4", "application/pdf")},
    )
    assert res_upload.status_code == 415

    res_init = await client.post(
        "/api/lectures/uploads/init",
        data={"filename": "notes.txt", "total_bytes": "12", "title": "Plain Text"},
    )
    assert res_init.status_code == 415

    bad_file = tmp_path / "readme.txt"
    bad_file.write_text("hello")
    res_local = await client.post(
        "/api/lectures/local",
        json={"file_path": str(bad_file), "title": "Bad Local"},
    )
    assert res_local.status_code == 415


@pytest.mark.asyncio
async def test_local_import_guards_and_range_error(
    client: AsyncClient, tmp_path: Path, monkeypatch
):
    missing_res = await client.post(
        "/api/lectures/local",
        json={"file_path": str(tmp_path / "missing.mp3"), "title": "Missing"},
    )
    assert missing_res.status_code == 404

    monkeypatch.setattr(settings, "host", "0.0.0.0")
    forbidden_res = await client.post(
        "/api/lectures/local",
        json={"file_path": str(tmp_path / "any.mp3"), "title": "Forbidden"},
    )
    assert forbidden_res.status_code == 403
    monkeypatch.setattr(settings, "host", "127.0.0.1")

    up_res = await client.post(
        "/api/lectures",
        data={"title": "Range Test"},
        files={"file": ("range.mp3", b"0123456789", "audio/mpeg")},
    )
    assert up_res.status_code == 201
    lec_id = up_res.json()["id"]

    bad_range = await client.get(
        f"/api/lectures/{lec_id}/media",
        headers={"Range": "bytes=999-1200"},
    )
    assert bad_range.status_code == 416


@pytest.mark.asyncio
async def test_lecture_tags_normalization_and_ensure_storage(client: AsyncClient):
    up_res = await client.post(
        "/api/lectures",
        data={"title": "Org Test", "course": "CS 101"},
        files={"file": ("org.mp3", b"abc", "audio/mpeg")},
    )
    assert up_res.status_code == 201
    lec_id = up_res.json()["id"]

    patch_res = await client.patch(
        f"/api/lectures/{lec_id}",
        json={"course": "   ", "tags": [" ml ", "ml", "", "  ", "exam"]},
    )
    assert patch_res.status_code == 200
    data = patch_res.json()
    assert data["course"] is None
    assert data["tags"] == ["ml", "exam"]

    ok_storage = await client.post("/api/system/ensure-storage")
    assert ok_storage.status_code == 200
    assert ok_storage.json() == {"recreated": False}

    import app.db.database as db_mod

    db_path = Path(str(db_mod.engine.url.database))
    assert db_path.is_file()
    db_path.unlink()

    recreated_res = await client.post("/api/system/ensure-storage")
    assert recreated_res.status_code == 200
    assert recreated_res.json() == {"recreated": True}
    assert db_path.is_file()
