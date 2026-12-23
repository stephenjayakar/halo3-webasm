"""Build the original Custom Games options and their simulation bindings.

The H3EK sily/goof tags span different editor revisions (e.g. score_to_win
uses 141 instead of 136). Bind the tag *names* to game_variant_parameter_types.h,
never index the current game with a legacy tag ordinal. The C++ game_options
get/set pair and user_interface_multiplayer_game_settings_group's trait
resolver execute in the running sim. Only the menu needs the English strings.
"""

import json
from copy import deepcopy
from pathlib import Path

import swat
from extract_match_audio import batch_extract, load_archive_index, open_tag
from stage import ASSETS, PROJECT, ROOT

# (parameter in game_variant_parameter_types.h, path in the decoded variant).
# Objective option slots are the same as the corresponding objective_*.py.
# The final component following '#' is a bit in a packed variant_flags byte.
PARAMETERS = {
    "slayer_teams": (0, "misc.teams_enabled"),
    "oddball_teams": (0, "misc.teams_enabled"),
    "koth_teams": (0, "misc.teams_enabled"),
    "round_time_limit": (2, "misc.round_time_limit_minutes"),
    "round_limit": (3, "misc.round_limit"),
    "inherit_respawn_timer": (5, "respawn.inherit_respawn_time"),
    "respawn_on_kill": (8, "respawn.respawn_on_kills"),
    "lives_per_round": (9, "respawn.lives_per_round"),
    "respawn_time": (11, "respawn.respawn_time_seconds"),
    "suicide_penalty": (12, "respawn.suicide_penalty_seconds"),
    "betrayal_penalty": (13, "respawn.betrayal_penalty_seconds"),
    "respawn_growth": (14, "respawn.respawn_growth_seconds"),
    "respawn_traits_duration": (15, "respawn.respawn_player_traits_duration_seconds"),
    "team_changing": (38, "social.team_changing"),
    "friendly_fire": (39, "social.friendly_fire"),
    "betrayal_booting": (40, "social.betrayal_booting"),
    "grenades_on_map": (44, "map_override.grenades_on_map"),
    "indestructible_vehicles": (45, "map_override.indestructible_vehicles"),
    "weapon_set": (67, "map_override.weapon_set_index"),
    "vehicle_set": (68, "map_override.vehicle_set_index"),
    "map_overrides_powerup_traits_yellow_duration": (
        134,
        "map_override.yellow_powerup_duration_seconds",
    ),
    "slayer_team_scoring": (135, "misc.team_scoring_method"),
    "slayer_score_to_win": (136, "slayer.score_to_win"),
    "slayer_points_kill": (137, "slayer.kill_points"),
    "slayer_points_assist": (138, "slayer.assist_points"),
    "slayer_points_death": (139, "slayer.death_points"),
    "slayer_points_suicide": (140, "slayer.suicide_points"),
    "slayer_points_betrayal": (141, "slayer.betrayal_points"),
    "slayer_points_leader": (142, "slayer.leader_killed_points"),
    "slayer_points_elimination": (143, "slayer.elimination_points"),
    "slayer_points_assassination": (144, "slayer.assassination_points"),
    "slayer_points_headshot": (145, "slayer.headshot_points"),
    "slayer_points_beatdown": (146, "slayer.melee_points"),
    "slayer_points_sticky": (147, "slayer.sticky_points"),
    "slayer_points_splatter": (148, "slayer.splatter_points"),
    "slayer_points_spree": (149, "slayer.killing_spree_points"),
    "oddball_auto_pickup": (171, "objective.options.0"),
    "oddball_team_scoring": (173, "misc.team_scoring_method"),
    "oddball_score_to_win": (175, "objective.options.2"),
    "oddball_scoring_carrying": (176, "objective.options.3"),
    "oddball_scoring_kill": (177, "objective.options.4"),
    "oddball_scoring_ball_kill": (178, "objective.options.5"),
    "oddball_scoring_carrier_kill": (179, "objective.options.6"),
    "oddball_ball_count": (180, "objective.options.7"),
    "oddball_spawn_delay": (181, "objective.options.8"),
    "oddball_respawn_delay": (182, "objective.options.9"),
    "ctf_touch_return": (204, "objective.options.7"),
    "ctf_flag_at_home": (205, "objective.options.0"),
    "ctf_one_flag": (209, "objective.options.2"),
    "ctf_score_to_win": (211, "objective.options.4"),
    "ctf_sudden_death": (212, "objective.options.5"),
    "ctf_idle_return": (213, "objective.options.6"),
    "infection_next_zombie": (239, "objective.options.2"),
    "infection_inital_count": (240, "objective.options.3"),
    "infection_scoring_kill": (242, "objective.options.5"),
    "infection_scoring_infection": (243, "objective.options.6"),
    "infection_scoring_suicide": (245, "objective.options.8"),
    "infection_scoring_betrayal": (246, "objective.options.9"),
    "infection_scoring_last_man": (247, "objective.options.10"),
    "koth_score_to_win": (333, "objective.options.1"),
    "koth_team_scoring": (334, "misc.team_scoring_method"),
    "koth_moving_hill": (335, "objective.options.2"),
    "koth_moving_hill_order": (336, "objective.options.3"),
    "koth_scoring_inside_hill": (337, "objective.options.4"),
    "koth_scoring_outside_hill": (338, "objective.options.5"),
    "koth_scoring_uncontested_hill": (339, "objective.options.6"),
    "koth_scoring_kill": (340, "objective.options.7"),
    "territories_capture_time": (362, "objective.options.3"),
    "territories_one_sided": (363, "objective.options.0"),
    "territories_lock_after_capture": (364, "objective.options.1"),
    "territories_sudden_death": (365, "objective.options.4"),
    "territories_respawn_on_capture": (366, "objective.options.2"),
    "vip_score_to_win": (409, "objective.options.1"),
    "vip_single_vip": (410, "objective.options.0#0"),
    "vip_zones_count": (411, "objective.options.0#1"),
    "vip_round_end_on_death": (412, "objective.options.0#2"),
    "vip_scoring_kill": (413, "objective.options.2"),
    "vip_scoring_takedown": (414, "objective.options.3"),
    "vip_scoring_vip_kill": (415, "objective.options.4"),
    "vip_scoring_death": (416, "objective.options.5"),
    "vip_scoring_arrival": (417, "objective.options.6"),
    "vip_scoring_suicide": (418, "objective.options.7"),
    "vip_scoring_vip_betrayal": (419, "objective.options.8"),
    "vip_scoring_betrayal": (420, "objective.options.9"),
    "vip_selection": (421, "objective.options.10"),
    "vip_zones_movement": (422, "objective.options.11"),
    "vip_zones_order": (423, "objective.options.12"),
    "vip_traits_influence_radius": (424, "objective.options.13"),
    "juggernaut_score_to_win": (488, "objective.options.1"),
    "juggernaut_scoring_kill": (489, "objective.options.6"),
    "juggernaut_scoring_jugg_kill": (490, "objective.options.7"),
    "juggernaut_scoring_kill_as_jugg": (491, "objective.options.8"),
    "juggernaut_scoring_arrival": (492, "objective.options.9"),
    "juggernaut_scoring_suicide": (493, "objective.options.10"),
    "juggernaut_scoring_betrayal": (494, "objective.options.11"),
    "juggernaut_selection_initial": (495, "objective.options.2"),
    "juggernaut_selection_next": (496, "objective.options.3"),
    "juggernaut_allied_against": (497, "objective.options.0#0"),
    "juggernaut_next_delay": (498, "objective.options.12"),
    "juggernaut_zones_enabled": (499, "objective.options.0#2"),
    "juggernaut_zones_movement": (500, "objective.options.4"),
    "juggernaut_zones_order": (501, "objective.options.5"),
    "juggernaut_respawn": (502, "objective.options.0#1"),
    "assault_arming_time": (545, "objective.options.6"),
    "assault_disarm_time": (546, "objective.options.7"),
    "assault_fuse_time": (547, "objective.options.8"),
    "assault_reset_time": (548, "objective.options.9"),
    "assault_mode": (571, "objective.options.1"),
    "assault_reset_on_disarm": (572, "objective.options.0"),
    "assault_score_to_win": (574, "objective.options.4"),
    "assault_sudden_death": (575, "objective.options.5"),
}

# GUI category, concrete first parameter, serialized c_player_traits.
SCOPES = {
    "map_overrides_base_traits": (4, 46, "map_override.base_player_traits"),
    "respawn_traits": (11, 16, "respawn.respawn_player_traits"),
    "map_overrides_powerup_traits_yellow": (
        32,
        111,
        "map_override.yellow_powerup_traits",
    ),
    "slayer_advanced_leader_traits": (40, 150, "slayer.leader_traits"),
    "oddball_carrier_traits": (47, 183, "objective.traits.0"),
    "assault_carrier_traits": (54, 549, "objective.traits.0"),
    "ctf_flag_carrier_traits": (61, 216, "objective.traits.0"),
    "juggernaut_traits": (68, 503, "objective.traits.0"),
    "koth_hill_traits": (75, 341, "objective.traits.0"),
    "infection_traits_zombie": (82, 248, "objective.traits.0"),
    "infection_traits_alpha": (89, 269, "objective.traits.1"),
    "infection_traits_last_man": (103, 311, "objective.traits.2"),
    "territories_defender_traits": (117, 367, "objective.traits.0"),
    "territories_attacker_traits": (124, 388, "objective.traits.1"),
    "vip_traits_team": (131, 425, "objective.traits.0"),
    "vip_traits_influence": (138, 446, "objective.traits.1"),
    "vip_traits": (145, 467, "objective.traits.2"),
}

TRAITS = {
    "traits_shields_damage_resistance": (600, "shield_vitality.damage_resistance"),
    "traits_shields_multiplier": (601, "shield_vitality.shield_multiplier"),
    "traits_shields_recharge_rate": (602, "shield_vitality.shield_recharge_rate"),
    "traits_shields_headshot_immunity": (603, "shield_vitality.headshot_immunity"),
    "traits_shields_vampirism": (604, "shield_vitality.vampirism"),
    "traits_weapons_damage_modifier": (605, "weapons.damage_modifier"),
    "traits_weapons_initial_primary": (606, "weapons.initial_primary_weapon"),
    "traits_weapons_initial_secondary": (607, "weapons.initial_secondary_weapon"),
    "traits_weapons_initial_grenade_count": (608, "weapons.grenade_count"),
    "traits_weapons_recharging_grenades": (609, "weapons.recharging_grenades"),
    "traits_weapons_infinite_ammo": (610, "weapons.infinite_ammo"),
    "traits_weapons_pickup": (611, "weapons.weapon_pickup"),
    "traits_movement_walking_speed": (612, "movement.speed"),
    "traits_movement_personal_gravity": (613, "movement.gravity"),
    "traits_movement_vehicle_useage": (614, "movement.vehicle_usage"),
    "traits_sensors_motion_tracker": (615, "sensors.motion_tracker"),
    "traits_sensors_motion_tracker_range": (616, "sensors.motion_tracker_range"),
    "traits_appearance_waypoints": (617, "appearance.waypoint"),
    "traits_appearance_active_camo": (618, "appearance.active_camo"),
    "traits_appearance_forced_change_colors": (620, "appearance.forced_change_color"),
}


def _load():
    index = load_archive_index()
    folder = ROOT / "rule-audit"
    folder.mkdir(exist_ok=True)
    string_path = "ui/halox/game_options/strings.multilingual_unicode_string_list"
    paths = sorted(
        x[5:] for x in index if x.startswith("tags/multiplayer/game_variant_settings/")
    )
    batch_extract(
        index,
        [p for p in [*paths, string_path] if not (folder / "tags" / p).exists()],
        folder,
    )
    texts = open_tag(string_path, folder)[0]
    data = texts["string data utf8"]
    strings = {}
    for r in texts["string references"]:
        off = r["english offset"]
        if off >= 0:
            strings[r["string id"]] = (
                data[off : data.index(b"\0", off)].decode("utf8").strip()
            )
    menus, pairs = {}, {}
    for path in paths:
        tag = open_tag(path, folder)[0]
        if path.endswith(".text_value_pair_definition"):
            pairs[Path(path).stem] = tag
        else:
            menus[Path(path).stem] = tag["game engine settings"]
    return strings, menus, pairs


def resolve(variant, path):
    path, _, bit = path.partition("#")
    val = variant
    for key in path.split("."):
        val = val[int(key) if key.isdigit() else key]
    return int(val) if not bit else (int(val) >> int(bit)) & 1


def base_variants(s):
    """Keep web presets alongside the actual BLF records. The unmodified
    browser presets retain their normal spawn path until a rule is edited."""
    stock = {row["mode"]: row["variant"] for row in s["stock"]}
    stock.update({6: s["team"], 7: s["ffa"]})
    stock.update({row["mode"]: row["variant"] for row in s["scripts"]})
    # game.rs::reset_match / starting_inventory presets.
    for i, (p, q) in enumerate([(1, 7), (1, 7), (0, 1), (-3, -3), (0, 6)]):
        v = deepcopy(stock[19 if i == 1 else 18])
        v["misc"].update(round_time_limit_minutes=10, round_time_limit_seconds=600)
        v["slayer"]["score_to_win"] = 50 if i in (1, 4) else 25
        if i == 1:
            v["social"]["friendly_fire"] = False
        w = v["map_override"]["base_player_traits"]["weapons"]
        w.update(initial_primary_weapon=p, initial_secondary_weapon=q)
        stock[i] = v
    return stock


def create(s):
    strings, menus, pairs = _load()
    tables = swat._load_tag_tables()
    selections = {w["name"]: w["index"] for w in s["weapon_selections"]}
    selections.update(default=-1, random=-3, unchanged=-2)
    tables_by_name = {
        key: {item["name"]: i for i, item in enumerate(tables[key + "s"])}
        for key in ("weapon_set", "vehicle_set")
    }
    for v in tables_by_name.values():
        v["default"] = -1
    tables_by_name["weapon_set"]["random"] = -2
    missing = set()

    def string(key):
        if not key:
            return ""
        if key not in strings:
            missing.add(key)
            return key.replace("_", " ").title()
        return strings[key]

    rows, fields, engines = {}, {}, {}

    def pair(key, scope, engine):
        p = pairs[key]
        category = -1
        if key.endswith("_untemplated"):
            scope = "map_overrides_base_traits"
        base = key.removesuffix("_untemplated")
        if base in TRAITS:
            template, tail = TRAITS[base]
            category, start, path = SCOPES[scope]
            param = start + template - 600
            field = path + "." + tail
        else:
            param, field = PARAMETERS[base]
            template = param
        if base not in rows:
            choices = []
            for v in p["text value pairs"]:
                value = v["enumerated value"]
                if v["parameter_type"]:
                    assert v["parameter_type"] == 1
                    value = tables_by_name.get(base, selections)[v["string_id value"]]
                choices.append(
                    [
                        value,
                        string(v["label string id"]),
                        string(v["description string id"]),
                    ]
                )
            rows[base] = [string(p["name"]), string(p["description text"]), choices]
        allowed = [c[0] for c in rows[base][2]]
        code = [field, category, template, allowed]
        if param in fields:
            assert fields[param] == code, (param, fields[param], code)
        else:
            fields[param] = code
        engines[engine].add(param)
        return [param, base]

    def walk(options, engine, scope=None):
        tree = []
        for item in options:

            def ref(k, item=item):
                return item[k]["path"].split("\\")[-1]

            if item.get("value pairs"):
                tree.append(pair(ref("value pairs"), scope, engine))
                continue
            name = item["category name"]
            key = ref("sub-category" if item.get("sub-category") else "player trait ui")
            (group,) = menus[key]
            sub = walk(group["options"], engine, name if name in SCOPES else scope)
            tree.append([string(name), string(item["category description"]), sub])
        return tree

    roots = {}
    from stock_modes import STOCK

    for screen in menus["multiplayer_editable_settings"]:
        k = screen["name"].removeprefix("top_level_")
        if k == "sandbox":
            continue
        engine = STOCK[{"koth": "king"}.get(k, k)][0]
        engines[engine] = set()
        roots[engine] = walk(screen["options"], engine)
    engines = {k: sorted(vals) for k, vals in sorted(engines.items())}
    modes = base_variants(s)
    defaults = {}
    for idx, variant in modes.items():
        e = variant["engine_type"]
        defaults[idx] = [resolve(variant, fields[p][0]) for p in engines[e]]
    # The two script-driven modes keep ownership of loadout, team
    # assignment and kill points. Display only settings the script accepts.
    locked = {i: [0, 52, 53, 135, *range(137, 171)] for i in (8, 9)}
    presets = []
    for i in range(5):
        source = 19 if i == 1 else 18
        delta = [
            [p, v]
            for p, v, old in zip(engines[2], defaults[i], defaults[source], strict=True)
            if v != old
        ]
        presets.append([source, delta])
    packet = {
        "locked": locked,
        "presets": presets,
        "engines": engines,
        "fields": fields,
        "weapon_sets": tables["weapon_sets"],
        "vehicle_sets": tables["vehicle_sets"],
    }
    label = {"version": 1, "roots": roots, "rows": rows, "defaults": defaults}
    schema = {
        "version": 1,
        "ids": engines,
        "locked": locked,
        "allowed": {p: f[3] for p, f in sorted(fields.items())},
        "modes": {k: v["engine_type"] for k, v in sorted(modes.items())},
    }
    print(
        len(roots),
        "game types,",
        len(modes),
        "variants,",
        len(rows),
        "menus,",
        len(fields),
        "concrete parameters,",
        len(missing),
        "missing strings",
    )
    if missing:
        print("missing", sorted(missing)[:18])
    return packet, label, schema


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def pack(out):
    packet, data, schema = create(out["swat"])
    out["swat"]["editor"] = packet
    (ASSETS / "game_options.json").write_text(compact(data), encoding="utf8")
    text = "// Generated by tools/variant_settings.py. Only the room contract, no locale strings.\n"
    text += "export const schema = " + compact(schema) + ";\n"
    (PROJECT / "web/src/variant_schema.js").write_text(
        text, encoding="utf8", newline="\n"
    )


if __name__ == "__main__":
    sandbox = json.loads((ASSETS / "sandbox_common.json").read_bytes())
    pack(sandbox)
    (ROOT / "rule-audit" / "editor.json").write_text(
        compact(sandbox["swat"]["editor"]), encoding="utf8"
    )
