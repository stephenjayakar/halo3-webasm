"""Decode Halo 3 Juggernaut (engine_type 7) game variants from MCC BLF files.

Reference sources:
- source/game/game_engine_juggernaut_traits.cpp::c_game_engine_juggernaut_variant::decode
- source/game/game_engine_juggernaut_variant.h::c_game_engine_juggernaut_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
"""

from swat import _clamp_limited, _clamp_signed, _decode_player_traits


def decode(bs) -> dict:
    """Decode Juggernaut variant fields starting immediately after team_scoring_method."""
    allied_against_juggernaut = bs.read_bool()
    respawn_on_lone_juggernaut = bs.read_bool()
    destination_zones_enabled = bs.read_bool()

    score_raw = bs.read_u(9)
    score_to_win = score_raw if 0 <= score_raw <= 500 else 15

    initial_juggernaut = _clamp_limited(bs.read_u(2), 2, 0)
    next_juggernaut = _clamp_limited(bs.read_u(2), 3, 0)
    zone_movement = _clamp_limited(bs.read_u(4), 10, 0)
    zone_order = _clamp_limited(bs.read_u(1), 1, 1)

    kill_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    juggernaut_kill_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    kill_as_juggernaut_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    destination_arrival_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    suicide_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    betrayal_points = _clamp_signed(bs.read_s(5), -10, 10, 1)

    juggernaut_delay = _clamp_limited(bs.read_u(4), 10, 0)
    juggernaut_traits = _decode_player_traits(bs)

    flags = (
        (1 if allied_against_juggernaut else 0)
        | ((1 if respawn_on_lone_juggernaut else 0) << 1)
        | ((1 if destination_zones_enabled else 0) << 2)
    )

    options = [
        flags,
        score_to_win,
        initial_juggernaut,
        next_juggernaut,
        zone_movement,
        zone_order,
        kill_points,
        juggernaut_kill_points,
        kill_as_juggernaut_points,
        destination_arrival_points,
        suicide_points,
        betrayal_points,
        juggernaut_delay,
    ]

    return {
        "options": options,
        "traits": [juggernaut_traits],
        "score_to_win": score_to_win,
        "sudden_death": 0,
        "symmetric": False,
        "fields": {
            "allied_against_juggernaut": allied_against_juggernaut,
            "respawn_on_lone_juggernaut": respawn_on_lone_juggernaut,
            "destination_zones_enabled": destination_zones_enabled,
            "score_to_win": score_to_win,
            "initial_juggernaut": initial_juggernaut,
            "next_juggernaut": next_juggernaut,
            "zone_movement": zone_movement,
            "zone_order": zone_order,
            "kill_points": kill_points,
            "juggernaut_kill_points": juggernaut_kill_points,
            "kill_as_juggernaut_points": kill_as_juggernaut_points,
            "destination_arrival_points": destination_arrival_points,
            "suicide_points": suicide_points,
            "betrayal_points": betrayal_points,
            "juggernaut_delay": juggernaut_delay,
        },
    }
