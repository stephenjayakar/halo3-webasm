"""Decode Halo 3 VIP (engine_type 6) game variants from MCC BLF files.

Reference sources:
- source/game/game_engine_vip_traits.cpp::c_game_engine_vip_variant::decode
- source/game/game_engine_vip_variant.h::c_game_engine_vip_variant
- source/game/game_options.cpp::c_game_variant::get_rules_are_symmetric
"""

from swat import _clamp_limited, _clamp_signed, _decode_player_traits


def decode(bs) -> dict:
    """Decode VIP variant fields starting immediately after team_scoring_method."""
    single_vip = bs.read_bool()
    destination_zones_enabled = bs.read_bool()
    end_round_on_vip_death = bs.read_bool()

    score_raw = bs.read_u(10)
    score_to_win = score_raw if 0 <= score_raw <= 500 else 15

    kill_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    takedown_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    kill_as_vip_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    vip_death_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    destination_arrival_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    suicide_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    vip_suicide_points = _clamp_signed(bs.read_s(5), -10, 10, 0)
    betrayal_points = _clamp_signed(bs.read_s(5), -10, 10, 0)

    vip_selection = _clamp_limited(bs.read_u(2), 3, 0)
    zone_movement = _clamp_limited(bs.read_u(4), 10, 0)
    zone_order = _clamp_limited(bs.read_u(1), 1, 1)
    influence_radius = _clamp_signed(bs.read_u(6), 0, 50, 0)

    vip_team_traits = _decode_player_traits(bs)
    vip_influence_traits = _decode_player_traits(bs)
    vip_traits = _decode_player_traits(bs)

    variant_flags = (
        (1 if single_vip else 0)
        | ((1 if destination_zones_enabled else 0) << 1)
        | ((1 if end_round_on_vip_death else 0) << 2)
    )

    options = [
        variant_flags,
        score_to_win,
        kill_points,
        takedown_points,
        kill_as_vip_points,
        vip_death_points,
        destination_arrival_points,
        suicide_points,
        vip_suicide_points,
        betrayal_points,
        vip_selection,
        zone_movement,
        zone_order,
        influence_radius,
    ]

    return {
        "options": options,
        "traits": [vip_team_traits, vip_influence_traits, vip_traits],
        "score_to_win": score_to_win,
        "sudden_death": 0,
        "symmetric": not single_vip,
        "fields": {
            "single_vip": single_vip,
            "destination_zones_enabled": destination_zones_enabled,
            "end_round_on_vip_death": end_round_on_vip_death,
            "score_to_win_round": score_to_win,
            "kill_points": kill_points,
            "takedown_points": takedown_points,
            "kill_as_vip_points": kill_as_vip_points,
            "vip_death_points": vip_death_points,
            "destination_arrival_points": destination_arrival_points,
            "suicide_points": suicide_points,
            "vip_suicide_points": vip_suicide_points,
            "betrayal_points": betrayal_points,
            "vip_selection": vip_selection,
            "zone_movement": zone_movement,
            "zone_order": zone_order,
            "influence_radius": influence_radius,
        },
    }
