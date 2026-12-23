"""Pack phmo force volumes and Tool's resolved object-size filters.

The editor stores zeros for default rigid-body sizes. The shipping map has
the values read by havok_component.cpp::entity_belongs_in_phantom. The
Havok shape's convex radius is separate from its inner half extents.
"""
import itertools
import struct

import numpy as np
from blam import BASE, Tag
from stage import MCC


def shipping_map(scenario):
    from verify_contacts import MCCMap
    return MCCMap(MCC / "halo3/maps" / (scenario + ".map"))


def runtime_types(cache, path, physics):
    # physics_model_definition_types.h s_physics_model_definition
    # and s_physics_model_phantom_type. Check offsets and order against
    # all of the independently extracted H3EK force parameters.
    block = cache.tag_offset("phmo", path.replace("/", "\\")) + 0x34
    count, rows = cache.block(block)
    phantom_types = physics["phantom types"]
    assert count == len(phantom_types)
    for i, tag in enumerate(phantom_types):
        flags, lower, upper, *coefficients = struct.unpack_from(
            "<Ibb18x8f28x3f", cache.data, rows + i * 0x68)
        keys = [
            "hookes law e", "linear dead radius", "center acc", "center max vel",
            "axis acc", "axis max vel", "direction acc", "direction max vel",
            "alignment hookes law e", "alignment acc", "alignment max vel"]
        # The Construct vehicle repulsor authors a negative velocity cap.
        # The cache keeps the force sign while storing a positive maximum.
        assert flags == tag["flags"]
        for key, value in zip(keys, coefficients, strict=True):
            assert value == (abs(tag[key]) if key.endswith("max vel") else tag[key]), (path, key, value, tag[key])
            tag[key] = value
        assert not (flags & (1 << 28)) and not any(coefficients[-3:]), (path, i)
        tag["minimum size"], tag["maximum size"] = lower, upper


def portable_lift(cache, model, physics):
    from tags import field_world
    runtime_types(cache, model["physics_model"]["path"], physics)
    render = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
    capsule, = physics["pills"]
    material = physics["materials"][capsule["base"]["material"]]
    phantom = physics["phantom types"][material["phantom type"]]
    marker, = [m for g in render["marker groups"] if g["name"] == phantom["marker name"]
               for m in g["markers"]]
    root = render["nodes"][0]
    assert marker["node index"] == 0 and abs(root["default rotation"][3]) == 1
    origin = np.asarray(root["default translation"])
    identity = {"object data": {"rotation": [0, 0, 0], "position": [0, 0, 0], "scale": 1}}
    # The marker matrix is relative to node zero of the deployed device.
    result = field_world(identity, capsule, marker, phantom, origin)
    return {"marker": result["marker"], "forward": result["direction"],
                "radius": capsule["capsule shape"]["radius"],
                "a": (origin + capsule["bottom"]).tolist(), "b": (origin + capsule["top"]).tolist()}


def shape_geometry(field, node_offset):
    # Recover boundary triangles of the inner convex hull so a native
    # capsule/shape query can use the same closest-feature tests as the BSP.
    # The SIMD lane following each three-vector is vertex 4 of that block.
    shape = field["shape"]
    if field["kind"] == "boxes":
        return {"radius": shape["box shape"]["radius"]}
    vertices = []
    for block in field["vectors"]:
        xyz = [[*block[f"four vectors {axis}"], block[f"havok w four vectors {axis}"]]
               for axis in "xyz"]
        vertices.extend(zip(*xyz))
    points = np.array(vertices[:shape["num vertices"]]) + node_offset
    assert len(points) == shape["num vertices"] and len(points) < 256
    # A collision plane can be a conservative simplification. In particular
    # the Epitaph and Isolation launchers have slightly warped quads. Build
    # the actual support hull from the authored float32 SIMD vertices in
    # float64, merging coplanar triples by their shared vertex indices.
    faces = {}
    eps = 64 * np.finfo(np.float64).eps * max(1.0, np.abs(points).max())
    for a, b, c in itertools.combinations(range(len(points)), 3):
        n = np.cross(points[b] - points[a], points[c] - points[a])
        length = np.linalg.norm(n)
        if length <= eps:
            continue
        n /= length
        d = (points - points[a]) @ n
        if d.max() > eps and d.min() < -eps:
            continue
        face = tuple(np.flatnonzero(np.abs(d) <= eps))
        faces[face] = -n if d.max() > eps else n
    triangles = []
    for members, n in faces.items():
        indices = np.asarray(members)
        polygon = points[indices]
        delta = polygon - np.mean(polygon, axis=0)
        axis = delta[0]
        order = np.argsort(np.arctan2(delta @ np.cross(n, axis), delta @ axis))
        face = indices[order].tolist()
        triangles.extend([face[0], a, b] for a, b in itertools.pairwise(face[1:]))
    assert len(triangles) == 2 * len(points) - 4, (shape["base"]["name"], len(triangles))
    return {"radius": shape["polyhedron shape"]["radius"],
            "vertices": points.tolist(), "triangles": triangles}
