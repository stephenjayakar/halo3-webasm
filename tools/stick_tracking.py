"""Extract real Halo 3 analog-gamepad aim-assist tracking tag constants for verification.

Reads only local staged Halo 3 tags (`globals/globals.globals`, `mp_masterchief.biped`,
`mp_masterchief.model`, `.weapon` tags, `.vehicle` tags) and mirrors the exact constants
used by `source/game/aim_assist.cpp` and `source/game/player_control.cpp`:
  - `globals/globals.globals`: `magnetism friction`, `magnetism adhesion`,
    `inconsequential target scale` (`s_player_control_constants::aim_assist_scale`)
  - `mp_masterchief.biped` & `mp_masterchief.model`: `bounding radius`, `autoaim width`,
    `model.flags`, and `model.targets`
  - All sandbox `.weapon` tags: `flags`, `secondary flags`, `weapon aim assist`,
    `magnification levels`, `magnification range`, `tracking`
  - All vehicle `.vehicle` tags & models: `vehicle.flags`, `unit.flags`, `model.flags`
"""

import argparse
import json
from pathlib import Path

from blam import BASE, Tag
from stage import ASSETS


def extract_globals():
    """Extract `player control[0]` magnetism and inconsequential-target constants."""
    g = Tag(BASE / "globals/globals.globals").parse()
    pc = g["player control"][0]
    return {
        "magnetism_friction": float(pc["magnetism friction"]),
        "magnetism_adhesion": float(pc["magnetism adhesion"]),
        "inconsequential_target_scale": float(pc["inconsequential target scale"]),
    }


def extract_biped():
    """Extract `mp_masterchief.biped` & `mp_masterchief.model` aim-assist fields."""
    bipd_path = next(BASE.rglob("mp_masterchief.biped"))
    bipd = Tag(bipd_path).parse()
    obj = bipd["unit"]["object"]
    model = Tag(BASE / (obj["model"]["path"] + ".model")).parse()
    targets = []
    for idx, t in enumerate(model["targets"]):
        lock = t.get("lock-on data") or {}
        targets.append(
            {
                "index": idx,
                "marker_name": str(t["marker name"]),
                "size": float(t["size"]),
                "cone_angle": float(t["cone angle"]),
                "targeting_relevance": float(t["targeting relevance"]),
                "flags": int(lock.get("flags", 0)),
                "lock_on_distance": float(lock.get("lock on distance", 0.0)),
            }
        )
    return {
        "bounding_radius": float(obj["bounding radius"]),
        "autoaim_width": float(bipd["autoaim width"]),
        "unit_flags": int(bipd["unit"]["flags"]),
        "model_flags": int(model["flags"]),
        "targets": targets,
    }


def extract_weapons():
    """Extract aim-assist, zoom, and flag fields from all sandbox weapons."""
    sb = json.loads((ASSETS / "sandbox_data.json").read_bytes())
    weapons = {}
    for name, w in sb["weapons"].items():
        aa = w["weapon aim assist"]
        weapons[name] = {
            "flags": int(w["flags"]),
            "secondary_flags": int(w["secondary flags"]),
            "autoaim_angle": float(aa["autoaim angle"]),
            "autoaim_range": float(aa["autoaim range"]),
            "autoaim_falloff_range": float(aa["autoaim falloff range"]),
            "magnetism_angle": float(aa["magnetism angle"]),
            "magnetism_range": float(aa["magnetism range"]),
            "magnetism_falloff_range": float(aa["magnetism falloff range"]),
            "zoom_level_count": int(w["magnification levels"]),
            "zoom_magnification_min": float(w["magnification range"][0]),
            "zoom_magnification_max": float(w["magnification range"][1]),
            "melee_only": bool(int(w["flags"]) & (1 << 24)),
            "zoom_required": bool(int(w["flags"]) & (1 << 5)),
            "no_unzoomed_magnetism": bool(int(w["secondary flags"]) & 1),
        }
    return weapons


def extract_vehicles():
    """Extract aim-assist model/unit/vehicle flags across all staged vehicles."""
    vm = json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]
    vehicles = {}
    for vpath in sorted(vm):
        vtag = Tag(BASE / (vpath + ".vehicle")).parse()
        mpath = vtag["unit"]["object"]["model"]["path"] + ".model"
        mtag = Tag(BASE / mpath).parse()
        vehicles[vpath] = {
            "vehicle_flags": int(vtag["flags"]),
            "unit_flags": int(vtag["unit"]["flags"]),
            "model_flags": int(mtag["flags"]),
            "inconsequential": bool(int(mtag["flags"]) & 0x10),
            "target_count": len(mtag["targets"]),
        }
    return vehicles


def build_manifest():
    """Build complete real-tag stick-tracking verification manifest."""
    return {
        "source": "source/game/aim_assist.cpp::aim_assist_compute_control & source/game/player_control.cpp:1185-1231",
        "globals": extract_globals(),
        "biped": extract_biped(),
        "weapons": extract_weapons(),
        "vehicles": extract_vehicles(),
    }


def main():
    parser = argparse.ArgumentParser(description="Export Halo 3 stick-tracking tag constants.")
    parser.add_argument("--out", type=Path, help="Output JSON path")
    args = parser.parse_args()
    manifest = build_manifest()
    payload = json.dumps(manifest, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(payload, encoding="utf-8")
    else:
        print(payload, end="")


if __name__ == "__main__":
    main()
