"""Extract Halo 3 alien_fighter seat power and look-rate parameters from local tags.

Mirrors the exact tag fields read by:
- units/units.cpp::unit_update_seats (`powered seats` -> `seat_accelerations`)
- game/player_control.cpp::player_control_get_controller_input
  (`yaw_rate_bounds`, `pitch_rate_bounds`, `speed_reference_bounds`, `speed_exponent`)
"""
import json
from pathlib import Path

from blam import BASE, Tag
from stage import ASSETS


def extract(v, entry, model, info):
    """Return compact flight_controls payload for alien_fighter vehicles."""
    del entry, model
    if info.get("kind") != "alien_fighter":
        return {}
    unit = v["unit"]
    powered = unit.get("powered seats") or []
    if len(powered) != 1:
        raise ValueError(f"Expected one alien_fighter powered seat entry, got {len(powered)}")
    driver = next((s for s in unit["seats"] if not (s["flags"] & 0x800) and (s["flags"] & 4)), None)
    if driver is None:
        raise ValueError("Missing alien_fighter driver seat")
    yaw_bounds = driver["yaw rate bounds"]
    pitch_bounds = driver["pitch rate bounds"]
    return {
        "flight_controls": {
            "powered_seat": [
                float(powered[0]["driver powerup time"]),
                float(powered[0]["driver powerdown time"]),
            ],
            "yaw_rate_bounds": [float(yaw_bounds[0]), float(yaw_bounds[1])],
            "pitch_rate_bounds": [float(pitch_bounds[0]), float(pitch_bounds[1])],
            "speed_reference_bounds": [
                float(driver["min speed reference"]),
                float(driver["max speed reference"]),
            ],
            "speed_exponent": float(driver["speed exponent"]),
        }
    }


if __name__ == "__main__":
    manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    rigs = manifest["models"]
    count = 0
    for path in manifest["palette_vehicles"]:
        v = Tag(BASE / (path + ".vehicle")).parse()
        if not v["physics types"].get("type-alien_fighter"):
            continue
        model = Tag(BASE / (v["unit"]["object"]["model"]["path"] + ".model")).parse()
        out = extract(v, rigs[path], model, {"kind": "alien_fighter"})
        count += 1
        print(Path(path).name, json.dumps(out))
    assert count >= 1, "Expected at least one alien_fighter vehicle"
