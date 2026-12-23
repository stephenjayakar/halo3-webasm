"""Extract real Halo 3 player look constants, seat bounds, weapon throttling, and PC settings.

Reads only local staged Halo 3 tags (`globals/globals.globals`, `mp_masterchief.biped`,
palette `.vehicle` + child turret tags, `.weapon` tags) and mirrors the exact PC config
defaults and controller sensitivity tables from the supplied decompilation:
  - `port/sdk/runtime/port_config.c` (`[input]` defaults and min/max ranges)
  - `port/sdk/input/keyboard_mouse.c` (`0.022 * 0.017453292` rad/count, 500 ms mouse aim window)
  - `source/interface/c_player_profile.cpp` (10-level horizontal/vertical sensitivity tables)
  - `source/units/vehicle_types.h` (`e_vehicle_type`, aircraft mask `148 = (1<<2)|(1<<4)|(1<<7)`)
  - `source/game/player_control.cpp` (`player_control_get_controller_input`,
    `player_control_modify_desired_angles_internal`, `user_currently_piloting_aircraft`)
"""

import argparse
import json
from pathlib import Path

from blam import BASE, Tag
from stage import ASSETS

BOARDING_FLAG = 0x800

# source/units/vehicle_types.h: enum e_vehicle_type
VEHICLE_TYPE_BY_BLOCK = {
    "type-human_tank": 0,
    "type-human_jeep": 1,
    "type-human_boat": 2,
    "type-alien_scout": 3,
    "type-alien_fighter": 4,
    "type-turret": 5,
    "type-mantis": 6,
    "type-vtol": 7,
    "type-chopper": 8,
    "type-guardian": 9,
}
VEHICLE_TYPE_NONE = 11
# source/game/player_control.cpp:619: ((1 << vehicle_get_type(vehicle_index)) & 148) != 0
AIRCRAFT_VEHICLE_TYPE_MASK = 148

# source/interface/c_player_profile.cpp:923-926
PROFILE_VERTICAL_SENSITIVITY = [40.0, 50.0, 60.0, 70.0, 80.0, 90.0, 100.0, 110.0, 120.0, 130.0]
PROFILE_HORIZONTAL_SENSITIVITY = [80.0, 100.0, 120.0, 140.0, 160.0, 180.0, 200.0, 220.0, 240.0, 260.0]


def vehicle_type_of(vehicle_tag):
    """Return `e_vehicle_type` matching `vehicle_get_type()` in the supplied engine."""
    ptypes = vehicle_tag.get("physics types") or {}
    for block_name, type_id in VEHICLE_TYPE_BY_BLOCK.items():
        if ptypes.get(block_name):
            return type_id
    return VEHICLE_TYPE_NONE


def extract_constants():
    """Extract `s_player_control_constants` + `@player information` from `globals.globals`."""
    g = Tag(BASE / "globals/globals.globals").parse()
    pc = g["player control"][0]
    pi = g["@player information"][0]
    zoom_range = pi["binoculars zoom range"]
    look_fn = [float(row["scale"]) for row in pc["look function"]]
    assert len(look_fn) > 1, f"Expected >1 look_function samples, got {len(look_fn)}"
    return {
        "magnetism_scale": float(pc["magnetism friction"]),
        "magnetism_limit": float(pc["magnetism adhesion"]),
        "look_default_pitch_rate": float(pc["look default pitch rate"]),
        "look_default_yaw_rate": float(pc["look default yaw rate"]),
        "look_acceleration_threshold": float(pc["look peg threshold [0,1]"]),
        "look_yaw_acceleration_time": float(pc["look yaw acceleration time"]),
        "look_yaw_acceleration_scale": float(pc["look yaw acceleration scale"]),
        "look_pitch_acceleration_time": float(pc["look pitch acceleration time"]),
        "look_pitch_acceleration_scale": float(pc["look pitch acceleration scale"]),
        "recenter_scale": float(pc["look autolevelling scale"]),
        "stun_turning_penalty": float(pi["stun turning penalty"]),
        "player_zoom_magnification_min": float(zoom_range[0]),
        "player_zoom_magnification_max": float(zoom_range[1]),
        "player_zoom_level_count": int(pi["binoculars zoom count"]),
        "minimum_autolevelling_ticks": int(pc["minimum autolevelling ticks"]),
        "look_function": look_fn,
    }


def extract_biped_camera():
    """Extract on-foot `unit camera` from `mp_masterchief.biped`."""
    matches = list(BASE.rglob("mp_masterchief.biped"))
    assert matches, "Missing mp_masterchief.biped in staged tags"
    uc = Tag(matches[0]).parse()["unit"]["unit camera"]
    return {
        "seat_flags": 0,
        "vehicle_type": VEHICLE_TYPE_NONE,
        "yaw_rate_bounds": [0.0, 0.0],
        "pitch_rate_bounds": [0.0, 0.0],
        "speed_reference_bounds": [0.0, 0.0],
        "speed_exponent": 0.0,
        "interpolation_ticks": 0.0,
        "left_aiming_angle": 0.0,
        "right_aiming_angle": 0.0,
        "pitch_auto_level": float(uc["pitch auto-level"]),
        "pitch_range": [float(uc["pitch range"][0]), float(uc["pitch range"][1])],
        "pitch_lower_margin": float(uc["pitch minimum spring"]),
        "pitch_upper_margin": float(uc["pitch mmaximum spring"]),
        "pitch_recenter_rate": float(uc["spring velocity"]),
        "camera_flags": int(uc["flags"]),
        "in_seat": 0,
    }


def extract_seat_look(seat, vehicle_type):
    """Extract `player_look::SeatParams` from one non-boarding `unit_seat` block."""
    uc = seat["unit camera"]
    return {
        "label": str(seat["label"]),
        "seat_flags": int(seat["flags"]),
        "vehicle_type": int(vehicle_type),
        "yaw_rate_bounds": [
            float(seat["yaw rate bounds"][0]),
            float(seat["yaw rate bounds"][1]),
        ],
        "pitch_rate_bounds": [
            float(seat["pitch rate bounds"][0]),
            float(seat["pitch rate bounds"][1]),
        ],
        "speed_reference_bounds": [
            float(seat["min speed reference"]),
            float(seat["max speed reference"]),
        ],
        "speed_exponent": float(seat["speed exponent"]),
        "interpolation_ticks": float(seat["pitch interpolation time"]),
        "left_aiming_angle": float(seat["yaw minimum"]),
        "right_aiming_angle": float(seat["yaw maximum"]),
        "pitch_auto_level": float(uc["pitch auto-level"]),
        "pitch_range": [float(uc["pitch range"][0]), float(uc["pitch range"][1])],
        "pitch_lower_margin": float(uc["pitch minimum spring"]),
        "pitch_upper_margin": float(uc["pitch mmaximum spring"]),
        "pitch_recenter_rate": float(uc["spring velocity"]),
        "camera_flags": int(uc["flags"]),
        "in_seat": 1,
    }


def extract_vehicle_seats_look(rigs, vehicle_path, component=0, out=None):
    """Collect seat look params for a vehicle and all attached child vehicles/turrets."""
    if out is None:
        out = []
    v = Tag(BASE / (vehicle_path + ".vehicle")).parse()
    vtype = vehicle_type_of(v)
    for seat in v["unit"]["seats"]:
        if seat["flags"] & BOARDING_FLAG:
            continue
        row = extract_seat_look(seat, vtype)
        row["component"] = component
        row["component_path"] = vehicle_path
        row["driver"] = bool(seat["flags"] & 4)
        row["gunner"] = bool(seat["flags"] & 8)
        row["aircraft_pilot"] = bool(
            row["driver"] and ((1 << vtype) & AIRCRAFT_VEHICLE_TYPE_MASK)
        )
        out.append(row)
    entry = rigs.get(vehicle_path, {})
    for idx, att in enumerate(entry.get("attachments", [])):
        child = att.get("child_vehicle")
        if child:
            extract_vehicle_seats_look(rigs, child, component=idx + 1, out=out)
    return out


def extract_weapon_look(weapon_tag):
    """Extract `player_look::WeaponParams` fields for one `.weapon` tag."""
    flags = int(weapon_tag["flags"])
    tpb = weapon_tag.get("support third person camera range", (0.0, 0.0))
    zoom_levels = int(weapon_tag.get("magnification levels", 0))
    zoom_range = weapon_tag.get("magnification range", (1.0, 1.0))
    barrels = weapon_tag.get("barrels") or []
    barrel_rates = []
    for b in barrels:
        fe = b.get("firing error") or {}
        barrel_rates.append(
            {
                "pitch_min": float(fe.get("min error look pitch rate", 0.0)),
                "pitch_max": float(fe.get("full error look pitch rate", 0.0)),
                "pitch_exponent": float(fe.get("look pitch error power", 0.0)),
            }
        )
    return {
        "primary_flags": flags,
        "third_person_pitch_bounds": [float(tpb[0]), float(tpb[1])],
        "zoom_level_count": zoom_levels,
        "zoom_magnification_min": float(zoom_range[0]),
        "zoom_magnification_max": float(zoom_range[1]),
        "barrels": barrel_rates,
    }


def browser_settings_schema():
    """Export real PC mouse and controller settings defaults, bounds, and aim-assist policy."""
    return {
        "defaults": {
            "raw_mouse": True,
            "mouse_sensitivity": 1.0,
            "mouse_acceleration": 0.0,
            "mouse_zoom_sensitivity": 1.0,
            "mouse_vehicle_sensitivity": 1.0,
            "invert_mouse_y": False,
            "crouch_hold": True,
            "profile_sensitivity_level": 2,
            "horizontal_look_sensitivity": 120.0,
            "vertical_look_sensitivity": 60.0,
            "joystick_preset": 0,
            "look_inverted": False,
            "flight_stick": False,
            "autolevel_enabled": False,
        },
        "ranges": {
            "mouse_sensitivity": [0.1, 10.0],
            "mouse_acceleration": [0.0, 2.0],
            "mouse_zoom_sensitivity": [0.1, 3.0],
            "mouse_vehicle_sensitivity": [0.1, 3.0],
            "profile_sensitivity_level": [0, 9],
            "joystick_preset": [0, 3],
        },
        "profile_horizontal_sensitivity": list(PROFILE_HORIZONTAL_SENSITIVITY),
        "profile_vertical_sensitivity": list(PROFILE_VERTICAL_SENSITIVITY),
        "pc_mouse_constants": {
            "degrees_per_count_at_1": 0.022,
            "radians_per_degree": 0.017453292,
            "radians_per_count_at_1": 0.022 * 0.017453292,
            "raw_yaw_scale": 0.47746482,
            "raw_pitch_scale": 0.95492965,
            "acceleration_speed_factor": 0.1,
            "acceleration_max_gain": 6.0,
            "precision_scale": 0.25,
            "default_pitch_limit_rad": 1.492256522,
        },
        "aim_assist_policy": {
            "mouse_aiming_window_ms": 500,
            "raw_mouse_look_magnetism": False,
            "stick_look_magnetism_within_mouse_window": False,
            "stick_look_magnetism_outside_mouse_window": True,
            "bullet_magnetism_and_red_reticle": True,
            "source": "source/game/player_control.cpp:1213-1214 & port/sdk/input/keyboard_mouse.c:414-419",
        },
        "aircraft_vehicle_type_mask": AIRCRAFT_VEHICLE_TYPE_MASK,
        "vehicle_types": dict(VEHICLE_TYPE_BY_BLOCK),
    }


def build_manifest():
    """Build complete player-look manifest from local staged Halo 3 tags."""
    vehicle_manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    rigs = vehicle_manifest["models"]
    vehicles = {}
    for path in vehicle_manifest["palette_vehicles"]:
        vehicles[path] = extract_vehicle_seats_look(rigs, path)

    weapons = {}
    for wpath in sorted(BASE.rglob("*.weapon")):
        rel = str(wpath.relative_to(BASE)).replace("\\", "/")[:-7]
        weapons[rel] = extract_weapon_look(Tag(wpath).parse())

    return {
        "version": 1,
        "constants": extract_constants(),
        "biped_camera": extract_biped_camera(),
        "browser_settings": browser_settings_schema(),
        "vehicles": vehicles,
        "weapons": weapons,
    }


def pack(out, boarding):
    """Match the player-control records to the actual motor seats and carried inventory."""
    cameras = {}
    for vehicle in out["vehicle_defs"]:
        data = boarding["vehicles"][vehicle["id"]]
        for role, seats in vehicle["seating"].items():
            for motor, row in zip(seats, data["ride_seats" if role == "ride" else "boarding_seats"], strict=True):
                if motor is None:
                    continue
                path = row["component_path"]
                if path not in cameras:
                    v = Tag(BASE / (path + ".vehicle")).parse()
                    cameras[path] = [
                        extract_seat_look(seat, vehicle_type_of(v)) for seat in v["unit"]["seats"]
                    ]
                params = cameras[path][row["tag_seat_index"]]
                assert params["label"] == motor["label"] and params["seat_flags"] == motor["flags"]
                motor["look"] = params

    weapons = {}
    for name, w in {**out["weapons"], **out.get("objective_weapons", {})}.items():
        definition = extract_weapon_look(Tag(BASE / w["source"]).parse())
        barrels = definition.pop("barrels")
        # weapon_get_pitch_throttling reads barrel 0 on each hand. The second
        # hand's definition and live error are resolved when sampling input.
        for key in ("pitch_min", "pitch_max", "pitch_exponent"):
            definition[key] = [barrels[0][key] if barrels else 0.0, 0.0]
        definition["primary_flags"] &= 0xFFFFFFFF
        weapons[name] = definition
    from extract_controls import processed

    controls = out["globals"]["player control"][0]
    hold, threshold = processed(controls)
    controls["minimum action hold time"] = hold
    controls["pegged zoom supression threshold"] = threshold
    out["player_look"] = {
        "constants": extract_constants(),
        "biped_camera": extract_biped_camera(),
        "weapons": weapons,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, help="Optional output JSON path")
    args = parser.parse_args()
    data = build_manifest()
    encoded = json.dumps(data, indent=2)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(encoded + "\n", encoding="utf-8")
        print(
            f"Wrote {args.out} ({len(data['vehicles'])} vehicles, "
            f"{sum(len(v) for v in data['vehicles'].values())} seats, "
            f"{len(data['weapons'])} weapons)"
        )
    else:
        print(encoded)


if __name__ == "__main__":
    main()
