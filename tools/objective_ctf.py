"""Decode Halo 3 Capture the Flag (engine_type = 1) game variants from MCC BLF files.

Reference sources:
- source/game/game_engine_ctf_traits.cpp::c_game_engine_ctf_variant::decode
- source/game/game_engine_ctf_variant.h::c_game_engine_ctf_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
"""

import json
from pathlib import Path

from stage import MCC
from swat import (
    _clamp_limited,
    _clamp_signed,
    _decode_player_traits,
    _load_tag_tables,
    decode_variant,
)

ENGINE_TYPE = 1
SHIPPED_VARIANTS = (
    "ctf-0_010.bin",
    "ctf-1_010.bin",
    "ctf-2_010.bin",
    "ctf-3_010.bin",
)


def decode(bs) -> dict:
    """Decode c_game_engine_ctf_variant payload after team_scoring_method."""
    flag_at_home_to_score = 1 if bs.read_bool() else 0
    home_flag_waypoint = _clamp_limited(bs.read_u(2), 3, 1)
    game_type = _clamp_limited(bs.read_u(2), 2, 0)
    respawn = _clamp_limited(bs.read_u(2), 3, 0)
    score_to_win = _clamp_limited(bs.read_u(6), 50, 5)
    sudden_death_time = _clamp_signed(bs.read_s(9), -1, 300, 0)
    flag_reset_time = _clamp_limited(bs.read_u(9), 300, 30)
    touch_return_time = bs.read_s(6)
    carrier_traits = _decode_player_traits(bs)

    fields = {
        "flag_at_home_to_score": bool(flag_at_home_to_score),
        "home_flag_waypoint": home_flag_waypoint,
        "game_type": game_type,
        "respawn": respawn,
        "score_to_win": score_to_win,
        "sudden_death_time": sudden_death_time,
        "flag_reset_time": flag_reset_time,
        "touch_return_time": touch_return_time,
    }
    options = [
        flag_at_home_to_score,
        home_flag_waypoint,
        game_type,
        respawn,
        score_to_win,
        sudden_death_time,
        flag_reset_time,
        touch_return_time,
    ]
    return {
        "options": options,
        "traits": [carrier_traits],
        "score_to_win": score_to_win,
        "sudden_death": sudden_death_time,
        "symmetric": game_type != 1,
        "fields": fields,
    }


def decode_shipped_variants(variants_dir: Path | None = None) -> list[dict]:
    tables = _load_tag_tables()
    root = variants_dir or (MCC / "halo3/game_variants")
    return [decode_variant(root / name, tables, ENGINE_TYPE, decode) for name in SHIPPED_VARIANTS]


if __name__ == "__main__":
    print(json.dumps(decode_shipped_variants(), indent=2))
