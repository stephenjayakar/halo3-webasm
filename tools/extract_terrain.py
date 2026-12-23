"""Decode the selected maps' terrain material layers and blend masks."""

import json
import struct
import zlib
from pathlib import Path

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag
from materials import sample
from PIL import Image
from stage import ASSETS, atomic_write, extract, members

SIZE = 256
# Per material: blend, four base parameters and four detail parameters.
COLUMNS = 9


def uv(parameter):
    u = v = 1.0
    for row in parameter["animated parameters"]:
        b = row["function"]["data"]
        if len(b) < 8 or b[0] != 1:
            continue
        value = struct.unpack_from("<f", b, 4)[0]
        if row["type"] in (2, 3):
            u = value
        if row["type"] in (2, 4):
            v = value
    return u, v


def read_mask(path):
    b = Tag(BASE / (path + ".bitmap")).parse()
    plane = b["bitmaps"][0]
    size = (plane["width"], plane["height"])
    data = b["processed pixel data"][plane["pixels offset"]:]
    fmt = plane["format"]
    if fmt in (14, 15, 16):
        rgba = Image.frombytes("RGBA", size, data, "bcn", ({14: 1, 15: 2, 16: 3}[fmt],))
    else:
        assert fmt in (10, 11), (path, fmt)
        rgba = Image.frombytes("RGBA", size, data, "raw", "BGRA")
    # BC1 masks have three channels. Alpha is padding, never layer 4.
    values = np.array(rgba, dtype=np.float32)
    if fmt in (14, 10):
        values[:, :, 3] = 0
    values /= np.maximum(1, values.sum(2, keepdims=True))
    # Resample individual channels to preserve colors where mask alpha is 0.
    return np.stack([
        np.array(Image.fromarray(p).resize((SIZE, SIZE), Image.Resampling.BOX))
        for p in values.transpose(2, 0, 1)
    ], axis=2)


def stage_terrain_bitmaps():
    arch = set(members())
    wanted = set()
    for level in MAPS:
        meta_path = ASSETS / f"{level}_meta.json"
        if not meta_path.is_file():
            continue
        for mat in json.loads(meta_path.read_bytes())["materials"]:
            shader = BASE / mat["shader"]
            if shader.suffix != ".shader_terrain":
                continue
            rm = Tag(shader).parse()["render_method"]
            for v in rm["parameters"]:
                if not v.get("bitmap") or not v["bitmap"].get("path"):
                    continue
                ref = v["bitmap"]["path"].replace("/", "\\")
                ap = f"tags\\{ref}.bitmap"
                if ap in arch:
                    wanted.add(ap)
    missing = [p for p in wanted if not (BASE.parent / p).is_file()]
    if missing:
        extract(sorted(wanted), "terrain_bitmaps")


def build(level):
    materials = json.loads((ASSETS / f"{level}_meta.json").read_bytes())["materials"]
    params = np.zeros((len(materials), COLUMNS, 4), dtype="<f4")
    layers = {}
    missing = set()
    for index, mat in enumerate(materials):
        shader = BASE / mat["shader"]
        if shader.suffix != ".shader_terrain":
            continue
        rm = Tag(shader).parse()["render_method"]
        values = {v["parameter name"]: v for v in rm["parameters"] if v["bitmap"]}
        for col in range(COLUMNS):
            name = ("blend_map" if col == 0 else
                    f"base_map_m_{col-1}" if col <= 4 else f"detail_map_m_{col-5}")
            field = values.get(name)
            if not field or not field["bitmap"]["path"]:
                continue
            ref = field["bitmap"]["path"]
            if not (BASE / (ref + ".bitmap")).is_file():
                missing.add(Path(ref).name)
                continue
            if ref not in layers:
                if col == 0:
                    pixels = np.rint(read_mask(ref) * 255).astype("u1")
                else:
                    _, tile, _ = sample(ref)
                    if tile is None:
                        continue
                    # Quantize only albedo, never the blend weights.
                    tile = tile.quantize(96, dither=Image.Dither.NONE).convert("RGBA")
                    pixels = np.asarray(tile)
                assert pixels.shape == (SIZE, SIZE, 4)
                layers[ref] = (len(layers), pixels)
            params[index, col] = [*uv(field), layers[ref][0], 1]
    count = int(params[:, 0, 3].sum())
    assert len(layers) <= 256 and np.isfinite(params).all()
    data = struct.pack("<4sIII", b"H3T1", len(materials), len(layers), SIZE)
    data += params.tobytes() + b"".join(p.tobytes() for _, p in layers.values())
    packed = zlib.compress(data, 9)
    atomic_write(ASSETS / (level + "_terrain.bin"), packed)
    print(level, count, "terrain materials", len(layers), "tiles", len(packed), "bytes", "missing", sorted(missing))


if __name__ == "__main__":
    stage_terrain_bitmaps()
    for level in MAPS:
        build(level)
