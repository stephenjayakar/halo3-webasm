"""Stylized rigid models, UVs and skin data in the packed vertex order."""

import struct
from itertools import chain
from time import perf_counter

import numpy as np
from blam import BASE, Tag, compact
from catalog import EQUIPMENT, GRENADES, HANDHELD, models, sections, shader_path
from extract_vehicle_models import fk_bind_matrices
from geometry import pack, packed_mesh, render
from materials import compass_function, luminous_faces, table, write_material_inputs
from simplify import simplify
from stage import ASSETS, atomic_write

BONES = 21
FP_BONES = 37
SKINS = {
    "mp_masterchief": ("spartan_skin.bin", BONES),
    "fp_arms": ("fp_arms_skin.bin", FP_BONES),
}
COLS, TILE = 16, 256


def influences(nodes, raw, bones):
    # The tag uses global node indices. Walk the tree (finger indices alternate
    # hands by joint level), then merge influences that landed on the same hand.
    remap = list(range(len(nodes)))
    for i in range(bones, len(nodes)):
        parent = nodes[i]["parent node"]
        assert 0 <= parent < i
        remap[i] = remap[parent]
        assert remap[i] in (19, 20)
    weights = raw["weights"].astype(float)
    valid = weights > 0
    assert (weights >= 0).all() and np.allclose(weights.sum(1), 1)
    merged = np.zeros((len(raw), bones))
    rows = np.nonzero(valid)[0]
    np.add.at(merged, (rows, np.array(remap)[raw["indices"][valid]]), weights[valid])
    ids = np.argsort(-merged, axis=1, kind="stable")[:, :4]
    scaled = np.take_along_axis(merged, ids, axis=1) * 255
    # Largest remainder apportionment keeps all four byte weights summing to 255.
    whole = np.floor(scaled).astype(int)
    order = np.argsort(whole - scaled, axis=1, kind="stable")
    add = np.arange(4) < (255 - whole.sum(1))[:, None]
    whole[np.arange(len(raw))[:, None], order] += add
    assert (whole.sum(1) == 255).all()
    ids[whole == 0] = 0
    return np.column_stack([ids, whole]).astype("u1")


def inverse_bind(core):
    # The loose schema mislabels this contiguous transform. The scale is
    # FIRST, followed by three column vectors and a translation (verified by FK).
    inv = np.tile(np.eye(4, dtype="<f4"), (len(core), 1, 1))
    for i, n in enumerate(core):
        transform = np.r_[
            n["inverse forward"],
            n["inverse left"],
            n["inverse up"],
            n["inverse position"],
            n["inverse scale"],
        ]
        assert transform[0] == 1
        inv[i, :, :3] = transform[1:].reshape(4, 3)
    return inv


def write_skin(key, nodes, skin):
    filename, bones = SKINS[key]
    core = nodes[:bones]
    parents = np.array([n["parent node"] for n in core], "i1")
    positions = np.array([n["default translation"] for n in core], "<f4")
    rotations = np.array([n["default rotation"] for n in core], "<f4")
    inv = inverse_bind(core)
    atomic_write(
        ASSETS / filename,
        struct.pack("<4sHH", b"H3S1", len(skin), bones)
        + parents.tobytes()
        + bytes(-bones % 4)
        + positions.tobytes()
        + rotations.tobytes()
        + inv.tobytes()
        + skin.tobytes(),
    )


def objective_models():
    # The scenario selects these by multiplayer object type, including
    # engine filters and symmetry. Do not bake every base into the map.
    for name in ("mp_flag_base", "mp_circle", "mp_area_emitter"):
        path = BASE / "objects/multi/models" / name / (name + ".render_model")
        yield name, path, Tag(path).parse()


def main():
    ASSETS.mkdir(exist_ok=True, parents=True)
    entries = {}
    meshes = []
    pending = []
    lights = []
    paths = []
    stylized = set()
    elapsed = 0
    arm_paths = []
    weapon_parts = {}
    print(f"{'Model':23} {'Source':>7} {'Packed':>7}")
    for key, path, v in chain(models(), objective_models()):
        r = v["render geometry"]
        palette_paths = arm_paths if key == "fp_arms" else paths
        verts, faces, mats, weights = [], [], [], []
        joints = []
        fp_weapon = key in HANDHELD and path.stem.startswith("fp_")
        for i in sections(v):
            temp = r["per mesh temporary"][i]
            a, t, m = render(r["meshes"][i], temp, r["compression info"][0])
            if path.is_relative_to(BASE / "objects/multi/models"):
                node = r["meshes"][i]["rigid node index"]
                if node >= 0:
                    matrix = fk_bind_matrices(v["nodes"])[0][node]
                    a[:, :3] = a[:, :3] @ matrix[:3, :3].T + matrix[:3, 3]
                    a[:, 3:6] = a[:, 3:6] @ matrix[:3, :3].T
            if fp_weapon:
                raw = temp["raw vertices"]
                assert not r["per mesh node map"]
                rigid_node = r["meshes"][i]["rigid node index"]
                if rigid_node >= 0:
                    # Flag, bomb and skull have one rigid node. The FP flag
                    # format contains no skinned weights at all.
                    ids = np.full(t.shape, rigid_node, dtype=np.int32)
                else:
                    assert (raw["weights"][:, 0] == 1).all()
                    ids = raw["indices"][:, 0][t]
                assert (np.ptp(ids, axis=1) == 0).all() and ids.max() < len(v["nodes"])
                joints.append(ids[:, 0])
            if key in SKINS:
                assert not r["per mesh node map"]
                weights.append(
                    influences(v["nodes"], temp["raw vertices"], SKINS[key][1])
                )
            palette = {}
            for j in np.unique(m):
                shader = shader_path(v["materials"][j]["render method"])
                if shader not in palette_paths:
                    palette_paths.append(shader)
                palette[j] = palette_paths.index(shader)
            faces.append(t + sum(map(len, verts)))
            verts.append(a)
            mats.extend(palette[j] for j in m)
        a = np.concatenate(verts)
        t = np.concatenate(faces)
        assert len(t), key
        skin = np.concatenate(weights) if weights else None
        mats = np.array(mats)
        item = key.removeprefix("world_")
        rigid = item in HANDHELD + GRENADES
        if rigid or key == "fp_arms" or key.removesuffix("_equipment") in EQUIPMENT:
            stylized.update(palette_paths[i] for i in np.unique(mats))
        if rigid:
            before = len(t)
            protected = {
                i
                for i in np.unique(mats)
                if paths[i].stem
                in {
                    "compass",
                    "tens",
                    "ones",
                    "display",
                    "battle_rifle_lens",
                    "sniper_rifle_glass",
                }
            }
            start = perf_counter()
            if fp_weapon:
                protected.update(i for i in np.unique(mats) if "luminous" in paths[i].stem)
            nodes = np.concatenate(joints) if joints else None
            a, t, mats, kept = simplify(
                item, a, t, mats, protected, return_faces=True, rigid_nodes=nodes
            )
            if joints:
                # Simplification produces a triangle soup in surviving-face
                # order. All three corners of a face belong to the same node.
                weapon_parts[key] = nodes[kept].repeat(3)
            elapsed += perf_counter() - start
            print(f"{key:23} {before:7} {len(t):7}")
        pending.append((a, t, mats, skin, v["nodes"] if skin is not None else None))
        entries[key] = {
            "mesh": len(entries),
            "source": str(path.relative_to(BASE)),
            "sections": list(sections(v)),
            "triangles": len(t),
        }
        if joints:
            entries[key]["source_triangles"] = before
            entries[key]["inverse_bind"] = inverse_bind(v["nodes"]).ravel().tolist()
            entries[key]["node_names"] = [n["name"] for n in v["nodes"]]
        if item in HANDHELD:
            if key.startswith("world_"):
                entries[key]["inverse_bind"] = inverse_bind(v["nodes"]).ravel().tolist()
            groups = {g["name"]: g["markers"] for g in v["marker groups"]}
            for name in ("primary_trigger", "muzzle_flash", "secondary_trigger"):
                if groups.get(name):
                    entries[key][name] = [
                        [p["node index"], *p["translation"]] for p in groups[name]
                    ]
    print(f"QEM and creased normals: {elapsed:.2f}s")
    # Append light-only variants after the source shader list, preserving the
    # material indices and packed bytes of all unmodified meshes.
    for key, (a, t, mats, skin, nodes) in zip(entries, pending, strict=True):
        rigid = key.removeprefix("world_") in HANDHELD + GRENADES
        if rigid:
            for i in np.unique(mats):
                faces = np.flatnonzero(mats == i)
                lit = luminous_faces(paths[i], a[t[faces], 6:])
                if lit.any():
                    if paths[i] not in lights:
                        lights.append(paths[i])
                    mats[faces[lit]] = len(paths) + lights.index(paths[i])
        if key == "fp_arms":
            # The arm atlas tiles follow the legacy light variants.
            assert len(meshes) == 62 and len(a) == 2948 and len(t) == 3660
            mats += len(paths) + len(lights)
        mesh, source = packed_mesh(
            a,
            t,
            mats,
            model=True,
            skin=weapon_parts[key][:, None] if key in weapon_parts else skin,
            preserve_winding=rigid,
            preserve_order=key == "fp_arms",
        )
        if skin is not None:
            write_skin(key, nodes, skin[source])
        if key in weapon_parts:
            entries[key]["joints"] = weapon_parts[key][source].tolist()
        entries[key]["vertices"] = len(source)
        meshes.append(mesh)
    materials = table(
        paths,
        ASSETS / "models_atlas.png",
        cols=COLS,
        tile_size=TILE,
        model=True,
        stylized=stylized,
        lights=lights,
        extra=arm_paths,
    )
    digit_start = next(i for i, m in enumerate(materials) if m["name"] == "rounds_0")
    compass_start = next(i for i, m in enumerate(materials) if m["name"] == "compass_0")
    compass_path = next(p for p in paths if p.stem == "compass")
    pack(ASSETS / "models.bin", b"H3M2", meshes, [])
    compact(
        ASSETS / "models_manifest.json",
        {
            "models": entries,
            "materials": materials,
            "reflection_cubes": write_material_inputs(materials),
            "digit_start": digit_start,
            "compass_start": compass_start,
            "compass": compass_function(compass_path),
            "atlas_cols": COLS,
            "atlas_rows": (len(materials) + COLS - 1) // COLS,
            "tile_size": TILE,
        },
    )
    print(
        len(entries),
        "models",
        len(materials),
        "materials",
        sum(m["has_texture"] for m in materials),
        "textured",
    )


if __name__ == "__main__":
    main()
