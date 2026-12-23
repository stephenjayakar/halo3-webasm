"""Tool-processed prt3 render data shared by all map packs.

The editing-kit default sequence block is often empty for hand-authored
plates. Only Tool's finished cache has the sprite aspect, center, signed
frame rectangles and shader feature mask used by the particle vertex shader.
"""
import math
import struct

from base_maps import MAPS
from stage import MCC
from verify_contacts import MCCMap


def read_sprite(cache, path):
    # particle_definitions.h (0x194-byte c_particle_definition) and
    # particle_render_hlsl.hlsl_include, s_sprite_frame_list.
    start = cache.tag_offset("prt3", path)
    flags, anim, style = struct.unpack_from("<3H", cache.data, start + 0x10)
    angle, cutoff = struct.unpack_from("<2f", cache.data, start + 0x28)
    n, corners = cache.block(start + 0x17c)
    count, data = cache.block(start + 0x188)
    assert n == 1 and count >= 2, (path, n, count)
    assert struct.unpack_from("<f", cache.data, data)[0] == count - 1
    corner = struct.unpack_from("<4f", cache.data, corners)
    frames = [struct.unpack_from("<4f", cache.data, data + 16 * i) for i in range(1, count)]
    assert all(math.isfinite(x) for rect in [corner, *frames] for x in rect)
    return {
        "appearance_flags": flags,
        "animation_flags": anim,
        "billboard": style,
        "corner": corner,
        "frames": frames,
        "angle": [angle, cutoff],
    }


def read_sprites(paths):
    result = {}
    missing = set(paths)
    for map_id in dict.fromkeys(["guardian", "riverworld", *(m.scenario for m in MAPS.values())]):
        cache = MCCMap(MCC / f"halo3/maps/{map_id}.map")
        for path in sorted(missing):
            if ("prt3", path) in cache.by_key:
                result[path] = read_sprite(cache, path)
                missing.remove(path)
        del cache
        if not missing:
            break
    if missing:
        raise ValueError(f"no processed prt3 on the installed maps for {sorted(missing)}")
    return result


def scalar(params, name):
    p = params.get(name)
    if not p:
        return 0.0
    for anim in p["animated parameters"]:
        if anim["type"] == 0:
            fn = anim["function"]["data"]
            # A scalar constant, c_function_definition::_type_constant.
            assert fn[0] == 1 and not anim["input name"], (name, anim)
            return struct.unpack_from("<f", fn, 4)[0]
    return p["real"]


def shader_parameters(params):
    return {
        "depth_range": scalar(params, "depth_fade_range"),
        "uv_scales": [scalar(params, "starting_uv_scale"), scalar(params, "ending_uv_scale")],
        "address": [(params.get(k) or {}).get("bitmap address mode", 0) for k in ("base_map", "alpha_map")],
    }


def read_lod_tables(paths):
    """Resolve finished .effe record(s) by effect, event and prt3 identity.

    Tool fills the editable LOD and reciprocal fields, so the zeroes on
    disk cannot be used as the distance at which to cull the whole system.
    """
    tables = {}
    pending = set(paths)
    for scenario in dict.fromkeys(["guardian", "riverworld", *(v.scenario for v in MAPS.values())]):
        cache = MCCMap(MCC / f"halo3/maps/{scenario}.map")
        names = {i: path for (root, path), i in cache.by_key.items() if root == "prt3"}
        for path in sorted(pending):
            if ("effe", path) not in cache.by_key:
                continue
            # effect_definitions.h, effect_event_definitions.h and
            # particle_system_definitions.h. A console index includes salt.
            count, start = cache.block(cache.tag_offset("effe", path) + 0x2c)
            table = tables[path] = {}
            for n in range(count):
                nsys, systems = cache.block(start + 68 * n + 56)
                for k in range(nsys):
                    base = systems + 92 * k
                    particle = names.get(struct.unpack_from("<H", cache.data, base + 16)[0])
                    if not particle:
                        continue
                    flags = struct.unpack_from("<H", cache.data, base + 0x22)[0]
                    fades = struct.unpack_from("<6f", cache.data, base + 0x34)
                    assert all(math.isfinite(x) for x in fades), (path, n, k, fades)
                    table[n, k, particle] = (flags, fades)
            pending.remove(path)
        del cache
        if not pending:
            break
    assert not pending, sorted(pending)
    return tables


def system_lod(table, event, system, ps):
    particle = ps["particle"]["path"].lower()
    entry = table.get((event, system, particle))
    if not entry:
        # Several H3EK revisions reorder or omit individual systems.
        other = {v for (_, _, p), v in table.items() if p == particle}
        if len(other) == 1:
            entry = next(iter(other))
    if entry:
        return entry
    # Kit-only rows have no equivalent system in this cache. Use their own
    # distances and Tool's zero-field defaults (verified against 1078 rows).
    near = ps["LOD in distance"]
    near_range = ps["LOD feather in delta"] or 1.0
    far = ps["LOD out distance"] or 20.0
    far_range = ps["LOD feather out delta"] or 5.0
    return ps["flags"], (near, near_range, 1.0 / near_range, far, far_range, 1.0 / far_range)
