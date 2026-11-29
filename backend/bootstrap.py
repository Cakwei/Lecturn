"""Set up `backend/.venv` and install platform-specific STT packages for `tauri build`."""

import platform
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent
VENV = BACKEND / ".venv"
PY = VENV / ("Scripts/python.exe" if platform.system() == "Windows" else "bin/python")
MARKER = VENV / ".installed"
REQS = [BACKEND / "requirements.txt", BACKEND / "requirements-stt.txt"]


def main() -> None:
    if not PY.exists():
        subprocess.run([sys.executable, "-m", "venv", str(VENV)], check=True)

    # Skip pip install if requirements haven't changed since the last run
    newest_req = max(r.stat().st_mtime for r in REQS)
    if MARKER.exists() and MARKER.stat().st_mtime >= newest_req:
        print("[bootstrap] Backend dependencies up to date.")
        return

    subprocess.run(
        [str(PY), "-m", "pip", "install", "-r", str(REQS[0]), "-r", str(REQS[1])],
        check=True,
    )
    MARKER.touch()


if __name__ == "__main__":
    main()
