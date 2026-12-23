"""Extract Halo 3 VTOL runtime parameters from local tags and MCC cache maps."""
import json
import mmap
import struct
from functools import lru_cache

import numpy as np
from blam import BASE, Tag
from extract_menus import decode_function_definition
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC

FLT_MAX = 3.4028234663852886e+38

# Ordered after the 3 marker string_ids in vehicle_type_vtol.cpp::vehicle_type_vtol_definition.
_POST_MARKER_KEYS = (
    "minimum rise target lag",
    "maximum rise target lag",
    "minimum up acceleration",
    "maximum up acceleration",
    "maximum turn acceleration",
    "turn acceleration gain",
    "rotor damping",
    "maximum left acceleration",
    "maximum forward acceleration",
    "lift arm pivot length",
    "drag coeficient",
    "constant deceleration",
    "magic angular acc exp",
    "magic angular acc scale",
    "magic angular acc k",
    "lift angles acc",
    "render lift angles acc",
)
_ANGLE_KEYS = (
    "full lift angle up",
    "lift dead angle up",
    "full lift angle down",
    "lift dead angle down",
)
_TURN_KEYS = (
    "maximum left turn",
    "maximum right turn (negative)",
    "turn rate",
)
_VTOL_MAPS = ("shrine.map", "sidewinder.map", "riverworld.map")


def _bind_marker(entry, name):
    rows = entry["markers"].get(name, [])
    if len(rows) != 1:
        raise ValueError(f"Expected one VTOL marker {name!r}, got {len(rows)}")
    row = rows[0]
    tr = np.eye(4)
    tr[:3, 3] = row["translation"]
    tr[:3, :3] = quat_to_mat3(row["rotation"])
    node = row["node"]
    if node >= 0:
        parent = np.array(entry["bind_transforms"]).reshape(-1, 4, 4)[node].T
        tr = parent @ tr
    return tr[:3, 3].tolist()


def _linear_function(functions, export_name, expected_import):
    row = next((f for f in functions if f["export name"] == export_name), None)
    if row is None:
        raise ValueError(f"Missing VTOL object function {export_name!r}")
    if row["import name"] != expected_import:
        raise ValueError(
            f"Unexpected import for {export_name!r}: {row['import name']!r} != {expected_import!r}"
        )
    decoded = decode_function_definition(row["default function"]["data"])
    if (
        decoded["type"] != "multipart"
        or not decoded["clamp"]
        or decoded["lower"] != 0.0
        or decoded["upper"] != 1.0
    ):
        raise ValueError(f"Unsupported VTOL mapping function {export_name!r}: {decoded}")
    parts = []
    for part in decoded["parts"]:
        kind, domain_max, slope, intercept = part
        if kind != "linear":
            raise ValueError(f"Unsupported VTOL mapping segment {export_name!r}: {part}")
        parts.append([FLT_MAX if domain_max is None else float(domain_max), float(slope), float(intercept)])
    if not parts:
        raise ValueError(f"Empty VTOL mapping function {export_name!r}")
    return parts


@lru_cache(None)
def _processed_vtol_block(turn_deg, lift_deg, tail_floats, prop_speeds):
    """Locate the 116-byte processed vehicle_type_vtol_definition in MCC cache maps.

    Match on all 19 post-angle float fields and verify the 7 angle fields match
    Tool's degree-to-radian conversion before accepting the runtime block.
    """
    expected_turn = np.deg2rad(turn_deg)
    expected_lift = np.deg2rad(lift_deg)
    tail = struct.pack("<19f", *tail_floats, *prop_speeds)
    matches = set()
    for name in _VTOL_MAPS:
        path = MCC / "halo3/maps" / name
        if not path.is_file():
            continue
        with path.open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
            at = level.find(tail)
            while at >= 0:
                base = at - 40
                if base >= 0 and base + 116 <= len(level):
                    turning = struct.unpack_from("<3f", level, base)
                    angles = struct.unpack_from("<4f", level, base + 24)
                    rest = struct.unpack_from("<19f", level, base + 40)
                    if (
                        np.allclose(turning, expected_turn, rtol=1e-6, atol=1e-8)
                        and np.allclose(angles, expected_lift, rtol=1e-6, atol=1e-8)
                    ):
                        matches.add((turning, angles + rest))
                at = level.find(tail, at + 1)
    if len(matches) != 1:
        raise ValueError(f"Expected one processed VTOL tuning block, got {len(matches)}")
    return matches.pop()


def processed_vtol(v, t, entry):
    """Extract authored VTOL runtime definition for vehicles.json."""
    hp = v["havok vehicle physics"]
    if hp["friction points"] or hp["anti gravity points"]:
        raise ValueError("VTOL adapter requires a free-flight physics definition without ground points")
    turn_block = t["turning control"]
    turn_deg = tuple(float(turn_block[k]) for k in _TURN_KEYS)
    lift_deg = tuple(float(t[k]) for k in _ANGLE_KEYS)
    tail_floats = tuple(float(t[k]) for k in _POST_MARKER_KEYS)
    prop_speeds = tuple(float(x) for x in t["prop rotation speed"])
    if len(prop_speeds) != 2:
        raise ValueError(f"Expected two VTOL prop rotation speeds, got {prop_speeds}")
    turning, params = _processed_vtol_block(turn_deg, lift_deg, tail_floats, prop_speeds)
    powered = v["unit"]["powered seats"]
    if len(powered) != 1:
        raise ValueError(f"Expected one VTOL powered seat entry, got {len(powered)}")
    seat = powered[0]
    functions = v["unit"]["object"]["functions"]
    return {
        "vtol": {
            "turning": list(turning),
            "params": list(params),
            "left_marker": _bind_marker(entry, t["left lift marker"]),
            "right_marker": _bind_marker(entry, t["right lift marker"]),
            "powered_seat": [float(seat["driver powerup time"]), float(seat["driver powerdown time"])],
            "gear_speed": _linear_function(functions, "gear_speed", "engine_rpm"),
            "gear_power": _linear_function(functions, "gear_power", "driver_seat_power"),
        }
    }


if __name__ == "__main__":
    manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    rigs = manifest["models"]
    found = 0
    for path in manifest["palette_vehicles"]:
        v = Tag(BASE / (path + ".vehicle")).parse()
        vtol_blocks = v["physics types"].get("type-vtol", [])
        if not vtol_blocks:
            continue
        out = processed_vtol(v, vtol_blocks[0], rigs[path])
        found += 1
        print(path, json.dumps(out, indent=2))
    assert found >= 2, f"Expected hornet and hornet_lite, found {found}"
