"""Extract Halo 3 armor customization preview pose, camera, widget, lighting, and backdrop data.

Reads local H3EK tags and HaloScript (`player_model.gui_model_widget_definition`,
`ui_shared_globals.user_interface_shared_globals_definition`, `mainmenu.scenario`,
`mainmenu.scenario_hs_source_file`, `appearance.light`, `appearance_fill.light`,
`menu.camera_fx_settings`, `matte_appearance.bitmap`, `mp_masterchief.{biped,render_model}`,
`assault_rifle.render_model`, `masterchief.model_animation_graph`) and emits:
  - web/assets/preview_pose.bin  (zlib-compressed 21-bone H3A2 clip `ui:rifle:idle:var1`)
  - web/assets/preview_pose.json (H3A2 metadata + source-derived camera, rotation, lighting, placement)
"""

import base64
import math
import re
import struct
import subprocess
import zlib

import numpy as np
from animation_graph import FPS, Graph, decode, metadata, quantize, resource
from blam import BASE, Tag, compact
from extract_models import BONES
from stage import ARCHIVE, ASSETS, EXE, ROOT, atomic_write

SCRATCH = ROOT / "preview_pose"
SCRATCH_STAGE = SCRATCH / "stage"
SCRATCH_TAGS = SCRATCH_STAGE / "tags"

MAINMENU_MEMBERS = (
    r"tags\levels\ui\mainmenu\mainmenu.scenario",
    r"tags\levels\ui\mainmenu\scripts\mainmenu.scenario_hs_source_file",
    r"tags\levels\ui\mainmenu\sky\menu.camera_fx_settings",
    r"tags\levels\ui\mainmenu\objects\matte_appearance\bitmaps\matte_appearance.bitmap",
)

FRAME = np.dtype([("pelvis", "<3f"), ("rotation", "<i2", (BONES, 4))])
PLAYER_MODEL_TAG = "ui/halox/start_menu/common/player_model.gui_model_widget_definition"
UI_SHARED_TAG = "ui/ui_shared_globals.user_interface_shared_globals_definition"
MP_CHIEF_BIPED = "objects/characters/masterchief/mp_masterchief/mp_masterchief.biped"
MP_CHIEF_RM = "objects/characters/masterchief/mp_masterchief/mp_masterchief.render_model"
MC_GRAPH = "objects/characters/masterchief/masterchief.model_animation_graph"
AR_RM = "objects/weapons/rifle/assault_rifle/assault_rifle.render_model"
KEY_LIGHT_TAG = "levels/ui/mainmenu/lights/appearance.light"
FILL_LIGHT_TAG = "levels/ui/mainmenu/lights/appearance_fill.light"

# source/geometry/geometry_sampling.cpp:1459 c_geometry_sampler::m_default_lightprobe_sample
# Order-3 SH (9 coefficients per channel) used when scenario has no lightmap and cluster has no sky.
DEFAULT_LIGHTPROBE_SH = {
    "normal": [0.0, 0.0, -1.0],
    "red": [1.89376, -1.44314, 0.19557, 0.51599, -0.30808, -0.04173, -0.46665, 0.29195, 0.10501],
    "green": [2.13512, -1.79217, 0.15439, 0.51479, -0.27409, 0.07048, -0.62705, 0.25751, -0.01816],
    "blue": [2.25851, -2.07371, 0.05633, 0.44103, -0.19508, 0.23114, -0.76420, 0.18839, -0.22193],
}


def ensure_mainmenu_tags():
    """Extract only the needed mainmenu tags into isolated work/preview_pose/stage."""
    missing = [m for m in MAINMENU_MEMBERS if not (SCRATCH_STAGE / m).is_file()]
    if not missing:
        return
    SCRATCH_STAGE.mkdir(parents=True, exist_ok=True)
    sel = SCRATCH / "mainmenu_extract.txt"
    sel.write_text("\n".join(MAINMENU_MEMBERS), encoding="utf8")
    subprocess.run(
        [
            str(EXE),
            "x",
            str(ARCHIVE),
            "@" + str(sel.resolve()),
            "-o" + str(SCRATCH_STAGE.resolve()),
            "-aoa",
            "-bsp0",
        ],
        check=True,
    )
    for m in MAINMENU_MEMBERS:
        assert (SCRATCH_STAGE / m).is_file(), f"Missing extracted tag: {m}"


def resolve_tag(rel):
    p = BASE / rel
    if p.is_file():
        return p
    p2 = SCRATCH_TAGS / rel
    if p2.is_file():
        return p2
    raise FileNotFoundError(f"Required H3EK tag not found in staged or scratch tags: {rel}")


def decode_function_blob(data):
    """Decode s_function_definition_internal (source/math/function_definition_types.h)."""
    b = bytes(data)
    ftype, flags, const_or_cc = struct.unpack_from("<BBB", b, 0)
    lower, upper = struct.unpack_from("<ff", b, 4)
    colors = struct.unpack_from("<4I", b, 4)
    excl_lo, excl_hi = struct.unpack_from("<ff", b, 20)
    compact_sz = struct.unpack_from("<i", b, 28)[0]
    info = {
        "type": int(ftype),
        "flags": int(flags),
        "constant_or_color_count": int(const_or_cc),
        "lower": float(lower),
        "upper": float(upper),
        "excluded_lower": float(excl_lo),
        "excluded_upper": float(excl_hi),
        "compact_data_size": int(compact_sz),
        "raw_base64": base64.b64encode(b).decode("ascii"),
    }
    if ftype == 1 and const_or_cc > 0:
        c0 = colors[0]
        info["color_rgb"] = [
            round(((c0 >> 16) & 0xFF) / 255.0, 6),
            round(((c0 >> 8) & 0xFF) / 255.0, 6),
            round((c0 & 0xFF) / 255.0, 6),
        ]
    elif ftype == 8:
        part_count = struct.unpack_from("<i", b, 32)[0]
        parts = []
        off = 36
        for _ in range(part_count):
            ptype = b[off]
            dmax = struct.unpack_from("<f", b, off + 4)[0]
            if ptype == 4:
                slope, intercept = struct.unpack_from("<ff", b, off + 8)
                parts.append(
                    {"type": 4, "domain_max": float(dmax), "slope": float(slope), "offset": float(intercept)}
                )
                off += 16
            elif ptype == 7:
                coeffs = list(struct.unpack_from("<4f", b, off + 8))
                parts.append({"type": 7, "domain_max": float(dmax), "coefficients": coeffs})
                off += 24
            else:
                raise ValueError(f"Unsupported multi-part function subtype {ptype}")
        info["parts"] = parts
    return info


def quat_to_mat3(q):
    x, y, z, w = q / np.linalg.norm(q)
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - w * z), 2.0 * (x * z + w * y)],
            [2.0 * (x * y + w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - w * x)],
            [2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=float,
    )


def halo_rotation_from_angles(yaw, pitch, roll):
    """source/math/matrix_math.cpp:412 matrix4x3_rotation_from_angles(yaw, pitch, roll)."""
    cz, sz = math.cos(roll), math.sin(roll)
    cy, sy = math.cos(pitch), math.sin(pitch)
    cx, sx = math.cos(yaw), math.sin(yaw)
    return np.array(
        [
            [cy * cx, -sz * sy * cx + cz * sx, cz * sy * cx + sz * sx],
            [-cy * sx, sz * sy * sx + cz * cx, -cz * sy * sx + sz * cx],
            [-sy, -sz * cy, cz * cy],
        ],
        dtype=float,
    )


def parse_mainmenu_hs(hs_tag):
    """Extract appearance character setup directives from mainmenu.hsc."""
    text = bytes(hs_tag["source"]).decode("utf8", "replace")
    aspect_m = re.search(r"\(texture_camera_set_aspect_ratio\s+([0-9.+-]+)\)", text)
    attach_m = re.search(r'\(objects_attach\s+chief\s+"([^"]+)"\s+(\S+)\s+"([^"]*)"\)', text)
    anim_m = re.search(
        r'\(custom_animation_loop\s+chief\s+(\S+)\s+"([^"]+)"\s+(TRUE|FALSE)\)',
        text,
    )
    dyn_m = re.search(r"\(texture_camera_enable_dynamic_lights\s+(\d+)\)", text)
    assert aspect_m and attach_m and anim_m and dyn_m, "Missing expected appearance directives in mainmenu.hsc"
    return {
        "texture_camera_aspect_ratio": float(aspect_m.group(1)),
        "attach_parent_marker": attach_m.group(1),
        "attach_weapon_object_name": attach_m.group(2),
        "attach_child_marker": attach_m.group(3),
        "animation_graph_path": anim_m.group(1),
        "animation_name": anim_m.group(2),
        "animation_interpolate": anim_m.group(3) == "TRUE",
        "dynamic_lights_enabled": int(dyn_m.group(1)) != 0,
    }


def extract_animation_clip(anim_name, bounding_offset):
    """Extract 21-bone H3A2 clip and verify right-hand/left-hand Assault Rifle grip."""
    g = Graph(resolve_tag(MC_GRAPH))
    rm = Tag(resolve_tag(MP_CHIEF_RM)).parse()
    ar_rm = Tag(resolve_tag(AR_RM)).parse()
    assert g.names == [n["name"] for n in rm["nodes"]]
    assert g.parents == [n["parent node"] for n in rm["nodes"]]

    clip = next(c for c in g.clips if c["name"] == anim_name)
    member = resource(g.tag, g.graph, clip)
    (static, fixed), (animated, raw) = decode(member)
    assert static[1] in (0x180000, 0x180001) and animated[1] in (0, 1)
    assert not (static[2] or animated[2])

    row = metadata(clip, 8, True)
    frames = np.empty(row["frames"], FRAME)
    rotations = np.repeat(
        np.array([n["default rotation"] for n in g.defaults[:BONES]])[:, None, :],
        len(frames),
        axis=1,
    )
    frames["pelvis"] = g.defaults[0]["default translation"]
    for masks, (q, p, _) in ((static, fixed), (animated, raw)):
        indices = [i for i in range(BONES) if masks[0] & (1 << i)]
        rotations[indices] = q[: len(indices)]
        if masks[1] & 1:
            frames["pelvis"] = p[0]
    frames["rotation"] = quantize(rotations).transpose(1, 0, 2)
    row["hand_translations"] = fixed[1][-2:, 0].tolist()
    mask_21 = (1 << BONES) - 1
    for i, channel in enumerate(("rot", "trans")):
        row["static_" + channel + "_mask"] = static[i] & mask_21
        row["animated_" + channel + "_mask"] = animated[i] & mask_21
        row[channel + "_mask"] = (
            animated[i] | (static[i] if row["animation_type"] == 0 else 0)
        ) & mask_21

    # Hand markers on mp_masterchief.render_model.
    def one_marker(group):
        (m,) = group["markers"]
        return {"node": int(m["node index"]), "pos": list(m["translation"]), "quat": list(m["rotation"])}

    hand_markers = {
        m["name"]: one_marker(m)
        for m in rm["marker groups"]
        if m["name"] in ("left_hand", "right_hand")
    }
    # objects_attach chief "right_hand" appearance_ar "" has empty child marker -> weapon origin aligns directly.
    weapon_markers = {
        "assault_rifle": {
            "source": None,
            "inverse": {"pos": [0.0, 0.0, 0.0], "quat": [0.0, 0.0, 0.0, 1.0]},
        }
    }

    # Verify two-handed grip distance and pelvis-transformed bounding_center across all frames.
    nodes = rm["nodes"][:BONES]
    rh = hand_markers["right_hand"]
    lh = hand_markers["left_hand"]
    m_rh = np.eye(4)
    m_rh[:3, :3] = quat_to_mat3(np.array(rh["quat"]))
    m_rh[:3, 3] = rh["pos"]
    m_lh = np.eye(4)
    m_lh[:3, :3] = quat_to_mat3(np.array(lh["quat"]))
    m_lh[:3, 3] = lh["pos"]
    ar_lh = next(m["markers"][0] for m in ar_rm["marker groups"] if m["name"] == "left_hand")
    ar_lh_local = np.array([*ar_lh["translation"], 1.0])
    bo_vec = np.array([*bounding_offset, 1.0])

    grip_errors = []
    centers = []
    for f in range(row["frames"]):
        anim_w = []
        for i, n in enumerate(nodes):
            m = np.eye(4)
            m[:3, :3] = quat_to_mat3(rotations[i, f])
            if i == 0:
                m[:3, 3] = frames["pelvis"][f]
            elif i == 19:
                m[:3, 3] = row["hand_translations"][0]
            elif i == 20:
                m[:3, 3] = row["hand_translations"][1]
            else:
                m[:3, 3] = n["default translation"]
            par = n["parent node"]
            anim_w.append(anim_w[par] @ m if par >= 0 else m)
        rh_w = anim_w[rh["node"]] @ m_rh
        lh_w = anim_w[lh["node"]] @ m_lh
        ar_lh_w = (rh_w @ ar_lh_local)[:3]
        grip_errors.append(float(np.linalg.norm(ar_lh_w - lh_w[:3, 3])))
        centers.append((anim_w[0] @ bo_vec)[:3])

    centers = np.array(centers)
    data = bytearray(8)
    data.extend(frames.tobytes())
    struct.pack_into("<4sHH", data, 0, b"H3A2", BONES, 1)

    return (
        zlib.compress(bytes(data), 9),
        {
            "source": MC_GRAPH,
            "fps": FPS,
            "frame_bytes": int(FRAME.itemsize),
            "bones": g.names[:BONES],
            "parents": g.parents[:BONES],
            "l_hand": 19,
            "r_hand": 20,
            "hand_markers": hand_markers,
            "weapon_markers": weapon_markers,
            "clips": {anim_name: row},
        },
        {
            "frame0_bounding_center": [round(float(x), 6) for x in centers[0]],
            "bounding_center_min": [round(float(x), 6) for x in centers.min(axis=0)],
            "bounding_center_max": [round(float(x), 6) for x in centers.max(axis=0)],
            "ar_left_hand_grip_error_min_wu": round(min(grip_errors), 6),
            "ar_left_hand_grip_error_max_wu": round(max(grip_errors), 6),
        },
    )


def extract_simple_light(lv, light_tag_path, chief_pos):
    """Extract scenario light volume + .light tag matching light_new_from_scenario & render_lights.cpp."""
    ld = Tag(resolve_tag(light_tag_path)).parse()
    color_fn = decode_function_blob(ld["color"]["Mapping"]["data"])
    intensity_fn = decode_function_blob(ld["intensity"]["Mapping"]["data"])
    color_rgb = color_fn["color_rgb"]
    intensity_val = intensity_fn["lower"]
    world_pos = np.array(lv["object data"]["position"], dtype=float)
    world_tgt = np.array(lv["light data"]["target point"], dtype=float)
    yaw, pitch, roll = lv["object data"]["rotation"]
    rot_m = halo_rotation_from_angles(yaw, pitch, roll)
    # source/objects/lights.cpp:877: light->forward = matrix.rotation.up (row 2)
    forward = rot_m[2]
    tgt_dir = world_tgt - world_pos
    tgt_norm = float(np.linalg.norm(tgt_dir))
    if tgt_norm > 1e-6:
        tgt_dir = tgt_dir / tgt_norm
        if ld["type"] != 0 and float(np.dot(tgt_dir, forward)) >= 0.5:
            forward = tgt_dir
    forward = forward / (float(np.linalg.norm(forward)) or 1.0)
    rel_pos = world_pos - chief_pos
    rel_tgt = world_tgt - chief_pos
    ltype = int(ld["type"])
    max_dist = float(ld["maximum distance"])
    fov_deg = float(ld["frustum field of view"])
    fov_rad = math.radians(fov_deg) if ltype != 0 else 0.0
    dist_diff = float(ld["distance diffusion"])
    ang_smooth = float(ld["angular smoothness"])
    # source/render/render_lights.cpp:234-237: sphere lights override diffuse to 1.0
    pct_sph = 1.0 if ltype == 0 else float(ld["percent spherical"])
    # Effective color = color_rgb * intensity_val (objects/lights.cpp:1051)
    effective_rgb = [round(c * intensity_val, 6) for c in color_rgb]
    return {
        "tag": light_tag_path,
        "type": ltype,
        "type_name": "sphere" if ltype == 0 else "frustum",
        "flags": int(ld["flags"]),
        "world_position": [round(float(x), 6) for x in world_pos],
        "chief_relative_position": [round(float(x), 6) for x in rel_pos],
        "world_target": [round(float(x), 6) for x in world_tgt],
        "chief_relative_target": [round(float(x), 6) for x in rel_tgt],
        "rotation_euler": [round(float(x), 6) for x in (yaw, pitch, roll)],
        "direction": [round(float(x), 6) for x in forward],
        "color_rgb": color_rgb,
        "intensity": round(float(intensity_val), 6),
        "effective_color_rgb": effective_rgb,
        "maximum_distance": round(max_dist, 6),
        "frustum_fov_deg": round(fov_deg, 6),
        "frustum_fov_rad": round(fov_rad, 6),
        "distance_diffusion": round(dist_diff, 6),
        "angular_smoothness": round(ang_smooth, 6),
        "percent_spherical": round(pct_sph, 6),
        "cutoff_distance": round(float(lv["light data"]["cutoff distance"]), 6),
        "falloff_distance": round(float(lv["light data"]["falloff distance"]), 6),
    }


def extract_backdrop(sc, chief_pos):
    """Extract matte_appearance scenery placement and bitmap gradient."""
    matte_idx = next(
        i
        for i, p in enumerate(sc["scenery palette"])
        if p["name"]["path"].endswith("matte_appearance")
    )
    # Pick the matte_appearance instance closest to chief.
    candidates = [s for s in sc["scenery"] if s["type"] == matte_idx]
    nearest = min(
        candidates,
        key=lambda s: float(np.linalg.norm(np.array(s["object data"]["position"]) - chief_pos)),
    )
    world_pos = np.array(nearest["object data"]["position"], dtype=float)
    bm = Tag(resolve_tag("levels/ui/mainmenu/objects/matte_appearance/bitmaps/matte_appearance.bitmap")).parse()
    b0 = bm["bitmaps"][0]
    w, h = int(b0["width"]), int(b0["height"])
    arr = np.frombuffer(bm["processed pixel data"][: w * h * 4], dtype=np.uint8).reshape(h, w, 4)
    rgb = arr[:, :, [2, 1, 0]] / 255.0
    return {
        "scenery_tag": "levels\\ui\\mainmenu\\objects\\matte_appearance\\matte_appearance.scenery",
        "bitmap_tag": "levels\\ui\\mainmenu\\objects\\matte_appearance\\bitmaps\\matte_appearance.bitmap",
        "world_position": [round(float(x), 6) for x in world_pos],
        "chief_relative_position": [round(float(x), 6) for x in (world_pos - chief_pos)],
        "rotation_euler": [round(float(x), 6) for x in nearest["object data"]["rotation"]],
        "gradient_srgb": {
            "top": [round(float(x), 6) for x in rgb[:16].mean(axis=(0, 1))],
            "mid": [round(float(x), 6) for x in rgb[h // 2 - 8 : h // 2 + 8].mean(axis=(0, 1))],
            "bottom": [round(float(x), 6) for x in rgb[-16:].mean(axis=(0, 1))],
            "mean": [round(float(x), 6) for x in rgb.mean(axis=(0, 1))],
        },
    }


def main():
    ensure_mainmenu_tags()

    ui_shared = Tag(resolve_tag(UI_SHARED_TAG)).parse()
    pm = Tag(resolve_tag(PLAYER_MODEL_TAG)).parse()
    sc = Tag(resolve_tag("levels/ui/mainmenu/mainmenu.scenario")).parse()
    hs_tag = Tag(resolve_tag("levels/ui/mainmenu/scripts/mainmenu.scenario_hs_source_file")).parse()
    cfx = Tag(resolve_tag("levels/ui/mainmenu/sky/menu.camera_fx_settings")).parse()
    biped = Tag(resolve_tag(MP_CHIEF_BIPED)).parse()

    hs_info = parse_mainmenu_hs(hs_tag)
    names = [n["name"] for n in sc["object names"]]
    chief_name = ui_shared["mc biped name"]
    assert chief_name == "chief", f"Unexpected mc biped name: {chief_name}"

    chief_obj = next(b for b in sc["bipeds"] if names[b["name"]] == chief_name)
    chief_biped_tag = sc["biped palette"][chief_obj["type"]]["name"]["path"] + ".biped"
    chief_pos = np.array(chief_obj["object data"]["position"], dtype=float)
    chief_rot = list(chief_obj["object data"]["rotation"])

    ar_obj = next(
        w for w in sc["weapons"] if names[w["name"]] == hs_info["attach_weapon_object_name"]
    )
    ar_weapon_tag = sc["weapon palette"][ar_obj["type"]]["name"]["path"] + ".weapon"

    obj_def = biped["unit"]["object"]
    bounding_offset = [round(float(x), 6) for x in obj_def["bounding offset"]]
    bounding_radius = round(float(obj_def["bounding radius"]), 6)

    bin_bytes, anim_meta, pose_metrics = extract_animation_clip(
        hs_info["animation_name"], bounding_offset
    )

    # Extract camera elements from player_model.gui_model_widget_definition.
    # Halo 3 rectangle2d order: (y0=top, x0=left, y1=bottom, x1=right).
    top, left, bottom, right = [int(x) for x in pm["bounds 720p"]]
    elements = []
    # source/interface/gui_screens/game_browser/gui_game_browser_search_criteria.cpp:
    # player_model_choice 0 -> key 197 (masterchief), 1 -> key 198 (dervish).
    element_keys = (197, 198)
    for idx, cs in enumerate(pm["camera settings"]):
        lower = float(cs["initial radial offset"])
        upper = float(cs["final radial offset"])
        h_lower = float(cs["initial vertical offset"])
        h_upper = float(cs["final vertical offset"])
        fov_deg = float(cs["fov"])
        elements.append(
            {
                "name": cs["name"],
                "model_choice": idx,
                "identifier": element_keys[idx] if idx < len(element_keys) else idx,
                "fov_deg": fov_deg,
                "fov_rad": round(fov_deg * 0.017453292, 9),
                "distance_lower": lower,
                "distance_upper": upper,
                "distance_span": round(upper - lower, 6),
                "zoom_scale": float(cs["camera radial step size"]),
                "height_lower": h_lower,
                "height_upper": h_upper,
                "height_span": round(h_upper - h_lower, 6),
                "height_scale": float(cs["camera vertical step size"]),
                "rotation_scale": float(cs["camera rotational step"]),
                "distance_function": decode_function_blob(
                    cs["radial transition fxn"][0]["custom function"]["data"]
                ),
                "height_function": decode_function_blob(
                    cs["vertical transition fxn"][0]["custom function"]["data"]
                ),
            }
        )

    # Find the appearance key and fill lights closest to chief.
    lv_palette = [p["name"]["path"] for p in sc["light volumes palette"]]
    chief_lights = []
    for lv in sc["light volumes"]:
        lpath = lv_palette[lv["type"]]
        if lpath not in (r"levels\ui\mainmenu\lights\appearance", r"levels\ui\mainmenu\lights\appearance_fill"):
            continue
        dist = float(np.linalg.norm(np.array(lv["object data"]["position"]) - chief_pos))
        if dist < 3.0:
            chief_lights.append(extract_simple_light(lv, lpath.replace("\\", "/") + ".light", chief_pos))
    chief_lights.sort(key=lambda r: 0 if r["type"] == 1 else 1)
    assert len(chief_lights) == 2, f"Expected 2 appearance lights near chief, got {len(chief_lights)}"

    # Derive a renderer-friendly directional + ambient summary directly from the key light and SH probe.
    key_light = chief_lights[0]
    fill_light = chief_lights[1]
    # Light-to-surface vector is -direction (points from chief toward the key spotlight).
    key_to_light = [-x for x in key_light["direction"]]
    sh_c0 = 0.28209479177387814
    sh_c1 = 0.4886025119029199
    amb_sky = [
        round(max(0.0, DEFAULT_LIGHTPROBE_SH[ch][0] * sh_c0 + DEFAULT_LIGHTPROBE_SH[ch][2] * sh_c1) * 0.25, 6)
        for ch in ("red", "green", "blue")
    ]
    amb_ground = [
        round(max(0.0, DEFAULT_LIGHTPROBE_SH[ch][0] * sh_c0 - DEFAULT_LIGHTPROBE_SH[ch][2] * sh_c1) * 0.25, 6)
        for ch in ("red", "green", "blue")
    ]

    payload = {
        "schema_version": 1,
        "binary": "preview_pose.bin",
        "sources": {
            "widget_cpp": "source/interface/c_gui_model_widget.cpp",
            "screen_input_cpp": "source/interface/c_gui_screen_widget.cpp",
            "texture_camera_cpp": "source/render/render_texture_camera_view.cpp",
            "bitmap_crop_cpp": "source/interface/c_gui_bitmap_widget.cpp",
            "utilities_cpp": "source/interface/user_interface_utilities.cpp",
            "lights_cpp": "source/render/render_lights.cpp",
            "widget_tag": PLAYER_MODEL_TAG,
            "ui_shared_tag": UI_SHARED_TAG,
            "scenario_tag": "levels/ui/mainmenu/mainmenu.scenario",
            "hs_script_tag": "levels/ui/mainmenu/scripts/mainmenu.scenario_hs_source_file",
            "key_light_tag": KEY_LIGHT_TAG,
            "fill_light_tag": FILL_LIGHT_TAG,
        },
        # H3A2 fields at top-level so parseSpartanAnims(binBuf, meta) works directly.
        **anim_meta,
        "model": {
            "biped_object_name": chief_name,
            "elite_object_name": ui_shared["elite biped name"],
            "biped_tag": chief_biped_tag,
            "weapon_object_name": hs_info["attach_weapon_object_name"],
            "weapon_model_key": "assault_rifle",
            "weapon_tag": ar_weapon_tag,
            "weapon_attach_parent_marker": hs_info["attach_parent_marker"],
            "weapon_attach_child_marker": hs_info["attach_child_marker"],
            "animation_name": hs_info["animation_name"],
            "animation_loop": True,
            "animation_interpolate": hs_info["animation_interpolate"],
            "scenario_position": [round(float(x), 6) for x in chief_pos],
            "scenario_rotation_euler": [round(float(x), 6) for x in chief_rot],
            "bounding_offset": bounding_offset,
            "bounding_radius": bounding_radius,
            "pose_metrics": pose_metrics,
        },
        "widget": {
            "name": pm["name"],
            "bounds_720p": {
                "top": top,
                "left": left,
                "bottom": bottom,
                "right": right,
                "width": right - left,
                "height": bottom - top,
                "aspect": round((right - left) / (bottom - top), 6),
            },
            "texture_camera": {
                "aspect_ratio": hs_info["texture_camera_aspect_ratio"],
                "width": 384,
                "height": 384,
                "near_clip": 0.001,
                "dynamic_lights_enabled": hs_info["dynamic_lights_enabled"],
            },
            "defaults": {
                "model_choice": 0,
                "yaw_deg": 0.0,
                "zoom": 0.0,
            },
            "input_rules": {
                "console_hz": 60.0,
                "dpad_yaw_step_deg": 1.0,
                "dpad_zoom_factor": 1.0,
                "yaw_wrap_min_deg": 0.0,
                "yaw_wrap_max_deg": 360.0,
            },
            "elements": elements,
        },
        "lighting": {
            "dynamic_lights_enabled": hs_info["dynamic_lights_enabled"],
            "lights": chief_lights,
            "fallback_lightprobe_sh": DEFAULT_LIGHTPROBE_SH,
            "camera_fx": {
                "exposure_ev": float(cfx["exposure"]["exposure"]),
                "texture_camera_exposure": 1.0,
                "texture_camera_exposure_multiplier": 1.0,
                "bloom_point": float(cfx["bloom_point"]["bloom point"]),
                "bloom_inherent": float(cfx["bloom_inherent"]["inherent bloom"]),
                "bloom_intensity": float(cfx["bloom_intensity"]["bloom intensity"]),
            },
            "summary": {
                "key_to_light_dir": [round(float(x), 6) for x in key_to_light],
                "key_color_rgb": key_light["color_rgb"],
                "key_intensity": key_light["intensity"],
                "fill_position": fill_light["chief_relative_position"],
                "fill_color_rgb": fill_light["color_rgb"],
                "fill_intensity": fill_light["intensity"],
                "ambient_sky_rgb": amb_sky,
                "ambient_ground_rgb": amb_ground,
            },
        },
        "backdrop": extract_backdrop(sc, chief_pos),
    }

    atomic_write(ASSETS / "preview_pose.bin", bin_bytes)
    compact(ASSETS / "preview_pose.json", payload)
    print(
        f"Wrote preview_pose.bin ({len(bin_bytes)} B) & preview_pose.json: "
        f"clip={hs_info['animation_name']} ({anim_meta['clips'][hs_info['animation_name']]['frames']}f), "
        f"fov={elements[0]['fov_deg']}deg, dist=[{elements[0]['distance_lower']},{elements[0]['distance_upper']}], "
        f"grip_err={pose_metrics['ar_left_hand_grip_error_max_wu']:.5f} WU"
    )


if __name__ == "__main__":
    main()
