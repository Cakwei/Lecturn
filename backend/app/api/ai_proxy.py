import json
from collections.abc import AsyncIterator
from typing import Literal

import httpx
from fastapi import APIRouter, Header, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/ai", tags=["ai"])

ProviderId = Literal["gemini", "anthropic", "openai", "ollama"]


class ChatMessageInput(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class AiChatRequest(BaseModel):
    provider: ProviderId
    model: str = Field(..., min_length=1, max_length=120)
    system: str = ""
    messages: list[ChatMessageInput] = Field(..., min_length=1)
    ollama_host: str = "http://127.0.0.1:11434"
    stream: bool = True


class AiTestRequest(BaseModel):
    provider: ProviderId
    model: str = Field(..., min_length=1, max_length=120)
    ollama_host: str = "http://127.0.0.1:11434"


def _require_key(provider: ProviderId, api_key: str | None) -> str:
    if provider == "ollama":
        return ""
    if not api_key or not api_key.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"X-API-Key header is required for {provider}",
        )
    return api_key.strip()


async def _stream_openai(
    req: AiChatRequest, api_key: str
) -> AsyncIterator[str]:
    msgs = []
    if req.system:
        msgs.append({"role": "system", "content": req.system})
    msgs.extend({"role": m.role, "content": m.content} for m in req.messages)

    async with httpx.AsyncClient(timeout=120.0) as client:
        async with client.stream(
            "POST",
            "https://api.openai.com/v1/chat/completions",
            headers={"Authorization": f"Bearer {api_key}"},
            json={"model": req.model, "messages": msgs, "stream": True},
        ) as resp:
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=body)
            async for line in resp.aiter_lines():
                if not line.startswith("data: "):
                    continue
                payload = line[6:].strip()
                if payload == "[DONE]":
                    break
                chunk = json.loads(payload)
                delta = (
                    chunk.get("choices", [{}])[0]
                    .get("delta", {})
                    .get("content", "")
                )
                if delta:
                    yield delta


async def _stream_anthropic(
    req: AiChatRequest, api_key: str
) -> AsyncIterator[str]:
    body: dict = {
        "model": req.model,
        "max_tokens": 4096,
        "stream": True,
        "messages": [{"role": m.role, "content": m.content} for m in req.messages],
    }
    if req.system:
        body["system"] = req.system

    async with httpx.AsyncClient(timeout=120.0) as client:
        async with client.stream(
            "POST",
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json=body,
        ) as resp:
            if resp.status_code >= 400:
                err = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=err)
            async for line in resp.aiter_lines():
                if not line.startswith("data: "):
                    continue
                event = json.loads(line[6:].strip())
                if event.get("type") == "content_block_delta":
                    delta = event.get("delta", {}).get("text", "")
                    if delta:
                        yield delta


async def _stream_gemini(
    req: AiChatRequest, api_key: str
) -> AsyncIterator[str]:
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{req.model}:streamGenerateContent?alt=sse&key={api_key}"
    )
    contents = [
        {
            "role": "model" if m.role == "assistant" else "user",
            "parts": [{"text": m.content}],
        }
        for m in req.messages
    ]
    body: dict = {"contents": contents}
    if req.system:
        body["systemInstruction"] = {"parts": [{"text": req.system}]}

    async with httpx.AsyncClient(timeout=120.0) as client:
        async with client.stream("POST", url, json=body) as resp:
            if resp.status_code >= 400:
                err = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=err)
            async for line in resp.aiter_lines():
                if not line.startswith("data: "):
                    continue
                payload = json.loads(line[6:].strip())
                parts = (
                    payload.get("candidates", [{}])[0]
                    .get("content", {})
                    .get("parts", [])
                )
                for part in parts:
                    text = part.get("text", "")
                    if text:
                        yield text


async def _stream_ollama(req: AiChatRequest) -> AsyncIterator[str]:
    host = req.ollama_host.rstrip("/")
    msgs = []
    if req.system:
        msgs.append({"role": "system", "content": req.system})
    msgs.extend({"role": m.role, "content": m.content} for m in req.messages)

    async with httpx.AsyncClient(timeout=120.0) as client:
        async with client.stream(
            "POST",
            f"{host}/api/chat",
            json={"model": req.model, "messages": msgs, "stream": True},
        ) as resp:
            if resp.status_code >= 400:
                err = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=err)
            async for line in resp.aiter_lines():
                if not line.strip():
                    continue
                chunk = json.loads(line)
                text = chunk.get("message", {}).get("content", "")
                if text:
                    yield text


async def _dispatch_stream(
    req: AiChatRequest, api_key: str
) -> AsyncIterator[str]:
    if req.provider == "openai":
        return _stream_openai(req, api_key)
    if req.provider == "anthropic":
        return _stream_anthropic(req, api_key)
    if req.provider == "gemini":
        return _stream_gemini(req, api_key)
    return _stream_ollama(req)


@router.post("/chat")
async def proxy_ai_chat(
    req: AiChatRequest,
    x_api_key: str | None = Header(default=None),
):
    """
    Proxy BYOK AI chat/summarization requests through local FastAPI so
    WebViews never hit provider CORS restrictions. Keys are never stored.
    """
    api_key = _require_key(req.provider, x_api_key)
    stream = await _dispatch_stream(req, api_key)

    if req.stream:
        return StreamingResponse(stream, media_type="text/plain; charset=utf-8")

    chunks = [part async for part in stream]
    return {"content": "".join(chunks)}


@router.post("/test")
async def test_ai_connection(
    req: AiTestRequest,
    x_api_key: str | None = Header(default=None),
) -> dict[str, str]:
    """Send a minimal 1-turn check to verify the user's BYOK key and model."""
    api_key = _require_key(req.provider, x_api_key)
    chat_req = AiChatRequest(
        provider=req.provider,
        model=req.model,
        system="Reply with OK.",
        messages=[ChatMessageInput(role="user", content="ping")],
        ollama_host=req.ollama_host,
        stream=False,
    )
    stream = await _dispatch_stream(chat_req, api_key)
    reply = "".join([part async for part in stream]).strip()
    return {"status": "ok", "reply": reply[:60]}
