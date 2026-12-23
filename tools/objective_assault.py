import swat


def decode(bs) -> dict:
    reset_bomb_on_disarm = bs.read_bool()

    game_type_raw = bs.read_u(2)
    game_type = game_type_raw if 0 <= game_type_raw < 3 else 0

    respawn_raw = bs.read_u(3)
    respawn = respawn_raw if 0 <= respawn_raw < 4 else 0

    enemy_bomb_waypoint_raw = bs.read_u(3)
    enemy_bomb_waypoint = enemy_bomb_waypoint_raw if enemy_bomb_waypoint_raw <= 3 else 1

    score_to_win_raw = bs.read_u(6)
    score_to_win = score_to_win_raw if 0 <= score_to_win_raw <= 50 else 3

    sudden_death_raw = bs.read_s(9)
    sudden_death_time = sudden_death_raw if -1 <= sudden_death_raw <= 300 else 0

    bomb_arming_raw = bs.read_u(5)
    bomb_arming_time = bomb_arming_raw if 0 <= bomb_arming_raw <= 30 else 5

    bomb_disarming_raw = bs.read_u(5)
    bomb_disarming_time = bomb_disarming_raw if 0 <= bomb_disarming_raw <= 30 else 5

    bomb_fuse_raw = bs.read_u(5)
    bomb_fuse_time = bomb_fuse_raw if 0 <= bomb_fuse_raw <= 30 else 5

    bomb_reset_raw = bs.read_u(6)
    bomb_reset_time = bomb_reset_raw if 0 <= bomb_reset_raw <= 60 else 30

    carrier_traits = swat._decode_player_traits(bs)
    arming_traits = swat._decode_player_traits(bs)

    options = [
        1 if reset_bomb_on_disarm else 0,
        game_type,
        respawn,
        enemy_bomb_waypoint,
        score_to_win,
        sudden_death_time,
        bomb_arming_time,
        bomb_disarming_time,
        bomb_fuse_time,
        bomb_reset_time,
    ]

    fields = {
        "reset_bomb_on_disarm": reset_bomb_on_disarm,
        "game_type": game_type,
        "respawn": respawn,
        "enemy_bomb_waypoint": enemy_bomb_waypoint,
        "score_to_win": score_to_win,
        "sudden_death_time": sudden_death_time,
        "bomb_arming_time": bomb_arming_time,
        "bomb_disarming_time": bomb_disarming_time,
        "bomb_fuse_time": bomb_fuse_time,
        "bomb_reset_time": bomb_reset_time,
    }

    return {
        "options": options,
        "traits": [carrier_traits, arming_traits],
        "score_to_win": score_to_win,
        "sudden_death": sudden_death_time,
        "symmetric": game_type != 1,
        "fields": fields,
    }
