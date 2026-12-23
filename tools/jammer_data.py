"""Extract Halo 3 Radar Jammer and CHUD motion-sensor parameters from local tags.

Reference sources:
- objects/equipment/jammer_equipment/jammer_equipment.equipment
- objects/equipment/jammer/jammer.equipment
- ui/chud/globals.chud_globals_definition
- objects/characters/masterchief/mp_masterchief/mp_masterchief.biped
- objects/vehicles/*/*.vehicle
"""

import argparse
import json
import sys

from blam import BASE, Tag

JAMMER_PICKUP_TAG = "objects/equipment/jammer_equipment/jammer_equipment.equipment"
JAMMER_DEPLOYED_TAG = "objects/equipment/jammer/jammer.equipment"
CHUD_GLOBALS_TAG = "ui/chud/globals.chud_globals_definition"
MP_BIPED_TAG = "objects/characters/masterchief/mp_masterchief/mp_masterchief.biped"

VEHICLE_TAGS = (
    ("banshee", "objects/vehicles/banshee/banshee.vehicle"),
    ("brute_chopper", "objects/vehicles/brute_chopper/brute_chopper.vehicle"),
    ("ghost", "objects/vehicles/ghost/ghost.vehicle"),
    ("hornet", "objects/vehicles/hornet/hornet.vehicle"),
    ("mongoose", "objects/vehicles/mongoose/mongoose.vehicle"),
    ("prowler", "objects/vehicles/mauler/mauler.vehicle"),
    ("scorpion", "objects/vehicles/scorpion/scorpion.vehicle"),
    ("warthog", "objects/vehicles/warthog/warthog.vehicle"),
    ("wraith", "objects/vehicles/wraith/wraith.vehicle"),
)

BLIP_COLOR_KEYS = (
    ("base", "blip (base)"),
    ("self", "blip (self)"),
    ("enemy", "blip (enemy)"),
    ("neutral", "blip (neutral)"),
    ("friend", "blip (friend)"),
    ("ping", "blip (ping)"),
    ("custom_onscreen", "blip (custom onscreen)"),
    ("custom_offscreen", "blip (custom offscreen)"),
)


def extract_jammer_config():
    """Extract pickup and deployed Radar Jammer fields from H3EK equipment tags."""
    pickup = Tag(BASE / JAMMER_PICKUP_TAG).parse()
    deployed = Tag(BASE / JAMMER_DEPLOYED_TAG).parse()

    spawners = pickup.get("spawner", [])
    assert len(spawners) == 1, f"Expected 1 jammer spawner block, got {len(spawners)}"
    spawner = spawners[0]

    noise_blocks = deployed.get("moition tracker noise", [])
    assert len(noise_blocks) == 1, f"Expected 1 noise block, got {len(noise_blocks)}"
    noise = noise_blocks[0]

    prox_blocks = deployed.get("proximity mine", [])
    assert len(prox_blocks) == 1, f"Expected 1 proximity mine block, got {len(prox_blocks)}"
    prox = prox_blocks[0]

    obj = deployed["item"]["object"]
    model = Tag(BASE / (obj["model"]["path"] + ".model")).parse()
    body_vitality = 0.0
    damage_blocks = model.get("new damage info", [])
    if damage_blocks:
        body_vitality = float(damage_blocks[0]["body"]["maximum vitality"])

    return {
        "pickup": {
            "charges": int(pickup["charges"]),
            "spawn_radius": float(spawner["spawn radius"]),
            "spawn_z_offset": float(spawner["spawn z offset"]),
            "spawn_area_radius": float(spawner["spawn area radius"]),
            "spawn_velocity": float(spawner["spawn velocity"]),
            "spawn_type": int(spawner["type"]),
        },
        "deployed": {
            "charges": int(deployed["charges"]),
            "duration": float(deployed["duration"]),
            "danger_radius": float(deployed["danger radius"]),
            "body_vitality": body_vitality,
            "bounding_radius": float(obj["bounding radius"]),
            "bounding_offset": [float(c) for c in obj["bounding offset"]],
            "orbit": {
                "arm_time": float(noise["arm time"]),
                "noise_radius": float(noise["noise radius"]),
                "noise_count": int(noise["noise count"]),
                "flash_radius": float(noise["flash radius"]),
            },
            "proximity_mine": {
                "arm_time": float(prox["arm time"]),
                "self_destruct_time": float(prox["self destruct time"]),
                "trigger_time": float(prox["trigger time"]),
                "trigger_velocity": float(prox["trigger velocity"]),
            },
        },
    }


def extract_motion_sensor_chud():
    """Extract c_chud_motion_sensor draw parameters from ui/chud/globals."""
    cg = Tag(BASE / CHUD_GLOBALS_TAG).parse()
    skin0 = cg["skins"][0]
    curv0 = skin0["curvature infos"][0]

    blip_radius = [
        float(cg["medium blip scale"]),
        float(cg["small blip scale"]),
        float(cg["large blip scale"]),
        float(cg["max age size"]),
        float(cg["size power"]),
        float(cg["alpha power"]),
    ]

    jammer_flash_skins = [
        {
            "skin_type": int(s["type"]),
            "damage_effect": s["jammer damage"]["path"] if s.get("jammer damage") else None,
            "damage_sound": (
                s["jammer damage sound"]["path"] if s.get("jammer damage sound") else None
            ),
        }
        for s in cg["skins"]
    ]

    return {
        "blip_radius": blip_radius,
        "origin": [float(curv0["sensor origin"][0]), float(curv0["sensor origin"][1])],
        "sensor_radius": float(curv0["sensor radius"]),
        "blip_forward_scale": float(curv0["blip radius"]),
        "colors": {name: int(skin0[tag_key]) & 0xFFFFFFFF for name, tag_key in BLIP_COLOR_KEYS},
        "jammer_flash_skins": jammer_flash_skins,
    }


def extract_unit_blip_sizes():
    """Extract unit_definition::motion_sensor_blip_size for biped and vehicles."""
    sizes = {}
    biped_path = BASE / MP_BIPED_TAG
    if biped_path.exists():
        sizes["biped"] = int(Tag(biped_path).parse()["unit"]["motion sensor blip size"])
    for key, rel in VEHICLE_TAGS:
        path = BASE / rel
        if path.exists():
            sizes[key] = int(Tag(path).parse()["unit"]["motion sensor blip size"])
    return sizes


def extract_all():
    """Return the complete Halo 3 jammer + motion sensor tag payload."""
    return {
        "jammer": extract_jammer_config(),
        "chud": extract_motion_sensor_chud(),
        "unit_blip_sizes": extract_unit_blip_sizes(),
    }


def patch_widgets_motion_sensor(motion_sensor):
    """Augment extract_widgets.py's motion_sensor dict with age-fade tag constants."""
    chud = extract_motion_sensor_chud()
    motion_sensor["blip_radius_table"] = [round(v, 4) for v in chud["blip_radius"]]
    return motion_sensor


def patch_sandbox_motion_sensor(sandbox):
    """Augment extract_sandbox.py's payload with jammer and unit blip-size fields."""
    data = extract_all()
    # The node-local pill is horizontal after binding. Use the same node
    # transform as the rendered object for the damage and sensor proxies.
    from extract_physics import node_bind_transform, transform_shapes
    gear = sandbox["equipment"]["jammer"]
    obj = gear["deployed"]["object"]
    model = Tag(BASE / (obj["model"] + ".model")).parse()
    render = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
    physics = Tag(BASE / (model["physics_model"]["path"] + ".physics_model")).parse()
    body, = physics["rigid bodies"]
    pill, = physics["pills"]
    rot, pos = node_bind_transform(render, physics["nodes"][body["node"]]["name"])
    shape = {"pill": [pill["bottom"], pill["top"], pill["capsule shape"]["radius"]]}
    transform_shapes([shape], rot, pos)
    gear["damage_pill"] = shape["pill"]
    sandbox["motion_sensor"] = {
        "blip_radius": data["chud"]["blip_radius"],
        "origin": data["chud"]["origin"],
        "sensor_radius": data["chud"]["sensor_radius"],
        "blip_forward_scale": data["chud"]["blip_forward_scale"],
        "unit_blip_sizes": data["unit_blip_sizes"],
        "jammer_flash_enabled": any(
            s["damage_effect"] is not None for s in data["chud"]["jammer_flash_skins"]
        ),
    }
    return sandbox


def verify():
    """Assert extracted Halo 3 tag invariants."""
    data = extract_all()
    orbit = data["jammer"]["deployed"]["orbit"]
    prox = data["jammer"]["deployed"]["proximity_mine"]
    chud = data["chud"]

    assert orbit["arm_time"] == 1.0, orbit
    assert orbit["noise_radius"] == 20.0, orbit
    assert orbit["noise_count"] == 20, orbit
    assert orbit["flash_radius"] == 10.0, orbit
    assert prox["self_destruct_time"] == 20.0, prox
    assert prox["arm_time"] == 21.0, prox
    assert data["jammer"]["deployed"]["charges"] == 0
    assert data["jammer"]["deployed"]["body_vitality"] == 25.0
    assert len(chud["blip_radius"]) == 6
    assert abs(chud["blip_radius"][0] - 1.0) < 1e-6
    assert abs(chud["blip_radius"][1] - 0.6) < 1e-6
    assert abs(chud["blip_radius"][2] - 1.8) < 1e-6
    assert abs(chud["blip_radius"][3] - 2.0) < 1e-6
    assert abs(chud["blip_radius"][4] - 1.0) < 1e-6
    assert abs(chud["blip_radius"][5] - 2.0) < 1e-6
    assert chud["origin"] == [55.0, 661.0]
    assert chud["sensor_radius"] == 58.0
    assert chud["blip_forward_scale"] == 4.0
    assert all(s["damage_effect"] is None for s in chud["jammer_flash_skins"])
    assert data["unit_blip_sizes"].get("biped") == 0
    for veh in ("mongoose", "warthog", "ghost", "banshee"):
        if veh in data["unit_blip_sizes"]:
            assert data["unit_blip_sizes"][veh] == 2, (veh, data["unit_blip_sizes"][veh])
    return data


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify tag invariants")
    parser.add_argument("--json", action="store_true", help="Print extracted JSON")
    args = parser.parse_args(argv)
    data = verify() if args.check else extract_all()
    if args.json or not args.check:
        print(json.dumps(data, indent=2))
    else:
        print("PASS jammer_data: jammer + chud_globals + unit blip sizes verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
