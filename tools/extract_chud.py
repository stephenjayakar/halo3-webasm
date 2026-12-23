"""Pack fullscreen crosshair widgets and zoom masks for Canvas2D."""

import struct
from functools import lru_cache
from pathlib import Path

from blam import BASE, Tag, compact
from catalog import WEAPONS, files
from extract_widgets import hex_color
from PIL import Image
from stage import ASSETS, atomic_output


@lru_cache(None)
def bitmap(path):
    return Tag(BASE / (path + ".bitmap")).parse()


@lru_cache(None)
def channel(path, index):
    group = bitmap(path)
    record = group["bitmaps"][index]
    size = record["width"], record["height"]
    pixels = group["processed pixel data"][record["pixels offset"]:]
    fmt = record["format"]
    if fmt == 0:
        return Image.frombytes("L", size, pixels)
    if fmt == 11:
        return Image.frombytes("RGBA", size, pixels, "raw", "BGRA").getchannel("A")
    return Image.frombytes("RGBA", size, pixels, "bcn", ({14: 1, 15: 2, 16: 3}[fmt],)).getchannel("A")


def sprite(path, seq):
    # chud_draw.cpp chud_bitmap_widget_compute_bitmap_info, sprite index 0
    group = bitmap(path)
    if 0 <= seq < len(group["sequences"]):
        row = group["sequences"][seq]
        if row["sprites"]:
            s = row["sprites"][0]
            image = channel(path, s["bitmap index"])
            gap = group["sprite spacing"]
            w, h = image.size
            return image.crop((round(s["left"]*w)+gap, round(s["top"]*h)+gap,
                               round(s["right"]*w)-gap, round(s["bottom"]*h)-gap))
        return channel(path, max(0, row["first bitmap index"]))
    return channel(path, 0)


def flags(row):
    return {k: v for a in row["base"]["state data"] for k, v in a.items() if v}


def curve(raw):
    # function_definitions.cpp::evaluate_legacy and function_definition_types.h.
    # These CHUD tracks use one-part compact linear or cubic scalar functions.
    if raw[0] == 2 and raw[32] == 0:
        return [1.0, 0.0]
    assert raw[0] == 8 and struct.unpack_from("<I", raw, 32)[0] == 1
    return list(struct.unpack_from({4: "<2f", 7: "<4f"}[raw[36]], raw, 44))


@lru_cache(None)
def animation(path):
    data = Tag(BASE / (path + ".chud_animation_definition")).parse()
    tracks = {}
    length = 0
    for channel, name in (("rotation", "angles"), ("scale", "scale"), ("alpha", "scalar value")):
        for part in data[channel]:
            points = []
            for key in part["keyframes"]:
                value = key[name]
                if channel == "rotation":
                    value = value[0]
                elif channel == "scale":
                    assert value[0] == value[1]
                    value = value[0]
                t = key["base"]["time offset"]
                points.append([t, value])
                length = max(length, t)
            tracks[channel] = {"keys": points, "curve": curve(part["default function"]["data"])}
    return {"ms": length, "repeat": bool(data["flags"] & 2), "tracks": tracks}


def widgets(path, images):
    out = []
    for collection in Tag(path).parse()["widget collections"]:
        for w in collection["bitmap widgets"]:
            if not w["bitmap"] or not w["base"]["placement data"]:
                continue
            state = {**flags(collection), **flags(w)}
            if not state.get("window state", 1) & 1:
                continue
            place = w["base"]["placement data"][0]
            if place["anchor type"] not in (4, 24) or 0 in place["widget scale"]:
                continue
            ref = w["bitmap"]["path"]
            name = Path(ref).name
            seq = w["sequence index"]
            kind = w["base"]["artist name"]
            if name in ("hud_reticles", "hud_vehicle_reticles", "club_art"):
                role = "reticle"
            elif name.endswith("_scope_elements"):
                role = "detail"
            elif name in ("battle_rifle_scope", "sniper_rifle_scope", "carbine_scope",
                          "beam_rifle_scope", "rocket_scope", "rocket__launcher_scope", "ssmg"):
                role = "scope"
            elif name == "spartan_outerring":
                role = "ring"
            elif name == "spartan_laser_reticule" and kind == "charge_triangle":
                role = "charge"
            else:
                continue
            key = name + "_" + str(seq)
            if key not in images:
                images[key] = sprite(ref, seq)
            row = {"image": key, "role": role, "flags": w["flags"], "zoom": state.get("unit zoom state", 0),
                       "state": state.get("weapon crosshair state", 0),
                       "origin": place["widget origin"], "offset": place["origin offset"],
                       "scale": place["widget scale"]}
            misc = state.get("weapon misc state", 0)
            if misc:
                row["misc"] = misc
            if place["anchor type"] == 24:
                row["tracking"] = True
            if kind == "crosshair_locked_flash":
                row["lock_flash"] = True
            for anim in w["base"]["animation data"]:
                active = anim["active"]
                if active["animation"]:
                    ref = active["animation"]["path"]
                    row["animation"] = animation(ref)
                    row["input"] = active["input type"]
            if row not in out:
                out.append(row)
    return out


def export():
    globals_tag = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()
    skin = globals_tag["skins"][0]
    images, groups = {}, {}
    definitions = {p.stem: p for p in files() if p.suffix == ".weapon"}
    for name in WEAPONS:
        ref = Tag(definitions[name]).parse()["player interface"]["chud interface"]
        groups[name] = widgets(BASE / (ref["path"] + ".chud_definition"), images)
        assert any(t["role"] == "reticle" for t in groups[name]), name
    for path in sorted((BASE / "ui/chud").glob("*.chud_definition")):
        if path.stem.startswith(("v_", "t_")):
            rows = widgets(path, images)
            if rows:
                groups[path.stem] = rows
    positions = {}
    x = y = line = 0
    for key, tile in sorted(images.items(), key=lambda item: -item[1].height):
        w, h = tile.size
        if x + w + 2 > 1024:
            x, y, line = 0, y + line, 0
        assert 0 < w < 1024 and h > 0 and tile.getbbox(), key
        positions[key] = (x+1, y+1, w, h)
        x += w + 2
        line = max(line, h + 2)
    atlas = Image.new("LA", (1024, y+line), (255, 0))
    alpha = Image.new("L", atlas.size)
    for key, rect in positions.items():
        alpha.paste(images[key], rect[:2])
    atlas.putalpha(alpha)
    with atomic_output(ASSETS / "reticles.png") as tmp:
        atlas.save(tmp, optimize=True)
    colors = [hex_color(skin[k]) for k in
              ("crosshair normal", "crosshair enemy)", "crosshair friendly")]
    compact(ASSETS / "reticles.json", {"groups": groups, "rects": positions, "colors": colors,
            "height": skin["curvature infos"][0]["virtual height"]})
    print(len(groups), "HUD definitions,", len(images), "sprites", atlas.size)


if __name__ == "__main__":
    export()
