"""Canonical inventory and authored render model selections."""

from pathlib import Path

from blam import BASE, BSP, Tag
from stage import ROOT, STAGE

WEAPONS = [
    "assault_rifle",
    "battle_rifle",
    "covenant_carbine",
    "smg",
    "smg_silenced",
    "magnum",
    "automag",
    "shotgun",
    "sniper_rifle",
    "beam_rifle",
    "plasma_pistol",
    "plasma_rifle",
    "plasma_rifle_red",
    "spike_rifle",
    "excavator",
    "needler",
    "brute_shot",
    "rocket_launcher",
    "spartan_laser",
    "flak_cannon",
    "sentinel_gun",
    "energy_blade",
    "gravity_hammer",
    "flamethrower",
    "machinegun_turret",
    "plasma_cannon",
    "missile_pod",
    "golf_club",
]
GRENADES = ["frag_grenade", "plasma_grenade", "claymore_grenade", "firebomb_grenade"]
EQUIPMENT = [
    "bubbleshield",
    "regenerator",
    "powerdrain",
    "gravlift",
    "tripmine",
    "instantcover",
    "superflare",
    "jammer",
    "autoturret",
    "powerup_blue",
    "powerup_red",
    "powerup_yellow",
]
LIFTS = [
    "man_cannon_guardian_ii",
    "man_cannon_guardian_iii",
    "holy_light_guardian",
    "minilift",
]
CRATES = ["battery", "power_core_for_stable"]
# Objective items use the same authored FP, world and physics bindings as
# regular weapons. They do not belong in the armory or random weapon pool.
OBJECTIVE_WEAPONS = ["flag", "ball", "assault_bomb"]
HANDHELD = WEAPONS + OBJECTIVE_WEAPONS

GROUPS = {
    "rmsh": "shader",
    "rmhg": "shader_halogram",
    "rmtr": "shader_terrain",
    "rmfl": "shader_foliage",
    "rmcs": "shader_custom",
    "rmw ": "shader_water",
    "rmd ": "shader_decal",
}


def shader_path(ref):
    return BASE / (ref["path"] + "." + GROUPS[ref["group"]])


def files():
    paths = [STAGE / p for p in (ROOT / "selection.txt").read_text().splitlines()]
    golf = BASE / "objects/levels/dlc/shared/golf_club"
    paths.extend(golf.rglob("*.render_model"))
    paths.extend(golf.rglob("*.model_animation_graph"))
    return paths


def weapon_models():
    # source/objects/objects.cpp, object_get_render_model. Placed, attached
    # and dropped instances use the object model, not the HUD/FP model.
    weapons = {p.stem: p for p in files() if p.suffix == ".weapon"}
    for key in HANDHELD:
        obj = Tag(weapons[key]).parse()["item"]["object"]
        yield key, obj, Tag(BASE / (obj["model"]["path"] + ".model")).parse()


def models():
    names = {p.stem: p for p in files() if p.suffix == ".render_model"}
    names["man_cannon_river"] = BASE / "objects/levels/multi/riverworld/man_cannon_river/man_cannon_river.render_model"
    ids = {k: "fp_" + k if "fp_" + k in names else k for k in WEAPONS + GRENADES}
    for k in ("flamethrower", "machinegun_turret", "plasma_cannon", "missile_pod"):
        ids[k] = k + "_weapon"
    sword = Tag(BASE / "objects/weapons/melee/energy_blade/energy_blade.model").parse()
    ids["energy_blade"] = Path(sword["render model"]["path"]).name
    for k in EQUIPMENT + LIFTS + CRATES + ["mp_masterchief"]:
        ids[k] = k
        if k + "_equipment" in names:
            ids[k + "_equipment"] = k + "_equipment"
    ids.update(assault_bomb="fp_assault_bomb", ball="fp_ball", fp_arms="fp", needler_shard="needler_shard")
    ids["man_cannon_river"] = "man_cannon_river"
    ids["flag"] = "fp_flag"
    for key, name in ids.items():
        yield key, names[name], Tag(names[name]).parse()
    for key, _, model in weapon_models():
        path = BASE / (model["render model"]["path"] + ".render_model")
        yield "world_" + key, path, Tag(path).parse()


def sections(v):
    for region in v["regions"]:
        prefs = (
            ("legacy",)
            if v["name"] in ("mp_masterchief", "fp")
            else ("active", "default", "base")
        )
        choices = region["permutations"]
        p = next(
            (p for name in prefs for p in choices if p["name"] == name), choices[0]
        )
        if p["mesh index"] >= 0:
            yield from range(p["mesh index"], p["mesh index"] + p["mesh count"])


def shaders():
    paths = {
        p
        for p in files()
        if p.suffix in (".shader", ".shader_terrain", ".shader_halogram")
        and "\\multi\\guardian\\" in str(p)
    }
    paths.update(shader_path(m["render method"]) for m in Tag(BSP).parse()["materials"])
    for key, path, v in models():
        for i in sections(v):
            for part in v["render geometry"]["meshes"][i]["parts"]:
                ref = v["materials"][part["render method index"]]["render method"]
                paths.add(shader_path(ref))
    return sorted(paths)


def parameters(path):
    return {
        p["parameter name"]: p for p in Tag(path).parse()["render_method"]["parameters"]
    }


def maps(params):
    textures = {
        k: v["bitmap"]["path"]
        for k, v in params.items()
        if v["bitmap"]
        and any(
            s in k
            for s in (
                "base_map",
                "albedo",
                "diffuse",
                "self_illum",
                "detail_map",
                "color_map",
                "overlay_map",
                "tex0_sampler",
                "alpha_test_map",
            )
        )
    }
    if not textures and params.get("environment_map", {}).get("bitmap"):
        textures["environment_map"] = params["environment_map"]["bitmap"]["path"]
    return textures
