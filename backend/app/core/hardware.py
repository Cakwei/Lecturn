import importlib.util
import os
import platform
import shutil
import subprocess
import sys
from dataclasses import dataclass

from app.media.installer import find_ffmpeg_binary


@dataclass(frozen=True)
class HardwareCapabilities:
    """Detected host OS, CPU, GPU acceleration, and FFmpeg status."""

    os_name: str
    arch: str
    cpu_count: int
    ffmpeg_available: bool
    ffmpeg_path: str | None
    cuda_available: bool
    mps_available: bool
    recommended_device: str
    recommended_compute_type: str


def _detect_cuda() -> bool:
    """Check CUDA availability via ctranslate2, torch, or nvidia-smi."""
    if importlib.util.find_spec("ctranslate2") is not None:
        try:
            import ctranslate2

            if ctranslate2.get_cuda_device_count() > 0:
                return True
        except Exception:
            pass

    if importlib.util.find_spec("torch") is not None:
        try:
            import torch

            if torch.cuda.is_available():
                return True
        except Exception:
            pass

    nvidia_smi = shutil.which("nvidia-smi")
    if nvidia_smi:
        try:
            res = subprocess.run(
                [nvidia_smi, "-L"],
                capture_output=True,
                timeout=3,
                check=False,
                creationflags=(
                    getattr(subprocess, "CREATE_NO_WINDOW", 0)
                    if sys.platform == "win32"
                    else 0
                ),
            )
            return res.returncode == 0 and bool(res.stdout.strip())
        except Exception:
            pass
    return False


def _detect_mps(os_name: str, arch: str) -> bool:
    """Check Apple Silicon / Metal Performance Shaders availability."""
    if os_name != "Darwin" or arch not in ("arm64", "aarch64"):
        return False

    if importlib.util.find_spec("mlx") is not None:
        return True

    if importlib.util.find_spec("torch") is not None:
        try:
            import torch

            return bool(torch.backends.mps.is_available())
        except Exception:
            pass

    # Apple Silicon Macs support Metal/MLX even before optional ML packages are installed
    return True


def detect_capabilities() -> HardwareCapabilities:
    """Inspect host hardware and return recommended Whisper execution settings."""
    os_name = platform.system()
    arch = platform.machine().lower()
    cpu_count = os.cpu_count() or 1
    ffmpeg_path = find_ffmpeg_binary()
    cuda_available = _detect_cuda()
    mps_available = _detect_mps(os_name, arch)

    if cuda_available:
        recommended_device = "cuda"
        recommended_compute_type = "float16"
    elif mps_available:
        recommended_device = "mps"
        recommended_compute_type = "float16"
    else:
        recommended_device = "cpu"
        recommended_compute_type = "int8"

    return HardwareCapabilities(
        os_name=os_name,
        arch=arch,
        cpu_count=cpu_count,
        ffmpeg_available=ffmpeg_path is not None,
        ffmpeg_path=ffmpeg_path,
        cuda_available=cuda_available,
        mps_available=mps_available,
        recommended_device=recommended_device,
        recommended_compute_type=recommended_compute_type,
    )
