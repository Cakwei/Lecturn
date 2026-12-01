<div align="center">

# Lecturn

**Transcribe, navigate, and summarize 3+ hour lectures with local Whisper, slide OCR, and BYOK AI.**

[![CI](https://github.com/Cakwei/Lecture-Transcribe/actions/workflows/ci.yml/badge.svg)](https://github.com/Cakwei/Lecture-Transcribe/actions/workflows/ci.yml)
[![Backend Tests](https://img.shields.io/badge/pytest-18%20passed-2ea44f?style=flat-square&logo=pytest&logoColor=white)](backend/tests)
[![Frontend Tests](https://img.shields.io/badge/node%20test-4%20passed-2ea44f?style=flat-square&logo=node.js&logoColor=white)](src/lib/ai/__tests__/summarize.test.ts)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](src-tauri)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?style=flat-square&logo=fastapi&logoColor=white)](backend)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](src)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)

</div>

---

## Key Features

- **Built for 3+ Hour Lectures:** Silence-aligned FFmpeg chunking (~8 min segments with overlap) and resumable SQLite job state (pause, resume, and crash recovery without re-transcribing).
- **Cross-Platform Whisper STT & Slide OCR:** Runs on **CUDA GPU** (Windows/Linux), **Apple Silicon MLX** (macOS `arm64`), or **CPU (`int8`)**, with local **RapidOCR / PaddleOCR v4** (`det`, `rec`, `cls` ONNX models) for slide text extraction.
- **Zero-Copy Local Import (Desktop):** Native file picker (`pick_media_file`) registers local media paths directly (`POST /api/lectures/local`) without duplicating multi-gigabyte files, while safely preserving original files on lecture deletion.
- **On-Demand FFmpeg & Diagnostics:** Keeps the installer lean—FFmpeg is provisioned on demand from **Settings**, and **View Logs** reads `backend.log` and `app.log` tails via Tauri IPC.
- **Storage & Chunk Cleanup:** Inspect `media`, `chunks`, `slides`, `models`, and `db` disk usage (`GET /api/system/storage`) and clean up completed lecture chunks (`POST /api/system/storage/cleanup-chunks`).
- **In-App Update Checker:** Compares the running Tauri app version (`get_app_version`) against GitHub Releases without requiring Minisign keys in CI.
- **BYOK AI with OS Keyring & Local Proxy:** Bring your own API key for **Google Gemini**, **Anthropic Claude**, **OpenAI**, or **Ollama (Local)**—stored securely in the OS keychain/credential manager via `keyring` on Desktop and routed through FastAPI (`/api/ai/chat`, `/api/ai/test`).
- **Synchronized Workspace & 0–200% Audio Boost:** Range-streamed media player (`206 Partial Content`), 0–200% Web Audio gain boost in normal & fullscreen modes, lazy-loaded transcript with click-to-seek, hierarchical summarization, and native **Export** (`.md`, `.srt`, `.vtt`, `.txt`).

---

## Architecture & Lifecycle

| Layer             | Stack                                                                         | Location                |
| :---------------- | :---------------------------------------------------------------------------- | :---------------------- |
| **Frontend**      | TanStack Start (SPA), React 19, Tailwind CSS v4, `@tanstack/ai`, `streamdown` | [src/](src)             |
| **Desktop Shell** | Tauri v2 (Rust), `keyring`, `tauri-plugin-log`, native export & backend lifecycle | [src-tauri/](src-tauri) |
| **Backend API**   | FastAPI, async SQLAlchemy + SQLite, FFmpeg, Whisper, RapidOCR, SSE            | [backend/](backend)     |

### 1. Planning → Implementation → Deployment Lifecycle

```mermaid
flowchart LR
    P["1. Planning & Design<br/>3+ hr chunking, BYOK Keyring,<br/>Zero-Copy & Desktop Polish"] --> I["2. Core Implementation<br/>React 19 + Tauri v2 + FastAPI<br/>SQLite, Whisper, RapidOCR"]
    I --> D["3. Desktop & System Polish<br/>Update Checker, Log Viewer,<br/>Storage Cleanup, Local Import"]
    D --> T["4. Verification<br/>pytest (18), node --test (4),<br/>Biome, tsc, cargo check"]
    T --> C["5. CI/CD & Release<br/>GitHub Actions (macOS & Windows)<br/>Tauri Bundle + backend-venv"]
```

### 2. System Architecture

```mermaid
flowchart TD
    UI["React 19 SPA<br/>(Workspace, Settings, Player)"] -->|HTTP / SSE| API["FastAPI Backend<br/>(127.0.0.1:8765)"]
    UI -->|Tauri IPC invoke| RS["Tauri v2 Rust Shell<br/>(src-tauri/src/lib.rs)"]
    RS -->|Spawns & monitors| API
    RS -->|OS Keychain / Credential Store| SH["keyring v3"]
    RS -->|Reads tail| LOGS["backend.log & app.log"]

    API --> DB[("SQLite<br/>(lectures, segments, slides)")]
    API --> FF["FFmpeg<br/>(Chunking & Frame Extraction)"]
    API --> STT["Whisper / MLX<br/>(Transcription)"]
    API --> OCR["RapidOCR / PaddleOCR v4<br/>(Slide Text Extraction)"]
    API --> AI["BYOK AI Proxy<br/>(Gemini / Claude / OpenAI / Ollama)"]
```

### 3. Zero-Copy Import & Media Processing Pipeline

```mermaid
sequenceDiagram
    actor User
    participant UI as LectureSidebar (React)
    participant Tauri as Tauri Shell (Rust)
    participant API as FastAPI Backend
    participant Worker as FFmpeg + Whisper + RapidOCR

    User->>UI: Click "Import Lecture"
    UI->>Tauri: invoke("pick_media_file")
    Tauri-->>UI: Local file path
    UI->>API: POST /api/lectures/local (loopback-only)
    API-->>UI: 201 Created (no file copy)
    API->>Worker: Queue chunking, STT & slide OCR
    Worker-->>UI: SSE progress updates
    Note over API: On DELETE /api/lectures/{id},<br/>files outside media_dir are preserved.
```

### 4. Diagnostics, Storage & Update Flow

```mermaid
flowchart TD
    S["SettingsDialog.tsx"] -->|View Logs| IPC1["invoke('get_diagnostics_logs')"]
    IPC1 --> TAIL["read_log_tail (last 120 lines)<br/>backend.log & app.log"]

    S -->|Check Storage| ST1["GET /api/system/storage"]
    S -->|Clean Completed Chunks| ST2["POST /api/system/storage/cleanup-chunks"]
    ST2 --> DEL["Removes chunks_dir/<id><br/>only where status == 'completed'"]

    S -->|Check for Updates| UP1["invoke('get_app_version')"]
    UP1 --> GH["Fetch GitHub Releases API<br/>(Cakwei/Lecturn)"]
```

### 5. CI/CD Build & Deployment Pipeline

```mermaid
flowchart LR
    PUSH["Git Push / Tag"] --> MAT["GitHub Actions Matrix<br/>(macOS arm64 & Windows x64)"]
    MAT --> FE["Build Frontend<br/>(npm run build)"]
    FE --> PY["Provision backend-venv<br/>(requirements.txt + stt)"]
    PY --> TAURI["npx tauri build<br/>(hidden console on Windows)"]
    TAURI --> REL["GitHub Release Artifacts<br/>(.dmg / .app / .msi / .exe)"]
```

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

> [!TIP]
> Point any Desktop or future Mobile client to `http://<server-ip>:8765` in **Settings**.

---

## Running Tests & Checks

```bash
# Backend tests (18 passed)
backend/.venv/bin/pytest -v

# Frontend summarization tests (4 passed)
node --test src/lib/ai/__tests__/summarize.test.ts

# Lint & TypeScript
npx biome check src/components/workspace src/stores src/lib/ai src/lib/api src/lib/export src/lib/platform src/routes/index.tsx src/integrations/tanstack-query/root-provider.tsx
npx tsc --noEmit

# Rust / Tauri check
cd src-tauri && cargo check
```

---

## License

This project is licensed under the [MIT License](LICENSE).
