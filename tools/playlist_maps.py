"""Supply the installed SWAT map variant alongside its own scenario only.

The game reads object placements and properties in playlist_map.cpp.in.
Here we only locate each BLF chunk and bind MCC palette slots to tag ids.
"""
import struct
from functools import lru_cache

from base_maps import MAPS
from blam import BASE, Tag
from stage import MCC
from tags import stem

# MCC filenames differ from both scenario names and the browser map keys.
SWAT = {
    "construct": "construct", "epitaph": "epitaph", "guardian": "guardian",
    "high_ground": "ground", "isolation": "isolation", "narrows": "narrows",
    "snowbound": "snowbound", "the_pit": "pit",
}


def payload(file):
    data = file.read_bytes()
    assert data[:4] == b"_blf", file
    at = 0
    while at + 12 <= len(data):
        kind, size = struct.unpack_from(">4sI", data, at)
        assert 12 <= size <= len(data) - at
        if kind == b"mvar":
            return data[at + 12:at + size]
        at += size
    raise ValueError(f"{file}: no mvar")


@lru_cache(maxsize=11)
def swat(level):
    key = SWAT.get(level)
    if not key:
        return None
    file = MCC / "halo3/hopper_map_variants" / f"swat_{key}_012.mvar"
    scenario = MAPS[level].scenario
    data = Tag(BASE / f"levels/multi/{scenario}/{scenario}.scenario").parse()
    palette = []
    for group in ("vehicle", "weapon", "equipment"):
        rows = data[f"mv {group} palette"]
        palette.append([stem(row["name"]["path"]).removesuffix("_equipment")
                        if row["name"] else "" for row in rows])
    return {"id": MAPS[level].id, "data": list(payload(file)), "palette": palette}
