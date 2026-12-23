"""Retail custom-game variants. These IDs are persistent room protocol values.

The ordering of .bin records follows game_engine_definitions.h. The sequence
number is local to its engine. Never assign them by filesystem iteration order.
"""
from functools import lru_cache
from importlib import import_module

import swat
from stage import MCC

STOCK = {
    "slayer": (2, ((18, "Slayer"), (19, "Team Slayer"), (20, "Rockets"),
                   (21, "Elimination"), (22, "Duel"))),
    "ctf": (1, ((10, "Multi Flag"), (23, "One Flag"), (24, "Tank Flag"),
                (25, "Attrition CTF"))),
    "oddball": (3, ((11, "Oddball"), (26, "Team Oddball"), (27, "Lowball"),
                    (28, "Ninja Ball"), (29, "Rocketball"))),
    "king": (4, ((12, "King of the Hill"), (30, "Team King"), (31, "Mosh Pit"))),
    "assault": (9, ((13, "Assault"), (32, "Neutral Assault"), (33, "One Bomb"),
                    (34, "Attrition Assault"))),
    "territories": (8, ((14, "Territories"), (35, "Land Grab"), (36, "Flag Rally"))),
    "juggernaut": (7, ((15, "Juggernaut"), (37, "Mad Dash"), (38, "Ninjanaut"))),
    "infection": (10, ((16, "Infection"), (39, "Low Ammo Infection"),
                       (40, "Alpha Zombie"), (41, "Hide and Seek"))),
    "vip": (6, ((17, "VIP"), (42, "One Sided VIP"), (43, "Escort"),
                (44, "Influential VIP"))),
}


@lru_cache(maxsize=1)
def variants():
    tables = swat._load_tag_tables()
    rows = []
    for key, (engine, group) in STOCK.items():
        decode = None if engine == 2 else import_module("objective_" + key).decode
        base = "king of the hill" if key == "king" else key
        for i, (mode, name) in enumerate(group):
            path = MCC / "halo3/game_variants" / f"{base}-{i}_010.bin"
            v = swat.decode_variant(path, tables, engine, decode)
            v["metadata"]["display_name"] = name
            rows.append({"mode": mode, "engine": key, "variant": v})
    assert sorted(r["mode"] for r in rows) == list(range(10, 45))
    return rows


def pack(out):
    out["swat"]["stock"] = variants()
