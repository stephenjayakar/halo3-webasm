"""Resolve sandbox tag references without substituting engine defaults."""

import json
import struct
import zlib
from collections import Counter, deque

import numpy as np
from animation_graph import fp_matrices
from blam import BASE, Tag, compact
from catalog import EQUIPMENT, HANDHELD, OBJECTIVE_WEAPONS, files
from extract_models import BONES, inverse_bind
from stage import ASSETS

GROUPS = {
    "proj": "projectile",
    "jpt!": "damage_effect",
    "effe": "effect",
    "ligh": "light",
    "cntl": "contrail_system",
    "beam": "beam_system",
    "ltvl": "light_volume_system",
    "sefc": "area_screen_effect",
}
VISUAL = {"light", "contrail_system", "beam_system", "light_volume_system"}


def pick(v, *keys):
    return {k: v[k] for k in keys if k in v}


def omit(v, *keys):
    return {k: x for k, x in v.items() if k not in keys}


def damage_table(table):
    return {
        group["name"]: {
            row["name"]: row["damage multiplier"] for row in group["armor modifiers"]
        }
        for group in table["damage groups"]
    }


def enum_fields(tag):
    return {
        key: tag.enums[x]
        for key, ty, _, _, x in tag.fields
        if "enum" in ty and x in tag.enums
    }


def root_flags(tag):
    return {
        key: tag.enums[x] for key, ty, x, *_ in tag.schema(tag.root)[1] if "flags" in ty
    }


def visual(v, kind):
    if kind == "light":
        profiles = [v]
    else:
        profiles = v[
            {
                "beam_system": "beams",
                "contrail_system": "contrails",
                "light_volume_system": "light_volumes",
            }[kind]
        ]
    result = []
    for row in profiles:
        out = pick(
            row,
            "maximum distance",
            "destroy light after",
            "frustum near width",
            "frustum field of view",
        )
        for key, field in row.items():
            name = key.replace("_", " ").removeprefix("profile ")
            if name not in (
                "color",
                "size",
                "thickness",
                "length",
                "intensity",
                "lifespan",
            ) or not isinstance(field, dict):
                continue
            data = field.get("Mapping", {}).get("data", b"")
            if len(data) < 20:
                continue
            if name == "color":
                out["rgb"] = list(data[4:7][::-1])
                out["color_keys"] = [
                    list(data[i : i + 3][::-1]) for i in (4, 8, 12, 16)
                ]
            else:
                out[name] = struct.unpack_from("<2f", data, 4)
        result.append(out)
    return result


def flash_profiles(v):
    # The browser uses a compact particle profile for a muzzle or detonation.
    # Retain the initial key in world units for the corresponding tagged sprite.
    for event in v["events"]:
        for system in event["particle systems"]:
            if not system["particle"]:
                continue
            name = system["particle"]["path"].split("\\")[-1]
            if "flash" not in name and "blast_radius" not in name:
                continue
            for emitter in system["emitters"]:
                size, life, tint = [
                    emitter["particle " + field]["Mapping"]["data"]
                    for field in ("size", "lifespan", "tint")
                ]
                if min(map(len, (size, life, tint))) < 8:
                    continue
                diameter = struct.unpack_from("<f", size, 4)[0]
                lifetime = struct.unpack_from("<f", life, 4)[0]
                if diameter > 0 and lifetime > 0:
                    yield {
                    "diameter": diameter,
                    "lifetime": lifetime,
                    "rgb": list(tint[4:7][::-1]),
                    "camera": system["camera mode"],
                    "flags": system["flags"],
                }
                break


def flash(v):
    return next(flash_profiles(v), None)


def effect(v):
    # Retain event timing, multiplicity, distributions and actual projectile directions.
    events = []
    for row in v["events"]:
        parts = []
        for part in row["parts"]:
            ref = part["type"]
            if not ref or ref["group"] not in GROUPS:
                continue
            if ref["group"] == "proj":
                parts.append(omit(part, "runtime base group tag"))
            else:
                parts.append(
                    pick(
                        part,
                        "type",
                        "flags",
                        "location",
                        "radius modifier bounds",
                        "relative offset",
                        "velocity bounds",
                    )
                )
        if parts:
            events.append(
                dict(
                    pick(
                        row,
                        "event name",
                        "duration bounds",
                        "delay bounds",
                        "flags",
                        "skip fraction",
                    ),
                    parts=parts,
                )
            )
    return dict(
        pick(v, "loop start event", "conical distribution", "death_delay"),
        events=events,
        flash=flash(v),
        flash_profiles=list(flash_profiles(v)),
    )


def item(v):
    obj = v["item"]["object"]
    return dict(
        omit(v, "item", "player interface"),
        object=pick(
            obj,
            "bounding radius",
            "bounding offset",
            "attachments",
            "model",
            "acceleration scale",
            "multiplayer object properties",
        ),
    )


def weapon(tag):
    definition = tag.parse()
    v = item(definition)
    # Older deployed equipment weapon schemas can omit the FP override.
    if tag.source.stem in HANDHELD:
        settings = definition["item"]["object"]["multiplayer object"]
        v.update(
            abandonment=settings[0]["default abandonment time"] if settings else 0,
            first_person_weapon_offset=v["first person weapon offset"],
            first_person_weapon_offset_override=v["first person weapon offset override"],
            zoom_time=v["weapon zoom time"],
        )
    flags = root_flags(tag)["flags"]
    for key, flag in [
        ("dual_wieldable", "can be dual wielded"),
        ("third_person", "uses 3rd person camera"),
        ("support", "support weapon"),
    ]:
        v[key] = bool(v["flags"] & (1 << flags.index(flag)))
    for mag in v["magazines"]:
        mag["shell_by_shell"] = (
            mag["rounds reloaded"] == 1 and mag["rounds loaded maximum"] > 1
        )
    return v


def model_targets(model):
    """aim_assist.cpp::aim_assist_enumerate_targets, player model markers."""
    mesh = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
    bind = np.linalg.inv(inverse_bind(mesh["nodes"][:BONES]))
    groups = {g["name"]: g["markers"] for g in mesh["marker groups"]}
    result = []
    for target in model["targets"]:
        markers = groups[target["marker name"]]
        assert 1 <= len(markers) <= 2, target
        points = []
        for marker in markers:
            node = marker["node index"]
            assert 0 <= node < BONES
            offset = marker["translation"]
            # Native runs have no WebGL animation host. Keep the bind pose
            # for them. Browser frames supply evaluated bone positions.
            point = np.r_[offset, 1.0] @ bind[node]
            points.append({
                "node": node,
                "offset": list(offset),
                "bind": point[:3].tolist(),
            })
        result.append({
            "name": target["marker name"],
            "points": points,
            "radius": target["size"],
            "cone": target["cone angle"],
            "relevance": target["targeting relevance"],
            **target["lock-on data"],
        })
    return result


def firing_data(weapons):
    # Unit simulation can run without an attached renderer. Resolve the trigger
    # on the idle skeleton here. WebGL independently follows the animated marker.
    manifest = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]
    anim = json.loads((ASSETS / "fp_anims.json").read_bytes())
    raw = zlib.decompress((ASSETS / "fp_anims.bin").read_bytes())
    def timing(clip):
        return [clip["frames"]] + [
            next((k["frame"] for k in clip["keyframes"] if k["type"] == t), -1)
            for t in (0, 1, 4)
        ]

    # Throw releases come from the unit motor channel (not the separate
    # first-person message). Support weapons only have a unit graph.
    third = json.loads((ASSETS / "spartan_anims.json").read_bytes())
    for name, row in weapons.items():
        actions = row["action_frames"] = {}
        for mode in ("combat", "crouch"):
            table = third["tracks"][name][mode]
            for key in ("throw_grenade", "throw_equipment"):
                if key in table:
                    actions[mode + "_" + key] = timing(third["clips"][table[key]])
        # weapon_actions.cpp switches the active slot at the end of the unit
        # put_away channel. The separate first-person graph gates the triggers.
        for mode, table in third["tracks"][name].items():
            for key in ("put_away", "ready", "put_away_left", "ready_left"):
                if key in table:
                    actions[mode + "_" + key] = timing(third["clips"][table[key]])
        if row["flags"] & (1 << 21):
            for key in ("ready", "fire_1"):
                action = third["tracks"][name]["combat"][key]
                actions[key] = timing(third["clips"][action])

    for name, graph in anim["weapons"].items():
        g = anim["graphs"][graph]
        # first_person_weapons.cpp::weapon_get_deterministic_first_person_animation.
        # The animation lookup resolves the auxiliary channel, including dual.
        # Preserve missing keys (-1) separately from a key on frame zero.
        actions = weapons[name]["action_frames"]
        for action, clip in g["clips"].items():
            if (action.endswith("_left") and action not in ("ready_left", "put_away_left")) or "_var" in action or not action.startswith(
                ("melee_", "ready", "fire_", "put_away", "reload_", "throw_")
            ):
                continue
            actions[action] = timing(clip)
        model = manifest[name]
        triggers = model.get("primary_trigger", [])
        if not triggers:
            continue
        root = g["weapon_root_node"]
        assert g["nodes"][root : root + len(model["node_names"])] == model["node_names"]
        # first_person_weapons_build_models and web/src/fp_anim.js use
        # the same base transform for both the muzzle and the arm rig.
        shift = g["first_person_weapon_offset"]
        points = []
        for clip in ("idle", "idle_right", "idle_left"):
            if clip not in g["clips"]:
                continue
            pose = fp_matrices(raw, g, g["clips"][clip])[0]
            node, x, y, z = triggers[0]
            tip = (pose[root + node] @ [x, y, z, 1])[:3] + shift
            if g["clips"][clip].get("mirror_y"):
                tip[1] *= -1
            points.append(tip.tolist())
        weapons[name]["trigger_positions"] = points


class Sandbox:
    def __init__(self):
        self.index = {
            p.name: p
            for p in files()
            if p.suffix
            in (
                ".weapon",
                ".equipment",
                ".globals",
                ".biped",
                ".game_engine_settings_definition",
                ".vehicle",
            )
        }
        self.pending = deque()
        self.linked = {}
        self.missing = set()
        self.sources = set()
        self.enums = {}
        self.response_keys = []

    def tag(self, path):
        self.sources.add(str(path.relative_to(BASE)))
        return Tag(path)

    def named(self, name):
        return self.tag(self.index[name])

    def clean(self, v):
        if isinstance(v, list):
            return [self.clean(x) for x in v]
        if isinstance(v, bytes):
            return v.hex()
        if not isinstance(v, dict):
            return v
        if "group" in v and "path" in v:
            kind = GROUPS.get(v["group"])
            if not kind:
                return v["path"]
            path = v["path"] + "." + kind
            if path not in self.linked and path not in self.missing:
                self.pending.append((kind, path))
            return path
        return {
            k: self.clean(x)
            for k, x in v.items()
            if x is not None and x != [] and x != "" and not k.startswith("runtime")
        }

    def equipment(self, name):
        pickup = name + "_equipment.equipment"
        top = self.named(pickup if pickup in self.index else name + ".equipment")
        v = item(top.parse())
        obj = v["object"]
        if v.get("spawner"):
            ref = v["spawner"][0]["spawned object"]
            if ref["group"] == "vehi":
                vehicle = self.tag(BASE / (ref["path"] + ".vehicle")).parse()
                obj = vehicle["unit"]["object"]
                v["deployed"] = pick(
                    vehicle, "flags", "physics types", "havok vehicle physics"
                )
                gun = vehicle["unit"]["weapons"][0]["weapon"]
                v["deployed"]["weapon"] = weapon(
                    self.tag(BASE / (gun["path"] + ".weapon"))
                )
            else:
                assert ref["group"] == "eqip"
                v["deployed"] = item(
                    self.tag(BASE / (ref["path"] + ".equipment")).parse()
                )
                obj = v["deployed"]["object"]
        model = self.tag(BASE / (obj["model"]["path"] + ".model")).parse()
        v["damage"] = [
            pick(d, "body", "shield", "global indirect material name")
            for d in model["new damage info"]
        ]
        if name in ("tripmine", "powerdrain"):
            # object_damage_section_response processes both named effects.
            # Trip Mine has two identical responses for the same transition.
            responses = model["new damage info"][0]["damage sections"][0]["instant responses"]
            assert all([r.get(k) for k in ("transition effect (generic)", "transition effect (specific)")]
                       == [responses[0].get(k) for k in ("transition effect (generic)", "transition effect (specific)")]
                       for r in responses)
            v["detonation_effects"] = [
                responses[0][k] for k in ("transition effect (generic)", "transition effect (specific)")
                if responses[0].get(k)
            ]
        if model["physics_model"]:
            physics = self.tag(
                BASE / (model["physics_model"]["path"] + ".physics_model")
            ).parse()
            v["physics"] = pick(
                physics,
                "mass",
                "flags",
                "materials",
                "phantom types",
                "spheres",
                "boxes",
                "pills",
                "polyhedra",
                "rigid bodies",
                "polyhedron plane equations",
                "polyhedron four vectors",
                "lists",
                "list shapes",
            )
        if name == "gravlift":
            import lift_volumes
            v["lift_volume"] = lift_volumes.portable_lift(
                lift_volumes.shipping_map("guardian"), model, v["physics"])
        return dict(v, model=top.source.stem, source=str(top.source.relative_to(BASE)))

    def resolve(self):
        while self.pending:
            kind, path = self.pending.popleft()
            if path in self.linked or path in self.missing:
                continue
            if not (BASE / path).is_file():
                self.missing.add(path)
                continue
            tag = self.tag(BASE / path)
            v = tag.parse()
            if kind == "projectile":
                self.enums.setdefault(kind, dict(root_flags(tag), **enum_fields(tag)))
                model = v["object"].get("model")
                v["object"] = pick(
                    v["object"], "attachments", "bounding radius", "acceleration scale"
                )
                # Follow the object definition's model reference. The Brute
                # plasma bolt is effect-only and shares its stem with the gun.
                if model:
                    definition = self.tag(BASE / (model["path"] + ".model")).parse()
                    if definition.get("render model"):
                        v["object"]["render model"] = definition["render model"]["path"] + ".render_model"
                rows = v.pop("material responses")
                if rows:
                    if not self.response_keys:
                        self.response_keys = list(rows[0])
                    assert all(list(r) == self.response_keys for r in rows)
                    v["material responses"] = [list(r.values()) for r in rows]
                    attach = enum_fields(tag)["default response"].index("attach")
                    v["sticky"] = any(
                        attach in (r["default response"], r["potential response"])
                        for r in rows
                    )
            elif kind == "damage_effect":
                self.enums.setdefault(kind, dict(root_flags(tag), **enum_fields(tag)))
                v = omit(v, "player responses", "damage response", "sound")
                bits = root_flags(tag)["flags"]
                v["headshot"] = bool(
                    v["flags"] & (1 << bits.index("can cause headshots"))
                )
                v["skips_shields"] = bool(
                    v["flags"] & (1 << bits.index("skips shields"))
                )
                v["emp"] = (
                    v["general_damage"] == "emp"
                    or v["EMP radius"] > 0
                    or enum_fields(tag)["side effect"][v["side effect"]] == "emp"
                )
            elif kind == "effect":
                v = effect(v)
            elif kind in VISUAL:
                v = visual(v, kind)
            elif kind == "area_screen_effect":
                v = {
                    "screen effects": [
                        pick(
                            x,
                            "maximum distance",
                            "duration",
                            "flags",
                            "name",
                            "light intensity",
                            "color filter",
                            "color floor",
                        )
                        for x in v.get("screen effects", [])
                    ]
                }
            self.linked[path] = self.clean(v)

    def export(self):
        g = self.named("globals.globals").parse()
        b = self.named("mp_masterchief.biped").parse()
        chief = self.tag(
            BASE / (b["unit"]["object"]["model"]["path"] + ".model")
        ).parse()
        settings = self.named("game_engine_settings.game_engine_settings_definition")
        engine = settings.parse()
        self.enums["traits"] = enum_fields(settings)
        example = self.named("battle_rifle.weapon")
        self.enums["weapon"] = dict(root_flags(example), **enum_fields(example))
        weapons = {}
        for key in HANDHELD:
            t = self.named(key + ".weapon")
            weapons[key] = dict(
                weapon(t), model=key, source=str(t.source.relative_to(BASE))
            )
        # Hammer blast is emitted by an animation event, outside the weapon barrels.
        firing_data(weapons)
        objective_weapons = {name: weapons.pop(name) for name in OBJECTIVE_WEAPONS}
        weapons["gravity_hammer"]["impact_effect"] = {
            "group": "effe",
            "path": r"objects\weapons\melee\gravity_hammer\fx\gravity_hammer_impact",
        }
        grenades = {}
        for row in g["grenades"]:
            name = row["equipment"]["path"].split("\\")[-1]
            grenades[name] = dict(
                row,
                model=name,
                throw_velocity=b["unit"]["grenade velocity"],
                item=item(self.named(name + ".equipment").parse()),
            )
        equipment = {k: self.equipment(k) for k in EQUIPMENT}
        armor = {
            m["name"]: pick(m, "parent name", "general armor", "specific armor")
            for m in g["materials"]
        }
        mulg = self.tag(BASE / "multiplayer/multiplayer_globals.multiplayer_globals").parse()
        universal = mulg["universal"][0]
        constants = mulg["runtime"][0]["multiplayer constants"][0]
        selections = [
            [row["weapon tag"]["path"].split("\\")[-1], row["random weapon set weight"]]
            for row in universal["weapon selections"]
            if row["weapon tag"]
        ]
        out = self.clean(
            {
                "weapon_selections": selections,
                "assault_bomb_damage": constants["bomb explode dmg effect"],
                "burst_effects": {
                    "assault": [constants["bomb explode effect"]],
                    "gravity_hammer": [weapons["gravity_hammer"]["impact_effect"]],
                    "tripmine": equipment["tripmine"].pop("detonation_effects"),
                    "powerdrain": equipment["powerdrain"].pop("detonation_effects"),
                },
                "biped": dict(
                    omit(b, "unit"),
                    **pick(b["unit"]["object"], "acceleration scale", "bounding radius", "bounding offset"),
                    unit=pick(
                        b["unit"],
                        "flags",
                        "grenade velocity",
                        "grenade count",
                        "camera field of view",
                        "melee damage",
                        "acceleration",
                    ),
                    boarding=b["unit"]["your momma"],
                damage=chief["new damage info"][0],
                targets=model_targets(chief),
                    model="mp_masterchief",
                ),
                "globals": pick(
                    g,
                    "@player information",
                    "camera",
                    "player control",
                    "falling damage",
                    "collision damage",
                    "collision damage effect",
                ),
                "damage_table": [damage_table(t) for t in g["damage table"]],
                "armor": armor,
                "traits": {
                    t["name"]: t
                    for t in engine["player traits"]
                    if t["name"].startswith("powerup_") or t["name"] == "default"
                },
                "slayer": engine["slayer variants"][0],
                "weapons": weapons,
                "objective_weapons": objective_weapons,
                "grenades": grenades,
                "equipment": equipment,
            }
        )
        # Include auxiliary effects (e.g. damage when an item itself explodes).
        for path in files():
            if (
                path.suffix == ".damage_effect"
                and any(
                    folder in path.parts
                    for folder in ("equipment", "grenade", "turret")
                )
                and str(path.relative_to(BASE)).startswith(
                    ("objects\\equipment\\", "objects\\weapons\\")
                )
            ):
                self.pending.append(("damage_effect", str(path.relative_to(BASE))))
        from base_maps import MAPS
        levels = {slug: json.loads((ASSETS / f"{slug}_meta.json").read_bytes()) for slug in MAPS}
        for level in levels.values():
            for crate in level["crates"]:
                self.pending.append(("damage_effect", crate["damage"]["effect"]))
                self.pending.append(("effect", crate["damage"]["visual"]))
        # The biped's shield collapse is an authored effect, distinct from
        # the identically named transition on deployable cover.
        (shield,) = (k for _, k in self.pending if k.endswith(r"masterchief\fx\shield\shield_collapse.effect"))
        out["burst_effects"]["shield"] = [shield]
        # Vehicle tags use the same projectile and damage-effect tables.
        # Keep these weapons separate from the player's inventory and Fiesta.
        contact_data = json.loads((ASSETS / "contacts.json").read_bytes())
        assert contact_data["version"] == 1 and contact_data["combine"] == "geometric_mean"
        assert contact_data["slip_flag"] == 64
        out["contacts"] = {
            level: {key: data[key] for key in (
                "pairs", "default_pair", "slots", "slip_pairs", "instance_overrides"
            )}
            for level, data in contact_data["maps"].items()
        }
        vehicle_data = json.loads((ASSETS / "vehicles.json").read_bytes())
        out["vehicle_defs"] = [
            omit(v, "shapes", "linear", "angular", "motion") for v in vehicle_data["classes"]
        ]
        from jammer_data import patch_sandbox_motion_sensor
        patch_sandbox_motion_sensor(out)
        out["mounts"] = {}
        for vehicle in out["vehicle_defs"]:
            unit = self.tag(BASE / (vehicle["path"] + ".vehicle")).parse()["unit"]
            vehicle["blip_size"] = unit["motion sensor blip size"]
            vehicle["unit_flags"] = unit["flags"] & 0xffffffff
            if vehicle["visual"]:
                self.pending.append(("effect", vehicle["visual"]))
        for path in sorted({s["weapon"] for v in out["vehicle_defs"] for s in v["seats"] if s["weapon"]}):
            mount = weapon(self.tag(BASE / (path + ".weapon")))
            for i, barrel in enumerate(mount["barrels"]):
                if not barrel["projectile"]:
                    continue
                triggers = [t for t in mount["new triggers"] if t["primary barrel"] == i]
                for t in triggers:
                    t["primary barrel"] = 0
                key = path if i == 0 else path + "#" + str(i)
                out["mounts"][key] = self.clean({
                    **mount, "barrels": [barrel], "new triggers": triggers, "mounted": True,
                })
        boarding = json.loads((ASSETS / "boarding.json").read_bytes())
        for cue in sorted({e["effect"] for c in boarding["clips"].values() for e in c["effect_events"]}):
            self.pending.append(("effect", cue + ".effect"))
        self.resolve()
        out.update(
            tags=self.linked,
            enums=self.enums,
            material_response_columns=self.response_keys,
            unresolved=sorted(self.missing),
        )
        import seat_actions
        seat_actions.pack(out)
        import player_look
        player_look.pack(out, boarding)
        import seat_camera_data
        seat_camera_data.pack(out, boarding=boarding)
        import seat_detach
        seat_detach.pack(out)
        import swat
        swat.pack(out)
        import stock_modes
        stock_modes.pack(out)
        import match_events
        match_events.pack(out)
        import reclaimer_modes
        reclaimer_modes.pack(out)
        import variant_settings
        variant_settings.pack(out)
        import impact_materials
        impact_materials.pack(out)
        out["counts"] = Counter(p.rsplit(".", 1)[1] for p in sorted(self.sources))
        print(out["counts"], len(self.missing), "unresolved")
        for path in sorted(self.missing)[:8]:
            print("unresolved", path)
        compact(ASSETS / "sandbox_data.json", out)
        compact(ASSETS / "sandbox.json", out)
        # Standalone native verifiers use the combined catalog above. The web
        # loader shares gameplay definitions across matches and only needs the
        # selected BSP's contact slots, terrain layers and water planes.
        maps = out["impact_materials"].pop("maps")
        contacts = out.pop("contacts")
        assert set(maps) == set(contacts) == set(levels)
        for slug, level in levels.items():
            pack = json.loads((ASSETS / f"{slug}_objects.json").read_bytes())
            names = sorted({row["id"] for row in pack["placements"]})
            compact(ASSETS / f"{slug}_level.json", dict(
                level, map_materials=maps[slug], contact_table=contacts[slug], object_models=names))
        compact(ASSETS / "sandbox_common.json", out)


if __name__ == "__main__":
    Sandbox().export()
