"""Select exact archive members. All writable paths live in the checkout."""

import os
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
ROOT = PROJECT / "work"
ASSETS = PROJECT / "web/assets"
EK = Path(os.environ.get("H3_EK", "C:/Program Files (x86)/Steam/steamapps/common/H3EK"))
MCC = Path(os.environ.get("H3_MCC", "C:/Program Files (x86)/Steam/steamapps/common/Halo The Master Chief Collection"))
PC = MCC / "halo3/fmod/pc"
EXE = EK / "bin/x64/7zr.exe"
ARCHIVE = EK / "H3EK.7z"
STAGE = ROOT / "stage"


@contextmanager
def atomic_output(path):
    """Publish only closed files. Keep the extension for Pillow and FFmpeg."""
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".build-", suffix=path.suffix, delete=False
    ) as f:
        temp = Path(f.name)
    try:
        yield temp
        for attempt in range(10):
            try:
                os.replace(temp, path)
                break
            except (
                PermissionError
            ):  # Windows readers can briefly hold the old file open
                if attempt == 9:
                    raise
                time.sleep(0.05)
    finally:
        temp.unlink(missing_ok=True)


def atomic_write(path, data):
    with atomic_output(path) as temp:
        temp.write_bytes(data)


def members():
    ROOT.mkdir(exist_ok=True)
    listing = subprocess.check_output([EXE, "l", ARCHIVE], cwd=ROOT).decode(
        "utf8", "replace"
    )
    return [s[53:] for s in listing.splitlines() if s[53:].startswith("tags\\")]


def extract(paths, name):
    selection = ROOT / (name + ".txt")
    selection.write_text("\n".join(sorted(paths)), encoding="utf8")
    # Only reuse a completed pass for this exact archive revision and selection.
    import hashlib

    stamp = ROOT / (name + ".stamp")
    stat = ARCHIVE.stat()
    revision = f"{stat.st_size}/{stat.st_mtime_ns}/{hashlib.sha256(selection.read_bytes()).hexdigest()}"
    if (
        not stamp.exists()
        or stamp.read_text() != revision
        or any(not (STAGE / p).is_file() for p in paths)
    ):
        subprocess.run(
            [EXE, "x", ARCHIVE, "@" + selection.name, "-ostage", "-aoa", "-bsp0"],
            cwd=ROOT,
            check=True,
        )
        assert all((STAGE / p).is_file() for p in paths)
        stamp.write_text(revision)


def wanted(p):
    tag = Path(p)
    group = tag.suffix
    if group == ".model_animation_graph":
        return (
            p
            == r"tags\objects\characters\masterchief\masterchief.model_animation_graph"
            or p.startswith("tags\\objects\\characters\\masterchief\\fp\\weapons\\")
        )
    if group == ".render_model" and p.startswith("tags\\objects\\weapons\\"):
        return not tag.stem.startswith("lod_")
    if group in (
        ".weapon",
        ".projectile",
        ".damage_effect",
        ".equipment",
        ".shader",
        ".shader_terrain",
        ".shader_halogram",
        ".shader_foliage",
        ".shader_custom",
        ".shader_decal",
        ".shader_water",
        ".light",
        ".contrail_system",
        ".beam_system",
        ".game_engine_settings_definition",
        ".light_volume_system",
        ".multiplayer_globals",
        ".area_screen_effect",
    ):
        return True
    if p.startswith("tags\\levels\\multi\\guardian\\"):
        return group.startswith(".scenario") and "lightmap" not in p
    if p.endswith(("globals\\globals.globals", "mp_masterchief.biped")):
        return True
    if group == ".effect":
        return True
    if group in (
        ".model",
        ".physics_model",
        ".collision_model",
        ".render_model",
        ".crate",
        ".scenery",
        ".biped",
        ".device_machine",
        ".vehicle",
    ):
        return any(
            s in p
            for s in (
                "\\levels\\multi\\guardian\\",
                "\\equipment\\",
                "\\multi\\powerups\\",
                "\\mp_masterchief\\",
                "\\battery\\",
                "\\power_core_for_stable\\",
                "\\energy_blade\\",
                "\\plasma_rifle_red\\",
                "\\multi\\blockers\\",
            )
        )
    return False


if __name__ == "__main__":
    paths = members()
    extract([p for p in paths if wanted(p)], "selection")
    from catalog import maps, parameters, shaders

    bitmaps = {
        "tags\\" + p + ".bitmap"
        for s in shaders()
        for p in maps(parameters(s)).values()
    }
    extract(sorted(bitmaps.intersection(paths)), "bitmaps")
