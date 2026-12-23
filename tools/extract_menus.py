"""Extract Halo 3 pregame lobby and Forge object creation menu layouts, styles, and atlas."""

import struct
import subprocess
import tempfile
import zlib
from functools import lru_cache
from pathlib import Path

import numpy as np
from blam import BASE, Tag, compact
from extract_widgets import decode_rgba, pack_atlas
from PIL import Image
from stage import ARCHIVE, ASSETS, EXE, atomic_output

FORMAT_TAG = "H3MN1"
AUTHORED_SIZE = (1152, 640)

EXT_BY_GROUP = {
    "scn3": ".gui_screen_widget_definition",
    "grup": ".gui_group_widget_definition",
    "lst3": ".gui_list_widget_definition",
    "skn3": ".gui_skin_definition",
    "bmp3": ".gui_bitmap_widget_definition",
    "txt3": ".gui_text_widget_definition",
    "bkey": ".gui_button_key_definition",
    "dsrc": ".gui_datasource_definition",
    "bitm": ".bitmap",
    "unic": ".multilingual_unicode_string_list",
    "wacd": ".gui_widget_animation_collection_definition",
    "wgan": ".gui_widget_animation_definition",
}

ANIM_COMPONENT_EXT = {
    "wclr": ".gui_widget_color_animation_definition",
    "wpos": ".gui_widget_position_animation_definition",
    "wrot": ".gui_widget_rotation_animation_definition",
    "wscl": ".gui_widget_scale_animation_definition",
    "wtuv": ".gui_widget_texture_coordinate_animation_definition",
    "wspr": ".gui_widget_sprite_animation_definition",
    "wfnt": ".gui_widget_font_animation_definition",
}

ANIM_COMPONENT_SLOTS = (
    ("color", "color animation"),
    ("position", "position animation"),
    ("rotation", "rotation animation"),
    ("scale", "scale animation"),
    ("texture", "texture coordinate animation"),
    ("sprite", "sprite animation"),
    ("font", "font animation"),
)

FONTS = (
    "terminal",
    "body_text",
    "title",
    "super_large",
    "large_body",
    "splitscreen_hud",
    "fullscreen_hud",
    "english_body",
    "hud_number",
    "subtitle",
    "main_menu",
)

BLEND_METHODS = (
    "opaque",
    "additive",
    "multiply",
    "alpha_blend",
    "double_multiply",
    "premultiplied_alpha",
    "maximum",
    "multiply_add",
    "add_src_times_dstalpha",
    "add_src_times_srcalpha",
    "inverse_alpha_blend",
    "motion_blur_static",
    "motion_blur_inhibit",
)

ANCHORS = (
    "unused",
    "centered",
    "top",
    "bottom",
    "left",
    "right",
    "top_left",
    "top_right",
    "bottom_right",
    "bottom_left",
)

# game/game_types.h e_game_engine_type -> gametypes_large_ui sprite frame
GAMETYPE_ENGINE_NAMES = (
    "none",
    "ctf",
    "slayer",
    "oddball",
    "king",
    "sandbox",
    "vip",
    "juggernaut",
    "territories",
    "assault",
    "infection",
)

SCREEN_SOURCES = {
    "pregame_lobby_multiplayer": "ui/halox/pregame_lobby/pregame_lobby_multiplayer.gui_screen_widget_definition",
    "pregame_lobby_mapeditor": "ui/halox/pregame_lobby/pregame_lobby_mapeditor.gui_screen_widget_definition",
    "sandbox_object_creation_menu": "ui/halox/sandbox_ui/sandbox_object_creation_menu.gui_screen_widget_definition",
    "sandbox_object_creation_menu_splitscreen": (
        "ui/halox/sandbox_ui/sandbox_object_creation_menu_splitscreen.gui_screen_widget_definition"
    ),
}


def norm_path(path_str):
    return path_str.replace("\\", "/")


@lru_cache(None)
def read_tag(rel_path):
    return Tag(BASE / norm_path(rel_path)).parse()


def ref_rel_path(ref):
    if not ref or not ref.get("path"):
        return None
    ext = EXT_BY_GROUP.get(ref["group"])
    if not ext:
        return None
    rel = norm_path(ref["path"]) + ext
    return rel if (BASE / rel).is_file() else None


def load_ref(ref):
    rel = ref_rel_path(ref)
    return read_tag(rel) if rel else None


def linear_to_srgb(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)


def argb_to_color(argb):
    a, r, g, b = (float(c) for c in argb)
    ri = max(0, min(255, round(r * 255.0)))
    gi = max(0, min(255, round(g * 255.0)))
    bi = max(0, min(255, round(b * 255.0)))
    return {
        "hex": f"#{ri:02x}{gi:02x}{bi:02x}",
        "rgba": [ri, gi, bi, round(max(0.0, min(1.0, a)), 4)],
    }


def decode_menu_rgba(path, index=0):
    # interface/c_gui_bitmap_widget.cpp:701 swap_axes (flags bit 2)
    # bitmaps/bitmap_formats.h e_bitmap_format
    rel = norm_path(path)
    group = read_tag(rel + ".bitmap")
    rec = group["bitmaps"][index]
    w, h = rec["width"], rec["height"]
    fmt = rec["format"]
    curve = rec["curve"]
    swap_axes = bool(rec["flags"] & 4)

    if fmt in (0, 11, 14, 15, 16):
        arr = decode_rgba(rel, index)
    else:
        pixels = group["processed pixel data"][rec["pixels offset"] :]
        if fmt == 9:
            words = np.frombuffer(pixels, dtype="<u2", count=w * h).reshape(h, w)
            r = (((words >> 8) & 15) * 17).astype(np.uint8)
            g = (((words >> 4) & 15) * 17).astype(np.uint8)
            b = ((words & 15) * 17).astype(np.uint8)
            a = (((words >> 12) & 15) * 17).astype(np.uint8)
            arr = np.stack([r, g, b, a], axis=-1)
        elif fmt == 10:
            rgb = np.array(Image.frombytes("RGB", (w, h), pixels, "raw", "BGRX"), dtype=np.uint8)
            a = np.full((h, w, 1), 255, dtype=np.uint8)
            arr = np.concatenate([rgb, a], axis=-1)
        elif fmt == 25:
            f16 = np.frombuffer(pixels, dtype="<f2", count=w * h * 4).reshape(h, w, 4).astype(np.float32)
            rgb = linear_to_srgb(f16[:, :, :3]) if curve == 3 else np.clip(f16[:, :, :3], 0.0, 1.0)
            a = np.clip(f16[:, :, 3:4], 0.0, 1.0)
            arr = np.clip(np.round(np.concatenate([rgb, a], axis=-1) * 255.0), 0, 255).astype(np.uint8)
        else:
            raise ValueError(f"Unsupported bitmap format {fmt} in {rel}")

    if swap_axes:
        arr = np.transpose(arr, (1, 0, 2)).copy()
    return arr, group, rec


def extract_sprite(path, seq=0, frame=0):
    # interface/c_gui_bitmap_widget.cpp:690 bitmap_group_get_sprite_bounds_from_sequence
    rel = norm_path(path)
    group = read_tag(rel + ".bitmap")
    seqs = group["sequences"]
    if 0 <= seq < len(seqs) and seqs[seq]["sprites"]:
        sprites = seqs[seq]["sprites"]
        sp = sprites[min(frame, len(sprites) - 1)]
        arr, _, rec = decode_menu_rgba(rel, sp["bitmap index"])
        h, w = arr.shape[:2]
        x0 = max(0, min(w - 1, round(sp["left"] * w)))
        y0 = max(0, min(h - 1, round(sp["top"] * h)))
        x1 = max(x0 + 1, min(w, round(sp["right"] * w)))
        y1 = max(y0 + 1, min(h, round(sp["bottom"] * h)))
        crop = arr[y0:y1, x0:x1]
        meta = {
            "source": rel + ".bitmap",
            "sequence": seq,
            "frame": frame,
            "size": [int(crop.shape[1]), int(crop.shape[0])],
            "swap_axes": bool(rec["flags"] & 4),
            "format": int(rec["format"]),
            "curve": int(rec["curve"]),
            "alpha_only": rec["format"] == 0,
        }
        return Image.fromarray(crop, "RGBA"), meta

    idx = max(0, min(frame, len(group["bitmaps"]) - 1))
    arr, _, rec = decode_menu_rgba(rel, idx)
    meta = {
        "source": rel + ".bitmap",
        "sequence": seq,
        "frame": idx,
        "size": [int(arr.shape[1]), int(arr.shape[0])],
        "swap_axes": bool(rec["flags"] & 4),
        "format": int(rec["format"]),
        "curve": int(rec["curve"]),
        "alpha_only": rec["format"] == 0,
    }
    return Image.fromarray(arr, "RGBA"), meta


def b720_to_rect(b):
    # interface/c_gui_widget.cpp:430-433 bounds[0]: (top, left, bottom, right)
    return [int(b[1]), int(b[0]), int(b[3]), int(b[2])]


def offset_rect(r, parent):
    # interface/c_gui_widget.cpp:243 apply_relative_positioning
    if parent is None:
        return list(r)
    return [r[0] + parent[0], r[1] + parent[1], r[2] + parent[0], r[3] + parent[1]]


def merge_core(base, over, parent_bounds, is_screen=False):
    # interface/c_gui_widget.cpp:408-458 add_definition_fields
    flags = base.get("flags", 0)
    of = over.get("flags", 0)
    flags = of if (of & 2) else (flags | of)
    name = over.get("name") or base.get("name", "")
    pos = over.get("scaled positioning", 0) or base.get("scaled positioning", 0)
    z = over.get("render depth bias", 0) or base.get("render depth bias", 0)
    ob = over.get("bounds 720p", (0, 0, 0, 0))
    bb = base.get("bounds 720p", (0, 0, 0, 0))
    raw_b = ob if any(ob) else bb
    rect = b720_to_rect(raw_b)
    if not is_screen:
        rect = offset_rect(rect, parent_bounds)
    ob480 = over.get("bounds 480i", (0, 0, 0, 0))
    bb480 = base.get("bounds 480i", (0, 0, 0, 0))
    raw_480 = ob480 if any(ob480) else bb480
    anim = over.get("animation collection") or base.get("animation collection")
    return {
        "name": name,
        "flags": int(flags),
        "anchor": ANCHORS[pos] if 0 <= pos < len(ANCHORS) else "unused",
        "z": int(z),
        "rect": rect,
        "bounds_480i": b720_to_rect(raw_480),
        "anim_ref": norm_path(anim["path"]) if anim and anim.get("path") else None,
    }


def register_sprite(images, sprites_meta, key, bitmap_path, seq=0, frame=0):
    if key not in images:
        img, meta = extract_sprite(bitmap_path, seq=seq, frame=frame)
        images[key] = img
        sprites_meta[key] = meta
    return key


def resolve_bitmap_sprite(bitmap_path, seq, frame, images, sprites_meta):
    if not bitmap_path:
        return None
    rel = norm_path(bitmap_path)
    stem = rel.rsplit("/", 1)[-1]
    if stem == "gametypes_large_ui":
        return register_sprite(images, sprites_meta, f"gametype_{frame}", rel, 0, frame)
    if stem == "arrows":
        key = "arrow_up" if frame == 0 else "arrow_down"
        return register_sprite(images, sprites_meta, key, rel, 0, frame)
    if stem == "roster_unfocused_ui":
        return register_sprite(images, sprites_meta, f"roster_unfocused_{frame}", rel, 0, frame)
    if stem == "roster_focused_ui":
        return register_sprite(images, sprites_meta, f"roster_focused_{frame}", rel, 0, frame)
    if stem == "rank_tray_ui":
        return register_sprite(images, sprites_meta, f"rank_tray_{frame}", rel, 0, frame)
    if stem == "partybar_ui":
        return register_sprite(images, sprites_meta, f"partybar_{seq}", rel, seq, 0)
    if stem == "matchmaking":
        return register_sprite(images, sprites_meta, f"matchmaking_{frame}", rel, 0, frame)
    if stem == "blankcheck_ui":
        return register_sprite(images, sprites_meta, f"blankcheck_{frame}", rel, 0, frame)
    if stem == "black_fade_ui":
        return register_sprite(images, sprites_meta, f"black_fade_ui_{frame}", rel, 0, frame)
    if stem in ("emblems", "lvl_sm_ui", "exp_med_ui", "ringspeak_ui"):
        return None
    return register_sprite(images, sprites_meta, stem, rel, seq, frame)


def parse_text_widget(tb, parent_rect):
    tpl = load_ref(tb.get("template reference")) or {}
    c = merge_core(tpl, tb, parent_rect)
    flags = c["flags"]
    font_idx = tb.get("custom font", 0) or tpl.get("custom font", 0)
    align = "right" if (flags & 16) else ("left" if (flags & 8) else "center")
    shadow = "none" if (flags & 65536) else ("single" if (flags & 32768) else "default")
    return {
        "name": c["name"],
        "rect": c["rect"],
        "z": c["z"],
        "align": align,
        "uppercase": bool(flags & 64),
        "shadow": shadow,
        "font": FONTS[font_idx] if 0 <= font_idx < len(FONTS) else "body_text",
        "color": tb.get("text color preset") or tpl.get("text color preset", "") or "default_text",
        "value_id": tb.get("value identifier") or tpl.get("value identifier", ""),
        "flags": flags,
        "anim_ref": c["anim_ref"],
    }


def parse_bitmap_widget(bb, parent_rect, images, sprites_meta):
    tpl = load_ref(bb.get("template reference")) or {}
    c = merge_core(tpl, bb, parent_rect)
    flags = c["flags"]
    bm_ref = bb.get("bitmap tag") or tpl.get("bitmap tag")
    bm_path = norm_path(bm_ref["path"]) if bm_ref and bm_ref.get("path") else None
    blend_idx = bb.get("bitmap blend method", 0) or tpl.get("bitmap blend method", 0)
    seq = int(bb.get("initial sprite sequence", 0) or tpl.get("initial sprite sequence", 0))
    frm = int(bb.get("initial_sprite frame", 0) or tpl.get("initial_sprite frame", 0))
    scale_to_fit = bool(flags & 8)
    sprite_key = resolve_bitmap_sprite(bm_path, seq, frm, images, sprites_meta)

    rect = list(c["rect"])
    # interface/c_gui_bitmap_widget.cpp:129-165 unscaled bitmap derives x1,y1 from sprite size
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
        "blur": bool(flags & 16),
        "emblem": bool(flags & 32),
        "flags": flags,
        "anim_ref": c["anim_ref"],
    }


def parse_skin(skin_rel, images, sprites_meta):
    sk = read_tag(skin_rel)
    return {
        "source": skin_rel,
        "texts": [parse_text_widget(tw, [0, 0, 0, 0]) for tw in sk.get("text blocks", [])],
        "bitmaps": [
            parse_bitmap_widget(bw, [0, 0, 0, 0], images, sprites_meta)
            for bw in sk.get("bitmap blocks", [])
        ],
    }


def parse_datasource(rel_path):
    d = read_tag(rel_path)
    entries = []
    for el in d.get("elements", []):
        row = {}
        for n in el.get("string id nuggets", []):
            row[n["name"]] = n["value"]
        for n in el.get("string nuggets", []):
            row[n["name"]] = n["value"]
        for n in el.get("integer nuggets", []):
            row[n["name"]] = int(n["value"])
        if el.get("submenu control name"):
            row["submenu"] = el["submenu control name"]
        entries.append(row)
    return {"name": d["name"], "source": rel_path, "entries": entries}


def decode_unic_strings(rel_path, keys):
    d = read_tag(rel_path)
    data = d["string data utf8"]
    out = {}
    wanted = set(keys)
    for r in d["string references"]:
        sid = r["string id"]
        if sid in wanted:
            off = r["english offset"]
            if off >= 0:
                end = data.find(b"\0", off)
                out[sid] = data[off : end if end != -1 else len(data)].decode("utf8", "replace")
    return out


def parse_list_widget(lb, parent_rect, images, sprites_meta, skins_out, datasources_by_name):
    tpl = load_ref(lb.get("template reference")) or {}
    c = merge_core(tpl, lb, parent_rect)
    dsrc_name = lb.get("datasource name") or tpl.get("datasource name", "")
    skin_ref = lb.get("skin") or tpl.get("skin")
    skin_rel = ref_rel_path(skin_ref)
    skin_key = None
    if skin_rel:
        skin_key = skin_rel.rsplit("/", 1)[-1].removesuffix(".gui_skin_definition")
        if skin_key == "list":
            skin_key = "pregame_lobby_list"
        if skin_key not in skins_out:
            skins_out[skin_key] = parse_skin(skin_rel, images, sprites_meta)

    items_raw = lb.get("items") or tpl.get("items") or []
    item_origins = [merge_core({}, it, c["rect"])["rect"][:2] for it in items_raw]
    deltas = [item_origins[i + 1][1] - item_origins[i][1] for i in range(len(item_origins) - 1)]
    step_y = int(min(deltas)) if deltas else 0

    prev_ref = lb.get("prev indicator bitmap") or tpl.get("prev indicator bitmap")
    next_ref = lb.get("next indicator bitmap") or tpl.get("next indicator bitmap")
    prev_arrow = parse_bitmap_widget(load_ref(prev_ref), c["rect"], images, sprites_meta) if prev_ref else None
    next_arrow = parse_bitmap_widget(load_ref(next_ref), c["rect"], images, sprites_meta) if next_ref else None

    entries = datasources_by_name.get(dsrc_name, {}).get("entries", [])
    return {
        "name": c["name"],
        "origin": c["rect"][:2],
        "datasource": dsrc_name,
        "skin": skin_key,
        "visible_count": len(item_origins),
        "step_y": step_y,
        "items": item_origins,
        "row_gaps": deltas,
        "wraps": bool(c["flags"] & 32),
        "horizontal": bool(c["flags"] & 16),
        "non_interactive": bool(c["flags"] & 128),
        "prev_arrow": prev_arrow,
        "next_arrow": next_arrow,
        "entries": entries,
        "anim_ref": c["anim_ref"],
    }


def extract_screen(screen_key, screen_rel, images, sprites_meta, skins_out, trace_sources):
    d = read_tag(screen_rel)
    tpl_rel = ref_rel_path(d.get("screen template"))
    tpl = read_tag(tpl_rel) if tpl_rel else {}
    trace_sources["screens"].add(screen_rel)
    if tpl_rel:
        trace_sources["screens"].add(tpl_rel)

    sc = merge_core(tpl, d, None, is_screen=True)

    datasources_by_name = {}
    for ds_entry in d.get("debug datasources") or tpl.get("debug datasources") or []:
        ds_rel = ref_rel_path(ds_entry.get("datasource tag") or ds_entry.get("definition"))
        if ds_rel:
            trace_sources["datasources"].add(ds_rel)
            parsed_ds = parse_datasource(ds_rel)
            datasources_by_name[parsed_ds["name"]] = parsed_ds

    groups_out = []
    lists_by_name = {}
    for gb in d.get("groups") or tpl.get("groups") or []:
        gtpl_rel = ref_rel_path(gb.get("template reference"))
        gtpl = read_tag(gtpl_rel) if gtpl_rel else {}
        if gtpl_rel:
            trace_sources["groups"].add(gtpl_rel)
        gc = merge_core(gtpl, gb, sc["rect"])

        g_lists = []
        for lw in gb.get("list") or gtpl.get("list") or []:
            ltpl_rel = ref_rel_path(lw.get("template reference"))
            if ltpl_rel:
                trace_sources["lists"].add(ltpl_rel)
            parsed_list = parse_list_widget(lw, gc["rect"], images, sprites_meta, skins_out, datasources_by_name)
            g_lists.append(parsed_list)
            if parsed_list["name"]:
                lists_by_name[parsed_list["name"]] = parsed_list

        g_texts = [parse_text_widget(tw, gc["rect"]) for tw in (gb.get("text items") or gtpl.get("text items") or [])]
        g_bmps = [
            parse_bitmap_widget(bw, gc["rect"], images, sprites_meta)
            for bw in (gb.get("bitmaps") or gtpl.get("bitmaps") or [])
        ]
        groups_out.append(
            {
                "name": gc["name"],
                "origin": gc["rect"][:2],
                "anchor": gc["anchor"],
                "z": gc["z"],
                "deferred": bool(gc["flags"] & 8),
                "lists": g_lists,
                "texts": g_texts,
                "bitmaps": g_bmps,
                "anim_ref": gc["anim_ref"],
            }
        )

    bkeys_out = {}
    for bk in d.get("button key(s)") or tpl.get("button key(s)") or []:
        bk_rel = ref_rel_path(bk.get("definition"))
        if not bk_rel:
            continue
        trace_sources["button_keys"].add(bk_rel)
        bd = read_tag(bk_rel)
        bc = merge_core({}, bd, sc["rect"])
        t_items = [parse_text_widget(tw, bc["rect"]) for tw in bd.get("text items", [])]
        bkeys_out[bc["name"]] = {
            "source": bk_rel,
            "origin": bc["rect"][:2],
            "texts": t_items,
            "anim_ref": bc["anim_ref"],
        }

    regions = build_regions(screen_key, groups_out, lists_by_name, bkeys_out, skins_out)

    return {
        "source": screen_rel,
        "template": tpl_rel,
        "name": sc["name"],
        "bounds": sc["rect"],
        "bounds_480i": sc["bounds_480i"],
        "initial_button_key": d.get("initial button key name") or tpl.get("initial button key name", ""),
        "datasources": datasources_by_name,
        "regions": regions,
        "lists": lists_by_name,
        "groups": groups_out,
        "button_keys": bkeys_out,
        "anim_ref": sc["anim_ref"],
    }


def find_widget(groups, kind, name=None, sprite=None, blur=None):
    for g in groups:
        for w in g[kind]:
            if name is not None and w["name"] != name:
                continue
            if sprite is not None and w.get("sprite") != sprite:
                continue
            if blur is not None and w.get("blur") != blur:
                continue
            return w
    return None


def build_regions(screen_key, groups, lists_by_name, bkeys, skins):
    regions = {}
    if screen_key.startswith("pregame_lobby_"):
        ch = find_widget(groups, "bitmaps", name="channel", blur=False)
        map_w = find_widget(groups, "bitmaps", name="map_image")
        gt_w = find_widget(groups, "bitmaps", name="gametype_image")
        pre_bg = find_widget(groups, "bitmaps", sprite="black_10")
        pre_bar = find_widget(groups, "bitmaps", sprite="progress_ui")
        title_w = find_widget(groups, "texts", name="title")
        players_w = find_widget(groups, "texts", name="players_in_game")
        teams_w = find_widget(groups, "texts", name="change_teams")
        stats_w = find_widget(groups, "texts", name="postgame_stats")
        leader_w = find_widget(groups, "texts", name="not_squad_leader")
        status_w = find_widget(groups, "texts", name="lobby_status")
        gname_w = find_widget(groups, "texts", name="multiplayer_game_name") or find_widget(
            groups, "texts", name="mapeditor_map_name"
        )
        regions["channel"] = ch["rect"]
        regions["title"] = title_w["rect"]
        regions["map_clip"] = map_w["rect"]
        regions["gametype_icon"] = gt_w["rect"]
        regions["gametype_default_frame"] = gt_w["frame"]
        regions["precache_bg"] = pre_bg["rect"]
        regions["precache_bar"] = pre_bar["rect"]
        regions["game_name"] = gname_w["rect"]
        regions["lobby_status"] = status_w["rect"]
        regions["not_squad_leader"] = leader_w["rect"]
        regions["postgame_stats"] = stats_w["rect"]
        regions["change_teams"] = teams_w["rect"]
        regions["players_in_game"] = players_w["rect"]
        ll = lists_by_name["lobby_list"]
        lskin = skins[ll["skin"]]
        bar_rel = lskin["bitmaps"][0]["rect"]
        regions["lobby_list"] = [
            ll["items"][0][0] + bar_rel[0],
            ll["items"][0][1] + bar_rel[1],
            ll["items"][0][0] + bar_rel[2],
            ll["items"][-1][1] + bar_rel[3],
        ]
        rl = lists_by_name["roster"]
        rskin = skins[rl["skin"]]
        rbar_rel = next(b["rect"] for b in rskin["bitmaps"] if b["name"] == "base_color")
        regions["roster"] = [
            rl["items"][0][0] + rbar_rel[0],
            rl["items"][0][1] + rbar_rel[1],
            rl["items"][0][0] + rbar_rel[2],
            rl["items"][-1][1] + rbar_rel[3],
        ]
        init_bk = bkeys.get("pregame_lobby_offline") or next(iter(bkeys.values()))
        regions["button_key"] = init_bk["texts"][0]["rect"]
    else:
        win_sprite = "splitscreen_bkd_ui" if "splitscreen" in screen_key else "window_bkd_ui"
        win_w = find_widget(groups, "bitmaps", sprite=win_sprite)
        hdr_w = find_widget(groups, "bitmaps", sprite="black_bar")
        col_bg = find_widget(groups, "bitmaps", sprite="black_75")
        col_ln = find_widget(groups, "bitmaps", sprite="line_ui")
        regions["window"] = win_w["rect"]
        regions["header_bar"] = hdr_w["rect"]
        regions["columns_bg"] = col_bg["rect"]
        regions["columns_line"] = col_ln["rect"]
        for tname, rkey in (
            ("lb", "lb"),
            ("rb", "rb"),
            ("number", "col_number"),
            ("object", "col_object"),
            ("cost", "col_cost"),
        ):
            tw = find_widget(groups, "texts", name=tname)
            regions[rkey] = tw["rect"]
        cat_l = lists_by_name["category"]
        cat_text = skins[cat_l["skin"]]["texts"][0]["rect"]
        regions["category_title"] = offset_rect(cat_text, [cat_l["origin"][0], cat_l["origin"][1], 0, 0])
        obj_l = lists_by_name["category_weapons"]
        oskin = skins[obj_l["skin"]]
        obar = oskin["bitmaps"][0]["rect"]
        regions["object_list"] = [
            obj_l["items"][0][0] + obar[0],
            obj_l["items"][0][1] + obar[1],
            obj_l["items"][0][0] + obar[2],
            obj_l["items"][-1][1] + obar[3],
        ]
        regions["prev_arrow"] = obj_l["prev_arrow"]["rect"]
        regions["next_arrow"] = obj_l["next_arrow"]["rect"]
        bk = next(iter(bkeys.values()))
        regions["button_key"] = bk["texts"][0]["rect"]
    return regions


def decode_function_definition(raw):
    # math/function_definitions.cpp:115-276 c_function_definition::evaluate_legacy
    if not raw or len(raw) < 32:
        return {"type": "identity"}
    ftype, flags, const_flag = raw[0], raw[1], raw[2]
    lower, upper = struct.unpack_from("<ff", raw, 4)
    ex_lo, ex_hi, compact_size = struct.unpack_from("<ffi", raw, 20)
    compact_data = raw[32 : 32 + max(0, compact_size)]
    base = {
        "clamp": bool(flags & 4),
        "constant_out": bool(const_flag),
        "lower": round(float(lower), 6),
        "upper": round(float(upper), 6),
    }
    if flags & 8:
        base["exclude"] = [round(float(ex_lo), 6), round(float(ex_hi), 6)]
    if ftype == 0:
        return {"type": "identity", **base}
    if ftype == 1:
        return {"type": "constant", "value": 1.0 if (flags & 1) else 0.0, **base}
    if ftype == 2 and len(compact_data) >= 12:
        m_type = compact_data[0]
        m_lo, m_hi = struct.unpack_from("<ff", compact_data, 4)
        return {
            "type": "transition",
            "mode": int(m_type),
            "m_lower": round(float(m_lo), 6),
            "m_upper": round(float(m_hi), 6),
            **base,
        }
    if ftype == 4 and len(compact_data) >= 8:
        slope, offset = struct.unpack_from("<ff", compact_data, 0)
        return {
            "type": "linear",
            "slope": round(float(slope), 6),
            "offset": round(float(offset), 6),
            **base,
        }
    if ftype == 7 and len(compact_data) >= 16:
        coeffs = [round(float(x), 6) for x in struct.unpack_from("<ffff", compact_data, 0)]
        return {"type": "spline", "coeffs": coeffs, **base}
    if ftype == 8 and len(compact_data) >= 4:
        part_count = struct.unpack_from("<i", compact_data, 0)[0]
        parts = []
        off = 4
        for _ in range(part_count):
            if off + 8 > len(compact_data):
                break
            ptype = compact_data[off]
            dmax = struct.unpack_from("<f", compact_data, off + 4)[0]
            dmax_out = None if abs(dmax) > 1e30 else round(float(dmax), 6)
            if ptype == 4 and off + 16 <= len(compact_data):
                slope, offset = struct.unpack_from("<ff", compact_data, off + 8)
                parts.append(["linear", dmax_out, round(float(slope), 6), round(float(offset), 6)])
                off += 16
            elif ptype == 7 and off + 24 <= len(compact_data):
                coeffs = [round(float(x), 6) for x in struct.unpack_from("<ffff", compact_data, off + 8)]
                parts.append(["spline", dmax_out, coeffs])
                off += 24
            elif ptype == 10 and off + 36 <= len(compact_data):
                coeffs = [round(float(x), 6) for x in struct.unpack_from("<ffff", compact_data, off + 8)]
                m_off, m_scale, m_exp = struct.unpack_from("<fff", compact_data, off + 24)
                parts.append(
                    [
                        "spline2",
                        dmax_out,
                        coeffs,
                        round(float(m_off), 6),
                        round(float(m_scale), 6),
                        round(float(m_exp), 6),
                    ]
                )
                off += 36
            else:
                off += 36
        return {"type": "multipart", "parts": parts, **base}
    if ftype == 9 and len(compact_data) >= 12:
        m_lo, m_hi, m_exp = struct.unpack_from("<fff", compact_data, 0)
        return {
            "type": "exponent",
            "m_lower": round(float(m_lo), 6),
            "m_upper": round(float(m_hi), 6),
            "exponent": round(float(m_exp), 6),
            **base,
        }
    return {"type": "identity", **base}


def parse_component_track(kind, tag_data):
    # interface/c_gui_widget.cpp:1979-2197 gui_widget_apply_animation_state
    flags = int(tag_data.get("flags", 0))
    default_fn = decode_function_definition((tag_data.get("default function") or {}).get("data"))
    kfs_raw = tag_data.get("keyframes") or []
    kfs_out = []
    for kf in kfs_raw:
        t = int(kf.get("time offset", 0))
        custom = kf.get("custom transition fxn") or []
        custom_fn = decode_function_definition(custom[0].get("data")) if custom else None
        if kind == "color":
            a, r, g, b = (round(float(c), 6) for c in kf["color"])
            row = [t, a, r, g, b]
        elif kind == "position":
            x, y, z = (round(float(v), 6) for v in kf["position"])
            row = [t, x, y, z]
        elif kind == "scale":
            sx, sy = (round(float(v), 6) for v in kf["scale factor"])
            ox, oy = (round(float(v), 6) for v in kf["local origin"])
            row = [t, sx, sy, int(kf.get("special local origin", 0)), ox, oy]
        elif kind == "rotation":
            ox, oy = (round(float(v), 6) for v in kf["local origin"])
            row = [t, round(float(kf["angle"]), 6), int(kf.get("special local origin", 0)), ox, oy]
        elif kind == "texture":
            u, v = (round(float(x), 6) for x in kf["UVs"])
            row = [t, u, v]
        elif kind == "sprite":
            row = [t, int(kf["sprite sequence"]), int(kf["sprite frame"])]
        elif kind == "font":
            row = [t, int(kf.get("font", 0))]
        else:
            continue
        if custom_fn is not None:
            row.append(custom_fn)
        kfs_out.append(row)
    period = int(kfs_out[-1][0]) if len(kfs_out) > 1 else 0
    return {
        "flags": flags,
        "period": period,
        "fn": default_fn,
        "keyframes": kfs_out,
    }


def collect_anim_refs(screens_out, skins_out):
    refs = set()

    def scan(obj):
        if isinstance(obj, dict):
            ar = obj.get("anim_ref")
            if isinstance(ar, str) and ar:
                refs.add(ar)
            for v in obj.values():
                scan(v)
        elif isinstance(obj, list):
            for it in obj:
                scan(it)

    scan(screens_out)
    scan(skins_out)
    return sorted(refs)


def extract_animations(wacd_keys, trace_sources):
    collections_out = {}
    wgan_keys = set()
    for key in wacd_keys:
        rel = key + EXT_BY_GROUP["wacd"]
        if not (BASE / rel).is_file():
            continue
        trace_sources["animation_collections"].add(rel)
        d = read_tag(rel)
        slots = {}
        for slot_name, ref in d.items():
            if isinstance(ref, dict) and ref.get("group") == "wgan" and ref.get("path"):
                wgan_key = norm_path(ref["path"])
                wgan_rel = wgan_key + EXT_BY_GROUP["wgan"]
                if (BASE / wgan_rel).is_file():
                    slots[slot_name] = wgan_key
                    wgan_keys.add(wgan_key)
        collections_out[key] = slots

    wgan_tags = {}
    comp_rels = set()
    for wgan_key in sorted(wgan_keys):
        wgan_rel = wgan_key + EXT_BY_GROUP["wgan"]
        trace_sources["animations"].add(wgan_rel)
        wd = read_tag(wgan_rel)
        wgan_tags[wgan_key] = wd
        for _kind, field in ANIM_COMPONENT_SLOTS:
            ref = wd.get(field)
            if isinstance(ref, dict) and ref.get("path"):
                ext = ANIM_COMPONENT_EXT.get(ref.get("group"))
                if ext:
                    comp_rels.add(norm_path(ref["path"]) + ext)

    staged_comps = set()
    archive_comps = set()
    missing_comps = [r for r in sorted(comp_rels) if not (BASE / r).is_file()]
    clips_out = {}

    with tempfile.TemporaryDirectory() as tmp_str:
        tmp_dir = Path(tmp_str)
        if missing_comps and ARCHIVE.is_file() and EXE.is_file():
            list_file = tmp_dir / "anim_components.txt"
            list_file.write_text(
                "\n".join("tags\\" + r.replace("/", "\\") for r in missing_comps) + "\n",
                encoding="utf8",
            )
            subprocess.run(
                [str(EXE), "x", "-y", f"-o{tmp_dir}", str(ARCHIVE), f"@{list_file}"],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

        def load_comp(rel):
            staged = BASE / rel
            if staged.is_file():
                staged_comps.add(rel)
                return Tag(staged).parse()
            extracted = tmp_dir / "tags" / rel
            if extracted.is_file():
                archive_comps.add(rel)
                return Tag(extracted).parse()
            return None

        for wgan_key, wd in wgan_tags.items():
            clip = {"flags": int(wd.get("flags", 0))}
            max_period = 0
            looping = False
            for kind, field in ANIM_COMPONENT_SLOTS:
                ref = wd.get(field)
                if not (isinstance(ref, dict) and ref.get("path")):
                    continue
                ext = ANIM_COMPONENT_EXT.get(ref.get("group"))
                if not ext:
                    continue
                rel = norm_path(ref["path"]) + ext
                parsed = load_comp(rel)
                if parsed is None:
                    continue
                trace_sources["animation_components"].add(rel)
                track = parse_component_track(kind, parsed)
                clip[kind] = track
                max_period = max(max_period, track["period"])
                if track["flags"] & 3:
                    looping = True
            clip["duration_ms"] = max_period
            clip["looping"] = looping
            clips_out[wgan_key] = clip

    comp_source = "staged" if not archive_comps else ("archive" if not staged_comps else "mixed")
    return {
        "collections": collections_out,
        "clips": clips_out,
    }, comp_source


def export():
    shared_rel = "ui/ui_shared_globals.user_interface_shared_globals_definition"
    shared = read_tag(shared_rel)

    presets = {cp["name"]: argb_to_color(cp["color"]) for cp in shared["color presets"]}
    tc0 = shared["tint colors"][0]
    colors = {
        "default_text": argb_to_color(shared["text color"]),
        "shadow": argb_to_color(shared["shadow color"]),
        "presets": presets,
        "tints": {
            "text_player": [argb_to_color(c["color"]) for c in tc0["text player"]],
            "text_team": [argb_to_color(c["color"]) for c in tc0["text team"]],
            "bitmap_player": [argb_to_color(c["color"]) for c in tc0["bitmap player"]],
            "bitmap_team": [argb_to_color(c["color"]) for c in tc0["bitmap team"]],
        },
    }

    images = {}
    sprites_meta = {}
    skins_out = {}
    trace_sources = {
        "shared_globals": shared_rel,
        "screens": set(),
        "groups": set(),
        "lists": set(),
        "button_keys": set(),
        "datasources": set(),
        "animation_collections": set(),
        "animations": set(),
        "animation_components": set(),
    }

    # Pre-register multi-frame / multi-sprite UI assets referenced dynamically by runtime screens.
    gametype_sprites = {}
    for idx, name in enumerate(GAMETYPE_ENGINE_NAMES):
        gametype_sprites[name] = register_sprite(
            images, sprites_meta, f"gametype_{idx}", "ui/halox/pregame_lobby/gametypes_large_ui", 0, idx
        )
    register_sprite(images, sprites_meta, "gametype_11", "ui/halox/pregame_lobby/gametypes_large_ui", 0, 11)
    register_sprite(images, sprites_meta, "nightmap_background_ui", "ui/halox/pregame_lobby/nightmap_background_ui", 0, 0)
    for idx in range(4):
        register_sprite(images, sprites_meta, f"roster_unfocused_{idx}", "ui/halox/common/roster/roster_unfocused_ui", 0, idx)
        register_sprite(images, sprites_meta, f"roster_focused_{idx}", "ui/halox/common/roster/roster_focused_ui", 0, idx)
        register_sprite(images, sprites_meta, f"partybar_{idx}", "ui/halox/common/roster/partybar_ui", idx, 0)
    for idx in range(2):
        register_sprite(images, sprites_meta, f"rank_tray_{idx}", "ui/halox/common/roster/rank_tray_ui", 0, idx)
        register_sprite(images, sprites_meta, f"matchmaking_{idx}", "ui/halox/common/roster/matchmaking", 0, idx)
    for idx in range(3):
        register_sprite(images, sprites_meta, f"blankcheck_{idx}", "ui/halox/common/roster/blankcheck_ui", 0, idx)
    for idx in range(2):
        register_sprite(images, sprites_meta, f"black_fade_ui_{idx}", "ui/halox/common/common_bitmaps/black_fade_ui", 0, idx)
    screens_out = {}
    for key, rel in SCREEN_SOURCES.items():
        screens_out[key] = extract_screen(key, rel, images, sprites_meta, skins_out, trace_sources)

    wacd_keys = collect_anim_refs(screens_out, skins_out)
    animations_out, anim_comp_source = extract_animations(wacd_keys, trace_sources)

    string_lists = {
        "pregame_lobby": "ui/halox/pregame_lobby/strings.multilingual_unicode_string_list",
        "pregame_lobby_keys": "ui/halox/pregame_lobby/button_keys.multilingual_unicode_string_list",
        "sandbox_ui": "ui/halox/sandbox_ui/strings.multilingual_unicode_string_list",
    }
    strings = {
        "pregame_lobby": decode_unic_strings(
            string_lists["pregame_lobby"],
            (
                "header_multiplayer",
                "header_mapeditor",
                "title_multiplayer",
                "title_mapeditor",
                "switch_lobby",
                "select_network_mode",
                "switch_multiplayer_game",
                "switch_multiplayer_map",
                "switch_mapeditor_map",
                "start_multiplayer",
                "start_mapeditor",
                "options_leader_multiplayer",
                "options_member_multiplayer",
                "options_leader_mapeditor",
                "options_member_mapeditor",
                "multiplayer_game_name",
                "mapeditor_map_name",
                "change_teams",
                "postgame_stats",
                "not_squad_leader",
            ),
        ),
        "pregame_lobby_keys": decode_unic_strings(
            string_lists["pregame_lobby_keys"],
            (
                "pregame_lobby_offline",
                "pregame_lobby_online",
                "pregame_lobby_offline_team_change",
                "pregame_lobby_online_team_change",
            ),
        ),
        "sandbox_ui": decode_unic_strings(
            string_lists["sandbox_ui"],
            (
                "category_weapons",
                "category_vehicles",
                "category_equipment",
                "category_scenery",
                "category_teleporters",
                "category_spawners",
                "category_goals",
                "number",
                "object",
                "cost",
                "key_1",
                "previous_objects_group",
                "next_objects_group",
                "left_bumper",
                "right_bumper",
            ),
        ),
    }

    # Visual state specs grounded in ui_shared_globals presets + skin widgets.
    # Note: wacd animation collection tags are not staged locally; alpha/color focus states use shared presets.
    states = {
        "lobby_item": {
            "focused": {"text_color": "hilite", "bar_sprite": "black_bar", "bar_alpha": 1.0, "text_alpha": 1.0},
            "unfocused": {"text_color": "default_text", "bar_sprite": None, "bar_alpha": 0.0, "text_alpha": 0.85},
            "disabled": {"text_color": "dim", "bar_sprite": None, "bar_alpha": 0.0, "text_alpha": 0.4},
        },
        "roster_row": {
            "focused": {
                "bar_sprite": "roster_focused_0",
                "rank_tray_sprite": "rank_tray_1",
                "text_color": "hilite",
                "bar_alpha": 1.0,
            },
            "unfocused": {
                "bar_sprite": "roster_unfocused_0",
                "rank_tray_sprite": "rank_tray_0",
                "text_color": "default_text",
                "bar_alpha": 1.0,
            },
            "disabled": {
                "bar_sprite": "matchmaking_0",
                "rank_tray_sprite": None,
                "text_color": "semi_dim",
                "bar_alpha": 0.5,
            },
        },
        "forge_item": {
            "focused": {
                "text_color": "hilite",
                "count_color": "hilite",
                "cost_color": "hilite",
                "bar_sprite": "black_bar",
                "bar_alpha": 1.0,
                "text_alpha": 1.0,
            },
            "unfocused": {
                "text_color": "default_text",
                "count_color": "ice",
                "cost_color": "ice",
                "bar_sprite": None,
                "bar_alpha": 0.0,
                "text_alpha": 0.9,
            },
            "disabled": {
                "text_color": "dim",
                "count_color": "dim",
                "cost_color": "dim",
                "bar_sprite": None,
                "bar_alpha": 0.0,
                "text_alpha": 0.4,
            },
        },
    }

    atlas, rects = pack_atlas(images, max_width=1024)
    with atomic_output(ASSETS / "menus.png") as tmp:
        atlas.save(tmp, optimize=True)

    payload = {
        "format": FORMAT_TAG,
        "authored": {
            "width": AUTHORED_SIZE[0],
            "height": AUTHORED_SIZE[1],
            "aspect_scale_16x9": [round(float(shared["16x9"][0]), 4), round(float(shared["16x9"][1]), 4)],
            "aspect_scale_4x3": [round(float(shared["4x3"][0]), 4), round(float(shared["4x3"][1]), 4)],
            "blur": [round(float(shared["horizontal blur factor"]), 4), round(float(shared["vertical blur factor"]), 4)],
            "nav_ms": {
                "tab_delay": int(shared["navigation tab delay msec"]),
                "fast_wait": int(shared["navigation tab fast wait msec"]),
                "fast_delay": int(shared["navigation tab fast delay msec"]),
            },
        },
        "colors": colors,
        "states": states,
        "gametype_sprites": gametype_sprites,
        "rects": rects,
        "sprites": sprites_meta,
        "strings": strings,
        "skins": skins_out,
        "screens": screens_out,
        "animations": animations_out,
        "provenance": {
            "shared_globals": trace_sources["shared_globals"],
            "screens": sorted(trace_sources["screens"]),
            "groups": sorted(trace_sources["groups"]),
            "lists": sorted(trace_sources["lists"]),
            "skins": sorted(sk["source"] for sk in skins_out.values()),
            "button_keys": sorted(trace_sources["button_keys"]),
            "datasources": sorted(trace_sources["datasources"]),
            "string_lists": sorted(string_lists.values()),
            "bitmaps": sorted({m["source"] for m in sprites_meta.values()}),
            "animation_collections": sorted(trace_sources["animation_collections"]),
            "animations": sorted(trace_sources["animations"]),
            "animation_components": sorted(trace_sources["animation_components"]),
            "animation_components_source": anim_comp_source,
            "gaps": [
                *(
                    [
                        (
                            "stage_detail.py:33 staged .gui_widget_animation* (wacd/wgan) without component track tags "
                            "(.gui_widget_{color,position,scale,rotation,texture_coordinate,sprite}_animation_definition); "
                            "extract_menus.py resolves staged work/stage/tags first and falls back to read-only H3EK.7z extraction."
                        )
                    ]
                    if anim_comp_source != "staged"
                    else []
                ),
                "Per-map custom preview images (c_gui_custom_bitmap_widget) are not staged; nightmap_background_ui (463x152) is packed as fallback for the map_clip region.",
                "Roster emblem/skill/exp/voice sprite sheets (emblems, lvl_sm_ui, exp_med_ui, ringspeak_ui) are omitted from the compact atlas to keep menus.png small.",
            ],
        },
    }
    compact(ASSETS / "menus.json", payload)
    (ASSETS / "menus.deflate").write_bytes(zlib.compress((ASSETS / "menus.json").read_bytes(), 9))
    png_kb = (ASSETS / "menus.png").stat().st_size / 1024
    json_kb = (ASSETS / "menus.json").stat().st_size / 1024
    print(
        f"{len(screens_out)} screens, {len(skins_out)} skins, {len(images)} sprites, "
        f"{len(animations_out['collections'])} anim collections, {len(animations_out['clips'])} clips "
        f"(components={anim_comp_source}), atlas {atlas.size}, menus.png {png_kb:.1f} KB, menus.json {json_kb:.1f} KB"
    )


if __name__ == "__main__":
    export()
