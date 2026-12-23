"""Tag-driven extraction of weapon, FP animation, projectile, grenade, footstep, death, and UI audio.

Every sound group comes directly from Halo 3's .weapon, .effect, .sound, .sound_looping,
.model_animation_graph, .material_effects, and globals tags with original sound_classes
distance attenuation, gain, pitch bounds, and loop sample boundaries.
"""

from animation_graph import Graph
from blam import BASE, Tag
from catalog import HANDHELD, WEAPONS, files
from extract_match_audio import (
    OPUS_PRESKIP_SEC,
    batch_extract,
    db_to_gain,
    extract_sound_group,
    index_sfx,
    load_archive_index,
    open_tag,
)
from stage import ROOT


def _norm(path):
    return path.replace("\\", "/").removeprefix("tags/")


def _slug(path):
    p = _norm(path)
    parts = [s for s in p.split("/") if s]
    name = parts[-1]
    if name in ("fire", "firing", "ready", "reload", "reload_empty", "reload_full", "melee", "dryfire", "in", "loop", "out", "run", "walk", "jump", "land", "land_hard", "shuffle", "shuf", "jump_land"):
        name = "_".join(parts[-2:])
    return name.lower().replace("-", "_").replace(" ", "_")


def pack(rows, eng_rows, selected, groups):
    index = load_archive_index()
    stage = ROOT / "listener_audio"
    stage.mkdir(exist_ok=True)

    def has_tag(rel):
        r = _norm(rel)
        return (BASE / r).exists() or (stage / "tags" / r).exists()

    def fetch(names):
        missing = sorted({
            _norm(n) for n in names
            if n and not has_tag(n) and (_norm(n) in index or ("tags/" + _norm(n)) in index)
        })
        if missing:
            batch_extract(index, missing, stage)

    def read(name):
        return open_tag(_norm(name), stage)[0]

    def try_read(name):
        if not has_tag(name):
            fetch([name])
        if not has_tag(name):
            return None
        return read(name)

    def ref_path(ref):
        return _norm(ref["path"]) if isinstance(ref, dict) and ref.get("path") else ""

    by_stem, by_dir = index_sfx(rows)
    eng_by_stem, eng_by_dir = index_sfx(eng_rows)

    pistol = "objects/weapons/pistol/plasma_pistol/plasma_pistol.weapon"
    beam = "objects/weapons/support_low/sentinel_gun/sentinel_gun.weapon"
    deploy = "objects/equipment/autoturret/autoturret_beam.weapon"
    classes = "sound/sound_classes.sound_classes"
    chud = "ui/chud/globals.chud_globals_definition"
    mef_path = "fx/material_effects/objects/characters/masterchief.material_effects"
    fetch([pistol, beam, deploy, classes, chud, mef_path])
    sound_classes = read(classes)["sound classes"]
    fx = ref_path(read(deploy)["barrels"][0]["firing effects"][0]["firing effect"]) + ".effect"
    charged = ref_path(read(pistol)["barrels"][1]["projectile"]) + ".projectile"
    fetch([fx, charged])

    def attachments(weapon_rel):
        return {
            a["primary scale"]: ref_path(a["type"])
            for a in read(weapon_rel)["item"]["object"]["attachments"]
            if a["type"] and a["type"]["group"] == "lsnd"
        }

    def projectile_sound(tag):
        return next(
            ref_path(a["type"])
            for a in tag["object"]["attachments"]
            if a["type"] and a["type"]["group"] == "lsnd"
        )

    hud = read(chud)["skins"][0]["hud sounds"]
    shield = [row["characters"][0]["sound"] for row in hud[:4]]
    assert [ref["group"] for ref in shield] == ["snd!", "lsnd", "lsnd", "lsnd"]
    assert [ref_path(ref).split("/")[-1] for ref in shield] == [
        "shield_hit",
        "shield_charge",
        "shield_low",
        "shield_depleted",
    ]

    # Continuous sound_looping tracks (CHUD shields, weapon loops, projectile flight loops).
    sources = {
        "shield_recharge": ref_path(shield[1]),
        "shield_low": ref_path(shield[2]),
        "shield_depleted": ref_path(shield[3]),
        "sentinel_gun_fire": attachments(beam)["primary_firing"],
        "sentinel_overheat": attachments(beam)["overheated"],
        "plasma_pistol_charge": attachments(pistol)["primary_charged"],
        "plasma_charge_projectile": projectile_sound(read(charged)),
        "autoturret_fire": ref_path(read(fx)["looping sound"]),
        "energy_blade_loop": "sound/weapons/energy_sword/sword_loop/sword_loop",
        "beam_rifle_overheat": "sound/weapons/beam_rifle/beam_rifle_overheat/beam_rifle_overheat",
        "flamethrower_fire": "sound/weapons/flamethrower/fire/fire",
        "flamethrower_pilot": "sound/weapons/flamethrower/pilot_light/pilot_light",
        "flamethrower_overheat": "sound/weapons/flamethrower/overheat/overheat",
        "turret_ammo_rattle": "sound/weapons/chain_gun/ammo_rattle/ammo_rattle",
        "turret_chain_spin": "sound/weapons/chain_gun/chain_spin/chain_spin",
        "rocket_proj": "sound/weapons/rocket_launcher/rocket_proj/rocket_proj",
        "missile_proj": "sound/weapons/missile_launcher/missile_proj/missile_proj",
        "plas_proj": "sound/weapons/plasma_grenade/plas_proj",
        "firebomb_loop": "sound/weapons/firebomb/firebomb_loop/firebomb_loop",
        "flak_proj": "sound/weapons/flak_cannon/flak_projectile_loop2_h3/flak_projectile_loop2_h3",
        "brute_shot_proj": "sound/weapons/brute_shot/brute_shot_projectile/brute_shot_projectile",
    }
    fetch([src + ".sound_looping" for src in sources.values()])

    tracks_raw = {}
    for key, source in sources.items():
        lsnd = read(source + ".sound_looping")
        tracks_raw[key] = lsnd["tracks"][0]

    # Collect all weapon .effect tags + FP animation sound refs.
    wfiles = {p.name: p for p in files()}
    effect_refs = set()
    weapon_parsed = {}
    for wid in WEAPONS:
        w = Tag(wfiles[wid + ".weapon"]).parse()
        weapon_parsed[wid] = w
        for b in w.get("barrels", []):
            for fe in b.get("firing effects", []):
                for fld in ("firing effect", "empty effect", "misfire effect"):
                    r = fe.get(fld)
                    if r and r.get("group") == "effe" and r.get("path"):
                        effect_refs.add(ref_path(r) + ".effect")

    grenade_throw_effs = [
        ("frag", "sound/weapons/frag_grenade/frag_throw"),
        ("plasma", "sound/weapons/plasma_grenade/throwgren"),
        ("spike", "sound/weapons/claymore_grenade/claymore_throw"),
        ("firebomb", "sound/weapons/firebomb/firebomb_throw"),
    ]
    for _, ef in grenade_throw_effs:
        effect_refs.add(ef + ".effect")

    fetch(list(effect_refs))

    def effect_sound_paths(eff_rel):
        ef = try_read(eff_rel + ".effect")
        if not ef:
            return []
        out = []
        for ev in ef.get("events", []):
            for pt in ev.get("parts", []):
                r = pt.get("type")
                if r and r.get("group") == "snd!" and r.get("path"):
                    out.append(ref_path(r))
        return out

    # Gather all sound tag paths to batch-extract once.
    snd_tags = set()
    snd_tags.add(ref_path(shield[0]))
    for t in tracks_raw.values():
        for part in ("in", "loop", "out"):
            if t.get(part) and t[part].get("path"):
                snd_tags.add(ref_path(t[part]))

    # Parse every weapon's barrel firing & empty effects.
    weapon_fire_spec = {}
    weapon_empty_spec = {}
    for wid in WEAPONS:
        w = weapon_parsed[wid]
        b0_sounds = []
        b1_sounds = []
        empty_sound = ""
        for bi, b in enumerate(w.get("barrels", [])):
            for fe in b.get("firing effects", []):
                fr = fe.get("firing effect")
                if fr and fr.get("path"):
                    spaths = effect_sound_paths(ref_path(fr)) if fr["group"] == "effe" else [ref_path(fr)]
                    for sp in spaths:
                        if sp not in (b0_sounds if bi == 0 else b1_sounds):
                            (b0_sounds if bi == 0 else b1_sounds).append(sp)
                for efld in ("empty effect", "misfire effect"):
                    er = fe.get(efld)
                    if not empty_sound and er and er.get("path"):
                        if er["group"] == "effe":
                            es = effect_sound_paths(ref_path(er))
                            if es:
                                empty_sound = es[0]
                        elif er["group"] == "snd!":
                            empty_sound = ref_path(er)
        weapon_fire_spec[wid] = (b0_sounds, b1_sounds)
        if empty_sound:
            weapon_empty_spec[wid] = empty_sound
            snd_tags.add(empty_sound)
        for sp in b0_sounds + b1_sounds:
            snd_tags.add(sp)

    # Parse all 27 handheld weapons' FP animation sound events.
    fp_actions = {}
    for wid in HANDHELD:
        w = weapon_parsed.get(wid) or Tag(wfiles[wid + ".weapon"]).parse()
        refs = w["player interface"]["first person"]
        if not refs:
            continue
        p = BASE / (refs[0]["first person animations"]["path"] + ".model_animation_graph")
        jmad = Tag(p).parse()
        srefs = jmad["definitions"]["sound references"]
        g = Graph(p)
        acts = {}
        for act in (
            "ready",
            "reload_empty",
            "reload_full",
            "reload_enter",
            "reload_continue_empty",
            "reload_exit",
            "melee_strike_1",
            "melee_lunge",
            "fire_1",
            "overheating",
            "o_h_exit",
        ):
            clip = g.aliases.get(("any", "any", "any", act))
            if not clip:
                continue
            cues = []
            for ev in clip.get("sound events", []):
                si = ev["sound"]
                if 0 <= si < len(srefs) and srefs[si].get("sound") and srefs[si]["sound"].get("path"):
                    sp = ref_path(srefs[si]["sound"])
                    cues.append(sp)
                    snd_tags.add(sp)
            if cues:
                acts[act] = cues
        fp_actions[wid] = acts

    # Grenade throws, pickups, switch sounds.
    grenade_throw_paths = {}
    for gname, ef in grenade_throw_effs:
        spaths = effect_sound_paths(ef)
        if spaths:
            grenade_throw_paths[gname] = spaths[0]
            snd_tags.add(spaths[0])

    grenade_pickup_paths = {
        "frag": "sound/weapons/frag_grenade/frag_ammo",
        "plasma": "sound/weapons/plasma_grenade/grenade_plas_ammo",
        "spike": "sound/weapons/claymore_grenade/claymore_ammo",
        "firebomb": "sound/weapons/equipment/equipment_pickup",
    }
    grenade_switch_paths = {
        "frag": "sound/game_sfx/ui/switch_grenades/switch_to_frag_grenade",
        "plasma": "sound/game_sfx/ui/switch_grenades/switch_to_plasma_grenade",
        "spike": "sound/game_sfx/ui/switch_grenades/switch_to_claymore_grenade",
        "firebomb": "sound/game_sfx/ui/switch_grenades/switch_to_fire_bomb",
    }
    for sp in list(grenade_pickup_paths.values()) + list(grenade_switch_paths.values()):
        snd_tags.add(sp)

    # Core direct sound tags (sword, hammer, melee impact, reload/dryfire fallbacks, UI, deaths, respawn).
    core_direct = {
        "shield_hit": ref_path(shield[0]),
        "sword_equip": "sound/weapons/energy_sword/sword_ready",
        "sword_impact_character": "sound/weapons/energy_sword/sword_impact_character",
        "sword_on_sword": "sound/weapons/energy_sword/sword_on_sword",
        "energy_sword_depletion": "sound/weapons/energy_sword/energy_sword_depletion",
        "energy_blade_fire": "sound/weapons/energy_sword/energy_melee_1",
        "gravity_hammer_fire": "sound/weapons/gravity_hammer/hammer_hit",
        "golf_club_fire": "sound/weapons/gravity_hammer/hammer_hit",
        "hammer_swing": "sound/weapons/gravity_hammer/fp_hammer/hammer_melee",
        "reload": "sound/weapons/assault_rifle/ar_reload",
        "br_reload_empty": "sound/weapons/battle_rifle/battle_rifle_fp/br_reload_empty",
        "br_reload_full": "sound/weapons/battle_rifle/battle_rifle_fp/br_reload_full",
        "eject_br": "sound/weapons/battle_rifle/eject_br",
        "dryfire": "sound/weapons/battle_rifle/dryfire",
        "weapon_pickup": "sound/weapons/covenant_carbine/carbine_ammo_pickup",
        "melee_hit": "sound/materials/soft/organic_flesh/melee_impact",
        "melee_swing": "sound/weapons/assault_rifle/ar_melee1",
        "grenade_throw": "sound/weapons/frag_grenade/frag_throw",
        "plasma_pistol_overcharge": "sound/weapons/plasma_pistol/chargefire",
        "plasma_pistol_fire": "sound/weapons/plasma_pistol/fire",
        "countdown_for_respawn": "sound/game_sfx/multiplayer/countdown_for_respawn",
        "player_respawn": "sound/game_sfx/multiplayer/player_respawn",
        "invisibility_activate": "sound/weapons/equipment/invisibility/invisibility_activate",
        "invisibility_deactivate": "sound/weapons/equipment/invisibility/invisibility_deactivate",
        "pickup_invis": "sound/game_sfx/multiplayer/pickup_invis",
        "ui_a_button": "sound/game_sfx/ui/button_based_ui_sounds/a_button",
        "ui_b_button": "sound/game_sfx/ui/button_based_ui_sounds/b_button",
        "ui_cursor_vertical": "sound/game_sfx/ui/button_based_ui_sounds/cursor_vertical",
        "ui_cursor_horizontal": "sound/game_sfx/ui/button_based_ui_sounds/cursor_horzontal",
        "ui_start_button": "sound/game_sfx/ui/button_based_ui_sounds/start_button",
    }
    for sp in core_direct.values():
        snd_tags.add(sp)

    death_tags = {
        "death": "sound/dialog/combat/masterchief/dth",
        "death_fall": "sound/dialog/combat/masterchief/dth_fall",
        "death_headshot": "sound/dialog/combat/masterchief/dth_hdsht",
    }
    for sp in death_tags.values():
        snd_tags.add(sp)

    # Masterchief footsteps, jumps, lands, hard lands from masterchief.material_effects.
    mef = read(mef_path)
    footstep_slots = [(1, "run"), (4, "jump"), (5, "land"), (8, "land_hard")]
    footstep_raw = {}
    for slot_idx, act_name in footstep_slots:
        for row in mef["effects"][slot_idx].get("sounds", []):
            r = row.get("tag (effect or sound)")
            if r and r.get("path"):
                sp = ref_path(r)
                mat = row.get("material name", "")
                if mat:
                    footstep_raw.setdefault(mat, {})[act_name] = sp
                    snd_tags.add(sp)

    # Batch-extract every needed .sound tag at once.
    fetch([s + ".sound" for s in snd_tags])

    # Track which clips need full-duration, stereo, or low-bitrate encoding.
    clip_opts = {}
    group_by_tag = {}

    def register_sound(name, source, gain_db_offset=0.0, max_perms=4, continuous=False, bank="sfx", bitrate=None, preserve_stereo=True):
        if not has_tag(source + ".sound"):
            return None
        stem_idx, dir_idx = (eng_by_stem, eng_by_dir) if bank == "english" else (by_stem, by_dir)
        g = extract_sound_group(
            source,
            stage,
            stem_idx,
            dir_idx,
            max_perms=max_perms,
            sound_classes=sound_classes,
        )
        group = {
            k: g[k]
            for k in (
                "sound_tag",
                "sound_class",
                "min_distance",
                "max_distance",
                "silence_distance",
                "attack_distance",
                "max_per_object",
                "max_per_tag",
                "preemption_ms",
                "gain_variance_db",
                "random_pitch_bounds",
            )
            if k in g
        }
        group.update(
            distance_model="h3",
            gain=round(db_to_gain(g["gain_base_db"] + gain_db_offset), 6),
            variants=[],
        )
        for j, p in enumerate(g["permutations"]):
            i = p["row"]["i"]
            alias = f"{name}_{i}" if j else name
            if alias in selected:
                assert selected[alias] == (bank, i), (alias, selected[alias], (bank, i))
            else:
                selected[alias] = (bank, i)
            clip_opts[alias] = {
                "continuous": continuous,
                "preserve_stereo": preserve_stereo,
                "bitrate": bitrate,
                "loop_start_sec": OPUS_PRESKIP_SEC if continuous else None,
            }
            group["variants"].append(
                {
                    "key": alias,
                    "weight": p["weight"],
                    "gain": round(db_to_gain(p["gain_db"]), 6),
                }
            )
        groups[name] = group
        group_by_tag.setdefault(source, name)
        return name

    # 1. Core direct sounds.
    for name, source in core_direct.items():
        perms = 1 if name in ("shield_hit", "sword_equip", "weapon_pickup", "dryfire", "grenade_throw", "plasma_pistol_fire", "plasma_pistol_overcharge") or name.startswith("ui_") else 3
        if name == "eject_br":
            perms = 4
        if name == "melee_hit":
            perms = 4
        register_sound(name, source, max_perms=perms)

    # 2. Death variants (english.fsb).
    for name, source in death_tags.items():
        register_sound(name, source, max_perms=4, bank="english", preserve_stereo=False)

    # 3. Continuous looping tracks (shields, sentinel, plasma pistol, sword hum, flamethrower, turret, projectiles).
    tracks = {}
    for key, t in tracks_raw.items():
        result = {"flags": t["flags"], "source": sources[key]}
        for part in ("in", "loop", "out"):
            if t.get(part) and t[part].get("path"):
                alias = key if part == "loop" else f"{key}_{part}"
                is_loop_part = part == "loop"
                max_p = 16 if key in ("sentinel_gun_fire", "sentinel_overheat", "plasma_pistol_charge", "plasma_charge_projectile", "autoturret_fire", "shield_recharge", "shield_low", "shield_depleted") else 2
                register_sound(
                    alias,
                    ref_path(t[part]),
                    gain_db_offset=t["gain"],
                    max_perms=max_p,
                    continuous=is_loop_part or key in ("plasma_pistol_charge", "sentinel_gun_fire", "sentinel_overheat", "flamethrower_fire"),
                    preserve_stereo=True,
                )
                result[part] = alias
        if key in groups:
            groups[key].update(
                fade_in_sec=t["fade in duration"],
                fade_out_sec=t["fade out duration"],
            )
        tracks[key] = result

    # 4. All 28 weapons' multi-layer firing sounds (close + far LOD + eject + extra tails).
    fire_layers = {}
    for wid in WEAPONS:
        b0, b1 = weapon_fire_spec[wid]
        if wid == "smg":
            # SMG firing is driven by match_audio smg_loop* tracks; keep base fallback clip.
            continue
        if wid == "spartan_laser":
            # Ensure standalone fallback spartan_laser_fire has H3 distance & 3 perms.
            register_sound("spartan_laser_fire", "sound/weapons/spartan_laser/fire", max_perms=3)
            continue
        if wid in ("sentinel_gun", "energy_blade", "gravity_hammer", "golf_club", "flamethrower"):
            continue

        layers = {}
        primary_key = f"{wid}_fire"
        close_candidates = [sp for sp in b0 if "lod_far" not in sp and "eject" not in sp and "tails_" not in sp]
        lod_candidates = [sp for sp in b0 if "lod_far" in sp]
        eject_candidates = [sp for sp in b0 if "eject" in sp]
        tail_candidates = [sp for sp in b0 if "tails_" in sp]

        if close_candidates:
            max_p = 7 if wid == "battle_rifle" else 4
            register_sound(primary_key, close_candidates[0], max_perms=max_p)
        if lod_candidates:
            lod_sp = lod_candidates[0]
            lod_key = group_by_tag.get(lod_sp) or f"{wid}_lod_far"
            if lod_key not in groups:
                register_sound(lod_key, lod_sp, max_perms=2, preserve_stereo=False, bitrate="40k")
            if lod_key in groups:
                layers["lod_far"] = lod_key
        if eject_candidates:
            ej_sp = eject_candidates[0]
            ej_key = group_by_tag.get(ej_sp) or f"eject_{wid}"
            if ej_key not in groups:
                register_sound(ej_key, ej_sp, max_perms=3, preserve_stereo=False, bitrate="40k")
            if ej_key in groups:
                layers["eject"] = ej_key
        extras = []
        for sp in tail_candidates:
            if not has_tag(sp + ".sound"):
                continue
            tk = group_by_tag.get(sp) or _slug(sp)
            if tk not in groups:
                register_sound(tk, sp, max_perms=2, preserve_stereo=True, bitrate="64k")
            if tk in groups:
                extras.append(tk)
        if extras:
            layers["extra"] = extras

        # Plasma pistol barrel 1 overcharge far LOD.
        if wid == "plasma_pistol":
            b1_lod = [sp for sp in b1 if "lod_far" in sp]
            if b1_lod:
                lk = "plasma_charge_lod_far"
                register_sound(lk, b1_lod[0], max_perms=2, preserve_stereo=False, bitrate="40k")
                if lk in groups:
                    fire_layers["plasma_pistol_overcharge"] = {"lod_far": lk}

        if layers:
            fire_layers[primary_key] = layers

    # 5. Per-weapon dryfire / misfire sounds.
    dryfire_map = {}
    for wid, sp in weapon_empty_spec.items():
        if not has_tag(sp + ".sound"):
            continue
        dk = group_by_tag.get(sp) or f"dryfire_{_slug(sp)}"
        if dk not in groups:
            register_sound(dk, sp, max_perms=2, preserve_stereo=False, bitrate="40k")
        if dk in groups:
            dryfire_map[wid] = dk

    # 6. All 27 handheld weapons' FP animation sounds (ready, reload, melee, overheat, fire_1).
    fp_ready = {}
    fp_reload = {}
    fp_melee = {}
    fp_overheat = {}
    for wid, acts in fp_actions.items():
        def reg_fp(sp, preferred=None, max_p=2, _wid=wid):
            if sp in group_by_tag:
                return group_by_tag[sp]
            k = preferred or f"fp_{_slug(sp)}"
            if k in groups:
                k = f"fp_{_wid}_{_slug(sp)}"
            return register_sound(k, sp, max_perms=max_p, preserve_stereo=True, bitrate="64k")

        if "ready" in acts:
            k = reg_fp(acts["ready"][0], preferred="sword_equip" if wid == "energy_blade" else None, max_p=1)
            if k:
                fp_ready[wid] = k
        elif wid == "energy_blade":
            fp_ready[wid] = "sword_equip"

        rel = {}
        for rk, act in (
            ("empty", "reload_empty"),
            ("full", "reload_full"),
            ("enter", "reload_enter"),
            ("continue", "reload_continue_empty"),
            ("exit", "reload_exit"),
        ):
            if act in acts:
                pref = None
                if wid == "battle_rifle":
                    pref = "br_reload_empty" if rk == "empty" else "br_reload_full"
                k = reg_fp(acts[act][0], preferred=pref, max_p=2)
                if k:
                    rel[rk] = k
        if wid == "battle_rifle":
            rel["empty"] = "br_reload_empty"
            rel["full"] = "br_reload_full"
        if rel:
            fp_reload[wid] = rel

        mel = {}
        if "melee_strike_1" in acts:
            pref = "br_melee1" if wid == "battle_rifle" else ("hammer_swing" if wid in ("gravity_hammer", "golf_club") else None)
            k = reg_fp(acts["melee_strike_1"][0], preferred=pref, max_p=2)
            if k:
                mel["strike"] = k
            if len(acts["melee_strike_1"]) > 1:
                kc = reg_fp(acts["melee_strike_1"][1], max_p=2)
                if kc:
                    mel["cloth"] = kc
        if "melee_lunge" in acts:
            k = reg_fp(acts["melee_lunge"][0], max_p=2)
            if k:
                mel["lunge"] = k
            if len(acts["melee_lunge"]) > 1 and "cloth" not in mel:
                kc = reg_fp(acts["melee_lunge"][1], max_p=2)
                if kc:
                    mel["cloth"] = kc
        if mel:
            fp_melee[wid] = mel

        ovh = {}
        if "overheating" in acts:
            k = reg_fp(acts["overheating"][0], max_p=1)
            if k:
                ovh["enter"] = k
        if "o_h_exit" in acts:
            k = reg_fp(acts["o_h_exit"][0], max_p=1)
            if k:
                ovh["exit"] = k
        if ovh:
            fp_overheat[wid] = ovh

        if "fire_1" in acts:
            pref = "beam_rifle_fp" if wid == "beam_rifle" else None
            k = reg_fp(acts["fire_1"][0], preferred=pref, max_p=4 if wid == "beam_rifle" else 2)
            if k:
                fire_layers.setdefault(f"{wid}_fire", {})["fp"] = k

    # 7. Per-grenade throws, pickups, and switch cues.
    grenade_audio = {}
    for gi, gname in enumerate(("frag", "plasma", "spike", "firebomb")):
        rec = {}
        if gname in grenade_throw_paths:
            sp = grenade_throw_paths[gname]
            tk = group_by_tag.get(sp) or f"grenade_throw_{gname}"
            if tk not in groups:
                register_sound(tk, sp, max_perms=2, preserve_stereo=False, bitrate="48k")
            if tk in groups:
                rec["throw"] = tk
        if gname in grenade_pickup_paths:
            sp = grenade_pickup_paths[gname]
            if has_tag(sp + ".sound"):
                pk = group_by_tag.get(sp) or f"grenade_pickup_{gname}"
                if pk not in groups:
                    register_sound(pk, sp, max_perms=2, preserve_stereo=False, bitrate="48k")
                if pk in groups:
                    rec["pickup"] = pk
        if gname in grenade_switch_paths:
            sp = grenade_switch_paths[gname]
            sk = f"switch_grenade_{gname}"
            register_sound(sk, sp, max_perms=1, preserve_stereo=True, bitrate="64k")
            if sk in groups:
                rec["switch"] = sk
        grenade_audio[str(gi)] = rec

    # 8. Material-accurate Masterchief footsteps, jumps, lands, hard lands.
    footsteps = {}
    for mat, acts in sorted(footstep_raw.items()):
        entry = {}
        for act_name, sp in sorted(acts.items()):
            fk = group_by_tag.get(sp)
            if not fk:
                fk = f"fs_{_slug(sp)}"
                if fk in groups:
                    fk = f"fs_{act_name}_{_slug(sp)}"
                fk = register_sound(fk, sp, max_perms=3, preserve_stereo=False, bitrate="32k")
            if fk:
                entry[act_name] = fk
        if entry:
            footsteps[mat] = entry

    # Ensure generic fallback keys footstep / jump / land have full H3 groups & permutations.
    for alias, sp in (
        ("footstep", "sound/characters/footsteps/chief/hard_metal_thick/run"),
        ("jump", "sound/characters/footsteps/chief/hard_metal_thick/jump"),
        ("land", "sound/characters/footsteps/chief/hard_metal_thick/land"),
    ):
        register_sound(alias, sp, max_perms=3, preserve_stereo=False, bitrate="32k")

    return {
        "tracks": tracks,
        "fire_layers": fire_layers,
        "fp_ready": fp_ready,
        "fp_reload": fp_reload,
        "fp_melee": fp_melee,
        "fp_overheat": fp_overheat,
        "dryfire_map": dryfire_map,
        "grenades": grenade_audio,
        "footsteps": footsteps,
        "clip_opts": clip_opts,
    }
