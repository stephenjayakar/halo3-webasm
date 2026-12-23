"""Export 21-bone seated Spartan animation clips, layers and seat marker frames."""

import json
import struct
import zlib

import numpy as np
from animation_graph import FPS, Graph, blend_screen_entry, metadata
from blam import BASE, Tag, compact
from extract_animations import FRAME, GRAPH, pose
from extract_animations import marker as render_marker
from extract_models import BONES
from extract_physics import quaternion
from extract_vehicles import marker as vehicle_marker
from stage import ASSETS, atomic_write

PLAYER_INVALID_FLAG = 1 << 16  # units/units.cpp unit_can_enter_seat
BOARDING_FLAG = 0x800
OVERLAY_LABELS = (
    "aim_still_up",
    "look",
    "acc_front_back",
    "acc_left_right",
    "acc_up_down",
    "fire_1",
)
WEAPON_CLASSES = (
    "any",
    "unarmed",
    "rifle",
    "pistol",
    "dual",
    "sword",
    "hammer",
    "missile",
    "support",
    "ball",
    "flag",
)


def collect_vehicle_seats(rigs, path, out, attach=None, component=0):
    # objects/objects.cpp object_attach_to_marker & object_compute_node_matrices_non_recursive
    entry = rigs[path]
    unit = Tag(BASE / (path + ".vehicle")).parse()["unit"]
    if attach is None:
        attach = np.eye(4)
    for s in unit["seats"]:
        flags = s["flags"]
        if flags & BOARDING_FLAG:
            continue
        m_row = entry["markers"][s["marker name"]][0]
        local_mat = vehicle_marker(entry, m_row)
        root_mat = attach @ local_mat
        node_idx = int(m_row["node"])
        acc = s.get("acceleration", {})
        acc_range = acc.get("acceleration range", (0.0, 0.0, 0.0))
        out.append(
            {
                "index": len(out),
                "label": s["label"],
                "marker": s["marker name"],
                "component": component,
                "component_path": path,
                "node": node_idx,
                "node_name": entry["node_names"][node_idx] if node_idx >= 0 else None,
                "pos": [round(float(x), 6) for x in root_mat[:3, 3]],
                "quat": [round(float(x), 6) for x in quaternion(root_mat[:3, :3])],
                "local_pos": [round(float(x), 6) for x in local_mat[:3, 3]],
                "local_quat": [
                    round(float(x), 6) for x in quaternion(local_mat[:3, :3])
                ],
                "node_local_pos": [round(float(x), 6) for x in m_row["translation"]],
                "node_local_quat": [round(float(x), 6) for x in m_row["rotation"]],
                "flags": int(flags),
                "driver": bool(flags & 4),
                "gunner": bool(flags & 8),
                "player_valid": not bool(flags & PLAYER_INVALID_FLAG),
                "yaw_min": round(float(s.get("yaw minimum", 0.0)), 6),
                "yaw_max": round(float(s.get("yaw maximum", 0.0)), 6),
                "accel_range": [round(float(x), 4) for x in acc_range],
            }
        )
    for index, mount in enumerate(entry["attachments"]):
        if not mount.get("child_vehicle"):
            continue
        child = rigs[mount["child_vehicle"]]
        parent_bind = vehicle_marker(entry, entry["markers"][mount["parent_marker"]][0])
        child_bind = (
            vehicle_marker(child, child["markers"][mount["child_marker"]][0])
            if mount["child_marker"]
            else np.eye(4)
        )
        collect_vehicle_seats(
            rigs,
            mount["child_vehicle"],
            out,
            attach @ parent_bind @ np.linalg.inv(child_bind),
            index + 1,
        )


def mode_table(g, seat_labels):
    modes_by_label = {m["label"]: m for m in g.graph["content"]["modes"]}
    screens = g.graph["definitions"]["blend screens"]
    used_screens = {}
    selected = {}
    modes = {}

    def register(clip, loop):
        name = clip["name"]
        if name not in selected:
            selected[name] = (clip, loop)
        return name

    for lbl in sorted(seat_labels):
        m = modes_by_label.get(lbl)
        if not m:
            continue
        wc_map = {}
        for wc in m["weapon class"]:
            wc_lbl = wc["label"]
            if wc_lbl not in WEAPON_CLASSES:
                continue
            wts = {wt["label"]: wt for wt in wc["weapon type"]}
            # support passengers (warthog_p, mongoose_p) author seated clips under wt='bs'
            order = ("any", "bs") if wc_lbl == "support" else ("any",)
            entry = {}
            acc = [None, None, None]
            for wt_lbl in order:
                wt = wts.get(wt_lbl)
                if not wt:
                    continue
                if "idle" not in entry:
                    for act in wt["actions"]:
                        ref = act["animation"]
                        if (
                            act["label"] == "idle"
                            and ref["animation"] >= 0
                            and ref["graph index"] == -1
                        ):
                            entry["idle"] = register(g.clips[ref["animation"]], True)
                            break
                for ovl in wt["overlays"]:
                    ovl_lbl = ovl["label"]
                    if ovl_lbl not in OVERLAY_LABELS:
                        continue
                    ref = ovl["animation"]
                    if ref["animation"] < 0 or ref["graph index"] != -1:
                        continue
                    clip = g.clips[ref["animation"]]
                    if ovl_lbl in ("aim_still_up", "look"):
                        key = "aim" if ovl_lbl == "aim_still_up" else "look"
                        if key in entry:
                            continue
                        bs_idx = clip["blend screen"]
                        if bs_idx < 0:
                            continue
                        bs = blend_screen_entry(screens[bs_idx])
                        grid_frames = (bs["left_frames"] + bs["right_frames"] + 1) * (
                            bs["up_frames"] + bs["down_frames"] + 1
                        )
                        if grid_frames != clip["frame count"]:
                            continue
                        bs_label = screens[bs_idx]["label"] or f"screen_{bs_idx}"
                        used_screens[bs_label] = bs
                        entry[key] = register(clip, False)
                    elif ovl_lbl == "acc_front_back" and acc[0] is None:
                        acc[0] = register(clip, False)
                    elif ovl_lbl == "acc_left_right" and acc[1] is None:
                        acc[1] = register(clip, False)
                    elif ovl_lbl == "acc_up_down" and acc[2] is None:
                        acc[2] = register(clip, False)
                    elif ovl_lbl == "fire_1" and "fire" not in entry:
                        entry["fire"] = register(clip, False)
            if any(acc):
                entry["acc"] = acc
            if entry:
                wc_map[wc_lbl] = entry
        if wc_map:
            modes[lbl] = {"weapon_classes": wc_map}
    return modes, selected, used_screens


def build():
    vehicles_data = json.loads((ASSETS / "vehicles.json").read_bytes())
    rigs = json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]
    models = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]

    g = Graph(GRAPH)
    render = Tag(BASE / models["mp_masterchief"]["source"]).parse()
    assert g.names == [n["name"] for n in render["nodes"]]
    assert g.parents == [n["parent node"] for n in render["nodes"]]
    hands = {
        m["name"]: render_marker(m)
        for m in render["marker groups"]
        if m["name"] in ("left_hand", "right_hand")
    }

    vehicles = {}
    seat_labels = set()
    total_seats = 0
    for v in vehicles_data["classes"]:
        seats = []
        collect_vehicle_seats(rigs, v["path"], seats)
        assert len(seats) == len(v["seats"]), v["id"]
        for s_out, s_ref in zip(seats, v["seats"], strict=True):
            assert s_out["label"] == s_ref["label"], (v["id"], s_out["index"])
            assert np.allclose(s_out["pos"], s_ref["pos"], atol=1e-4), (
                v["id"],
                s_out["index"],
            )
            seat_labels.add(s_out["label"])
        total_seats += len(seats)
        vehicles[v["id"]] = {"path": v["path"], "seats": seats}

    modes, selected, used_screens = mode_table(g, seat_labels)
    screens = g.graph["definitions"]["blend screens"]

    covered_seats = 0
    player_valid_seats = 0
    uncovered_seats = []
    for vid, vrow in vehicles.items():
        for s in vrow["seats"]:
            has_mode = s["label"] in modes
            s["mode"] = s["label"] if has_mode else None
            if s["player_valid"]:
                player_valid_seats += 1
            if has_mode:
                covered_seats += 1
            else:
                uncovered_seats.append(
                    {
                        "vehicle": vid,
                        "seat_index": s["index"],
                        "label": s["label"],
                        "player_valid": s["player_valid"],
                        "reason": (
                            "invalid_for_player_flag_bit16_no_player_mode"
                            if not s["player_valid"]
                            else "missing_mode_in_player_graph"
                        ),
                    }
                )

    clips = {}
    data = bytearray(8)
    for name in sorted(selected):
        clip, loop = selected[name]
        row = metadata(clip, len(data), loop)
        frames = pose(g, clip, row)
        bs_idx = clip["blend screen"]
        if bs_idx >= 0:
            bs_label = screens[bs_idx]["label"] or f"screen_{bs_idx}"
            if bs_label in used_screens:
                row["blend_screen"] = bs_label
        clips[name] = row
        data.extend(frames.tobytes())

    struct.pack_into("<4sHH", data, 0, b"H3A2", BONES, len(clips))
    atomic_write(ASSETS / "seats.bin", zlib.compress(data, 9))

    uncovered_labels = sorted(seat_labels - set(modes))
    compact(
        ASSETS / "seats.json",
        {
            "source": str(GRAPH.relative_to(BASE)),
            "fps": FPS,
            "frame_bytes": FRAME.itemsize,
            "bones": g.names[:BONES],
            "parents": g.parents[:BONES],
            "l_hand": 19,
            "r_hand": 20,
            "hand_markers": hands,
            "blend_screens": used_screens,
            "clips": clips,
            "modes": modes,
            "vehicles": vehicles,
            "coverage": {
                "total_seats": total_seats,
                "player_valid_seats": player_valid_seats,
                "covered_seats": covered_seats,
                "uncovered_seats": len(uncovered_seats),
                "total_labels": len(seat_labels),
                "covered_labels": len(modes),
                "uncovered_labels": uncovered_labels,
                "gaps": uncovered_seats,
            },
        },
    )
    print(
        f"{len(clips)} seat clips ({sum(c['frames'] for c in clips.values())} frames), "
        f"{covered_seats}/{total_seats} seats covered "
        f"({player_valid_seats} player-valid, {len(uncovered_seats)} AI-only)"
    )


if __name__ == "__main__":
    build()
