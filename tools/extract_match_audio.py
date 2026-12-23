"""Extract verified match, vehicle, turret, and fidelity audio cues into web/assets/match_audio/."""

import json
import subprocess
import tempfile
import wave
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from bank import samples
from blam import BASE, Tag, compact
from stage import ARCHIVE, ASSETS, EXE, PC, atomic_output, members
from vorbis import decode

OUT = ASSETS / "match_audio"
OPUS_PRESKIP_SAMPLES = 312
OPUS_PRESKIP_SEC = round(OPUS_PRESKIP_SAMPLES / 48000.0, 6)

VEHICLE_ENGINE_LSND = {
    "warthog": "sound/vehicles/warthog/new_warthog_left/new_warthog_left",
    "mongoose": "sound/vehicles/mongoose/mongoose_engine/mongoose_engine2_left/mongoose_engine2_left",
    "ghost": "sound/vehicles/ghost/ghost_left/ghost_left",
    "banshee": "sound/vehicles/banshee/banshee_multi_eng_left/banshee_multi_eng_left",
    "brute_chopper": "sound/vehicles/brute_chopper/chopper_engine_left/chopper_engine_left",
    "hornet": "sound/vehicles/hornet/hornet_eng_left/hornet_eng_left",
    "mauler": "sound/vehicles/mauler/mauler_left/mauler_left",
    "scorpion": "sound/vehicles/scorpion/scorpion_engine_left/scorpion_engine_left",
    "wraith": "sound/vehicles/wraith/wraith_engine_left/wraith_engine_left",
    "behemoth": "sound/vehicles/behemoth/behemoth_left/behemoth_left",
}

VEHICLE_BOOST_LSND = {
    "ghost": "sound/vehicles/ghost/ghost_boost_left/ghost_boost_left",
    "banshee": "sound/vehicles/banshee/banshee_boost_left/banshee_boost_left",
    "brute_chopper": "sound/vehicles/brute_chopper/chopper_boost_l/chopper_boost_l",
    "hornet": "sound/vehicles/hornet/hornet_boost_left/hornet_boost_left",
    "wraith": "sound/vehicles/wraith/w_boost_left/w_boost_left",
}

VEHICLE_HORN_LSND = {
    "warthog_horn": "sound/vehicles/warthog/warthog_horn/warthog_horn",
    "mongoose_horn": "sound/vehicles/mongoose/mongoose_horn/mongoose_horn",
    "behemoth_horn": "sound/vehicles/behemoth/behemoth_horn/behemoth_horn",
}

EXTRA_LSND = {
    "scorpion_treads": "sound/vehicles/scorpion/scorpion_treads_left/scorpion_treads_left",
    "turret_traverse": "sound/weapons/chain_gun/traverse/traverse",
    "scorpion_cannon_traverse": "sound/weapons/chain_gun/traverse/wart_traverse/wart_traverse",
    "chaingun_spin": "sound/weapons/chain_gun/chain_spin/chain_spin",
    "cov_battery_loop": "sound/materials/gear/cov_battery_loop/cov_battery_loop",
    "power_core_for_loop": "sound/materials/gear/power_core_for_loop/power_core_for_loop",
    "fusion_coil_loop": "sound/materials/gear/fusion_coil_loop/fusion_coil_loop",
    "invisibility_loop": "sound/weapons/equipment/invisibility/invisibility_loop/invisibility_loop",
    "invincibility_loop": "sound/weapons/equipment/invincibility/invincibility_loop/invincibility_loop",
    "guardian_lift_up_medium": "sound/device_machines/doors_lifts/gaurdian_lift_up_medium/gaurdian_lift_up_medium",
    "guardian_lift_up": "sound/device_machines/doors_lifts/gaurdian_lift_up/gaurdian_lift_up",
    "guardian_lift_small": "sound/device_machines/doors_lifts/gaurdian_activate_lift_small/gaurdian_activate_lift_small",
    "guardian_lift_idle": "sound/device_machines/doors_lifts/gaudian_lift_loop/gaudian_lift_loop",
    "guardian_medium_lift_idle": "sound/device_machines/doors_lifts/gaurdian_medium_lifts/gaurdian_medium_lifts",
    "guardian_small_lift_idle": "sound/device_machines/doors_lifts/gaurdian_lift_small_loop/gaurdian_lift_small_loop",
}

SMG_FIRE_LSND = {
    "smg_loop": "sound/weapons/smg/smg_loop/smg_loop",
    "smg_loop_left": "sound/weapons/smg/smg_loop_left/smg_loop_left",
    "smg_loop_right": "sound/weapons/smg/smg_loop_right/smg_loop_right",
    "smg_lod_far": "sound/weapons/smg/smg_lod_far/smg_lod_far",
}

SMG_SILENCED_LAYERS = {
    "smg_silenced_recon": ("sound/weapons/smg/smg_recon", 3),
    "smg_silenced_mech": ("sound/weapons/smg/fire_silenced3", 3),
    "smg_silenced_tails_ext": ("sound/weapons/smg/smg_silenced_tails_ext", 3),
    "smg_silenced_tails_int": ("sound/weapons/smg/smg_silenced_tails_int", 3),
}

LASER_CHARGE_LSND = {
    "spartan_laser_charge": "sound/weapons/spartan_laser/charging/charging",
}

LASER_FIRE_LAYERS = {
    "spartan_laser_fire_main": ("sound/weapons/spartan_laser/fire", 3),
    "spartan_laser_overheat": ("sound/weapons/spartan_laser/spartan_laser_overheat", 3),
    "spartan_laser_lod_far": ("sound/weapons/spartan_laser/spartan_laser_lod_far", 3),
}

def zoom_sounds():
    """units_weapon_update_zoom_sound uses the held .weapon or the biped's binoculars."""
    from catalog import WEAPONS, files
    tags = {p.stem: p for p in files() if p.suffix == ".weapon"}
    routes, groups = {}, {}
    for name in WEAPONS:
        weapon = Tag(tags[name]).parse()
        if not weapon["magnification levels"]:
            continue
        for side in ("in", "out"):
            ref = weapon[f"zoom-{side} sound"]
            if not ref:
                continue
            assert ref["group"] == "snd!"
            path = ref["path"].replace("\\", "/")
            cue = Path(path).name
            if cue == "zoom_" + side:
                cue = Path(path).parent.name + "_" + cue
            assert groups.setdefault(cue, (path, 1)) == (path, 1)
            routes[f"zoom/{name}/{side}"] = cue
    return routes, groups


def binocular_sounds():
    # units.cpp: unit_get_zoom_in_sound, unit_get_zoom_out_sound.
    representation = Tag(BASE / "globals/globals.globals").parse()["@player representation"][0]
    return {key: (representation[name]["path"].replace("\\", "/"), 1)
            for key, name in (("binocs_in_click", "binoculars zoom in sound"),
                              ("binocs_out_click", "binoculars zoom out sounds"))}


LASER_FP_SOUNDS = {
    "spartan_laser_ready": ("sound/weapons/spartan_laser/fp_spartan_laser/fp_spartan_laser_ready", 3),
    "spartan_laser_zoom_in": ("sound/weapons/spartan_laser/spartan_laser_zoom_in", 1),
    "spartan_laser_zoom_out": ("sound/weapons/spartan_laser/spartan_laser_zoom_out", 1),
}

EQUIPMENT_SOUNDS = {
    "bubbleshield": ("sound/weapons/equipment/bubble_shield/bubble_activate", 1),
    "bubbleshield_in": ("sound/weapons/equipment/bubble_shield/bubble_loop/track1/in", 1),
    "bubbleshield_deactivate": ("sound/weapons/equipment/bubble_shield/bubble_deativate", 1),
    "regenerator": ("sound/weapons/equipment/regenerator/regenerator_arm", 1),
    "powerdrain": ("sound/weapons/equipment/power_drain/power_drain_flash", 1),
    "tripmine": ("sound/weapons/equipment/tripmine/tripmine_armed", 1),
    "instantcover": ("sound/weapons/equipment/instantcover/instant_cover_deploy_delay", 1),
    "superflare": ("sound/weapons/equipment/superflare/superflare_arm", 1),
    "jammer": ("sound/weapons/equipment/jammer/jammer_arm", 1),
    "jammer_windup": ("sound/weapons/equipment/jammer/jammer_windup", 1),
    "autoturret": ("sound/weapons/autoturret/autoturret_deploy/autoturret_deploy", 1),
}

# (lsnd_rel, track_index, out_prefix, max_loop_perms, in_key_override, skip_silent_in, skip_silent_loop)
EQUIPMENT_LSND_SPECS = [
    ("sound/weapons/equipment/bubble_shield/bubble_loop/bubble_loop", 0, "bubbleshield_loop_outer", 1, None, False, False),
    ("sound/weapons/equipment/bubble_shield/bubble_loop/bubble_loop", 1, "bubbleshield_loop_inner", 1, None, False, False),
    ("sound/weapons/equipment/regenerator/regenerator_looping/regenerator_looping", 0, "regenerator_loop", 3, None, False, False),
    ("sound/weapons/equipment/power_drain/power_drain_loop/power_drain_loop", 0, "powerdrain_loop_track1", 1, None, False, False),
    ("sound/weapons/equipment/power_drain/power_drain_loop/power_drain_loop", 1, "powerdrain_loop_track2", 1, None, False, False),
    ("sound/weapons/equipment/gravlift/gravlift_loop/gravlift_loop", 0, "gravlift_loop", 4, "gravlift", False, False),
    ("sound/weapons/equipment/gravlift/gravlift_up/gravlift_up", 0, "gravlift_up", 1, None, False, True),
    ("sound/weapons/equipment/tripmine/tripmine_beep/tripmine_beep", 0, "tripmine_beep", 1, None, True, False),
    ("sound/weapons/equipment/tripmine/tripmine_loop/tripmine_loop", 0, "tripmine_loop", 3, None, False, False),
    ("sound/weapons/equipment/instantcover/instantcover_loop/instantcover_loop", 0, "instantcover_loop", 4, None, False, False),
    ("sound/weapons/equipment/superflare/superflare_loop/superflare_loop", 0, "superflare_loop", 1, None, False, False),
    ("sound/weapons/equipment/jammer/jammer_looping/jammer_looping", 0, "jammer_loop", 1, None, False, False),
]

ENGINE_PITCH_PICK = {
    "warthog": ("idle", "hi"),
    "mongoose": ("idle", "hi"),
    "ghost": ("lo", "hi"),
    "banshee": ("banshee_idle_stereo", "banshee_hi_stereo"),
    "brute_chopper": ("idle", "hi"),
    "hornet": ("hornet_idle_left", "hornet_hi_left"),
    "mauler": ("|default|", None),
    "scorpion": ("low", "med"),
    "wraith": ("|default|", None),
    "behemoth": ("idle", "moving"),
}

DIRECT_SOUNDS = {
    "warthog_shift": ("sound/vehicles/warthog/warthog_shift", 1),
    "warthog_suspension": ("sound/vehicles/warthog/warthog_suspension", 1),
    "mongoose_suspension": ("sound/vehicles/warthog/warthog_mong_suspension", 1),
    "chaingun_turret_fire": ("sound/weapons/chain_gun/chaingun_fire_h3", 2),
    "gauss_turret_fire": ("sound/weapons/gauss_rifle/fire", 2),
    "gauss_turret_fire_anim": ("sound/weapons/gauss_rifle/gauss_fire_animation", 1),
    "ghost_gun_fire": ("sound/vehicles/ghost/ghost_fire", 2),
    "banshee_gun_fire": ("sound/vehicles/banshee/banshee_fire", 2),
    "banshee_bomb_fire": ("sound/vehicles/banshee/banshee_cannon_fire_h3", 2),
    "chopper_gun_fire": ("sound/vehicles/brute_chopper/chopper_gun_fire", 2),
    "hornet_chaingun_fire": ("sound/vehicles/hornet/hornet_chain_gun", 2),
    "hornet_missile_fire": ("sound/vehicles/hornet/hornet_missile_launcher/hornet_missile_fire", 2),
    "scorpion_cannon_fire": ("sound/vehicles/scorpion/scorpion_cannon_fire", 2),
    "scorpion_anti_infantry_fire": ("sound/weapons/chain_gun/fire", 2),
    "shade_turret_fire": ("sound/vehicles/phantom/shade_turret_fire", 2),
    "wraith_mortar_fire": ("sound/vehicles/wraith/wraith_fire_mortar", 2),
    "wraith_mortar_detonation": ("sound/vehicles/wraith/wraith_projectile_expl", 2),
    "wraith_anti_air_fire": ("sound/vehicles/wraith/flak_fire_h3", 2),
    "plasma_turret_fire": ("sound/vehicles/spectre/spectre_turret_fire", 2),
    "machinegun_turret_fire": ("sound/weapons/machinegun_turret/machine_gun_turret_fire", 2),
    "flak_detonation": ("sound/weapons/flak_cannon/flak_expl", 2),
    "rocket_detonation": ("sound/weapons/rocket_launcher/rocket_expl", 2),
    "hum_damage_large": ("sound/vehicles/damage_effects/hum_damage_large", 3),
    "cov_damage_large": ("sound/vehicles/damage_effects/cov_damage_large", 3),
    "cov_damage_med": ("sound/vehicles/damage_effects/cov_damage_med", 2),
    "cov_damage_small": ("sound/vehicles/damage_effects/cov_damage_small", 2),
    "h_turret_explosion": ("sound/vehicles/damage_effects/h_turret_explosion", 2),
    "phantom_destroyed_lod": ("sound/vehicles/phantom/phantom_destroyed_lod", 1),
    "h3_lrg_explosion": ("sound/visual_fx/h3_lrg_explosion", 2),
    "h3_med_explosion": ("sound/visual_fx/h3_med_explosion", 2),
    "h3_dist_explosion": ("sound/visual_fx/h3_dist_explosion", 2),
    "human_explosion_small": ("sound/visual_fx/human_explosion_small", 2),
    "warthog_d_enter": ("sound/characters/masterchief/mc_warthog_d_enter", 1),
    "warthog_d_exit": ("sound/characters/masterchief/mc_warthog_d_exit", 1),
    "warthog_p_enter": ("sound/characters/masterchief/mc_warthog_p_enter", 1),
    "warthog_p_exit": ("sound/characters/masterchief/mc_warthog_p_exit", 1),
    "warthog_g_enter": ("sound/characters/masterchief/mc_warthog_g_enter", 1),
    "warthog_g_exit": ("sound/characters/masterchief/mc_warthog_g_exit", 1),
    "mongoose_d_enter": ("sound/characters/masterchief/mc_mongoose_enter", 1),
    "mongoose_d_exit": ("sound/characters/masterchief/mc_mongoose_exit", 1),
    "mongoose_p_enter": ("sound/characters/masterchief/mc_mongoose_p_enter", 1),
    "ghost_d_enter": ("sound/characters/masterchief/mc_ghost_d_enter", 1),
    "ghost_d_exit": ("sound/characters/masterchief/mc_ghost_d_exit", 1),
    "banshee_d_enter": ("sound/characters/masterchief/mc_banshee_enter", 1),
    "banshee_d_exit": ("sound/characters/masterchief/mc_banshee_exit", 1),
    "banshee_canopy_open": ("sound/vehicles/banshee/banshee_open", 1),
    "banshee_canopy_close": ("sound/vehicles/banshee/banshee_close", 1),
    "chopper_d_enter": ("sound/characters/masterchief/mc_chopper_d_any_enter", 1),
    "chopper_d_exit": ("sound/characters/masterchief/mc_chopper_d_any_exit", 1),
    "hornet_d_enter": ("sound/characters/masterchief/mc_hornet_d_any_enter", 1),
    "hornet_d_exit": ("sound/characters/masterchief/mc_hornet_d_any_exit", 1),
    "hornet_p_enter": ("sound/characters/masterchief/mc_hornet_p_l_any_enter", 1),
    "hornet_p_exit": ("sound/characters/masterchief/mc_hornet_p_l_any_exit", 1),
    "hornet_canopy_open": ("sound/vehicles/hornet/hornet_canopy_open", 1),
    "hornet_canopy_close": ("sound/vehicles/hornet/hornet_canopy_close", 1),
    "mauler_d_enter": ("sound/characters/masterchief/mc_mauler_d_enter", 1),
    "mauler_d_exit": ("sound/characters/masterchief/mc_mauler_d_exit", 1),
    "mauler_g_enter": ("sound/characters/masterchief/mc_mauler_g_enter_a", 1),
    "mauler_g_exit": ("sound/characters/masterchief/mc_mauler_g_exit", 1),
    "mauler_p_enter": ("sound/characters/masterchief/mc_mauler_p_r_enter", 1),
    "mauler_p_exit": ("sound/characters/masterchief/mc_mauler_p_r_exit", 1),
    "scorpion_d_enter": ("sound/characters/masterchief/mc_scorpion_d_enter", 1),
    "scorpion_d_exit": ("sound/characters/masterchief/mc_scorpion_d_exit", 1),
    "scorpion_g_enter": ("sound/characters/masterchief/mc_scorpion_g_enter", 1),
    "scorpion_g_exit": ("sound/characters/masterchief/mc_scorpion_g_exit", 1),
    "scorpion_hatch_open": ("sound/vehicles/scorpion/scorpion_hatch_opening", 1),
    "scorpion_hatch_close": ("sound/vehicles/scorpion/scorpion_hatch_closing", 1),
    "shade_d_enter": ("sound/characters/masterchief/mc_shade_d_enter", 1),
    "shade_d_exit": ("sound/characters/masterchief/mc_shade_d_exit", 1),
    "shade_open": ("sound/vehicles/shade/shade_opening", 1),
    "shade_close": ("sound/vehicles/shade/shade_closing", 1),
    "wraith_d_enter": ("sound/characters/masterchief/mc_wraith_d_enter", 1),
    "wraith_d_exit": ("sound/characters/masterchief/mc_wraith_d_exit", 1),
    "wraith_g_enter": ("sound/characters/masterchief/mc_wraith_turret_enter", 1),
    "wraith_g_exit": ("sound/characters/masterchief/mc_wraith_turret_exit", 1),
    "wraith_open": ("sound/vehicles/wraith/wraith_open", 1),
    "wraith_close": ("sound/vehicles/wraith/wraith_close", 1),
    "behemoth_d_enter": ("sound/characters/masterchief/mc_turret_longmove", 1),
    "turret_g_enter": ("sound/characters/masterchief/mc_stationary_turret", 1),
    "turret_g_exit": ("sound/characters/masterchief/mc_stationarty_turret_exit", 1),
    "turret_detach": ("sound/weapons/machinegun_turret/turret_detach", 1),
    "br_reload_empty": ("sound/weapons/battle_rifle/battle_rifle_fp/br_reload_empty", 3),
    "br_reload_full": ("sound/weapons/battle_rifle/battle_rifle_fp/br_reload_full", 3),
    "br_melee1": ("sound/weapons/battle_rifle/battle_rifle_fp/br_melee1", 3),
    "br_melee2": ("sound/weapons/battle_rifle/battle_rifle_fp/br_melee2", 3),
    "br_ready": ("sound/weapons/battle_rifle/battle_rifle_fp/br_ready", 2),
    "battle_rifle_zoom_in": ("sound/weapons/battle_rifle/battle_rifle_zoom_in", 1),
    "battle_rifle_zoom_out": ("sound/weapons/battle_rifle/battle_rifle_zoom_out", 1),
    "battle_rifle_ammo": ("sound/weapons/battle_rifle/battle_rifle_ammo", 1),
    "br_lod_far": ("sound/weapons/battle_rifle/br_lod_far", 2),
    "eject_br": ("sound/weapons/battle_rifle/eject_br", 4),
    "invisibility_activate": ("sound/weapons/equipment/invisibility/invisibility_activate", 1),
    "invisibility_deactivate": ("sound/weapons/equipment/invisibility/invisibility_deactivate", 1),
    "pickup_invis": ("sound/game_sfx/multiplayer/pickup_invis", 1),
    "equipment_pickup": ("sound/weapons/equipment/equipment_pickup", 3),
    "countdown_for_respawn": ("sound/game_sfx/multiplayer/countdown_for_respawn", 1),
    "player_respawn": ("sound/game_sfx/multiplayer/player_respawn", 1),
    "player_timer_beep": ("sound/game_sfx/multiplayer/player_timer_beep", 1),
    "teleporter_activate": ("sound/game_sfx/multiplayer/teleporter_activate", 1),
    "comm_fail": ("sound/game_sfx/multiplayer/comm_fail", 1),
    "death_gurgle": ("sound/game_sfx/ui/death_gurgle", 1),
}

MP_ANNOUNCER_CUES = {
    "suicide": "sound/dialog/multiplayer_en/general/suicide",
    "betrayal": "sound/dialog/multiplayer_en/general/betrayal",
    "betrayed": "sound/dialog/multiplayer_en/general/betrayed",
    "one_min_remaining": "sound/dialog/multiplayer_en/general/one_min_remaining",
    "ten_secs_remaining": "sound/dialog/multiplayer_en/general/ten_secs_remaining",
    "sudden_death": "sound/dialog/multiplayer_en/general/sudden_death",
    "round_over": "sound/dialog/multiplayer_en/general/round_over",
    "killtrocity": "sound/dialog/multiplayer_en/flavor/killtrocity",
    "killimanjaro": "sound/dialog/multiplayer_en/flavor/killimanjaro",
    "killtastrophe": "sound/dialog/multiplayer_en/flavor/killtastrophe",
    "killpocalypse": "sound/dialog/multiplayer_en/flavor/killpocalypse",
    "killionaire": "sound/dialog/multiplayer_en/flavor/killionaire",
    "killing_frenzy": "sound/dialog/multiplayer_en/flavor/killing_frenzy",
    "rampage": "sound/dialog/multiplayer_en/flavor/rampage",
    "untouchable": "sound/dialog/multiplayer_en/flavor/untouchable",
    "invincible": "sound/dialog/multiplayer_en/flavor/invincible",
    "splatter_spree": "sound/dialog/multiplayer_en/flavor/splatter_spree",
    "vehicular_manslaughter": "sound/dialog/multiplayer_en/flavor/vehicular_manslaughter",
    "sniper_spree": "sound/dialog/multiplayer_en/flavor/sniper_spree",
    "sharpshooter": "sound/dialog/multiplayer_en/flavor/sharpshooter",
    "shotgun_spree": "sound/dialog/multiplayer_en/flavor/shotgun_spree",
    "open_season": "sound/dialog/multiplayer_en/flavor/open_season",
    "sword_spree": "sound/dialog/multiplayer_en/flavor/sword_spree",
    "slice_n_dice": "sound/dialog/multiplayer_en/flavor/slice_n_dice",
    "extermination": "sound/dialog/multiplayer_en/flavor/extermination",
    "killjoy": "sound/dialog/multiplayer_en/flavor/killjoy",
    "perfection": "sound/dialog/multiplayer_en/misc/perfection",
}

UNAVAILABLE_ANNOUNCER_IN_SOURCE = [
    "stuck",
    "assassination",
    "beat_down",
    "bulltrue",
    "sniper_kill",
    "headshot",
    "lost_the_lead",
    "tied_the_leader",
]


def db_to_gain(db):
    return round(10.0 ** (float(db) / 20.0), 6)


def load_archive_index():
    # Derive this from the installed kit even on a completely clean checkout.
    return {raw.replace("\\", "/"): raw for raw in members()}


def batch_extract(archive_index, rel_paths, temp_dir):
    needed = []
    for rel in sorted(set(rel_paths)):
        norm = rel.replace("\\", "/")
        if (BASE / norm).exists():
            continue
        arc_key = "tags/" + norm
        if arc_key in archive_index:
            needed.append(archive_index[arc_key])
    if needed:
        listfile = temp_dir / "extract_list.txt"
        listfile.write_text("\n".join(needed) + "\n")
        subprocess.run(
            [str(EXE), "x", "-y", f"-o{temp_dir}", str(ARCHIVE), f"@{listfile}"],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


def open_tag(rel, temp_dir):
    norm = rel.replace("\\", "/")
    staged = BASE / norm
    if staged.exists():
        return Tag(staged).parse(), "staged"
    extracted = temp_dir / "tags" / norm
    if extracted.exists():
        return Tag(extracted).parse(), "archive"
    raise FileNotFoundError(f"Missing supplied tag: {norm}")


def index_sfx(rows):
    by_dir_stem = {}
    by_dir = defaultdict(list)
    for r in rows:
        lbl = r["label"].replace("\\", "/").removeprefix("data/")
        p = Path(lbl)
        parent = p.parent.as_posix().lower()
        stem = p.stem.lower()
        for key in (stem, stem.replace(" ", "_"), p.name.lower(), p.name.lower().replace(" ", "_")):
            by_dir_stem[(parent, key)] = r
        by_dir[parent].append(r)
    return by_dir_stem, by_dir


def resolve_perm_row(parent, pr_name, perm_name, by_dir_stem, by_dir):
    pnorm = perm_name.lower()
    pclean = pnorm.removesuffix(".aif")
    grandparent = Path(parent).parent.as_posix()
    candidates = [
        (parent, pnorm),
        (parent, pclean),
        (parent, pnorm.replace(" ", "_")),
        (parent, pclean.replace(" ", "_")),
        (f"{parent}/{pr_name.lower()}", pnorm),
        (f"{parent}/{pr_name.lower()}", pclean),
        (grandparent, pnorm),
        (grandparent, pclean),
    ]
    for c in candidates:
        row = by_dir_stem.get(c)
        if row is not None:
            return row
    hits = [
        r
        for d, rs in by_dir.items()
        if d == parent or d.startswith(parent + "/")
        for r in rs
        if Path(r["label"].replace("\\", "/")).stem.lower().replace(" ", "_")
        == pclean.replace(" ", "_")
    ]
    if len(hits) == 1:
        return hits[0]
    raise KeyError(f"Unresolved permutation {perm_name!r} (pr={pr_name!r}) in {parent}")


def extract_sound_group(sound_path, temp_dir, by_dir_stem, by_dir, pr_name=None, max_perms=1, sound_classes=None):
    norm = sound_path.replace("\\", "/")
    st, tag_src = open_tag(norm + ".sound", temp_dir)
    pb = st["playback"]
    sc = st.get("scale", {})
    parent = norm.lower()
    chosen_pr = None
    for pr in st.get("pitch ranges", []):
        if pr_name is None or pr.get("name") == pr_name:
            chosen_pr = pr
            break
    if chosen_pr is None:
        raise KeyError(f"Pitch range {pr_name!r} not found in {norm}.sound")
    perms = []
    for perm in chosen_pr.get("permutations", []):
        weight = 1.0 - float(perm.get("skip fraction", 0.0))
        if weight <= 0.0:
            continue
        row = resolve_perm_row(parent, chosen_pr.get("name", ""), perm["name"], by_dir_stem, by_dir)
        perms.append(
            {
                "name": perm["name"],
                "row": row,
                "weight": round(weight, 6),
                "gain_db": round(float(perm.get("gain", 0.0)), 3),
            }
        )
        if len(perms) >= max_perms:
            break
    assert perms, f"No usable permutations in {norm}.sound"
    sclass_idx = int(st.get("class", -1))
    sclass = sound_classes[sclass_idx] if sound_classes and 0 <= sclass_idx < len(sound_classes) else None
    min_dist = float(pb.get("minimum distance", 0.0))
    max_dist = float(pb.get("maximum distance", 0.0))
    silence_dist = float(pb.get("don't play distance", 0.0))
    attack_dist = float(pb.get("attack distance", 0.0))
    if sclass is not None:
        # source/sound/sound_definitions.cpp::sound_definition_get_*_distance
        if min_dist == 0.0 and max_dist == 0.0:
            min_dist, max_dist = (float(x) for x in sclass["distance bounds"])
        if silence_dist == 0.0 and attack_dist == 0.0:
            silence_dist, attack_dist = (float(x) for x in sclass["attack bounds"])
    out = {
        "sound_tag": norm + ".sound",
        "tag_source": tag_src,
        "sound_class": sclass_idx,
        "gain_base_db": round(float(pb.get("gain base", 0.0)), 3),
        "gain_variance_db": round(float(pb.get("gain variance", 0.0)), 3),
        "random_pitch_bounds": [int(x) for x in pb.get("random pitch bounds", (0, 0))],
        "silence_distance": round(silence_dist, 3),
        "attack_distance": round(attack_dist, 3),
        "min_distance": round(min_dist, 3),
        "max_distance": round(max_dist, 3),
        "scale_pitch": list(sc.get("pitch modifier", (0, 0))),
        "scale_gain": [round(float(x), 3) for x in sc.get("gain modifier", (0.0, 0.0))],
        "pitch_range": chosen_pr.get("name", ""),
        "natural_pitch": chosen_pr.get("natural pitch", 0),
        "bend_bounds": list(chosen_pr.get("bend bounds", (0, 0))),
        "permutations": perms,
    }
    if sclass is not None:
        out["max_per_object"] = int(sclass["max sounds per object [1,16]"])
        out["max_per_tag"] = int(sclass["max sounds per tag [1,16]"])
        out["preemption_ms"] = int(sclass["preemption time"])
    return out


def encode_opus(job):
    key, wav_path, channels = job
    with atomic_output(OUT / (key + ".ogg")) as temp:
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(wav_path),
                "-ac",
                str(channels),
                "-c:a",
                "libopus",
                "-b:a",
                "96k" if channels == 2 else "48k",
                "-vbr",
                "on",
                "-fflags",
                "+bitexact",
                "-flags:a",
                "+bitexact",
                str(temp),
            ],
            check=True,
        )


def vehicle_family(vid):
    low = vid.lower()
    if "hornet" in low:
        return "hornet"
    if "behemoth" in low:
        return "behemoth"
    if "banshee" in low:
        return "banshee"
    if "brute_chopper" in low:
        return "brute_chopper"
    if "ghost" in low:
        return "ghost"
    if "mauler" in low:
        return "mauler"
    if "mongoose" in low:
        return "mongoose"
    if "scorpion" in low:
        return "scorpion"
    if "shade" in low:
        return "shade"
    if "warthog" in low:
        return "warthog"
    if "wraith" in low:
        return "wraith"
    if "machinegun_turret" in low:
        return "machinegun_turret"
    if "plasma_cannon" in low:
        return "plasma_cannon"
    raise ValueError(f"Unknown vehicle family for {vid}")


def build_vehicle_registry(vm):
    vehicles = {}
    for vid in vm["palette_vehicles"] + vm["child_vehicles"]:
        model = vm["models"][vid]
        role = model["role"]
        fam = vehicle_family(vid)
        low = vid.lower()
        weap_ids = [w["tag"] for w in model.get("weapons", []) if w.get("tag")]
        seat_labels = [s["label"] for s in model.get("seats", []) if s.get("label")]

        seats = {}
        for sl in seat_labels:
            if sl == "warthog_d":
                seats[sl] = {"enter": "warthog_d_enter", "exit": "warthog_d_exit"}
            elif sl == "warthog_p":
                seats[sl] = {"enter": "warthog_p_enter", "exit": "warthog_p_exit"}
            elif sl == "warthog_g":
                seats[sl] = {"enter": "warthog_g_enter", "exit": "warthog_g_exit"}
            elif sl == "mongoose_d":
                seats[sl] = {"enter": "mongoose_d_enter", "exit": "mongoose_d_exit"}
            elif sl == "mongoose_p":
                seats[sl] = {"enter": "mongoose_p_enter", "exit": "scorpion_g_enter"}
            elif sl == "ghost_d":
                seats[sl] = {"enter": "ghost_d_enter", "exit": "ghost_d_exit"}
            elif sl == "banshee_d":
                seats[sl] = {
                    "enter": "banshee_d_enter",
                    "exit": "banshee_d_exit",
                    "canopy_open": "banshee_canopy_open",
                    "canopy_close": "banshee_canopy_close",
                }
            elif sl == "chopper_d":
                seats[sl] = {"enter": "chopper_d_enter", "exit": "chopper_d_exit"}
            elif sl == "hornet_d":
                seats[sl] = {
                    "enter": "hornet_d_enter",
                    "exit": "hornet_d_exit",
                    "canopy_open": "hornet_canopy_open",
                    "canopy_close": "hornet_canopy_close",
                }
            elif sl in ("hornet_p_l", "hornet_p_r"):
                seats[sl] = {"enter": "hornet_p_enter", "exit": "hornet_p_exit"}
            elif sl == "mauler_d":
                seats[sl] = {"enter": "mauler_d_enter", "exit": "mauler_d_exit"}
            elif sl == "mauler_g":
                seats[sl] = {"enter": "mauler_g_enter", "exit": "mauler_g_exit"}
            elif sl in ("mauler_p_l", "mauler_p_r"):
                seats[sl] = {"enter": "mauler_p_enter", "exit": "mauler_p_exit"}
            elif sl == "scorpion_d":
                seats[sl] = {
                    "enter": "scorpion_d_enter",
                    "exit": "scorpion_d_exit",
                    "hatch_open": "scorpion_hatch_open",
                    "hatch_close": "scorpion_hatch_close",
                }
            elif sl == "scorpion_g":
                seats[sl] = {"enter": "scorpion_g_enter", "exit": "scorpion_g_exit"}
            elif sl == "shade_d":
                seats[sl] = {
                    "enter": "shade_d_enter",
                    "exit": "shade_d_exit",
                    "canopy_open": "shade_open",
                    "canopy_close": "shade_close",
                }
            elif sl == "wraith_d":
                seats[sl] = {
                    "enter": "wraith_d_enter",
                    "exit": "wraith_d_exit",
                    "hatch_open": "wraith_open",
                    "hatch_close": "wraith_close",
                }
            elif sl == "wraith_g":
                seats[sl] = {"enter": "wraith_g_enter", "exit": "wraith_g_exit"}
            elif sl == "behemoth_d":
                seats[sl] = {"enter": "behemoth_d_enter", "exit": "behemoth_d_enter"}
            elif sl == "turret_g":
                seats[sl] = {
                    "enter": "turret_g_enter",
                    "exit": "turret_g_exit",
                    "detach": "turret_detach",
                }

        engine = {}
        horn = None
        detonation = {}

        if role == "palette":
            if fam in VEHICLE_ENGINE_LSND:
                engine["in"] = f"{fam}_engine_in"
                engine["loop_idle"] = f"{fam}_engine_loop_idle"
                if ENGINE_PITCH_PICK[fam][1] is not None:
                    engine["loop_high"] = f"{fam}_engine_loop_high"
                engine["out"] = f"{fam}_engine_out"
            if fam in VEHICLE_BOOST_LSND:
                if fam != "brute_chopper":
                    engine["boost_in"] = f"{fam}_boost_in"
                engine["boost_loop"] = f"{fam}_boost_loop"
                if fam == "hornet":
                    engine["boost_out"] = "hornet_boost_out"
            if fam == "warthog":
                engine["gear_shift"] = "warthog_shift"
                engine["suspension"] = "warthog_suspension"
                horn = {
                    "weapon": "objects\\vehicles\\warthog\\weapon\\warthog_horn",
                    "in": "warthog_horn_in",
                    "loop": "warthog_horn_loop",
                }
                detonation = {"primary": "hum_damage_large", "lod": "phantom_destroyed_lod"}
            elif fam == "mongoose":
                engine["suspension"] = "mongoose_suspension"
                horn = {
                    "weapon": "objects\\vehicles\\mongoose\\weapon\\mongoose_horn",
                    "in": "mongoose_horn_in",
                    "loop": "mongoose_horn_loop",
                }
                detonation = {
                    "primary": "h3_lrg_explosion",
                    "secondary": "hum_damage_large",
                    "lod": "h3_dist_explosion",
                }
            elif fam == "behemoth":
                engine["treads_loop"] = "scorpion_treads_loop"
                horn = {
                    "weapon": "objects\\levels\\multi\\shrine\\behemoth\\weapon\\behemoth_horn",
                    "in": "behemoth_horn_in",
                    "loop": "behemoth_horn_loop",
                    "out": "behemoth_horn_out",
                }
                detonation = {"indestructible_hull": True}
            elif fam == "scorpion":
                engine["treads_loop"] = "scorpion_treads_loop"
                detonation = {
                    "primary": "hum_damage_large",
                    "secondary": "h3_lrg_explosion",
                    "lod": "phantom_destroyed_lod",
                }
            elif fam in ("hornet", "brute_chopper", "mauler"):
                engine_extra = {"suspension": "warthog_suspension"} if fam == "brute_chopper" else {}
                engine.update(engine_extra)
                detonation = {"primary": "hum_damage_large", "lod": "phantom_destroyed_lod"}
            elif fam in ("banshee", "wraith"):
                detonation = {"primary": "cov_damage_large", "lod": "phantom_destroyed_lod"}
            elif fam == "ghost":
                detonation = {"primary": "cov_damage_large"}
            elif fam == "shade":
                detonation = {"primary": "cov_damage_large", "hull": "cov_damage_med"}
            elif fam == "machinegun_turret":
                detonation = {"primary": "human_explosion_small"}
            elif fam == "plasma_cannon":
                detonation = {"primary": "cov_damage_small"}
        else:
            if "\\cannon\\" in low:
                engine["traverse_in"] = "scorpion_cannon_traverse_in"
                engine["traverse_loop"] = "scorpion_cannon_traverse_loop"
            elif "\\troop\\" not in low and "\\mortar\\" not in low and "\\anti_air\\anti_air" not in low:
                engine["traverse_loop"] = "turret_traverse_loop"
            if any(k in low for k in ("\\chaingun\\", "\\gauss\\", "behemoth_turret")):
                detonation = {"primary": "h_turret_explosion", "secondary": "h3_med_explosion"}

        vehicles[vid] = {
            "role": role,
            "tag": vid + ".vehicle",
            "family": fam,
            "seats": seats,
            "engine": engine,
            "horn": horn,
            "weapons": weap_ids,
            "detonation": detonation,
        }
    return vehicles


def build_weapon_registry():
    return {
        "objects\\levels\\dlc\\sidewinder\\hornet_lite\\weapon\\hornet_lite": {
            "tag": "objects\\levels\\dlc\\sidewinder\\hornet_lite\\weapon\\hornet_lite.weapon",
            "barrels": {
                "0": {"fire": "hornet_chaingun_fire"},
                "1": {"fire": "hornet_missile_fire", "detonation": "h3_dist_explosion"},
            },
        },
        "objects\\vehicles\\hornet\\weapon\\hornet_missile": {
            "tag": "objects\\vehicles\\hornet\\weapon\\hornet_missile.weapon",
            "barrels": {
                "0": {"fire": "hornet_chaingun_fire"},
                "1": {"fire": "hornet_missile_fire", "detonation": "h3_dist_explosion"},
            },
        },
        "objects\\levels\\multi\\shrine\\behemoth\\weapon\\behemoth_chaingun_turret": {
            "tag": "objects\\levels\\multi\\shrine\\behemoth\\weapon\\behemoth_chaingun_turret.weapon",
            "barrels": {"0": {"fire": "chaingun_turret_fire"}},
            "spin": {"loop": "chaingun_spin_loop", "out": "chaingun_spin_out"},
        },
        "objects\\levels\\multi\\shrine\\behemoth\\weapon\\behemoth_horn": {
            "tag": "objects\\levels\\multi\\shrine\\behemoth\\weapon\\behemoth_horn.weapon",
            "horn": {"in": "behemoth_horn_in", "loop": "behemoth_horn_loop", "out": "behemoth_horn_out"},
        },
        "objects\\vehicles\\banshee\\weapon\\banshee_gun": {
            "tag": "objects\\vehicles\\banshee\\weapon\\banshee_gun.weapon",
            "barrels": {
                "0": {"fire": "banshee_gun_fire"},
                "1": {"fire": "banshee_bomb_fire", "detonation": "flak_detonation"},
            },
        },
        "objects\\vehicles\\brute_chopper\\weapon\\chopper_gun": {
            "tag": "objects\\vehicles\\brute_chopper\\weapon\\chopper_gun.weapon",
            "barrels": {"0": {"fire": "chopper_gun_fire"}},
        },
        "objects\\vehicles\\ghost\\weapon\\ghost_gun": {
            "tag": "objects\\vehicles\\ghost\\weapon\\ghost_gun.weapon",
            "barrels": {"0": {"fire": "ghost_gun_fire"}},
        },
        "objects\\vehicles\\mauler\\anti_infantry\\weapon\\anti_infantry": {
            "tag": "objects\\vehicles\\mauler\\anti_infantry\\weapon\\anti_infantry.weapon",
            "barrels": {"0": {"fire": "plasma_turret_fire"}},
        },
        "objects\\vehicles\\mongoose\\weapon\\mongoose_horn": {
            "tag": "objects\\vehicles\\mongoose\\weapon\\mongoose_horn.weapon",
            "horn": {"in": "mongoose_horn_in", "loop": "mongoose_horn_loop"},
        },
        "objects\\vehicles\\scorpion\\turrets\\anti_infantry\\weapon\\anti_infantry_turret": {
            "tag": "objects\\vehicles\\scorpion\\turrets\\anti_infantry\\weapon\\anti_infantry_turret.weapon",
            "barrels": {"0": {"fire": "scorpion_anti_infantry_fire"}},
        },
        "objects\\vehicles\\scorpion\\turrets\\cannon\\weapon\\cannon_turret": {
            "tag": "objects\\vehicles\\scorpion\\turrets\\cannon\\weapon\\cannon_turret.weapon",
            "barrels": {"0": {"fire": "scorpion_cannon_fire", "detonation": "rocket_detonation"}},
        },
        "objects\\vehicles\\shade\\weapon\\shade_turret": {
            "tag": "objects\\vehicles\\shade\\weapon\\shade_turret.weapon",
            "barrels": {"0": {"fire": "shade_turret_fire"}},
        },
        "objects\\vehicles\\warthog\\turrets\\chaingun\\weapon\\chaingun_turret": {
            "tag": "objects\\vehicles\\warthog\\turrets\\chaingun\\weapon\\chaingun_turret.weapon",
            "barrels": {"0": {"fire": "chaingun_turret_fire"}},
            "spin": {"loop": "chaingun_spin_loop", "out": "chaingun_spin_out"},
        },
        "objects\\vehicles\\warthog\\turrets\\gauss\\weapon\\gauss_turret": {
            "tag": "objects\\vehicles\\warthog\\turrets\\gauss\\weapon\\gauss_turret.weapon",
            "barrels": {
                "0": {
                    "fire": "gauss_turret_fire",
                    "fire_animation": "gauss_turret_fire_anim",
                    "fire_animation_frame_30hz": 15,
                    "detonation": "h3_dist_explosion",
                }
            },
        },
        "objects\\vehicles\\warthog\\weapon\\warthog_horn": {
            "tag": "objects\\vehicles\\warthog\\weapon\\warthog_horn.weapon",
            "horn": {"in": "warthog_horn_in", "loop": "warthog_horn_loop"},
        },
        "objects\\vehicles\\wraith\\turrets\\anti_air\\anti_air_turret": {
            "tag": "objects\\vehicles\\wraith\\turrets\\anti_air\\anti_air_turret.weapon",
            "barrels": {"0": {"fire": "wraith_anti_air_fire", "detonation": "flak_detonation"}},
        },
        "objects\\vehicles\\wraith\\turrets\\anti_infantry\\weapon\\wraith_anti_infantry_turret": {
            "tag": "objects\\vehicles\\wraith\\turrets\\anti_infantry\\weapon\\wraith_anti_infantry_turret.weapon",
            "barrels": {"0": {"fire": "plasma_turret_fire"}},
        },
        "objects\\vehicles\\wraith\\turrets\\mortar\\mortar_turret": {
            "tag": "objects\\vehicles\\wraith\\turrets\\mortar\\mortar_turret.weapon",
            "barrels": {"0": {"fire": "wraith_mortar_fire", "detonation": "wraith_mortar_detonation"}},
        },
        "objects\\weapons\\turret\\machinegun_turret\\machinegun_turret": {
            "tag": "objects\\weapons\\turret\\machinegun_turret\\machinegun_turret.weapon",
            "barrels": {"0": {"fire": "machinegun_turret_fire"}},
            "spin": {"in": "chaingun_spin_in", "loop": "chaingun_spin_loop", "out": "chaingun_spin_out"},
        },
        "objects\\weapons\\turret\\machinegun_turret\\machinegun_turret_integrated": {
            "tag": "objects\\weapons\\turret\\machinegun_turret\\machinegun_turret_integrated.weapon",
            "barrels": {"0": {"fire": "machinegun_turret_fire"}},
            "spin": {"in": "chaingun_spin_in", "loop": "chaingun_spin_loop", "out": "chaingun_spin_out"},
        },
        "objects\\weapons\\turret\\plasma_cannon\\plasma_cannon": {
            "tag": "objects\\weapons\\turret\\plasma_cannon\\plasma_cannon.weapon",
            "barrels": {"0": {"fire": "plasma_turret_fire"}},
        },
        "objects\\weapons\\turret\\plasma_cannon\\plasma_cannon_integrated": {
            "tag": "objects\\weapons\\turret\\plasma_cannon\\plasma_cannon_integrated.weapon",
            "barrels": {"0": {"fire": "plasma_turret_fire"}},
        },
        "objects\\weapons\\rifle\\battle_rifle\\battle_rifle": {
            "tag": "objects\\weapons\\rifle\\battle_rifle\\battle_rifle.weapon",
            "fp": {
                "reload_empty": "br_reload_empty",
                "reload_full": "br_reload_full",
                "melee1": "br_melee1",
                "melee2": "br_melee2",
                "ready": "br_ready",
                "zoom_in": "battle_rifle_zoom_in",
                "zoom_out": "battle_rifle_zoom_out",
                "pickup": "battle_rifle_ammo",
                "eject": "eject_br",
                "fire_lod_far": "br_lod_far",
            },
        },
        "objects\\weapons\\rifle\\smg\\smg": {
            "tag": "objects\\weapons\\rifle\\smg\\smg.weapon",
            "loop_fire": {
                "single": {
                    "in": "smg_loop_in",
                    "loop": "smg_loop",
                    "out": "smg_loop_out",
                    "lod_loop": "smg_lod_far_loop",
                    "lod_out": "smg_lod_far_out",
                },
                "dual_left": {
                    "in": "smg_loop_left_in",
                    "loop": "smg_loop_left",
                    "out": "smg_loop_left_out",
                    "lod_loop": "smg_lod_far_loop",
                    "lod_out": "smg_lod_far_out",
                },
                "dual_right": {
                    "in": "smg_loop_right_in",
                    "loop": "smg_loop_right",
                    "out": "smg_loop_right_out",
                    "lod_loop": "smg_lod_far_loop",
                    "lod_out": "smg_lod_far_out",
                },
            },
        },
        "objects\\weapons\\rifle\\smg_silenced\\smg_silenced": {
            "tag": "objects\\weapons\\rifle\\smg_silenced\\smg_silenced.weapon",
            "fire_layers": [
                "smg_silenced_recon",
                "smg_silenced_mech",
                "smg_silenced_tails_ext",
                "smg_silenced_tails_int",
            ],
        },
        "objects\\weapons\\support_high\\spartan_laser\\spartan_laser": {
            "tag": "objects\\weapons\\support_high\\spartan_laser\\spartan_laser.weapon",
            "charge_loop": {
                "in": "spartan_laser_charge_in",
                "loop": "spartan_laser_charge_loop",
                "out": "spartan_laser_charge_out",
            },
            "fire_layers": [
                "spartan_laser_fire_main",
                "spartan_laser_overheat",
                "spartan_laser_lod_far",
            ],
            "fp": {
                "ready": "spartan_laser_ready",
                "zoom_in": "spartan_laser_zoom_in",
                "zoom_out": "spartan_laser_zoom_out",
            },
        },
    }


def main():
    from match_events import sounds
    MP_ANNOUNCER_CUES.update(sounds())
    zoom_routes, zoom_groups = zoom_sounds()
    fp_sounds = LASER_FP_SOUNDS | binocular_sounds() | zoom_groups
    OUT.mkdir(exist_ok=True, parents=True)
    rows = samples("sfx")
    assert len(rows) == 16421 and rows[3978]["sid"] == "19103_b"
    by_dir_stem, by_dir = index_sfx(rows)
    archive_index = load_archive_index()
    vm = json.loads((ASSETS / "vehicle_models.json").read_bytes())

    all_lsnd_map = {
        **{f"{k}_engine": v for k, v in VEHICLE_ENGINE_LSND.items()},
        **{f"{k}_boost": v for k, v in VEHICLE_BOOST_LSND.items()},
        **VEHICLE_HORN_LSND,
        **EXTRA_LSND,
        **SMG_FIRE_LSND,
        **LASER_CHARGE_LSND,
    }

    with tempfile.TemporaryDirectory(prefix="h3_match_audio_") as td:
        temp_dir = Path(td)
        wav_dir = temp_dir / "wav"
        wav_dir.mkdir()

        batch_extract(
            archive_index,
            ["sound/sound_classes.sound_classes"]
            + [p + ".sound_looping" for p in all_lsnd_map.values()]
            + [spec[0] + ".sound_looping" for spec in EQUIPMENT_LSND_SPECS]
            + [p + ".sound" for p, _ in DIRECT_SOUNDS.values()]
            + [p + ".sound" for p, _ in SMG_SILENCED_LAYERS.values()]
            + [p + ".sound" for p, _ in LASER_FIRE_LAYERS.values()]
            + [p + ".sound" for p, _ in fp_sounds.values()]
            + [p + ".sound" for p, _ in EQUIPMENT_SOUNDS.values()]
            + [p + ".sound" for p in MP_ANNOUNCER_CUES.values()],
            temp_dir,
        )
        sound_classes_tag, _ = open_tag("sound/sound_classes.sound_classes", temp_dir)
        sound_classes = sound_classes_tag["sound classes"]

        lsnd_tracks = {}
        lsnd_sound_paths = []
        for lsnd_key, lsnd_rel in all_lsnd_map.items():
            lt, _ = open_tag(lsnd_rel + ".sound_looping", temp_dir)
            track = lt["tracks"][0]
            parts = {}
            for role in ("in", "loop", "out"):
                ref = track.get(role) or {}
                if ref.get("path"):
                    sp = ref["path"].replace("\\", "/")
                    parts[role] = sp
                    lsnd_sound_paths.append(sp + ".sound")
            lsnd_tracks[lsnd_key] = {
                "lsnd_tag": lsnd_rel + ".sound_looping",
                "track_flags": int(track.get("flags", 0)),
                "gain_db": round(float(track.get("gain", 0.0)), 3),
                "fade_in_sec": round(float(track.get("fade in duration", 0.0)), 4),
                "fade_out_sec": round(float(track.get("fade out duration", 0.0)), 4),
                "parts": parts,
            }

        equip_lsnd_tracks = {}
        for lsnd_rel, track_idx, prefix, _max_p, _in_ovr, _skip_in, _skip_loop in EQUIPMENT_LSND_SPECS:
            lt, _ = open_tag(lsnd_rel + ".sound_looping", temp_dir)
            track = lt["tracks"][track_idx]
            parts = {}
            for role in ("in", "loop", "out"):
                ref = track.get(role) or {}
                if ref.get("path"):
                    sp = ref["path"].replace("\\", "/")
                    parts[role] = sp
                    lsnd_sound_paths.append(sp + ".sound")
            equip_lsnd_tracks[prefix] = {
                "lsnd_tag": lsnd_rel + ".sound_looping",
                "track_index": track_idx,
                "track_name": track.get("name", ""),
                "track_flags": int(track.get("flags", 0)),
                "gain_db": round(float(track.get("gain", 0.0)), 3),
                "fade_in_sec": round(float(track.get("fade in duration", 0.0)), 4),
                "fade_out_sec": round(float(track.get("fade out duration", 0.0)), 4),
                "parts": parts,
            }

        batch_extract(archive_index, lsnd_sound_paths, temp_dir)

        cue_specs = []
        for fam in VEHICLE_ENGINE_LSND:
            info = lsnd_tracks[f"{fam}_engine"]
            parts = info["parts"]
            if "in" in parts:
                cue_specs.append((f"{fam}_engine_in", parts["in"], None, 1, False, info, False))
            idle_pr, high_pr = ENGINE_PITCH_PICK[fam]
            cue_specs.append((f"{fam}_engine_loop_idle", parts["loop"], idle_pr, 1, True, info, False))
            if high_pr is not None:
                cue_specs.append((f"{fam}_engine_loop_high", parts["loop"], high_pr, 1, True, info, False))
            if "out" in parts:
                cue_specs.append((f"{fam}_engine_out", parts["out"], None, 1, False, info, False))

        for fam in VEHICLE_BOOST_LSND:
            info = lsnd_tracks[f"{fam}_boost"]
            parts = info["parts"]
            if "in" in parts:
                cue_specs.append((f"{fam}_boost_in", parts["in"], None, 1, False, info, False))
            cue_specs.append((f"{fam}_boost_loop", parts["loop"], None, 1, True, info, False))
            if "out" in parts:
                cue_specs.append((f"{fam}_boost_out", parts["out"], None, 1, False, info, False))

        for hkey in VEHICLE_HORN_LSND:
            info = lsnd_tracks[hkey]
            parts = info["parts"]
            if "in" in parts:
                cue_specs.append((f"{hkey}_in", parts["in"], None, 1, False, info, False))
            cue_specs.append((f"{hkey}_loop", parts["loop"], None, 1, True, info, False))
            if "out" in parts:
                cue_specs.append((f"{hkey}_out", parts["out"], None, 1, False, info, False))

        AMBIENT_EXTRA_LSND = {
            "cov_battery_loop",
            "power_core_for_loop",
            "fusion_coil_loop",
            "guardian_lift_idle",
            "guardian_medium_lift_idle",
            "guardian_small_lift_idle",
        }
        for ekey in EXTRA_LSND:
            info = lsnd_tracks[ekey]
            parts = info["parts"]
            is_amb = ekey in AMBIENT_EXTRA_LSND
            if "in" in parts:
                cue_specs.append((f"{ekey}_in", parts["in"], None, 1, False, info, is_amb))
            loop_key = f"{ekey}_loop" if not ekey.endswith("_loop") else ekey
            max_p = 2 if ekey == "cov_battery_loop" else 1
            cue_specs.append((loop_key, parts["loop"], None, max_p, True, info, is_amb))
            if "out" in parts:
                cue_specs.append((f"{ekey}_out", parts["out"], None, 1, False, info, is_amb))

        for skey in SMG_FIRE_LSND:
            info = lsnd_tracks[skey]
            parts = info["parts"]
            if "in" in parts:
                cue_specs.append((f"{skey}_in", parts["in"], None, 1, False, info, True))
            loop_key = f"{skey}_loop" if not skey.endswith("_loop") and not skey.startswith("smg_loop_") else skey
            cue_specs.append((loop_key, parts["loop"], None, 1, True, info, True))
            if "out" in parts:
                max_p = 3 if skey == "smg_lod_far" else 1
                cue_specs.append((f"{skey}_out", parts["out"], None, max_p, False, info, True))

        for key, (sp, max_p) in SMG_SILENCED_LAYERS.items():
            cue_specs.append((key, sp, None, max_p, False, None, True))

        for lkey in LASER_CHARGE_LSND:
            info = lsnd_tracks[lkey]
            parts = info["parts"]
            if "in" in parts:
                cue_specs.append((f"{lkey}_in", parts["in"], None, 1, False, info, True))
            cue_specs.append((f"{lkey}_loop", parts["loop"], None, 1, True, info, True))
            if "out" in parts:
                cue_specs.append((f"{lkey}_out", parts["out"], None, 1, False, info, True))

        for key, (sp, max_p) in LASER_FIRE_LAYERS.items():
            cue_specs.append((key, sp, None, max_p, False, None, True))

        for key, (sp, max_p) in fp_sounds.items():
            cue_specs.append((key, sp, None, max_p, False, None, True))

        for key, (sp, max_p) in EQUIPMENT_SOUNDS.items():
            cue_specs.append((key, sp, None, max_p, False, None, True))

        silent_in_delays = {}
        with (PC / "sfx.fsb").open("rb") as fsb_probe:
            for _lsnd_rel, _tidx, prefix, max_p, in_ovr, skip_in, skip_loop in EQUIPMENT_LSND_SPECS:
                info = equip_lsnd_tracks[prefix]
                parts = info["parts"]
                loop_key = (
                    prefix
                    if prefix.endswith("_loop") or "_loop_" in prefix
                    else f"{prefix}_loop"
                )
                if "in" in parts:
                    if skip_in:
                        res_in = extract_sound_group(
                            parts["in"], temp_dir, by_dir_stem, by_dir, None, 1, sound_classes=sound_classes
                        )
                        row_in = res_in["permutations"][0]["row"]
                        fsb_probe.seek(row_in["offset"])
                        pcm_in = decode(fsb_probe.read(row_in["length"]), row_in)
                        assert float(np.max(np.abs(pcm_in))) <= 1e-4, f"Expected silent in.sound for {prefix}"
                        silent_in_delays[loop_key] = round(len(pcm_in) / row_in["rate"], 6)
                    else:
                        in_key = in_ovr or f"{prefix}_in"
                        cue_specs.append((in_key, parts["in"], None, 1, False, info, True))
                if "loop" in parts:
                    if skip_loop:
                        res_lp = extract_sound_group(
                            parts["loop"], temp_dir, by_dir_stem, by_dir, None, 1, sound_classes=sound_classes
                        )
                        row_lp = res_lp["permutations"][0]["row"]
                        fsb_probe.seek(row_lp["offset"])
                        pcm_lp = decode(fsb_probe.read(row_lp["length"]), row_lp)
                        assert float(np.max(np.abs(pcm_lp))) <= 1e-4, f"Expected silent dummy loop.sound for {prefix}"
                    else:
                        cue_specs.append((loop_key, parts["loop"], None, max_p, True, info, True))
                if "out" in parts:
                    cue_specs.append((f"{prefix}_out", parts["out"], None, 1, False, info, True))

        for key, (sp, max_p) in DIRECT_SOUNDS.items():
            if key in fp_sounds:
                assert (sp, max_p) == fp_sounds[key]
                continue
            cue_specs.append((key, sp, None, max_p, False, None, False))

        for key, sp in MP_ANNOUNCER_CUES.items():
            cue_specs.append((key, sp, None, 1, False, None, False))

        clips = {}
        groups = {}
        encoded_by_idx = {}
        jobs = []

        AMBIENT_CLASS_GAIN_KEYS = {
            "cov_battery_loop",
            "power_core_for_loop",
            "fusion_coil_loop",
            "guardian_lift_idle_loop",
            "guardian_medium_lift_idle_loop",
            "guardian_small_lift_idle_loop",
        }
        with (PC / "sfx.fsb").open("rb") as fsb:
            for key, sp, pr_name, max_p, is_loop, lsnd_info, use_h3_class in cue_specs:
                resolved = extract_sound_group(
                    sp,
                    temp_dir,
                    by_dir_stem,
                    by_dir,
                    pr_name,
                    max_p,
                    sound_classes=sound_classes,
                )
                track_gain_db = lsnd_info["gain_db"] if lsnd_info else 0.0
                # source/sound/sound_manager.cpp::sound_definition_map_gain_db adds constant
                # scale.gain_modifier (e.g. smg_loop/out.sound has [-6, -6] dB) and
                # sound_class_definition::scale_gain (gain_bounds[1]) for ambient loops.
                scale_gain_db = (
                    resolved["scale_gain"][0]
                    if use_h3_class and resolved["scale_gain"][0] == resolved["scale_gain"][1]
                    else 0.0
                )
                sclass_idx = resolved["sound_class"]
                sclass = sound_classes[sclass_idx] if 0 <= sclass_idx < len(sound_classes) else None
                class_gain_db = (
                    float(sclass["gain bounds"][1])
                    if key in AMBIENT_CLASS_GAIN_KEYS and sclass and "gain bounds" in sclass
                    else 0.0
                )
                base_gain_db = round(resolved["gain_base_db"] + track_gain_db + scale_gain_db + class_gain_db, 3)
                variants = []

                for vidx, perm in enumerate(resolved["permutations"]):
                    row = perm["row"]
                    row_idx = row["i"]
                    alias = f"{key}_{row_idx}" if vidx > 0 else key
                    total_perm_gain_db = round(base_gain_db + perm["gain_db"], 3)

                    if row_idx in encoded_by_idx:
                        base_clip = encoded_by_idx[row_idx]
                        clip_entry = dict(base_clip)
                        clip_entry["sound_tag"] = resolved["sound_tag"]
                        clip_entry["gain_db"] = total_perm_gain_db
                        clip_entry["gain"] = db_to_gain(total_perm_gain_db)
                        clip_entry["min_distance"] = resolved["min_distance"]
                        clip_entry["max_distance"] = resolved["max_distance"]
                        clips[alias] = clip_entry
                    else:
                        fsb.seek(row["offset"])
                        data = decode(fsb.read(row["length"]), row)
                        rate = row["rate"]
                        channels = row["channels"]
                        if not is_loop:
                            nz = np.flatnonzero(np.abs(data).max(1) > 0.001)
                            assert len(nz) > 0, f"Silent decoded sample for {key} (idx={row_idx})"
                            end = min(len(data), int(nz[-1]) + 1 + rate // 25)
                            data = data[:end]
                        frames = len(data)
                        duration = frames / rate
                        wav_path = wav_dir / f"{alias}.wav"
                        with wave.open(str(wav_path), "wb") as w:
                            w.setparams((channels, 2, rate, 0, "NONE", "NONE"))
                            w.writeframes(
                                np.rint(np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                            )
                        jobs.append((alias, wav_path, channels))
                        clip_entry = {
                            "file": alias + ".ogg",
                            "bank": "sfx",
                            "index": row_idx,
                            "path": row["label"],
                            "sound_tag": resolved["sound_tag"],
                            "channels": channels,
                            "rate": rate,
                            "frames": frames,
                            "duration": round(duration, 6),
                            "loop": is_loop,
                            "loop_start_sample": 0 if is_loop else None,
                            "loop_end_sample": frames if is_loop else None,
                            "loop_start_sec": 0.0 if is_loop else None,
                            "loop_end_sec": round(duration, 6) if is_loop else None,
                            "gain_db": total_perm_gain_db,
                            "gain": db_to_gain(total_perm_gain_db),
                            "min_distance": resolved["min_distance"],
                            "max_distance": resolved["max_distance"],
                        }
                        encoded_by_idx[row_idx] = clip_entry
                        clips[alias] = clip_entry

                    variants.append(
                        {
                            "key": alias,
                            "weight": perm["weight"],
                            "gain_db": perm["gain_db"],
                            "gain": db_to_gain(perm["gain_db"]),
                        }
                    )

                group_entry = {
                    "variants": variants,
                    "gain_db": base_gain_db,
                    "gain": db_to_gain(base_gain_db),
                    "sound_tag": resolved["sound_tag"],
                    "loop": is_loop,
                    "min_distance": resolved["min_distance"],
                    "max_distance": resolved["max_distance"],
                }
                if use_h3_class:
                    group_entry["distance_model"] = "h3"
                    group_entry["silence_distance"] = resolved["silence_distance"]
                    group_entry["attack_distance"] = resolved["attack_distance"]
                    group_entry["sound_class"] = resolved["sound_class"]
                    if resolved["gain_variance_db"] != 0.0:
                        group_entry["gain_variance_db"] = resolved["gain_variance_db"]
                    if any(resolved["random_pitch_bounds"]):
                        group_entry["random_pitch_bounds"] = resolved["random_pitch_bounds"]
                    if "max_per_object" in resolved:
                        group_entry["max_per_object"] = resolved["max_per_object"]
                        group_entry["preemption_ms"] = resolved["preemption_ms"]
                if lsnd_info:
                    group_entry["lsnd_tag"] = lsnd_info["lsnd_tag"]
                    group_entry["track_flags"] = lsnd_info["track_flags"]
                    group_entry["fade_in_sec"] = lsnd_info["fade_in_sec"]
                    group_entry["fade_out_sec"] = lsnd_info["fade_out_sec"]
                if is_loop:
                    group_entry["pitch_range"] = resolved["pitch_range"]
                    group_entry["natural_pitch"] = resolved["natural_pitch"]
                    group_entry["bend_bounds"] = resolved["bend_bounds"]
                    group_entry["scale_pitch"] = resolved["scale_pitch"]
                    group_entry["scale_gain"] = resolved["scale_gain"]
                if key in silent_in_delays:
                    group_entry["start_delay_sec"] = silent_in_delays[key]
                groups[key] = group_entry

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(encode_opus, jobs))

    valid_files = {c["file"] for c in clips.values()}
    for existing in OUT.glob("*.ogg"):
        if existing.name not in valid_files:
            existing.unlink()

    manifest = {
        "schema_version": 1,
        "base_url": "/assets/match_audio/",
        "source_bank": "halo3/fmod/pc/sfx.fsb",
        "loop_notes": {
            "fsb5_loop_chunks_in_sfx_fsb": 0,
            "semantics": "Halo 3 seamless loops wrap full decoded sample bounds [0, frames] driven by .sound_looping tracks.",
            "opus_preskip_samples_48khz": OPUS_PRESKIP_SAMPLES,
            "opus_preskip_sec": OPUS_PRESKIP_SEC,
            "webaudio_note": "AudioContext.decodeAudioData strips Opus pre-skip automatically; set loopStart=0 and loopEnd=buffer.duration.",
        },
        "audit": {
            "battle_rifle": [
                "extract_audio.py extracts only 1 of 3 stereo permutations for br_reload_empty/br_reload_full without -6 dB tag gain.",
                "extract_audio.py omits per-permutation -9 dB gain on ejectshell3 and ejectshell4 in eject_br.sound.",
                "Missing exact BR cues added here: br_melee1/2, br_ready, battle_rifle_zoom_in/out, battle_rifle_ammo, br_lod_far.",
            ],
            "invisibility_pickup": [
                "powerup_blue.equipment pickup sound is invisibility_activate (stereo 5.016s, -1 dB); extract_audio.py downmixed it to mono and truncated at 2.49s.",
                "invisibility_deactivate (stereo 3.780s, -3 dB) was also downmixed to mono and truncated at 2.49s.",
                "pickup_invis (-3 dB) is the pickup sound for powerup_red (Overshield) and powerup_yellow, not powerup_blue.",
                "Added missing invisibility_loop, invincibility_loop (in/loop/out), and equipment_pickup (3 perms, -9 dB).",
            ],
            "respawn_and_multiplayer": [
                "countdown_for_respawn (-9 dB, event 20) and player_respawn (-6 dB, event 21) match multiplayer_globals.",
                "Added missing MP SFX (player_timer_beep, teleporter_activate, comm_fail, death_gurgle) and multiplayer_globals announcer events for Slayer and all eight objective engines.",
                "The 8 unavailable lines in extract_audio.py have no audio tag in Halo 3 multiplayer_globals, sfx.fsb, or english.fsb.",
            ],
            "guardian_explosives": [
                "Both battery and power_core_for_stable trigger covenant_explosion_medium -> cov_damage_large (5.60s, 19 perms, -1 dB); extract_audio.py truncated it to 2.49s with 1 perm.",
                "battery also triggers cov_damage_large in trans_battery_destroyed (2 layers); power_core_for_stable trans_destruction has no audio part (1 layer).",
                "Added distinct missing ambient loops: cov_battery_loop (battery) and power_core_for_loop (power_core_for_stable).",
            ],
            "palette_weapons": [
                "extract_audio.py mapped plasma_cannon to plasma_cannon_lod_far1.aif instead of spectre_turret_fire referenced by plasma_cannon/fx/firing.effect.",
                "plasma_rifle_red references ODST plasma_rifle_tails_ext/int which are absent from H3EK.7z and sfx.fsb (not substituted).",
            ],
            "smg_and_smg_silenced": [
                "smg/fx/firing.effect has no sound parts; smg.weapon drives firing audio via 6 .sound_looping attachments (smg_loop, smg_loop_left, smg_loop_right, smg_lod_far) keyed on primary_barrel_firing_{single,dual_left,dual_right} (source/items/weapons.cpp:4425).",
                "extract_audio.py previously mapped smg_fire to smg_loop.aif (0.879s 14-shot loop, mono) played one-shot at 15 rps; base fallback now uses smg_in.aif while match_audio provides full stereo in/loop/out tracks (-2 dB single, -8 dB single out via scale.gain_modifier [-6,-6], 0 dB dual left/right, 0.1 s fade_out_at_stop) plus mono smg_lod_far (smg_lod_bigloop only since lod_loop1..3 have skip_fraction=1.0; out/out2/out3 at -18 dB; weapon_fire_lod attack [3,20], distance [35,70]).",
                "smg_silenced/fx/firing.effect plays 4 per-shot sound parts (smg_recon -5 dB [-200,0] cents, fire_silenced3 -8 dB +3 dB variance [0,+200] cents, smg_silenced_tails_ext -1 dB, smg_silenced_tails_int -1 dB; 3 permutations each); extract_audio.py previously extracted only 1 mono perm of fire_silenced3 (mac_10_1a).",
            ],
            "spartan_laser": [
                "spartan_laser.weapon drives charging audio via object attachment[0] charging.sound_looping keyed on primary_charged (weapons.cpp:4475) with track gain -5 dB, flags=2 (fade_out_at_stop / out impulse), fade_out=0.0 s, distance [2,30] WU: in.sound (FSB 9226, stereo 4.775s rising charge sweep), loop.sound (FSB 9227, stereo 1.028s sustained loop), out.sound (FSB 9228, stereo 0.263s power-down impulse on both interrupted and completed charge).",
                "extract_audio.py previously mapped spartan_laser_charge to FSB 9227 (quiet 1.028s loop) and truncated mono fire1 (9229) at 2.49s; base fallback now uses FSB 9226 for charge, FSB 9228 for charge_out, and all 3 fire permutations while match_audio provides full untruncated stereo charging in/loop/out and all 3 firing.effect event[0] layers.",
                "spartan_laser barrel[1] (flags=32768, shots_per_fire=5, firing_effects shot_count=[1,1]) triggers fx/firing.effect once per discharge: fire.sound (3 stereo perms 9229..9231, 0 dB, [8,65] WU), spartan_laser_overheat.sound (3 stereo perms 9258..9260, -8 dB, class[9] [3,25] WU, max_per_object=1, preemption=500 ms), and spartan_laser_lod_far.sound (3 mono perms 9255..9257, -9 dB, silence=6, attack=45, [50,100] WU).",
            ],
            "deployed_equipment": [
                "jammer.equipment uses creation_effect_for_sound.effect (ev[0] delay=0s jammer_arm.sound stereo 1.300s -3 dB [1.5,20] WU; ev[1] delay=18s jammer_windup.sound stereo 2.531s -3 dB [4,18] WU) and attachment[0] jammer_looping.sound_looping (primary_scale='' -> starts on sim presence, loop=jammer_v4.aif FSB 4344 mono 5.547s [3,12] WU). Both H3EK and MCC shipping maps (guardian/bunkerworld/snowbound/deadlock/salvation) author jammer_loop track[0].gain=-64.0 dB (0.000631 linear), preserved verbatim.",
                "bubbleshield.equipment activates bubble_activate (-6 dB [3,15]), active.effect delay=0.5s bubble_loop/track1/in (0 dB [4,30]), and attaches 2-track bubble_loop.sound_looping (primary_scale='audio' -> alive): track1 exterior (-10 dB, silence=1, attack=3, [3,15], fade_in=2s, fade_out=0.3s) and track2 interior (-7 dB, [1.5,1.75], fade_in=2s).",
                "regenerator.equipment plays stereo regenerator_arm (-3 dB [1.5,20]) and attaches regenerator_looping (-3 dB [4,18], in->3-perm loop); powerdrain.equipment plays power_drain_flash (-3 dB [6,15]) and attaches 2-track power_drain_loop (-9 dB [2,10], track1 in->loop->out + track2 throb loop); gravlift.equipment attaches gravlift_loop (-9 dB [1.5,10], untruncated 2.684s in->4-perm loop) plus gravlift_up (-3 dB [3,15], pocket_gravlift_up on phantom_power; 43ms FSB 9152 loop is digital silence and omitted).",
                "tripmine.equipment plays tripmine_armed (-9 dB [1.5,20]) and attaches tripmine_beep (-15 dB [2,10] stereo, 1.0s silent in.sound FSB 9163 represented as start_delay_sec=1.0) and tripmine_loop (-9 dB [2,10], 3 perms, fade_in=1s); instantcover_mp.equipment plays untruncated 2.635s instant_cover_deploy_delay (-3 dB [2,10]) and attaches 4-perm instantcover_loop (-3 dB [2,10], fi=0.75s, fo=0.1s); superflare.equipment plays superflare_arm (-3 dB [1.5,20]) and attaches superflare_loop (-3 dB [4,18]); autoturret.vehicle plays stereo autoturret_deploy (-3 dB [1,9]) and has no attached looping sound.",
            ],
        },
        "clips": clips,
        "groups": groups,
        "vehicles": build_vehicle_registry(vm),
        "weapons": build_weapon_registry(),
        "events": {
            "zoom": zoom_routes,
            "guardian_explosives": {
                "battery": {
                    "crate_tag": "objects\\gear\\covenant\\military\\battery\\battery.crate",
                    "ambient_loop": "cov_battery_loop",
                    "detonation": "cov_damage_large",
                    "detonation_layers": 2,
                },
                "power_core_for_stable": {
                    "crate_tag": "objects\\gear\\forerunner\\power_core_for_stable\\power_core_for_stable.crate",
                    "ambient_loop": "power_core_for_loop",
                    "detonation": "cov_damage_large",
                    "detonation_layers": 1,
                },
                "power_core_for": {
                    "crate_tag": "objects\\gear\\forerunner\\power_core_for\\power_core_for.crate",
                    "ambient_loop": "power_core_for_loop",
                    "detonation": "cov_damage_large",
                    "detonation_layers": 1,
                },
                "fusion_coil": {
                    "crate_tag": "objects\\gear\\human\\military\\fusion_coil\\fusion_coil.crate",
                    "ambient_loop": "fusion_coil_loop",
                    "detonation": "h3_lrg_explosion",
                    "detonation_layers": 1,
                },
            },
            "guardian_lifts": {
                "man_cannon_guardian_ii": "guardian_medium_lift_idle_loop",
                "man_cannon_guardian_iii": "guardian_medium_lift_idle_loop",
                "holy_light_guardian": "guardian_lift_idle_loop",
                "minilift": "guardian_small_lift_idle_loop",
            },
            "lift_activate": {
                "man_cannon_guardian_ii": "guardian_lift_up_medium_loop",
                "man_cannon_guardian_iii": "guardian_lift_up_medium_loop",
                "holy_light_guardian": "guardian_lift_up_loop",
                "minilift": "guardian_lift_small_loop",
            },
            "deployed_equipment": {
                "bubbleshield": {
                    "kind": 0,
                    "equipment_tag": "objects\\equipment\\bubbleshield\\bubbleshield.equipment",
                    "deploy": "bubbleshield",
                    "deactivate": "bubbleshield_deactivate",
                    "delayed_cues": [{"delay_sec": 0.5, "cue": "bubbleshield_in"}],
                    "tracks": [
                        {"id": "outer", "loop": "bubbleshield_loop_outer", "attach": "presence"},
                        {"id": "inner", "loop": "bubbleshield_loop_inner", "attach": "presence"},
                    ],
                },
                "regenerator": {
                    "kind": 1,
                    "equipment_tag": "objects\\equipment\\regenerator\\regenerator.equipment",
                    "deploy": "regenerator",
                    "tracks": [
                        {"id": "loop", "in": "regenerator_loop_in", "loop": "regenerator_loop", "attach": "presence"},
                    ],
                },
                "powerdrain": {
                    "kind": 2,
                    "equipment_tag": "objects\\equipment\\powerdrain\\powerdrain.equipment",
                    "deploy": "powerdrain",
                    "tracks": [
                        {
                            "id": "track1",
                            "in": "powerdrain_loop_track1_in",
                            "loop": "powerdrain_loop_track1",
                            "out": "powerdrain_loop_track1_out",
                            "attach": "presence",
                        },
                        {"id": "track2", "loop": "powerdrain_loop_track2", "attach": "presence"},
                    ],
                },
                "gravlift": {
                    "kind": 3,
                    "equipment_tag": "objects\\equipment\\gravlift\\gravlift.equipment",
                    "deploy": "gravlift",
                    "deploy_shared_with_in": True,
                    "active_cue": "gravlift_up_in",
                    "tracks": [
                        {"id": "loop", "in": "gravlift", "loop": "gravlift_loop", "attach": "presence"},
                    ],
                },
                "tripmine": {
                    "kind": 4,
                    "equipment_tag": "objects\\equipment\\tripmine\\tripmine.equipment",
                    "deploy": "tripmine",
                    "tracks": [
                        {
                            "id": "beep",
                            "loop": "tripmine_beep_loop",
                            "start_delay_sec": silent_in_delays["tripmine_beep_loop"],
                            "attach": "presence",
                        },
                        {"id": "loop", "loop": "tripmine_loop", "attach": "presence"},
                    ],
                },
                "instantcover": {
                    "kind": 5,
                    "equipment_tag": "objects\\equipment\\instantcover\\instantcover_mp.equipment",
                    "deploy": "instantcover",
                    "tracks": [
                        {"id": "loop", "loop": "instantcover_loop", "attach": "presence"},
                    ],
                },
                "superflare": {
                    "kind": 6,
                    "equipment_tag": "objects\\equipment\\superflare\\superflare.equipment",
                    "deploy": "superflare",
                    "tracks": [
                        {"id": "loop", "loop": "superflare_loop", "attach": "presence"},
                    ],
                },
                "jammer": {
                    "kind": 7,
                    "equipment_tag": "objects\\equipment\\jammer\\jammer.equipment",
                    "deploy": "jammer",
                    "duration_sec": 20.0,
                    "delayed_cues": [{"delay_sec": 18.0, "cue": "jammer_windup"}],
                    "tracks": [
                        {"id": "loop", "loop": "jammer_loop", "attach": "presence"},
                    ],
                },
                "autoturret": {
                    "kind": 8,
                    "equipment_tag": "objects\\equipment\\autoturret\\autoturret.vehicle",
                    "deploy": "autoturret",
                    "tracks": [],
                },
            },
            "powerups": {
                "powerup_blue": {
                    "equipment_tag": "objects\\multi\\powerups\\powerup_blue\\powerup_blue.equipment",
                    "pickup": "invisibility_activate",
                    "deactivate": "invisibility_deactivate",
                    "ambient_loop": "invisibility_loop",
                },
                "powerup_red": {
                    "equipment_tag": "objects\\multi\\powerups\\powerup_red\\powerup_red.equipment",
                    "pickup": "pickup_invis",
                    "loop_in": "invincibility_loop_in",
                    "ambient_loop": "invincibility_loop",
                    "loop_out": "invincibility_loop_out",
                },
                "powerup_yellow": {
                    "equipment_tag": "objects\\multi\\powerups\\powerup_yellow\\powerup_yellow.equipment",
                    "pickup": "pickup_invis",
                    "loop_in": "invincibility_loop_in",
                    "ambient_loop": "invincibility_loop",
                    "loop_out": "invincibility_loop_out",
                },
                "invisibility_equipment": {
                    "equipment_tag": "objects\\equipment\\invisibility_equipment\\invisibility_equipment.equipment",
                    "pickup": "equipment_pickup",
                    "activate": "invisibility_activate",
                    "deactivate": "invisibility_deactivate",
                    "ambient_loop": "invisibility_loop",
                },
            },
            "respawn": {
                "countdown": "countdown_for_respawn",
                "spawn": "player_respawn",
                "timer_beep": "player_timer_beep",
                "death_gurgle": "death_gurgle",
                "teleporter_activate": "teleporter_activate",
                "comm_fail": "comm_fail",
            },
            "multiplayer_announcer": {k: k for k in MP_ANNOUNCER_CUES},
            "unavailable_in_source": UNAVAILABLE_ANNOUNCER_IN_SOURCE,
        },
    }

    compact(OUT / "manifest.json", manifest)
    total_bytes = sum(p.stat().st_size for p in OUT.glob("*"))
    print(
        f"match_audio: {len(jobs)} unique Opus clips, {len(groups)} groups, "
        f"{len(manifest['vehicles'])} vehicles, {len(manifest['weapons'])} weapons, "
        f"{total_bytes / 1024:.1f} KiB total"
    )


if __name__ == "__main__":
    main()
