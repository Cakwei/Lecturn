import ipaddress
import json
import os
import re
import socket
from collections.abc import AsyncIterator
from typing import Literal
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Header, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/ai", tags=["ai"])

ProviderId = Literal["gemini", "anthropic", "openai", "ollama"]
_MODEL_NAME_RE = re.compile(r"^[a-zA-Z0-9._:/-]+$")
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
_MAX_NON_STREAM_CHARS = 2_000_000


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


def _validate_model(model: str) -> str:
    cleaned = model.strip()
    if not _MODEL_NAME_RE.match(cleaned) or ".." in cleaned:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid model name",
        )
    return cleaned


def _check_ip_allowed(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address, allow_remote: bool) -> None:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped
    if ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified or ip_obj.is_reserved:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="ollama_host cannot target link-local, multicast, or reserved addresses",
        )
    if allow_remote and (ip_obj.is_private or ip_obj.is_loopback):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Remote ollama_host cannot resolve to private or loopback addresses",
        )


def _validate_ollama_host(raw_host: str) -> str:
    parsed = urlparse(raw_host.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid ollama_host URL",
        )
    if parsed.username or parsed.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="ollama_host must not contain credentials",
        )
    hostname = parsed.hostname.lower()
    allow_remote = os.environ.get("LECTURE_TRANSCRIBE_ALLOW_REMOTE_OLLAMA") == "true"
    if not allow_remote and hostname not in _LOOPBACK_HOSTS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Remote ollama_host is disabled; use localhost/127.0.0.1",
        )

    try:
        ip = ipaddress.ip_address(hostname)
        _check_ip_allowed(ip, allow_remote=allow_remote)
    except ValueError:
        if allow_remote:
            try:
                infos = socket.getaddrinfo(hostname, parsed.port or 11434, type=socket.SOCK_STREAM)
                for info in infos:
                    addr = info[4][0]
                    _check_ip_allowed(ipaddress.ip_address(addr), allow_remote=True)
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Could not resolve remote ollama_host",
                ) from exc

    port_part = f":{parsed.port}" if parsed.port else ""
    host_fmt = f"[{hostname}]" if ":" in hostname else hostname
    return f"{parsed.scheme}://{host_fmt}{port_part}"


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
                try:
                    chunk = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                choices = chunk.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta", {}).get("content", "")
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
                try:
                    event = json.loads(line[6:].strip())
                except json.JSONDecodeError:
                    continue
                if event.get("type") == "content_block_delta":
                    delta = event.get("delta", {}).get("text", "")
                    if delta:
                        yield delta


async def _stream_gemini(
    req: AiChatRequest, api_key: str
) -> AsyncIterator[str]:
    model = _validate_model(req.model)
    if "/" in model:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid Gemini model name",
        )
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{model}:streamGenerateContent?alt=sse"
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
        async with client.stream(
            "POST",
            url,
            headers={"x-goog-api-key": api_key},
            json=body,
        ) as resp:
            if resp.status_code >= 400:
                err = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=err)
            async for line in resp.aiter_lines():
                if not line.startswith("data: "):
                    continue
                try:
                    payload = json.loads(line[6:].strip())
                except json.JSONDecodeError:
                    continue
                candidates = payload.get("candidates") or []
                if not candidates:
                    continue
                parts = candidates[0].get("content", {}).get("parts", [])
                for part in parts:
                    text = part.get("text", "")
                    if text:
                        yield text


async def _stream_ollama(req: AiChatRequest) -> AsyncIterator[str]:
    host = _validate_ollama_host(req.ollama_host)
    model = _validate_model(req.model)
    msgs = []
    if req.system:
        msgs.append({"role": "system", "content": req.system})
    msgs.extend({"role": m.role, "content": m.content} for m in req.messages)

    async with httpx.AsyncClient(timeout=120.0) as client:
        async with client.stream(
            "POST",
            f"{host}/api/chat",
            json={"model": model, "messages": msgs, "stream": True},
        ) as resp:
            if resp.status_code >= 400:
                err = (await resp.aread()).decode("utf-8", errors="replace")
                raise HTTPException(status_code=resp.status_code, detail=err)
            async for line in resp.aiter_lines():
                if not line.strip():
                    continue
                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    continue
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
    req.model = _validate_model(req.model)
    if req.provider == "ollama":
        req.ollama_host = _validate_ollama_host(req.ollama_host)
    stream = await _dispatch_stream(req, api_key)

    if req.stream:
        return StreamingResponse(stream, media_type="text/plain; charset=utf-8")

    chunks: list[str] = []
    total_len = 0
    async for part in stream:
        total_len += len(part)
        if total_len > _MAX_NON_STREAM_CHARS:
            break
        chunks.append(part)
    return {"content": "".join(chunks)}


@router.post("/test")
async def test_ai_connection(
    req: AiTestRequest,
    x_api_key: str | None = Header(default=None),
) -> dict[str, str]:
    """Send a minimal 1-turn check to verify the user's BYOK key and model."""
    api_key = _require_key(req.provider, x_api_key)
    cleaned_model = _validate_model(req.model)
    cleaned_host = (
        _validate_ollama_host(req.ollama_host)
        if req.provider == "ollama"
        else req.ollama_host
    )
    chat_req = AiChatRequest(
        provider=req.provider,
        model=cleaned_model,
        system="Reply with OK.",
        messages=[ChatMessageInput(role="user", content="ping")],
        ollama_host=cleaned_host,
        stream=False,
    )
    stream = await _dispatch_stream(chat_req, api_key)
    chunks: list[str] = []
    total_len = 0
    async for part in stream:
        total_len += len(part)
        if total_len > _MAX_NON_STREAM_CHARS:
            break
        chunks.append(part)
    reply = "".join(chunks).strip()
    return {"status": "ok", "reply": reply[:60]}
