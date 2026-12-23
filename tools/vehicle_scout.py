"""Extract processed Halo 3 alien_scout and anti-gravity vehicle data from local tags and cache maps."""
import json
import mmap
import struct
from functools import lru_cache
from pathlib import Path

import numpy as np
from blam import BASE, Tag
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC

SCOUT_MAPS = ("riverworld.map", "shrine.map", "deadlock.map", "snowbound.map")

_SPEED_KEYS = (
    "maximum forward speed",
    "maximum reverse speed",
    "speed acceleration",
    "speed deceleration",
    "maximum left slide",
    "maximum right slide",
    "slide acceleration",
    "slide deceleration",
)

_BOOST_KEYS = (
    "boost peak power",
    "boost rise power",
    "boost peak time",
    "boost fall power",
    "dead time",
)

_DAMAGE_ERROR_KEYS = (
    "default state error",
    "minor damage error",
    "medium damage error",
    "major damage error",
    "destroyed state error",
)


@lru_cache(None)
def _tag(path):
    return Tag(BASE / path).parse()


def _matrix(entry, index):
    if index == -1:
        return np.eye(4)
    return np.array(entry["bind_transforms"]).reshape(-1, 4, 4)[index].T


def _marker_pos(entry, row):
    tr = np.eye(4)
    tr[:3, 3] = row["translation"]
    tr[:3, :3] = quat_to_mat3(row["rotation"])
    return (_matrix(entry, row["node"]) @ tr)[:3, 3].tolist()


def _speed_fn(block):
    return {
        "minimum": float(block["min anti gravity engine speed"]),
        "maximum": float(block["max anti gravity engine speed"]),
        "response": float(block["engine speed acceleration"]),
        "speed_scale": float(block["maximum vehicle speed"]),
    }


def _match_processed_scout(pt, hp, unit):
    """Locate the cache-processed alien_scout, havok_vehicle_physics and antigrav records.

    Verifies all unchanged authored fields before accepting Tool-processed values
    (radians for steering/animation angles, turning_scale default 1.0 on Wraith,
    gravity_scale default 1.0, and resolved damage_source_region_index).
    """
    speeds = struct.pack("<8f", *(pt[k] for k in _SPEED_KEYS))
    steering = pt["steering control"]
    expected_steering = (
        float(np.deg2rad(steering["overdampen cusp angle"])),
        float(steering["overdampen exponent"]),
    )
    expected_control = int(pt["specific type"])
    expected_drag = (float(pt["drag coeficient"]), float(pt["constant deceleration"]))
    expected_gear = tuple(float(x) for x in pt["gear rotation speed"])
    expected_anim = (
        float(pt["steering animation"]["interpolation scale"]),
        float(np.deg2rad(pt["steering animation"]["max angle"])),
    )
    hp_sig = struct.pack(
        "<2f",
        hp["anti_gravity_bank_lift"],
        hp["steering_bank_reaction_scale"],
    )
    ag_rows = hp["anti gravity points"]
    ag0 = ag_rows[0]
    ag0_sig = struct.pack(
        "<6f",
        ag0["antigrav strength"],
        ag0["antigrav offset"],
        ag0["antigrav height"],
        ag0["antigrav damp factor"],
        ag0["antigrav normal k1"],
        ag0["antigrav normal k0"],
    )
    expected_boost = tuple(float(unit["boost"][k]) for k in _BOOST_KEYS)

    scout_matches = set()
    physics_matches = set()
    region_matches = set()

    for name in SCOUT_MAPS:
        path = MCC / "halo3/maps" / name
        if not path.is_file():
            continue
        with path.open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as buf:
            pos = buf.find(speeds)
            while pos >= 0:
                base = pos - 8
                if base >= 0 and base + 0x70 <= len(buf):
                    st = struct.unpack_from("<2f", buf, base)
                    ctrl, cam = struct.unpack_from("<bB", buf, base + 0x28)
                    drag, min_dec, turn_scale = struct.unpack_from("<3f", buf, base + 0x2C)
                    gear = struct.unpack_from("<2f", buf, base + 0x60)
                    anim = struct.unpack_from("<2f", buf, base + 0x68)
                    if (
                        ctrl == expected_control
                        and np.allclose(st, expected_steering, rtol=1e-6, atol=1e-7)
                        and np.allclose((drag, min_dec), expected_drag, rtol=1e-6, atol=1e-7)
                        and np.allclose(gear, expected_gear, rtol=1e-6, atol=1e-7)
                        and np.allclose(anim, expected_anim, rtol=1e-6, atol=1e-7)
                        and turn_scale > 0.0
                    ):
                        scout_matches.add((st[0], st[1], ctrl, cam, drag, min_dec, turn_scale, anim[0], anim[1]))
                pos = buf.find(speeds, pos + 1)

            pos = buf.find(hp_sig)
            while pos >= 0:
                hbase = pos - 0x20
                if hbase >= 0x388 and hbase + 0x70 <= len(buf):
                    ag_cnt, _, _, fr_cnt, _, _, sh_cnt = struct.unpack_from("<7i", buf, hbase + 0x3C)
                    if ag_cnt == len(ag_rows) and fr_cnt == 0 and 0 <= sh_cnt <= 8:
                        vbase = hbase - 0x388
                        boost = struct.unpack_from("<5f", buf, vbase + 0x2D8)
                        grav = struct.unpack_from("<f", buf, hbase + 0x28)[0]
                        if (
                            np.allclose(boost, expected_boost, rtol=1e-5, atol=1e-6)
                            and np.isfinite(grav)
                            and grav > 0.0
                        ):
                            physics_matches.add(grav)
                pos = buf.find(hp_sig, pos + 1)

            pos = buf.find(ag0_sig)
            while pos >= 0:
                base = pos - 8
                end = base + len(ag_rows) * 0x4C
                if base >= 0 and end <= len(buf):
                    ridxs = []
                    ok = True
                    for i, row in enumerate(ag_rows):
                        off = base + i * 0x4C
                        flags = struct.unpack_from("<I", buf, off + 4)[0]
                        vals = struct.unpack_from("<7f", buf, off + 8)
                        ridx = struct.unpack_from("<h", buf, off + 0x32)[0]
                        errs = struct.unpack_from("<5f", buf, off + 0x38)
                        exp_vals = (
                            row["antigrav strength"],
                            row["antigrav offset"],
                            row["antigrav height"],
                            row["antigrav damp factor"],
                            row["antigrav normal k1"],
                            row["antigrav normal k0"],
                            row["radius"],
                        )
                        exp_errs = tuple(row[k] for k in _DAMAGE_ERROR_KEYS)
                        if (
                            flags != (row["flags"] & 0xFFFFFFFF)
                            or not np.allclose(vals, exp_vals, rtol=1e-6, atol=1e-7)
                            or not np.allclose(errs, exp_errs, rtol=1e-6, atol=1e-7)
                        ):
                            ok = False
                            break
                        ridxs.append(ridx)
                    if ok:
                        region_matches.add(tuple(ridxs))
                pos = buf.find(ag0_sig, pos + 1)

    if len(scout_matches) != 1:
        raise ValueError(f"Expected 1 processed alien_scout block, got {len(scout_matches)}: {scout_matches}")
    if len(physics_matches) != 1:
        raise ValueError(f"Expected 1 processed havok_vehicle_physics gravity_scale, got {len(physics_matches)}")
    if len(region_matches) != 1:
        raise ValueError(f"Expected 1 processed anti_gravity region map, got {len(region_matches)}")
    return scout_matches.pop(), physics_matches.pop(), region_matches.pop()


def _model_region_names(model):
    render_ref = model.get("render model") or {}
    if render_ref.get("path"):
        rm = _tag(render_ref["path"] + ".render_model")
        return [r["name"] for r in rm.get("regions", [])]
    return []


def extract(vehicle, entry, model):
    """Build the `scout` definition payload for a `type-alien_scout` vehicle tag.

    Intended call site in `tools/extract_vehicles.py`:
        if info["kind"] == "alien_scout":
            info.update(vehicle_scout.extract(v, entry, model))
    """
    blocks = vehicle["physics types"].get("type-alien_scout") or []
    if not blocks:
        raise ValueError("Vehicle tag does not contain a type-alien_scout block")
    pt = blocks[0]
    hp = vehicle["havok vehicle physics"]
    unit = vehicle["unit"]
    if hp.get("friction points"):
        raise ValueError("alien_scout adapter expects zero friction points")
    ag_rows = hp.get("anti gravity points") or []
    if not (1 <= len(ag_rows) <= 16):
        raise ValueError(f"Expected 1..16 anti_gravity_points, got {len(ag_rows)}")

    (cusp, exponent, ctrl, cam, drag, min_dec, turn_scale, anim_scale, anim_max), grav_scale, cache_regions = (
        _match_processed_scout(pt, hp, unit)
    )

    model_regions = _model_region_names(model)
    points = []
    for i, p in enumerate(ag_rows):
        rows = entry["markers"].get(p["marker name"], [])
        if not rows:
            raise ValueError(f"Missing anti-gravity marker {p['marker name']!r}")
        row = rows[0]
        rname = p.get("damage source region name", "")
        model_idx = model_regions.index(rname) if rname and rname in model_regions else -1
        if model_idx != cache_regions[i]:
            raise ValueError(
                f"Region index mismatch for {p['marker name']!r}: model={model_idx}, cache={cache_regions[i]}"
            )
        points.append(
            {
                "pos": _marker_pos(entry, row),
                "node_pos": [float(c) for c in row["translation"]],
                "root_node": int(row["node"]) == 0,
                "flags": int(p["flags"]) & 0xFFFFFFFF,
                "strength": float(p["antigrav strength"]),
                "offset": float(p["antigrav offset"]),
                "height": float(p["antigrav height"]),
                "damping": float(p["antigrav damp factor"]),
                "normal_k1": float(p["antigrav normal k1"]),
                "normal_k0": float(p["antigrav normal k0"]),
                "radius": float(p["radius"]),
                "damage_region": int(cache_regions[i]),
                "damage_errors": [float(p[k]) for k in _DAMAGE_ERROR_KEYS],
            }
        )

    powered = unit.get("powered seats") or []
    powerup = float(powered[0]["driver powerup time"]) if powered else 0.0
    powerdown = float(powered[0]["driver powerdown time"]) if powered else 0.0
    boost_params = [float(unit["boost"][k]) for k in _BOOST_KEYS]
    unit_flags = int(unit["flags"]) & 0xFFFFFFFF

    scout = {
        "overdampen_cusp_angle": float(cusp),
        "overdampen_exponent": float(exponent),
        "forward_speed": float(pt["maximum forward speed"]),
        "reverse_speed": float(pt["maximum reverse speed"]),
        "acceleration": float(pt["speed acceleration"]),
        "deceleration": float(pt["speed deceleration"]),
        "left_speed": float(pt["maximum left slide"]),
        "right_speed": float(pt["maximum right slide"]),
        "lateral_acceleration": float(pt["slide acceleration"]),
        "lateral_deceleration": float(pt["slide deceleration"]),
        "control_type": int(ctrl),
        "camera_flags": int(cam),
        "drag": float(drag),
        "minimum_deceleration": float(min_dec),
        "turning_scale": float(turn_scale),
        "engine": _speed_fn(pt["engine gravity function"]),
        "contrail": _speed_fn(pt["contrail gravity function"]),
        "minimum_effect_rate": float(pt["gear rotation speed"][0]),
        "maximum_effect_rate": float(pt["gear rotation speed"][1]),
        "steering_interpolation_scale": float(anim_scale),
        "steering_maximum_angle": float(anim_max),
        "anti_gravity_modulation": float(hp["anti_gravity_bank_lift"]),
        "steering_scale": float(hp["steering_bank_reaction_scale"]),
        "gravity_scale": float(grav_scale),
        "driver_powerup_time": powerup,
        "driver_powerdown_time": powerdown,
        "unit_flags": unit_flags,
        "boost_params": boost_params,
        "anti_gravity_points": points,
    }
    return {"scout": scout, "unit_flags": unit_flags, "boost_params": boost_params}


if __name__ == "__main__":
    manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    rigs = manifest["models"]
    count = 0
    for path in manifest["palette_vehicles"]:
        v = _tag(path + ".vehicle")
        if not v["physics types"].get("type-alien_scout"):
            continue
        model = _tag(v["unit"]["object"]["model"]["path"] + ".model")
        out = extract(v, rigs[path], model)
        s = out["scout"]
        count += 1
        print(
            f"{Path(path).name}: type={s['control_type']} cusp={s['overdampen_cusp_angle']:.6f}rad "
            f"turn_scale={s['turning_scale']} grav={s['gravity_scale']} powerup={s['driver_powerup_time']}s "
            f"boost_flag={bool(s['unit_flags'] & (1 << 28))} ag={len(s['anti_gravity_points'])} "
            f"regions={[p['damage_region'] for p in s['anti_gravity_points']]}"
        )
    assert count == 5, f"Expected 5 alien_scout vehicles, got {count}"
