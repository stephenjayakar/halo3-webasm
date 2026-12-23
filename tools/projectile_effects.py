"""Gameplay-bearing effect events, read from the same tags as the renderer.

Keep the projectile and damage indices in CompiledSandbox's sorted path order.
Material tables stay stable when the attached fire systems are appended.
"""

from blam import Tag

NORMAL, FORWARD, UP = 0, 1, 5
LOCATION = {"normal": NORMAL, "forward": FORWARD, "up": UP}
MAX_EVENTS, MAX_PARTS = 8, 24


def attachments(tags):
    for path in sorted(tags):
        if not path.endswith(".projectile"):
            continue
        for row in tags[path].get("object", {}).get("attachments", ()):
            if row.get("primary scale") != "projectile_attach":
                continue
            effect = row.get("type", "")
            if effect.endswith(".effect"):
                yield path, effect


def definition(effect_id, tag, projectiles, damage):
    # Effects with damage-only parts have their own dispatcher. Keep the
    # area damage in a projectile sequence on the same event clock.
    def gameplay(part):
        ref = part.get("type") or {}
        return ref.get("group") in ("proj", "jpt!")

    effects = tag["events"]
    parts = [p for e in effects for p in e["parts"] if gameplay(p)]
    if not any(p["type"]["group"] == "proj" or p["flags"] & 128 for p in parts):
        return None
    assert tag["loop start event"] == -1 and tag["flags"] & 2
    assert 0 < len(effects) <= MAX_EVENTS and len(parts) <= MAX_PARTS
    locations = [LOCATION[v["marker name"]] for v in tag["locations"]]
    rows, entries = [], []
    for event in effects:
        assert event["skip fraction"] == 0
        assert event["flags"] == 0
        first = len(entries)
        for part in event["parts"]:
            if not gameplay(part):
                continue
            ref = part["type"]
            is_damage = ref["group"] == "jpt!"
            index = (
                damage[ref["path"] + ".damage_effect"]
                if is_damage
                else projectiles[ref["path"] + ".projectile"]
            )
            # These parts use all three offset axes, but no rotation flags.
            assert not any(part["relative orientation (yaw, pitch)"])
            assert not any(part["velocity orientation (yaw, pitch)"])
            assert not any(part["angular velocity bounds"])
            assert not any(part["radius modifier bounds"])
            assert not part["create in"] and not part["violence mode"]
            assert (
                not part["camera mode"]
                and not part["A scales values"]
                and not part["B scales values"]
            )
            assert part["flags"] in (0, 160)
            entries.append(
                {
                    "damage": int(is_damage),
                    "index": index,
                    "flags": part["flags"],
                    "marker": locations[part["location"]],
                    "velocity": part["velocity bounds"],
                    "angle": part["velocity cone angle"],
                    "offset": part["relative offset"],
                }
            )
        rows.append(
            {
                "first": first,
                "count": len(entries) - first,
                "delay": event["delay bounds"],
                "duration": event["duration bounds"],
            }
        )
    distribution = tag["conical distribution"]
    assert len(distribution) <= 1
    cone = distribution[0] if distribution else {}
    return {
        "effect": effect_id,
        "flags": tag["flags"],
        "seed": tag["fixed random seed"],
        "angular": cone.get("yaw count", 0),
        "radial": cone.get("pitch count", 0),
        "exponent": cone.get("distribution exponent", 0.0),
        "spread": cone.get("spread", 0.0),
        "events": rows,
        "parts": entries,
    }


def pack(out, tag_path):
    tags, materials = out["tags"], out["impact_materials"]
    projectiles = {row["path"]: j for j, row in enumerate(materials["projectiles"])}
    damage = {
        p: j
        for j, p in enumerate(sorted(p for p in tags if p.endswith(".damage_effect")))
    }
    effects = {name + ".effect": i for i, name in enumerate(materials["effects"])}
    attached, definitions = [], []
    candidates = set()
    for row in materials["projectiles"]:
        for key in (
            "detonation_effect_ground",
            "detonation_effect_airborne",
            "super_detonation",
        ):
            if row[key] >= 0:
                candidates.add(row[key])
    for path in out["burst_effects"]["tripmine"]:
        candidates.add(effects[path])
    for projectile, effect in attachments(tags):
        candidates.add(effects[effect])
        attached.append((projectiles[projectile], effects[effect]))
    for effect in sorted(candidates):
        path = materials["effects"][effect] + ".effect"
        record = definition(effect, Tag(tag_path(path)).parse(), projectiles, damage)
        if record:
            definitions.append(record)
    out["projectile_effects"] = {
        "attachments": attached,
        "definitions": definitions,
        "flight": list(flight_bindings(projectiles, tag_path)),
    }


# String IDs consumed by projectile_compute_function_value.
FUNCTION_IDS = {
    "": 0,
    "range_remaining": 509,
    "acceleration_range": 511,
    "projectile_attach": 512,
}


def projectile_marker(tag_path, object_data, name):
    if not name:
        return [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]
    from extract_vehicle_models import quat_to_mat3

    model = Tag(tag_path(object_data["model"]["path"] + ".model")).parse()
    geometry = Tag(tag_path(model["render model"]["path"] + ".render_model")).parse()
    (group,) = [row for row in geometry["marker groups"] if row["name"] == name]
    (marker,) = group["markers"]
    assert len(geometry["nodes"]) == 1 and marker["node index"] == 0
    return [
        *quat_to_mat3(marker["rotation"]).T.flatten().tolist(),
        *marker["translation"],
    ]


def flight_bindings(projectiles, tag_path):
    """Build only actual particle systems. Keep audio and ribbons separate."""
    from impact_particles import compact_function_bytes

    for projectile, index in projectiles.items():
        tag = Tag(tag_path(projectile)).parse()
        obj = tag["object"]
        functions = {
            row["export name"]: row for row in obj["functions"] if row["export name"]
        }
        for attachment in obj["attachments"]:
            target = attachment.get("type") or {}
            if target.get("group") != "effe":
                continue
            path = target["path"]
            effect = Tag(tag_path(path + ".effect")).parse()
            systems = [p for e in effect["events"] for p in e["particle systems"]]
            if not systems:
                continue
            primary = attachment.get("primary scale") or ""
            secondary = attachment.get("secondary scale") or ""
            # The same emitter/scheduler that owns the damage spawns these once.
            if primary == "projectile_attach" and any(
                part["flags"] & 128 for e in effect["events"] for part in e["parts"]
            ):
                continue
            fn = functions.get(primary)
            curve, flags = [], 0
            if fn:
                assert (
                    not fn["turn off with"]
                    and not fn["scale by"]
                    and not fn["min value"]
                )
                primary = fn["import name"]
                flags = fn["flags"]
                curve = list(compact_function_bytes(fn["default function"]["data"]))
                assert len(curve) == 52 and curve[0] == 8
            markers = {
                effect["locations"][p["location"]]["marker name"] for p in systems
            }
            # effect_setup_locations uses the object attachment only for
            # the 'replace' marker. Root and gravity vectors are separate.
            assert markers <= {
                "root",
                "exhaust",
                "fx_base",
                "up",
                "replace",
                "fx_contrail",
            }, (projectile, markers)
            explicit = markers - {"root", "up"}
            assert len(explicit) <= 1 and (not explicit or len(markers) == 1)
            marker = next(iter(explicit), "")
            if marker == "replace":
                marker = attachment["marker"]
            yield {
                "projectile": index,
                "path": path,
                "marker": projectile_marker(tag_path, obj, marker),
                "primary": FUNCTION_IDS[primary],
                "secondary": FUNCTION_IDS[secondary],
                "flags": flags,
                "curve": curve,
                "acceleration": tag["acceleration range"],
                "loop_start": effect["loop start event"],
            }
