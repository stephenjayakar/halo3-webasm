"""Resolve per-map Havok static-surface contact friction and restitution.

Source references (halo3-decomp-ref):
- source/physics/havok_listeners.cpp:
  c_entity_listener::calculate_contact_point_properties,
  listener_get_combined_friction / listener_get_combined_restitution (sqrt(a*b))
- source/physics/havok_utilities.cpp:
  calculate_havok_shape_properties (collision surface -> globals material
  friction/restitution; physics_model primitive -> s_character_physics_shape_properties)
- source/physics/havok_shapes.cpp:
  c_collision_surface_shape::get_global_material_type (-1 -> default_material,
  BSP/instance -> sbsp.collision_materials[i].global_material, object -> hlmt)
- source/physics/havok_component.cpp:
  havok_component_construct (crates build physics_model rigid bodies),
  c_havok_contact_point::update_contact_point_properties (surface flag 64 -> friction 0)
"""

import json
import struct
from collections import Counter, defaultdict
from functools import lru_cache

from blam import BASE, Tag
from catalog import shader_path
from extract_physics import material_properties
from stage import ASSETS, atomic_write
from tags import LEVELS

SLIP_SURFACE_FLAG = 64


def decode_h3c1_surfaces(path):
    """Return per-mesh surface words (mat | flags<<8) and transform mesh indices."""
    data = path.read_bytes()
    assert data[:4] == b"H3C1", path
    mesh_count, inst_count = struct.unpack_from("<2H", data, 4)
    offset = 8
    meshes = []
    for _ in range(mesh_count):
        nv, nt, nr = struct.unpack_from("<3H", data, offset)
        offset += 6 + 12 * nv + 6 * nt
        runs = struct.unpack_from(f"<{2 * nr}H", data, offset)
        offset += 4 * nr
        surfaces = []
        for i in range(0, 2 * nr, 2):
            surfaces.extend([runs[i + 1]] * runs[i])
        assert len(surfaces) == nt
        meshes.append(surfaces)
    transforms = []
    for _ in range(inst_count):
        (mesh_idx,) = struct.unpack_from("<H", data, offset)
        offset += 54
        transforms.append(mesh_idx)
    assert offset == len(data)
    return meshes, transforms


def resolve_pair(entry, instance, material_id, surface_flags, slip_flag=SLIP_SURFACE_FLAG):
    """Canonical O(1) lookup from H3C1 face metadata to pair index."""
    if material_id == 255:
        pair = entry["default_pair"]
    else:
        ov = entry["instance_overrides"].get(str(instance))
        if ov is not None and str(material_id) in ov:
            pair = ov[str(material_id)]
        else:
            pair = entry["slots"][material_id]
    assert pair is not None, (instance, material_id, surface_flags)
    if surface_flags & slip_flag:
        pair = entry["slip_pairs"][pair]
        assert pair is not None, (instance, material_id, surface_flags)
    return pair


def crate_placements(level):
    """Read placed scenario crates directly from the staged scenery resource."""
    name = LEVELS[level][0]
    res = Tag(BASE / f"levels/multi/{name}/resources/{name}.scenario_scenery_resource").parse()
    palette = res["crate palette"]
    return [dict(path=palette[row["type"]]["name"]["path"], **row) for row in res["crates"]]


def resolve_bsp_slot(entry, materials):
    """Resolve one sbsp.collision_materials entry to (global_material_name, provenance)."""
    rm = entry["render method"]
    if not rm:
        return "default_material", "bsp_none"
    group = rm["group"]
    tag = Tag(shader_path(rm)).parse()
    if group in {"rmsh", "rmhg", "rmcs", "rmfl"}:
        name = tag.get("material name") or "default_material"
        source = group if tag.get("material name") else f"{group}_empty"
    elif group == "rmtr":
        # calculate_havok_shape_properties reads friction/restitution from
        # sbsp.collision_materials[i].global_material before terrain UV lookup;
        # Tool populates that field from rmtr material_name_0.
        name = tag.get("material name 0") or "default_material"
        source = "rmtr" if tag.get("material name 0") else "rmtr_empty"
    else:
        raise ValueError(f"Unsupported collision_material render_method group {group!r}")
    assert name in materials, (rm["path"], name)
    return name, source


@lru_cache(maxsize=128)
def object_model(path):
    model = Tag(BASE / (path + ".model")).parse()
    pm = model.get("physics_model")
    phmo = Tag(BASE / (pm["path"] + ".physics_model")).parse() if pm else None
    return model["materials"], [m for m in phmo["materials"] if m["phantom type"] < 0] if phmo else []


def resolve_crate_material(crate_path, coll_mat_name, materials):
    """Resolve a crate H3C1 collision material to (global_material_name, provenance)."""
    slots, solid_mats = object_model(crate_path)
    if solid_mats:
        # Crates with solid physics_model rigid bodies collide in Havok via
        # phmo primitives (havok_component_construct -> build_physics_model_component).
        row = next((m for m in solid_mats if m["name"] == coll_mat_name), solid_mats[0])
        # Unmapped local phmo names compile to the default, e.g. Sandtrap's
        # marinebeacon capsule material_#0 (0.9/0.2 in shrine.map).
        name = row["global material name"] or (row["name"] if row["name"] in materials else "default_material")
        assert name in materials, (crate_path, name)
        return name, "crate_phmo"
    # Phantom-only physics_model crates (man cannons) carry solid geometry in
    # H3C1 from collision_model; resolve via hlmt model->materials.
    by_name = {m["material name"]: m for m in slots}
    row = by_name.get(coll_mat_name)
    if row is not None:
        name = row["global material name"] or row["material name"] or "default_material"
    else:
        name = coll_mat_name if coll_mat_name in materials else "default_material"
    assert name in materials, (crate_path, coll_mat_name, name)
    return name, "crate_hlmt"


def build_level(level, materials):
    name = LEVELS[level][0]
    meta = json.loads((ASSETS / f"{level}_meta.json").read_text(encoding="utf8"))
    meta_slots = meta["collision_materials"]
    bsp = Tag(BASE / f"levels/multi/{name}/{name}.scenario_structure_bsp").parse()
    bsp_cm = bsp["collision materials"]
    bsp_slot_count = len(bsp_cm)
    assert len(meta_slots) >= bsp_slot_count
    for i, row in enumerate(bsp_cm):
        expected = row["render method"]["path"] if row["render method"] else None
        assert meta_slots[i] == expected, (level, i, meta_slots[i], expected)

    meshes, transforms = decode_h3c1_surfaces(ASSETS / f"{level}_collision.bin")
    bsp_inst_count = sum(1 for o in bsp["instanced geometry instances"] if o["flags"] & 8)

    crate_instances = []
    for collider in meta["object_colliders"]:
        assert collider["instance"] == bsp_inst_count + len(crate_instances) + 1
        crate_instances.append(collider["model"])
    crate_inst_count = len(crate_instances)
    assert bsp_inst_count + crate_inst_count == len(transforms), (
        level,
        bsp_inst_count,
        crate_inst_count,
        len(transforms),
    )

    # Resolve BSP collision_materials slots 0..bsp_slot_count-1.
    slot_names = [None] * len(meta_slots)
    slot_sources = [None] * len(meta_slots)
    for i, row in enumerate(bsp_cm):
        slot_names[i], slot_sources[i] = resolve_bsp_slot(row, materials)

    # Resolve crate slots per (instance, slot) to catch any cross-crate slot collision.
    crate_slot_resolutions = defaultdict(list)
    for ci, crate_path in enumerate(crate_instances):
        inst_id = bsp_inst_count + ci + 1
        mesh_idx = transforms[bsp_inst_count + ci]
        used_slots = {s & 255 for s in meshes[mesh_idx]}
        for slot in sorted(used_slots - {255}):
            assert slot != 255 and bsp_slot_count <= slot < len(meta_slots), (level, inst_id, slot)
            cname = meta_slots[slot]
            gname, source = resolve_crate_material(crate_path, cname, materials)
            crate_slot_resolutions[slot].append((inst_id, gname, source))

    # Assign crate slot defaults and record instance_overrides if any slot differs by instance.
    instance_override_names = defaultdict(dict)
    for slot in range(bsp_slot_count, len(meta_slots)):
        cname = meta_slots[slot]
        entries = crate_slot_resolutions.get(slot)
        if not entries:
            assert cname and cname.startswith("phantom"), (level, slot, cname)
            slot_names[slot] = None
            slot_sources[slot] = "phantom"
            continue
        counts = Counter((gname, source) for _, gname, source in entries)
        (dominant_name, dominant_source), _ = counts.most_common(1)[0]
        slot_names[slot] = dominant_name
        slot_sources[slot] = dominant_source
        for inst_id, gname, _ in entries:
            if gname != dominant_name:
                instance_override_names[inst_id][slot] = gname

    def mat_pair(gname):
        p = materials[gname]
        return (float(p["friction"]), float(p["restitution"]))

    # Collect all actually-used (friction, restitution) pairs across every H3C1 face.
    used_pairs = set()
    used_slip_base_pairs = set()
    default_xy = mat_pair("default_material")

    def inspect_surfaces(inst_id, surfaces):
        for word in surfaces:
            slot = word & 255
            flags = word >> 8
            if slot == 255:
                base = default_xy
            else:
                gname = instance_override_names.get(inst_id, {}).get(slot, slot_names[slot])
                assert gname is not None, (level, inst_id, slot)
                base = mat_pair(gname)
            used_pairs.add(base)
            if flags & SLIP_SURFACE_FLAG:
                used_slip_base_pairs.add(base)
                used_pairs.add((0.0, base[1]))

    inspect_surfaces(0, meshes[0])
    for ti, mesh_idx in enumerate(transforms):
        inspect_surfaces(ti + 1, meshes[mesh_idx])

    pairs = sorted(used_pairs)
    pair_index = {pair: idx for idx, pair in enumerate(pairs)}
    default_pair = pair_index[default_xy]

    slots = [
        pair_index.get(mat_pair(gname)) if gname is not None else None
        for gname in slot_names
    ]
    slip_pairs = [
        pair_index[(0.0, pair[1])] if pair in used_slip_base_pairs else None
        for pair in pairs
    ]
    instance_overrides = {}
    for inst_id, ov in sorted(instance_override_names.items()):
        mapped = {}
        for slot, gname in sorted(ov.items()):
            p_idx = pair_index[mat_pair(gname)]
            if p_idx != slots[slot]:
                mapped[str(slot)] = p_idx
        if mapped:
            instance_overrides[str(inst_id)] = mapped

    return {
        "pairs": [list(p) for p in pairs],
        "default_pair": default_pair,
        "slots": slots,
        "slip_pairs": slip_pairs,
        "instance_overrides": instance_overrides,
        "bsp_slot_count": bsp_slot_count,
        "bsp_instance_count": bsp_inst_count,
        "crate_instance_count": crate_inst_count,
        "materials": slot_names,
        "sources": slot_sources,
    }


def build():
    materials = material_properties()
    default = materials["default_material"]
    payload = {
        "version": 1,
        "combine": "geometric_mean",
        "slip_flag": SLIP_SURFACE_FLAG,
        "default_material": [float(default["friction"]), float(default["restitution"])],
        "maps": {level: build_level(level, materials) for level in LEVELS},
    }
    raw = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf8")
    out = ASSETS / "contacts.json"
    atomic_write(out, raw)
    for level, entry in payload["maps"].items():
        print(
            f"contacts {level}: {len(entry['pairs'])} pairs, "
            f"{len(entry['slots'])} slots ({entry['bsp_slot_count']} bsp), "
            f"{entry['bsp_instance_count']} bsp instances, "
            f"{entry['crate_instance_count']} crate instances, "
            f"{len(entry['instance_overrides'])} overrides"
        )
    print(f"contacts.json: {len(raw)} bytes")


if __name__ == "__main__":
    build()
