"""Extract Halo 3 Team SWAT and FFA SWAT game variants from local MCC BLF files and H3EK tags.

Reference sources:
- MCC/halo3/hopper_game_variants/h3_4v4_team_swat.bin (Team SWAT)
- MCC/halo3/hopper_game_variants/h3_ffa_slayerSwat_25kills.bin (FFA SWAT)
- MCC/halo3/hopper_game_variants/team_swat_010.bin (legacy Team SWAT comparison)
- H3EK tags: multiplayer/multiplayer_globals.multiplayer_globals,
  levels/multi/guardian/guardian.scenario
- Halo 3 decomp: source/game/game_options.cpp::game_variant_decode,
  source/saved_games/saved_game_files.cpp::saved_game_files_decode_metadata,
  source/game/game_engine_traits.cpp::c_game_engine_base_variant::decode,
  source/game/game_engine_slayer_traits.cpp::c_game_engine_slayer_variant::decode,
  source/game/game_engine_player_traits.cpp::c_player_traits::decode
"""

import argparse
import json
import struct
from pathlib import Path

from blam import BASE, Tag
from stage import MCC

HOPPER_VARIANTS = MCC / "halo3/hopper_game_variants"
TEAM_SWAT_FILE = "h3_4v4_team_swat.bin"
FFA_SWAT_FILE = "h3_ffa_slayerSwat_25kills.bin"
LEGACY_TEAM_SWAT_FILE = "team_swat_010.bin"

MULTIPLAYER_GLOBALS_TAG = "multiplayer/multiplayer_globals.multiplayer_globals"
GUARDIAN_SCENARIO_TAG = "levels/multi/guardian/guardian.scenario"

DAMAGE_RESISTANCE_TABLE = {
    1: 0.1,
    2: 0.5,
    3: 0.9,
    5: 1.1,
    6: 1.5,
    7: 2.0,
    8: 3.0,
    9: 5.0,
    10: 10.0,
    11: 20.0,
    12: 1000.0,
}

DAMAGE_MODIFIER_TABLE = {
    1: 0.0,
    2: 0.25,
    3: 0.5,
    4: 0.75,
    5: 0.9,
    7: 1.1,
    8: 1.25,
    9: 1.5,
    10: 2.0,
    11: 3.0,
    12: 1000.0,
}

SHIELD_MULTIPLIER_TABLE = {
    1: 0.0,
    2: 1.0,
    3: 2.0,
    4: 3.0,
    5: 4.0,
}

SPEED_TABLE = {
    1: 0.25,
    2: 0.5,
    3: 0.75,
    4: 0.9,
    6: 1.1,
    7: 1.25,
    8: 1.5,
    9: 2.0,
    10: 3.0,
}

GRAVITY_TABLE = {
    1: 0.5,
    2: 0.75,
    4: 1.5,
    5: 2.0,
}

MOTION_TRACKER_RANGE_TABLE = {
    1: 10.0,
    2: 15.0,
    3: 25.0,
    4: 50.0,
    5: 75.0,
    6: 100.0,
    7: 150.0,
}


class _BitStream:
    """MSB-first bitstream matching source/memory/bitstream.cpp."""

    def __init__(self, data: bytes):
        self.data = data
        self.bitpos = 0
        self.total_bits = len(data) * 8

    def read_u(self, bits: int) -> int:
        assert self.bitpos + bits <= self.total_bits, (
            f"bitstream overflow at bit {self.bitpos} + {bits} > {self.total_bits}"
        )
        val = 0
        for _ in range(bits):
            byte = self.data[self.bitpos >> 3]
            val = (val << 1) | ((byte >> (7 - (self.bitpos & 7))) & 1)
            self.bitpos += 1
        return val

    def read_s(self, bits: int) -> int:
        val = self.read_u(bits)
        if bits < 32 and (val & (1 << (bits - 1))):
            val -= 1 << bits
        return val

    def read_bool(self) -> bool:
        return bool(self.read_u(1))

    def read_wstring(self, max_len: int) -> str:
        chars = []
        for _ in range(max_len):
            ch = self.read_u(16)
            if ch == 0:
                break
            chars.append(chr(ch))
        return "".join(chars)

    def read_string(self, max_len: int) -> str:
        chars = []
        for _ in range(max_len):
            ch = self.read_u(8)
            if ch == 0:
                break
            chars.append(chr(ch))
        return "".join(chars)


def _clamp_limited(value: int, limit: int, fallback: int) -> int:
    return value if value <= limit else fallback


def _clamp_signed(value: int, lo: int, hi: int, fallback: int) -> int:
    return value if lo <= value <= hi else fallback


def _clamp_powerup(seconds: int, fallback: int) -> int:
    return seconds if seconds <= 120 else fallback


def _read_blf_gvar(path: Path) -> bytes:
    """Extract the v10 `gvar` chunk payload from a Halo 3 BLF file."""
    raw = path.read_bytes()
    off = 0
    saw_blf = False
    while off + 12 <= len(raw):
        tag, size, major, _minor = struct.unpack_from(">4sIHH", raw, off)
        assert size >= 12 and off + size <= len(raw), f"corrupt BLF chunk at {off:#x} in {path}"
        if tag == b"_blf":
            saw_blf = True
        elif tag == b"gvar":
            assert saw_blf, f"missing _blf header before gvar in {path}"
            assert major == 10, f"expected gvar major version 10, got {major} in {path}"
            return raw[off + 12 : off + size]
        off += size
    raise ValueError(f"missing gvar chunk in {path}")


def _decode_player_traits(bs: _BitStream) -> dict:
    """Decode c_player_traits matching game_engine_player_traits.cpp::c_player_traits::decode."""
    sv_dr = bs.read_u(4)
    sv_sr = bs.read_u(4)
    sv_vp = bs.read_u(3)
    sv_hs = bs.read_u(2)
    sv_sm = bs.read_u(3)

    wp_dm = bs.read_u(4)
    wp_pri = bs.read_s(8)
    wp_sec = bs.read_s(8)
    wp_gr = bs.read_u(2)
    wp_ia = bs.read_u(2)
    wp_rg = bs.read_u(2)
    wp_pu = bs.read_u(2)

    mv_sp = bs.read_u(4)
    mv_gv = bs.read_u(3)
    mv_vu = bs.read_u(2)

    ap_ac = bs.read_u(3)
    ap_wp = bs.read_u(2)
    ap_au = bs.read_u(3)
    ap_fc = bs.read_u(4)

    sn_mt = bs.read_u(3)
    sn_mr = bs.read_u(3)

    def _valid_weapon(idx: int) -> int:
        return idx if (idx >= 0 or idx in (-1, -2, -3)) else -2

    return {
        "shield_vitality": {
            "damage_resistance": sv_dr if sv_dr <= 12 else 0,
            "shield_recharge_rate": sv_sr if sv_sr <= 9 else 0,
            "vampirism": sv_vp if sv_vp <= 5 else 0,
            "headshot_immunity": sv_hs if sv_hs <= 2 else 0,
            "shield_multiplier": sv_sm if sv_sm <= 5 else 0,
        },
        "weapons": {
            "damage_modifier": wp_dm if wp_dm <= 12 else 0,
            "initial_primary_weapon": _valid_weapon(wp_pri),
            "initial_secondary_weapon": _valid_weapon(wp_sec),
            "grenade_count": wp_gr if wp_gr <= 2 else 0,
            "infinite_ammo": wp_ia if wp_ia <= 2 else 0,
            "recharging_grenades": wp_rg if wp_rg <= 2 else 0,
            "weapon_pickup": wp_pu if wp_pu <= 2 else 0,
        },
        "movement": {
            "speed": mv_sp if mv_sp <= 10 else 0,
            "gravity": mv_gv if mv_gv <= 5 else 0,
            "vehicle_usage": mv_vu if mv_vu <= 3 else 0,
        },
        "appearance": {
            "active_camo": ap_ac if ap_ac <= 4 else 0,
            "waypoint": ap_wp if ap_wp <= 3 else 0,
            "aura": ap_au if ap_au <= 4 else 0,
            "forced_change_color": ap_fc if ap_fc <= 13 else 0,
        },
        "sensors": {
            "motion_tracker": sn_mt if sn_mt <= 4 else 0,
            "motion_tracker_range": sn_mr if sn_mr <= 7 else 0,
        },
    }


def _load_tag_tables() -> dict:
    """Load weapon selections, weapon/vehicle remap tables, and Guardian starting profile from H3EK."""
    mg = Tag(BASE / MULTIPLAYER_GLOBALS_TAG).parse()
    uni = mg["universal"][0]
    runtime = mg["runtime"][0]

    weapon_selections = []
    selection_to_id = {}
    for idx, row in enumerate(uni["weapon selections"]):
        tag_ref = row.get("weapon tag")
        weapon_id = tag_ref["path"].split("\\")[-1] if tag_ref else None
        weapon_selections.append(
            {
                "index": idx,
                "name": str(row["name"]),
                "weapon_id": weapon_id,
            }
        )
        selection_to_id[str(row["name"])] = weapon_id

    weapon_sets = []
    for row in uni["weapon sets"]:
        remaps = []
        for entry in row.get("remap table", []):
            placed = str(entry["placed object name"])
            remapped_raw = str(entry["remapped object name"])
            remaps.append(
                {
                    "placed": selection_to_id.get(placed, placed),
                    "remapped": (
                        None
                        if remapped_raw == ""
                        else (
                            "random"
                            if remapped_raw == "random"
                            else selection_to_id.get(remapped_raw, remapped_raw)
                        )
                    ),
                }
            )
        weapon_sets.append({"name": str(row["name"]), "remaps": remaps})

    vehicle_sets = []
    for row in uni["vehicle sets"]:
        remaps = []
        for entry in row.get("remap table", []):
            placed = str(entry["placed object name"])
            remapped_raw = str(entry["remapped object name"])
            remaps.append(
                {
                    "placed": placed,
                    "remapped": None if remapped_raw == "" else remapped_raw,
                }
            )
        vehicle_sets.append({"name": str(row["name"]), "remaps": remaps})

    sc = Tag(BASE / GUARDIAN_SCENARIO_TAG).parse()
    profile = sc["player starting profile"][0]
    starting_profile_grenades = [
        int(profile["starting fragmentation grenade count"]),
        int(profile["starting plasma grenade count"]),
        int(profile["starting claymore grenade count"]),
        int(profile["starting firebomb grenade count"]),
    ]
    max_grenades = [
        int(runtime["maximum frag count"]),
        int(runtime["maximum plasma count"]),
        0,
        0,
    ]

    return {
        "weapon_selections": weapon_selections,
        "weapon_sets": weapon_sets,
        "vehicle_sets": vehicle_sets,
        "starting_profile_grenades": starting_profile_grenades,
        "max_grenades": max_grenades,
    }


def _resolve_weapon_selection(index: int, selections: list) -> str | None:
    if 0 <= index < len(selections):
        return selections[index]["weapon_id"]
    return None


def _resolve_rules(variant: dict, tables: dict) -> dict:
    """Resolve effective gameplay values for base traits using exact Halo 3 defaults."""
    base = variant["map_override"]["base_player_traits"]
    sv = base["shield_vitality"]
    wp = base["weapons"]
    mv = base["movement"]
    sn = base["sensors"]

    max_shield = SHIELD_MULTIPLIER_TABLE.get(sv["shield_multiplier"], 1.0)
    starting_grenades = [0, 0, 0, 0]
    if wp["grenade_count"] != 2:
        starting_grenades = [
            min(p, m)
            for p, m in zip(
                tables["starting_profile_grenades"],
                tables["max_grenades"],
                strict=True,
            )
        ]

    return {
        "primary_weapon_id": _resolve_weapon_selection(
            wp["initial_primary_weapon"], tables["weapon_selections"]
        ),
        "secondary_weapon_id": _resolve_weapon_selection(
            wp["initial_secondary_weapon"], tables["weapon_selections"]
        ),
        "starting_grenades": starting_grenades,
        "no_shields": max_shield <= 0.0,
        "max_shield_multiplier": max_shield,
        "headshot_immune": sv["headshot_immunity"] == 1,
        "damage_resistance": DAMAGE_RESISTANCE_TABLE.get(sv["damage_resistance"], 1.0),
        "damage_modifier": DAMAGE_MODIFIER_TABLE.get(wp["damage_modifier"], 1.0),
        "movement_speed": SPEED_TABLE.get(mv["speed"], 1.0),
        "gravity_multiplier": GRAVITY_TABLE.get(mv["gravity"], 1.0),
        "vehicle_usage": mv["vehicle_usage"],
        "motion_tracker_mode": sn["motion_tracker"],
        "motion_tracker_range": MOTION_TRACKER_RANGE_TABLE.get(sn["motion_tracker_range"], 0.0),
        "infinite_ammo": wp["infinite_ammo"] == 2,
        "recharging_grenades": wp["recharging_grenades"] == 1,
        "weapon_pickup_allowed": wp["weapon_pickup"] != 2,
    }


def decode_slayer_variant(path: Path, tables: dict) -> dict:
    """Keep the existing SWAT and script pack interface."""
    return decode_variant(path, tables, 2)


def decode_variant(path: Path, tables: dict, engine: int, decode=None) -> dict:
    """Read the common gvar prefix, then dispatch to the engine-specific decoder.

    decode(bs) starts just after team_scoring_method. It returns the engine
    options in ABI order, the player-trait overlays in their merge order and
    the score cap. Never fall back to Slayer scoring for objective games.
    """
    payload = _read_blf_gvar(path)
    bs = _BitStream(payload)

    engine_type = bs.read_u(4)
    assert engine_type == engine, f"expected engine_type {engine} in {path.name}, got {engine_type}"

    metadata = {
        "unique_id_hex": f"{bs.read_u(64):016x}",
        "name": bs.read_wstring(16),
        "description": bs.read_string(128),
        "author": bs.read_string(16),
        "file_type": bs.read_u(5) - 1,
        "author_is_online": bs.read_bool(),
        "author_id_hex": f"{bs.read_u(64):016x}",
        "size_in_bytes": bs.read_u(64),
        "date": bs.read_u(64),
        "length_seconds": bs.read_u(32),
        "campaign_id": bs.read_u(32),
        "map_id": bs.read_u(32),
        "game_engine_type": bs.read_u(4),
        "campaign_difficulty": bs.read_u(3) - 1,
        "campaign_insertion_point": bs.read_u(16),
        "game_id_hex": f"{bs.read_u(64):016x}",
    }

    built_in = bs.read_bool()

    teams_enabled = bs.read_bool()
    round_reset_players = bs.read_bool()
    round_reset_map = bs.read_bool()
    round_time_limit_minutes = _clamp_limited(bs.read_u(8), 60, 8)
    round_limit = _clamp_limited(bs.read_u(4), 10, 1)
    early_victory_win_count = _clamp_limited(bs.read_u(4), 5, 2)

    respawn = {
        "inherit_respawn_time": bs.read_bool(),
        "respawn_with_teammate": bs.read_bool(),
        "respawn_at_location": bs.read_bool(),
        "respawn_on_kills": bs.read_bool(),
        "lives_per_round": _clamp_limited(bs.read_u(6), 50, 0),
        "team_lives_per_round": _clamp_limited(bs.read_u(7), 100, 0),
        "respawn_time_seconds": _clamp_limited(bs.read_u(8), 240, 5),
        "suicide_penalty_seconds": _clamp_limited(bs.read_u(8), 240, 5),
        "betrayal_penalty_seconds": _clamp_limited(bs.read_u(8), 240, 5),
        "respawn_growth_seconds": _clamp_limited(bs.read_u(4), 15, 0),
        "respawn_player_traits_duration_seconds": _clamp_limited(bs.read_u(6), 60, 5),
        "respawn_player_traits": _decode_player_traits(bs),
    }

    observers = bs.read_bool()
    team_changing_raw = bs.read_u(2)
    social = {
        "observers": observers,
        "team_changing": team_changing_raw if team_changing_raw <= 2 else 0,
        "friendly_fire": bs.read_bool(),
        "betrayal_booting": bs.read_bool(),
        "enemy_voice": bs.read_bool(),
        "open_channel_voice": bs.read_bool(),
        "dead_player_voice": bs.read_bool(),
    }

    grenades_on_map = bs.read_bool()
    indestructible_vehicles = bs.read_bool()
    base_player_traits = _decode_player_traits(bs)
    weapon_set_index = bs.read_s(8)
    vehicle_set_index = bs.read_s(8)
    red_powerup_traits = _decode_player_traits(bs)
    blue_powerup_traits = _decode_player_traits(bs)
    yellow_powerup_traits = _decode_player_traits(bs)
    red_powerup_duration = _clamp_powerup(bs.read_u(7), 5)
    blue_powerup_duration = _clamp_powerup(bs.read_u(7), 30)
    yellow_powerup_duration = _clamp_powerup(bs.read_u(7), 30)

    team_scoring_raw = bs.read_u(3)
    team_scoring_method = team_scoring_raw if team_scoring_raw <= 3 else 0

    objective = None
    if decode is not None:
        objective = decode(bs)
        assert len(objective["options"]) <= 32 and len(objective["traits"]) <= 16
        assert isinstance(objective["score_to_win"], int)
        slayer = {"score_to_win": objective["score_to_win"]}
    else:
        assert engine == 2
        slayer = {
            "score_to_win": _clamp_signed(bs.read_s(10), -1, 250, 25),
            "kill_points": _clamp_signed(bs.read_s(5), -10, 10, 1),
            "assist_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "death_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "suicide_points": _clamp_signed(bs.read_s(5), -10, 10, -1),
            "betrayal_points": _clamp_signed(bs.read_s(5), -10, 10, -1),
            "leader_killed_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "elimination_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "assassination_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "headshot_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "melee_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "sticky_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "splatter_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "killing_spree_points": _clamp_signed(bs.read_s(5), -10, 10, 0),
            "leader_traits": _decode_player_traits(bs),
        }

    bits_read = bs.bitpos
    rem_bits = bs.total_bits - bits_read
    assert 0 <= rem_bits < 8, f"unexpected trailing bits {rem_bits} in {path.name}"
    if rem_bits > 0:
        pad = bs.read_u(rem_bits)
        assert pad == 0, f"non-zero trailing pad bits {pad:#x} in {path.name}"

    if weapon_set_index == -1:
        weapon_set_name = "map_default"
        weapon_remaps = []
    elif weapon_set_index == -2:
        weapon_set_name = "random"
        weapon_remaps = []
    else:
        assert 0 <= weapon_set_index < len(tables["weapon_sets"]), (
            f"weapon_set_index {weapon_set_index} out of range"
        )
        weapon_set_name = tables["weapon_sets"][weapon_set_index]["name"]
        weapon_remaps = tables["weapon_sets"][weapon_set_index]["remaps"]

    if vehicle_set_index == -1:
        vehicle_set_name = "map_default"
        vehicle_remaps = []
    else:
        assert 0 <= vehicle_set_index < len(tables["vehicle_sets"]), (
            f"vehicle_set_index {vehicle_set_index} out of range"
        )
        vehicle_set_name = tables["vehicle_sets"][vehicle_set_index]["name"]
        vehicle_remaps = tables["vehicle_sets"][vehicle_set_index]["remaps"]

    display_name = "Team SWAT" if teams_enabled else "FFA SWAT"
    metadata["display_name"] = display_name

    variant = {
        "source_file": path.name,
        "engine_type": engine_type,
        "built_in": built_in,
        "bits_read": bits_read,
        "payload_bytes": len(payload),
        "metadata": metadata,
        "misc": {
            "teams_enabled": teams_enabled,
            "round_reset_players": round_reset_players,
            "round_reset_map": round_reset_map,
            "round_time_limit_minutes": round_time_limit_minutes,
            "round_time_limit_seconds": round_time_limit_minutes * 60,
            "round_limit": round_limit,
            "early_victory_win_count": early_victory_win_count,
            "team_scoring_method": team_scoring_method,
        },
        "respawn": respawn,
        "social": social,
        "map_override": {
            "grenades_on_map": grenades_on_map,
            "indestructible_vehicles": indestructible_vehicles,
            "equipment_on_map": True,
            "weapon_set_index": weapon_set_index,
            "weapon_set_name": weapon_set_name,
            "weapon_remaps": weapon_remaps,
            "vehicle_set_index": vehicle_set_index,
            "vehicle_set_name": vehicle_set_name,
            "vehicle_remaps": vehicle_remaps,
            "base_player_traits": base_player_traits,
            "red_powerup_traits": red_powerup_traits,
            "blue_powerup_traits": blue_powerup_traits,
            "yellow_powerup_traits": yellow_powerup_traits,
            "red_powerup_duration_seconds": red_powerup_duration,
            "blue_powerup_duration_seconds": blue_powerup_duration,
            "yellow_powerup_duration_seconds": yellow_powerup_duration,
        },
        "slayer": slayer,
    }
    if objective is not None:
        variant["objective"] = objective
        variant["metadata"]["display_name"] = metadata["name"]
    variant["resolved"] = _resolve_rules(variant, tables)
    return variant


def _compare_variants(primary: dict, legacy: dict) -> dict:
    """Compare all gameplay sections and metadata between h3_4v4_team_swat.bin and team_swat_010.bin."""
    gameplay_keys = ("engine_type", "built_in", "misc", "respawn", "social", "map_override", "slayer", "resolved")
    gameplay_diffs = [k for k in gameplay_keys if primary[k] != legacy[k]]
    metadata_diffs = sorted(
        k for k in primary["metadata"] if primary["metadata"][k] != legacy["metadata"][k]
    )
    return {
        "team_file": primary["source_file"],
        "legacy_team_file": legacy["source_file"],
        "gameplay_identical": len(gameplay_diffs) == 0,
        "gameplay_diffs": gameplay_diffs,
        "metadata_diffs": metadata_diffs,
        "legacy_name": legacy["metadata"]["name"],
        "legacy_description": legacy["metadata"]["description"],
    }


def extract_swat() -> dict:
    """Extract Team SWAT, FFA SWAT, and the legacy Team SWAT comparison."""
    tables = _load_tag_tables()
    team = decode_slayer_variant(HOPPER_VARIANTS / TEAM_SWAT_FILE, tables)
    ffa = decode_slayer_variant(HOPPER_VARIANTS / FFA_SWAT_FILE, tables)
    legacy_team = decode_slayer_variant(HOPPER_VARIANTS / LEGACY_TEAM_SWAT_FILE, tables)
    comparison = _compare_variants(team, legacy_team)
    assert comparison["gameplay_identical"], (
        f"Unexpected gameplay diff between {TEAM_SWAT_FILE} and {LEGACY_TEAM_SWAT_FILE}: "
        f"{comparison['gameplay_diffs']}"
    )
    return {
        "team": team,
        "ffa": ffa,
        "comparison": comparison,
        "weapon_selections": tables["weapon_selections"],
        "starting_profile_grenades": tables["starting_profile_grenades"],
        "max_grenades": tables["max_grenades"],
    }


def pack(out: dict) -> dict:
    """Attach decoded Halo 3 Team SWAT and FFA SWAT records to `out['swat']`."""
    out["swat"] = extract_swat()
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract Halo 3 SWAT game variants.")
    parser.add_argument("-o", "--output", type=Path, help="Optional JSON output path")
    args = parser.parse_args()
    data = extract_swat()
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(data, indent=2), encoding="utf8")
    else:
        print(json.dumps(data, indent=2))


if __name__ == "__main__":
    main()
