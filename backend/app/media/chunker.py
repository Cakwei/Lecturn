import asyncio
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from app.core.config import settings
from app.media.installer import find_ffmpeg_binary


@dataclass(frozen=True)
class ChunkWindow:
    """Represents a planned audio chunk in global lecture milliseconds."""

    index: int
    start_ms: int
    end_ms: int

    @property
    def duration_ms(self) -> int:
        return max(0, self.end_ms - self.start_ms)


def resolve_ffmpeg_path() -> str:
    """Resolve FFmpeg from env override, app-managed `data/bin`, or system PATH."""
    found = find_ffmpeg_binary()
    if found:
        return found
    raise RuntimeError(
        "FFmpeg is not installed yet. Run POST /api/system/ffmpeg/install "
        "from the in-app setup or install FFmpeg on PATH."
    )


_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_SILENCE_END_RE = re.compile(
    r"silence_end:\s*(\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(\d+(?:\.\d+)?)"
)


def parse_duration_ms(ffmpeg_stderr: str) -> int | None:
    """Parse `Duration: HH:MM:SS.xx` from ffmpeg stderr output into milliseconds."""
    match = _DURATION_RE.search(ffmpeg_stderr)
    if not match:
        return None
    hours = int(match.group(1))
    minutes = int(match.group(2))
    seconds = float(match.group(3))
    return int(round((hours * 3600 + minutes * 60 + seconds) * 1000))


def parse_silence_midpoints_ms(ffmpeg_stderr: str) -> list[int]:
    """Extract midpoint timestamps (ms) of detected silence intervals."""
    midpoints: list[int] = []
    for match in _SILENCE_END_RE.finditer(ffmpeg_stderr):
        end_sec = float(match.group(1))
        dur_sec = float(match.group(2))
        mid_sec = max(0.0, end_sec - dur_sec / 2.0)
        midpoints.append(int(round(mid_sec * 1000)))
    return midpoints


def compute_chunk_boundaries(
    total_duration_ms: int,
    silence_midpoints_ms: list[int],
    target_ms: int | None = None,
    overlap_ms: int | None = None,
    snap_window_ms: int = 60_000,
) -> list[ChunkWindow]:
    """
    Split a long lecture into silence-aligned chunks with slight overlap.

    For a 3+ hour lecture, snapping to natural pauses near `target_ms` prevents
    cutting words in half while keeping each chunk small enough for Whisper.
    """
    if total_duration_ms <= 0:
        return []

    target = target_ms if target_ms is not None else settings.chunk_target_seconds * 1000
    overlap = (
        overlap_ms if overlap_ms is not None else settings.chunk_overlap_seconds * 1000
    )
    target = max(10_000, target)
    overlap = max(0, min(overlap, target // 4))

    if total_duration_ms <= target:
        return [ChunkWindow(index=0, start_ms=0, end_ms=total_duration_ms)]

    sorted_silences = sorted(silence_midpoints_ms)
    windows: list[ChunkWindow] = []
    start_ms = 0
    idx = 0

    while start_ms < total_duration_ms:
        ideal_end = start_ms + target
        if ideal_end >= total_duration_ms:
            windows.append(
                ChunkWindow(index=idx, start_ms=start_ms, end_ms=total_duration_ms)
            )
            break

        # Find silence midpoint closest to ideal_end within [ideal_end - snap, ideal_end + snap]
        lo = max(start_ms + target // 2, ideal_end - snap_window_ms)
        hi = min(total_duration_ms - 5_000, ideal_end + snap_window_ms)
        candidates = [s for s in sorted_silences if lo <= s <= hi]

        split_point = (
            min(candidates, key=lambda s: abs(s - ideal_end))
            if candidates
            else ideal_end
        )
        end_ms = min(total_duration_ms, split_point + overlap)
        windows.append(ChunkWindow(index=idx, start_ms=start_ms, end_ms=end_ms))

        next_start = max(start_ms + 1_000, split_point)
        if next_start >= total_duration_ms:
            break
        start_ms = next_start
        idx += 1

    return windows


async def _run_ffmpeg(args: list[str], timeout_sec: float = 1800.0) -> tuple[int, str]:
    ffmpeg_bin = resolve_ffmpeg_path()
    proc = await asyncio.create_subprocess_exec(
        ffmpeg_bin,
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=(
            getattr(subprocess, "CREATE_NO_WINDOW", 0)
            if sys.platform == "win32"
            else 0
        ),
    )
    try:
        _stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=timeout_sec
        )
    except TimeoutError:
        proc.kill()
        await proc.wait()
        raise RuntimeError(f"FFmpeg timed out after {timeout_sec}s")
    return proc.returncode or 0, stderr.decode("utf-8", errors="replace")


async def probe_and_detect_silences(
    media_path: Path,
    noise_db: int = -35,
    min_silence_sec: float = 0.6,
) -> tuple[int, list[int]]:
    """Run a single fast FFmpeg pass to get total duration (ms) and silence midpoints."""
    code, stderr = await _run_ffmpeg(
        [
            "-hide_banner",
            "-i",
            str(media_path),
            "-af",
            f"silencedetect=noise={noise_db}dB:d={min_silence_sec}",
            "-vn",
            "-f",
            "null",
            "-",
        ]
    )
    duration_ms = parse_duration_ms(stderr)
    if duration_ms is None:
        raise RuntimeError(
            f"Could not determine media duration via FFmpeg (exit {code})"
        )
    silences = parse_silence_midpoints_ms(stderr)
    return duration_ms, silences


async def extract_wav_chunk(
    media_path: Path,
    out_wav_path: Path,
    start_ms: int,
    duration_ms: int,
) -> Path:
    """Extract a 16kHz mono 16-bit PCM WAV chunk for Whisper inference."""
    out_wav_path.parent.mkdir(parents=True, exist_ok=True)
    start_sec = f"{start_ms / 1000:.3f}"
    dur_sec = f"{duration_ms / 1000:.3f}"

    code, stderr = await _run_ffmpeg(
        [
            "-hide_banner",
            "-y",
            "-ss",
            start_sec,
            "-t",
            dur_sec,
            "-i",
            str(media_path),
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            str(out_wav_path),
        ]
    )
    if code != 0 or not out_wav_path.exists():
        raise RuntimeError(f"FFmpeg chunk extraction failed (exit {code}): {stderr[-400:]}")
    return out_wav_path
