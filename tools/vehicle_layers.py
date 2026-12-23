"""Read Tool's per-primitive collision layers for the moving base.

havok_collision_filter.cpp::havok_collision_filter_try_and_get_primitive_collision
uses the signed, postprocessed group at +31. The editing kit stores an enum in
the material and leaves this byte zero. A localization phantom is a trigger,
never a solid enclosing hull.
"""

import struct

from extract_physics import child_shapes
from stage import MCC


def collision_layers(model, path):
    if not any(m.get("proxy collision group", 0) for m in model["materials"]):
        return None
    from verify_contacts import MCCMap

    cache = MCCMap(MCC / "halo3/maps/shrine.map")
    header = cache.tag_offset("phmo", path)
    result = {}
    # s_physics_model_primitive is the shared 32-byte prefix in these arrays.
    for block, kind, stride in [(3, "boxes", 0xE0), (5, "polyhedra", 0xA0)]:
        count, start = cache.block(header + 0x70 + 12 * block)
        assert count == len(model[kind])
        for idx, shape in enumerate(model[kind]):
            base = shape["base"]
            mat, phantom, layer = struct.unpack_from("<h24xbb", cache.data, start + idx * stride + 4)
            assert mat == base["material"] and -1 <= layer < 32
            if phantom >= 0:
                assert model["phantom types"][phantom]["flags"] & (1 << 24)
            result[id(base)] = (layer, phantom)
    # Keep exactly compound_body's order, including shapes stored outside
    # the root MOPP. Use the imported layer masks in both runtime hosts.
    return [[result[id(base)] for base, _ in child_shapes(model, body["shape reference"])]
            for body in model["rigid bodies"]]
