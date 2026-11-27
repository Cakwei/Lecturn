# Lecture Transcribe — Architecture & Implementation Plan

> **Goal:** Build a cross-platform desktop application (Tauri v2 + TanStack Start + React) backed by a **FastAPI + Whisper** transcription service, designed to reliably transcribe, navigate, and summarize **long-form lectures (3+ hours)**—with clean API and UI boundaries for **future mobile expansion (iOS/Android)**.

---

## 1. Current Workspace Baseline

The repository is already scaffolded with:
- **Desktop Shell (Mobile-Capable):** Tauri v2 (`src-tauri/`, Rust edition 2024, with Android config already present in `tauri.conf.json`)
- **Frontend Framework:** TanStack Start + TanStack Router + TanStack Query + TanStack Store + React 19
- **AI Integration:** `@tanstack/ai` with adapters for Gemini (`@tanstack/ai-gemini`), Anthropic (`@tanstack/ai-anthropic`), OpenAI (`@tanstack/ai-openai`), and Ollama (`@tanstack/ai-ollama`), plus `streamdown` for streaming Markdown rendering
- **UI & Styling:** Tailwind CSS v4, Radix UI primitives, Lucide icons, Biome (`npm run check`)

---

## 2. Core Technical Challenges for 3+ Hour Lectures

1. **File Size & Memory:** A 3-hour lecture (audio or video) can be 150 MB – 2+ GB. Loading the entire file into browser/WebView memory or sending it in a single HTTP request will fail or hit timeouts.
   - **Solution:** Stream/chunk uploads to the **FastAPI backend**, extract & normalize audio to 16 kHz mono WAV via FFmpeg, and split into silence-aligned chunks (5–10 min with 5–10s overlap).
2. **Cross-Platform GPU/CPU Acceleration:** Whisper inference needs to run fast on Windows/Linux (NVIDIA CUDA GPU + CPU), macOS (Apple Silicon MPS/Metal or CPU), and headless servers.
   - **Solution:** FastAPI worker with automatic hardware detection (`faster-whisper` with CUDA/CPU on Windows/Linux, and Apple Silicon acceleration via `mlx-whisper` or `whisper.cpp` / `torch` MPS fallback on macOS), configurable in settings.
3. **Reliability & Resumability:** Transcribing 3 hours of audio takes several minutes. App restarts, sleep mode, or mobile network drops must not lose progress.
   - **Solution:** Persist jobs, chunk statuses, and partial transcripts in **SQLite** on the backend so any interrupted job resumes from the last completed chunk.
4. **Context Window & Summarization Quality:** A 3-hour lecture produces ~25,000–45,000+ words (~35k–65k+ tokens). Naive single-prompt summarization drops details from the middle ("lost in the middle").
   - **Solution:** **Hierarchical Map-Reduce Summarization** (with an optional single-pass mode for 1M-token models like Gemini) that produces timestamped chapter summaries first, then synthesizes a master study guide.
5. **UI Performance:** A 3-hour transcript contains 2,000–5,000+ timestamped segments. Rendering all DOM nodes naively causes scroll and highlight lag.
   - **Solution:** Virtualized transcript list / `content-visibility: auto` + indexed search and throttled audio-time synchronization.

---

## 3. System Architecture (Desktop + Future Mobile Ready)

To support **desktop today** and **mobile in the future** without rewriting business logic, the frontend communicates with the transcription & storage layer over a **transport-agnostic HTTP/SSE contract** (backed by FastAPI), while Tauri handles desktop-native concerns (launching/managing the local FastAPI sidecar, native file dialogs, and secure key storage).

```mermaid
flowchart TD
    subgraph Clients["Frontend Clients (Shared React / TypeScript Core)"]
        Desktop["Desktop UI (Tauri v2 + TanStack)"]
        Mobile["Future Mobile UI (Tauri Mobile / RN)"]
    end

    subgraph API["FastAPI Backend (Local Sidecar on Desktop / Self-Hosted or Cloud for Mobile)"]
        Router["REST + SSE/WebSocket API\n(Pydantic v2, OpenAPI)"]
        Queue["Async Job Worker\n(Pause / Resume / Retry)"]
        FFmpeg["FFmpeg + VAD Chunker\n(16kHz Mono + Silence Split)"]
        Whisper["Cross-Platform Whisper Engine\n(CUDA GPU / Apple Silicon / CPU)"]
        DB[("SQLite / Postgres\n(Lectures, Chunks, Transcripts, Summaries)")]
    end

    AI["@tanstack/ai Summarization & Q&A\n(Gemini / Claude / OpenAI / Ollama)"]

    Desktop <--> Router
    Mobile <--> Router
    Router <--> Queue
    Queue --> FFmpeg
    FFmpeg --> Whisper
    Queue <--> DB
    Router <--> DB
    Clients <--> AI
```

### Key Architectural Decisions for Mobile Expansion
1. **Shared OpenAPI Contract:** FastAPI auto-generates an OpenAPI schema (`/openapi.json`) used to generate typed TypeScript API clients (`src/lib/api/`). Both desktop and future mobile clients consume the exact same endpoints.
2. **Adapter Pattern in Frontend (`src/lib/platform/`):**
   - Isolate platform-specific capabilities behind interfaces (`FilePickerAdapter`, `SecureStorageAdapter`, `BackendDiscoveryAdapter`).
   - On Desktop: Tauri auto-starts the local FastAPI server (or connects to a remote one) and uses native file paths/dialogs.
   - On Mobile: Connects to a user's self-hosted/cloud FastAPI URL, uses chunked resumable HTTP uploads (e.g., `tus` or chunked `PATCH`) for large 3+ hour recordings, and handles background upload recovery.
3. **Responsive Layout from Day 1:** Use CSS Grid + container queries so the 3-pane desktop layout (Library | Player + Transcript | Summary + Q&A) cleanly collapses into a single-column tabbed/drawer layout on mobile viewports.
4. **Decoupled Media Streaming:** Serve audio via HTTP Range requests (`206 Partial Content`) from FastAPI (or Tauri asset protocol locally) so seeking inside a 3-hour file is instant on both desktop and mobile without downloading the entire file into memory.

---

## 4. FastAPI + Whisper Backend Design (`backend/`)

- **Framework:** Python 3.11+, FastAPI, Uvicorn, Pydantic v2, SQLAlchemy (async) + `aiosqlite` (swappable to PostgreSQL later for multi-user mobile hosting).
- **Cross-Platform Whisper Engine (`backend/app/stt/`):**
  - **Device Detection:** Auto-detect `cuda` (Windows/Linux NVIDIA GPU), `mps`/Apple Silicon (`mlx-whisper` or `faster-whisper` CPU/int8 on macOS), or `cpu` (`int8` quantization via CTranslate2), with manual override via env/settings.
  - **Supported Models:** `tiny`, `base`, `small`, `medium`, `large-v3`, `large-v3-turbo` (recommended default for speed/accuracy on 3+ hour lectures).
- **Audio Chunking Pipeline (`backend/app/media/`):**
  - Accept large files via streaming/chunked upload.
  - Extract audio with `ffmpeg` to 16 kHz mono WAV.
  - Use Silero VAD / FFmpeg `silencedetect` to split into ~5–10 minute chunks at natural pauses, recording `offset_ms` for exact global timestamps.
- **Resumable Job & Progress Streaming:**
  - `POST /api/lectures` — create lecture & upload/register media.
  - `POST /api/lectures/{id}/transcribe` — enqueue transcription job.
  - `POST /api/lectures/{id}/pause` & `POST /api/lectures/{id}/resume` — pause/resume at chunk boundaries.
  - `GET /api/lectures/{id}/events` — Server-Sent Events (SSE) streaming chunk progress (`completed_chunks / total_chunks`), ETA, and live partial transcript segments.

---

## 5. Phased Implementation Roadmap

### Phase 1: FastAPI Backend & Core Data Layer
- [ ] **Scaffold `backend/` (FastAPI + uv/pip):** Set up project structure, Pydantic v2 schemas, async SQLite (`lectures`, `audio_chunks`, `transcript_segments`, `summaries`, `chat_messages`), and health/capabilities endpoint (`GET /api/system/capabilities` reporting OS, GPU/CUDA/MPS availability, FFmpeg status).
- [ ] **Chunked Upload & Range Streaming:** Implement resumable file upload + `GET /api/lectures/{id}/media` with HTTP `Range` support for instant seeking in 3+ hour files.
- [ ] **Tauri Sidecar Integration (`src-tauri/`):** Optionally launch/manage the local FastAPI process from Tauri on desktop, while allowing a custom remote Server URL in Settings (enabling mobile or LAN GPU offloading).

### Phase 2: Cross-Platform Whisper & Resumable Transcription
- [ ] **Audio Normalization & VAD Chunking:** FFmpeg audio extraction + silence-aware splitting with exact `offset_ms` tracking.
- [ ] **Whisper Engine Abstraction:** Implement `faster-whisper` (CUDA GPU + CPU on Windows/Linux/macOS) and optional `mlx-whisper` (Apple Silicon GPU on macOS), with model download/cache management.
- [ ] **Background Worker & SSE Progress:** Process chunks sequentially, persist each chunk's segments immediately to SQLite, support Pause/Resume/Retry, and stream progress over SSE.

### Phase 3: Long-Lecture Summarization Engine
- [ ] **Hierarchical Map-Reduce Pipeline (`src/lib/ai/summarize.ts`):**
  - **Step 1 — Time/Topic Windowing:** Group transcript segments into ~15–20 minute blocks (~2,500–3,500 words each) with slight overlap.
  - **Step 2 — Map (Section Summaries):** Extract structured section notes: *Title, Timestamp Range, Key Concepts, Definitions, Examples/Formulas, Questions Raised*.
  - **Step 3 — Reduce (Master Synthesis):** Merge section summaries into:
    - **Executive Summary** (high-level thesis & core takeaways)
    - **Timestamped Chapter Outline** (clickable links jumping to audio position)
    - **Key Terms & Glossary**
    - **Action Items / Exam Review Questions**
- [ ] **Direct Long-Context Mode:** Optional fast path when using 1M-token models (e.g., Gemini) for single-pass synthesis with section citations.
- [ ] **Streaming UI & Templates:** Stream summary generation using `@tanstack/ai-react` + `streamdown` with selectable presets (*Academic Study Guide*, *Executive Brief*, *Technical/Code Notes*).

### Phase 4: Responsive Frontend, Synchronized Transcript & Q&A
- [ ] **Platform-Abstracted Client (`src/lib/api/` & `src/lib/platform/`):** Typed FastAPI client + TanStack Query hooks + responsive 3-pane-to-mobile-tabs layout.
- [ ] **Media Player & Virtualized Transcript:**
  - HTML5 `<audio>`/`<video>` player with `0.75x`–`2.5x` speed, `±15s` skip, and keyboard shortcuts.
  - Virtualized transcript viewer (`content-visibility: auto` / virtualizer) for 3+ hour transcripts, auto-highlighting active segments, click-to-seek, and inline editing.
- [ ] **Full-Text Search & Ask the Lecture (Q&A):** Instant transcript search + context-aware chat over relevant lecture chunks with clickable `[HH:MM:SS]` citations.
- [ ] **Export Options:** Export Summary + Transcript to **Markdown** (Obsidian/Notion), **SRT/VTT** subtitles, **Plain Text**, or **PDF**.

### Phase 5: Hardening, Verification & Packaging
- [ ] **Cross-Platform & Edge-Case Testing:** Verify GPU/CPU fallback on Windows, macOS, and Linux; test 3–4 hour files, mid-job restarts, and mobile viewport responsiveness.
- [ ] **Code Quality & Accessibility:** Run `npm run check` (Biome) and `pytest` (FastAPI), verify keyboard navigation and accessible dialogs.
- [ ] **Packaging:** Configure Tauri desktop builds (`src-tauri/tauri.conf.json`) and document self-hosted Docker setup for the FastAPI backend (for remote/mobile access).

---

## 6. Proposed Directory Structure

```text
Lecture Transcribe/
├── backend/                     # Shared FastAPI + Whisper service (Desktop sidecar & Mobile API)
│   ├── app/
│   │   ├── api/                 # REST routes + SSE progress endpoints
│   │   ├── core/                # Config, hardware/GPU detection, logging
│   │   ├── db/                  # Async SQLAlchemy/SQLite models & migrations
│   │   ├── media/               # FFmpeg extraction, VAD silence chunking, Range streaming
│   │   └── stt/                 # Whisper engine (faster-whisper / mlx-whisper, CUDA/MPS/CPU)
│   ├── tests/                   # Pytest suite
│   └── pyproject.toml           # Python 3.11+ dependencies (uv/pip)
├── src/                         # Shared React + TanStack frontend (Desktop & future Mobile)
│   ├── components/
│   │   ├── ui/                  # Existing Radix + Tailwind primitives
│   │   ├── layout/              # Responsive 3-pane desktop / tabbed mobile shell
│   │   ├── player/              # Range-streamed audio/video player + controls
│   │   ├── transcript/          # Virtualized transcript, search bar, inline editor
│   │   ├── summary/             # Summary viewer, preset selector, streaming view
│   │   └── chat/                # Lecture Q&A panel
│   ├── lib/
│   │   ├── api/                 # Typed FastAPI client & SSE hooks
│   │   ├── platform/            # Desktop (Tauri) vs Web/Mobile adapters
│   │   ├── ai/                  # @tanstack/ai providers, map-reduce summarizer, prompts
│   │   └── export/              # Markdown, SRT, VTT, PDF formatters
│   ├── stores/                  # TanStack Store for player time, active lecture, UI state
│   └── routes/                  # TanStack Router pages
└── src-tauri/                   # Tauri v2 shell (Desktop today, Mobile targets later)
    ├── src/                     # Sidecar lifecycle, native dialogs, secure key storage
    └── tauri.conf.json
```

---

## 7. Next Immediate Steps

1. Confirm Python environment tooling preference (`uv` vs `pip`/`venv`) for `backend/`.
2. Start **Phase 1**: Scaffold `backend/` (FastAPI + SQLite + `/api/system/capabilities` hardware check + chunked upload/range streaming) and connect the frontend's typed API client.
