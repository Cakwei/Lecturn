import pytest
from httpx import ASGITransport, AsyncClient

from app.main import create_app


@pytest.mark.asyncio
async def test_ai_proxy_requires_key_for_cloud_providers():
    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        res = await client.post(
            "/api/ai/test",
            json={"provider": "anthropic", "model": "claude-sonnet-4-20250514"},
        )
        assert res.status_code == 400
        assert "X-API-Key" in res.json()["detail"]

        res2 = await client.post(
            "/api/ai/chat",
            json={
                "provider": "gemini",
                "model": "gemini-2.5-flash",
                "messages": [{"role": "user", "content": "hi"}],
            },
        )
        assert res2.status_code == 400


@pytest.mark.asyncio
async def test_ai_proxy_rejects_invalid_ollama_scheme():
    app = create_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        res = await client.post(
            "/api/ai/test",
            json={
                "provider": "ollama",
                "model": "llama3",
                "ollama_host": "file:///etc/passwd",
            },
        )
        assert res.status_code == 400
