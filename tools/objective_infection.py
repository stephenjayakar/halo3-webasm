"""Decode Halo 3 Infection game variants (engine_type 10) from MCC BLF files.

Reference source:
- source/game/game_engine_infection_traits.cpp::c_game_engine_infection_variant::decode
- source/game/game_engine_infection.cpp::c_infection_engine::apply_game_engine_traits_for_player
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
"""

from swat import _clamp_limited, _clamp_signed, _decode_player_traits


def decode(bs) -> dict:
    """Decode Infection variant payload positioned after team_scoring_method."""
    respawn_on_haven_move = 1 if bs.read_bool() else 0
    safe_havens = _clamp_limited(bs.read_u(2), 2, 0)
    next_zombie = _clamp_limited(bs.read_u(2), 3, 0)
    initial_zombie_count = _clamp_limited(bs.read_u(5), 16, 2)
    safe_haven_movement_time = _clamp_limited(bs.read_u(7), 120, 30)

    zombie_kill_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    infection_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    safe_haven_arrival_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    suicide_points = _clamp_signed(bs.read_s(5), -10, 10, -1)
    betrayal_points = _clamp_signed(bs.read_s(5), -10, 10, -1)
    last_man_bonus_points = _clamp_signed(bs.read_s(5), -10, 10, 0)

    zombie_traits = _decode_player_traits(bs)
    first_zombie_traits = _decode_player_traits(bs)
    safe_haven_defender_traits = _decode_player_traits(bs)
    last_human_traits = _decode_player_traits(bs)

    # Trait merge order matching c_infection_engine::apply_game_engine_traits_for_player:
    # - zombie: m_traits (bit 0), then m_first_zombie_traits (bit 1) if starting zombie
    # - human:  m_last_human_traits (bit 2) if last human, then m_safe_haven_defender_traits (bit 3) if in haven
    return {
        "options": [
            respawn_on_haven_move,
            safe_havens,
            next_zombie,
            initial_zombie_count,
            safe_haven_movement_time,
            zombie_kill_points,
            infection_points,
            safe_haven_arrival_points,
            suicide_points,
            betrayal_points,
            last_man_bonus_points,
        ],
        "traits": [
            zombie_traits,
            first_zombie_traits,
            last_human_traits,
            safe_haven_defender_traits,
        ],
        "score_to_win": 0,
        "sudden_death": 0,
        "symmetric": False,
        "fields": {
            "respawn_on_haven_move": bool(respawn_on_haven_move),
            "safe_havens": safe_havens,
            "next_zombie": next_zombie,
            "initial_zombie_count": initial_zombie_count,
            "safe_haven_movement_time": safe_haven_movement_time,
            "zombie_kill_points": zombie_kill_points,
            "infection_points": infection_points,
            "safe_haven_arrival_points": safe_haven_arrival_points,
            "suicide_points": suicide_points,
            "betrayal_points": betrayal_points,
            "last_man_bonus_points": last_man_bonus_points,
        },
    }
