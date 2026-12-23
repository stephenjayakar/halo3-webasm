"""Extract Spartan binoculars CHUD collections, animations, strings, audio refs, and atlas."""

import struct
from functools import lru_cache
from pathlib import Path

import numpy as np
from blam import BASE, Tag, compact
from extract_widgets import (
    SKIN_COLOR_KEYS,
    hex_color,
    pack_atlas,
    pack_place,
    resolve_color,
    rgb_tuple,
    sprite_rgba,
    state_flags,
    widget_place,
)
from PIL import Image
from stage import ASSETS, PC, atomic_output

FORMAT_TAG = "H3BN1"
BINOCULAR_COLLECTIONS = (
    ("wide", "binoculars_wide_fullscreen", 1),
    ("narrow", "binoculars_narrow_fullscreen", 8),
)


def _tag_enum_map(tag_obj, field_name, field_type=None):
    for name, typ, _l, _c, x in tag_obj.fields:
        if name == field_name and (field_type is None or typ == field_type) and x in tag_obj.enums:
            return tag_obj.enums[x]
    raise KeyError(f"Enum not found for {field_name!r} ({field_type})")


def _decode_curve(raw):
    # source/math/function_definitions.cpp::evaluate_legacy and function_definition_types.h.
    if raw[0] == 2 and raw[32] == 0:
        return [1.0, 0.0]
    assert raw[0] == 8 and struct.unpack_from("<I", raw, 32)[0] == 1
    kind = raw[36]
    return [round(v, 7) for v in struct.unpack_from({4: "<2f", 7: "<4f"}[kind], raw, 44)]


@lru_cache(None)
def _extract_animation(path):
    # source/interface/chud/chud_draw.cpp::chud_apply_widget_animation_definition
    data = Tag(BASE / (path + ".chud_animation_definition")).parse()
    tracks = {}
    length = 0
    for channel, spec in (
        ("position", ("position",)),
        ("rotation", ("angles",)),
        ("scale", ("scale",)),
        ("alpha", ("scalar value",)),
        ("texture", ("texture scale", "texture offset")),
    ):
        for part in data[channel]:
            points = []
            for key in part["keyframes"]:
                t = int(key["base"]["time offset"])
                length = max(length, t)
                if channel == "position":
                    val = [round(float(v), 5) for v in key["position"]]
                elif channel == "rotation":
                    val = round(float(key["angles"][0]), 6)
                elif channel == "scale":
                    val = [round(float(v), 5) for v in key["scale"]]
                elif channel == "alpha":
                    val = round(float(key["scalar value"]), 6)
                elif channel == "texture":
                    val = [
                        round(float(key["texture scale"][0]), 6),
                        round(float(key["texture scale"][1]), 6),
                        round(float(key["texture offset"][0]), 6),
                        round(float(key["texture offset"][1]), 6),
                    ]
                points.append([t, val])
            tracks[channel] = {
                "keys": points,
                "curve": _decode_curve(part["default function"]["data"]),
            }
    period = int(data["runtime period msec"] or length)
    return {
        "name": Path(path).name,
        "flags": int(data["flags"]),
        "ms": period,
        "repeat": bool(data["flags"] & 2),
        "ping_pong": bool(data["flags"] & 4),
        "tracks": tracks,
    }


def _bake_chud_simple(arr, skin_colors, render):
    # source/rasterizer/hlsl/chud_simple.hlsl::build_subpixel_result_shared:
    #   background = A * g + B * (1 - g)
    #   result.rgb = background + C * b
    #   result.a   = a
    a, b, c = [
        np.array(rgb_tuple(resolve_color(skin_colors, render, slot)), dtype=np.float32)
        for slot in "ABC"
    ]
    g = arr[:, :, 1:2].astype(np.float32) / 255.0
    blue = arr[:, :, 2:3].astype(np.float32) / 255.0
    out = np.empty_like(arr)
    out[:, :, :3] = np.clip(np.rint(a * g + b * (1.0 - g) + c * blue), 0, 255).astype(np.uint8)
    out[:, :, 3] = arr[:, :, 3]
    return Image.fromarray(out, "RGBA")


def _extract_unic_strings(unic_path, wanted):
    t = Tag(BASE / (unic_path + ".multilingual_unicode_string_list")).parse()
    data = t["string data utf8"]
    out = {}
    for ref in t["string references"]:
        sid = ref["string id"]
        if sid in wanted:
            off = ref["english offset"]
            assert off >= 0, f"Missing English offset for {sid}"
            out[sid] = bytes(data[off:]).split(b"\0", 1)[0].decode("utf8")
    missing = set(wanted) - set(out)
    assert not missing, f"Missing HUD strings: {sorted(missing)}"
    return out


def _decimal_digits_from_flags(flag_bits, text_flag_enum):
    names = {text_flag_enum[i] for i in range(len(text_flag_enum)) if flag_bits & (1 << i)}
    if "decimal 1 digit" in names:
        return 1
    if "decimal 2 digits" in names:
        return 2
    if "decimal 3 digits" in names:
        return 3
    if "decimal 5 digits" in names:
        return 5
    return 0


def _normalize_text_flags_to_retail(flag_bits, text_flag_enum):
    # Map H3EK 19-bit text flags back to retail chud_draw.cpp::chud_text_widget_compute_string bits.
    retail_bits = {
        "string is a number": 0,
        "force 2-digit number": 1,
        "force 3-digit number": 2,
        "kudos": 3,
        "postfix m for meters": 4,
        "decimal 2 digits": 5,
        "decimal 3 digits": 6,
        "decimal 5 digits": 7,
        "superhuge nubmer": 8,
        "postfix x": 9,
        "wrap with brackets": 10,
        "format as time": 11,
        "format as hh-mm-ss time": 12,
        "format as budget number": 13,
        "kudos(negative)": 14,
    }
    out = 0
    for i, name in enumerate(text_flag_enum):
        if (flag_bits & (1 << i)) and name in retail_bits:
            out |= 1 << retail_bits[name]
    return out


def _extract_widget_animation(widget):
    for anim in widget["base"]["animation data"]:
        active = anim["active"]
        if active["animation"]:
            return {
                "input": int(active["input type"]),
                "flags": int(active["flags"]),
                **_extract_animation(active["animation"]["path"]),
            }
    return None


def _extract_sound_cues():
    # globals/globals.globals (@player information & @player representation)
    # source/units/units.cpp::units_weapon_update_zoom_sound
    g = Tag(BASE / "globals/globals.globals").parse()
    pi = g["@player information"][0]
    rep = g["@player representation"][0]
    in_ref = rep["binoculars zoom in sound"]
    out_ref = rep["binoculars zoom out sounds"]
    in_path = in_ref["path"].replace("\\", "/") if in_ref else None
    out_path = out_ref["path"].replace("\\", "/") if out_ref else None

    fsb_indices = {}
    if (PC / "sfx.fsb").is_file() and (PC / "sfx.fsb.info").is_file():
        from bank import samples

        want = {
            "zoom_in": Path(in_path).stem if in_path else None,
            "zoom_out": Path(out_path).stem if out_path else None,
        }
        for row in samples("sfx"):
            sid = row.get("sid")
            for k, target in want.items():
                if target and sid == target and k not in fsb_indices:
                    fsb_indices[k] = {
                        "fsb_index": int(row["i"]),
                        "sid": sid,
                        "rate": int(row["rate"]),
                        "frames": int(row["frames"]),
                    }

    return {
        "zoom_count": int(pi["binoculars zoom count"]),
        "zoom_range": [round(float(v), 4) for v in pi["binoculars zoom range"]],
        "zoom_in_tag": in_path,
        "zoom_out_tag": out_path,
        "sfx_fsb": fsb_indices,
    }


def _extract_hidden_when_binoculars(spartan):
    # Collections in spartan.chud_definition requiring binoculars disabled (unit misc bit 7 = 0x80)
    # or unzoomed state (unit zoom state bit 0 = 1).
    hide_on_binoc = []
    hide_on_zoom = []
    for col in spartan["widget collections"]:
        name = col["base"]["artist name"]
        st = state_flags(col)
        if st.get("unit misc state", 0) & 0x80:
            hide_on_binoc.append(name)
        if st.get("unit zoom state", 0) == 1:
            hide_on_zoom.append(name)
    return {"unit_misc_disabled": hide_on_binoc, "unzoomed_only": hide_on_zoom}


def _pack_virtual(curv, use_pc_safe):
    safe_x = round(curv["global safe frame horiz."], 4)
    safe_y = round(curv["global safe frame vert."], 4)
    has_safe = safe_x > 0.0 and safe_y > 0.0
    return {
        "res_flags": int(curv["res flags"]),
        "width": int(curv["virtual width"]),
        "height": int(curv["virtual height"]),
        "safe": [0.9, 0.9] if (has_safe and use_pc_safe) else ([safe_x, safe_y] if has_safe else [1.0, 1.0]),
        "tag_safe": [safe_x, safe_y],
        "curvature": {
            "fov": round(float(curv["source fov y"]), 7),
            "aspect": round(float(curv["source aspect"]), 6),
            "depth": round(float(curv["dest offset z"]), 6),
        },
    }


def export():
    globals_tag = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()
    skin = globals_tag["skins"][0]
    skin_colors = [skin[k] & 0xFFFFFFFF for k in SKIN_COLOR_KEYS]
    curv_by_res = {int(c["res flags"]): c for c in skin["curvature infos"]}

    spartan_tag = Tag(BASE / "ui/chud/spartan.chud_definition")
    spartan = spartan_tag.parse()
    ext_input_enum = _tag_enum_map(spartan_tag, "external input A")
    text_flag_enum = _tag_enum_map(spartan_tag, "flags", "long flags")
    font_enum = _tag_enum_map(spartan_tag, "font type")

    unic_path = skin["chud text"]["path"].replace("\\", "/")
    strings = _extract_unic_strings(unic_path, ("binocular_bit1", "binocular_bit2"))

    images = {}
    sprite_cache = {}
    collections = {}

    for variant, col_name, res_flag in BINOCULAR_COLLECTIONS:
        col = next(c for c in spartan["widget collections"] if c["base"]["artist name"] == col_name)
        st = state_flags(col)
        assert st.get("unit misc state", 0) == 64, (col_name, st)
        parent = pack_place(col["base"]["placement data"][0])

        bitmaps = []
        for w in col["bitmap widgets"]:
            render = w["base"]["render data"][0]
            assert render["shader type"] == 0, (col_name, w["base"]["artist name"], render["shader type"])
            bpath = w["bitmap"]["path"].replace("\\", "/")
            seq = int(w["sequence index"])
            cols_abc = tuple(resolve_color(skin_colors, render, slot) for slot in "ABC")
            cache_key = (bpath, seq, cols_abc)
            if cache_key not in sprite_cache:
                arr = sprite_rgba(bpath, seq)
                img = _bake_chud_simple(arr, skin_colors, render)
                tag_key = f"{Path(bpath).name}_{seq}"
                if cols_abc != (0, 0, 0):
                    tag_key += "_" + hex_color(cols_abc[2])[1:]
                assert tag_key not in images, tag_key
                images[tag_key] = img
                sprite_cache[cache_key] = tag_key
            row = {
                "name": w["base"]["artist name"],
                "image": sprite_cache[cache_key],
                "flags": int(w["flags"]),
                "shader": int(render["shader type"]),
                "external_inputs": [
                    ext_input_enum[render["external input A"]],
                    ext_input_enum[render["external input B"]],
                ],
                "colors": [hex_color(c) for c in cols_abc],
                **widget_place(w),
            }
            anim = _extract_widget_animation(w)
            if anim:
                row["animation"] = anim
            bitmaps.append(row)

        texts = []
        for tw in col["text widgets"]:
            render = tw["base"]["render data"][0]
            tflags = int(tw["flags"])
            tw_state = state_flags(tw)
            cols_abc = [hex_color(resolve_color(skin_colors, render, slot)) for slot in "ABC"]
            row = {
                "name": tw["base"]["artist name"],
                "input_string": tw["input string"],
                "flags": tflags,
                "retail_flags": _normalize_text_flags_to_retail(tflags, text_flag_enum),
                "is_number": bool(tflags & 1),
                "decimal_digits": _decimal_digits_from_flags(tflags, text_flag_enum),
                "font_type": int(tw["font type"]),
                "font_name": font_enum[tw["font type"]],
                "shader": int(render["shader type"]),
                "external_inputs": [
                    ext_input_enum[render["external input A"]],
                    ext_input_enum[render["external input B"]],
                ],
                "scalar_outputs": [int(render[f"scalar output {s}"]) for s in "ABCD"],
                "colors": cols_abc,
                **widget_place(tw),
            }
            if tw["input string"] in strings:
                row["text"] = strings[tw["input string"]]
            if tw_state:
                row["state"] = tw_state
            anim = _extract_widget_animation(tw)
            if anim:
                row["animation"] = anim
            texts.append(row)

        collections[variant] = {
            "name": col_name,
            "window_state": int(st.get("window state", 0)),
            "unit_misc_state": int(st.get("unit misc state", 0)),
            "virtual": _pack_virtual(curv_by_res[res_flag], use_pc_safe=(variant == "wide")),
            "parent": parent,
            "bitmaps": bitmaps,
            "texts": texts,
        }

    atlas, rects = pack_atlas(images, max_width=2048)
    with atomic_output(ASSETS / "binoculars.png") as tmp:
        atlas.save(tmp, optimize=True)

    payload = {
        "format": FORMAT_TAG,
        "world_units_to_meters": 3.048,
        "colors": {
            "primary": hex_color(skin_colors[0]),
            "secondary": hex_color(skin_colors[1]),
            "highlight": hex_color(skin_colors[2]),
            "flash": hex_color(skin_colors[3]),
            "crosshair_normal": hex_color(skin_colors[4]),
            "crosshair_enemy": hex_color(skin_colors[5]),
            "crosshair_friendly": hex_color(skin_colors[6]),
        },
        "strings": strings,
        "sounds": _extract_sound_cues(),
        "hides": _extract_hidden_when_binoculars(spartan),
        "rects": rects,
        "collections": collections,
    }
    compact(ASSETS / "binoculars.json", payload)
    print(
        f"binoculars: {len(collections)} collections, {len(rects)} sprites, "
        f"atlas {atlas.size[0]}x{atlas.size[1]}"
    )


if __name__ == "__main__":
    export()
