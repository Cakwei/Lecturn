import json
import os
import platform
import shutil
import stat
import tarfile
import urllib.request
import zipfile
from pathlib import Path

from app.core.config import settings


def ffmpeg_binary_name() -> str:
    return "ffmpeg.exe" if platform.system() == "Windows" else "ffmpeg"


def managed_ffmpeg_path() -> Path:
    return settings.bin_dir / ffmpeg_binary_name()


def find_ffmpeg_binary() -> str | None:
    """
    Locate FFmpeg without bundling it in the app installer:
    1. LECTURE_TRANSCRIBE_FFMPEG_PATH env override
    2. App-managed runtime binary in `data/bin/ffmpeg(.exe)`
    3. System PATH (or common GUI-omitted paths like Homebrew on macOS)
    """
    env_path = os.environ.get("LECTURE_TRANSCRIBE_FFMPEG_PATH")
    if env_path and Path(env_path).is_file():
        return env_path

    managed = managed_ffmpeg_path()
    if managed.is_file():
        return str(managed)

    on_path = shutil.which("ffmpeg")
    if on_path:
        return on_path

    # macOS/Linux GUI apps launched outside a terminal inherit a minimal PATH
    # that omits Homebrew (/opt/homebrew/bin, /usr/local/bin) or WinGet links.
    common_candidates = (
        [
            Path("/opt/homebrew/bin/ffmpeg"),
            Path("/usr/local/bin/ffmpeg"),
            Path("/opt/local/bin/ffmpeg"),
            Path("/snap/bin/ffmpeg"),
        ]
        if platform.system() != "Windows"
        else [
            Path("C:/ffmpeg/bin/ffmpeg.exe"),
            Path.home() / "AppData/Local/Microsoft/WinGet/Links/ffmpeg.exe",
        ]
    )
    for candidate in common_candidates:
        if candidate.is_file():
            return str(candidate)

    return None


_BTBN_LATEST_API = (
    "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest"
)


def select_btbn_asset_url(
    release_json: dict, suffix: str
) -> str:
    """Pick the matching FFmpeg asset `browser_download_url` from GitHub release JSON."""
    for asset in release_json.get("assets", []):
        name = str(asset.get("name", ""))
        url = str(asset.get("browser_download_url", ""))
        if name.endswith(suffix) and "shared" not in name and url:
            return url
    raise RuntimeError(f"No BtbN FFmpeg asset ending with '{suffix}' found")


def _fetch_btbn_latest_url(suffix: str) -> str:
    req = urllib.request.Request(
        _BTBN_LATEST_API,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "lecture-transcribe"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        release_json = json.loads(resp.read().decode("utf-8"))
    return select_btbn_asset_url(release_json, suffix)


def _download_urls_for_host() -> tuple[str, str]:
    """Return (archive_url, archive_type) for the current OS/arch."""
    system = platform.system()
    machine = platform.machine().lower()

    if system == "Darwin":
        return ("https://evermeet.cx/ffmpeg/getrelease/zip", "zip")

    if system == "Windows":
        return (_fetch_btbn_latest_url("win64-gpl.zip"), "zip")

    if system == "Linux":
        arch_tag = "linuxarm64" if machine in ("arm64", "aarch64") else "linux64"
        return (_fetch_btbn_latest_url(f"{arch_tag}-gpl.tar.xz"), "tar.xz")

    raise RuntimeError(f"Unsupported OS for automatic FFmpeg install: {system}")


def install_ffmpeg_sync() -> Path:
    """
    Download and extract FFmpeg on demand into `settings.bin_dir`.
    Called after app installation (e.g., first-run setup wizard).
    """
    existing = find_ffmpeg_binary()
    if existing:
        return Path(existing)

    settings.ensure_dirs()
    url, archive_type = _download_urls_for_host()
    archive_path = settings.bin_dir / f"ffmpeg_download.{archive_type}"
    target_path = managed_ffmpeg_path()
    bin_name = ffmpeg_binary_name()

    try:
        urllib.request.urlretrieve(url, archive_path)

        if archive_type == "zip":
            with zipfile.ZipFile(archive_path, "r") as zf:
                member = next(
                    (
                        m
                        for m in zf.namelist()
                        if m.endswith(f"/{bin_name}") or m == bin_name
                    ),
                    None,
                )
                if not member:
                    raise RuntimeError("FFmpeg binary not found in downloaded zip")
                with zf.open(member) as src, open(target_path, "wb") as dst:
                    shutil.copyfileobj(src, dst)
        else:
            with tarfile.open(archive_path, "r:xz") as tf:
                member = next(
                    (
                        m
                        for m in tf.getmembers()
                        if m.isfile() and Path(m.name).name == bin_name
                    ),
                    None,
                )
                if not member:
                    raise RuntimeError("FFmpeg binary not found in downloaded archive")
                extracted = tf.extractfile(member)
                if extracted is None:
                    raise RuntimeError("Failed to extract FFmpeg from archive")
                with extracted, open(target_path, "wb") as dst:
                    shutil.copyfileobj(extracted, dst)

        if platform.system() != "Windows":
            target_path.chmod(
                target_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH
            )
        return target_path
    finally:
        archive_path.unlink(missing_ok=True)
