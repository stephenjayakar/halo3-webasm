"""Build a local Windows installation. All outputs stay in this checkout."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
REVISION = "fd0106503afb9ebc39af7321254bc7f27a9335b3"


def run(*cmd):
    print("+", *cmd, flush=True)
    subprocess.run(cmd, cwd=ROOT, check=True)


def require(path):
    if not path.is_file():
        sys.exit(f"Missing {path}. See README.md and BUILD.md.")
    return path


def prepare(wasm, assets):
    if sys.version_info < (3, 12) or sys.maxsize <= 2**32 or not __debug__:
        sys.exit("Use 64-bit Python 3.12 or newer with assertions enabled.")
    if sys.platform != "win32":
        sys.exit("The local extractor needs Windows x64 and the H3EK audio decoder.")
    os.chdir(ROOT)
    os.environ.update(PYTHON=sys.executable, PYTHONUTF8="1")
    for name in ("H3_EK", "H3_MCC", "H3_SOURCE", "H3_RECLAIMER_MODES",
                 "H3_FONT_PACKAGE", "H3_LLVM_BIN"):
        if os.environ.get(name):
            os.environ[name] = str(Path(os.environ[name]).resolve())
    os.environ.setdefault("H3_SOURCE", str(ROOT / "ref/halo-3"))
    src = Path(os.environ["H3_SOURCE"])
    require(src / "source/game/game_engine.cpp")
    require(src / "port/app/features/mp_bots.cpp")
    if (src / ".git").exists() and shutil.which("git"):
        head = subprocess.check_output(["git", "-C", src, "rev-parse", "HEAD"], text=True).strip()
        if head != REVISION:
            sys.exit(f"Expected reference revision {REVISION}, got {head}. See BUILD.md.")
    if os.environ.get("H3_RECLAIMER_MODES"):
        for name in ("gun-game.rmeg", "one-in-the-chamber.rmeg"):
            require(Path(os.environ["H3_RECLAIMER_MODES"]) / name)
    if assets:
        sys.path.insert(0, str(ROOT / "tools"))
        from stage import ARCHIVE, EK, EXE, MCC, PC
        for file in (ARCHIVE, EXE, EK / "bin/x64/libfsbvorbis64.dll",
                     MCC / "halo3/maps/guardian.map", PC / "sfx.fsb", PC / "english.fsb",
                     PC / "sfx.fsb.info", PC / "english.fsb.info",
                     MCC / "halo3/hopper_game_variants/h3_4v4_team_swat.bin",
                     MCC / "halo3/game_variants/slayer-0_010.bin"):
            require(file)
        if not (MCC / "halo3/hopper_map_variants").is_dir():
            sys.exit("Missing MCC Halo 3 hopper_map_variants directory. See BUILD.md.")
        if os.environ.get("H3_FONT_PACKAGE"):
            require(Path(os.environ["H3_FONT_PACKAGE"]))
        for tool in ("ffmpeg", "ffprobe", "npm.cmd"):
            if not shutil.which(tool):
                sys.exit(f"Install {tool} and add it to PATH.")
    if wasm:
        default = Path.home() / "tools/emsdk/upstream/bin"
        if not os.environ.get("H3_LLVM_BIN") and not default.is_dir():
            clang = shutil.which("clang++")
            if not clang:
                sys.exit("Set H3_LLVM_BIN to the LLVM or Emscripten bin directory.")
            default = Path(clang).parent
        os.environ.setdefault("H3_LLVM_BIN", str(default))
        for name in ("clang++.exe", "llvm-ar.exe", "wasm-ld.exe"):
            require(Path(os.environ["H3_LLVM_BIN"]) / name)
    for name in ("work", "web/pkg", "web/assets"):
        (ROOT / name).mkdir(parents=True, exist_ok=True)


def compile_wasm():
    target = ROOT / "target"
    run("cargo", "build", "--locked", "--release", "--target", "wasm32-unknown-unknown",
        "--target-dir", target)
    release = target / "wasm32-unknown-unknown/release"
    shutil.copyfile(release / "h3_preview.wasm", "web/assets/preview_widget.wasm")
    src = release / "h3_sim.wasm"
    dst = ROOT / "web/pkg/h3_sim.wasm"
    opt = Path(os.environ["H3_LLVM_BIN"]) / "wasm-opt.exe"
    if opt.is_file():
        run(opt, "-O3", "--enable-bulk-memory", "--enable-nontrapping-float-to-int",
            "--enable-sign-ext", src, "-o", dst)
    else:
        shutil.copyfile(src, dst)
    run("node", "scripts/build_network_lobby.mjs")
    shutil.copyfile(ROOT / "LICENSE", ROOT / "web/pkg/LICENSE")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    stage = parser.add_mutually_exclusive_group()
    stage.add_argument("--wasm-only", action="store_true", help="Recompile simulation, preview and lobby")
    stage.add_argument("--assets-only", action="store_true", help="Rebuild packs from your installed games")
    parser.add_argument("--previews", action="store_true", help="Capture map thumbnails using local Chrome")
    args = parser.parse_args()
    prepare(not args.assets_only, not args.wasm_only)
    if not args.wasm_only:
        run(shutil.which("npm.cmd"), "ci", "--ignore-scripts", "--no-audit", "--no-fund")
    if not args.assets_only:
        compile_wasm()
    if not args.wasm_only:
        run(sys.executable, "-u", "tools/build_assets.py")
    if args.previews:
        run("node", "scripts/capture_lobby_previews.mjs")
    print("Start with python scripts/serve.py")


if __name__ == "__main__":
    main()
