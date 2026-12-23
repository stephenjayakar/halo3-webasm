"""Pack Halo 3 CHUD mounted vehicle/turret reticles and compact in-match scoreboard widgets."""

import json
from pathlib import Path

import numpy as np
from blam import BASE, Tag, compact
from extract_environment import linear_to_srgb
from extract_widgets import (
    SKIN_COLOR_KEYS,
    hex_color,
    pack_atlas,
    pack_place,
    resolve_color,
    rgb_tuple,
    sprite_rgba,
    state_flags,
    tint_alpha,
    widget_place,
)
from PIL import Image
from stage import ASSETS, atomic_output

FORMAT_TAG = "H3MH1"
SCOREBOARD_TEAM_COUNT = 8
from profile_layers import FFA_PROFILE_INDICES

ALLOWS_WEAPONS_FLAG = 1 << 5


def srgb_hex(linear_rgb):
    srgb = np.clip(np.round(linear_to_srgb(np.asarray(linear_rgb, dtype=np.float32)) * 255.0), 0, 255).astype(
        np.uint8
    )
    return f"#{int(srgb[0]):02x}{int(srgb[1]):02x}{int(srgb[2]):02x}"


def bake_meter_single_color(arr, linear_rgb, empty_alpha_scale=None):
    # source/rasterizer/hlsl/chud_meter_single_color.hlsl build_subpixel_result
    src = arr.astype(np.float32) / 255.0
    g = src[:, :, 1]
    b = src[:, :, 2]
    a = src[:, :, 3]
    tint = 2.0 * g
    add_amt = np.maximum(1.0, tint) - 1.0
    mul_amt = np.minimum(1.0, tint)
    c = np.asarray(linear_rgb, dtype=np.float32)
    mul_col = c * (1.0 - mul_amt[..., None]) + mul_amt[..., None]
    rgb_lin = np.clip(c * mul_col + c * add_amt[..., None], 0.0, 1.0)
    rgb_srgb = linear_to_srgb(rgb_lin)
    if empty_alpha_scale is not None:
        alpha = a * (1.0 * (1.0 - b) + float(empty_alpha_scale) * b)
    else:
        alpha = a
    out = np.empty_like(arr)
    out[:, :, :3] = np.clip(np.round(rgb_srgb * 255.0), 0, 255).astype(np.uint8)
    out[:, :, 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def bake_meter_edge_highlight(arr, gradient_width):
    # source/rasterizer/hlsl/chud_meter_single_color.hlsl pow(gradient_t, 16)
    h, w = arr.shape[:2]
    src = arr.astype(np.float32) / 255.0
    b_col = src[:, w // 2, 2]
    a_col = src[:, w // 2, 3]
    span = max(1.0, float(gradient_width) * float(w))
    edge_w = max(1, min(w, int(np.ceil(span * (1.0 - (1.0 / 255.0) ** (1.0 / 16.0))))))
    dx = np.arange(edge_w - 1, -1, -1, dtype=np.float32)
    t = np.maximum(0.0, 1.0 - dx / span)[None, :] * b_col[:, None]
    glow = np.power(t, 16.0)
    alpha = np.clip(glow * a_col[:, None], 0.0, 1.0)
    out = np.zeros((h, edge_w, 4), dtype=np.uint8)
    out[:, :, :3] = 255
    out[:, :, 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def extract_mount_reticles(skin_colors, images):
    # interface/chud/chud.cpp:4181-4221 & interface/chud/chud_draw.cpp:2149-2275
    vehicles_path = ASSETS / "vehicles.json"
    assert vehicles_path.is_file(), f"Missing {vehicles_path}"
    vehicles_data = json.loads(vehicles_path.read_text(encoding="utf8"))

    vehicles = {}
    referenced_huds = set()
    for class_idx, v in enumerate(vehicles_data["classes"]):
        seats = []
        for s in v["seats"]:
            hud_id = s.get("hud") or ""
            if hud_id:
                referenced_huds.add(hud_id)
            seats.append(
                {
                    "label": s["label"],
                    "hud": hud_id,
                    "driver": bool(s.get("driver")),
                    "gunner": bool(s.get("gunner")),
                    "allows_weapons": bool(s.get("flags", 0) & ALLOWS_WEAPONS_FLAG),
                }
            )
        vehicles[v["id"]] = {"class": class_idx, "seats": seats}

    chud_dir = BASE / "ui/chud"
    all_mount_ids = sorted(
        referenced_huds | {p.stem for p in chud_dir.glob("*.chud_definition") if p.stem.startswith(("v_", "t_"))}
    )

    reticles = {}
    for hud_id in all_mount_ids:
        tag_path = chud_dir / f"{hud_id}.chud_definition"
        assert tag_path.is_file(), f"Missing CHUD definition for {hud_id}: {tag_path}"
        parsed = Tag(tag_path).parse()
        rows = []
        for col in parsed["widget collections"]:
            c_state = state_flags(col)
            c_place = pack_place(col["base"]["placement data"][0]) if col["base"]["placement data"] else None
            for w in col["bitmap widgets"]:
                if not w["bitmap"] or not w["base"]["placement data"]:
                    continue
                st = {**c_state, **state_flags(w)}
                if not (st.get("window state", 1) & 1):
                    continue
                place = widget_place(w)
                if place["anchor"] != 4:
                    continue
                wname = w["base"]["artist name"]
                if wname == "crosshair_locked_flash":
                    continue
                ref = w["bitmap"]["path"]
                stem = Path(ref).name
                seq = w["sequence index"]
                rend = w["base"]["render data"][0] if w["base"]["render data"] else None
                arr = sprite_rgba(ref, seq)
                tints = []
                for slot in ("A", "B", "C"):
                    packed = resolve_color(skin_colors, rend, slot) if rend else skin_colors[4]
                    key = f"ret_{stem}_{seq}_{packed & 0xFFFFFF:06x}"
                    if key not in images:
                        images[key] = tint_alpha(arr, rgb_tuple(packed))
                    tints.append(key)
                row = {
                    "name": wname,
                    "images": tints,
                    "flags": w["flags"],
                    "zoom": st.get("unit zoom state", 0),
                    "crosshair_state": st.get("weapon crosshair state", 0),
                    "misc_state": st.get("weapon misc state", 0),
                    **place,
                }
                if c_place:
                    row["parent"] = c_place
                if row not in rows:
                    rows.append(row)
        assert rows, f"No fullscreen anchor-4 reticle widgets found in {hud_id}"
        reticles[hud_id] = rows

    for hud_id in referenced_huds:
        assert hud_id in reticles, f"Referenced vehicle HUD {hud_id} missing from reticles"

    return vehicles, reticles


def extract_scoreboard(skin_colors, images):
    # interface/chud/chud.cpp:2711-2747, interface/chud/chud_draw.cpp:2747-2769
    sb = Tag(BASE / "ui/chud/scoreboard.chud_definition").parse()
    mp = Tag(BASE / "multiplayer/multiplayer_globals.multiplayer_globals").parse()
    game_globals = Tag(BASE / "globals/globals.globals").parse()

    by_col = {c["base"]["artist name"]: c for c in sb["widget collections"]}

    friendly_col = by_col["friendly_area"]
    enemy_col = by_col["enemy_area"]
    variant_col = by_col["variant_name"]
    time_col = by_col["time_remaining"]
    posession_col = by_col["posession_markers"]

    friendly_bmp = next(w for w in friendly_col["bitmap widgets"] if w["base"]["artist name"] == "friendly_score")
    friendly_txt = next(w for w in friendly_col["text widgets"] if w["base"]["artist name"] == "friendly_score")
    enemy_bmp = next(w for w in enemy_col["bitmap widgets"] if w["base"]["artist name"] == "enemy_score")
    enemy_txt = next(w for w in enemy_col["text widgets"] if w["base"]["artist name"] == "enemy_score")
    variant_txt = variant_col["text widgets"][0]
    time_txt = time_col["text widgets"][0]
    who_bmp = next(w for w in posession_col["bitmap widgets"] if w["base"]["artist name"] == "who_am_i")

    f_rend = friendly_bmp["base"]["render data"][0]
    e_rend = enemy_bmp["base"]["render data"][0]
    f_empty_alpha = round(float(f_rend["custom scalar B"]), 4)
    f_grad_width = round(float(f_rend["custom scalar C"]), 4)
    e_empty_alpha = round(float(e_rend["custom scalar B"]), 4)
    e_grad_width = round(float(e_rend["custom scalar C"]), 4)

    meter_arr = sprite_rgba(friendly_bmp["bitmap"]["path"], friendly_bmp["sequence index"])
    images["sb_edge_friendly"] = bake_meter_edge_highlight(meter_arr, f_grad_width)
    images["sb_edge_enemy"] = bake_meter_edge_highlight(meter_arr, e_grad_width)

    who_rend = who_bmp["base"]["render data"][0]
    who_color = resolve_color(skin_colors, who_rend, "A")
    images["sb_who_am_i"] = tint_alpha(
        sprite_rgba(who_bmp["bitmap"]["path"], who_bmp["sequence index"]), rgb_tuple(who_color)
    )

    team_colors_raw = mp["universal"][0]["team colors"]
    profile_colors_raw = game_globals["profile colors"]

    meter_palettes = {}
    seen_hex = {}

    def register_meter_color(linear_rgb):
        hx = srgb_hex(linear_rgb)
        if hx in seen_hex:
            return seen_hex[hx]
        tag_id = hx[1:]
        fill_key = f"sb_{tag_id}_fill"
        ef_key = f"sb_{tag_id}_ef"
        ee_key = f"sb_{tag_id}_ee"
        images[fill_key] = bake_meter_single_color(meter_arr, linear_rgb, empty_alpha_scale=None)
        images[ef_key] = bake_meter_single_color(meter_arr, linear_rgb, empty_alpha_scale=f_empty_alpha)
        images[ee_key] = bake_meter_single_color(meter_arr, linear_rgb, empty_alpha_scale=e_empty_alpha)
        entry = {"color": hx, "fill": fill_key, "empty_friendly": ef_key, "empty_enemy": ee_key}
        seen_hex[hx] = entry
        return entry

    team_palettes = []
    for idx in range(min(SCOREBOARD_TEAM_COUNT, len(team_colors_raw))):
        entry = register_meter_color(team_colors_raw[idx]["color"])
        key = f"team_{idx}"
        meter_palettes[key] = entry
        team_palettes.append(key)

    ffa_palettes = []
    for idx, prof_idx in enumerate(FFA_PROFILE_INDICES):
        entry = register_meter_color(profile_colors_raw[prof_idx]["color"])
        key = f"ffa_{idx}"
        meter_palettes[key] = entry
        ffa_palettes.append(key)

    return {
        "meter_size": [int(meter_arr.shape[1]), int(meter_arr.shape[0])],
        "palettes": meter_palettes,
        "team_palettes": team_palettes,
        "ffa_palettes": ffa_palettes,
        "default_ffa_self": "ffa_2",
        "default_ffa_rival": "ffa_0",
        "default_ffa_rival_alt": "ffa_1",
        "friendly": {
            "parent": pack_place(friendly_col["base"]["placement data"][0]),
            "meter": {
                **widget_place(friendly_bmp),
                "flags": friendly_bmp["flags"],
                "empty_alpha_scale": f_empty_alpha,
                "gradient_width": f_grad_width,
                "edge": "sb_edge_friendly",
            },
            "score": {
                **widget_place(friendly_txt),
                "flags": friendly_txt["flags"],
                "color": hex_color(resolve_color(skin_colors, friendly_txt["base"]["render data"][0], "A")),
            },
        },
        "enemy": {
            "parent": pack_place(enemy_col["base"]["placement data"][0]),
            "meter": {
                **widget_place(enemy_bmp),
                "flags": enemy_bmp["flags"],
                "empty_alpha_scale": e_empty_alpha,
                "gradient_width": e_grad_width,
                "edge": "sb_edge_enemy",
            },
            "score": {
                **widget_place(enemy_txt),
                "flags": enemy_txt["flags"],
                "color": hex_color(resolve_color(skin_colors, enemy_txt["base"]["render data"][0], "A")),
            },
        },
        "who_am_i": {
            **widget_place(who_bmp),
            "flags": who_bmp["flags"],
            "image": "sb_who_am_i",
            "color": hex_color(who_color),
        },
        "variant_name": {
            "parent": pack_place(variant_col["base"]["placement data"][0]),
            "text": {
                **widget_place(variant_txt),
                "flags": variant_txt["flags"],
                "color": hex_color(resolve_color(skin_colors, variant_txt["base"]["render data"][0], "A")),
            },
        },
        "time_remaining": {
            "parent": pack_place(time_col["base"]["placement data"][0]),
            "text": {
                **widget_place(time_txt),
                "flags": time_txt["flags"],
                "color": hex_color(resolve_color(skin_colors, time_txt["base"]["render data"][0], "A")),
            },
        },
    }


def export():
    globals_tag = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()
    skin = globals_tag["skins"][0]
    skin_colors = [skin[k] & 0xFFFFFFFF for k in SKIN_COLOR_KEYS]

    images = {}
    vehicles, reticles = extract_mount_reticles(skin_colors, images)
    scoreboard = extract_scoreboard(skin_colors, images)

    atlas, rects = pack_atlas(images)
    with atomic_output(ASSETS / "match_hud.png") as tmp:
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
    }

    payload = {
        "format": FORMAT_TAG,
        "virtual": {
            "width": curv["virtual width"],
            "height": curv["virtual height"],
            "safe": [
                round(curv["global safe frame horiz."], 4),
                round(curv["global safe frame vert."], 4),
            ],
        },
        "config": {
            "scoreboard_spacing": round(cfg["scoreboard spacing size"], 4),
        },
        "colors": colors,
        "rects": rects,
        "vehicles": vehicles,
        "reticles": reticles,
        "scoreboard": scoreboard,
    }
    compact(ASSETS / "match_hud.json", payload)

    png_kb = (ASSETS / "match_hud.png").stat().st_size / 1024
    json_kb = (ASSETS / "match_hud.json").stat().st_size / 1024
    seat_total = sum(len(v["seats"]) for v in vehicles.values())
    print(
        f"{len(vehicles)} vehicle classes ({seat_total} seats), {len(reticles)} mount HUDs, "
        f"{len(scoreboard['palettes'])} scoreboard palettes, {len(images)} sprites, "
        f"atlas {atlas.size}, match_hud.png {png_kb:.1f} KB, match_hud.json {json_kb:.1f} KB"
    )


if __name__ == "__main__":
    export()
