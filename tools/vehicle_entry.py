"""Extract Halo 3 vehicle seat entry and boarding gates for vehicles.json."""

import math
import mmap
import struct
from functools import lru_cache

from stage import MCC

# objects/object_types.cpp::g_unit_entering_state_names
ENTER_STATES = ("enter", "enter_a", "enter_b", "enter_c", "enter_d")
_TURRET_SIG = struct.pack("<3f", 1.0, 1.0471975803375244, 1.3089969158172607)


@lru_cache(None)
def _processed_zero_max_velocity():
    """Read Tool's postprocessed entry_max_velocity default when editing tags store 0.

    Editing turret tags (machinegun_turret, plasma_cannon) leave
    maximum relative velocity at 0.0; Tool cache postprocessing writes the
    runtime limit into unit_seat::entry_max_velocity.
    """
    values = set()
    for name in ("guardian.map", "riverworld.map"):
        path = MCC / "halo3/maps" / name
        if not path.is_file():
            continue
        with path.open("rb") as fd, mmap.mmap(
            fd.fileno(), 0, access=mmap.ACCESS_READ
        ) as level:
            at = level.find(_TURRET_SIG)
            while at != -1:
                vel = struct.unpack_from("<f", level, at + 12)[0]
                if vel > 0.0:
                    values.add(vel)
                at = level.find(_TURRET_SIG, at + 1)
    assert len(values) == 1, values
    return values.pop()


def _entrance_starts(boarding, label):
    mode = boarding["modes"].get(label)
    if not mode:
        return []
    clips = boarding["clips"]
    wc_map = mode.get("weapon_classes", {})
    any_actions = wc_map.get("any", {}).get("any", {}).get("actions", {})
    starts = []
    for state in ENTER_STATES:
        clip_name = any_actions.get(state)
        if clip_name is None:
            for wt_map in wc_map.values():
                for entry in wt_map.values():
                    clip_name = entry.get("actions", {}).get(state)
                    if clip_name is not None:
                        break
                if clip_name is not None:
                    break
        if clip_name is None:
            continue
        root_start = clips[clip_name].get("root_start")
        if root_start is not None:
            starts.append([float(x) for x in root_start["pos"]])
    return starts


def extract(entry, boarding):
    """Build the compact 'entry' section for one vehicles.json class dict."""
    vid = entry["id"]
    vrow = boarding["vehicles"][vid]
    ride_seats = vrow["ride_seats"]
    boarding_seats = vrow["boarding_seats"]

    assert len(ride_seats) == len(entry["seats"]), (
        vid,
        len(ride_seats),
        len(entry["seats"]),
    )
    for ref, seat in zip(entry["seats"], ride_seats, strict=True):
        assert ref["label"] == seat["label"], (vid, ref["label"], seat["label"])
        assert int(ref["flags"]) == int(seat["flags"]), (vid, seat["label"])

    combined = sorted(
        (
            *((False, s) for s in ride_seats),
            *((True, b) for b in boarding_seats),
        ),
        key=lambda item: (item[1]["component"], item[1]["tag_seat_index"]),
    )

    per_component = {}
    for _, row in combined:
        per_component.setdefault(row["component"], []).append(row["tag_seat_index"])
    for comp, tags in per_component.items():
        assert tags == list(range(len(tags))), (vid, comp, tags)

    seats_out = []
    for is_boarding, row in combined:
        has_mode = row.get("mode") is not None and not row.get("marker_missing", False)
        vel = float(row["max_relative_velocity"])
        if vel <= 0.0:
            vel = _processed_zero_max_velocity()

        if has_mode:
            markers = [
                {
                    "pos": [float(x) for x in m["pos"]],
                    "forward": [float(x) for x in m["forward"]],
                }
                for m in row["entry_markers"][:4]
            ]
            entrances = _entrance_starts(boarding, row["label"])
        else:
            markers = []
            entrances = []

        seat_pos = (
            [float(x) for x in row["pos"]]
            if row.get("pos") is not None
            else [0.0, 0.0, 0.0]
        )
        seat_quat = (
            [float(x) for x in row["quat"]]
            if row.get("quat") is not None
            else [0.0, 0.0, 0.0, 1.0]
        )

        if is_boarding:
            ride_seat = row["target_ride_seat_index"]
            boarding_index = int(row["index"])
            linked_tag_seat = int(row["boarding_seat_tag_index"])
            if has_mode:
                assert ride_seat is not None, (vid, row["label"])
        else:
            ride_seat = int(row["index"])
            boarding_index = None
            linked_tag_seat = -1

        seats_out.append(
            {
                "component": int(row["component"]),
                "tag_seat": int(row["tag_seat_index"]),
                "ride_seat": int(ride_seat) if ride_seat is not None else None,
                "boarding": boarding_index,
                "linked_tag_seat": linked_tag_seat,
                "flags": int(row["flags"]) & 0xFFFFFFFF,
                "has_mode": bool(has_mode),
                "radius": float(row["entry_radius"]),
                "marker_angle": float(row["entry_marker_cone_angle"]),
                "unit_angle": float(row["entry_marker_facing_angle"]),
                "max_velocity": float(vel),
                "seat_pos": seat_pos,
                "seat_quat": seat_quat,
                "markers": markers,
                "entrances": entrances,
            }
        )

    # A conservative broad-phase cull only. Exact range and facing gates
    # live in units.cpp::unit_test_seat_entrance_markers.
    reach = max((math.hypot(*m["pos"]) + s["radius"]
                 for s in seats_out for m in s["markers"]), default=0.0)
    centers = {s["component"]: s["component_bound_center"] for _, s in combined}
    assert len(centers) <= 8 and sorted(centers) == list(range(len(centers)))
    bind_root = boarding["bind_root"]
    return {
        "pelvis_pos": [float(x) for x in bind_root["pos"]],
        "pelvis_quat": [float(x) for x in bind_root["quat"]],
        "seats": seats_out,
        "reach_sq": reach**2,
        "centers": [centers[i] for i in range(len(centers))],
    }
