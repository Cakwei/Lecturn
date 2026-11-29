from collections.abc import AsyncGenerator

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.core.config import settings


class Base(DeclarativeBase):
    """Base declarative class for SQLAlchemy ORM models."""


def build_database_url(db_path: str | None = None) -> str:
    target = db_path or str(settings.db_path)
    return f"sqlite+aiosqlite:///{target}"


engine = create_async_engine(
    build_database_url(),
    echo=False,
    future=True,
)


@event.listens_for(engine.sync_engine, "connect")
def _enable_sqlite_foreign_keys(dbapi_connection, _connection_record) -> None:
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()

async_session_factory = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


async def init_db() -> None:
    """Create database tables if they do not exist and apply lightweight column migrations."""
    settings.ensure_dirs()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        cols_res = await conn.execute(text("PRAGMA table_info(lectures)"))
        existing_cols = {row[1] for row in cols_res.fetchall()}
        if "vocabulary_prompt" not in existing_cols:
            await conn.execute(
                text("ALTER TABLE lectures ADD COLUMN vocabulary_prompt TEXT")
            )
        if "tags" not in existing_cols:
            await conn.execute(
                text("ALTER TABLE lectures ADD COLUMN tags TEXT")
            )


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding an async database session."""
    async with async_session_factory() as session:
        yield session
