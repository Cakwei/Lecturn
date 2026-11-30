"""Stage backend/app into backend/.dist_app with minified Python sources.

Strips comments, docstrings, blank lines, and redundant whitespace while
preserving type annotations and parameter names required by FastAPI/Pydantic.
"""

from pathlib import Path
import shutil
import python_minifier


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

    minified_count = 0
    for py_file in sorted(dist_app.rglob("*.py")):
        source = py_file.read_text(encoding="utf-8")
        if not source.strip():
            continue
        minified = python_minifier.minify(
            source,
            filename=py_file.name,
            remove_annotations=False,
            remove_pass=True,
            remove_literal_statements=True,
            combine_imports=True,
            hoist_literals=True,
            rename_locals=False,
            rename_globals=False,
        )
        py_file.write_text(minified, encoding="utf-8")
        minified_count += 1

    print(f"Staged {dist_app} with {minified_count} minified Python files.")


if __name__ == "__main__":
    main()
