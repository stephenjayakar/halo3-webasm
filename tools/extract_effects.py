"""Extract compressed Halo 3 effect definitions into web/assets/effects.json.

Source references (halo3-decomp-ref):
- source/math/function_definitions.cpp (c_function_definition::evaluate_scalar,
  map_to_color_range_legacy) and source/math/function_definition_types.h
- source/effects/light_volume_types.h (s_light_volume_definition)
- source/rasterizer/rasterizer.h (e_alpha_blend_mode)
"""

import json
import struct
from pathlib import Path

import numpy as np
from blam import BASE, Tag, compact
from stage import ASSETS

# e_alpha_blend_mode in halo3-decomp-ref/source/rasterizer/rasterizer.h
ADDITIVE_MODES = {1, 6, 7, 8, 9}
ALPHA_MODES = {2, 3, 4, 5, 10}


def _round_list(values, digits=4):
    return [round(float(v), digits) for v in values]


def decode_scalar(field):
    """Decode scalar bounds from c_function_definition Mapping.data."""
    if not isinstance(field, dict) or "Mapping" not in field:
        return None
    data = field["Mapping"].get("data", b"")
    if len(data) < 12:
        return None
    ftype, flags, const_flag = data[0], data[1], data[2]
    lo, hi = struct.unpack_from("<2f", data, 4)
    if ftype == 1 and not (flags & 1):
        hi = lo
    return {
        "type": int(ftype),
        "flags": int(flags),
        "const": bool(const_flag),
        "range": _round_list([lo, hi], 4),
    }


def decode_color(field):
    """Decode RGB stops per c_function_definition::map_to_color_range_legacy."""
    if not isinstance(field, dict) or "Mapping" not in field:
        return None
    data = field["Mapping"].get("data", b"")
    if len(data) < 20:
        return None
    ftype, flags, count = data[0], data[1], data[2]
    # Little-endian pixel32 layout: [B, G, R, A]
    raw = [[data[i + 2] / 255.0, data[i + 1] / 255.0, data[i] / 255.0] for i in (4, 8, 12, 16)]
    if (ftype == 1 and (not (flags & 1) or count <= 1)) or count == 1:
        stops = [raw[0]]
    elif count == 2:
        stops = [raw[0], raw[3]]
    elif count == 3:
        stops = [raw[0], raw[1], raw[3]]
    elif count == 4:
        stops = raw
    else:
        stops = [raw[0]]
    return [_round_list(c, 4) for c in stops]


def scalar_range(field, default):
    decoded = decode_scalar(field)
    if not decoded:
        return list(default)
    return decoded["range"]


def particle_blend(particle_rel):
    """Inspect .particle postprocess blend mode (rasterizer.h e_alpha_blend_mode)."""
    path = BASE / (particle_rel + ".particle")
    if not path.is_file():
        name = Path(particle_rel).stem.lower()
        if "smoke" in name and "additive" not in name and "fiery" not in name:
            return "alpha"
        return "additive"
    tag = Tag(path).parse()
    rm = tag.get("actual shader?", {})
    pp = rm.get("postprocess", []) if isinstance(rm, dict) else []
    if pp:
        mode = pp[0].get("blend mode")
        if mode in ALPHA_MODES:
            return "alpha"
        if mode in ADDITIVE_MODES:
            return "additive"
    return "additive"


def extract_ltvl(rel):
    """Extract compact profile layers from a .light_volume_system tag."""
    path = BASE / rel
    if not path.is_file():
        return None
    tag = Tag(path).parse()
    layers = []
    for lv in tag.get("light_volumes", []):
        length = scalar_range(lv.get("length"), [1.0, 1.0])
        offset = scalar_range(lv.get("offset"), [0.0, 0.0])
        thickness = scalar_range(lv.get("profile_thickness"), [0.1, 0.2])
        intensity = scalar_range(lv.get("profile_intensity"), [1.0, 1.0])
        alpha = scalar_range(lv.get("profile_alpha"), [0.0, 1.0])
        colors = decode_color(lv.get("profile_color")) or [[1.0, 1.0, 1.0]]
        layers.append(
            {
                "name": lv.get("light_volume name") or "volume",
                "length": length[0],
                "offset": offset[0],
                "thickness": thickness,
                "intensity": intensity,
                "alpha": alpha,
                "colors": colors,
            }
        )
    return {"source": rel, "layers": layers}


def extract_cntl(rel):
    """Extract compact profile layers from a .contrail_system tag."""
    path = BASE / rel
    if not path.is_file():
        return None
    tag = Tag(path).parse()
    layers = []
    for row in tag.get("contrails", []):
        size = scalar_range(row.get("profile size") or row.get("profile_size"), [0.02, 0.02])
        alpha = scalar_range(row.get("profile alpha") or row.get("profile_alpha"), [0.0, 1.0])
        intensity = scalar_range(
            row.get("profile intensity") or row.get("profile_intensity"), [1.0, 1.0]
        )
        colors = (
            decode_color(row.get("profile color") or row.get("profile_color"))
            or [[1.0, 1.0, 1.0]]
        )
        pp = (row.get("actual shader?") or {}).get("postprocess") or []
        layers.append(
            {
                "name": row.get("contrail name") or "contrail",
                "blend": pp[0].get("blend mode") if pp else None,
                "lifespan": scalar_range(row.get("profile lifespan"), [0.0, 0.0]),
                "size": size,
                "alpha": alpha,
                "intensity": intensity,
                "colors": colors,
            }
        )
    return {"source": rel, "layers": layers}


def extract_effect_particles(rel):
    """Extract particle emitter layers and event delays from an .effect tag."""
    path = BASE / rel
    if not path.is_file():
        return None
    tag = Tag(path).parse()
    emitters = []
    for ev in tag.get("events", []):
        delay = ev.get("delay bounds") or (0.0, 0.0)
        delay_sec = round(float(delay[0]), 4)
        for ps in ev.get("particle systems", []):
            pref = ps.get("particle")
            if not pref:
                continue
            ppath = pref["path"]
            pname = ppath.split("\\")[-1]
            blend = particle_blend(ppath)
            for em in ps.get("emitters", []):
                size = scalar_range(em.get("particle size"), [0.2, 0.2])
                life = scalar_range(em.get("particle lifespan"), [0.3, 0.5])
                alpha = scalar_range(em.get("particle alpha"), [0.0, 1.0])
                vel = scalar_range(em.get("particle initial velocity"), [0.0, 0.0])
                radius = scalar_range(em.get("emission radius"), [0.0, 0.2])
                colors = decode_color(em.get("particle tint")) or [[1.0, 1.0, 1.0]]
                emitters.append(
                    {
                        "event": ev.get("event name") or "",
                        "particle": pname,
                        "blend": blend,
                        "delay": delay_sec,
                        "size": size,
                        "lifespan": life,
                        "alpha": alpha,
                        "velocity": vel,
                        "radius": radius,
                        "colors": colors,
                    }
                )
    return {"source": rel, "emitters": emitters}


def guardian_scenario_lift_offsets():
    """Derive exact effect_scenery offsets relative to Guardian lift 'up' markers."""
    sc_path = BASE / "levels/multi/guardian/guardian.scenario"
    meta_path = ASSETS / "guardian_meta.json"
    if not sc_path.is_file() or not meta_path.is_file():
        return {}
    sc = Tag(sc_path).parse()
    pal = sc.get("effect scenery palette", [])
    meta = json.loads(meta_path.read_bytes())
    lifts = meta.get("lifts", [])
    offsets = {}
    for inst in sc.get("effect scenery", []):
        idx = inst.get("type", -1)
        if not (0 <= idx < len(pal)) or not pal[idx].get("name"):
            continue
        ep = np.array(inst["object data"]["position"], dtype=float)
        best = min(lifts, key=lambda item: np.linalg.norm(np.array(item["position"]) - ep))
        up = next(
            (f for f in best["fields"] if f["phantom"]["marker name"] == "up"),
            best["fields"][0],
        )
        um = np.array(up["derived_world"]["marker"], dtype=float)
        d = np.array(up["derived_world"]["direction"], dtype=float)
        delta = ep - um
        offsets[best["id"]] = {
            "source": "levels/multi/guardian/guardian.scenario",
            "effect_scenery": pal[idx]["name"]["path"].replace("\\", "/"),
            "delta_z": round(float(delta[2]), 4),
            "along_dir": round(float(np.dot(delta, d)), 4),
        }
    return offsets


def extract_minilift_pads():
    """Extract authored fx_minilift_pad local markers from minilift.render_model."""
    rel = "objects/levels/multi/guardian/minilift/minilift.render_model"
    path = BASE / rel
    if not path.is_file():
        return []
    rm = Tag(path).parse()
    for group in rm.get("marker groups", []):
        if group["name"] == "fx_minilift_pad":
            return [_round_list(m["translation"], 4) for m in group["markers"]]
    return []


def extract_lifts():
    offsets = guardian_scenario_lift_offsets()
    holy_ltvl = extract_ltvl("levels/multi/guardian/fx/holy_light_lift/holy_light_lift.light_volume_system")
    mancannon_ltvl = extract_ltvl("levels/multi/guardian/fx/mancannon/mancannon.light_volume_system")
    minilift_ltvl = extract_ltvl("levels/multi/guardian/fx/minilift/minilift.light_volume_system")
    river_long = extract_effect_particles("levels/multi/riverworld/fx/man_cannon/man_cannon.effect")
    river_short = extract_effect_particles("levels/multi/riverworld/fx/man_cannon/mini_man_cannon.effect")

    assert holy_ltvl and mancannon_ltvl and minilift_ltvl
    assert river_long and river_short

    lifts = {
        "holy_light_guardian": {
            "style": "column",
            "skip_vehicle_fields": True,
            "base_z_offset": max(0.0, offsets.get("holy_light_guardian", {}).get("delta_z", 0.68)),
            "scenario_offset": offsets.get("holy_light_guardian"),
            "volume": holy_ltvl,
        },
        "man_cannon_guardian_ii": {
            "style": "arc",
            "skip_vehicle_fields": True,
            "skip_underground_up": True,
            "scenario_offset": offsets.get("man_cannon_guardian_ii"),
            "volume": mancannon_ltvl,
        },
        "man_cannon_guardian_iii": {
            "style": "arc",
            "skip_vehicle_fields": True,
            "skip_underground_up": True,
            "scenario_offset": offsets.get("man_cannon_guardian_iii"),
            "volume": mancannon_ltvl,
        },
        "minilift": {
            "style": "pad",
            "skip_vehicle_fields": True,
            "pad_markers_local": extract_minilift_pads(),
            "volume": minilift_ltvl,
        },
        "man_cannon_river": {
            "style": "river_plume",
            "skip_vehicle_fields": True,
            "long_min_vel": 10.0,
            "long": river_long,
            "short": river_short,
        },
    }
    return lifts


def summarize_explosion(rel):
    """Compress an explosion .effect into timed flash, burst, fireball, arc, spark, smoke stages."""
    raw = extract_effect_particles(rel)
    if not raw:
        return None
    stages = {
        "source": rel,
        "flash": None,
        "plasma": [],
        "fireball": [],
        "arcs": [],
        "sparks": [],
        "smoke": [],
        "ring": None,
    }
    for em in raw["emitters"]:
        name = em["particle"].lower()
        entry = {
            "particle": em["particle"],
            "blend": em["blend"],
            "delay": em["delay"],
            "size": em["size"],
            "lifespan": em["lifespan"],
            "alpha": em["alpha"],
            "colors": em["colors"],
        }
        if "explosive_flash" in name:
            stages["flash"] = entry
        elif "blast_radius" in name or "distortion_ring" in name:
            if stages["ring"] is None:
                stages["ring"] = entry
        elif "electric_" in name:
            stages["arcs"].append(entry)
        elif "spark" in name or "light_spike" in name or "needler_shard" in name:
            stages["sparks"].append(entry)
        elif "fireball" in name or "fire_" in name or "smoke_fiery" in name:
            stages["fireball"].append(entry)
        elif "plasma_" in name:
            stages["plasma"].append(entry)
        elif "smoke" in name:
            stages["smoke"].append(entry)
    max_life = 0.35
    for key in ("plasma", "fireball", "arcs", "sparks", "smoke"):
        for item in stages[key]:
            max_life = max(max_life, item["delay"] + max(item["lifespan"]))
    if stages["flash"]:
        max_life = max(max_life, stages["flash"]["delay"] + max(stages["flash"]["lifespan"]))
    stages["duration"] = round(min(max_life, 2.8), 3)
    return stages


def extract_explosions():
    sources = {
        "covenant_medium": "fx/scenery_fx/explosions/covenant_explosion_medium/covenant_explosion_medium.effect",
        "frag": "objects/weapons/grenade/frag_grenade/fx/detonation.effect",
        "plasma_grenade": "objects/weapons/grenade/plasma_grenade/fx/detonation.effect",
        "claymore": "objects/weapons/grenade/claymore_grenade/fx/detonation.effect",
        "rocket": "objects/weapons/support_high/rocket_launcher/fx/detonation.effect",
        "flak": "objects/weapons/support_high/flak_cannon/fx/detonation.effect",
        "supercombine": "objects/weapons/pistol/needler/fx/super_detonation.effect",
        "gravity_hammer": "objects/weapons/melee/gravity_hammer/fx/gravity_hammer_impact.effect",
    }
    out = {}
    for key, rel in sources.items():
        summary = summarize_explosion(rel)
        assert summary is not None, rel
        out[key] = summary

    # Record scenery destruction debris links for Guardian battery and power_core_for_stable.
    scenery_links = {}
    for crate_id, rel in (
        ("battery", "objects/gear/covenant/military/battery/fx/trans_battery_destroyed.effect"),
        ("power_core_for_stable", "objects/gear/forerunner/power_core_for/fx/trans_destruction.effect"),
    ):
        if (BASE / rel).is_file():
            scenery_links[crate_id] = {
                "visual_profile": "covenant_medium",
                "debris_effect": rel,
            }
    out["scenery_profiles"] = scenery_links
    return out


def extract_projectiles():
    """Follow each object's attachments, including mounted projectiles.

    Keep this table in CompiledSandbox::compile order. Halo effect events are
    sequential. In particular flak starts with different light and trail tags
    during its arming event. A missing attachment must never borrow a visually
    similar weapon's definition.
    """
    data = json.loads((ASSETS / "sandbox_data.json").read_text(encoding="utf8"))
    tags = data["tags"]
    grenades = {v["projectile"]: k for k, v in data["grenades"].items()}
    out = []
    for path in sorted(k for k in tags if k.endswith(".projectile")):
        name = path.rsplit("\\", 1)[-1].removesuffix(".projectile")
        entry = {"path": path, "name": name, "events": []}
        if path in grenades:
            entry["grenade"] = grenades[path]
        for attachment in tags[path]["object"].get("attachments") or []:
            link = attachment.get("type") or ""
            if not link.endswith(".effect"):
                continue
            clock = 0.0
            for event in tags.get(link, {}).get("events") or []:
                clock += event["delay bounds"][0]
                phase = {"start": clock}
                for part in event.get("parts") or []:
                    rel = (part.get("type") or "").replace("\\", "/")
                    if rel.endswith(".light_volume_system"):
                        phase["volume"] = extract_ltvl(rel)
                        assert phase["volume"], rel
                    if rel.endswith(".contrail_system"):
                        phase["contrail"] = extract_cntl(rel)
                        assert phase["contrail"], rel
                if len(phase) > 1:
                    entry["events"].append(phase)
                clock += event["duration bounds"][0]
            # Keep exhaust distinct from a plasma wake even when the projectile
            # has the same color. The compact sandbox omits particle systems.
            if (BASE / link).is_file():
                particles = sorted({
                    system["particle"]["path"].rsplit("\\", 1)[-1]
                    for event in Tag(BASE / link).parse()["events"]
                    for system in event.get("particle systems") or []
                    if (system.get("particle") or {}).get("path")
                })
                if particles:
                    entry["particles"] = sorted(set(entry.get("particles", [])) | set(particles))
        out.append(entry)
    return out


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    lifts = extract_lifts()
    explosions = extract_explosions()
    projectiles = extract_projectiles()

    definition = {
        "format": "H3FX2",
        "replaces": {
            "lifts": True,
            "projectiles": True,
            "vfxKinds": [0, 1, 2, 3, 4, 5, 6],
        },
        "lifts": lifts,
        "explosions": explosions,
        "projectiles": projectiles,
        "approximations": [
            "Particle bitmaps are not staged; web/src/effects.js uses procedural soft-falloff WebGL2 fragment shapes instead of sprite sheets.",
            "Guardian lift .effect tags (holy_light_lift.effect, mancannon.effect, minilift.effect) are absent from work/stage/tags; lift color, thickness, and length come directly from staged .light_volume_system tags plus guardian.scenario effect_scenery offsets and minilift.render_model fx_minilift_pad markers.",
            "Valhalla man_cannon_river skips fields with vehicles=true (launch_volume_vehicle) so effects are not doubled.",
            "Brute Shot detonation.effect is absent from work/stage/tags; warm/fiery blasts fall back to claymore/frag explosion profiles.",
            "Simulation emits short-lived Explosion rows (e.g. 0.15s flash); Effects tracks active bursts visually so authored secondary fireball, arcs, sparks, and smoke finish over their extracted lifespans.",
        ],
    }
    out_path = ASSETS / "effects.json"
    compact(out_path, definition)
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"effects.json: {len(lifts)} lifts, {len(explosions) - 1} explosions, "
        f"{len(projectiles)} projectiles ({size_kb:.1f} KB)"
    )


if __name__ == "__main__":
    main()
