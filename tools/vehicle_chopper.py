"""Extract and cache-verify the Brute Chopper runtime definition."""
import json
import mmap
import struct

import numpy as np
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC

PROCESSED_CHOPPER_MAPS = ("shrine.map", "riverworld.map")


def _node_matrix(entry, index):
    if index == -1:
        return np.eye(4)
    return np.array(entry["bind_transforms"]).reshape(-1, 4, 4)[index].T


def _marker_matrix(entry, row):
    tr = np.eye(4)
    tr[:3, 3] = row["translation"]
    tr[:3, :3] = quat_to_mat3(row["rotation"])
    return _node_matrix(entry, row["node"]) @ tr


def _verify_processed_chopper(v, t):
    """Verify chopper, havok_vehicle_physics, and boost blocks against MCC maps.

    Match on unchanged authored fields and check Tool's unit conversions
    (degrees to radians for steering/turning/bank-to-turn, cosines for slope
    limits, and default gravity_scale=1.0). Never accept unverified tuning.
    """
    steering = t["steering control"]
    turning = t["turning control"]
    engine = t["engine"]
    expected_controls = [
        np.deg2rad(steering["overdampen cusp angle"]),
        steering["overdampen exponent"],
        np.deg2rad(turning["maximum left turn"]),
        np.deg2rad(turning["maximum right turn (negative)"]),
        np.deg2rad(turning["turn rate"]),
    ]
    expected_tail = [
        t["wheel circumferance"],
        t["magic turning scale"],
        t["magic turning acc"],
        t["magic turning max vel."],
        t["magic turning exponent"],
        t["bank to slide ratio"],
        t["bank slide exponent"],
        np.deg2rad(t["bank to turn ratio"]),
        t["bank turn exponent"],
        t["bank fraction"],
        t["bank rate"],
        t["wheel accel"],
        t["gyroscopic damping"],
    ]
    engine_sig = struct.pack("<2f", engine["engine moment"], engine["engine max angular velocity"])

    hp = v["havok vehicle physics"]
    hp_sig = struct.pack("<4f", *(hp[k] for k in (
        "ground friction", "ground depth", "ground damp factor", "ground moving friction")))
    expected_slopes = np.cos(np.deg2rad([hp["ground maximum slope 0"], hp["ground maximum slope 1"]]))
    tail_sig = struct.pack("<5f", *(v[k] for k in (
        "crouch transition time", "HOOJYTSU", "seat enterance acceleration scale",
        "seat exit accelersation scale", "blur speed")))
    boost = v["unit"]["boost"]
    expected_boost = [boost[k] for k in (
        "boost peak power", "boost rise power", "boost peak time", "boost fall power", "dead time")]

    chopper_matches = set()
    physics_matches = set()
    for map_name in PROCESSED_CHOPPER_MAPS:
        path = MCC / "halo3/maps" / map_name
        if not path.is_file():
            continue
        with path.open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
            at = level.find(engine_sig)
            while at >= 0:
                if at >= 20 and at + 92 <= len(level):
                    controls = struct.unpack_from("<5f", level, at - 20)
                    if np.allclose(controls, expected_controls, rtol=1e-6, atol=1e-7):
                        max_turn, _marker_id, *rest = struct.unpack_from("<fI12f", level, at + 36)
                        tail = (max_turn, *rest)
                        if np.allclose(tail, expected_tail, rtol=1e-6, atol=1e-7):
                            chopper_matches.add((controls, tail))
                at = level.find(engine_sig, at + 1)

            at = level.find(hp_sig)
            while at >= 0:
                if at >= 180 and at + 124 <= len(level) and level[at + 104:at + 124] == tail_sig:
                    hp_vals = struct.unpack_from("<10f", level, at)
                    boost_vals = struct.unpack_from("<5f", level, at - 180)
                    if (np.allclose(hp_vals[4:6], expected_slopes, rtol=1e-6, atol=1e-7)
                            and np.allclose(boost_vals, expected_boost, rtol=1e-6, atol=1e-7)):
                        physics_matches.add((hp_vals, boost_vals))
                at = level.find(hp_sig, at + 1)

    if len(chopper_matches) != 1:
        raise ValueError(f"Expected one processed chopper block, got {len(chopper_matches)}")
    if len(physics_matches) != 1:
        raise ValueError(f"Expected one processed chopper physics block, got {len(physics_matches)}")
    (controls, tail) = chopper_matches.pop()
    (hp_vals, boost_vals) = physics_matches.pop()
    return list(controls), list(tail), list(hp_vals), list(boost_vals)


def processed_chopper(v, t, entry):
    """Build the runtime chopper block, unit_flags, and boost_params.

    Called from tools/extract_vehicles.py::controls when kind == "chopper".
    """
    controls, tail, hp_vals, boost_vals = _verify_processed_chopper(v, t)
    hp = v["havok vehicle physics"]
    unit = v["unit"]

    rot_name = t["rotation marker"]
    rot_rows = entry["markers"].get(rot_name, [])
    if len(rot_rows) != 1:
        raise ValueError(f"Expected one {rot_name!r} marker on chopper, got {len(rot_rows)}")
    rot_mat = _marker_matrix(entry, rot_rows[0])
    rotation_marker = {
        "pos": rot_mat[:3, 3].tolist(),
        "forward": rot_mat[:3, 0].tolist(),
        "left": rot_mat[:3, 1].tolist(),
        "up": rot_mat[:3, 2].tolist(),
    }

    anti_gravity_points = []
    for p in hp["anti gravity points"]:
        rows = entry["markers"].get(p["marker name"], [])
        if len(rows) != 1:
            raise ValueError(f"Expected one {p['marker name']!r} marker, got {len(rows)}")
        row = rows[0]
        m = _marker_matrix(entry, row)
        anti_gravity_points.append({
            "pos": m[:3, 3].tolist(),
            "node_pos": [float(x) for x in row["translation"]],
            "is_root_node": row["node"] == 0,
            "radius": float(p["radius"]),
            "height": float(p["antigrav height"]),
            "strength": float(p["antigrav strength"]),
            "damping": float(p["antigrav damp factor"]),
            "slope": [float(p["antigrav normal k0"]), float(p["antigrav normal k1"])],
        })

    friction_node_positions = []
    for p in hp["friction points"]:
        rows = entry["markers"].get(p["marker name"], [])
        if len(rows) != 1:
            raise ValueError(f"Expected one {p['marker name']!r} marker, got {len(rows)}")
        friction_node_positions.append([float(x) for x in rows[0]["translation"]])

    powered = unit.get("powered seats", [])
    powerup = float(powered[0]["driver powerup time"]) if powered else 0.0
    powerdown = float(powered[0]["driver powerdown time"]) if powered else 0.0

    chopper = {
        "steering_control": controls[:2],
        "turning_control": controls[2:5],
        "maximum_turn_angle": tail[0],
        "lateral_force_scale": tail[1],
        "lateral_acceleration": tail[2],
        "maximum_lateral_velocity": tail[3],
        "lateral_acceleration_exponent": tail[4],
        "lateral_slip_velocity": tail[5],
        "lateral_slip_exponent": tail[6],
        "forward_slip_velocity": tail[7],
        "forward_slip_exponent": tail[8],
        "minimum_radius_scale": tail[9],
        "steering_response_rate": tail[10],
        "wheel_acceleration": tail[11],
        "damping": tail[12],
        "physics": hp_vals,
        "rotation_marker": rotation_marker,
        "anti_gravity_points": anti_gravity_points,
        "friction_node_positions": friction_node_positions,
        "powerup_seconds": powerup,
        "powerdown_seconds": powerdown,
    }
    return {
        "chopper": chopper,
        "unit_flags": unit["flags"] & 0xFFFFFFFF,
        "boost_params": boost_vals,
    }


if __name__ == "__main__":
    from blam import BASE, Tag

    manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    path = r"objects\vehicles\brute_chopper\brute_chopper"
    v = Tag(BASE / "objects/vehicles/brute_chopper/brute_chopper.vehicle").parse()
    t = v["physics types"]["type-chopper"][0]
    out = processed_chopper(v, t, manifest["models"][path])
    print(json.dumps(out, indent=2))
