"""Build the selected render-method options for multiplayer boundaries."""
import json
import struct
import zlib

from blam import BASE, Tag
from catalog import parameters
from extract_plasma import function
from extract_sky import periodic_samples
from match_events import runtime
from PIL import Image
from stage import ASSETS, atomic_write
from stage_objects import definition

SAMPLERS = ("warp_map", "self_illum_map", "self_illum_detail_map", "overlay_map", "overlay_detail_map")


def read(tag):
    return Tag(BASE / tag).parse()


def extract():
    materials = {}
    for source in ("koth/koth_hill_static", "vip/vip_destination_static"):
        mp = definition(f"objects/multi/{source}", "crate")["multiplayer object"][0]
        materials[source] = mp["boundary standard shader"]
    ref = materials["koth/koth_hill_static"]
    assert ref == materials["vip/vip_destination_static"] and ref["group"] == "rmhg"
    name = ref["path"].replace("\\", "/") + ".shader_halogram"
    material = read(name)["render_method"]
    groups = read(material["definition"]["path"] + ".render_method_definition")["categories"]
    assert [g["category name"] for g in groups[len(material["options"]):]] == ["distortion", "soft_fade"]
    options = {k["category name"]: k["options"][v["short"]]["option name"]
               for k, v in zip(groups[:len(material["options"])], material["options"], strict=True)}
    assert list(options.values()) == ["constant_color", "illum_detail", "additive", "first_person_never",
                                      "from_texture", "additive_detail", "simple"]
    args = parameters(BASE / name)
    assert args["overlay_detail_map"]["bitmap"] == args["self_illum_map"]["bitmap"]
    images = {}
    pixels = bytearray()
    modes = set()
    tracks = []
    for key in SAMPLERS:
        path = args[key]["bitmap"]["path"]
        if path not in images:
            tag = read(path + ".bitmap")
            info = tag["bitmaps"][0]
            w, h = info["width"], info["height"]
            assert info["format"] == 11
            src = tag["processed pixel data"][info["pixels offset"]:]
            r, g, b, alpha = Image.frombytes("RGBA", (w, h), src, "raw", "BGRA").split()
            assert r.tobytes() == g.tobytes() == b.tobytes() and alpha.getextrema() == (255, 255)
            images[path] = [w, h, info["curve"]]
            pixels += r.tobytes()
        for f in args[key]["animated parameters"]:
            assert not f["input name"] and not f["range name"] and f["type"] in (3, 4, 5, 6)
            tracks.append([SAMPLERS.index(key), f["type"]-3, f["time period"],
                           function(f["function"]["data"], modes)])
    assert [v[2] for v in images.values()] == [3, 3, 1, 3]

    def constant(key):
        f, = args[key]["animated parameters"]
        assert f["function"]["data"][0] == 1 and not f["input name"]
        v = function(f["function"]["data"], modes, f["type"] == 1)
        if "palette" in v:
            return [x/255 for x in v["palette"][0]]
        return v["range"][0]

    meta = {
        "images": list(images.values()), "tracks": tracks, "material": name, "options": options,
        "tables": {i: periodic_samples(i) for i in sorted(modes)},
        "team": [t["color"] for t in runtime()["universal"][0]["team colors"]],
        "neutral": [0.5]*3,  # game_engine_display.cpp global_real_argb_colors[_real_argb_grey]
        "edge": [*constant("edge_fade_edge_tint"), constant("edge_fade_power")],
        "center": constant("edge_fade_center_tint"),
        "warp": [constant("warp_amount_x"), constant("warp_amount_y")],
        "illum": [*constant("self_illum_color"), constant("self_illum_intensity")],
        "overlay": [*constant("overlay_tint"), constant("overlay_intensity")],
    }
    data = json.dumps(meta, allow_nan=False, separators=(",", ":")).encode()
    packed = zlib.compress(struct.pack("<4sI", b"H3IZ", len(data)) + data + pixels, 9)
    atomic_write(ASSETS / "implicit.bin", packed)
    print(name, len(images), "maps", len(packed), "bytes")


if __name__ == "__main__":
    extract()
