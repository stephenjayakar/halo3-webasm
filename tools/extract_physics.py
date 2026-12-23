"""Package local physics models and the WebAssembly Havok runtime."""
import json
import math
import mmap
import shutil
import struct
from functools import lru_cache
from itertools import chain, product

import numpy as np
from blam import BASE, Tag
from catalog import EQUIPMENT, GRENADES, weapon_models
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC, PROJECT, atomic_write

PROCESSED_MAPS = ("guardian.map", "riverworld.map", "shrine.map", "sandbox.map")


def hull(model, index):
    """Havok stores four XYZ points per transposed vector, including w."""
    shapes = model["polyhedra"]
    start = sum(p["four vectors size"] for p in shapes[:index])
    vertices = []
    for row in model["polyhedron four vectors"][start:start+shapes[index]["four vectors size"]]:
        vertices.extend(zip(*[
            (*row[f"four vectors {d}"], row[f"havok w four vectors {d}"])
            for d in "xyz"
        ], strict=True))
    return vertices[:shapes[index]["num vertices"]]


def angle_range(lo, hi):
    return sorted([math.radians(lo), math.radians(hi)])


def joint_motors(model, edge, hinge):
    table = model.get("position motors", [])
    if hinge:
        refs = [row["motor"] for row in edge.get("limited hinge motors", [])]
        slots = ("hinge",)
    else:
        rows = edge.get("ragdoll motors", [])
        refs = [rows[0][k] for k in ("twist motor", "cone motor", "plane motor")] if rows else []
        slots = ("twist", "cone", "plane")
    motors = {}
    for slot, ref in zip(slots, refs):
        if ref["motor type"] == 2 and 0 <= ref["index"] < len(table):
            m = table[ref["index"]]
            motors[slot] = {
                "name": m["name"],
                "max_force": m["maximum force"],
                "min_force": m["minimum force"],
                "tau": m["tau"],
                "damping": m["damping"],
            }
    return motors


def joint(model, entry):
    # physics/havok_component.cpp, calculate_constraint_transforms and
    # c_havok_component::create_constraint; third_party/havok/hkconstraintsolver/
    # hkBuildJacobianFromAtoms.cpp (build_from_ang_limit_atom,
    # build_jacobian_from_cone_limit, phys_constraint_util_relative_angle).
    # Halo 3's Havok measures relative angle as -theta_child_in_parent, so
    # create_constraint negates hinge and plane limits before passing them to
    # legacy Havok. @babylonjs/havok 6-DOF HP_Constraint measures
    # +theta_child_in_parent, so hinge and plane use unnegated tag limits while
    # twist negates [min_twist, max_twist].
    c = entry["constraint bodies"]
    edge = model["node edges"][c["edge index"]]["constraints"][0]
    hinge = "limit min angle" in entry
    friction = edge["friction"] or entry["limit friction" if hinge else "max friciton torque"]
    if hinge:
        limits = [[0, 0], [0, 0], angle_range(entry["limit min angle"], entry["limit max angle"])]
    else:
        cone = max(entry["min cone"], entry["max cone"])
        limits = [
            angle_range(-entry["max twist"], -entry["min twist"]),
            angle_range(-cone, cone),
            angle_range(entry["min plane"], entry["max plane"]),
        ]
    return {
        "kind": "hinge" if hinge else "ragdoll",
        "nodes": [c["node a"], c["node b"]],
        "frames": [[c[f"{side} {attr}"] for attr in ("position", "forward", "left")] for side in "ab"],
        "limits": limits, "friction": max(friction, 0.01),
        "motors": joint_motors(model, edge, hinge),
    }


def quaternion(axes):
    # K matrix for a proper orthogonal basis, components in XYZW order.
    x, y, z = axes
    k = np.empty((4, 4))
    k[:3, :3] = axes + axes.T - np.eye(3) * np.trace(axes)
    k[3, :3] = k[:3, 3] = [z[1] - y[2], x[2] - z[0], y[0] - x[1]]
    k[3, 3] = np.trace(axes)
    return np.linalg.eigh(k)[1][:, -1].tolist()


def inertia(model, base):
    # HP_Body_SetMassProperties takes principal moments per unit mass and
    # a quaternion instead of the original symmetric 3x3 tensor.
    d = model["mass distributions"][base["mass distribution index"]]
    moments, axes = np.linalg.eigh([d[f"inertia tensor {k}"] for k in "ijk"])
    if np.linalg.det(axes) < 0:
        axes[:, 2] *= -1
    return [d["center of mass"], base["mass"], moments.tolist(), quaternion(axes)]


def inertia_from_tensor(center, mass, local_tensor):
    assert mass > 0 and np.allclose(local_tensor, local_tensor.T, atol=1e-6), (mass, local_tensor)
    moments, axes = np.linalg.eigh(local_tensor)
    assert moments.min() > 0, (mass, moments)
    if np.linalg.det(axes) < 0:
        axes[:, 2] *= -1
    return [np.asarray(center, dtype=float).tolist(), float(mass), moments.tolist(), quaternion(axes)]


def body_signatures(model):
    # physics/physics_model_types.h, s_physics_model_rigid_body (192-byte
    # 64-bit MCC cache record). Include flags to disambiguate identical-hull
    # deployed variants (e.g. regenerator_equipment flags=0 vs deployed flags=64).
    return tuple((
        struct.pack("<3h", r["node"], r["region"], r["permutattion"]),
        struct.pack("<4f", *r["bouding sphere offset"], r["bounding sphere radius"]),
        struct.pack("<Hh", r["flags"], r["motion type"]),
        struct.pack("<2h", r["shape reference"]["shape type"], r["shape reference"]["shape"]),
    ) for r in model["rigid bodies"])


@lru_cache(None)
def processed_bodies(signatures):
    stride = 192
    first = signatures[0][1]
    for map_name in PROCESSED_MAPS:
        path = MCC / "halo3/maps" / map_name
        if not path.is_file():
            continue
        matches = set()
        with path.open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
            at = level.find(first)
            while at != -1:
                base = at - 8
                at = level.find(first, at + 1)
                if base < 0 or base + stride * len(signatures) > len(level):
                    continue
                result = []
                for index, (ids, bounds, flags_motion, shape) in enumerate(signatures):
                    off = base + stride * index
                    if (level[off:off+6] != ids or level[off+8:off+24] != bounds
                            or level[off+24:off+28] != flags_motion or level[off+88:off+92] != shape):
                        break
                    linear, angular = struct.unpack_from("<2f", level, off + 36)
                    mass, *data = struct.unpack_from("<f12x3f4x3f4x3f4x3f", level, off + 96)
                    if mass <= 0 or not np.isfinite([mass, linear, angular, *data]).all():
                        break
                    size, = struct.unpack_from("<h", level, off + 30)
                    result.append((mass, tuple(data[:3]), tuple(data[3:]), linear, angular, size))
                else:
                    matches.add(tuple(result))
        if len(matches) > 1:
            raise ValueError(f"Conflicting processed rigid bodies in {map_name}")
        if matches:
            return next(iter(matches))
    return None


def material_properties():
    # TAG material inheritance: inherit density, friction, and restitution
    # independently up the parent chain (verified against processed primitives
    # in guardian.map and shrine.map).
    materials = Tag(BASE / "globals/globals.globals").parse()["materials"]
    by_name = {m["name"]: m for m in materials}
    result = {}
    for row in materials:
        name = row["name"]
        props = dict(row["physics properties"])
        for field in ("density", "friction", "restitution"):
            cur = row
            seen = set()
            while not cur["physics properties"][field] and cur["parent name"]:
                if cur["name"] in seen:
                    raise ValueError("Cyclic material " + name)
                seen.add(cur["name"])
                cur = by_name[cur["parent name"]]
            props[field] = cur["physics properties"][field]
        result[name] = props
    return result


def child_shapes(model, ref):
    # physics/havok_component.cpp, build_rigid_bodies. Retain lists rather
    # than taking one convex hull over empty space between their parts.
    kind, i = ref["shape type"], ref["shape"]
    if kind == 15:
        kind, i = 14, model["mopps"][i]["list"]
    if kind == 14:
        start = sum(row["child shapes size"] for row in model["lists"][:i])
        end = start + model["lists"][i]["child shapes size"]
        for row in model["list shapes"][start:end]:
            yield from child_shapes(model, row["shape reference"])
        return
    if kind == 0:
        s = model["spheres"][i]
        geom = {"sphere": [s["translate shape"]["translation"], s["sphere shape"]["radius"]]}
    elif kind == 1:
        s = model["pills"][i]
        geom = {"pill": [s["bottom"], s["top"], s["capsule shape"]["radius"]]}
    elif kind == 2:
        s = model["boxes"][i]
        transform = s["convex transform shape"]
        axes = np.array([transform["rotation " + k] for k in "ijk"])
        corners = np.array(list(product([-1, 1], repeat=3))) * s["half extents"]
        points = corners @ axes + transform["translation"]
        geom = {"vertices": points.ravel().tolist(),
                "radius": transform["convex"]["radius"]}
    elif kind == 4:
        s = model["polyhedra"][i]
        geom = {"vertices": list(chain.from_iterable(hull(model, i))),
                "radius": s["polyhedron shape"]["radius"]}
    else:
        raise ValueError(f"Unsupported shape type {kind}, index {i}")
    yield s["base"], geom


def compound_body(model, body, materials):
    pieces = []
    distributions = []
    for base, geom in child_shapes(model, body["shape reference"]):
        mat = model["materials"][base["material"]]
        name = mat["global material name"] or mat["name"]
        props = materials.get(name, materials["default_material"])
        volume = base["volume "]
        mass = base["mass"] or volume * props["density"] * (base["relative mass scale"] or 1)
        # Tool cache postprocess populates primitive friction/restitution from
        # the resolved global material, overriding stale editing-tag values.
        geom["friction"] = props["friction"]
        geom["restitution"] = props["restitution"]
        dist = model["mass distributions"][base["mass distribution index"]]
        tensor = np.array([dist[f"inertia tensor {k}"] for k in "ijk"])
        distributions.append((mass, np.array(dist["center of mass"]), tensor))
        pieces.append(geom)
    # Parallel-axis theorem in the authored shape coordinate system.
    total = sum(m for m, _, _ in distributions)
    center = sum(p*m for m, p, _ in distributions) / total
    tensor = np.zeros((3, 3))
    for m, p, t in distributions:
        r = p - center
        tensor += (t + np.eye(3) * (r @ r) - np.outer(r, r)) * (m / total)
    moments, axes = np.linalg.eigh(tensor)
    if np.linalg.det(axes) < 0:
        axes[:, 2] *= -1
    mass = body["mass"] or model["mass"] or total
    assert mass > 0 and moments.min() > 0, (pieces, mass, moments)
    return {
        "shapes": pieces, "radius": body["bounding sphere radius"],
        "angular": body["angular damping"], "linear": body["linear damping"],
        "inertia": [center.tolist(), mass, moments.tolist(), quaternion(axes)],
    }


def impact_proxy(shape):
    # The simulation's sweep accepts a finite capsule. Use the extents
    # of the actual material along the longest principal axis. Havok still
    # steps and resolves all the original convex children.
    if "sphere" in shape:
        p, r = shape["sphere"]
        return [p, p, r]
    if "pill" in shape:
        return shape["pill"]
    points = np.reshape(shape["vertices"], (-1, 3))
    _, _, axes = np.linalg.svd(points - points.mean(axis=0), full_matrices=False)
    extent = points @ axes.T
    mid = 0.5 * (extent.max(axis=0) + extent.min(axis=0))
    half = 0.5 * np.ptp(extent, axis=0)
    radius = max(half[1:])
    offset = max(0, half[0] - radius) * axes[0]
    center = mid @ axes
    return [(center - offset).tolist(), (center + offset).tolist(), float(radius) + shape.get("radius", 0)]


def node_bind_transform(render_model, node_name):
    # physics/havok_component.cpp::calculate_object_transform multiplies a
    # single-body node transform by node->default_inverse_matrix to recover the
    # object transform. Conjugating shapes, COM, and inertia by the node's bind
    # transform places the body directly in object/model space.
    nodes = render_model["nodes"]
    index = next(i for i, n in enumerate(nodes) if n["name"] == node_name)

    def walk(i):
        if i < 0:
            return np.eye(4)
        node = nodes[i]
        local = np.eye(4)
        local[:3, :3] = quat_to_mat3(node["default rotation"])
        local[:3, 3] = node["default translation"]
        return walk(node["parent node"]) @ local

    xf = walk(index)
    n = nodes[index]
    inv_raw = np.r_[
        n["inverse forward"], n["inverse left"], n["inverse up"],
        n["inverse position"], n["inverse scale"],
    ]
    inv = np.eye(4)
    inv[:3, :] = inv_raw[1:].reshape(4, 3).T
    assert np.max(np.abs(inv @ xf - np.eye(4))) < 1e-4, (node_name, inv @ xf)
    return xf[:3, :3], xf[:3, 3]


def transform_shapes(shapes, rot, pos):
    def point(p):
        return (rot @ p + pos).tolist()

    for s in shapes:
        if "pill" in s:
            a, b, r = s["pill"]
            s["pill"] = [point(a), point(b), r]
        elif "sphere" in s:
            a, r = s["sphere"]
            s["sphere"] = [point(a), r]
        else:
            vertices = np.reshape(s["vertices"], (-1, 3))
            s["vertices"] = (vertices @ rot.T + pos).ravel().tolist()


def pickups():
    manifest = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]
    sandbox = json.loads((ASSETS / "sandbox_data.json").read_bytes())
    materials = material_properties()
    rows = list(weapon_models())
    held = {**sandbox["weapons"], **sandbox["objective_weapons"]}
    items = {key:Tag(BASE / data["source"]).parse() for key,data in held.items()}
    for key in GRENADES + EQUIPMENT:
        path = (sandbox["grenades"][key]["equipment"] + ".equipment"
                if key in GRENADES else sandbox["equipment"][key]["source"])
        equipment = Tag(BASE / path).parse()
        obj = equipment["item"]["object"]
        model = Tag(BASE / (obj["model"]["path"] + ".model")).parse()
        pick = key + "_equipment"
        name = pick if pick in manifest else key
        items[name] = equipment
        rows.append((name, obj, model))
    result = {}
    for key, obj, model in rows:
        physics = Tag(BASE / (model["physics_model"]["path"] + ".physics_model")).parse()
        body, = physics["rigid bodies"]
        if body["motion type"] == 5:  # keyframed powerups
            continue
        part = compound_body(physics, body, materials)
        processed = processed_bodies(body_signatures(physics))
        assert processed and len(processed) == 1, key
        mass, center, tensor_flat, linear, angular, size = processed[0]
        part["body_size"] = size
        part["object_type"] = 2 if key in held else 3
        local = np.reshape(tensor_flat, (3, 3)) / mass
        center = np.array(center, dtype=float)
        if body["node"] >= 0:
            rm = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
            rot, pos = node_bind_transform(rm, physics["nodes"][body["node"]]["name"])
            center = rot @ center + pos
            local = rot @ local @ rot.T
            transform_shapes(part["shapes"], rot, pos)
        part["inertia"] = inertia_from_tensor(center, mass, local)
        part["linear"] = float(linear)
        part["angular"] = float(angular)
        part["processed_inertia"] = True
        children = [impact_proxy(s) for s in part["shapes"]]
        part["proxy"] = max(children, key=lambda p: math.dist(p[0], p[1]) + 2 * p[2])
        # havok_utilities.cpp::havok_get_object_collision_group, item
        # flags come from s_item_definition, not its embedded object.
        data = items[key]
        if key == "flag":
            part["cloth"] = True
        item = data["item"]
        part["layer"] = 8 if key not in held and data["flags"] & 2 else 6 | ((item["flags"] >> 3) & 1)
        part["scale"] = obj["acceleration scale"]
        result[manifest[key]["mesh"]] = part
    return result


def relaxation_poses():
    # biped_dead_motor_program.cpp::biped_relaxation_pose_set requests the
    # relaxation_poses animation. Keep original joint-space quaternions here.
    from extract_animations import BONES, GRAPH, Graph, decode, resource
    graph = Graph(GRAPH)
    clip, = (row for row in graph.graph["definitions"]["animations"] if row["name"] == "relaxation_poses")
    default = np.array([n["default rotation"] for n in graph.defaults[:BONES]], dtype=np.float32)
    frames = np.repeat(default[None], clip["frame count"], axis=0)
    for masks, (quats, _, _) in decode(resource(graph.tag, graph.graph, clip)):
        indices = [i for i in range(BONES) if masks[0] & (1 << i)]
        frames[:, indices] = quats[:len(indices)].transpose(1, 0, 2)
    assert np.allclose(np.linalg.norm(frames, axis=2), 1., atol=0.0002)
    return {"frame_count": len(frames), "default_rotations": default.tolist(), "frames": frames.tolist()}


def ragdoll():
    model = Tag(BASE / "objects/characters/masterchief/masterchief.physics_model").parse()
    materials = material_properties()
    processed = processed_bodies(body_signatures(model))
    assert processed and len(processed) == len(model["rigid bodies"])
    bodies = []
    for index_rb, body in enumerate(model["rigid bodies"]):
        ref = body["shape reference"]
        index = ref["shape"]
        if ref["shape type"] == 1:
            shape = model["pills"][index]
            geom = {"pill": [shape["bottom"], shape["top"], shape["capsule shape"]["radius"]]}
        else:
            assert ref["shape type"] == 4
            shape = model["polyhedra"][index]
            geom = {
                "vertices": list(chain.from_iterable(hull(model, index))),
                "radius": shape["polyhedron shape"]["radius"],
            }
        base = shape["base"]
        mat = model["materials"][base["material"]]
        mat_name = mat["global material name"] or mat["name"]
        props = materials.get(mat_name, materials["default_material"])
        mass, center, tensor_flat, linear, angular, _ = processed[index_rb]
        local = np.reshape(tensor_flat, (3, 3)) / mass
        bodies.append(dict(
            node=body["node"], volume=base["volume "], body_size=max(p[5] for p in processed),
            inertia=inertia_from_tensor(center, mass, local),
            processed_inertia=True,
            angular=float(angular), linear=float(linear),
            material=mat_name, friction=props["friction"], restitution=props["restitution"],
            **geom,
        ))
    joints = [joint(model, row) for row in model["ragdoll constraints"] + model["limited hinge constraints"]]
    assert len(joints) == len(bodies) - 1 == 9
    assert {i for j in joints for i in j["nodes"]} == {b["node"] for b in bodies}
    return {"bodies": bodies, "joints": joints}


if __name__ == "__main__":
    runtime = PROJECT / "node_modules/@babylonjs/havok"
    if not runtime.is_dir():
        raise RuntimeError("Run npm ci --ignore-scripts before building the local packs")
    folder = ASSETS / "havok"
    folder.mkdir(exist_ok=True)
    for filename in ("HavokPhysics_es.js", "HavokPhysics.wasm"):
        shutil.copyfile(runtime / "lib/esm" / filename, folder / filename)
    shutil.copyfile(runtime / "LICENSE", folder / "LICENSE")
    data = ragdoll()
    data["relaxation_poses"] = relaxation_poses()
    data["pickups"] = pickups()
    print("physics", len(data["pickups"]), "loose item types")
    atomic_write(ASSETS / "ragdoll.json", json.dumps(data, separators=(",", ":"), allow_nan=False).encode())
    print("physics", len(data["bodies"]), "bodies", len(data["joints"]), "joints")
