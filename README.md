<div align="center">

# Lecturn

**Transcribe, navigate, and summarize 3+ hour lectures with local Whisper and BYOK AI.**

[![CI](https://github.com/Cakwei/Lecture-Transcribe/actions/workflows/ci.yml/badge.svg)](https://github.com/Cakwei/Lecture-Transcribe/actions/workflows/ci.yml)
[![Backend Tests](https://img.shields.io/badge/pytest-12%20passed-2ea44f?style=flat-square&logo=pytest&logoColor=white)](backend/tests)
[![Frontend Tests](https://img.shields.io/badge/node%20test-4%20passed-2ea44f?style=flat-square&logo=node.js&logoColor=white)](src/lib/ai/__tests__/summarize.test.ts)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](src-tauri)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?style=flat-square&logo=fastapi&logoColor=white)](backend)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](src)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)

</div>

---

## Key Features

- **Built for 3+ Hour Lectures:** Silence-aligned FFmpeg chunking (~8 min segments with overlap) and resumable SQLite job state (pause, resume, and crash recovery without re-transcribing).
- **Cross-Platform Whisper STT:** Runs on **CUDA GPU** (Windows/Linux), **Apple Silicon MLX** (macOS `arm64`), or **CPU (`int8`)**, with `requirements-stt.txt` auto-detected on `npx tauri build`.
- **On-Demand FFmpeg Provisioning:** Keeps the app installer small—FFmpeg can be downloaded on demand from **Settings** (`POST /api/system/ffmpeg/install`), and common Homebrew/WinGet paths are auto-detected.
- **BYOK AI with Stronghold & Local Proxy:** Bring your own API key for **Google Gemini**, **Anthropic Claude**, **OpenAI**, or **Ollama (Local)**. Keys are encrypted per-provider using `tauri-plugin-stronghold` on Desktop (never stored in `localStorage`) and routed through the local FastAPI proxy (`/api/ai/chat`, `/api/ai/test`) to avoid WebView CORS issues.
- **Hierarchical Map-Reduce Summarization:** Splits multi-hour transcripts into time/word-bounded sections and streams an **Academic Study Guide**, **Executive Brief**, or **Technical Notes**.
- **Synchronized Workspace & Export:** Range-streamed media player (`206 Partial Content`), drag-and-drop import (with duplicate overwrite/rename/cancel & delete confirmation), lazy-loaded transcript with search & click-to-seek, persisted query cache, timestamp-cited Q&A, and native **Export** dialog (`.md`, `.srt`, `.vtt`, `.txt`).
- **Desktop Today, Mobile Ready:** Transport-agnostic FastAPI + SSE contract, OS user data directory storage (`com.cakwei.lecturn.desktop`), macOS soft-close on "X" / full quit on `Cmd + Q`, and responsive 3-pane-to-mobile-tabs UI.

---

## Architecture

| Layer             | Stack                                                                         | Location                |
| :---------------- | :---------------------------------------------------------------------------- | :---------------------- |
| **Frontend**      | TanStack Start (SPA), React 19, Tailwind CSS v4, `@tanstack/ai`, `streamdown` | [src/](src)             |
| **Desktop Shell** | Tauri v2 (Rust), `tauri-plugin-stronghold`, native export & backend lifecycle | [src-tauri/](src-tauri) |
| **Backend API**   | FastAPI, async SQLAlchemy + SQLite, FFmpeg, Whisper, SSE, BYOK AI proxy       | [backend/](backend)     |

---

## Quick Start

### 1. Backend (Python `pip` / `venv`)

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt

# Optional: install platform-appropriate Whisper STT engine
pip install -r requirements-stt.txt
```

### 2. Run Both Backend & Frontend Together

```bash
npm install
npm run dev:all      # Starts FastAPI (8765) + Vite (3000) via concurrently
```

Or run Tauri Desktop:

```bash
npx tauri dev        # Tauri desktop window
npx tauri build      # Builds SPA index.html, provisions backend/.venv, and packages app
```

### 3. Self-Hosted Docker (LAN / Remote / Mobile Backend)

```bash
cd backend
docker compose up --build -d
```

Point any Desktop or future Mobile client to `http://<server-ip>:8765` in **Settings**.

---

## Running Tests & Checks

```bash
# Backend tests (12 passed)
backend/.venv/bin/pytest -v

# Frontend summarization tests (4 passed)
node --test src/lib/ai/__tests__/summarize.test.ts

# Lint & TypeScript
npx biome check src/components/workspace src/stores src/lib/ai src/lib/api src/lib/export src/lib/platform src/routes/index.tsx src/integrations/tanstack-query/root-provider.tsx
npx tsc --noEmit

# Rust / Tauri check
cd src-tauri && cargo check
```
