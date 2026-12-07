"""Build the self-contained Windows release from the current project files."""

import os
import subprocess
import sys
from importlib.util import find_spec
from pathlib import Path


ROOT = Path(__file__).resolve().parent
PDFJS = Path("node_modules/pdfjs-dist")
EXE_VERSION = (1, 0, 1)


def main():
    if find_spec("kiwipiepy") is None:
        raise SystemExit("Install requirements-nlp.txt before building.")
    build = ROOT / ".build"
    build.mkdir(exist_ok=True)
    version = ".".join(map(str, EXE_VERSION))
    windows_version = (*EXE_VERSION, 0)
    version_file = build / "CouncilCaptions-version.txt"
    version_file.write_text(
        f"""VSVersionInfo(
  ffi=FixedFileInfo(filevers={windows_version}, prodvers={windows_version},
    mask=0x3f, flags=0, OS=0x40004, fileType=1, subtype=0, date=(0, 0)),
  kids=[
    StringFileInfo([StringTable('041204B0', [
      StringStruct('FileDescription', '충북도의회 생방송 AI자막'),
      StringStruct('FileVersion', '{version}'),
      StringStruct('ProductName', 'CouncilCaptions'),
      StringStruct('ProductVersion', '{version}'),
      StringStruct('OriginalFilename', 'CouncilCaptions.exe')
    ])]),
    VarFileInfo([VarStruct('Translation', [1042, 1200])])
  ]
)
""",
        encoding="utf-8",
    )
    flags = [
        sys.executable, "-m", "PyInstaller", "--onefile", "--windowed",
        "--noconfirm", "--noupx", "--name", "CouncilCaptions",
        "--distpath", "dist", "--workpath", ".build/pyinstaller", "--specpath", ".build",
        "--exclude-module", "kiwipiepy_model", "--copy-metadata", "kiwipiepy",
        "--hidden-import", "pystray._win32",
        "--version-file", str(version_file),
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
