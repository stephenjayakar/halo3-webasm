"""Build the animated plasma materials actually referenced by the compact model pack."""
import json
import struct
import zlib

import numpy as np
from blam import BASE, Tag
from catalog import parameters
from extract_sky import periodic_samples
from materials import srgb
from PIL import Image
from stage import ASSETS, atomic_write

SIDE = 512
SAMPLERS = ("noise_map_a", "noise_map_b", "alpha_mask_map")
STOPS = ("wide", "medium", "sharp")


def channel(path, component):
    """Preserve the mask's alpha independently from the noise's red channel."""
    bitmap = Tag(BASE / (path + ".bitmap")).parse()
    row = bitmap["bitmaps"][0]
    fmt = row["format"]
    codec, mode = ("raw", "BGRA") if fmt == 11 else ("bcn", {14: 1, 15: 2, 16: 3}[fmt])
    tex = Image.frombytes(
        "RGBA", (row["width"], row["height"]),
        bitmap["processed pixel data"][row["pixels offset"]:], codec, mode
    ).getchannel(component)
    curve = row["curve"]
    if component == "R" and curve != 3:
        assert curve in (0,1,2)
        values = np.arange(256, dtype=float) / 255
        tex = tex.point(np.rint((values**2 if curve else srgb(values))*255).astype(int).tolist())
    return tex.resize((SIDE,SIDE),Image.Resampling.BILINEAR).tobytes()


def function(data, modes, color=False):
    """c_function_definition::evaluate_legacy and map_to_color_range_legacy."""
    kind, flags, count = data[:3]
    assert kind in (1,2,3,8) and flags in (4,32,36)
    rec = {"type": kind, "clamp": bool(flags & 4)}
    if color:
        slots = {1: [0], 2: [0,3], 3: [0,1,3], 4: [0,1,2,3]}[count]
        rec["palette"] = [list(data[4+i*4:7+i*4][::-1]) for i in slots]
    else:
        rec["range"] = struct.unpack_from("<2f", data, 4)
    if kind == 2:
        # c_transition_function_compact, transition_function_evaluate (linear).
        assert data[32] == 0 and not (flags & 1)
        rec["line"] = struct.unpack_from("<ff", data, 36)
    if kind == 3:
        mode = data[32]
        modes.add(mode)
        rec.update(mode=mode, wave=struct.unpack_from("<4f",data,36))
    if kind == 8:
        parts = struct.unpack_from("<I",data,32)[0]
        assert 1 <= parts <= 3 and all(data[36+16*i] == 4 for i in range(parts))
        rec["lines"] = [struct.unpack_from("<3f",data,40+16*i) for i in range(parts)]
    return rec


def bubble_surface(material, definition, modes):
    """Resolve only the active halogram categories. Warp and overlay are off."""
    options = {c["category name"]: c["options"][k] for c, k in zip(definition["categories"], material["options"])}
    assert [options[k]["option name"] for k in
            ("self_illumination", "blend_mode", "warp", "overlay", "edge_fade")] == [
                "simple", "additive", "none", "none", "simple"]
    args = parameters(BASE / material["shader"])
    defaults = {}
    for k in ("self_illumination", "edge_fade"):
        source = options[k]["option"]["path"]
        for p in Tag(BASE / (source + ".render_method_option")).parse()["parameters"]:
            defaults[p["parameter name"]] = p
    # The default self-illumination map is a constant. Store its sampled RGB
    # into the material, avoiding a new sampler or texture layer for the shell.
    assert "self_illum_map" not in args
    image = Tag(BASE / (defaults["self_illum_map"]["default bitmap"]["path"] + ".bitmap")).parse()
    row, = image["bitmaps"]
    assert (row["width"], row["height"], row["format"], row["curve"]) == (1, 1, 11, 3)
    pixel = image["processed pixel data"][row["pixels offset"]:][:3][::-1]

    def constant(name):
        a, = args[name]["animated parameters"]
        assert not a["input name"] and a["function"]["data"][0] == 1
        return a["function"]["data"][4:8]

    color = constant("self_illum_color")[:3][::-1]
    intensity, = args["self_illum_intensity"]["animated parameters"]
    assert intensity["input name"] == "bloom"
    eq = Tag(BASE/"objects/equipment/bubbleshield/bubbleshield.equipment").parse()
    bloom, = (f for f in eq["item"]["object"]["functions"] if f["export name"] == "bloom")
    assert bloom["import name"] == "age" and defaults["edge_fade_edge_tint"]["default color"] == 0
    return {
        "name": material["name"], "blend": material["options"][2], "albedo": False,
        "textures": [], "tracks": [],
        "simple": [a*b/(255*255) for a, b in zip(pixel, color)],
        "duration": eq["proximity mine"][0]["self destruct time"],
        "bloom": function(bloom["default function"]["data"], modes),
        "intensity": function(intensity["function"]["data"], modes),
        "edge": [0, 0, 0, struct.unpack("<f", constant("edge_fade_power"))[0],
                 *(c/255 for c in constant("edge_fade_center_tint")[:3][::-1]), 1],
    }


def extract():
    manifest = json.loads((ASSETS / "models_manifest.json").read_text())
    defaults = Tag(BASE/"shaders/shader_options/illum_plasma.render_method_option").parse()
    defs = {p["parameter name"]:p for p in defaults["parameters"]}
    modes, layers, rows = set(), {}, {}
    # halogram_fx.hlsl_include shares self_illumination_fx, but its categories
    # omit bump mapping, material model, etc. Use its own option indices.
    definition = Tag(BASE / "shaders/halogram.render_method_definition").parse()
    for i, m in enumerate(manifest["materials"]):
        if m["name"] == "bubbleshield_physical":
            rows[i] = bubble_surface(m, definition, modes)
            continue
        halo = m["shader"].endswith(".shader_halogram") and m["options"] == [0, 3, 1, 0, 0, 0, 1]
        if not halo and not (m["shader"].endswith(".shader") and m["options"][6] == 3):
            continue
        p = parameters(BASE/m["shader"])
        tracks = []
        textures = []
        for key in SAMPLERS:
            tex = p.get(key,{}).get("bitmap") or defs[key]["default bitmap"]
            channel_id = (tex["path"], "A" if key == "alpha_mask_map" else "R")
            textures.append(layers.setdefault(channel_id, len(layers)))
        for key in (*SAMPLERS, "color_wide","color_medium","color_sharp","self_illum_intensity"):
            for a in p.get(key,{}).get("animated parameters",[]):
                assert a["type"] in range(7) or a["type"] == 8
                assert a["input name"] in ("","blade_activate","health","stowed")
                fn = function(a["function"]["data"], modes, a["type"] == 1)
                tracks.append([key,a["type"],a["input name"],a["time period"],fn])
        assert not any("thinness_"+s in p for s in STOPS)
        rows[i] = {"name": m["name"], "textures": textures, "tracks": tracks,
                   "blend": m["options"][2 if halo else 7],
                   "albedo": not halo and m["parameter"] == "base_map" and m["options"][0] == 0}
        if halo:
            options = {c["category name"]: c["options"][k]["option name"]
                       for c, k in zip(definition["categories"], m["options"])}
            assert (options["self_illumination"], options["blend_mode"], options["edge_fade"]) == (
                "plasma", "additive", "simple")
            def constant(name, p=p):
                a, = p[name]["animated parameters"]
                assert not a["input name"] and a["function"]["data"][0] == 1
                return a["function"]["data"][4:8]
            assert constant("albedo_color")[:3] == bytes(3)
            rows[i]["edge"] = [*(v/255 for v in constant("edge_fade_edge_tint")[:3][::-1]),
                               struct.unpack("<f", constant("edge_fade_power"))[0],
                               *(v/255 for v in constant("edge_fade_center_tint")[:3][::-1]), 1]
    blade = Tag(BASE/"objects/weapons/melee/energy_blade/energy_blade.weapon").parse()
    meta = {
        "side": SIDE, "layers": list(layers), "materials": rows, "tables": {i:periodic_samples(i) for i in sorted(modes)},
        "thinness": [defs["thinness_"+k]["default real value"] for k in STOPS],
        "intensity": defs["self_illum_intensity"]["default real value"],
        "blade_turn_on": blade["turn on time"],
    }
    meta_bytes=json.dumps(meta,separators=(",",":"),allow_nan=False).encode()
    out = bytearray(struct.pack("<4sI", b"H3PL",len(meta_bytes)))+meta_bytes
    for key,component in layers:
        if key == defs["alpha_mask_map"]["default bitmap"]["path"]:
            out += b"\xff"*(SIDE*SIDE)
        else:
            out += channel(key,component)
    packed = zlib.compress(out)
    atomic_write(ASSETS/"plasma.bin",packed)
    print(f"{len(rows)} materials, {len(layers)} texture channels, {len(modes)} tables, {len(packed)} bytes")


if __name__ == "__main__":
    extract()
