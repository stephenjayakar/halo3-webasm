"""Pack Halo 3 CHUD messaging layout, colors, medal sprites/animation, and prompt strings."""

from blam import BASE, Tag, compact
from extract_chud import animation as extract_chud_animation
from extract_widgets import hex_color, pack_atlas, sprite_rgba
from PIL import Image
from stage import ASSETS, atomic_output

FORMAT_TAG = "H3MS1"

# interface/chud/chud_globals_definitions.h:8-40 & chud_draw.cpp:3918-3922,3947-3950
SKIN_COLOR_SLOTS = {
    "primary": "primary background",
    "base": "highlight background",
    "flash_self": "msg flash self",
    "flash_friend": "msg flash friend",
    "flash_enemy": "msg flash enemy",
    "flash_neutral": "msg flash neutral",
}

# interface/user_interface_text_character_types.h:107-135 & web/src/input.js:189-203
# Browser keyboard bindings formatted as [KEY] per user_interface_text.cpp:78-103.
GLYPH_TO_KEY = {
    "\ue443": "[Space]",
    "\ue444": "[G]",
    "\ue445": "[E]",
    "\ue446": "[Tab]",
    "\ue447": "[Q]",
    "\ue449": "[G]",
    "\ue44d": "[C]",
    "\ue44e": "[RMB]",
    "\ue45c": "[E]",
    "\ue45d": "[E]",
    "\ue45e": "[E]",
    "\ue45f": "[V]",
    "\ue460": "[X]",
    "\ue466": "[R]",
}

# interface/user_interface_text_character_types.h:56-88 & ui/hud/hud_messages.unic
# Dual-wield weapon glyph icons (0xe068-0xe074) and single-weapon icons (0xe112-0xe145).
WEAPON_GLYPHS = (
    "\ue068", "\ue069", "\ue070", "\ue071", "\ue072", "\ue073", "\ue074",
    "\ue112", "\ue113", "\ue114", "\ue115", "\ue116", "\ue117", "\ue119",
    "\ue11a", "\ue11c", "\ue11d", "\ue11f", "\ue120", "\ue122", "\ue123",
    "\ue124", "\ue125", "\ue126", "\ue129", "\ue12a", "\ue12b", "\ue12c",
    "\ue12d", "\ue12e", "\ue12f", "\ue130", "\ue131", "\ue132", "\ue144",
    "\ue145",
)

# Map ui/global_strings/global_strings.unic string IDs to chud_globals medal names.
GLOBAL_STRING_TO_MEDAL = {
    "multiple_kill_2": "medal_multikill_2",
    "multiple_kill_3": "medal_multikill_3",
    "multiple_kill_4": "medal_multikill_4",
    "multiple_kill_5": "medal_multikill_5",
    "multiple_kill_6": "medal_multikill_6",
    "multiple_kill_7": "medal_multikill_7",
    "multiple_kill_8": "medal_multikill_8",
    "multiple_kill_9": "medal_multikill_9",
    "multiple_kill_10": "medal_multikill_10",
    "5_kills_in_a_row": "medal_kill_spree_5",
    "10_kills_in_a_row": "medal_kill_spree_10",
    "15_kills_in_a_row": "medal_kill_spree_15",
    "20_kills_in_a_row": "medal_kill_spree_20",
    "25_kills_in_a_row": "medal_kill_spree_25",
    "30_kills_in_a_row": "medal_kill_spree_30",
    "sniper_kill_5": "medal_sniper_5",
    "sniper_kill_10": "medal_sniper_10",
    "shotgun_kill_5": "medal_shotgun_5",
    "shotgun_kill_10": "medal_shotgun_10",
    "collision_kill_5": "medal_splatter_5",
    "collision_kill_10": "medal_splatter_10",
    "sword_kill_5": "medal_sword_5",
    "sword_kill_10": "medal_sword_10",
    "juggernaut_kill_5": "medal_juggernaut_5",
    "juggernaut_kill_10": "medal_juggernaut_10",
    "zombie_kill_human_5": "medal_zombie_5",
    "zombie_kill_human_10": "medal_zombie_10",
    "human_kill_zombie_5": "medal_survivor_5",
    "human_kill_zombie_10": "medal_survivor_10",
    "human_kill_zombie_15": "medal_survivor_15",
    "koth_kill_defence_5": "medal_koth_5",
    "shotgun_kill_sword": "medal_shotgun_kill_sword",
    "vehicle_impact_kill": "medal_vehicle_impact_kill",
    "deadplayer_kill": "medal_deadplayer_kill_player",
    "player_kill_spreeplayer": "medal_player_kill_spreeplayer",
    "spartanlaser_kill": "medal_spartanlaser_kill",
    "stickygrenade_kill": "medal_stickygrenade_kill",
    "sniper_kill": "medal_sniper_kill",
    "bashbehind_kill": "medal_bashbehind_kill",
    "bash_kill": "medal_bash_kill",
    "flame_kill": "medal_flame_kill",
    "player_kill_occupiedvehicle": "medal_player_kill_occupiedvehicle",
    "assault_player_kill_carrier": "medal_assault_player_kill_carrier",
    "vip_player_kill_vip": "medal_vip_player_kill_vip",
    "juggernaut_player_kill_juggernaut": "medal_juggernaut_player_kill_juggernaut",
    "oddball_carrier_kill_player": "medal_oddball_carrier_kill_player",
    "ctf_flag_player_kill_carrier": "medal_ctf_flag_player_kill_carrier",
    "ctf_flag_carrier_kill_player": "medal_ctf_flag_carrier_kill_player",
}

# Explicit aliases for crates/h3-sim/src/game.rs push_medal IDs and common short forms.
EXTRA_MEDAL_ALIASES = {
    "extermination": "medal_extermination",
    "perfection": "medal_perfection",
    "assassination": "medal_bashbehind_kill",
    "headshot": "medal_headshot_kill",
    "headshot_kill": "medal_headshot_kill",
    "assist": "medal_generic_assist",
    "needler_kill": "medal_needler_kill",
    "stick": "medal_stickygrenade_kill",
    "stuck": "medal_stickygrenade_kill",
    "sticky": "medal_stickygrenade_kill",
    "hijack": "medal_vehicle_hijack",
    "hijacker": "medal_vehicle_hijack",
    "skyjack": "medal_aircraft_hijack",
    "skyjacker": "medal_aircraft_hijack",
    "spartan_laser": "medal_spartanlaser_kill",
    "spartanlaser_kill": "medal_spartanlaser_kill",
    "driver_assist": "medal_driver_assist_gunner",
}

VEHICLE_PROMPT_IDS = {
    "banshee": {"drive": "banshee_enter"},
    "behemoth": {"drive": "behemoth_enter_driver", "operate": "behemoth_enter_gunner"},
    "brute_chopper": {"drive": "chopper_enter"},
    "chopper": {"drive": "chopper_enter"},
    "ghost": {"drive": "ghost_enter"},
    "hornet": {"drive": "hornet_d_enter", "ride": "hornet_p_enter", "operate": "hornet_enter_gunner"},
    "mauler": {"drive": "mauler_enter_driver", "ride": "mauler_enter_passenger", "operate": "mauler_enter_gunner"},
    "mongoose": {"drive": "mongoose_enter_driver", "ride": "mongoose_enter_passenger"},
    "scorpion": {"drive": "scorpion_enter_driver", "operate": "scorpion_enter_passenger"},
    "shade": {"operate": "shade_enter"},
    "warthog": {"drive": "warthog_enter_driver", "ride": "warthog_enter_passenger", "operate": "warthog_enter_gunner"},
    "wraith": {"drive": "wraith_enter_driver", "operate": "wraith_enter_gunner"},
    "machinegun_turret": {"operate": "turret_enter", "detach": "remove_turret_melee"},
    "plasma_cannon": {"operate": "pcannon_enter", "detach": "remove_cannon_melee"},
}


def read_unic_english(rel_path):
    tag = Tag(BASE / rel_path).parse()
    buf = tag["string data utf8"]
    out = {}
    for ref in tag["string references"]:
        off = ref["english offset"]
        if off >= 0:
            end = buf.find(b"\0", off)
            out[ref["string id"]] = buf[off : None if end == -1 else end].decode("utf8", "replace")
    return out


def normalize_id(text):
    return "_".join("".join(ch if ch.isalnum() else " " for ch in text.lower()).split())


def substitute_glyphs(text, item_placeholder=None):
    out = text.replace("\r\n", "\n").replace("\r", "\n")
    for glyph, key in GLYPH_TO_KEY.items():
        out = out.replace(glyph, key)
    if item_placeholder is not None:
        for glyph in WEAPON_GLYPHS:
            out = out.replace(glyph, item_placeholder)
    return out.strip()


def extract_medals(skin, global_strings, images):
    # interface/chud/chud_draw.cpp:3877-3895,3975-4040 & chud_messaging.cpp:121-177
    bitmap_path = skin["medals texture reference"]["path"].replace("\\", "/")
    bm_tag = Tag(BASE / (bitmap_path + ".bitmap")).parse()
    sequences = bm_tag["sequences"]
    medal_names = [row["medal name"] for row in skin["medal names"]]

    medal_titles = {}
    for sid, mname in GLOBAL_STRING_TO_MEDAL.items():
        if sid in global_strings:
            medal_titles[mname] = global_strings[sid]

    sprites = {}
    for seq_idx, row in enumerate(sequences):
        if not row["sprites"] or seq_idx >= len(medal_names):
            continue
        mname = medal_names[seq_idx]
        if mname in sprites:
            continue
        arr = sprite_rgba(bitmap_path, seq_idx)
        key = f"medal_{seq_idx:02d}"
        images[key] = Image.fromarray(arr, "RGBA")
        entry = {"seq": seq_idx, "key": key}
        if mname in medal_titles:
            entry["title"] = medal_titles[mname]
        sprites[mname] = entry

    aliases = {}
    for mname in sprites:
        aliases[mname] = mname
        if mname.startswith("medal_"):
            aliases[mname[6:]] = mname
    for sid, mname in GLOBAL_STRING_TO_MEDAL.items():
        if mname in sprites:
            aliases[sid] = mname
            if sid in global_strings:
                aliases[normalize_id(global_strings[sid])] = mname
    for alias, mname in EXTRA_MEDAL_ALIASES.items():
        if mname in sprites:
            aliases[alias] = mname

    anim_path = skin["medal animation"]["path"].replace("\\", "/")
    anim = extract_chud_animation(anim_path)

    return {
        "source_bitmap": bitmap_path,
        "source_animation": anim_path,
        "max_slots": 4,
        "sprites": sprites,
        "aliases": aliases,
        "animation": anim,
    }


def extract_prompts(skin):
    # interface/chud/chud_messaging.cpp:581-807 & ui/hud/hud_messages.unic
    unic_path = skin["chud text"]["path"].replace("\\", "/") + ".multilingual_unicode_string_list"
    hm = read_unic_english(unic_path)

    templates = {
        "weapon_swap": substitute_glyphs(hm["ar_swap"], "{item}"),
        "weapon_pickup": substitute_glyphs(hm["ar_pickup"], "{item}"),
        "weapon_dual": substitute_glyphs(hm["smg_dual"], "{item}"),
        "weapon_dual_swap": substitute_glyphs(hm["smg_dual_swap"], "{item}"),
        "equipment_swap": substitute_glyphs(hm["bubbleshield_swap"]).replace("Bubble Shield", "{item}"),
        "switch_weapon": substitute_glyphs(hm["ar_switch_to"], "{item}"),
    }

    vehicles = {}
    for vkey, roles in VEHICLE_PROMPT_IDS.items():
        vehicles[vkey] = {
            role: substitute_glyphs(hm[sid]) for role, sid in roles.items() if sid in hm
        }

    respawn_failures = {
        "combat": hm["hud_respawn_faliure_combat"],
        "unsafe": hm["hud_respawn_faliure_unsafe"],
        "moving": hm["hud_respawn_faliure_moving"],
        "vehicle": hm["hud_respawn_faliure_vehicle"],
    }

    return {
        "source": unic_path,
        "keys": {
            "interact": "[E]",
            "dual_wield": "[V]",
            "swap_weapon": "[Tab]",
            "use_equipment": "[X]",
            "melee": "[Q]",
            "grenade": "[G]",
        },
        "templates": templates,
        "vehicles": vehicles,
        "flip": {k: substitute_glyphs(v) for k, v in hm.items() if k.endswith("_flip")},
        "respawn_failures": respawn_failures,
    }


def extract_multiplayer_states():
    # multiplayer/multiplayer_globals.multiplayer_globals
    # game/game_engine_display.cpp:176-339 & game/game_engine_simulation.cpp:420-611
    mp = Tag(BASE / "multiplayer/multiplayer_globals.multiplayer_globals").parse()
    universal = mp["universal"][0]
    rt = mp["runtime"][0]

    in_game_ref = rt["in game text"]["path"].replace("\\", "/") if rt.get("in game text") else None
    mp_text_ref = universal["multiplayer text"]["path"].replace("\\", "/") if universal.get("multiplayer text") else None
    team_names_ref = universal["team names"]["path"].replace("\\", "/") if universal.get("team names") else None

    in_game_path = in_game_ref + ".multilingual_unicode_string_list"
    mp_text_path = mp_text_ref + ".multilingual_unicode_string_list"
    team_names_path = team_names_ref + ".multilingual_unicode_string_list"

    in_game = read_unic_english(in_game_path)
    mp_text = read_unic_english(mp_text_path)
    team_unic = read_unic_english(team_names_path)

    team_names = [team_unic[str(i)] for i in range(8)]
    observer_team = team_unic["8"]

    state_responses = {
        int(row["state"]): {
            "ffa": row["ffa message"],
            "team": row["team message"],
            "ffa_text": in_game.get(row["ffa message"], ""),
            "team_text": in_game.get(row["team message"], ""),
        }
        for row in rt["state responses"]
    }

    kill_contexts = {}
    general_events = {}
    for row in rt["general events"]:
        ds = row.get("display string", "")
        if ds in (
            "gen_kill_cause_player",
            "gen_kill_effect_player",
            "gen_kill_cause_team",
            "gen_kill_effect_team",
            "gen_suicide_cause_player",
            "gen_suicide_cause_team",
            "gen_killed_by_falling_effect_player",
        ) and ds not in kill_contexts:
            kill_contexts[ds] = int(row["display context"])
        if ds and ds in in_game:
            ev_key = str(int(row["event"]))
            general_events.setdefault(ev_key, []).append(
                {
                    "audience": int(row["audience"]),
                    "required_field": int(row.get("required field", 0)),
                    "excluded_audience": int(row.get("excluded audience", 0)),
                    "string_id": ds,
                    "text": in_game[ds],
                    "context": int(row["display context"]),
                    "flags": int(row.get("flags", 0)),
                }
            )

    universal_strings = {
        sid: mp_text[sid]
        for sid in ("mp_game_over", "mp_round_over", "mp_waiting_for_next_round")
    }

    return {
        "in_game_text_ref": in_game_ref,
        "sources": {
            "in_game_text": in_game_path,
            "multiplayer_text": mp_text_path,
            "team_names": team_names_path,
        },
        "team_names": team_names,
        "observer_team": observer_team,
        "universal_strings": universal_strings,
        "round_progress": in_game["mp_round_progress"],
        "state_responses": state_responses,
        "kill_contexts": kill_contexts,
        "general_events": general_events,
        "gaps": [
            "h3-sim KillFeedEntry omits Halo 3 damage_flags (headshot, backsmack, sticky, splatter), so weapon kills without explicit event metadata use general event 0 unless the weapon/cause unambiguously maps to events 1, 2, 13, 35, 37, 54, or 55.",
            "h3-sim spawns players immediately when respawn_timer reaches 0 and does not emit a blocked-spawn flag; state 0 (state_waiting_for_space_to_clear) is used when dead with respawn_timer <= 0, whereas game_engine.cpp:2517 routes respawn_timer >= 0 to state 2.",
            "Halo 3 bitmap HUD font face is not staged; runtime uses system sans-serif font stack.",
        ],
    }


def export():
    globals_tag = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()
    skin = next(s for s in globals_tag["skins"] if s["type"] == 0)
    curv = skin["curvature infos"][0]

    global_strings = read_unic_english("ui/global_strings/global_strings.multilingual_unicode_string_list")

    images = {}
    medals = extract_medals(skin, global_strings, images)
    prompts = extract_prompts(skin)
    mp_states = extract_multiplayer_states()

    atlas, rects = pack_atlas(images, max_width=512)
    ASSETS.mkdir(parents=True, exist_ok=True)
    with atomic_output(ASSETS / "messages.png") as tmp:
        atlas.save(tmp, optimize=True)

    colors = {key: hex_color(skin[field] & 0xFFFFFFFF) for key, field in SKIN_COLOR_SLOTS.items()}

    # interface/chud_draw_globals.h:9-26 & interface/chud/chud_draw.cpp:2770-2797,3905-4040
    layout = {
        "message_anchor_h_offset": round(float(curv["message anchor h. offset"]), 4),
        "notification_v_offset": round(float(curv["message anchor v. offset"]), 4),
        "state_lr_v_offset": round(float(curv["state message v. offset"]), 4),
        "bottom_state_v_offset": round(float(curv["bottom state v. offset"]), 4),
        "bottom_primary_v_offset": round(float(curv["bottom primary v. offset"]), 4),
        "medal_scale": round(float(curv["medal scale"]), 4),
        "medal_width": round(float(curv["medal width"]), 4),
        "state_text_scale": round(float(curv["state message scale"]), 4),
        "message_scale": round(float(curv["message scale"]), 4),
        "message_height": round(float(curv["message height"]), 4),
        "message_count_delta": int(curv["message count delta"]),
        "sensor_origin": [round(float(curv["sensor origin"][0]), 4), round(float(curv["sensor origin"][1]), 4)],
        "sensor_radius": round(float(curv["sensor radius"]), 4),
    }

    payload = {
        "format": FORMAT_TAG,
        "virtual": {
            "width": int(curv["virtual width"]),
            "height": int(curv["virtual height"]),
            "safe": [
                round(float(curv["global safe frame horiz."]), 4),
                round(float(curv["global safe frame vert."]), 4),
            ],
        },
        "layout": layout,
        "colors": colors,
        "rects": rects,
        "medals": medals,
        "prompts": prompts,
        "multiplayer": mp_states,
    }
    compact(ASSETS / "messages.json", payload)

    png_kb = (ASSETS / "messages.png").stat().st_size / 1024
    json_kb = (ASSETS / "messages.json").stat().st_size / 1024
    print(
        f"{len(medals['sprites'])} medals ({len(medals['aliases'])} aliases), "
        f"{len(prompts['vehicles'])} vehicle prompt groups, "
        f"atlas {atlas.size}, messages.png {png_kb:.1f} KB, messages.json {json_kb:.1f} KB"
    )


if __name__ == "__main__":
    export()
