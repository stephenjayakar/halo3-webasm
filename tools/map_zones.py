"""Per-scenario objective and respawn placements.

Keep definition and placement fields separate until the original game code
merges them. Retain map variant parent links in scenario vehicle slot order.
"""
import json

import playlist_maps
from base_maps import MAPS
from stage import ASSETS, ROOT
from stage_objects import definition
from tags import stem, world_transform


def raw(row, placed):
    return [row["boundary shape"], row["game engine flags"],
            row["boundary width or radius" if placed else "boundary width/radius"],
            row["boundary box length"],
            row["boundary positive height" if placed else "boundary +height"],
            row["boundary negative height" if placed else "boundary -height"]]


def placement(row):
    data = row["multiplayer data"]
    return {"symmetry": data["game engine symmetric placement"], "engines": data["game engine flags"]}


def pack(meta, pl):
    volumes = meta["safe_zones"] + meta["kill_zones"]
    assert all(zone["object name"] == -1 for zone in volumes)
    assert len(volumes) <= 256
    meta["kill_zones"].sort(key=lambda z: z["kill trigger volume"])
    profile = pl["player starting profile"][0]
    meta["starting_weapons"] = [
        stem(profile[key]["path"]) if profile[key] else None
        for key in ("primary weapon", "secondary weapon")
    ]
    zones = []
    for category, kind in (("crates", "crate"), ("scenery", "scenery")):
        for row in pl[category]:
            attrs = definition(row["path"], kind).get("multiplayer object")
            if not attrs or attrs[0]["type"] < 12:
                continue
            attr = attrs[0]
            data = row["multiplayer data"]
            parent = data["map variant parent"]
            # Marker-bearing zones need an animated render-model transform.
            # All eleven disc maps use the object transform directly.
            assert not attr["boundary center marker"] and not attr["spawned object marker name"]
            assert not parent["connection marker"] and not parent["parent marker"]
            owner = -1
            if parent["parent object"] != -1:
                link = pl["object names"][parent["parent object"]]
                assert link["object_type"] == 1, link
                owner = link["scenario_datum_index"]
                assert 0 <= owner < len(pl["vehicles"])
            axes = world_transform(row)
            zones.append({
                "kind": attr["type"], "team": data["owner team"], "sequence": data["spawn order"],
                "definition": raw(attr, False), "placement": raw(data, True),
                "flags": attr["flags"], "symmetry": data["game engine symmetric placement"],
                "pos": row["object data"]["position"], "forward": axes[:, 0].tolist(), "up": axes[:, 2].tolist(),
                "parent": owner, "name": stem(row["path"]),
                "weight": [attr["normal weight"], attr["flag away weight"], attr["flag at home weight"]],
            })
    meta["multiplayer_objects"] = zones
    meta["swat_map"] = playlist_maps.swat(meta["map"])
    for rows, dest in [(pl["initial spawns"] + pl["respawns"], "spawns"),
                       (pl["vehicles"], "vehicles"), (pl["equipment"], "equipment"),
                       (pl["weapons"], "weapons")]:
        for row, target in zip(rows, meta[dest], strict=True):
            assert list(row["object data"]["position"]) == list(target["position"])
            target.update(placement(row))
            if dest == "vehicles":
                # The vehicle resource has already resolved the scenario name
                # to the parent VEHICLE index. Never remap that index twice.
                link = row["multiplayer data"].get("map variant parent", {})
                if link.get("parent object", -1) != -1:
                    parent = link["parent object"]
                    assert not link["parent marker"] and not link["connection marker"]
                    assert 0 <= parent < len(pl["vehicles"])
                    target["spawn_parent"] = parent
    return meta


if __name__ == "__main__":
    # Refresh the compact level input without regenerating the geometry.
    for m in MAPS:
        f = ASSETS / f"{m}_meta.json"
        meta = pack(json.loads(f.read_bytes()), json.loads((ROOT / m / "placements.json").read_bytes()))
        f.write_text(json.dumps(meta, separators=(",", ":")), encoding="utf8")
        print(m, len(meta["multiplayer_objects"]), "multiplayer objects")
