"""Build the self-contained Windows release from the current project files."""

import os
import subprocess
import sys
from importlib.util import find_spec
from pathlib import Path


ROOT = Path(__file__).resolve().parent
PDFJS = Path("node_modules/pdfjs-dist")


def main():
    if find_spec("kiwipiepy") is None:
        raise SystemExit("Install requirements-nlp.txt before building.")
    build = ROOT / ".build"
    build.mkdir(exist_ok=True)
    flags = [
        sys.executable, "-m", "PyInstaller", "--onefile", "--windowed",
        "--noconfirm", "--noupx", "--name", "CouncilCaptions",
        "--distpath", "dist", "--workpath", ".build/pyinstaller", "--specpath", ".build",
        "--exclude-module", "kiwipiepy_model", "--copy-metadata", "kiwipiepy",
        "--hidden-import", "pystray._win32",
    ]
    assets = [Path("web"), *(PDFJS / filename for filename in (
        "build/pdf.min.mjs", "build/pdf.worker.min.mjs", "cmaps",
        "standard_fonts", "wasm", "LICENSE",
    ))]
    for asset in assets:
        if not (ROOT / asset).exists():
            raise SystemExit(f"Missing build input: {asset}. Run npm ci first.")
        destination = asset if (ROOT / asset).is_dir() else asset.parent
        flags.extend(["--add-data", f"{(ROOT / asset).as_posix()}:{destination.as_posix()}"])
    subprocess.run(
        [*flags, "server.py"], cwd=ROOT, check=True,
        env={**os.environ, "PYINSTALLER_CONFIG_DIR": str(build / "cache")},
    )


if __name__ == "__main__":
    main()
