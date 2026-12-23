"""Decode Halo 3 Territories (engine_type 8) game variants.

Reference sources:
- source/game/game_engine_territories_traits.cpp::c_game_engine_territories_variant::decode
- source/game/game_engine_territories_variant.h::c_game_engine_territories_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
- MCC/halo3/game_variants/territories-{0,1,2}_010.bin
"""

import swat


def decode(bs: swat._BitStream) -> dict:
    """Decode c_game_engine_territories_variant fields after team_scoring_method."""
    one_sided = bs.read_bool()
    lock_after_first_capture = bs.read_bool()
    respawn_on_capture = swat._clamp_limited(bs.read_u(2), 3, 0)
    capture_time = swat._clamp_limited(bs.read_u(7), 120, 30)
    sudden_death_time = swat._clamp_signed(bs.read_s(10), -1, 300, -1)
    defender_traits = swat._decode_player_traits(bs)
    attacker_traits = swat._decode_player_traits(bs)

    return {
        "options": [
            int(one_sided),
            int(lock_after_first_capture),
            respawn_on_capture,
            capture_time,
            sudden_death_time,
        ],
        "traits": [defender_traits, attacker_traits],
        "score_to_win": 0,
        "sudden_death": sudden_death_time,
        "symmetric": not one_sided,
        "fields": {
            "one_sided": one_sided,
            "lock_after_first_capture": lock_after_first_capture,
            "respawn_on_capture": respawn_on_capture,
            "capture_time": capture_time,
            "sudden_death_time": sudden_death_time,
        },
    }
