"""Export tag data, join scenario resources with palettes and verify against MCC."""

import mmap
import struct
from collections import Counter

import numpy as np
from base_maps import MAPS
from blam import BASE, ROOT, Tag, dump
from catalog import LIFTS
from stage import MCC


def world_transform(placement):
    # Same orientation as matrix4x3_rotation_from_angles in matrix_math.cpp.
    yaw, pitch, roll = placement["object data"]["rotation"]
    cy, cp, cr = np.cos([yaw, pitch, roll])
    sy, sp, sr = np.sin([yaw, pitch, roll])
    return np.array([
        [cp * cy, -cp * sy, -sp],
        [-sr * sp * cy + cr * sy, sr * sp * sy + cr * cy, -sr * cp],
        [cr * sp * cy + sr * sy, -cr * sp * sy + sr * cy, cr * cp],
    ])


def field_world(obj, shape, marker, phantom, node_offset):
    R = world_transform(obj)
    origin = np.asarray(obj["object data"]["position"])
    scale = obj["object data"]["scale"] or 1.0
    x, y, z, w = marker["rotation"]
    direction = R @ np.array(
        [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)]
    )
    assert abs(np.linalg.norm(direction) - 1) < 1e-4

    def pos(p):
        return (origin + scale * (R @ (node_offset + p))).tolist()

    result = {
        "marker": pos(marker["translation"]),
        "direction": direction.tolist(),
        "direction_cap_vector": (direction * phantom["direction max vel"]).tolist(),
    }
    if "capsule shape" in shape:
        return result
    if "convex transform shape" in shape:
        transform = shape["convex transform shape"]
        result.update(
            center=pos(transform["translation"]),
            axes=[(R @ transform["rotation " + axis]).tolist() for axis in "ijk"],
            half_extents=(scale * np.array(shape["half extents"])).tolist(),
        )
    else:
        result.update(
            center=pos(shape["aabb center"]),
            axes=R.T.tolist(),
            half_extents=(scale * np.array(shape["aabb half extents"])).tolist(),
        )
    return result


# Scenario crate palette IDs hosting unit/vehicle phantom accelerations.
# No map-wide death plane is authored for Isolation or Sandtrap.
FIELDS = {
    "guardian": ("kill_drop", LIFTS),
    "valhalla": ("kill_happy_place", ["man_cannon_river", "man_cannon_river_short"]),
    "construct": ("kill_bottom", ["construct_lift_lg", "construct_lift_sm"]),
    "epitaph": ("kill_drop", ["holy_light_main", "holy_light_side", "holy_jump_pad"]),
    "high_ground": ("kill_water2", []),
    "isolation": (None, ["launch_tube", "launch_tube_opp"]),
    "last_resort": ("kill_safety_net", []),
    "narrows": ("kill_drop", ["man_cannon_chill"]),
    "sandtrap": (None, ["sand_jump_pad"]),
    "snowbound": ("kill_drop", []),
    "the_pit": ("kill_drop", ["cyber_pad"]),
}
LEVELS = {key: (info.scenario, *FIELDS[key]) for key, info in MAPS.items()}


def stem(path):
    return path.split("\\")[-1]


def verify(m, rows, key):
    def pack(o):
        if key == "trigger volumes":
            v = o["position"] + o["extents"]
        else:
            v = o["object data"]["position"] + o["object data"]["rotation"]
        return struct.pack("<6f", *v)

    if not rows:
        return {"verified": 0}
    # Scenario object transforms are also found in the embedded Forge
    # variant. Only accept a table matching every element and palette ID.
    a = m.find(pack(rows[0]))
    while a >= 0:
        if len(rows) == 1:
            stride = 0
            break
        b = m.find(pack(rows[1]), a + 24, a + 512)
        if b > a and all(m[a+i*(b-a):a+i*(b-a)+12] == pack(o)[:12] for i, o in enumerate(rows)):
            stride = b - a
            break
        a = m.find(pack(rows[0]), a + 1)
    assert a > 0, (key, 'no matching MCC table')
    for i, o in enumerate(rows):
        p = a + i * stride
        if m[p:p+24] != pack(o):
            # Snowbound airlock_field_cave has a 1 ULP difference in
            # serialized yaw. Use the processed cache value for that field.
            assert key == "crates" and stem(o["path"]) == "airlock_field_cave", (key, i)
            actual = struct.unpack_from("<3f", m, p + 12)
            expected = o["object data"]["rotation"]
            np.testing.assert_array_max_ulp(np.float32(actual), np.float32(expected), maxulp=1)
            o["object data"]["rotation"] = actual
        assert m[p:p+24] == pack(o), (key, i)
        if key != "trigger volumes":
            assert struct.unpack_from("<h", m, p - 8)[0] == o["type"]
    return {"first_xyz_offset": a, "stride": stride, "verified": len(rows)}


def placements(tags, level="guardian"):
    name, drop_id, lift_ids = LEVELS[level]
    directory = BASE / "levels/multi" / name
    out = ROOT / level
    out.mkdir(parents=True, exist_ok=True)
    def res(kind):
        return tags[
            str(
                (
                    directory / "resources" / (name + ".scenario_" + kind + "_resource")
                ).relative_to(BASE)
            )
        ]

    sc = tags[str((directory / (name + ".scenario")).relative_to(BASE))]
    assert sc["map id"] == MAPS[level].id
    pl = {}
    proof = {}
    counts = {}
    with (
        (MCC / "halo3/maps" / (name + ".map")).open("rb") as fd,
        mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as m,
    ):
        for kind, key, palette, output in [
            ("weapons", "weapons", "weapon", "weapons"),
            ("vehicles", "vehicles", "vehicle", "vehicles"),
            ("equipment", "equipments", "equipment", "equipment"),
            ("scenery", "scenerys", "scenery", "scenery"),
            ("scenery", "crates", "crate", "crates"),
            ("trigger_volumes", "trigger volumes", None, "trigger volumes"),
        ]:
            resource = res(kind)
            rows = resource[key]
            if palette:
                for x in rows:
                    x["path"] = resource[palette + " palette"][x["type"]]["name"]["path"]
            proof[output] = verify(m, rows, key)
            proof[output]["main_scenario_xyz_matches"] = sum(
                (x if palette is None else x["object data"])["position"]
                == (y if palette is None else y["object data"])["position"]
                for x, y in zip(rows, sc[output])
            )
            if palette:
                pl[output] = rows
                counts[output] = Counter(stem(x["path"]) for x in pl[output])
            else:
                pl[output] = rows
    pl["player starting locations"] = sc["player starting locations"]
    pl["player starting profile"] = sc["player starting profile"]
    pl["object names"] = res("scenery")["names"]
    pl["editor folders"] = res("scenery")["editor folders"]
    pl["respawns"] = [
        x
        for x in pl["scenery"]
        if stem(x["path"]) in ("respawn_point", "respawn_point_invisible")
    ]
    pl["initial spawns"] = [
        x for x in pl["scenery"] if x["path"].endswith("_initial_spawn_point")
    ]
    drop = next((x for x in pl["trigger volumes"] if x["name"] == drop_id), None)
    assert drop or drop_id is None
    pl["local_north"] = sc["local north"]
    pl["kill_drop"] = drop
    pl["budget"] = sc["sandbox budget"]
    # Broad-phase floor for navigation and cleanup. Local kill boxes also
    # need their footprint checked (e.g. the beach on High Ground).
    safe_bottom = min(x["position"][2] for x in pl["trigger volumes"] if x["name"] == "safe_zone")
    pl["kill_drop_top_z"] = (drop["position"][2] + drop["extents"][2]
                             if drop and level not in ("high_ground", "snowbound") else safe_bottom)
    print(proof, pl["kill_drop_top_z"])
    print(
        "Slayer",
        [
            (x["multiplayer data"]["owner team"], x["object data"]["position"])
            for x in pl["initial spawns"]
            if "slayer" in x["path"]
        ],
    )
    dump(out / "placements.json", pl)
    dump(out / "placement_counts.json", counts)
    dump(out / "map_check.json", proof)
    import lift_volumes
    cache = lift_volumes.shipping_map(name) if lift_ids else None
    lifts = []
    for obj in pl["crates"]:
        path = obj["path"]
        if stem(path) not in lift_ids:
            continue
        hlmt = Tag(BASE / (path + ".model")).parse()
        phys = Tag(BASE / (hlmt["physics_model"]["path"] + ".physics_model")).parse()
        model = Tag(BASE / (hlmt["render model"]["path"] + ".render_model")).parse()
        lift_volumes.runtime_types(cache, hlmt["physics_model"]["path"], phys)
        markers = {x["name"]: x["markers"] for x in model["marker groups"]}
        node_offset = np.asarray(model["nodes"][0]["default translation"])
        fields = []
        plane_start = 0
        vector_start = 0
        for shape_type in ("boxes", "polyhedra"):
            for shape in phys[shape_type]:
                mat = phys["materials"][shape["base"]["material"]]
                phantom = phys["phantom types"][mat["phantom type"]]
                # A trigger with no force is still a Havok contact. The next
                # field checks this tick's or the previous tick's contact bit.
                assert mat["phantom type"] >= 0
                field = {
                    "vehicles": mat["name"] in ("phantom_vehicle", "vehicles") or shape["base"]["name"].endswith("_vehicle"),
                    "kind": shape_type,
                    "shape": shape,
                    "material": mat,
                    "phantom": phantom,
                    "markers": markers[phantom["marker name"]] if phantom["marker name"] else [],
                }
                assert (
                    len(model["nodes"]) == 1
                    and abs(model["nodes"][0]["default rotation"][3]) == 1
                )
                field["derived_world"] = field_world(
                    obj, shape, field["markers"][0] if field["markers"] else {
                        "rotation": (0, 0, 0, 1), "translation": -node_offset,
                    }, phantom, node_offset
                )
                if shape_type == "polyhedra":
                    n = shape["plane equations size"]
                    v = shape["four vectors size"]
                    field["planes"] = phys["polyhedron plane equations"][
                        plane_start : plane_start + n
                    ]
                    # Keep planes in object space for CompiledLiftField.
                    for plane in field["planes"]:
                        plane["havok w plane equations"] -= np.dot(plane["plane equations"], node_offset)
                    field["vectors"] = phys["polyhedron four vectors"][
                        vector_start : vector_start + v
                    ]
                    plane_start += n
                    vector_start += v
                field["geometry"] = lift_volumes.shape_geometry(field, node_offset)
                fields.append(field)
        lifts.append({"placement": obj, "nodes": model["nodes"], "fields": fields})
        print(
            stem(path),
            [
                (
                    x["shape"]["base"]["name"],
                    x["phantom"]["marker name"],
                    round(x["phantom"]["direction max vel"], 3),
                )
                for x in fields
            ],
        )
    assert {stem(o["placement"]["path"]) for o in lifts} == set(lift_ids)
    dump(out / "lifts.json", lifts)
    return pl, lifts


def scenario(level="guardian"):
    target = LEVELS[level][0]
    directory = BASE / "levels/multi" / target
    paths = [directory / (target + ".scenario")] + [
        directory / "resources" / (target + ".scenario_" + k + "_resource")
        for k in ("weapons", "vehicles", "equipment", "scenery", "trigger_volumes")
    ]
    return placements({str(p.relative_to(BASE)): Tag(p).parse() for p in paths}, level)
