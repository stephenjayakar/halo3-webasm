"""Resolve the local map, vehicle, and HUD texture dependencies."""

from pathlib import Path

from base_maps import MAPS
from blam import BASE, Tag
from catalog import GROUPS, parameters, shader_path
from stage import ROOT, STAGE, extract, members


def select():
    chosen = set()
    shaders = set()
    inputs = set((ROOT / "runtime_inputs.txt").read_text().splitlines())
    inputs.update(f"tags\\levels\\multi\\{r.scenario}\\{r.scenario}.scenario_structure_bsp" for r in MAPS.values())
    for p in sorted(inputs):
        path = STAGE / p
        if path.suffix == ".scenario_structure_bsp" or path.suffix == ".render_model" and (
            path.stem in ("man_cannon_river", "fp_golf_club", "monitor")
            or path.with_suffix(".vehicle").exists()
        ):
            model = Tag(path).parse()
        elif path.suffix == ".vehicle":
            unit = Tag(path).parse()["unit"]
            ref = unit["object"]["model"]
            if not ref:
                continue
            m = BASE / (ref["path"] + ".model")
            if not m.exists():
                continue
            r = Tag(m).parse()["render model"]
            if not r or not (BASE / (r["path"] + ".render_model")).exists():
                continue
            model = Tag(BASE / (r["path"] + ".render_model")).parse()
        else:
            continue
        for mat in model["materials"]:
            if mat["render method"] and mat["render method"]["group"] in GROUPS:
                shaders.add(shader_path(mat["render method"]))
    paths = set(members())
    missing = {str(p.relative_to(STAGE)) for p in shaders if not p.is_file()} & paths
    if missing:
        extract(missing, "base_map_shaders")
    for path in sorted(shaders):
        if not path.exists():
            continue
        for parameter in parameters(path).values():
            if texture := parameter["bitmap"]:
                chosen.add("tags\\" + texture["path"] + ".bitmap")
    chosen.update(p for p in paths if p.startswith("tags\\ui\\chud\\bitmaps\\")
                  and (Path(p).stem in {"club_art", "spartan_outerring"} or "\\scopes\\" in p)
                  and p.endswith(".bitmap"))
    extract(sorted(chosen.intersection(paths)), "runtime_textures")


if __name__ == "__main__":
    select()
