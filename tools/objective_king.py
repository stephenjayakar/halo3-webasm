"""Decode Halo 3 King of the Hill (engine_type 4) game variants.

Reference sources:
- source/game/game_engine_koth_traits.cpp::c_game_engine_king_variant::decode
- source/game/game_engine_king_variant.h::c_game_engine_king_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
- MCC/halo3/game_variants/king of the hill-{0,1,2}_010.bin
"""

import swat


def _peek_team_scoring_method(bs: swat._BitStream) -> int:
    """Read the 3-bit team_scoring_method already consumed by swat.decode_variant."""
    if bs.bitpos < 3:
        return 3
    saved = bs.bitpos
    bs.bitpos -= 3
    raw = bs.read_u(3)
    bs.bitpos = saved
    return raw if raw <= 3 else 0


def decode(bs: swat._BitStream) -> dict:
    """Decode c_game_engine_king_variant fields after team_scoring_method."""
    team_scoring_method = _peek_team_scoring_method(bs)

    opaque_hill = bs.read_bool()
    score_to_win = swat._clamp_limited(bs.read_u(10), 1000, 100)
    moving_hill = swat._clamp_limited(bs.read_u(4), 8, 3)
    moving_hill_order = swat._clamp_limited(bs.read_u(2), 1, 1)
    inside_hill_points = swat._clamp_signed(bs.read_s(5), -10, 10, 1)
    outside_hill_points = swat._clamp_signed(bs.read_s(5), -10, 10, 0)
    uncontested_hill_bonus = swat._clamp_signed(bs.read_s(5), -10, 10, 0)
    kill_points = swat._clamp_signed(bs.read_s(5), -10, 10, 0)
    inside_hill_traits = swat._decode_player_traits(bs)

    return {
        "options": [
            int(opaque_hill),
            score_to_win,
            moving_hill,
            moving_hill_order,
            inside_hill_points,
            outside_hill_points,
            uncontested_hill_bonus,
            kill_points,
            team_scoring_method,
        ],
        "traits": [inside_hill_traits],
        "score_to_win": score_to_win,
        "sudden_death": 0,
        "symmetric": True,
        "fields": {
            "opaque_hill": opaque_hill,
            "score_to_win": score_to_win,
            "moving_hill": moving_hill,
            "moving_hill_order": moving_hill_order,
            "inside_hill_points": inside_hill_points,
            "outside_hill_points": outside_hill_points,
            "uncontested_hill_bonus": uncontested_hill_bonus,
            "kill_points": kill_points,
            "team_scoring_method": team_scoring_method,
        },
    }
