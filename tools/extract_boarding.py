"""Export 21-bone Spartan boarding, vehicle enter/exit, ejection and hijack clips."""

import json
import math
import struct
import zlib

import numpy as np
from animation_graph import FPS, Graph, blend_screen_entry, metadata, resource
from blam import BASE, Tag, compact
from extract_animations import FRAME, GRAPH, pose
from extract_animations import marker as render_marker
from extract_models import BONES
from extract_physics import quaternion
from extract_seats import (
    BOARDING_FLAG,
    OVERLAY_LABELS,
    PLAYER_INVALID_FLAG,
    WEAPON_CLASSES,
)
from extract_vehicles import marker as vehicle_marker
from extract_vehicles import matrix as vehicle_matrix
from stage import ASSETS, atomic_write

# objects/object_types.cpp::g_unit_entering_state_names
ENTER_STATES = ("enter", "enter_a", "enter_b", "enter_c", "enter_d")
ACTION_LABELS = (
    *ENTER_STATES,
    "exit",
    "exit_and_detach",
    "ejection",
    "board",
    "melee",
    "throw_grenade",
    "detach",
)
BOARDING_MUST_OPEN_TARGET_BIT = 1 << 13  # units/unit_seat_flags.h
BOARDING_REQUIRES_ENEMY_BIT = 1 << 14  # units/units.cpp::unit_can_enter_seat
SEAT_HIDE_INVENTORY_BIT = 1 << 30  # units/unit_seat_flags.h

ENGINE_IDENTIFIERS = {
    "string_ids": {
        "melee": 10,
        "idle": 12,
        "throw_grenade": 34,
        "enter": 84,
        "exit": 85,
        "board": 184,
        "ejection": 185,
        "enter_a": 660,
        "enter_b": 661,
        "enter_c": 662,
        "enter_d": 663,
        "exit_and_detach": 1190,
    },
    "actions": {
        "vehicle_exit": "_action_vehicle_exit",
        "vehicle_exit_and_detach": "_action_vehicle_exit_and_detach",
        "vehicle_ejection": "_action_vehicle_ejection",
        "vehicle_board": "_action_vehicle_board",
        "vehicle_enter": "_action_vehicle_enter",
        "vehicle_exit_immediate": "_action_vehicle_exit_immediate",
    },
    "motor_tasks": {
        "board": 10,
        "ejection": 11,
        "enter": 26,
        "exit": 32,
    },
    "seat_flags": {
        "invisible_bit": 0,
        "driver_bit": 2,
        "gunner_bit": 3,
        "allow_weapons_bit": 5,
        "boarding_seat_bit": 11,
        "boarding_must_open_target_seat_bit": 13,
        "boarding_requires_enemy_bit": 14,
        "invalid_for_player_bit": 16,
        "invalid_for_non_player_bit": 17,
        "hide_inventory_bit": 30,
    },
    "references": {
        "best_entrance": "source/units/units.cpp::unit_get_best_seat_entrance_animation",
        "can_enter_seat": "source/units/units.cpp::unit_can_enter_seat",
        "entry_markers": (
            "source/units/units.cpp::unit_test_seat_entrance_markers"
            " & unit_can_use_seat_entry_marker"
        ),
        "enter_seat_internal": "source/motor/motor_animation.cpp::motor_task_enter_seat_internal",
        "entry_finished": "source/motor/motor_animation.cpp::motor_animation_unit_entry_finished",
        "exit_seat": (
            "source/motor/motor_animation.cpp::motor_animation_try_and_exit_seat"
            " & motor_animation_exit_seat"
        ),
        "fix_pill": "source/motor/motor_animation.cpp::motor_animation_fix_pill",
        "board_submit_update": (
            "source/motor/actions.cpp::unit_action_vehicle_board_submit"
            " & unit_action_vehicle_board_update"
        ),
        "board_end": "source/motor/biped_vehicle_motor_program.cpp::biped_vehicle_board_end",
        "ejection": (
            "source/motor/biped_vehicle_motor_program.cpp::biped_vehicle_ejection_submit"
            " & biped_vehicle_ejection_end"
        ),
        "evict_occupant": "source/units/units.cpp::unit_evict_parent_seat_occupant",
        "keyframe_status": "source/units/unit_animation.cpp::unit_animation_get_key_frame_status",
        "root_matrix": (
            "source/animations/animation_definitions.cpp"
            "::animation_definitions_get_animation_root_matrix"
        ),
        "playback_ratio": (
            "source/animations/animation_definitions.cpp"
            "::c_model_animation::get_playback_ratio_from_frame_position"
        ),
    },
}


def mat4_from_pq(pos, quat):
    q = np.asarray(quat, dtype=float)
    q = q / np.linalg.norm(q)
    x, y, z, w = q
    m = np.eye(4)
    m[:3, :3] = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    m[:3, 3] = pos
    return m


def pill_from_root(root_pos, root_quat, bind_root_z, inv_bind_root):
    # source/motor/motor_animation.cpp::motor_animation_fix_pill
    mat = mat4_from_pq(root_pos, root_quat)
    transformed = mat @ inv_bind_root
    fwd = transformed[:3, 0].copy()
    fwd[2] = 0.0
    norm = float(np.linalg.norm(fwd))
    if norm > 1e-6:
        fwd /= norm
    else:
        fwd = np.array([1.0, 0.0, 0.0])
    feet = [
        round(float(root_pos[0]), 6),
        round(float(root_pos[1]), 6),
        round(float(root_pos[2]) - bind_root_z, 6),
    ]
    yaw = math.atan2(float(fwd[1]), float(fwd[0]))
    return {
        "pos": feet,
        "forward": [round(float(x), 6) for x in fwd],
        "yaw": round(yaw, 6),
    }


def resolve_marker_entry(entry, attach, row):
    local_mat = vehicle_marker(entry, row)
    root_mat = attach @ local_mat
    node_idx = int(row["node"])
    return {
        "node": node_idx,
        "node_name": entry["node_names"][node_idx] if node_idx >= 0 else None,
        "pos": [round(float(x), 6) for x in root_mat[:3, 3]],
        "quat": [round(float(x), 6) for x in quaternion(root_mat[:3, :3])],
        "forward": [round(float(x), 6) for x in root_mat[:3, 0]],
        "local_pos": [round(float(x), 6) for x in local_mat[:3, 3]],
        "local_quat": [round(float(x), 6) for x in quaternion(local_mat[:3, :3])],
        "node_local_pos": [round(float(x), 6) for x in row["translation"]],
        "node_local_quat": [round(float(x), 6) for x in row["rotation"]],
    }


def component_weapon_type(unit):
    for wref in unit.get("weapons", []):
        ref = wref.get("weapon")
        if ref and ref.get("path"):
            wtag = Tag(BASE / (ref["path"] + ".weapon")).parse()
            return wtag.get("weapon class") or None, wtag.get("weapon name") or None
    return None, None


def collect_vehicle_all_seats(
    rigs, path, ride_out, boarding_out, attach=None, component=0
):
    # objects/objects.cpp::object_attach_to_marker & units/units.cpp::unit_get_all_seats_internal
    entry = rigs[path]
    unit = Tag(BASE / (path + ".vehicle")).parse()["unit"]
    if attach is None:
        attach = np.eye(4)
    # objects.cpp::object_compute_bounding_sphere_recursive applies the object
    # offset through node zero. Keep the mounted child's center on its own rig.
    center = attach @ vehicle_matrix(entry, 0) @ np.array([*unit["object"]["bounding offset"], 1.0])
    w_class, w_name = component_weapon_type(unit)
    tag_to_ride = {}

    for tag_idx, s in enumerate(unit["seats"]):
        flags = int(s["flags"])
        is_boarding = bool(flags & BOARDING_FLAG)
        m_name = s["marker name"]
        m_rows = entry["markers"].get(m_name, [])
        m_info = resolve_marker_entry(entry, attach, m_rows[0]) if m_rows else None

        e_name = s["entry marker(s) name"]
        e_rows = entry["markers"].get(e_name, []) if e_name else []
        entry_markers = [resolve_marker_entry(entry, attach, r) for r in e_rows]

        gren_name = s.get("boarding grenade marker") or ""
        gren_rows = entry["markers"].get(gren_name, []) if gren_name else []
        gren_marker = (
            {
                "name": gren_name,
                "present": bool(gren_rows),
                **(
                    resolve_marker_entry(entry, attach, gren_rows[0])
                    if gren_rows
                    else {}
                ),
            }
            if gren_name
            else None
        )

        acc = s.get("acceleration", {})
        acc_range = acc.get("acceleration range", (0.0, 0.0, 0.0))

        base_row = {
            "tag_seat_index": tag_idx,
            "label": s["label"],
            "marker": m_name,
            "marker_missing": m_info is None,
            "component": component,
            "component_path": path,
            "component_bound_center": center[:3].tolist(),
            "node": m_info["node"] if m_info else -1,
            "node_name": m_info["node_name"] if m_info else None,
            "pos": m_info["pos"] if m_info else None,
            "quat": m_info["quat"] if m_info else None,
            "local_pos": m_info["local_pos"] if m_info else None,
            "local_quat": m_info["local_quat"] if m_info else None,
            "node_local_pos": m_info["node_local_pos"] if m_info else None,
            "node_local_quat": m_info["node_local_quat"] if m_info else None,
            "entry_marker": e_name,
            "entry_marker_missing": bool(e_name) and len(entry_markers) == 0,
            "entry_markers": entry_markers,
            "entry_radius": round(float(s.get("entry radius", 0.0)), 6),
            "entry_marker_cone_angle": round(
                float(s.get("entry marker cone angle", 0.0)), 6
            ),
            "entry_marker_facing_angle": round(
                float(s.get("entry marker facing angle", 0.0)), 6
            ),
            "max_relative_velocity": round(
                float(s.get("maximum relative velocity", 0.0)), 6
            ),
            "turnover_time": round(float(s.get("turnover time", 0.0)), 6),
            "flags": flags,
            "boarding": is_boarding,
            "driver": bool(flags & 4),
            "gunner": bool(flags & 8),
            "player_valid": not bool(flags & PLAYER_INVALID_FLAG),
            "hide_inventory": bool(flags & SEAT_HIDE_INVENTORY_BIT),
            "enter_seat_string": s.get("enter seat string") or "",
            "boarding_melee_string": s.get("boarding melee string") or "",
            "boarding_grenade_string": s.get("boarding grenade string") or "",
            "boarding_grenade_marker": gren_marker,
            "invisible_seat_region": s.get("invisible seat region") or "",
            "accel_range": [round(float(x), 4) for x in acc_range],
            "weapon_class": w_class,
            "weapon_type": w_name,
        }

        if not is_boarding:
            ride_idx = len(ride_out)
            tag_to_ride[tag_idx] = ride_idx
            base_row["index"] = ride_idx
            base_row["linked_boarding_seats"] = []
            ride_out.append(base_row)
        else:
            base_row["index"] = len(boarding_out)
            base_row["boarding_seat_tag_index"] = int(s.get("boarding seat", -1))
            base_row["hijack_takes_seat"] = bool(flags & BOARDING_MUST_OPEN_TARGET_BIT)
            base_row["requires_enemy_present"] = bool(
                flags & BOARDING_REQUIRES_ENEMY_BIT
            )
            base_row["target_ride_seat_index"] = None
            base_row["target_label"] = None
            boarding_out.append(base_row)

    for b in boarding_out:
        if b["component"] != component:
            continue
        tgt_tag = b["boarding_seat_tag_index"]
        if tgt_tag >= 0 and tgt_tag in tag_to_ride:
            r_idx = tag_to_ride[tgt_tag]
            b["target_ride_seat_index"] = r_idx
            b["target_label"] = ride_out[r_idx]["label"]
            ride_out[r_idx]["linked_boarding_seats"].append(b["index"])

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
        collect_vehicle_all_seats(
            rigs,
            mount["child_vehicle"],
            ride_out,
            boarding_out,
            attach @ parent_bind @ np.linalg.inv(child_bind),
            index + 1,
        )


def extract_mode_table(g, ride_labels, boarding_labels):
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

    all_labels = sorted(ride_labels | boarding_labels)
    for lbl in all_labels:
        m = modes_by_label.get(lbl)
        if not m:
            continue
        is_boarding_mode = lbl in boarding_labels and lbl not in ride_labels
        wc_map = {}
        has_boarding_idle = False

        for wc in m["weapon class"]:
            wc_lbl = wc["label"]
            if wc_lbl not in WEAPON_CLASSES and wc_lbl != "any":
                continue
            wt_map = {}
            for wt in wc["weapon type"]:
                wt_lbl = wt["label"]
                acts = {}
                for act in wt["actions"]:
                    act_lbl = act["label"]
                    ref = act["animation"]
                    if ref["animation"] < 0 or ref["graph index"] != -1:
                        continue
                    clip = g.clips[ref["animation"]]
                    if act_lbl in ACTION_LABELS:
                        acts[act_lbl] = register(clip, False)
                    elif act_lbl == "idle" and is_boarding_mode:
                        acts["idle"] = register(clip, True)
                        has_boarding_idle = True

                overlays = {}
                acc = [None, None, None]
                if is_boarding_mode:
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
                            bs_idx = clip["blend screen"]
                            if bs_idx < 0:
                                continue
                            bs = blend_screen_entry(screens[bs_idx])
                            grid_frames = (
                                bs["left_frames"] + bs["right_frames"] + 1
                            ) * (bs["up_frames"] + bs["down_frames"] + 1)
                            if grid_frames != clip["frame count"]:
                                continue
                            bs_label = screens[bs_idx]["label"] or f"screen_{bs_idx}"
                            used_screens[bs_label] = bs
                            overlays[key] = register(clip, False)
                        elif ovl_lbl == "acc_front_back" and acc[0] is None:
                            acc[0] = register(clip, False)
                        elif ovl_lbl == "acc_left_right" and acc[1] is None:
                            acc[1] = register(clip, False)
                        elif ovl_lbl == "acc_up_down" and acc[2] is None:
                            acc[2] = register(clip, False)
                    if any(acc):
                        overlays["acc"] = acc

                if acts or overlays:
                    entry = {}
                    if acts:
                        entry["actions"] = acts
                    if overlays:
                        entry["overlays"] = overlays
                    wt_map[wt_lbl] = entry
            if wt_map:
                wc_map[wc_lbl] = wt_map

        if wc_map:
            mode_ik = [
                {
                    "marker": ik["marker"],
                    "attach_to_marker": ik["attach to marker"],
                }
                for ik in m.get("mode ik", [])
            ]
            # Collect available action names across all weapon classes/types
            all_acts = sorted(
                {
                    a
                    for wt_map in wc_map.values()
                    for wt_entry in wt_map.values()
                    for a in wt_entry.get("actions", {})
                }
            )
            entrances = [e for e in ENTER_STATES if e in all_acts]
            modes[lbl] = {
                "boarding": is_boarding_mode,
                "has_idle": has_boarding_idle,
                "entrances": entrances,
                "available_actions": all_acts,
                "mode_ik": mode_ik,
                "weapon_classes": wc_map,
            }
    return modes, selected, used_screens


def build_mode_transitions(modes, vehicles):
    # Derive deterministic transition identifiers directly from engine state machines
    # (motor_animation.cpp, motor_tasks_common.cpp, biped_vehicle_motor_program.cpp, actions.cpp).
    boarding_targets = {}
    for vrow in vehicles.values():
        for b in vrow["boarding_seats"]:
            lbl = b["label"]
            if lbl not in modes or b["marker_missing"]:
                continue
            info = boarding_targets.setdefault(
                lbl,
                {
                    "hijack_takes_seat": b["hijack_takes_seat"],
                    "target_labels": set(),
                },
            )
            if b["target_label"]:
                info["target_labels"].add(b["target_label"])

    transitions = {}
    for lbl, mode in sorted(modes.items()):
        avail = set(mode["available_actions"])
        t_list = []
        if not mode["boarding"]:
            for e_state in mode["entrances"]:
                t_list.append(
                    {
                        "id": f"{lbl}:{e_state}->idle",
                        "kind": "enter",
                        "from_mode": lbl,
                        "from_state": e_state,
                        "to_mode": lbl,
                        "to_state": "idle",
                        "action_id": "_action_vehicle_enter",
                        "motor_task": 26,
                        "string_id": ENGINE_IDENTIFIERS["string_ids"][e_state],
                        "clip_action": e_state,
                        "next_motor_program": "biped_vehicle",
                    }
                )
            if "exit" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:exit->airborne",
                        "kind": "exit",
                        "from_mode": lbl,
                        "from_state": "exit",
                        "to_mode": "combat",
                        "to_state": "airborne",
                        "action_id": "_action_vehicle_exit",
                        "motor_task": 32,
                        "string_id": 85,
                        "clip_action": "exit",
                        "next_motor_program": "airborne",
                    }
                )
            if "exit_and_detach" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:exit_and_detach->combat_turret",
                        "kind": "exit_and_detach",
                        "from_mode": lbl,
                        "from_state": "exit_and_detach",
                        "to_mode": "combat",
                        "to_state": "idle",
                        "action_id": "_action_vehicle_exit_and_detach",
                        "motor_task": 32,
                        "string_id": 1190,
                        "clip_action": "exit_and_detach",
                        "detaches_turret": True,
                        "next_motor_program": "ground",
                    }
                )
            if "ejection" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:ejection->airborne",
                        "kind": "ejection",
                        "from_mode": lbl,
                        "from_state": "ejection",
                        "to_mode": "combat",
                        "to_state": "airborne",
                        "action_id": "_action_vehicle_ejection",
                        "motor_task": 11,
                        "string_id": 185,
                        "clip_action": "ejection",
                        "victim_action": True,
                        "next_motor_program": "airborne",
                    }
                )
        else:
            b_info = boarding_targets.get(lbl, {})
            takes_seat = bool(b_info.get("hijack_takes_seat", False))
            tgt_labels = sorted(b_info.get("target_labels", ()))
            primary_tgt = tgt_labels[0] if tgt_labels else None
            tgt_has_eject = bool(
                primary_tgt
                and primary_tgt in modes
                and "ejection" in modes[primary_tgt]["available_actions"]
            )
            victim_tid = f"{primary_tgt}:ejection->airborne" if tgt_has_eject else None

            if "enter" in avail:
                next_st = "board" if "board" in avail else "idle"
                t_list.append(
                    {
                        "id": f"{lbl}:enter->{next_st}",
                        "kind": "board_enter",
                        "from_mode": lbl,
                        "from_state": "enter",
                        "to_mode": lbl,
                        "to_state": next_st,
                        "action_id": "_action_vehicle_enter",
                        "motor_task": 26,
                        "string_id": 84,
                        "clip_action": "enter",
                        "next_motor_program": "biped_vehicle",
                    }
                )
            if "board" in avail:
                if takes_seat and primary_tgt:
                    t_list.append(
                        {
                            "id": f"{lbl}:board->{primary_tgt}:idle",
                            "kind": "hijack_take_seat",
                            "from_mode": lbl,
                            "from_state": "board",
                            "to_mode": primary_tgt,
                            "to_state": "idle",
                            "action_id": "_action_vehicle_board",
                            "motor_task": 10,
                            "string_id": 184,
                            "clip_action": "board",
                            "target_seat_label": primary_tgt,
                            "skip_target_enter": True,
                            "evict_on_primary_keyframe": True,
                            "victim_transition_id": victim_tid,
                            "next_motor_program": "biped_vehicle",
                        }
                    )
                else:
                    t_list.append(
                        {
                            "id": f"{lbl}:board->airborne",
                            "kind": "hijack_evict",
                            "from_mode": lbl,
                            "from_state": "board",
                            "to_mode": "combat",
                            "to_state": "airborne",
                            "action_id": "_action_vehicle_board",
                            "motor_task": 10,
                            "string_id": 184,
                            "clip_action": "board",
                            "target_seat_label": primary_tgt,
                            "skip_target_enter": False,
                            "evict_on_primary_keyframe": True,
                            "victim_transition_id": victim_tid,
                            "next_motor_program": "airborne",
                        }
                    )
            if "melee" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:melee->idle",
                        "kind": "board_melee",
                        "from_mode": lbl,
                        "from_state": "melee",
                        "to_mode": lbl,
                        "to_state": "idle",
                        "action_id": "_action_melee_player",
                        "motor_task": None,
                        "string_id": 10,
                        "clip_action": "melee",
                        "keyframe_action": "board_melee_damage",
                        "target_seat_label": primary_tgt,
                        "next_motor_program": "biped_vehicle",
                    }
                )
            if "throw_grenade" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:throw_grenade->idle",
                        "kind": "board_grenade",
                        "from_mode": lbl,
                        "from_state": "throw_grenade",
                        "to_mode": lbl,
                        "to_state": "idle",
                        "action_id": "_action_throw_grenade",
                        "motor_task": None,
                        "string_id": 34,
                        "clip_action": "throw_grenade",
                        "keyframe_action": "plant_boarding_grenade",
                        "target_seat_label": primary_tgt,
                        "next_motor_program": "biped_vehicle",
                    }
                )
            if "exit" in avail:
                t_list.append(
                    {
                        "id": f"{lbl}:exit->airborne",
                        "kind": "board_exit",
                        "from_mode": lbl,
                        "from_state": "exit",
                        "to_mode": "combat",
                        "to_state": "airborne",
                        "action_id": "_action_vehicle_exit",
                        "motor_task": 32,
                        "string_id": 85,
                        "clip_action": "exit",
                        "next_motor_program": "airborne",
                    }
                )
        transitions[lbl] = t_list
    return transitions


def clip_motion_metrics(frames, bind_root_z, inv_bind_root, primary_kf_frame):
    pelvis = frames["pelvis"].astype(float)
    rots = frames["rotation"].astype(float) / 32767.0
    norms = np.linalg.norm(rots, axis=2, keepdims=True)
    rots = rots / np.maximum(norms, 1e-8)

    p0 = pelvis[0]
    q0 = rots[0, 0]
    pN = pelvis[-1]
    qN = rots[-1, 0]

    if len(pelvis) > 1:
        path_len = float(np.linalg.norm(np.diff(pelvis, axis=0), axis=1).sum())
    else:
        path_len = 0.0

    # Maximum angular change across all 21 bones relative to frame 0
    dots = np.abs(np.sum(rots * rots[0:1], axis=2))
    dots = np.clip(dots, 0.0, 1.0)
    max_angle = float(np.max(2.0 * np.arccos(dots)))

    root_kf = None
    if primary_kf_frame is not None and 0 <= primary_kf_frame < len(pelvis):
        root_kf = {
            "pos": [round(float(x), 6) for x in pelvis[primary_kf_frame]],
            "quat": [round(float(x), 6) for x in rots[primary_kf_frame, 0]],
        }

    return {
        "root_start": {
            "pos": [round(float(x), 6) for x in p0],
            "quat": [round(float(x), 6) for x in q0],
        },
        "root_end": {
            "pos": [round(float(x), 6) for x in pN],
            "quat": [round(float(x), 6) for x in qN],
        },
        "root_keyframe": root_kf,
        "root_pill_start": pill_from_root(p0, q0, bind_root_z, inv_bind_root),
        "root_pill_end": pill_from_root(pN, qN, bind_root_z, inv_bind_root),
        "root_delta_pos": [round(float(pN[i] - p0[i]), 6) for i in range(3)],
        "root_path_length": round(path_len, 6),
        "max_bone_angle_rad": round(max_angle, 6),
    }


def decode_movement_deltas(g, clip):
    fit = int(clip["frame info type"])
    if fit == 0:
        return None
    member = resource(g.tag, g.graph, clip)
    sizes = member["data sizes"]
    if not sizes["movement_data"]:
        return None
    stride_map = {1: 2, 2: 3, 3: 4}
    stride = stride_map.get(fit)
    if stride is None:
        return None
    count = clip["frame count"]
    assert sizes["movement_data"] == count * stride * 4, (
        clip["name"],
        fit,
        sizes["movement_data"],
    )
    offset = (
        sizes["default_data"]
        + sizes["compressed_data"]
        + sizes["static_node_flags"]
        + sizes["animated_node_flags"]
    )
    arr = np.frombuffer(
        member["animation_data"], "<f4", count * stride, offset
    ).reshape(count, stride)
    return {
        "frame_info_type": fit,
        "deltas": [[round(float(x), 6) for x in row] for row in arr],
        "total": [round(float(x), 6) for x in arr.sum(axis=0)],
    }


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

    node0 = render["nodes"][0]
    bind_root_pos = [float(x) for x in node0["default translation"]]
    bind_root_quat = [float(x) for x in node0["default rotation"]]
    bind_root_mat = mat4_from_pq(bind_root_pos, bind_root_quat)
    inv_bind_root = np.linalg.inv(bind_root_mat)
    bind_root = {
        "node": 0,
        "name": node0["name"],
        "pos": [round(x, 6) for x in bind_root_pos],
        "quat": [round(x, 6) for x in bind_root_quat],
        "inv_pos": [round(float(x), 6) for x in inv_bind_root[:3, 3]],
        "inv_quat": [round(float(x), 6) for x in quaternion(inv_bind_root[:3, :3])],
    }

    vehicles = {}
    ride_labels = set()
    boarding_labels = set()
    total_ride_seats = 0
    total_boarding_seats = 0

    for v in vehicles_data["classes"]:
        ride_seats = []
        boarding_seats = []
        collect_vehicle_all_seats(rigs, v["path"], ride_seats, boarding_seats)
        assert len(ride_seats) == len(v["seats"]), v["id"]
        for s_out, s_ref in zip(ride_seats, v["seats"], strict=True):
            assert s_out["label"] == s_ref["label"], (v["id"], s_out["index"])
            assert s_out["pos"] is not None
            assert np.allclose(s_out["pos"], s_ref["pos"], atol=1e-4), (
                v["id"],
                s_out["index"],
            )
            ride_labels.add(s_out["label"])
        for b in boarding_seats:
            boarding_labels.add(b["label"])
        total_ride_seats += len(ride_seats)
        total_boarding_seats += len(boarding_seats)
        vehicles[v["id"]] = {
            "path": v["path"],
            "ride_seats": ride_seats,
            "boarding_seats": boarding_seats,
        }

    modes, selected, used_screens = extract_mode_table(g, ride_labels, boarding_labels)
    transitions = build_mode_transitions(modes, vehicles)
    screens = g.graph["definitions"]["blend screens"]
    sound_refs = g.graph["definitions"]["sound references"]
    effect_refs = g.graph["definitions"]["effect references"]

    # Classify every seat and build exact coverage + unresolvable-source gap report
    ride_player_valid = 0
    ride_covered = 0
    boarding_covered = 0
    gaps = []

    for vid, vrow in vehicles.items():
        for s in vrow["ride_seats"]:
            has_mode = s["label"] in modes
            s["mode"] = s["label"] if has_mode else None
            s["entrances"] = modes[s["label"]]["entrances"] if has_mode else []
            s["supports_detach"] = bool(
                has_mode and "exit_and_detach" in modes[s["label"]]["available_actions"]
            )
            s["supports_ejection"] = bool(
                has_mode and "ejection" in modes[s["label"]]["available_actions"]
            )
            if s["player_valid"]:
                ride_player_valid += 1
            if has_mode:
                ride_covered += 1
                if s["entry_marker_missing"]:
                    gaps.append(
                        {
                            "vehicle": vid,
                            "seat_kind": "ride",
                            "seat_index": s["index"],
                            "component": s["component"],
                            "label": s["label"],
                            "player_valid": s["player_valid"],
                            "playable": True,
                            "reason": "missing_entry_marker_on_model_fallback_to_seat_marker",
                            "missing_marker": s["entry_marker"],
                        }
                    )
            else:
                gaps.append(
                    {
                        "vehicle": vid,
                        "seat_kind": "ride",
                        "seat_index": s["index"],
                        "component": s["component"],
                        "label": s["label"],
                        "player_valid": s["player_valid"],
                        "playable": False,
                        "reason": (
                            "invalid_for_player_flag_bit16_no_player_mode"
                            if not s["player_valid"]
                            else "missing_mode_in_player_graph"
                        ),
                    }
                )

        for b in vrow["boarding_seats"]:
            has_mode = b["label"] in modes
            usable = has_mode and not b["marker_missing"]
            b["mode"] = b["label"] if usable else None
            if usable:
                avail = set(modes[b["label"]]["available_actions"])
                if "board" in avail and b["hijack_takes_seat"]:
                    b["boarding_kind"] = "hijack_take_seat"
                elif "board" in avail:
                    b["boarding_kind"] = "hijack_evict"
                elif "idle" in avail and ("melee" in avail or "throw_grenade" in avail):
                    b["boarding_kind"] = "plant_or_melee"
                else:
                    b["boarding_kind"] = "other"
                boarding_covered += 1
            else:
                b["boarding_kind"] = "unsupported"
                if b["marker_missing"]:
                    reason = "missing_seat_marker_on_component_model"
                else:
                    reason = "no_player_mode_in_masterchief_graph"
                gaps.append(
                    {
                        "vehicle": vid,
                        "seat_kind": "boarding",
                        "seat_index": b["index"],
                        "component": b["component"],
                        "label": b["label"],
                        "player_valid": b["player_valid"],
                        "playable": False,
                        "reason": reason,
                        "missing_marker": b["marker"] if b["marker_missing"] else None,
                    }
                )

    clips = {}
    data = bytearray(8)
    for name in sorted(selected):
        clip, loop = selected[name]
        row = metadata(clip, len(data), loop)
        frames = pose(g, clip, row)

        count = int(row["frames"])
        row["duration_s"] = round(max(0, count - 1) / FPS, 6)
        row["frame_count_duration_s"] = round(count / FPS, 6)
        pflags = int(clip["playback flags"])
        row["playback_flags"] = pflags
        row["allows_interp_in"] = not bool(pflags & 1)
        row["allows_interp_out"] = not bool(pflags & 2)

        kfs = []
        primary_kf = None
        secondary_kf = None
        denom = max(1, count - 1)
        for ev in clip["frame events"]:
            ev_type = int(ev["type"])
            ev_frame = int(ev["frame"])
            kf_entry = {
                "type": ev_type,
                "frame": ev_frame,
                "time_s": round(ev_frame / FPS, 6),
                "ratio": round(ev_frame / denom, 6),
            }
            kfs.append(kf_entry)
            if ev_type == 0 and primary_kf is None:
                primary_kf = kf_entry
            elif ev_type == 1 and secondary_kf is None:
                secondary_kf = kf_entry
        row["keyframes"] = kfs
        row["primary_keyframe"] = primary_kf
        row["secondary_keyframe"] = secondary_kf

        row["effect_events"] = [
            {
                "frame": int(ev["frame"]),
                "time_s": round(int(ev["frame"]) / FPS, 6),
                "marker": ev.get("marker name") or "",
                "reference_flags": (int(effect_refs[ev["effect"]]["flags"])
                                    if 0 <= ev["effect"] < len(effect_refs) else 0),
                "effect": (
                    effect_refs[ev["effect"]]["effect"]["path"]
                    if 0 <= ev["effect"] < len(effect_refs)
                    and effect_refs[ev["effect"]].get("effect")
                    else None
                ),
            }
            for ev in clip["effect events"]
        ]
        row["sound_events"] = [
            {
                "frame": int(ev["frame"]),
                "time_s": round(int(ev["frame"]) / FPS, 6),
                "marker": ev.get("marker name") or "",
                "reference_flags": (int(sound_refs[ev["sound"]]["flags"])
                                    if 0 <= ev["sound"] < len(sound_refs) else 0),
                "sound": (
                    sound_refs[ev["sound"]]["sound"]["path"]
                    if 0 <= ev["sound"] < len(sound_refs)
                    and sound_refs[ev["sound"]].get("sound")
                    else None
                ),
            }
            for ev in clip["sound events"]
        ]

        bs_idx = clip["blend screen"]
        if bs_idx >= 0:
            bs_label = screens[bs_idx]["label"] or f"screen_{bs_idx}"
            if bs_label in used_screens:
                row["blend_screen"] = bs_label

        row.update(
            clip_motion_metrics(
                frames,
                bind_root_pos[2],
                inv_bind_root,
                primary_kf["frame"] if primary_kf else None,
            )
        )

        mv = decode_movement_deltas(g, clip)
        if mv is not None:
            row["movement"] = mv

        clips[name] = row
        data.extend(frames.tobytes())

    struct.pack_into("<4sHH", data, 0, b"H3A2", BONES, len(clips))
    atomic_write(ASSETS / "boarding.bin", zlib.compress(data, 9))

    uncovered_ride_labels = sorted(ride_labels - set(modes))
    uncovered_boarding_labels = sorted(boarding_labels - set(modes))

    compact(
        ASSETS / "boarding.json",
        {
            "source": str(GRAPH.relative_to(BASE)),
            "fps": FPS,
            "frame_bytes": FRAME.itemsize,
            "bones": g.names[:BONES],
            "parents": g.parents[:BONES],
            "l_hand": 19,
            "r_hand": 20,
            "hand_markers": hands,
            "bind_root": bind_root,
            "engine": ENGINE_IDENTIFIERS,
            "blend_screens": used_screens,
            "clips": clips,
            "modes": modes,
            "transitions": transitions,
            "vehicles": vehicles,
            "coverage": {
                "ride_seats_total": total_ride_seats,
                "ride_seats_player_valid": ride_player_valid,
                "ride_seats_covered": ride_covered,
                "ride_seats_uncovered": total_ride_seats - ride_covered,
                "boarding_seats_total": total_boarding_seats,
                "boarding_seats_covered": boarding_covered,
                "boarding_seats_uncovered": total_boarding_seats - boarding_covered,
                "ride_labels_covered": sorted(ride_labels & set(modes)),
                "ride_labels_uncovered": uncovered_ride_labels,
                "boarding_labels_covered": sorted(boarding_labels & set(modes)),
                "boarding_labels_uncovered": uncovered_boarding_labels,
                "seat_switch_clips": 0,
                "seat_switch_note": (
                    "Halo 3 masterchief.model_animation_graph authors zero seat-to-seat "
                    "switch clips; runtime switches seats via exit/enter or immediate attach."
                ),
                "gaps": gaps,
            },
        },
    )
    print(
        f"{len(clips)} boarding/transition clips "
        f"({sum(c['frames'] for c in clips.values())} frames), "
        f"{ride_covered}/{total_ride_seats} ride seats covered "
        f"({ride_player_valid} player-valid), "
        f"{boarding_covered}/{total_boarding_seats} boarding seats covered, "
        f"{len(modes)} modes, {len(gaps)} documented gaps"
    )


if __name__ == "__main__":
    build()
