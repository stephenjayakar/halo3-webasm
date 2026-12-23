"""Pure exporter and MCC verifier for Halo 3 ride & boarding seat camera data.

Source references (supplied Halo 3 decompilation):
  - source/units/unit_camera.h: s_unit_camera, s_unit_camera_acceleration (19 f32)
  - source/units/unit_seat.h: unit_seat::camera (+0x68), unit_seat::flags
  - source/units/units.cpp: unit_get_camera_position (marker/node0/COM + head fallback)
  - source/game/players.cpp: unit_get_camera_info (flags & 0x14 == 0x14 -> root COM)
  - source/objects/objects.cpp: internal_object_get_markers_by_string_id (missing marker -> node 0),
    object_get_center_of_mass (ultimate parent COM)
  - source/camera/following_camera.cpp: camera_track_splut, compute_t_from_pitch,
    following_camera_update_acceleration, c_following_camera::update
  - source/camera/first_person_camera.cpp: seat->flags bit 7 slaved gun marker (202)
  - source/camera/game_director.cpp: director_game_desired_perspective (flags bit 4, bit 6)
"""

import argparse
import json
import struct
from functools import lru_cache

import numpy as np
from blam import BASE, Tag
from extract_vehicle_models import quat_to_mat3
from extract_vehicles import marker as vehicle_marker
from extract_vehicles import matrix as vehicle_matrix
from stage import ASSETS, MCC, ROOT

BOARDING_FLAG = 0x800
PLAYER_INVALID_FLAG = 1 << 16
DRIVER_THIRD_PERSON_MASK = 0x14  # bit 2 (driver) | bit 4 (third_person_camera)
FP_SLAVED_TO_GUN_BIT = 1 << 7

MP_BIPED_REL = "objects/characters/masterchief/mp_masterchief/mp_masterchief.biped"
MCC_VERIFY_MAPS = (
    "riverworld.map",
    "shrine.map",
    "sidewinder.map",
    "deadlock.map",
    "sandbox.map",
)

CAMERA_FIELDS = (
    "camera",
    "pitch",
    "camera_flags",
    "acceleration",
    "anchor",
    "pitch_auto_level",
    "pitch_springs",
    "component",
    "anchor_node",
)


@lru_cache(None)
def _tag(rel_path):
    return Tag(BASE / rel_path).parse()


@lru_cache(None)
def _default_rigs():
    return json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]


@lru_cache(None)
def _default_boarding():
    return json.loads((ASSETS / "boarding.json").read_bytes())


@lru_cache(None)
def camera_track(track_path):
    """Return [[fx, fy, fz, px, py, pz], ...] matching extract_vehicles.camera().

    camera/following_camera.cpp::camera_track_splut rotates +X by each control
    point's orientation quaternion before wind_interpolate_vector.
    """
    if not track_path:
        return []
    full = BASE / (track_path + ".camera_track")
    if not full.is_file():
        return []
    rows = _tag(track_path + ".camera_track")["control points"]
    return [
        [*(float(x) for x in quat_to_mat3(r["orientation"])[:, 0]), *(float(x) for x in r["position"])]
        for r in rows
    ]


def camera_acceleration_from_unit_camera(unit_cam):
    """Extract 19-float s_unit_camera_acceleration (unit_camera.h) or None."""
    rows = unit_cam.get("camera acceleration") or []
    if not rows:
        return None
    keys = (
        "k",
        "scale",
        "power",
        "maximum",
        "camera scale (axial)",
        "camera scale (perpendicular)",
    )
    result = []
    for axis in "ijk":
        values = rows[0]["velocity " + axis]
        result.extend(float(values[k]) for k in keys[:4])
        # Legacy four-field axes (e.g. behemoth_turret) predate alignment weighting.
        result.extend(float(values.get(k, 0.0)) for k in keys[4:])
    result.append(float(rows[0]["maximum displacment velocity"]))
    return result


def camera_acceleration(seat):
    """Extract 19-float s_unit_camera_acceleration from one unit_seat block."""
    return camera_acceleration_from_unit_camera(seat["unit camera"])


def resolve_camera_anchor(seat, entry, attach, root_com):
    """Resolve chassis-space camera anchor per units.cpp + players.cpp + objects.cpp.

    Exact Halo 3 order:
      1. unit_get_camera_position starts at object_get_center_of_mass(parent),
         which traverses to ultimate_parent_index (root vehicle COM).
      2. If seat->camera_marker_name != 0 (parent is a vehicle, object_type == 1),
         internal_object_get_markers_by_string_id(parent, marker_name) is called
         without checking its return count: if found, marker.matrix.position is
         used; if missing (marker_count == 0), objects.cpp:919-929 writes
         parent's node 0 matrix position.
      3. unit_get_camera_info (players.cpp:3034-3035) overrides out->position
         with object_get_center_of_mass(parent) (= root COM) whenever both
         driver (bit 2) and third_person_camera (bit 4) are set (flags & 0x14 == 0x14).
    """
    flags = int(seat["flags"]) & 0xFFFFFFFF
    cam_marker = seat["unit camera"].get("camera marker name") or ""
    root_com_list = [float(x) for x in root_com]

    if (flags & DRIVER_THIRD_PERSON_MASK) == DRIVER_THIRD_PERSON_MASK:
        return {
            "anchor": root_com_list,
            "anchor_node": -1,
            "anchor_source": "root_com",
            "camera_marker": cam_marker,
        }

    if cam_marker:
        rows = entry["markers"].get(cam_marker, [])
        if rows:
            mat = attach @ vehicle_marker(entry, rows[0])
            return {
                "anchor": [float(x) for x in mat[:3, 3]],
                "anchor_node": int(rows[0]["node"]),
                "anchor_source": "marker",
                "camera_marker": cam_marker,
            }
        # objects.cpp:919-929: missing marker writes parent node 0 matrix.
        mat = attach @ vehicle_matrix(entry, 0)
        return {
            "anchor": [float(x) for x in mat[:3, 3]],
            "anchor_node": 0,
            "anchor_source": "component_node0",
            "camera_marker": cam_marker,
        }

    return {
        "anchor": root_com_list,
        "anchor_node": -1,
        "anchor_source": "root_com",
        "camera_marker": "",
    }


def extract_seat(seat, entry, attach, root_com, component=0, *, include_meta=False):
    """Extract authored camera track & parameters for one unit_seat block.

    Preserves the exact representation of vehicles::Seat (camera, pitch,
    camera_flags, acceleration, anchor) plus pitch_auto_level, pitch_springs,
    component, and anchor_node.
    """
    uc = seat["unit camera"]
    tracks = uc.get("camera tracks") or []
    track_path = tracks[0]["track"]["path"] if tracks and tracks[0].get("track") else ""
    points = camera_track(track_path) if track_path else []
    anchor_info = resolve_camera_anchor(seat, entry, attach, root_com)
    pitch = uc["pitch range"]

    out = {
        "camera": points,
        "pitch": [float(pitch[0]), float(pitch[1])],
        "camera_flags": int(uc["flags"]),
        "acceleration": camera_acceleration_from_unit_camera(uc),
        "anchor": anchor_info["anchor"],
        "pitch_auto_level": float(uc.get("pitch auto-level", 0.0)),
        "pitch_springs": [
            float(uc.get("pitch minimum spring", 0.0)),
            float(uc.get("pitch mmaximum spring", 0.0)),
            float(uc.get("spring velocity", 0.0)),
        ],
        "component": int(component),
        "anchor_node": int(anchor_info["anchor_node"]),
    }
    if include_meta:
        flags = int(seat["flags"]) & 0xFFFFFFFF
        out.update(
            {
                "label": seat["label"],
                "flags": flags,
                "boarding": bool(flags & BOARDING_FLAG),
                "player_valid": not bool(flags & PLAYER_INVALID_FLAG),
                "track_path": track_path,
                "track_count": len(tracks),
                "camera_marker": anchor_info["camera_marker"],
                "anchor_source": anchor_info["anchor_source"],
                "has_slaved_fp_marker": bool(flags & FP_SLAVED_TO_GUN_BIT),
            }
        )
    return out


def _walk_components(rigs, path, attach=None, component=0, out=None):
    if out is None:
        out = {}
    if attach is None:
        attach = np.eye(4)
    out[component] = (path, attach)
    entry = rigs[path]
    for index, mount in enumerate(entry["attachments"]):
        child_path = mount.get("child_vehicle")
        if not child_path:
            continue
        child = rigs[child_path]
        parent_bind = vehicle_marker(entry, entry["markers"][mount["parent_marker"]][0])
        child_bind = (
            vehicle_marker(child, child["markers"][mount["child_marker"]][0])
            if mount["child_marker"]
            else np.eye(4)
        )
        _walk_components(
            rigs,
            child_path,
            attach @ parent_bind @ np.linalg.inv(child_bind),
            index + 1,
            out,
        )
    return out


def extract_vehicle(vehicle_def, rigs=None, boarding=None, *, include_meta=False):
    """Pure per-class exporter returning {'ride': [...], 'board': [...]}.

    Aligned 1:1 with boarding.json's ride_seats/boarding_seats and
    sandbox.json's vehicle_def['seating']['ride']/['board'].
    Unsupported seats (AI-only ride seats or boarding seats without a player
    graph mode / seat marker) map to None when include_meta=False.
    """
    rigs = _default_rigs() if rigs is None else rigs
    boarding = _default_boarding() if boarding is None else boarding
    vid = vehicle_def["id"]
    root_com = vehicle_def["inertia"][0]
    b_veh = boarding["vehicles"][vid]
    comps = _walk_components(rigs, vehicle_def["path"])

    def extract_row(row, is_boarding):
        comp_idx = int(row["component"])
        comp_path, attach = comps[comp_idx]
        assert comp_path == row["component_path"], (vid, comp_idx, comp_path, row["component_path"])
        vtag = _tag(comp_path + ".vehicle")
        seat = vtag["unit"]["seats"][int(row["tag_seat_index"])]
        assert seat["label"] == row["label"], (vid, comp_idx, seat["label"], row["label"])
        supported = bool(row.get("mode")) and not bool(row.get("marker_missing"))
        if not supported and not include_meta:
            return None
        cam = extract_seat(
            seat,
            rigs[comp_path],
            attach,
            root_com,
            component=comp_idx,
            include_meta=include_meta,
        )
        if include_meta:
            cam["seat_index"] = int(row["index"])
            cam["tag_seat_index"] = int(row["tag_seat_index"])
            cam["component_path"] = comp_path
            cam["supported"] = supported
            if is_boarding:
                cam["boarding_kind"] = row.get("boarding_kind")
                cam["target_ride_seat_index"] = row.get("target_ride_seat_index")
                cam["target_label"] = row.get("target_label")
        else:
            assert len(cam["camera"]) >= 4, (vid, comp_idx, row["label"], len(cam["camera"]))
        return cam

    return {
        "ride": [extract_row(r, False) for r in b_veh["ride_seats"]],
        "board": [extract_row(b, True) for b in b_veh["boarding_seats"]],
    }


def extract_biped_camera():
    """Extract mp_masterchief.biped 3rd-person weapon camera (SEAT_STATE_THIRD_PERSON_WEAPON)."""
    biped = _tag(MP_BIPED_REL)
    uc = biped["unit"]["unit camera"]
    tracks = uc.get("camera tracks") or []
    track_path = tracks[0]["track"]["path"] if tracks and tracks[0].get("track") else ""
    points = camera_track(track_path)
    assert len(points) >= 4, track_path
    pitch = uc["pitch range"]
    return {
        "camera": points,
        "pitch": [float(pitch[0]), float(pitch[1])],
        "camera_flags": int(uc["flags"]),
        "acceleration": camera_acceleration_from_unit_camera(uc),
        "pitch_auto_level": float(uc.get("pitch auto-level", 0.0)),
        "pitch_springs": [
            float(uc.get("pitch minimum spring", 0.0)),
            float(uc.get("pitch mmaximum spring", 0.0)),
            float(uc.get("spring velocity", 0.0)),
        ],
        "camera_marker": uc.get("camera marker name") or "",
        "track_path": track_path,
    }


def pack(out, rigs=None, boarding=None):
    """Patch sandbox.json dict in-place (mirrors tools/seat_actions.py::pack).

    Merges CAMERA_FIELDS onto every non-None MotorSeat in vehicle['seating']['ride']
    and vehicle['seating']['board'], and attaches out['biped_camera'].
    """
    rigs = _default_rigs() if rigs is None else rigs
    boarding = _default_boarding() if boarding is None else boarding
    ride_count = 0
    board_count = 0
    for v in out["vehicle_defs"]:
        extracted = extract_vehicle(v, rigs=rigs, boarding=boarding, include_meta=False)
        for kind in ("ride", "board"):
            slots = v["seating"][kind]
            cams = extracted[kind]
            assert len(slots) == len(cams), (v["id"], kind, len(slots), len(cams))
            for slot, cam in zip(slots, cams, strict=True):
                assert (slot is None) == (cam is None), (v["id"], kind, slot, cam)
                if slot is not None:
                    slot.update(cam)
                    if kind == "ride":
                        ride_count += 1
                    else:
                        board_count += 1
    out["biped_camera"] = extract_biped_camera()
    return {"ride_seats": ride_count, "board_seats": board_count}


@lru_cache(None)
def _load_mcc_map_cameras(map_name):
    """Parse vehi->seats (+0x258, stride 0xd4) and trak control points directly from MCC .map."""
    path = MCC / "halo3/maps" / map_name
    if not path.is_file():
        return {"vehi": {}, "trak": {}, "bipd": {}}
    data = path.read_bytes()
    assert data[:4] == b"daeh", path
    vbase = struct.unpack_from("<Q", data, 0x2E0)[0]
    tags_vaddr = struct.unpack_from("<Q", data, 0x2E8)[0]
    f_cnt, f_off_va, _, f_idx_va = struct.unpack_from("<4I", data, 0x20)
    _, _, _, s_idx_va = struct.unpack_from("<4I", data, 0x30)

    tags_hdr_off = None
    pos = data.find(b"sgat")
    while pos > 0x44:
        cand = pos - 0x44
        grp_cnt, _, grp_va, tag_cnt, _, tag_va = struct.unpack_from("<IIQIIQ", data, cand)
        if tag_cnt == f_cnt and 0 < grp_cnt < 1000:
            tags_hdr_off = cand
            break
        pos = data.find(b"sgat", pos + 1)
    assert tags_hdr_off is not None, path

    tag_file_base = tags_hdr_off - (tags_vaddr - vbase)
    debug_off = None
    for cand in (0x3000, 0x4000, 0x5000):
        probe = cand + (f_off_va - s_idx_va)
        if data.find(b"globals\\globals\x00", probe, probe + 256) >= 0:
            debug_off = cand
            break
    assert debug_off is not None, path

    debug_delta = s_idx_va - debug_off
    f_off = f_off_va - debug_delta
    f_idx = f_idx_va - debug_delta
    grp_off = tag_file_base + (grp_va - vbase)
    groups = [
        data[grp_off + i * 16 : grp_off + i * 16 + 4][::-1].decode("latin1")
        for i in range(grp_cnt)
    ]
    tag_off = tag_file_base + (tag_va - vbase)

    by_index = {}
    vehi_offs = {}
    trak_offs = {}
    for i in range(tag_cnt):
        gi, _salt, addr = struct.unpack_from("<hHI", data, tag_off + i * 8)
        if 0 <= gi < len(groups):
            idx = struct.unpack_from("<i", data, f_idx + i * 4)[0]
            if idx < 0:
                continue
            end = data.index(b"\0", f_off + idx)
            name = data[f_off + idx : end].decode("latin1")
            off = tag_file_base + (addr * 4 - vbase)
            grp = groups[gi]
            by_index[i] = (grp, name)
            if grp == "vehi":
                vehi_offs[name] = off
            elif grp == "trak":
                trak_offs[name] = off

    traks = {}
    for name, off in trak_offs.items():
        flags, cnt, p32, _ = struct.unpack_from("<IiII", data, off)
        pts = []
        if cnt > 0:
            poff = tag_file_base + (p32 * 4 - vbase)
            for k in range(cnt):
                px, py, pz, ox, oy, oz, ow = struct.unpack_from("<3f4f", data, poff + k * 28)
                pts.append({"position": [px, py, pz], "orientation": [ox, oy, oz, ow]})
        traks[name] = {"flags": flags, "control_points": pts}

    vehis = {}
    for name, off in vehi_offs.items():
        cnt, p32, _ = struct.unpack_from("<iII", data, off + 0x258)
        seats = []
        if cnt > 0:
            soff = tag_file_base + (p32 * 4 - vbase)
            for k in range(cnt):
                b = soff + k * 0xD4
                s_flags = struct.unpack_from("<I", data, b)[0]
                cam_flags = struct.unpack_from("<H", data, b + 0x68)[0]
                auto, pr_lo, pr_hi = struct.unpack_from("<3f", data, b + 0x74)
                t_cnt, t_p32, _ = struct.unpack_from("<iII", data, b + 0x80)
                t_paths = []
                if t_cnt > 0:
                    toff = tag_file_base + (t_p32 * 4 - vbase)
                    for ti in range(t_cnt):
                        datum = struct.unpack_from("<I", data, toff + ti * 16 + 12)[0]
                        if datum != 0xFFFFFFFF and (datum & 0xFFFF) in by_index:
                            t_paths.append(by_index[datum & 0xFFFF][1])
                mlo, mhi, rate = struct.unpack_from("<3f", data, b + 0x8C)
                a_cnt, a_p32, _ = struct.unpack_from("<iII", data, b + 0x98)
                accel = None
                if a_cnt > 0:
                    aoff = tag_file_base + (a_p32 * 4 - vbase)
                    accel = list(struct.unpack_from("<19f", data, aoff))
                seats.append(
                    {
                        "flags": s_flags,
                        "camera_flags": cam_flags,
                        "pitch_auto_level": auto,
                        "pitch": [pr_lo, pr_hi],
                        "tracks": t_paths,
                        "pitch_springs": [mlo, mhi, rate],
                        "acceleration": accel,
                    }
                )
        vehis[name] = seats

    return {"vehi": vehis, "trak": traks}


def audit_all(*, verify_mcc=True):
    """Run full ride + boarding + turret camera audit and MCC tag-table verification."""
    vehicles_data = json.loads((ASSETS / "vehicles.json").read_bytes())
    rigs = _default_rigs()
    boarding = _default_boarding()

    mcc_maps = (
        {m: _load_mcc_map_cameras(m) for m in MCC_VERIFY_MAPS} if verify_mcc else {}
    )

    vehicles_out = {}
    tracks_used = {}
    ride_audit_diffs = []
    turret_seats = []
    source_gaps = []

    counts = {
        "vehicles": 0,
        "ride_total": 0,
        "ride_player_valid": 0,
        "board_total": 0,
        "board_supported": 0,
        "mcc_seats_verified": 0,
        "mcc_seats_unmatched_tag": 0,
        "mcc_tracks_verified": 0,
    }

    for v in vehicles_data["classes"]:
        counts["vehicles"] += 1
        vid = v["id"]
        extracted = extract_vehicle(v, rigs=rigs, boarding=boarding, include_meta=True)
        vehicles_out[vid] = extracted

        # Cross-check every ride seat against existing vehicles.json
        assert len(extracted["ride"]) == len(v["seats"]), vid
        for r_ext, r_cur in zip(extracted["ride"], v["seats"], strict=True):
            counts["ride_total"] += 1
            if r_ext["player_valid"]:
                counts["ride_player_valid"] += 1
            diffs = []
            if len(r_ext["camera"]) != len(r_cur["camera"]) or (
                r_ext["camera"]
                and not np.allclose(r_ext["camera"], r_cur["camera"], atol=1e-6)
            ):
                diffs.append("camera")
            if not np.allclose(r_ext["pitch"], r_cur["pitch"], atol=1e-6):
                diffs.append("pitch")
            if r_ext["camera_flags"] != r_cur["camera_flags"]:
                diffs.append("camera_flags")
            if (r_ext["acceleration"] is None) != (r_cur["acceleration"] is None) or (
                r_ext["acceleration"] is not None
                and not np.allclose(r_ext["acceleration"], r_cur["acceleration"], atol=1e-6)
            ):
                diffs.append("acceleration")
            if not np.allclose(r_ext["anchor"], r_cur["anchor"], atol=1e-5):
                diffs.append(
                    f"anchor(h3={np.round(r_ext['anchor'], 4).tolist()} "
                    f"vs cur={np.round(r_cur['anchor'], 4).tolist()})"
                )
            if diffs:
                ride_audit_diffs.append(
                    {"vehicle": vid, "seat": r_ext["label"], "diffs": diffs}
                )
            if not r_ext["track_path"]:
                source_gaps.append(
                    {
                        "vehicle": vid,
                        "seat_kind": "ride",
                        "label": r_ext["label"],
                        "player_valid": r_ext["player_valid"],
                        "gap": "empty_camera_tracks_uses_unstaged_globals_default_unit_camera_track",
                    }
                )

        # Audit every boarding seat + turret component seat + MCC verification
        for kind_name in ("ride", "board"):
            for s in extracted[kind_name]:
                if kind_name == "board":
                    counts["board_total"] += 1
                    if s["supported"]:
                        counts["board_supported"] += 1
                    else:
                        source_gaps.append(
                            {
                                "vehicle": vid,
                                "seat_kind": "boarding",
                                "label": s["label"],
                                "component": s["component"],
                                "gap": "unsupported_boarding_seat_no_player_mode_or_missing_seat_marker",
                            }
                        )
                if s["supported"] and s["track_path"]:
                    tracks_used.setdefault(s["track_path"], []).append(
                        f"{vid}:{kind_name}:{s['label']}"
                    )
                if s["component"] > 0 and s["supported"]:
                    turret_seats.append(
                        {
                            "vehicle": vid,
                            "kind": kind_name,
                            "seat_index": s["seat_index"],
                            "component": s["component"],
                            "component_path": s["component_path"],
                            "label": s["label"],
                            "track_path": s["track_path"],
                            "camera_marker": s["camera_marker"],
                            "anchor_source": s["anchor_source"],
                            "anchor_node": s["anchor_node"],
                            "anchor": [round(x, 6) for x in s["anchor"]],
                            "pitch": [round(x, 6) for x in s["pitch"]],
                            "pitch_auto_level": round(s["pitch_auto_level"], 6),
                            "has_acceleration": s["acceleration"] is not None,
                        }
                    )
                if s["supported"] and s["anchor_source"] == "component_node0":
                    source_gaps.append(
                        {
                            "vehicle": vid,
                            "seat_kind": kind_name,
                            "label": s["label"],
                            "component": s["component"],
                            "camera_marker": s["camera_marker"],
                            "gap": "missing_camera_marker_resolved_to_component_node0_per_objects_cpp_919",
                            "anchor": [round(x, 6) for x in s["anchor"]],
                        }
                    )

                if verify_mcc and s["supported"]:
                    comp_path = s["component_path"]
                    tag_idx = s["tag_seat_index"]
                    mcc_seat = None
                    matched_map = None
                    for mn, mdata in mcc_maps.items():
                        if comp_path in mdata["vehi"]:
                            mcc_seat = mdata["vehi"][comp_path][tag_idx]
                            matched_map = mn
                            break
                    if mcc_seat is None:
                        counts["mcc_seats_unmatched_tag"] += 1
                    else:
                        assert (mcc_seat["flags"] & ~0x8000) == (s["flags"] & ~0x8000), (
                            vid,
                            s["label"],
                            matched_map,
                            hex(mcc_seat["flags"]),
                            hex(s["flags"]),
                        )
                        assert mcc_seat["camera_flags"] == s["camera_flags"], (vid, s["label"])
                        assert np.allclose(mcc_seat["pitch"], s["pitch"], atol=1e-6), (
                            vid,
                            s["label"],
                        )
                        assert abs(mcc_seat["pitch_auto_level"] - s["pitch_auto_level"]) < 1e-6
                        assert np.allclose(
                            mcc_seat["pitch_springs"], s["pitch_springs"], atol=1e-6
                        )
                        assert mcc_seat["tracks"] == [s["track_path"]], (
                            vid,
                            s["label"],
                            mcc_seat["tracks"],
                            s["track_path"],
                        )
                        if s["acceleration"] is None:
                            assert mcc_seat["acceleration"] is None, (vid, s["label"])
                        else:
                            assert mcc_seat["acceleration"] is not None
                            assert np.allclose(
                                mcc_seat["acceleration"], s["acceleration"], atol=1e-6
                            ), (vid, s["label"])
                        counts["mcc_seats_verified"] += 1

    biped_cam = extract_biped_camera()
    tracks_used.setdefault(biped_cam["track_path"], []).append("biped:mp_masterchief")

    track_summary = {}
    for tp in sorted(tracks_used):
        pts = camera_track(tp)
        assert len(pts) >= 4, tp
        mcc_map = None
        if verify_mcc:
            tag_pts = _tag(tp + ".camera_track")["control points"]
            for mn, mdata in mcc_maps.items():
                if tp in mdata["trak"]:
                    mcc_pts = mdata["trak"][tp]["control_points"]
                    assert len(mcc_pts) == len(tag_pts), (tp, mn)
                    for a, b in zip(tag_pts, mcc_pts, strict=True):
                        assert np.allclose(a["position"], b["position"], atol=1e-6), tp
                        assert np.allclose(a["orientation"], b["orientation"], atol=1e-6), tp
                    mcc_map = mn
                    counts["mcc_tracks_verified"] += 1
                    break
            assert mcc_map is not None, f"Track {tp} not verified in MCC maps"
        track_summary[tp] = {
            "control_points": len(pts),
            "mcc_verified_map": mcc_map,
            "used_by": tracks_used[tp],
        }

    # Verify pack() produces a valid, non-destructive sandbox overlay on an in-memory copy
    sandbox = json.loads((ASSETS / "sandbox.json").read_bytes())
    packed_counts = pack(sandbox, rigs=rigs, boarding=boarding)
    assert packed_counts["ride_seats"] == counts["ride_player_valid"]
    assert packed_counts["board_seats"] == counts["board_supported"]
    assert not ride_audit_diffs, ride_audit_diffs

    return {
        "counts": counts,
        "packed_counts": packed_counts,
        "camera_fields": list(CAMERA_FIELDS),
        "ride_audit_diffs": ride_audit_diffs,
        "tracks": track_summary,
        "turret_seats": turret_seats,
        "biped_camera": biped_cam,
        "source_gaps": source_gaps,
        "vehicles": vehicles_out,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-mcc", action="store_true", help="Skip MCC .map binary verification")
    parser.add_argument(
        "--write",
        action="store_true",
        help="Write personal audit JSON to work/seat_camera_data/audit.json",
    )
    parser.add_argument("--json", action="store_true", help="Print compact summary JSON")
    args = parser.parse_args(argv)

    report = audit_all(verify_mcc=not args.no_mcc)
    if args.write:
        out_dir = ROOT / "seat_camera_data"
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / "audit.json"
        out_path.write_text(json.dumps(report, indent=2), encoding="utf8")

    c = report["counts"]
    if args.json:
        print(json.dumps(report))
    else:
        print(
            f"PASS seat_camera_data: {c['vehicles']} vehicles, "
            f"{c['ride_player_valid']}/{c['ride_total']} player-valid ride seats, "
            f"{c['board_supported']}/{c['board_total']} player-supported boarding seats, "
            f"{c['mcc_seats_verified']} seats & {c['mcc_tracks_verified']}/{len(report['tracks'])} "
            f"tracks byte-verified against MCC .map, "
            f"{len(report['ride_audit_diffs'])} ride diffs, "
            f"{len(report['turret_seats'])} turret component seats, "
            f"{len(report['source_gaps'])} documented source gaps"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
