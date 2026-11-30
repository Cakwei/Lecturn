import asyncio
import importlib.util
import re
import shutil
import subprocess
import sys
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from app.core.config import settings
from app.media.chunker import _run_ffmpeg

# Official PaddleOCR PP-OCRv4 ONNX models (hosted via RapidOCR / HuggingFace mirror)
_PADDLE_OCR_FILES: list[tuple[str, str]] = [
    (
        "ch_PP-OCRv4_det_infer.onnx",
        "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx",
    ),
    (
        "ch_PP-OCRv4_rec_infer.onnx",
        "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx",
    ),
    (
        "ch_ppocr_mobile_v2.0_cls_infer.onnx",
        "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv3/ch_ppocr_mobile_v2.0_cls_train.onnx",
    ),
]
_MAX_MODEL_FILE_BYTES = 150 * 1024 * 1024  # 150 MiB safety cap per model file
_PTS_TIME_RE = re.compile(r"pts_time:(\d+(?:\.\d+)?)")


@dataclass(frozen=True)
class CapturedSlide:
    timestamp_ms: int
    image_path: Path
    extracted_text: str


def _detect_ocr_runtime() -> str | None:
    if importlib.util.find_spec("rapidocr") is not None:
        return "rapidocr-paddleocr"
    if importlib.util.find_spec("rapidocr_onnxruntime") is not None:
        return "rapidocr-onnxruntime"
    if importlib.util.find_spec("paddleocr") is not None:
        return "paddleocr"
    return None


def get_ocr_status() -> tuple[bool, str, list[str]]:
    """Return (available, engine_name, installed_model_files)."""
    models_dir = settings.ocr_models_dir
    installed = sorted(
        p.name for p in models_dir.glob("*.onnx") if p.is_file() and p.stat().st_size > 0
    )
    required_names = {name for name, _ in _PADDLE_OCR_FILES}
    models_ready = required_names.issubset(set(installed))
    runtime = _detect_ocr_runtime()
    if runtime == "paddleocr":
        return True, "paddleocr", installed
    available = bool(runtime and models_ready)
    return available, runtime or "paddleocr-onnx (runtime not installed)", installed


def install_ocr_models_sync(
    on_progress: Callable[[dict], None] | None = None,
) -> list[str]:
    """
    Ensure the PaddleOCR ONNX runtime is installed and download PP-OCRv4 ONNX
    models into `settings.ocr_models_dir`. Skips files already present on disk.
    """
    settings.ensure_dirs()
    if _detect_ocr_runtime() is None:
        if on_progress:
            on_progress(
                {
                    "stage": "downloading",
                    "file": "rapidocr",
                    "percent": 5,
                }
            )
        subprocess.run(
            [sys.executable, "-m", "pip", "install", "rapidocr>=3.0.0"],
            check=True,
            creationflags=(
                getattr(subprocess, "CREATE_NO_WINDOW", 0)
                if sys.platform == "win32"
                else 0
            ),
        )

    models_dir = settings.ocr_models_dir
    total_files = len(_PADDLE_OCR_FILES)
    installed: list[str] = []

    for idx, (filename, url) in enumerate(_PADDLE_OCR_FILES, start=1):
        dest = models_dir / filename
        if dest.is_file() and dest.stat().st_size > 0:
            installed.append(filename)
            if on_progress:
                on_progress(
                    {
                        "stage": "downloading",
                        "file": filename,
                        "file_index": idx,
                        "total_files": total_files,
                        "downloaded_bytes": dest.stat().st_size,
                        "total_bytes": dest.stat().st_size,
                        "percent": round((idx / total_files) * 100),
                    }
                )
            continue

        tmp_dest = models_dir / f"{filename}.part"
        req = urllib.request.Request(
            url, headers={"User-Agent": "lecturn-desktop"}
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            content_len = int(resp.headers.get("Content-Length") or 0)
            downloaded = 0
            last_pct = -1
            with open(tmp_dest, "wb") as out:
                while chunk := resp.read(256 * 1024):
                    downloaded += len(chunk)
                    if downloaded > _MAX_MODEL_FILE_BYTES:
                        raise RuntimeError(f"Model {filename} exceeded size limit")
                    out.write(chunk)
                    if on_progress:
                        file_frac = (
                            downloaded / content_len if content_len > 0 else 0.5
                        )
                        overall_pct = round(
                            (((idx - 1) + file_frac) / total_files) * 100
                        )
                        if overall_pct != last_pct:
                            last_pct = overall_pct
                            on_progress(
                                {
                                    "stage": "downloading",
                                    "file": filename,
                                    "file_index": idx,
                                    "total_files": total_files,
                                    "downloaded_bytes": downloaded,
                                    "total_bytes": content_len,
                                    "percent": min(99, overall_pct),
                                }
                            )
        tmp_dest.replace(dest)
        installed.append(filename)

    if on_progress:
        on_progress(
            {
                "stage": "done",
                "file": "",
                "file_index": total_files,
                "total_files": total_files,
                "downloaded_bytes": 0,
                "total_bytes": 0,
                "percent": 100,
            }
        )
    return installed


_rapid_ocr_instance = None


def run_paddle_ocr(image_path: Path) -> str:
    """Extract text from a slide/whiteboard image using PaddleOCR models."""
    global _rapid_ocr_instance
    runtime = _detect_ocr_runtime()
    models_dir = settings.ocr_models_dir
    det_path = models_dir / "ch_PP-OCRv4_det_infer.onnx"
    rec_path = models_dir / "ch_PP-OCRv4_rec_infer.onnx"
    cls_path = models_dir / "ch_ppocr_mobile_v2.0_cls_infer.onnx"

    if runtime == "rapidocr-paddleocr":
        from rapidocr import RapidOCR

        if not (det_path.is_file() and rec_path.is_file() and cls_path.is_file()):
            return ""
        if _rapid_ocr_instance is None:
            _rapid_ocr_instance = RapidOCR(
                params={
                    "Det.model_path": str(det_path),
                    "Rec.model_path": str(rec_path),
                    "Cls.model_path": str(cls_path),
                }
            )
        result = _rapid_ocr_instance(str(image_path))
        txts = getattr(result, "txts", None)
        if txts:
            return "\n".join(str(t).strip() for t in txts if str(t).strip())
        return ""

    if runtime == "rapidocr-onnxruntime":
        from rapidocr_onnxruntime import RapidOCR

        if not (det_path.is_file() and rec_path.is_file() and cls_path.is_file()):
            return ""
        if _rapid_ocr_instance is None:
            _rapid_ocr_instance = RapidOCR(
                det_model_path=str(det_path),
                rec_model_path=str(rec_path),
                cls_model_path=str(cls_path),
            )
        result, _ = _rapid_ocr_instance(str(image_path))
        if not result:
            return ""
        return "\n".join(str(row[1]).strip() for row in result if len(row) >= 2 and row[1])

    if runtime == "paddleocr":
        from paddleocr import PaddleOCR

        ocr = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
        res = ocr.ocr(str(image_path), cls=True)
        lines: list[str] = []
        for page in res or []:
            for item in page or []:
                if len(item) >= 2 and item[1]:
                    lines.append(str(item[1][0]).strip())
        return "\n".join(l for l in lines if l)

    return ""


def parse_showinfo_timestamps_ms(stderr_text: str) -> list[int]:
    """Extract millisecond timestamps from FFmpeg `showinfo` filter stderr."""
    return [
        int(round(float(m.group(1)) * 1000))
        for m in _PTS_TIME_RE.finditer(stderr_text)
    ]


async def extract_slide_frames(
    media_path: Path,
    lecture_id: str,
    scene_threshold: float = 0.3,
    min_interval_ms: int = 5000,
    max_frames: int = 120,
) -> list[CapturedSlide]:
    """
    Extract deduplicated slide/whiteboard frames from a video lecture using
    FFmpeg scene-change detection and run PaddleOCR on each frame.
    """
    slides_dir = settings.slides_dir / lecture_id
    shutil.rmtree(slides_dir, ignore_errors=True)
    slides_dir.mkdir(parents=True, exist_ok=True)

    out_pattern = slides_dir / "raw_%04d.jpg"
    vf = f"select='gt(scene,{scene_threshold})+eq(n,0)',showinfo"
    code, stderr_text = await _run_ffmpeg(
        [
            "-hide_banner",
            "-y",
            "-i",
            str(media_path),
            "-vf",
            vf,
            "-fps_mode",
            "vfr",
            "-frames:v",
            str(max_frames),
            "-q:v",
            "3",
            str(out_pattern),
        ],
        timeout_sec=600.0,
    )
    if code != 0:
        raise RuntimeError(f"FFmpeg slide extraction failed: {stderr_text[-400:]}")

    raw_files = sorted(slides_dir.glob("raw_*.jpg"))
    timestamps = parse_showinfo_timestamps_ms(stderr_text)
    ocr_available, _, _ = get_ocr_status()

    captured: list[CapturedSlide] = []
    last_ts = -min_interval_ms
    for idx, raw_file in enumerate(raw_files):
        ts_ms = timestamps[idx] if idx < len(timestamps) else idx * min_interval_ms
        if captured and (ts_ms - last_ts) < min_interval_ms:
            raw_file.unlink(missing_ok=True)
            continue

        final_path = slides_dir / f"slide_{len(captured):04d}_{ts_ms}.jpg"
        raw_file.replace(final_path)
        text = (
            await asyncio.to_thread(run_paddle_ocr, final_path)
            if ocr_available
            else ""
        )
        captured.append(
            CapturedSlide(
                timestamp_ms=ts_ms,
                image_path=final_path,
                extracted_text=text,
            )
        )
        last_ts = ts_ms

    return captured
