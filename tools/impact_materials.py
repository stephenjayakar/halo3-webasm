"""Extract Halo 3 projectile-to-environment impact material & effect routing data.

Reads unmodified H3EK tags (and verifies material inheritance against MCC map
caches) to produce:
  1. `web/assets/impact_materials.json`: ordered manifest with `"effects"` list,
     each entry carrying its canonical H3 tag `"path"` (backslashes, no
     extension), coordinated independently of decal/particle renderers.
  2. `pack(out)` for `sandbox_data.json`: compact tag-derived tables consumed
     by the direct `@source` C++ port in `crates/h3-sim/native/impact_materials.cpp.in`
     and `crates/h3-sim/src/impact_materials.rs`.

Source references (halo3-decomp-ref):
- source/effects/material_effects.cpp:
    material_effects_fallback_effect_type, material_effects_type_has_effects,
    material_effect_find_material_internal, material_effect_resolve_effect_type,
    material_effect_find_material, global_material_material_effect_find_material_recursive,
    material_effect_find_effects
- source/game/materials.cpp:
    global_material_is_type, global_material_resolve_underwater_material_proxy
- source/physics/collisions.cpp:
    collision_get_surface_material
- source/physics/water_physics.cpp:
    water_physics_test_sphere, water_physics_test_vector
- source/items/projectiles.cpp:
    projectile_definition_find_material_response, projectile_get_effects_by_projectile,
    projectile_create_water_effects, projectile_create_impact_effects,
    projectile_collision
"""

import argparse
import base64
import hashlib
import json
import mmap
import struct
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from blam import BASE, Tag
from catalog import shader_path
from extract_contacts import (
    decode_h3c1_surfaces,
    resolve_bsp_slot,
    resolve_crate_material,
)
from extract_physics import material_properties
from extract_terrain import read_mask
from extract_terrain import uv as terrain_uv
from geometry import render as decode_render_mesh
from stage import ARCHIVE, ASSETS, EXE, MCC, ROOT, atomic_write
from tags import LEVELS

WORK_DIR = ROOT / "impact_materials"
EXTRA_TAGS = WORK_DIR / "tags"
BLEND_GRID_SIZE = 64
EFFECT_TYPE_COUNT = 23


def _norm_slash(path):
    return path.replace("\\", "/")


def _norm_backslash(path):
    return path.replace("/", "\\")


def ensure_extra_tags():
    """Extract .material_effects and structure_design tags into work/impact_materials/tags."""
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    selection = WORK_DIR / "extra_tags.txt"
    stamp = WORK_DIR / "extra_tags.stamp"
    stat = ARCHIVE.stat()

    if stamp.is_file() and selection.is_file():
        expected = selection.read_text(encoding="utf8").splitlines()
        rev = f"{stat.st_size}/{stat.st_mtime_ns}/{hashlib.sha256(selection.read_bytes()).hexdigest()}"
        if stamp.read_text(encoding="utf8") == rev and all(
            (WORK_DIR / _norm_slash(p)).is_file() for p in expected if p
        ):
            return

    listing = subprocess.check_output([EXE, "l", ARCHIVE], cwd=WORK_DIR).decode(
        "utf8", "replace"
    )
    wanted = []
    for line in listing.splitlines():
        member = line[53:]
        if not member.startswith("tags\\"):
            continue
        if member.endswith(".material_effects") or (
            member.endswith(".structure_design")
            and any(f"\\multi\\{m}\\" in member for m, _, _ in LEVELS.values())
        ):
            wanted.append(member)
    wanted.sort()
    selection.write_text("\n".join(wanted), encoding="utf8")
    rev = f"{stat.st_size}/{stat.st_mtime_ns}/{hashlib.sha256(selection.read_bytes()).hexdigest()}"
    subprocess.run(
        [EXE, "x", ARCHIVE, "@" + selection.name, "-o" + str(WORK_DIR), "-aoa", "-bsp0"],
        cwd=WORK_DIR,
        check=True,
    )
    assert all((WORK_DIR / _norm_slash(p)).is_file() for p in wanted), "missing extracted tag"
    stamp.write_text(rev, encoding="utf8")


def _tag_path(rel_with_ext):
    rel = _norm_slash(rel_with_ext)
    p = BASE / rel
    if p.is_file():
        return p
    p2 = EXTRA_TAGS / rel
    if p2.is_file():
        return p2
    raise FileNotFoundError(f"Missing H3EK tag: {rel_with_ext}")


def _verify_mcc_globals_materials(mats, parents, uw_proxies):
    """Cross-verify globals material parent chain & underwater proxy inheritance against MCC."""
    map_path = MCC / "halo3/maps/riverworld.map"
    if not map_path.is_file():
        return False
    stride = 368
    f0 = float(mats[0]["physics properties"]["friction"])
    r0 = float(mats[0]["physics properties"]["restitution"])
    sig = struct.pack("<ff", f0, r0)
    with map_path.open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as m:
        pos = 0
        base = -1
        while True:
            at = m.find(sig, pos)
            if at == -1:
                break
            pos = at + 1
            cand = at - 0x18
            if cand < 0 or cand + stride * len(mats) > len(m):
                continue
            if all(
                struct.unpack_from("<h", m, cand + i * stride + 8)[0] == parents[i]
                for i in range(1, min(20, len(mats)))
            ):
                base = cand
                break
        assert base >= 0, "Could not locate globals materials table in riverworld.map"
        for i in range(len(mats)):
            off = base + i * stride
            pi = struct.unpack_from("<h", m, off + 8)[0]
            assert pi == parents[i], (i, mats[i]["name"], pi, parents[i])
            uw_cnt = struct.unpack_from("<I", m, off + 0x164)[0]
            assert uw_cnt == len(uw_proxies[i]), (
                i,
                mats[i]["name"],
                uw_cnt,
                uw_proxies[i],
            )
    return True


def _sound_index(sounds, ref):
    if not ref or not ref.get("path"):
        return -1
    assert ref["group"] == "snd!", ref
    path = _norm_backslash(ref["path"])
    return sounds.setdefault(path, len(sounds))


def _extract_globals_materials(sounds):
    """Extract all 245 globals materials, parent links, and inherited underwater proxies."""
    g = Tag(_tag_path("globals/globals.globals")).parse()
    mats = g["materials"]
    mat_idx = {m["name"]: i for i, m in enumerate(mats)}
    water_name = g.get("global water material") or "liquid_thin_water"
    water_material = mat_idx[water_name]

    parents = [
        mat_idx[m["parent name"]] if m["parent name"] else -1 for m in mats
    ]

    # Tool propagates underwater_proxies from parent_material_type into child
    # materials during cache build; verify 1:1 against MCC riverworld.map.
    raw_proxies = []
    for m in mats:
        rows = []
        for p in m.get("underwater proxies", []):
            uw = mat_idx[p["underwater material"]]
            px = mat_idx[p["proxy material"]]
            rows.append([uw, px])
        raw_proxies.append(rows)

    inherited_proxies = []
    for i in range(len(mats)):
        entries = []
        seen_uw = set()
        cur = i
        while cur >= 0:
            for uw, px in raw_proxies[cur]:
                if uw not in seen_uw:
                    seen_uw.add(uw)
                    entries.append([uw, px])
            cur = parents[cur]
        inherited_proxies.append(entries)

    mcc_verified = _verify_mcc_globals_materials(mats, parents, inherited_proxies)

    material_rows = [
        {
            "name": m["name"],
            "parent": parents[i],
            "underwater_proxies": inherited_proxies[i],
        }
        for i, m in enumerate(mats)
    ]
    # globals.globals: the low inheritance bit stops the small-sound search.
    # Keep the resolved tag on the material. Whether it plays comes from the
    # selected row of the first material block in material_effect_find_effects.
    for i, row in enumerate(material_rows):
        while i >= 0:
            sweeteners = mats[i]["sweeteners"]
            value = _sound_index(sounds, sweeteners["sound sweetener (small)"])
            if value >= 0:
                row["small_sound"] = value
                break
            if sweeteners["sweetener inheritance flags"] & 1:
                break
            i = parents[i]
    return material_rows, mat_idx, water_material, mcc_verified


def _projectile_paths(sandbox_out=None):
    if sandbox_out is not None and "tags" in sandbox_out:
        tags = sandbox_out["tags"]
    else:
        tags = json.loads((ASSETS / "sandbox_data.json").read_bytes())["tags"]
    return sorted(p for p in tags if p.endswith(".projectile"))


def _fit_planar_uv(world_xyz, texcoords):
    a = np.column_stack([world_xyz[:, 0], world_xyz[:, 1], np.ones(len(world_xyz))])
    cu, _, _, _ = np.linalg.lstsq(a, texcoords[:, 0], rcond=None)
    cv, _, _, _ = np.linalg.lstsq(a, texcoords[:, 1], rcond=None)
    return [float(x) for x in cu], [float(x) for x in cv]


def _extract_rmtr_tables(level, bsp, meta, mat_idx):
    """Extract multi-material rmtr blend tables + planar UV fits for collision_get_surface_material."""
    rg = bsp["render geometry"]
    raw = bsp["resource interface"]["raw_resources"][0]["raw_items"]
    defs = raw["instanced geometries definitions"]
    objs = bsp["instanced geometry instances"]
    clusters = set(meta["clusters"])
    comp = {d["mesh index"]: rg["compression info"][d["compression index"]] for d in defs}

    # Map collision_material slot -> render_method path stem & shader tag.
    rmtr_slots = {}
    for slot, row in enumerate(bsp["collision materials"]):
        rm = row["render method"]
        if not rm or rm["group"] != "rmtr":
            continue
        t = Tag(shader_path(rm)).parse()
        mnames = [t.get(f"material name {j}") or "" for j in range(4)]
        mindices = [mat_idx.get(n, -1) for n in mnames]
        uniq = {m for m in mindices if m > 0}
        if len(uniq) <= 1:
            continue
        rmtr_slots[slot] = {
            "shader_path": _norm_slash(rm["path"]) + ".shader_terrain",
            "tag": t,
            "materials": mindices,
        }

    # Map render material index -> shader_terrain path.
    render_mat_by_shader = defaultdict(set)
    for rmi, m in enumerate(meta["materials"]):
        if m["shader"].endswith(".shader_terrain"):
            render_mat_by_shader[_norm_slash(m["shader"])].add(rmi)

    # Map instanced geometry object index -> H3C1 instance id (1-based for flags & 8).
    obj_to_h3c1_inst = {}
    h3c1_inst = 0
    for oi, o in enumerate(objs):
        if o["flags"] & 8:
            h3c1_inst += 1
            obj_to_h3c1_inst[oi] = h3c1_inst

    # Build per-slot planar UV mappings (keyed by H3C1 instance_id: 0 = base BSP).
    rmtr_out = []
    for slot, info in sorted(rmtr_slots.items()):
        t = info["tag"]
        params = {
            p["parameter name"]: p
            for p in t["render_method"]["parameters"]
            if p.get("bitmap")
        }
        bm = params.get("blend_map")
        if not bm or not bm["bitmap"].get("path"):
            continue
        bm_rel = _norm_slash(bm["bitmap"]["path"])
        if not (BASE / (bm_rel + ".bitmap")).is_file():
            continue
        u_sc, v_sc = terrain_uv(bm)
        mask = read_mask(bm_rel)  # (256, 256, 4) float32
        # Downsample 256x256 -> BLEND_GRID_SIZE x BLEND_GRID_SIZE by box averaging.
        step = mask.shape[0] // BLEND_GRID_SIZE
        small = mask.reshape(BLEND_GRID_SIZE, step, BLEND_GRID_SIZE, step, 4).mean(axis=(1, 3))
        # Quantize RGBA weights to uint8 (4 bytes/texel) so collision_get_surface_material
        # evaluates the exact 4-channel comparison verbatim in C++.
        rgba_u8 = np.clip(np.rint(small * 255.0), 0, 255).astype(np.uint8)
        # Compactly pack 2-bit dominant channel per texel (only used if all 4 materials valid)
        # AND store 64x64 RGBA weights? Wait: 64x64x1 winner nibble/byte vs RGBA:
        # In collision_get_surface_material, only non-invalid, non-default channels compete,
        # so pre-zeroing invalid/default channels before argmax is mathematically identical!
        valid_mask = np.array(
            [1.0 if (m != -1 and m != 0) else 0.0 for m in info["materials"]],
            dtype=np.float32,
        )
        weighted = small * valid_mask[None, None, :]
        max_w = weighted.max(axis=2)
        winner = np.argmax(weighted, axis=2).astype(np.uint8)
        # Pack 4 winners (2 bits each) per byte = 1024 bytes for 64x64!
        # Wait: if max_w == 0 anywhere, record it; verify if max_w > 0 everywhere.
        assert (max_w > 0).all(), (level, slot, bm_rel)
        flat = winner.ravel()
        packed = (
            flat[0::4]
            | (flat[1::4] << 2)
            | (flat[2::4] << 4)
            | (flat[3::4] << 6)
        ).astype(np.uint8)
        _ = rgba_u8

        rmis = render_mat_by_shader.get(info["shader_path"], set())
        uv_planes = {}
        # Base BSP cluster meshes (instance 0).
        base_pos, base_uv = [], []
        for mi in sorted(clusters):
            mesh = rg["meshes"][mi]
            temp = rg["per mesh temporary"][mi]
            verts = temp["raw vertices"]
            inds = temp["raw indices"]
            if len(verts) == 0:
                continue
            for part in mesh["parts"]:
                if part["render method index"] not in rmis:
                    continue
                off = part["index start"] & 65535
                cnt = part["index count"] & 65535
                idx = np.unique(inds[off : off + cnt])
                base_pos.append(verts["position"][idx])
                base_uv.append(verts["texcoord"][idx])
        if base_pos:
            cu, cv = _fit_planar_uv(np.vstack(base_pos), np.vstack(base_uv))
            uv_planes["0"] = [cu, cv]

        # Instanced geometry meshes (instance_id > 0).
        for di, d in enumerate(defs):
            mi = d["mesh index"]
            mesh = rg["meshes"][mi]
            if not any(part["render method index"] in rmis for part in mesh["parts"]):
                continue
            temp = rg["per mesh temporary"][mi]
            a, tris, mats_arr = decode_render_mesh(mesh, temp, comp.get(mi))
            keep = np.isin(mats_arr, list(rmis))
            if not keep.any():
                continue
            vi = np.unique(tris[keep])
            local_pos = a[vi, :3]
            local_uv = a[vi, 3:5]
            for oi, o in enumerate(objs):
                if o["instance definition"] != di or oi not in obj_to_h3c1_inst:
                    continue
                rot = np.array([o[k] for k in ("forward", "left", "up")], dtype=float)
                world = (local_pos @ rot) * o["scale"] + o["position"]
                cu, cv = _fit_planar_uv(world, local_uv)
                uv_planes[str(obj_to_h3c1_inst[oi])] = [cu, cv]

        if uv_planes:
            rmtr_out.append(
                {
                    "slot": slot,
                    "materials": info["materials"],
                    "uv_scale": [float(u_sc), float(v_sc)],
                    "grid_size": BLEND_GRID_SIZE,
                    "winners_2bit_b64": base64.b64encode(packed.tobytes()).decode("ascii"),
                    "uv_planes": uv_planes,
                }
            )
    return rmtr_out


def _extract_water_instances(map_name):
    """Extract convex water volumes from <map>_design.structure_design."""
    sddt = Tag(
        _tag_path(f"levels/multi/{map_name}/{map_name}_design.structure_design")
    ).parse()
    instances = []
    for inst in sddt["physics"].get("water instances block", []):
        planes = [
            [float(c) for c in row["plane"]]
            for row in inst.get("water planes block", [])
        ]
        instances.append(
            {
                "flow_direction": [float(c) for c in inst["direction"]],
                "flow_velocity": float(inst["angle"]),
                "planes": planes,
            }
        )
    return instances


def _extract_map_table(level, mat_idx, physics_materials):
    """Map every H3C1 (instance, material_id) to its original global_material_type index."""
    map_name = LEVELS[level][0]
    meta = json.loads((ASSETS / f"{level}_meta.json").read_bytes())
    meta_slots = meta["collision_materials"]
    bsp = Tag(
        _tag_path(f"levels/multi/{map_name}/{map_name}.scenario_structure_bsp")
    ).parse()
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

    slot_names = [None] * len(meta_slots)
    for i, row in enumerate(bsp_cm):
        gname, _ = resolve_bsp_slot(row, physics_materials)
        slot_names[i] = gname

    crate_slot_resolutions = defaultdict(list)
    for ci, crate_path in enumerate(crate_instances):
        inst_id = bsp_inst_count + ci + 1
        mesh_idx = transforms[bsp_inst_count + ci]
        used_slots = {s & 255 for s in meshes[mesh_idx]}
        for slot in sorted(used_slots - {255}):
            assert slot != 255 and bsp_slot_count <= slot < len(meta_slots), (
                level,
                inst_id,
                slot,
            )
            cname = meta_slots[slot]
            gname, _ = resolve_crate_material(crate_path, cname, physics_materials)
            crate_slot_resolutions[slot].append((inst_id, gname))

    instance_overrides = {}
    for slot in range(bsp_slot_count, len(meta_slots)):
        entries = crate_slot_resolutions.get(slot)
        if not entries:
            assert meta_slots[slot] and meta_slots[slot].startswith("phantom"), (
                level,
                slot,
                meta_slots[slot],
            )
            slot_names[slot] = None
            continue
        dominant_name, _ = Counter(g for _, g in entries).most_common(1)[0]
        slot_names[slot] = dominant_name
        for inst_id, gname in entries:
            if gname != dominant_name:
                instance_overrides.setdefault(str(inst_id), {})[str(slot)] = mat_idx[gname]

    slots = [mat_idx[n] if n is not None else None for n in slot_names]

    # Verify every single face in H3C1 resolves to a valid global_material_type.
    def _verify_faces(inst_id, surfaces):
        ov = instance_overrides.get(str(inst_id), {})
        for word in surfaces:
            slot = word & 255
            if slot == 255:
                continue
            mid = ov.get(str(slot), slots[slot])
            assert mid is not None and 0 <= mid < len(mat_idx), (level, inst_id, slot)

    _verify_faces(0, meshes[0])
    for ti, mi in enumerate(transforms):
        _verify_faces(ti + 1, meshes[mi])

    return {
        "default_material": mat_idx["default_material"],
        "bsp_slot_count": bsp_slot_count,
        "bsp_instance_count": bsp_inst_count,
        "crate_instance_count": crate_inst_count,
        "slots": slots,
        "instance_overrides": instance_overrides,
        "rmtr": _extract_rmtr_tables(level, bsp, meta, mat_idx),
        "water_instances": _extract_water_instances(map_name),
    }


def _extract_projectiles_and_effects(proj_paths, mat_idx, sounds):
    """Extract all projectile impact/response/foot tables and the ordered effect manifest."""
    effect_set = set()
    foot_paths = set()
    parsed_projs = []

    for p in proj_paths:
        pt = Tag(_tag_path(p)).parse()
        parsed_projs.append((p, pt))
        mf = pt["object"].get("material effects")
        if mf and mf.get("path"):
            foot_paths.add(_norm_backslash(mf["path"]))
        for field in (
            "impact effect",
            "object impact effect",
            "detonation started",
            "detonation effect (ground)",
            "detonation effect (airborne)",
            "super detonation",
        ):
            ref = pt.get(field)
            if ref and ref.get("path"):
                assert ref["group"] == "effe", (p, field, ref)
                effect_set.add(_norm_backslash(ref["path"]))

    sorted_foots = sorted(foot_paths)
    foot_to_idx = {f: i for i, f in enumerate(sorted_foots)}
    parsed_foots = {}
    for f in sorted_foots:
        ft = Tag(_tag_path(f + ".material_effects")).parse()
        parsed_foots[f] = ft
        for ev in ft["effects"]:
            for row in ev.get("effects", []):
                for key in ("tag (effect or sound)", "secondary tag (effect or sound)"):
                    ref = row.get(key)
                    if ref and ref.get("path"):
                        assert ref["group"] == "effe", (f, row["material name"], key, ref)
                        effect_set.add(_norm_backslash(ref["path"]))

    sorted_effects = sorted(effect_set)
    # Verify every single manifest effect path exists on disk as a real H3EK .effect tag.
    for ep in sorted_effects:
        assert not ep.endswith(".effect"), ep
        assert "\\" in ep or "/" not in ep, ep
        assert _tag_path(ep + ".effect").is_file(), f"Missing .effect tag: {ep}"
    effect_to_idx = {ep: i for i, ep in enumerate(sorted_effects)}

    def _eff_idx(ref):
        if not ref or not ref.get("path"):
            return -1
        return effect_to_idx[_norm_backslash(ref["path"])]

    material_effects_table = []
    for f in sorted_foots:
        ft = parsed_foots[f]
        types = []
        sound_types = []
        for et in range(min(EFFECT_TYPE_COUNT, len(ft["effects"]))):
            ev = ft["effects"][et]
            rows = []
            for row in ev.get("effects", []):
                mname = row.get("material name") or ""
                mid = mat_idx.get(mname, -1)
                e1 = _eff_idx(row.get("tag (effect or sound)"))
                e2 = _eff_idx(row.get("secondary tag (effect or sound)"))
                sw = int(row.get("sweetener mode", 0))
                rows.append([mid, e1, e2, sw])
            if rows:
                types.append([et, rows])
            if 15 <= et <= 20 and ev.get("sounds"):
                sound_types.append([et, [
                    [mat_idx.get(r.get("material name"), -1),
                     _sound_index(sounds, r.get("tag (effect or sound)")),
                     _sound_index(sounds, r.get("secondary tag (effect or sound)")),
                     int(r.get("sweetener mode", 0))]
                    for r in ev["sounds"]
                ]])
        material_effects_table.append({"path": f, "types": types, "sounds": sound_types})

    projectiles_table = []
    for p, pt in parsed_projs:
        mf = pt["object"].get("material effects")
        foot_idx = foot_to_idx[_norm_backslash(mf["path"])] if (mf and mf.get("path")) else -1
        responses = []
        for r in pt.get("material responses", []):
            mname = r.get("material name") or ""
            mid = mat_idx.get(mname, -1)
            bet = r.get("between") or (0.0, 0.0)
            vel = r.get("and") or (0.0, 0.0)
            responses.append(
                [
                    int(r.get("flags", 0)),
                    int(r.get("default response", 0)),
                    mid,
                    int(r.get("potential response", 0)),
                    int(r.get("response flags", 0)),
                    float(r.get("chance fraction", 0.0)),
                    float(bet[0]),
                    float(bet[1]),
                    float(vel[0]),
                    float(vel[1]),
                    int(r.get("scale effects by", 0)),
                    float(r.get("angular noise", 0.0)),
                    float(r.get("velocity noise", 0.0)),
                    float(r.get("initial friction", 0.0)),
                    float(r.get("parallel friction", 0.0)),
                    float(r.get("perpendicular friction", 0.0)),
                ]
            )
        timer = pt.get("timer") or (0.0, 0.0)
        det_timer = float(timer[1]) if isinstance(timer, (list, tuple)) else float(timer)
        projectiles_table.append(
            {
                "path": _norm_backslash(p),
                "flags": int(pt.get("flags", 0)) & 0xFFFFFFFF,
                "foot": foot_idx,
                "impact_effect": _eff_idx(pt.get("impact effect")),
                "object_impact_effect": _eff_idx(pt.get("object impact effect")),
                "detonation_started": _eff_idx(pt.get("detonation started")),
                "detonation_effect_ground": _eff_idx(pt.get("detonation effect (ground)")),
                "detonation_effect_airborne": _eff_idx(pt.get("detonation effect (airborne)")),
                "super_detonation": _eff_idx(pt.get("super detonation")),
                "minimum_velocity": float(pt.get("minimum velocity", 0.0)),
                "detonation_timer": det_timer,
                "responses": responses,
            }
        )

    return sorted_effects, material_effects_table, projectiles_table


def build_data(sandbox_out=None):
    """Build both the ordered browser manifest and the sandbox_data payload."""
    ensure_extra_tags()
    sounds = {}
    materials, mat_idx, water_material, mcc_verified = _extract_globals_materials(sounds)
    physics_materials = material_properties()
    proj_paths = _projectile_paths(sandbox_out)
    effects, material_effects, projectiles = _extract_projectiles_and_effects(
        proj_paths, mat_idx, sounds
    )
    # Keep the projectile table stable. Model transitions and multiplayer
    # events use the same effect indices, without a fake projectile response.
    source = sandbox_out or json.loads((ASSETS / "sandbox_data.json").read_bytes())
    events = {p for paths in source["burst_effects"].values() for p in paths}
    events.update(p for p in source["tags"] if p.startswith("fx\\scenery_fx\\") and p.endswith(".effect"))
    for path in sorted(events):
        _tag_path(path)
        name = _norm_backslash(path.removesuffix(".effect"))
        if name not in effects:
            effects.append(name)
    from projectile_effects import attachments
    for _, path in attachments(source["tags"]):
        name = _norm_backslash(path.removesuffix(".effect"))
        _tag_path(path)
        if name not in effects:
            effects.append(name)
    maps = {
        level: _extract_map_table(level, mat_idx, physics_materials)
        for level in LEVELS
    }

    manifest = {
        "version": 1,
        "effects": [{"index": i, "path": path} for i, path in enumerate(effects)],
        "sounds": list(sounds),
    }
    payload = {
        "version": 1,
        "mcc_verified": mcc_verified,
        "water_material": water_material,
        "effects": effects,
        "materials": materials,
        "material_effects": material_effects,
        "projectiles": projectiles,
        "maps": maps,
    }
    return manifest, payload


def write_manifest(manifest):
    ASSETS.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(manifest, separators=(",", ":"), allow_nan=False).encode("utf8")
    out_path = ASSETS / "impact_materials.json"
    atomic_write(out_path, raw)
    return out_path, len(raw)


def pack(out):
    """Patch sandbox_data.json dict in-place and write web/assets/impact_materials.json."""
    manifest, payload = build_data(sandbox_out=out)
    write_manifest(manifest)
    out["impact_materials"] = payload
    import projectile_effects
    projectile_effects.pack(out, _tag_path)
    return out


def verify(manifest, payload):
    """Verify tag invariants, manifest order, and both maps' coverage."""
    assert manifest["version"] == 1
    assert len(manifest["effects"]) == len(payload["effects"]) > 400
    for i, entry in enumerate(manifest["effects"]):
        assert entry["index"] == i
        assert entry["path"] == payload["effects"][i]
        assert not entry["path"].endswith(".effect")
        assert "/" not in entry["path"]
        assert "\\" in entry["path"]
    assert payload["water_material"] == 3
    assert len(payload["materials"]) == 245
    assert payload["materials"][0]["name"] == "default_material"
    assert payload["materials"][3]["name"] == "liquid_thin_water"
    assert payload["materials"][207]["name"] == "submerged_default_material"
    assert set(payload["maps"]) == set(LEVELS)
    assert len(payload["maps"]["guardian"]["water_instances"]) == 0
    assert len(payload["maps"]["valhalla"]["water_instances"]) == 14
    assert len(payload["maps"]["valhalla"]["rmtr"]) == 4
    assert len(payload["maps"]["guardian"]["rmtr"]) >= 1
    assert len(payload["projectiles"]) >= 54


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify invariants without writing payload dump")
    parser.add_argument("--dump-payload", type=Path, help="Write full sandbox_data payload JSON to path")
    args = parser.parse_args(argv)

    manifest, payload = build_data()
    verify(manifest, payload)
    out_path, size = write_manifest(manifest)
    if args.dump_payload:
        args.dump_payload.parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf8")
        atomic_write(args.dump_payload, raw)
    print(
        f"PASS impact_materials: {len(manifest['effects'])} effects -> {out_path} ({size} bytes), "
        f"{len(payload['projectiles'])} projectiles, {len(payload['material_effects'])} foot tags, "
        f"mcc_verified={payload['mcc_verified']}, "
        f"guardian(slots={len(payload['maps']['guardian']['slots'])}, rmtr={len(payload['maps']['guardian']['rmtr'])}, water={len(payload['maps']['guardian']['water_instances'])}), "
        f"valhalla(slots={len(payload['maps']['valhalla']['slots'])}, rmtr={len(payload['maps']['valhalla']['rmtr'])}, water={len(payload['maps']['valhalla']['water_instances'])})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
