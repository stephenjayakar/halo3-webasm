"""Pack each map's authored cluster, definition and instance structure."""

import struct
from functools import cache

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag, compact
from catalog import shader_path
from geometry import collision, deltas, pack, packed_mesh, render, runs, transform
from map_objects import DAMAGEABLE, collision_instances, read
from materials import table
from stage import ASSETS, ROOT
from tags import LEVELS, scenario, stem, world_transform


def render_pack(v, defs, objects, materials, level):
    skip = []
    for i, m in enumerate(materials):
        if m["name"] == "z_invis_lightquad":
            print(
                "Skipping material",
                i,
                m["name"],
                "invisible lighting proxy with black alpha test",
            )
            skip.append(i)
    r = v["render geometry"]
    meshes = []
    comp = {
        d["mesh index"]: r["compression info"][d["compression index"]] for d in defs
    }
    for i, (mesh, temp) in enumerate(
        zip(r["meshes"], r["per mesh temporary"], strict=True)
    ):
        a, t, m = render(mesh, temp, comp.get(i))
        keep = ~np.isin(m, skip)
        meshes.append(packed_mesh(a, t[keep], m[keep]))
    inst = [transform(defs[o["instance definition"]]["mesh index"], o) for o in objects]
    pack(ASSETS / f"{level}_render.bin", b"H3R1", meshes, inst)
    return [c["mesh index"] for c in v["clusters"]]


@cache
def spawn_defaults(path, kind):
    definition = Tag(BASE / f"{path}.{kind}").parse()
    obj = definition["unit" if kind == "vehicle" else "item"]["object"]
    mp = obj["multiplayer object"]
    if not mp:
        return 0, 0
    return mp[0]["default spawn time"], mp[0]["default abandonment time"]


def stock_item(x, kind):
    # game_engine_candy_monitor.cpp::object_get_respawn_time_seconds
    # resolves a zero scenario field against the definition. Save the
    # resolved value so an explicit zero in a later variant means Never.
    row = placement(x)
    period, lifetime = spawn_defaults(x["path"], kind)
    if row["respawn"] <= 0:
        row["respawn"] = max(0, period)
    abandon = x["multiplayer data"]["abandonment time"]
    row["abandon"] = abandon if abandon > 0 else lifetime if lifetime > 0 else 10
    return row


def placement(x):
    data = x["object data"]
    mp = x["multiplayer data"]
    return {
        "id": stem(x["path"]).removesuffix("_equipment"),
        "position": data["position"],
        "rotation": data["rotation"],
        "scale": data["scale"] or 1,
        "respawn": mp["spawn time"],
        "spawn_flags": mp["spawn flags"],
        "team": mp["owner team"],
    }


def crate_placement(x):
    p = placement(x)
    model = Tag(BASE / (x["path"] + ".model")).parse()
    damage = model["new damage info"][0]
    sections = damage["damage sections"]
    indirect = sections[damage["indirect damage section"]]
    response = next(
        r for r in indirect["instant responses"]
        if r["damage effect"]["transition damage effect"]
    )
    render_model = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
    marker = next(
        g["markers"][0] for g in render_model["marker groups"]
        if g["name"] == response["effect marker name"]
    )
    assert marker["node index"] == 0
    center = np.array(p["position"]) + world_transform(x) @ np.array(marker["translation"]) * p["scale"]
    delay = next((r for s in sections if s is not indirect for r in s["instant responses"]
                  if r["response delay"] > 0 and r["flags"] & (1 << 20)), {})
    p["damage"] = {
        "center": center.tolist(),
        "instances": [],
        "maximum": damage["body"]["maximum vitality"] * indirect["vitality percentage"],
        "material": damage["global indirect material name"],
        "direct_material": model["materials"][0]["global material name"],
        "effect": response["damage effect"]["transition damage effect"]["path"] + ".damage_effect",
        "visual": response["transition effect (generic)"]["path"] + ".effect",
        "delay": response["response delay"],
        "threshold": delay.get("damage threshold", 0),
        "threshold_delay": delay.get("response delay", 0),
        "stun": damage["body"]["stun time"],
        "recharge": damage["body"]["recharge time"],
    }
    return p


def metadata(v, pl, lifts, level):
    # Multiple, rotated safe zones (Last Resort). Navigation uses their
    # union AABB. Exact triggers stay in the packet for player testing.
    safe = [t for t in pl["trigger volumes"] if t["name"] == "safe_zone"]
    corners = []
    for zone in safe:
        f, u = zone["forward"], zone["up"]
        basis = np.array([f, np.cross(u, f), u])
        corners.extend(zone["position"] + np.array(np.unravel_index(
            list(range(8)), (2, 2, 2))).T * zone["extents"] @ basis)
    bounds = [np.min(corners, axis=0).tolist(), np.max(corners, axis=0).tolist()]
    spawns = []
    for x in pl["initial spawns"] + pl["respawns"]:
        p = placement(x)
        spawns.append(
            {
                "kind": p["id"],
                "team": p["team"],
                "position": p["position"],
                "yaw": p["rotation"][0],
            }
        )
    fields = []
    for lift in lifts:
        x = placement(lift["placement"])
        x["fields"] = [
            {
                k: f[k]
                for k in (
                    "kind",
                    "vehicles",
                    "shape",
                    "phantom",
                    "derived_world",
                    "geometry",
                    "planes",
                    "vectors",
                    "markers",
                )
                if k in f
            }
            for f in lift["fields"]
        ]
        if level == "valhalla":
            x["id"] = "man_cannon_river"
        fields.append(x)
    return {
        "bounds": bounds,
        "local_north": pl["local_north"],
        "kill_drop": pl["kill_drop"],
        "map": level,
        "map_id": MAPS[level].id,
        "scenario": MAPS[level].scenario,
        "safe_zones": safe,
        "kill_zones": [t for t in pl["trigger volumes"] if t["kill trigger volume"] >= 0],
        "budget": pl["budget"],
        "vehicles": [dict(stock_item(x, "vehicle"), path=x["path"]) for x in pl["vehicles"]],
        "kill_drop_top_z": pl["kill_drop_top_z"],
        "spawns": spawns,
        "lifts": fields,
        "crates": [crate_placement(x) for x in pl["crates"] if stem(x["path"]) in DAMAGEABLE],
        "weapons": [dict(stock_item(x, "weapon"), **x["weapon data"]) for x in pl["weapons"]],
        "equipment": [stock_item(x, "equipment") for x in pl["equipment"]],
        "collision_materials": [
            m["render method"]["path"] if m["render method"] else None
            for m in v["collision materials"]
        ],
    }


def collision_pack(raw, defs, objects, meta):
    level = meta["map"]
    shapes = [raw["collision bsp"][0]] + [d["collision info"] for d in defs]
    instances = [(1 + o["instance definition"], o) for o in objects if o["flags"] & 8]
    materials = meta["collision_materials"]
    destructibles = {(p["id"], tuple(p["position"])): p for p in meta["crates"]}
    meta["object_colliders"] = placed = []
    for x, name, palette, source, xf, shield in collision_instances(level):
        obj = x["object data"]
        p = {"id": stem(x["path"]), "position": obj["position"], "scale": obj["scale"] or 1}
        crate = destructibles.get((p["id"], tuple(p["position"])))
        # The cached BSP can be shared by many objects. Remap a fresh
        # surface array without mutating the tag or its local material IDs.
        shape = dict(source, surfaces=[])
        for surface in source["surfaces"]:
            s = surface.copy()
            if s["material"] >= 0:
                material_name = palette[s["material"]]["name"]
                if material_name not in materials:
                    materials.append(material_name)
                s["material"] = materials.index(material_name)
            shape["surfaces"].append(s)
        f, l, u = xf[:3, :3].T / p["scale"]
        p.update(forward=f, left=l, up=u, position=xf[:3, 3])
        instances.append((len(shapes), p))
        placed.append({"id": p["id"], "model": name, "instance": len(instances),
                           "shield": shield, "damage": bool(crate)})
        if crate:
            crate["damage"]["instances"].append(len(instances))
        shapes.append(shape)
    assert all(c["damage"]["instances"] for c in meta["crates"])
    local = [collision(s)[0] for s in shapes]
    # Test authored winding at world f32 precision too, where tiny faces can change sign.
    expected = []
    removed = flipped = 0

    def encode(i, o=None):
        nonlocal removed, flipped
        row = local[i]
        t = row["triangles"].copy()
        v = row["vertices"]
        normal = row["planes"][:, :3]
        world = v
        if o:
            rot = np.array(
                [o[k] for k in ("forward", "left", "up")], dtype="<f4"
            ).astype(float)
            world = (v @ rot) * o["scale"] + o["position"]
            normal = normal @ rot
        world = world.astype("<f4").astype(float)
        a, b, c = world[t].transpose(1, 0, 2)
        cross = np.cross(b - a, c - a)
        reverse = (cross * normal).sum(1) < 0
        keep = np.linalg.norm(cross, axis=1) >= 2e-7
        flipped += int(reverse.sum())
        removed += int((~keep).sum())
        t[reverse] = t[reverse, ::-1]
        assert (
            (
                np.cross(
                    world[t[:, 1]] - world[t[:, 0]], world[t[:, 2]] - world[t[:, 0]]
                )
                * normal
            ).sum(1)[keep]
            > 0
        ).all()
        for j, name in enumerate(materials):
            if name and name.startswith("phantom"):
                keep &= row["material"] != j
        t = t[keep]
        expected.append(world[t].astype("<f4"))
        mat = row["material"][keep]
        flags = row["flags"][keep]
        assert (
            len(t) < 65536
            and len(v) < 65536
            and ((mat >= -1) & (mat < 255) & (flags < 256)).all()
        )
        r = runs((mat & 255) | (flags << 8))
        return (
            struct.pack("<3H", len(v), len(t), len(r) // 4)
            + v.astype("<f4").tobytes()
            + deltas(t.ravel())
            + r
        )

    # Identical definition + kept triangles + winding share one byte record.
    meshes = [encode(0)]
    seen = {}
    transforms = []
    for i, o in instances:
        data = encode(i, o)
        if data not in seen:
            seen[data] = len(meshes)
            meshes.append(data)
        transforms.append(transform(seen[data], o))
    pack(ASSETS / f"{level}_collision.bin", b"H3C1", meshes, transforms)
    tris = np.concatenate(expected)
    print(
        len(tris),
        "world collision faces, reversed",
        flipped,
        "below area threshold",
        removed,
    )
    np.save(ROOT / ("reference_faces.npy" if level == "guardian" else f"{level}/reference_faces.npy"), tris)


def build(level):
    ASSETS.mkdir(parents=True, exist_ok=True)
    pl, lifts = scenario(level)
    name = LEVELS[level][0]
    v = Tag(BASE / f"levels/multi/{name}/{name}.scenario_structure_bsp").parse()
    raw = v["resource interface"]["raw_resources"][0]["raw_items"]
    defs = raw["instanced geometries definitions"]
    objects = v["instanced geometry instances"]
    import map_zones
    meta = map_zones.pack(metadata(v, pl, lifts, level), pl)
    meta["materials"] = table(
        [shader_path(m["render method"]) for m in v["materials"]],
        ASSETS / f"{level}_atlas.png",
    )
    meta["clusters"] = render_pack(v, defs, objects, meta["materials"], level)
    collision_pack(raw, defs, objects, meta)
    read.cache_clear()
    compact(ASSETS / f"{level}_meta.json", meta)


if __name__ == "__main__":
    import sys

    for level in sys.argv[1:] or LEVELS:
        build(level)
