"""Resolve scenery references outside the map folders, including shared props."""
from functools import lru_cache
from pathlib import Path

from base_maps import MAPS
from blam import BASE, Tag
from catalog import GROUPS, parameters, shader_path
from stage import STAGE, extract, members


def objects(level):
    """Actual instances, in resource order. Object palettes include unused rows."""
    m = MAPS[level].scenario
    root = BASE / f"levels/multi/{m}/resources"
    for resource, categories in [
        ("scenery", (("crate", "crate"), ("scenery", "scenery"))),
        ("devices", (("machine", "device_machine"), ("control", "device_control"))),
    ]:
        p = root / f"{m}.scenario_{resource}_resource"
        if not p.exists():
            continue
        rows = Tag(p).parse()
        for kind, extension in categories:
            for placement in rows[kind + "s"]:
                ref = rows[kind + " palette"][placement["type"]]["name"]
                yield extension, dict(placement, path=ref["path"])


@lru_cache(maxsize=256)
def definition(path, kind):
    d = Tag(BASE / f"{path}.{kind}").parse()
    return d.get("device", d)["object"]


def model_ref(path, kind):
    ref = definition(path, kind)["model"]
    return ref and ref["path"]


def placed_dependencies():
    for level in MAPS:
        for kind, row in objects(level):
            yield row["path"], kind


def stage():
    paths = set(members())

    def fetch(targets, name):
        missing = {str(p.relative_to(STAGE)) for p in targets if not p.is_file()}
        selected = missing & paths
        if selected:
            print(name, len(selected), flush=True)
            extract(sorted(selected), name)

    refs = set(placed_dependencies())
    files = {BASE / f"{path}.{ext}" for path, ext in refs}
    # Archive members beside each placed, shared definition normally include
    # the linked model, collision and rendering tags. Follow redirects below.
    dirs = {str(p.parent.relative_to(STAGE)) for p in files if not p.exists()}
    files.update(STAGE / p for p in paths if p.rpartition("\\")[0] in dirs and Path(p).suffix)
    fetch(files, "object_files")
    models = {BASE / (name + ".model") for path, ext in refs if (name := model_ref(path, ext))}
    fetch(models, "object_models")
    deps = set()
    for p in sorted(models):
        d = Tag(p).parse()
        for name in ("render model", "collision model", "physics_model", "animation"):
            ref = d.get(name)
            if ref:
                extension = "model_animation_graph" if name == "animation" else name.replace(" ", "_")
                deps.add(BASE / f'{ref["path"]}.{extension}')
    fetch(deps, "object_resources")
    shaders = set()
    for p in sorted(deps):
        if p.suffix == ".render_model":
            for m in Tag(p).parse()["materials"]:
                ref = m["render method"]
                if ref and ref["group"] in GROUPS:
                    shaders.add(shader_path(ref))
    fetch(shaders, "object_shaders")
    textures = {BASE / (tex["path"] + ".bitmap") for p in shaders if p.exists()
                for v in parameters(p).values() if (tex := v["bitmap"])}
    fetch(textures, "object_textures")
    print(len(refs), "object types", len(models), "models", len(shaders), "shaders", len(textures), "bitmaps")


if __name__ == "__main__":
    stage()
