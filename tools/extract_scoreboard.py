"""Extract Halo 3 in-game full scoreboard layout, skin sprites, colors, and strings."""

import numpy as np
from blam import BASE, compact
from extract_menus import (
    AUTHORED_SIZE,
    BLEND_METHODS,
    argb_to_color,
    decode_unic_strings,
    extract_sprite,
    linear_to_srgb,
    merge_core,
    norm_path,
    parse_text_widget,
    read_tag,
    ref_rel_path,
)
from extract_widgets import pack_atlas
from PIL import Image
from stage import ASSETS, atomic_output

FORMAT_TAG = "H3SB1"
SCOREBOARD_TEAM_COUNT = 8
from profile_layers import FFA_PROFILE_INDICES

SCREEN_REL = "ui/halox/scoreboard/scoreboard.gui_screen_widget_definition"
SHARED_GLOBALS_REL = "ui/ui_shared_globals.user_interface_shared_globals_definition"
MP_GLOBALS_REL = "multiplayer/multiplayer_globals.multiplayer_globals"
GAME_GLOBALS_REL = "globals/globals.globals"


def srgb_to_linear(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


def linear_argb_to_srgb_color(argb):
    a = float(argb[0]) if len(argb) >= 4 else 1.0
    rgb_lin = np.asarray(argb[-3:], dtype=np.float32)
    srgb = np.clip(np.round(linear_to_srgb(rgb_lin) * 255.0), 0, 255).astype(np.uint8)
    ri, gi, bi = int(srgb[0]), int(srgb[1]), int(srgb[2])
    return {
        "hex": f"#{ri:02x}{gi:02x}{bi:02x}",
        "rgba": [ri, gi, bi, round(max(0.0, min(1.0, a)), 4)],
    }


def tint_bar_image(base_img, linear_rgb):
    # interface/c_gui_bitmap_widget.cpp:715 vertex tint on sRGB bitmap (curve=3) into sRGB target
    arr = np.array(base_img, dtype=np.uint8)
    src_srgb = arr[:, :, :3].astype(np.float32) / 255.0
    src_lin = srgb_to_linear(src_srgb)
    tint = np.asarray(linear_rgb, dtype=np.float32)[None, None, :]
    out_srgb = linear_to_srgb(np.clip(src_lin * tint, 0.0, 1.0))
    out = np.empty_like(arr)
    out[:, :, :3] = np.clip(np.round(out_srgb * 255.0), 0, 255).astype(np.uint8)
    out[:, :, 3] = arr[:, :, 3]
    return Image.fromarray(out, "RGBA")


def register_bitmap_sprite(images, sprites_meta, key, bitmap_path, seq=0, frame=0):
    if key not in images:
        img, meta = extract_sprite(bitmap_path, seq=seq, frame=frame)
        images[key] = img
        sprites_meta[key] = meta
    return key


def parse_scoreboard_bitmap(bb, parent_rect, images, sprites_meta, skipped_bitmaps):
    # interface/c_gui_bitmap_widget.cpp:312-344 get_bitmap_and_hardware_format
    tpl_rel = ref_rel_path(bb.get("template reference"))
    tpl = read_tag(tpl_rel) if tpl_rel else {}
    c = merge_core(tpl, bb, parent_rect)
    flags = c["flags"]
    bm_ref = bb.get("bitmap tag") or tpl.get("bitmap tag")
    bm_path = norm_path(bm_ref["path"]) if bm_ref and bm_ref.get("path") else None
    blend_idx = bb.get("bitmap blend method", 0) or tpl.get("bitmap blend method", 0)
    seq = int(bb.get("initial sprite sequence", 0) or tpl.get("initial sprite sequence", 0))
    frm = int(bb.get("initial_sprite frame", 0) or tpl.get("initial_sprite frame", 0))
    scale_to_fit = bool(flags & 8)

    sprite_key = None
    if bm_path:
        stem = bm_path.rsplit("/", 1)[-1]
        if stem in ("start_menu_emblems_ui", "observer_ui", "connection_quality"):
            skipped_bitmaps.add(bm_path + ".bitmap")
        elif stem in ("player_ui", "scoreboard_ui"):
            sprite_key = register_bitmap_sprite(images, sprites_meta, f"{stem}_{frm}", bm_path, seq, frm)
        elif stem == "ringspeak_ui":
            sprite_key = register_bitmap_sprite(images, sprites_meta, "ringspeak_ui_0", bm_path, 0, 0)
        else:
            sprite_key = register_bitmap_sprite(images, sprites_meta, stem, bm_path, seq, frm)

    rect = list(c["rect"])
    if not scale_to_fit and sprite_key and sprite_key in sprites_meta:
        sw, sh = sprites_meta[sprite_key]["size"]
        if rect[2] <= rect[0] or rect[3] <= rect[1]:
            rect = [rect[0], rect[1], rect[0] + sw, rect[1] + sh]

    return {
        "name": c["name"],
        "rect": rect,
        "authored_rect": c["rect"],
        "z": c["z"],
        "sprite": sprite_key,
        "bitmap_ref": bm_path + ".bitmap" if bm_path else None,
        "blend": BLEND_METHODS[blend_idx] if 0 <= blend_idx < len(BLEND_METHODS) else "alpha_blend",
        "sequence": seq,
        "frame": frm,
        "scale_to_fit": scale_to_fit,
        "flags": flags,
    }


def export():
    shared = read_tag(SHARED_GLOBALS_REL)
    mp = read_tag(MP_GLOBALS_REL)
    game_globals = read_tag(GAME_GLOBALS_REL)
    scr = read_tag(SCREEN_REL)

    presets = {cp["name"]: argb_to_color(cp["color"]) for cp in shared["color presets"]}
    tc0 = shared["tint colors"][0]
    team_colors_raw = mp["universal"][0]["team colors"]
    profile_colors_raw = game_globals["profile colors"]

    images = {}
    sprites_meta = {}
    skipped_bitmaps = set()

    sc = merge_core({}, scr, None, is_screen=True)
    groups = scr.get("groups", [])
    header_group = groups[0]
    score_group = groups[1]

    hg_core = merge_core({}, header_group, sc["rect"])
    header_texts = {
        tw["name"]: tw for tw in (parse_text_widget(t, hg_core["rect"]) for t in header_group.get("text items", []))
    }

    sg_core = merge_core({}, score_group, sc["rect"])
    score_texts = {
        tw["name"]: tw for tw in (parse_text_widget(t, sg_core["rect"]) for t in score_group.get("text items", []))
    }
    score_bitmaps = [
        parse_scoreboard_bitmap(b, sg_core["rect"], images, sprites_meta, skipped_bitmaps)
        for b in score_group.get("bitmaps", [])
    ]

    lb = score_group["list"][0]
    lc = merge_core({}, lb, sg_core["rect"])
    skin_rel = ref_rel_path(lb.get("skin"))
    assert skin_rel, "Missing scoreboard skin tag reference"
    sk = read_tag(skin_rel)
    skin_texts = {
        tw["name"]: tw for tw in (parse_text_widget(t, [0, 0, 0, 0]) for t in sk.get("text blocks", []))
    }
    skin_bitmaps_list = [
        parse_scoreboard_bitmap(b, [0, 0, 0, 0], images, sprites_meta, skipped_bitmaps)
        for b in sk.get("bitmap blocks", [])
    ]
    skin_bitmaps = {b["name"]: b for b in skin_bitmaps_list}

    item_origins = [merge_core({}, it, lc["rect"])["rect"][:2] for it in lb.get("items", [])]
    deltas = [item_origins[i + 1][1] - item_origins[i][1] for i in range(len(item_origins) - 1)]
    step_y = int(min(deltas)) if deltas else 28

    button_keys = {}
    button_key_sources = []
    for bk in scr.get("button key(s)", []):
        bk_rel = ref_rel_path(bk.get("definition"))
        if not bk_rel:
            continue
        bd = read_tag(bk_rel)
        if bd.get("name") not in ("back", "button_key_empty"):
            continue
        button_key_sources.append(bk_rel)
        bc = merge_core({}, bd, sc["rect"])
        t_items = [parse_text_widget(tw, bc["rect"]) for tw in bd.get("text items", [])]
        button_keys[bc["name"]] = {
            "source": bk_rel,
            "rect": bc["rect"],
            "texts": t_items,
        }

    # interface/user_interface_utilities.cpp:108-159 tint_widget_to_change_color
    base_player_img = images["player_ui_0"]
    base_team_img = images["scoreboard_ui_0"]
    palettes = {}
    seen_player_bars = {}
    seen_team_bars = {}

    def register_bar_palette(pal_key, linear_rgb, text_argb):
        srgb_col = linear_argb_to_srgb_color([1.0, *linear_rgb])
        hx = srgb_col["hex"]
        tag_id = hx[1:]
        if hx not in seen_player_bars:
            pkey = f"player_bar_{tag_id}"
            images[pkey] = tint_bar_image(base_player_img, linear_rgb)
            sprites_meta[pkey] = {
                "source": "ui/halox/scoreboard/player_ui.bitmap",
                "sequence": 0,
                "frame": 0,
                "size": list(base_player_img.size),
                "tint": hx,
            }
            seen_player_bars[hx] = pkey
        if hx not in seen_team_bars:
            tkey = f"team_bar_{tag_id}"
            images[tkey] = tint_bar_image(base_team_img, linear_rgb)
            sprites_meta[tkey] = {
                "source": "ui/halox/scoreboard/scoreboard_ui.bitmap",
                "sequence": 1,
                "frame": 0,
                "size": list(base_team_img.size),
                "tint": hx,
            }
            seen_team_bars[hx] = tkey
        palettes[pal_key] = {
            "color": srgb_col,
            "text_color": argb_to_color(text_argb),
            "player_bar": seen_player_bars[hx],
            "team_bar": seen_team_bars[hx],
        }

    team_palettes = []
    for idx in range(min(SCOREBOARD_TEAM_COUNT, len(tc0["bitmap team"]), len(team_colors_raw))):
        key = f"team_{idx}"
        register_bar_palette(key, tc0["bitmap team"][idx]["color"][1:4], tc0["text team"][idx]["color"])
        team_palettes.append(key)

    ffa_palettes = []
    for idx, prof_idx in enumerate(FFA_PROFILE_INDICES):
        key = f"ffa_{idx}"
        lin = (
            tc0["bitmap player"][prof_idx]["color"][1:4]
            if prof_idx < len(tc0["bitmap player"])
            else profile_colors_raw[prof_idx]["color"]
        )
        txt = (
            tc0["text player"][prof_idx]["color"]
            if prof_idx < len(tc0["text player"])
            else (1.0, 1.0, 1.0, 1.0)
        )
        register_bar_palette(key, lin, txt)
        ffa_palettes.append(key)

    mp_universal = mp["universal"][0]
    mp_runtime = mp["runtime"][0]
    team_names_rel = norm_path(mp_universal["team names"]["path"]) + ".multilingual_unicode_string_list"
    mp_text_rel = norm_path(mp_universal["multiplayer text"]["path"]) + ".multilingual_unicode_string_list"
    in_game_rel = norm_path(mp_runtime["in game text"]["path"]) + ".multilingual_unicode_string_list"

    string_lists = {
        "scoreboard": "ui/halox/scoreboard/scoreboard_strings.multilingual_unicode_string_list",
        "button_key": "ui/halox/scoreboard/button_key.multilingual_unicode_string_list",
        "hud_messages": "ui/hud/hud_messages.multilingual_unicode_string_list",
        "global_strings": "ui/global_strings/global_strings.multilingual_unicode_string_list",
        "team_names": team_names_rel,
        "global_multiplayer_messages": mp_text_rel,
        "in_game_multiplayer_messages": in_game_rel,
    }

    # game/game_engine_display.cpp:150-193 & gui_screen_scoreboard.cpp:1251-1267
    team_names_raw = decode_unic_strings(team_names_rel, tuple(str(i) for i in range(SCOREBOARD_TEAM_COUNT + 1)))
    place_ids = (
        "mp_1st_place",
        "mp_2nd_place",
        "mp_3rd_place",
        "mp_4th_place",
        "mp_5th_place",
        "mp_6th_place",
        "mp_7th_place",
        "mp_8th_place",
        "mp_9th_place",
        "mp_10th_place",
        "mp_11th_place",
        "mp_12th_place",
        "mp_13th_place",
        "mp_14th_place",
        "mp_15th_place",
        "mp_16th_place",
    )
    mp_extra_ids = (
        "mp_game_over",
        "mp_round_over",
        "mp_waiting_for_next_round",
        "mp_place",
        "mp_score",
        "mp_name",
        "mp_kills",
        "mp_deaths",
        "mp_assists",
        "mp_dead",
        "mp_observer",
        "mp_observer_team",
        "variant_name_slayer",
        "variant_name_team_slayer",
    )
    mp_msgs = decode_unic_strings(mp_text_rel, place_ids + mp_extra_ids)

    state_string_ids = {"mp_round_progress"}
    for row in mp_runtime["state responses"]:
        if row.get("ffa message"):
            state_string_ids.add(row["ffa message"])
        if row.get("team message"):
            state_string_ids.add(row["team message"])
    in_game_msgs = decode_unic_strings(in_game_rel, tuple(sorted(state_string_ids)))
    state_responses = {
        str(int(row["state"])): {
            "ffa_id": row["ffa message"],
            "team_id": row["team message"],
            "ffa": in_game_msgs.get(row["ffa message"], ""),
            "team": in_game_msgs.get(row["team message"], ""),
        }
        for row in mp_runtime["state responses"]
    }

    strings = {
        **decode_unic_strings(
            string_lists["scoreboard"],
            ("place", "score", "round_score", "game", "session", "uploading", "uploading_help"),
        ),
        **decode_unic_strings(
            string_lists["hud_messages"],
            ("summary_slayer_title", "summary_slayer_title_team"),
        ),
        **decode_unic_strings(
            string_lists["global_strings"],
            ("mp_score_kills_header", "mp_score_deaths_header", "mp_score_assists_header", "mp_score_name_header"),
        ),
        **{sid: mp_msgs[sid] for sid in mp_extra_ids},
        "team_names": [team_names_raw[str(i)] for i in range(SCOREBOARD_TEAM_COUNT)],
        "observer_team": team_names_raw[str(SCOREBOARD_TEAM_COUNT)],
        "places": [mp_msgs[sid] for sid in place_ids],
        "mp_round_progress": in_game_msgs["mp_round_progress"],
    }

    # interface/user_interface_text.cpp:703-706 & web/src/input.js:181 (_ui_character_back_button 0xe10d -> [H])
    button_key_raw = decode_unic_strings(
        string_lists["button_key"],
        (
            "back",
            "scoreboard_busy_start_game",
            "scoreboard_busy_end_game",
            "scoreboard_busy_selecting_new_host",
            "scoreboard_busy_connecting_new_host",
            "scoreboard_busy_pre_game",
        ),
    )
    button_key_strings = {
        key: val.replace("\ue10d", "[H]") for key, val in button_key_raw.items()
    }

    atlas, rects = pack_atlas(images, max_width=1024)
    with atomic_output(ASSETS / "scoreboard.png") as tmp:
        atlas.save(tmp, optimize=True)

    payload = {
        "format": FORMAT_TAG,
        "authored": {
            "width": AUTHORED_SIZE[0],
            "height": AUTHORED_SIZE[1],
            "aspect_scale_16x9": [round(float(shared["16x9"][0]), 4), round(float(shared["16x9"][1]), 4)],
            "aspect_scale_4x3": [round(float(shared["4x3"][0]), 4), round(float(shared["4x3"][1]), 4)],
        },
        "screen": {
            "name": sc["name"],
            "bounds": sc["rect"],
            "message": header_texts["message"],
            "title": header_texts["title"],
            "score_header": score_texts["score"],
            "header_bitmaps": score_bitmaps,
            "list": {
                "name": lc["name"],
                "origin": lc["rect"][:2],
                "items": item_origins,
                "step_y": step_y,
                "visible_count": len(item_origins),
                "last_slot_y0": item_origins[-1][1] if item_origins else lc["rect"][1],
            },
            "button_keys": button_keys,
        },
        "skin": {
            "source": skin_rel,
            "texts": skin_texts,
            "bitmaps": skin_bitmaps,
        },
        "colors": {
            "default_text": argb_to_color(shared["text color"]),
            "shadow": argb_to_color(shared["shadow color"]),
            "presets": presets,
            "palettes": palettes,
            "team_palettes": team_palettes,
            "ffa_palettes": ffa_palettes,
            "default_ffa_self": "ffa_2",
        },
        "strings": strings,
        "state_responses": state_responses,
        "button_key_strings": button_key_strings,
        "rects": rects,
        "sprites": sprites_meta,
        "provenance": {
            "shared_globals": SHARED_GLOBALS_REL,
            "multiplayer_globals": MP_GLOBALS_REL,
            "game_globals": GAME_GLOBALS_REL,
            "screen": SCREEN_REL,
            "skin": skin_rel,
            "button_keys": sorted(button_key_sources),
            "string_lists": sorted(string_lists.values()),
            "bitmaps": sorted({m["source"] for m in sprites_meta.values()}),
            "omitted_bitmaps": sorted(skipped_bitmaps),
            "gaps": [
                "wacd animation collection tags (basic_fade, scoreboard_text, standard_list_bitmaps) are not staged; row fade/highlight uses static authored skin bitmaps.",
                "Halo 3 bitmap font face (body_text) is not staged; runtime uses system sans-serif font stack.",
                "Per-player emblems (start_menu_emblems_ui), voice states, and Xbox Live connectivity bars (connection_quality) are omitted because the WASM HUD JSON does not supply emblem/voice/QoS fields.",
                "scoreboard.gui_screen_widget_definition has no separate timer widget in Halo 3 (the clock is a CHUD widget formatted by game_engine_get_time_string); web/src/scoreboard.js keeps that formatted timer right-aligned in the message bar because web/src/hud.js hides CHUD while the scoreboard is open.",
                "h3-sim currently runs single-round matches and does not emit round_limit/round_index, round_over, waiting_for_next_round, or Xbox Live scoreboard_busy states unless supplied.",
            ],
        },
    }
    assert (BASE / SCREEN_REL).is_file()
    compact(ASSETS / "scoreboard.json", payload)

    png_kb = (ASSETS / "scoreboard.png").stat().st_size / 1024
    json_kb = (ASSETS / "scoreboard.json").stat().st_size / 1024
    print(
        f"scoreboard: {len(item_origins)} slots, {len(palettes)} palettes, {len(images)} sprites, "
        f"atlas {atlas.size}, scoreboard.png {png_kb:.1f} KB, scoreboard.json {json_kb:.1f} KB"
    )


if __name__ == "__main__":
    export()
