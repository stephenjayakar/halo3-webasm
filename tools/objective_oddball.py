"""Decode Halo 3 Oddball (engine_type 3) game variants from MCC BLF files.

Reference sources:
- source/game/game_engine_ctf_traits.cpp::c_game_engine_oddball_variant::decode
- source/game/game_engine_oddball_variant.h::c_game_engine_oddball_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
- source/game/game_options.cpp::c_game_engine_oddball_variant::get_score_to_win_round
"""

from swat import _clamp_limited, _clamp_signed, _decode_player_traits

ENGINE_TYPE = 3

SHIPPED_FILES = (
    "oddball-0_010.bin",
    "oddball-1_010.bin",
    "oddball-2_010.bin",
    "oddball-3_010.bin",
    "oddball-4_010.bin",
)


def decode(bs) -> dict:
    """Decode Oddball variant payload starting right after team_scoring_method."""
    auto_ball_pickup = bs.read_bool()
    ball_effect_enabled = bs.read_bool()
    score_to_win = _clamp_signed(bs.read_s(11), -1, 1000, 200)
    carrying_points = _clamp_signed(bs.read_s(5), -10, 10, 1)
    kill_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    ball_kill_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    carrier_kill_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    ball_count_raw = bs.read_u(2)
    ball_count = ball_count_raw if 1 <= ball_count_raw <= 3 else 1
    ball_spawn_delay = _clamp_limited(bs.read_u(7), 120, 5)
    ball_inactive_respawn_delay = _clamp_limited(bs.read_u(7), 120, 30)
    carrier_traits = _decode_player_traits(bs)

    return {
        "options": [
            int(auto_ball_pickup),
            int(ball_effect_enabled),
            score_to_win,
            carrying_points,
            kill_points,
            ball_kill_points,
            carrier_kill_points,
            ball_count,
            ball_spawn_delay,
            ball_inactive_respawn_delay,
        ],
        "traits": [carrier_traits],
        "score_to_win": max(0, score_to_win),
        "sudden_death": 0,
        "symmetric": True,
        "fields": {
            "auto_ball_pickup": auto_ball_pickup,
            "ball_effect_enabled": ball_effect_enabled,
            "score_to_win": score_to_win,
            "carrying_points": carrying_points,
            "kill_points": kill_points,
            "ball_kill_points": ball_kill_points,
            "carrier_kill_points": carrier_kill_points,
            "ball_count": ball_count,
            "ball_spawn_delay": ball_spawn_delay,
            "ball_inactive_respawn_delay": ball_inactive_respawn_delay,
            "carrier_traits": carrier_traits,
        },
    }
