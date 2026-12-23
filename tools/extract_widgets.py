"""Pack Halo 3 CHUD shield, grenade, weapon, ammo, equipment, and motion sensor widgets."""

from functools import lru_cache
from pathlib import Path

import numpy as np
from blam import BASE, Tag, compact
from catalog import EQUIPMENT, GRENADES, WEAPONS, files
from extract_environment import linear_to_srgb
from PIL import Image
from stage import ASSETS, atomic_output

SKIN_COLOR_KEYS = (
    "primary background",
    "secondary background",
    "highlight background",
    "flash background",
    "crosshair normal",
    "crosshair enemy)",
    "crosshair friendly",
    "blip (base)",
    "blip (self)",
    "blip (enemy)",
    "blip (neutral)",
    "blip (friend)",
    "blip (ping)",
    "blip (custom onscreen)",
    "blip (custom offscreen)",
)


@lru_cache(None)
def rgb_tuple(packed):
    # CHUD shader constants are linear. Canvas2D and our pre-tinted atlas
    # are sRGB, unlike the linear intermediate in the native compositor.
    rgb = np.array([(packed >> shift) & 255 for shift in (16, 8, 0)])
    return tuple(int(x) for x in np.rint(linear_to_srgb(rgb / 255.0) * 255.0))


def hex_color(packed):
    return "#" + bytes(rgb_tuple(packed)).hex()


@lru_cache(None)
def bitmap_tag(path):
    return Tag(BASE / (path + ".bitmap")).parse()


@lru_cache(None)
def decode_rgba(path, index=0):
    group = bitmap_tag(path)
    record = group["bitmaps"][index]
    size = (record["width"], record["height"])
    pixels = group["processed pixel data"][record["pixels offset"] :]
    fmt = record["format"]
    if fmt == 0:
        a = np.array(Image.frombytes("L", size, pixels), dtype=np.uint8)
        z = np.zeros_like(a)
        return np.stack([z, z, z, a], axis=-1)
    if fmt == 11:
        return np.array(Image.frombytes("RGBA", size, pixels, "raw", "BGRA"), dtype=np.uint8)
    bcn = {14: 1, 15: 2, 16: 3}[fmt]
    return np.array(Image.frombytes("RGBA", size, pixels, "bcn", (bcn,)), dtype=np.uint8)


def sprite_rgba(path, seq, sprite=0):
    # interface/chud/chud_draw.cpp chud_bitmap_widget_compute_bitmap_info
    group = bitmap_tag(path)
    if 0 <= seq < len(group["sequences"]):
        row = group["sequences"][seq]
        if row["sprites"]:
            s = row["sprites"][sprite]
            arr = decode_rgba(path, s["bitmap index"])
            gap = group["sprite spacing"]
            h, w = arr.shape[:2]
            x0 = round(s["left"] * w) + gap
            y0 = round(s["top"] * h) + gap
            x1 = round(s["right"] * w) - gap
            y1 = round(s["bottom"] * h) - gap
            return arr[y0:y1, x0:x1]
        idx = max(0, min(row["first bitmap index"], len(group["bitmaps"]) - 1))
        return decode_rgba(path, idx)
    return decode_rgba(path, 0)


def tint_alpha(arr, rgb, alpha_scale=1.0):
    out = np.empty_like(arr)
    out[:, :, 0] = rgb[0]
    out[:, :, 1] = rgb[1]
    out[:, :, 2] = rgb[2]
    if alpha_scale == 1.0:
        out[:, :, 3] = arr[:, :, 3]
    else:
        out[:, :, 3] = np.clip(np.round(arr[:, :, 3].astype(np.float32) * alpha_scale), 0, 255).astype(
            np.uint8
        )
    return Image.fromarray(out, "RGBA")


def tint_two_tone(arr, rgb_b, rgb_a, alpha_scale=1.0):
    t = arr[:, :, 1].astype(np.float32) / 255.0
    out = np.empty_like(arr)
    for c in range(3):
        out[:, :, c] = np.clip(np.round(rgb_b[c] * (1.0 - t) + rgb_a[c] * t), 0, 255).astype(np.uint8)
    if alpha_scale == 1.0:
        out[:, :, 3] = arr[:, :, 3]
    else:
        out[:, :, 3] = np.clip(np.round(arr[:, :, 3].astype(np.float32) * alpha_scale), 0, 255).astype(
            np.uint8
        )
    return Image.fromarray(out, "RGBA")


def mix_rgb(c0, c1, frac):
    return tuple(round(c0[i] * (1.0 - frac) + c1[i] * frac) for i in range(3))


def state_flags(row):
    return {k: v for a in row["base"]["state data"] for k, v in a.items() if v}


def pack_place(place):
    if not place:
        return None
    sx, sy = place["widget scale"]
    return {
        "anchor": place["anchor type"],
        "origin": [round(place["widget origin"][0], 4), round(place["widget origin"][1], 4)],
        "offset": [round(place["origin offset"][0], 4), round(place["origin offset"][1], 4)],
        "scale": [round(1.0 if sx == 0.0 else sx, 4), round(1.0 if sy == 0.0 else sy, 4)],
    }


def widget_place(widget):
    data = widget["base"]["placement data"]
    return pack_place(data[0]) if data else None


def resolve_color(skin_colors, rend, slot):
    # interface/chud/chud_draw.cpp chud_render_data_fetch_color_output
    idx = rend[f"color output {slot}"]
    if 14 <= idx < 14 + len(skin_colors):
        return skin_colors[idx - 14]
    if 0 <= idx < 4:
        return rend[f"custom color {'ABCD'[idx]}"]
    return skin_colors[2]


def fill_x_range(arr):
    xs = np.where(arr[:, :, 3] > 0)[1]
    assert len(xs) > 0
    return [int(xs.min()), int(xs.max()) + 1]


def extract_ballistic_layout(arr):
    b_chan = arr[:, :, 2]
    a_chan = arr[:, :, 3]
    vals = sorted(int(v) for v in np.unique(b_chan[a_chan > 0]) if v > 0)
    assert vals, "empty ballistic meter"
    boxes = []
    overlaps = 0
    for v in vals:
        ys, xs = np.where((b_chan == v) & (a_chan > 0))
        x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        boxes.append([x0, y0, x1 - x0, y1 - y0])
        if np.count_nonzero((a_chan[y0:y1, x0:x1] > 0) & (b_chan[y0:y1, x0:x1] != v)) > 0:
            overlaps += 1
    if overlaps == 0:
        return {"kind": "rects", "count": len(vals), "rects": boxes}
    slopes = []
    for v in vals:
        ys, xs = np.where((b_chan == v) & (a_chan > 0))
        m, _ = np.polyfit(ys, xs, 1)
        slopes.append(float(m))
    slope = float(np.median(slopes))
    projs = {}
    for v in vals:
        ys, xs = np.where((b_chan == v) & (a_chan > 0))
        p = xs - slope * ys
        projs[v] = (float(p.min()), float(p.max()))
    cuts = []
    for idx, v in enumerate(vals):
        if idx + 1 < len(vals):
            nxt = vals[idx + 1]
            cuts.append(round(0.5 * (projs[v][0] + projs[nxt][1]), 2))
        else:
            cuts.append(round(projs[v][0] - 2.0, 2))
    return {"kind": "slant", "count": len(vals), "slope": round(slope, 5), "cuts": cuts}


def extract_visor(spartan, skin_colors, images):
    # Spartan fullscreen (720) subwidgets. The 480p/i groups are TV modes.
    # Preserve the flags for the mirrored half-quads at the screen edges.
    result = []
    for group in spartan["widget collections"]:
        name = group["base"]["artist name"]
        if name not in ("in_helmet_top", "in_helmet_bottom"):
            continue
        assert state_flags(group)["unit zoom state"] == 1
        for widget in group["bitmap widgets"]:
            if state_flags(widget)["window state"] != 1:
                continue
            render = widget["base"]["render data"][0]
            assert render["shader type"] in (0, 24)
            pixels = sprite_rgba(widget["bitmap"]["path"], widget["sequence index"])
            # chud_{really_simple,simple}_hlsl::build_subpixel_result_shared
            a, b, c = [np.array(rgb_tuple(resolve_color(skin_colors, render, slot)),
                                dtype=np.float32) for slot in "ABC"]
            g = pixels[:, :, 1:2].astype(np.float32) / 255.0
            blue = pixels[:, :, 2:3].astype(np.float32) / 255.0
            baked = pixels.copy()
            baked[:, :, :3] = np.clip(np.rint(a * g + b * (1 - g) + c * blue), 0, 255)
            key = name + "_" + widget["base"]["artist name"]
            images[key] = Image.fromarray(baked, "RGBA")
            result.append({"parent": widget_place(group), "key": key,
                               "placement": {**widget_place(widget), "flags": widget["flags"]}})
    assert len(result) == 4
    return result


def extract_shield(spartan, skin_colors, images):
    col = next(c for c in spartan["widget collections"] if c["base"]["artist name"] == "shield_meter")
    parent = pack_place(col["base"]["placement data"][0])
    by_name = {}
    for w in col["bitmap widgets"]:
        st = state_flags(w)
        if st.get("window state", 1) & 1:
            by_name[w["base"]["artist name"]] = w

    meter_w = by_name["meter"]
    border_w = by_name["border"]
    bleed_w = by_name["flahsy"]
    meter_r = meter_w["base"]["render data"][0]
    border_r = border_w["base"]["render data"][0]
    bleed_r = bleed_w["base"]["render data"][0]

    sm_arr = sprite_rgba(meter_w["bitmap"]["path"], meter_w["sequence index"])
    sb_arr = sprite_rgba(border_w["bitmap"]["path"], border_w["sequence index"])
    bl_arr = sprite_rgba(bleed_w["bitmap"]["path"], bleed_w["sequence index"])

    c_empty = rgb_tuple(resolve_color(skin_colors, meter_r, "D"))
    c_top = rgb_tuple(resolve_color(skin_colors, meter_r, "B"))
    c_bot = rgb_tuple(resolve_color(skin_colors, meter_r, "A"))
    c_flash = rgb_tuple(resolve_color(skin_colors, meter_r, "E"))
    c_white = rgb_tuple(resolve_color(skin_colors, meter_r, "C"))
    c_border = rgb_tuple(resolve_color(skin_colors, border_r, "A"))
    c_border_flash = rgb_tuple(resolve_color(skin_colors, border_r, "E"))
    c_bleed = rgb_tuple(resolve_color(skin_colors, bleed_r, "A"))

    images["shield_meter_empty"] = tint_alpha(sm_arr, c_empty)
    images["shield_meter_fill"] = tint_two_tone(sm_arr, c_top, c_bot)
    images["shield_meter_low"] = tint_two_tone(sm_arr, mix_rgb(c_flash, c_white, 0.25), c_flash)
    images["shield_border_normal"] = tint_alpha(sb_arr, c_border)
    images["shield_border_flash"] = tint_alpha(sb_arr, c_border_flash)
    images["shield_flash_bleed"] = tint_alpha(bl_arr, c_bleed)

    overshields = []
    for idx, wname in enumerate(("meter_sup2", "meter_sup3", "meter_sup4"), start=1):
        ow = by_name[wname]
        ornd = ow["base"]["render data"][0]
        oc_hi = rgb_tuple(resolve_color(skin_colors, ornd, "B"))
        oc_lo = rgb_tuple(resolve_color(skin_colors, ornd, "D"))
        key = f"shield_meter_os{idx}"
        images[key] = tint_two_tone(sm_arr, oc_hi, mix_rgb(oc_hi, oc_lo, 0.35))
        overshields.append(key)

    return {
        "parent": parent,
        "fill_range": fill_x_range(sm_arr),
        "border": dict(
            image="shield_border_normal",
            flash="shield_border_flash",
            flags=border_w["flags"],
            **widget_place(border_w),
        ),
        "meter": dict(
            empty="shield_meter_empty",
            fill="shield_meter_fill",
            low="shield_meter_low",
            overshields=overshields,
            flags=meter_w["flags"],
            **widget_place(meter_w),
        ),
        "bleed": dict(
            image="shield_flash_bleed",
            flags=bleed_w["flags"],
            **widget_place(bleed_w),
        ),
    }


def extract_motion_sensor(spartan, globals_tag, skin, skin_colors, images):
    col = next(c for c in spartan["widget collections"] if c["base"]["artist name"] == "motion_tracker")
    parent = pack_place(col["base"]["placement data"][0])
    by_name = {w["base"]["artist name"]: w for w in col["bitmap widgets"]}

    body_w = by_name["motion_tracker"]
    ping_w = by_name["ping"]
    range_marks = {}

    body_r = body_w["base"]["render data"][0]
    body_arr = sprite_rgba(body_w["bitmap"]["path"], body_w["sequence index"])
    images["motion_tracker_body"] = tint_two_tone(
        body_arr,
        rgb_tuple(resolve_color(skin_colors, body_r, "B")),
        rgb_tuple(resolve_color(skin_colors, body_r, "A")),
    )

    ping_r = ping_w["base"]["render data"][0]
    ping_arr = sprite_rgba(ping_w["bitmap"]["path"], ping_w["sequence index"])
    images["motion_tracker_ping"] = tint_alpha(
        ping_arr, rgb_tuple(resolve_color(skin_colors, ping_r, "A"))
    )

    # chud.cpp, active_flags[7]. Only these four ranges have CHUD bitmaps.
    for meters in (10, 25, 75, 150):
        name = f"motion_tracker_{meters}m"
        w = by_name[name]
        r = w["base"]["render data"][0]
        arr = sprite_rgba(w["bitmap"]["path"], w["sequence index"])
        images[name] = tint_alpha(arr, rgb_tuple(resolve_color(skin_colors, r, "A")))
        range_marks[f"range_{meters}m"] = dict(image=name, flags=w["flags"], **widget_place(w))

    ping_tag = Tag(BASE / "ui/chud/animations/motion_tracker_ping.chud_animation_definition").parse()
    scale_kf = [
        [k["base"]["time offset"], round(k["scale"][0], 4)]
        for k in ping_tag["scale"][0]["keyframes"]
    ]
    alpha_kf = [
        [k["base"]["time offset"], round(k["scalar value"], 4)]
        for k in ping_tag["alpha"][0]["keyframes"]
    ]
    period_ms = max(k[0] for k in scale_kf + alpha_kf)

    blip_path = globals_tag["blip texture reference"]["path"]
    blip_colors = {
        "enemy": skin_colors[9],
        "friend": skin_colors[11],
        "self": skin_colors[8],
        "ping": skin_colors[12],
    }
    blips = {}
    for role, col_val in blip_colors.items():
        rgb = rgb_tuple(col_val)
        keys = []
        for seq in range(4):
            key = f"blip_{role}_{seq}"
            images[key] = tint_alpha(sprite_rgba(blip_path, seq), rgb)
            keys.append(key)
        blips[role] = keys

    curv = skin["curvature infos"][0]
    return {
        "parent": parent,
        "origin": [round(curv["sensor origin"][0], 4), round(curv["sensor origin"][1], 4)],
        "radius": round(curv["sensor radius"], 4),
        "blip_radius": round(curv["blip radius"], 4),
        "blip_scales": [
            round(globals_tag["medium blip scale"], 4),
            round(globals_tag["small blip scale"], 4),
            round(globals_tag["large blip scale"], 4),
        ],
        "body": dict(image="motion_tracker_body", flags=body_w["flags"], **widget_place(body_w)),
        "ping": dict(image="motion_tracker_ping", flags=ping_w["flags"], **widget_place(ping_w)),
        "ping_anim": {"period_ms": period_ms, "scale": scale_kf, "alpha": alpha_kf},
        **range_marks,
        "blips": blips,
    }


def extract_grenades(spartan, skin_colors, images):
    col_names = ("frag_grenade", "plasma_grenade", "brute_grenade", "firebomb_grenade")
    by_col = {c["base"]["artist name"]: c for c in spartan["widget collections"]}
    out = []
    for gid, cname in zip(GRENADES, col_names, strict=True):
        col = by_col[cname]
        parent = pack_place(col["base"]["placement data"][0])
        bms = {w["base"]["artist name"]: w for w in col["bitmap widgets"]}
        txs = {w["base"]["artist name"]: w for w in col["text widgets"]}

        sch_w = bms["schematic"]
        hil_w = bms["hilight"]
        cnt_w = txs["grenade_count"]

        sch_r = sch_w["base"]["render data"][0]
        hil_r = hil_w["base"]["render data"][0]
        cnt_r = cnt_w["base"]["render data"][0]

        sch_key = f"grenade_{sch_w['sequence index']}"
        if sch_key not in images:
            images[sch_key] = tint_alpha(
                sprite_rgba(sch_w["bitmap"]["path"], sch_w["sequence index"]),
                rgb_tuple(resolve_color(skin_colors, sch_r, "A")),
            )

        hil_key = "grenade_hilight"
        if hil_key not in images:
            images[hil_key] = tint_alpha(
                sprite_rgba(hil_w["bitmap"]["path"], hil_w["sequence index"]),
                rgb_tuple(resolve_color(skin_colors, hil_r, "C")),
            )

        out.append(
            {
                "id": gid,
                "parent": parent,
                "schematic": dict(image=sch_key, flags=sch_w["flags"], **widget_place(sch_w)),
                "highlight": dict(image=hil_key, flags=hil_w["flags"], **widget_place(hil_w)),
                "count": dict(
                    color=hex_color(resolve_color(skin_colors, cnt_r, "A")),
                    flags=cnt_w["flags"],
                    **widget_place(cnt_w),
                ),
            }
        )
    return out


def extract_equipment(skin_colors, images):
    eq_tags = {p.stem: p for p in files() if p.suffix == ".equipment"}
    out = {}
    for eid in EQUIPMENT:
        tag_path = eq_tags.get(f"{eid}_equipment")
        if not tag_path:
            continue
        ref = Tag(tag_path).parse().get("chud interface")
        if not ref:
            continue
        ch = Tag(BASE / (ref["path"] + ".chud_definition")).parse()
        col = ch["widget collections"][0]
        parent = pack_place(col["base"]["placement data"][0])
        w = col["bitmap widgets"][0]
        r = w["base"]["render data"][0]
        key = f"equip_{eid}"
        images[key] = tint_alpha(
            sprite_rgba(w["bitmap"]["path"], w["sequence index"]),
            rgb_tuple(resolve_color(skin_colors, r, "A")),
        )
        out[eid] = {
            "parent": parent,
            "schematic": dict(image=key, flags=w["flags"], **widget_place(w)),
        }
    return out


def ensure_divider(path, skin_colors, rend, images):
    key = "weapon_divider"
    if key not in images:
        images[key] = tint_alpha(
            sprite_rgba(path, 0), rgb_tuple(resolve_color(skin_colors, rend, "A"))
        )
    return key


def ensure_schematic(path, seq, skin_colors, rend, images):
    stem = Path(path).name
    key = f"weap_{stem}_{seq}"
    if key not in images:
        images[key] = tint_alpha(
            sprite_rgba(path, seq), rgb_tuple(resolve_color(skin_colors, rend, "A"))
        )
    return key


def ensure_ballistic(path, seq, skin_colors, rend, images, ballistic_meta):
    skey = str(seq)
    fill_key = f"bm_{seq}_fill"
    empty_key = f"bm_{seq}_empty"
    flash_key = f"bm_{seq}_flash"
    if skey not in ballistic_meta:
        arr = sprite_rgba(path, seq)
        ballistic_meta[skey] = extract_ballistic_layout(arr)
        c_fill = rgb_tuple(resolve_color(skin_colors, rend, "B"))
        c_empty_base = rgb_tuple(resolve_color(skin_colors, rend, "C"))
        c_flash = rgb_tuple(resolve_color(skin_colors, rend, "D"))
        images[fill_key] = tint_alpha(arr, c_fill)
        images[empty_key] = tint_alpha(arr, mix_rgb(c_empty_base, c_fill, 0.22), alpha_scale=0.65)
        images[flash_key] = tint_alpha(arr, c_flash)
    return {"kind": "ballistic", "seq": skey, "fill": fill_key, "empty": empty_key, "flash": flash_key}


def ensure_energy_meter(path, skin_colors, rend, images):
    stem = Path(path).name
    is_flat = stem == "energy_meters"
    variant = "flat" if is_flat else "heat"
    fill_key = f"energy_{variant}_fill"
    empty_key = f"energy_{variant}_empty"
    arr = sprite_rgba(path, 0)
    if fill_key not in images:
        c_a = rgb_tuple(resolve_color(skin_colors, rend, "A"))
        c_b = rgb_tuple(resolve_color(skin_colors, rend, "B"))
        c_empty = rgb_tuple(skin_colors[0])
        images[fill_key] = tint_two_tone(arr, c_a, c_b)
        images[empty_key] = tint_alpha(arr, c_empty, alpha_scale=0.55)
    ext_a = rend["external input A"]
    source = "heat" if ext_a == 8 else ("battery" if ext_a == 9 else "loaded")
    max_val = round(rend["custom scalar D"], 4)
    return {
        "kind": "energy",
        "source": source,
        "max_val": max_val,
        "fill": fill_key,
        "empty": empty_key,
        "fill_range": fill_x_range(arr),
    }


def ensure_energy_border(path, seq, skin_colors, rend, images):
    key = f"energy_border_{seq}"
    if key not in images:
        arr = sprite_rgba(path, seq)
        if seq == 1:
            images[key] = tint_alpha(arr, rgb_tuple(resolve_color(skin_colors, rend, "C")))
        else:
            images[key] = tint_two_tone(
                arr,
                rgb_tuple(skin_colors[0]),
                rgb_tuple(resolve_color(skin_colors, rend, "A")),
            )
    return key


def parse_ammo_area(col, skin_colors, images, ballistic_meta):
    parent = pack_place(col["base"]["placement data"][0])
    out = {"parent": parent}
    for w in col["bitmap widgets"]:
        wname = w["base"]["artist name"]
        ref = w["bitmap"]["path"]
        stem = Path(ref).name
        seq = w["sequence index"]
        rend = w["base"]["render data"][0]
        place = widget_place(w)
        if wname == "scematic":
            key = ensure_schematic(ref, seq, skin_colors, rend, images)
            out["schematic"] = dict(image=key, flags=w["flags"], **place)
        elif wname == "divider":
            key = ensure_divider(ref, skin_colors, rend, images)
            out["divider"] = dict(image=key, flags=w["flags"], **place)
        elif wname == "meter":
            if stem == "ballistic_meters":
                info = ensure_ballistic(ref, seq, skin_colors, rend, images, ballistic_meta)
            else:
                info = ensure_energy_meter(ref, skin_colors, rend, images)
            out["meter"] = dict(**info, flags=w["flags"], **place)
        elif wname == "meter_border":
            key = ensure_energy_border(ref, seq, skin_colors, rend, images)
            out["border"] = dict(image=key, flags=w["flags"], **place)
        elif "meter_border_" in wname and "border_flash" not in out:
            key = ensure_energy_border(ref, seq, skin_colors, rend, images)
            out["border_flash"] = dict(image=key, flags=w["flags"], **place)

    for tw in col["text widgets"]:
        tname = tw["base"]["artist name"]
        if "kudos" in tname:
            continue
        rend = tw["base"]["render data"][0]
        ext_a = rend["external input A"]
        source = "reserve" if ext_a == 7 else ("battery" if ext_a == 9 else "loaded")
        out["text"] = dict(
            source=source,
            color=hex_color(resolve_color(skin_colors, rend, "A")),
            flags=tw["flags"],
            **widget_place(tw),
        )
    return out


def extract_weapons(skin_colors, images):
    defs_w = {p.stem: p for p in files() if p.suffix == ".weapon"}
    ballistic_meta = {}
    weapons = {}
    for name in WEAPONS:
        ref = Tag(defs_w[name]).parse()["player interface"]["chud interface"]
        ch = Tag(BASE / (ref["path"] + ".chud_definition")).parse()
        entry = {}
        for col in ch["widget collections"]:
            cname = col["base"]["artist name"]
            wa = state_flags(col).get("weapon armed state", 0)
            if wa == 1 and "ammo" in cname:
                entry["right"] = parse_ammo_area(col, skin_colors, images, ballistic_meta)
            elif wa == 2 and "ammo" in cname:
                entry["left"] = parse_ammo_area(col, skin_colors, images, ballistic_meta)
            elif wa == 4 or cname == "backpack":
                bp_parent = pack_place(col["base"]["placement data"][0])
                bw = col["bitmap widgets"][0]
                key = ensure_schematic(
                    bw["bitmap"]["path"],
                    bw["sequence index"],
                    skin_colors,
                    bw["base"]["render data"][0],
                    images,
                )
                entry["backpack"] = {
                    "parent": bp_parent,
                    "schematic": dict(image=key, flags=bw["flags"], **widget_place(bw)),
                }
        assert "right" in entry and "schematic" in entry["right"] and "meter" in entry["right"], name
        weapons[name] = entry
    return weapons, ballistic_meta


def extract_editor(globals_tag, images):
    # game_engine_sandbox.cpp publishes the four sandbox states to CHUD.
    # Each crosshair is a collection of sprites, including the hand and dot.
    skin = next(s for s in globals_tag["skins"] if s["type"] == 2)
    colors = [skin[k] & 0xffffffff for k in SKIN_COLOR_KEYS]
    data = {"groups": {}, "spacing": skin["config info"]["scoreboard spacing size"]}
    for name in ("monitor", "sandbox"):
        chud = Tag(BASE / ("ui/chud/" + name + ".chud_definition")).parse()
        for col in chud["widget collections"]:
            group = col["base"]["artist name"]
            if group not in ("shield_meter", "in_helmet_full", "budget_bar") and not group.startswith("crosshair_"):
                continue
            layers = []
            for i, w in enumerate(col["bitmap widgets"]):
                if group == "shield_meter" and i not in (1, 2):
                    continue
                render = w["base"]["render data"][0]
                if render["shader type"] == 20:  # scene distortion reads the rendered frame
                    continue
                key = f"editor_{group}_{i}"
                pixels = sprite_rgba(w["bitmap"]["path"], w["sequence index"])
                a = resolve_color(colors, render, "A")
                b = resolve_color(colors, render, "B")
                images[key] = (tint_alpha(pixels, rgb_tuple(a)) if group.startswith("crosshair_")
                               else tint_two_tone(pixels, rgb_tuple(b), rgb_tuple(a)))
                layers.append(dict(**widget_place(w), image=key, flags=w["flags"]))
            data["groups"][group] = {"parent": widget_place(col), "layers": layers}
            if group == "budget_bar":
                data["text"] = {w["base"]["artist name"]: widget_place(w) for w in col["text widgets"]}
                data["fill"] = hex_color(a)
    return data


def extract_navpoints(skin, images):
    # CHUD uses color slots in the skin table directly. In the PC pixel
    # shader (chud_navpoint.hlsl), RGB is multiplied by color_output_A,
    # preserving both internal shading and the bitmap's independent alpha.
    path = skin["navpoints reference"]["path"]
    colors = {}
    for start, labels in ((15, ["navpt normal", "navpt neutral", "navpt enemy", "navpt dead"]),
                          (24, ["player navpoint (standing by)", "player navpoint (firing)",
                                "player navpoint (taking damage)", "player navpoint (speaking)"])):
        for slot, key in enumerate(labels, start):
            colors[slot] = hex_color(skin[key])
            rgb = np.array(rgb_tuple(skin[key]), dtype=np.uint16)
            for seq, row in enumerate(bitmap_tag(path)["sequences"]):
                for i in range(len(row["sprites"])):
                    tile = sprite_rgba(path, seq, i).copy()
                    tile[:, :, :3] = (tile[:, :, :3] * rgb + 127) // 255
                    images[f"nav_{slot}_{seq}_{i}"] = Image.fromarray(tile, "RGBA")
    return colors


def pack_atlas(images, max_width=2048):
    positions = {}
    x = y = line = 0
    for key, tile in sorted(images.items(), key=lambda item: (-item[1].height, -item[1].width, item[0])):
        w, h = tile.size
        if x + w + 2 > max_width:
            x, y, line = 0, y + line, 0
        assert 0 < w <= max_width - 2 and h > 0 and tile.getbbox(), key
        positions[key] = [x + 1, y + 1, w, h]
        x += w + 2
        line = max(line, h + 2)
    atlas = Image.new("RGBA", (max_width, y + line), (0, 0, 0, 0))
    for key, rect in positions.items():
        atlas.paste(images[key], (rect[0], rect[1]))
    return atlas, positions


def export():
    globals_tag = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()
    skin = globals_tag["skins"][0]
    skin_colors = [skin[k] & 0xFFFFFFFF for k in SKIN_COLOR_KEYS]
    spartan = Tag(BASE / "ui/chud/spartan.chud_definition").parse()

    images = {}
    visor = extract_visor(spartan, skin_colors, images)
    shield = extract_shield(spartan, skin_colors, images)
    from jammer_data import patch_widgets_motion_sensor
    motion_sensor = patch_widgets_motion_sensor(extract_motion_sensor(spartan, globals_tag, skin, skin_colors, images))
    grenades = extract_grenades(spartan, skin_colors, images)
    equipment = extract_equipment(skin_colors, images)
    weapons, ballistic = extract_weapons(skin_colors, images)
    editor = extract_editor(globals_tag, images)
    navpoints = extract_navpoints(skin, images)

    atlas, rects = pack_atlas(images)
    with atomic_output(ASSETS / "widgets.png") as tmp:
        atlas.save(tmp, optimize=True)

    curv = skin["curvature infos"][0]
    cfg = skin["config info"]
    colors = {
        "primary": hex_color(skin_colors[0]),
        "secondary": hex_color(skin_colors[1]),
        "highlight": hex_color(skin_colors[2]),
        "flash": hex_color(skin_colors[3]),
        "crosshair_normal": hex_color(skin_colors[4]),
        "crosshair_enemy": hex_color(skin_colors[5]),
        "crosshair_friendly": hex_color(skin_colors[6]),
        "blip_base": hex_color(skin_colors[7]),
        "blip_self": hex_color(skin_colors[8]),
        "blip_enemy": hex_color(skin_colors[9]),
        "blip_neutral": hex_color(skin_colors[10]),
        "blip_friend": hex_color(skin_colors[11]),
        "blip_ping": hex_color(skin_colors[12]),
    }

    payload = {
        "format": "H3WD1",
        "navpoints": navpoints,
        "virtual": {
            "curvature": {
                "fov": curv["source fov y"],
                "aspect": curv["source aspect"],
                "depth": curv["dest offset z"],
            },
            "width": curv["virtual width"],
            "height": curv["virtual height"],
            "safe": [
                round(curv["global safe frame horiz."], 4),
                round(curv["global safe frame vert."], 4),
            ],
        },
        "config": {
            "grenade_offset": round(cfg["grenade anchor offset"], 4),
            "equip_y_single": round(cfg["backpack_equipment v.offset (single)"], 4),
            "equip_y_dual": round(cfg["backpack_equipment v.offset (dual)"], 4),
            "equip_y_none": round(cfg["backpack_equipment v.offset (none)"], 4),
        },
        "colors": colors,
        "rects": rects,
        "ballistic": ballistic,
        "shield": shield,
        "visor": visor,
        "motion_sensor": motion_sensor,
        "grenades": grenades,
        "equipment": equipment,
        "weapons": weapons,
        "editor": editor,
    }
    compact(ASSETS / "widgets.json", payload)
    png_kb = (ASSETS / "widgets.png").stat().st_size / 1024
    json_kb = (ASSETS / "widgets.json").stat().st_size / 1024
    print(
        f"{len(weapons)} weapons, {len(grenades)} grenades, {len(equipment)} equipment, "
        f"{len(images)} sprites, atlas {atlas.size}, widgets.png {png_kb:.1f} KB, widgets.json {json_kb:.1f} KB"
    )


if __name__ == "__main__":
    export()
