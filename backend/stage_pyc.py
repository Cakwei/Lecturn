"""Stage backend/app into backend/.dist_app with .pyc bytecode only (no .py sources).

Used by `npm run build:tauri` / `npx tauri build` so the packaged app does not
ship readable .py source files while keeping backend/app/ untouched for dev.
"""

import compileall
from pathlib import Path
import shutil


def main() -> None:
    backend_dir = Path(__file__).resolve().parent
    src_app = backend_dir / "app"
    dist_app = backend_dir / ".dist_app"

    if dist_app.exists():
        shutil.rmtree(dist_app)

    shutil.copytree(
        src_app,
        dist_app,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", "*.so", "*.c"),
    )

    ok = compileall.compile_dir(str(dist_app), legacy=True, force=True, quiet=1)
    if not ok:
        raise RuntimeError("Failed to compile backend/app to .pyc bytecode")

    removed = 0
    for py_file in dist_app.rglob("*.py"):
        py_file.unlink()
        removed += 1

    print(f"Staged {dist_app} with .pyc bytecode only ({removed} .py files stripped).")


if __name__ == "__main__":
    main()
