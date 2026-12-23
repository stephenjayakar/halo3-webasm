"""Extract all Forge-palette vehicles, child turrets, variants, rigs, and markers."""

from collections import deque
from time import perf_counter

import numpy as np
from blam import BASE, Tag, compact
from catalog import GROUPS, maps, shader_path
from geometry import pack, packed_mesh, render
from materials import material as load_material
from materials import sample, table
from PIL import Image
from simplify import collapse, creased_normals, dot, normals, quadrics
from stage import ASSETS, ROOT, STAGE, atomic_output

COLS, TILE = 16, 64
MAX_UNSIMPLIFIED_TRIS = 5000
SIMPLIFY_TARGET_TRIS = 4800
SMALL_RUN_LOCK = 24


def tag_path(rel, ext):
    return BASE / (rel.replace("\\", "/") + "." + ext)


def round_list(vals, digits=6):
    return [round(float(v), digits) for v in vals]


def argb_to_rgb(pixel):
    r = ((pixel >> 16) & 0xFF) / 255.0
    g = ((pixel >> 8) & 0xFF) / 255.0
    b = (pixel & 0xFF) / 255.0
    return round_list((r, g, b), 4)


def quat_to_mat3(q):
    x, y, z, w = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ],
        dtype=float,
    )


def inverse_bind_matrices(nodes):
    inv = np.tile(np.eye(4, dtype="<f4"), (len(nodes), 1, 1))
    for i, n in enumerate(nodes):
        tr = np.r_[
            n["inverse forward"],
            n["inverse left"],
            n["inverse up"],
            n["inverse position"],
            n["inverse scale"],
        ]
        assert abs(float(tr[0]) - 1.0) < 1e-4, (n["name"], tr[0])
        inv[i, :, :3] = tr[1:].reshape(4, 3)
    return inv


def fk_bind_matrices(nodes):
    world = []
    for n in nodes:
        local = np.eye(4, dtype=float)
        local[:3, :3] = quat_to_mat3(n["default rotation"])
        local[:3, 3] = n["default translation"]
        parent = n["parent node"]
        world.append(world[parent] @ local if parent >= 0 else local)
    col_major = np.array([m.T for m in world], dtype="<f4")
    return world, col_major


def scan_scenarios():
    inputs = (ROOT / "runtime_inputs.txt").read_text().splitlines()
    scenarios = [STAGE / line for line in inputs if line.endswith(".scenario")]
    assert scenarios, "No staged *.scenario files found in work/runtime_inputs.txt"

    palettes = {}
    placements = {}
    for sc_path in scenarios:
        assert sc_path.exists(), f"Missing staged scenario: {sc_path}"
        sc = Tag(sc_path).parse()
        sc_name = sc_path.stem

        # Fixed emplacements appear in the weapon palette as vehi entries.
        for entry in sc.get("mv vehicle palette", []) + sc.get("mv weapon palette", []):
            ref = entry.get("name") or {}
            if ref.get("group") != "vehi":
                continue
            vpath = ref.get("path", "")
            if not vpath:
                continue
            palettes.setdefault(vpath, []).append(
                {
                    "scenario": sc_name,
                    "display_name": entry.get("display_name", ""),
                    "maximum_allowed": int(entry.get("maximum allowed", 0)),
                    "price_per_instance": float(entry.get("price per instance", 0.0)),
                }
            )

        vp_list = [(e.get("name") or {}).get("path", "") for e in sc.get("vehicle palette", [])]
        by_key = {}
        for pl in sc.get("vehicles", []):
            idx = pl.get("type", -1)
            if not (0 <= idx < len(vp_list)) or not vp_list[idx]:
                continue
            vpath = vp_list[idx]
            pd = pl.get("permutation data", {})
            vname = pd.get("variant name", "")
            active = int(pd.get("active change colors", 0))
            colors = (
                (
                    argb_to_rgb(pd.get("primary color", 0)),
                    argb_to_rgb(pd.get("secondary color", 0)),
                    argb_to_rgb(pd.get("tertiary color", 0)),
                    argb_to_rgb(pd.get("quaternary color", 0)),
                )
                if active
                else None
            )
            key = (vpath, sc_name, vname, active, str(colors))
            rec = by_key.get(key)
            if rec is None:
                rec = {
                    "scenario": sc_name,
                    "variant": vname,
                    "active_change_colors": active,
                    "count": 0,
                }
                if colors is not None:
                    rec["colors"] = [list(c) for c in colors]
                by_key[key] = rec
                placements.setdefault(vpath, []).append(rec)
            rec["count"] += 1

    return sorted(palettes), palettes, placements, len(scenarios)


def resolve_variant_regions(model_tag, rm_tag, variant_name):
    """Port of source/models/models.cpp:model_select_initial_permutation."""
    variants = model_tag.get("variants", [])
    var = None
    if variant_name:
        for candidate in variants:
            if candidate["name"] == variant_name:
                var = candidate
                break
    if var is None and variants:
        var = variants[0]
    by_region = {vr["region name"]: vr for vr in (var.get("regions", []) if var else [])}

    selected = {}
    perm_by_region_idx = {}
    for r_idx, reg in enumerate(rm_tag["regions"]):
        rname = reg["name"]
        perms_by_name = {p["name"]: (i, p) for i, p in enumerate(reg["permutations"])}
        vr = by_region.get(rname)
        chosen = None
        if vr and vr.get("permutations"):
            vperms = vr["permutations"]
            best = (
                max(vperms, key=lambda p: p.get("probability", 0.0))
                if len(vperms) > 1
                else vperms[0]
            )
            init_states = [
                s for s in best.get("states", []) if s.get("initial probability", 0.0) > 0.0
            ]
            if init_states:
                acc = 0.0
                for s in init_states:
                    acc += s["initial probability"]
                    if acc > 0.5:
                        chosen = s["permutation name"]
                        break
                if chosen is None:
                    chosen = best["permutation name"]
            else:
                chosen = best["permutation name"]
        else:
            if "base" in perms_by_name:
                chosen = "base"
            elif "default" in perms_by_name:
                chosen = "default"
            elif reg["permutations"]:
                chosen = reg["permutations"][0]["name"]
            else:
                chosen = ""

        if chosen and chosen in perms_by_name:
            pidx, p = perms_by_name[chosen]
            meshes = list(range(p["mesh index"], p["mesh index"] + p["mesh count"]))
            selected[rname] = (pidx, chosen, meshes)
            perm_by_region_idx[r_idx] = pidx
        elif chosen == "":
            selected[rname] = (-1, "", [])
            perm_by_region_idx[r_idx] = -1
        elif "base" in perms_by_name:
            pidx, p = perms_by_name["base"]
            meshes = list(range(p["mesh index"], p["mesh index"] + p["mesh count"]))
            selected[rname] = (pidx, "base", meshes)
            perm_by_region_idx[r_idx] = pidx
        else:
            selected[rname] = (-1, "", [])
            perm_by_region_idx[r_idx] = -1

    return selected, perm_by_region_idx


def active_markers(rm_tag, perm_by_region_idx):
    """Port of source/models/render_models.cpp:render_model_get_markers_by_group_index."""
    groups = {}
    for g in rm_tag.get("marker groups", []):
        entries = []
        for m in g.get("markers", []):
            r_idx = m["region index"]
            if r_idx != -1 and perm_by_region_idx.get(r_idx, -1) != m["permutation index"]:
                continue
            entries.append(
                {
                    "node": int(m["node index"]),
                    "translation": round_list(m["translation"]),
                    "rotation": round_list(m["rotation"]),
                    "scale": round(float(m.get("scale", 1.0) or 1.0), 6),
                }
            )
        if entries:
            groups[g["name"]] = entries
    return groups


def simplify_vehicle_mesh(a, t, m, joints, target_tris):
    p, pos = np.unique(a[:, :3], axis=0, return_inverse=True)
    pos = pos.ravel()
    source = normals(p, pos[t])
    lens = np.linalg.norm(source, axis=1)
    valid = lens > 1e-12
    if not valid.all():
        t = t[valid]
        m = m[valid]
        source = source[valid]
    orientation = dot(source, a[t, 3:6].sum(1))
    t = t.copy()
    flip = orientation < 0
    t[flip] = t[flip, ::-1]
    source[flip] *= -1

    tri_nodes = joints[t]
    mixed_face = (tri_nodes[:, 0] != tri_nodes[:, 1]) | (tri_nodes[:, 1] != tri_nodes[:, 2])
    pos_node_min = np.full(len(p), 255, dtype=int)
    pos_node_max = np.full(len(p), -1, dtype=int)
    np.minimum.at(pos_node_min, pos[t.ravel()], joints[t.ravel()])
    np.maximum.at(pos_node_max, pos[t.ravel()], joints[t.ravel()])
    boundary_pos = pos_node_min != pos_node_max
    boundary_face = boundary_pos[pos[t]].any(axis=1)

    runs = np.cumsum(np.r_[True, m[1:] != m[:-1]])
    wedges, inverse = np.unique(
        np.column_stack((pos[t.ravel()], a[t.ravel(), 6:], runs.repeat(3), joints[t.ravel()])),
        axis=0,
        return_inverse=True,
    )
    q = quadrics(p, pos[t], source)
    locked = (np.bincount(runs)[runs] <= SMALL_RUN_LOCK) | mixed_face | boundary_face
    tri, keep = collapse(p, wedges, inverse.reshape(-1, 3), q, source, target_tris, locked)
    points = wedges[:, 0].astype(int)
    normal = normals(p, points[tri])
    assert (dot(normal, source[keep]) > 0).all()
    assert set(runs[keep]) == set(runs)
    smooth = creased_normals(tri, normal)
    out = np.column_stack((p[points[tri.ravel()]], smooth, wedges[tri.ravel(), 1:3]))
    out_joints = wedges[tri.ravel(), 4].astype("u1")
    return out, np.arange(tri.size).reshape(-1, 3), m[keep], out_joints


def extract_change_colors(obj_tag):
    slots = []
    for slot_i, slot in enumerate(obj_tag.get("change colors", [])):
        perms = []
        for p in slot.get("initial permutations", []):
            perms.append(
                {
                    "variant": p.get("variant name", ""),
                    "weight": round(float(p.get("weight", 0.0)), 6),
                    "lower": round_list(p["color lower bound"], 4),
                    "upper": round_list(p["color upper bound"], 4),
                }
            )
        if perms:
            slots.append({"slot": slot_i, "permutations": perms})
    return slots


def extract_seats(unit_tag):
    seats = []
    for s in unit_tag.get("seats", []):
        cam = s.get("unit camera") or {}
        seats.append(
            {
                "label": s.get("label", ""),
                "marker": s.get("marker name", ""),
                "entry_marker": s.get("entry marker(s) name", ""),
                "boarding_grenade_marker": s.get("boarding grenade marker", ""),
                "camera_marker": cam.get("camera marker name", ""),
                "boarding_seat": int(s.get("boarding seat", -1)),
                "flags": int(s.get("flags", 0)),
            }
        )
    return seats


def extract_weapons(unit_tag):
    weapons = []
    for w in unit_tag.get("weapons", []):
        ref = w.get("weapon") or {}
        wpath = ref.get("path", "")
        if not wpath:
            continue
        wf = tag_path(wpath, "weapon")
        rec = {"tag": wpath, "staged": wf.exists()}
        if wf.exists():
            wt = Tag(wf).parse()
            wobj = wt["item"]["object"]
            mref = wobj.get("model") or {}
            mpath = mref.get("path", "")
            rec["model"] = mpath
            barrels = wt.get("barrels", [])
            rec["barrels"] = len(barrels)
            bmarkers = [
                b.get("optional barrel marker name", "")
                for b in barrels
                if b.get("optional barrel marker name", "")
            ]
            if bmarkers:
                rec["barrel_markers"] = bmarkers
        weapons.append(rec)
    return weapons


def fallback_decal_material(path):
    r = Tag(path).parse()["render_method"]
    params = {p["parameter name"]: p for p in r["parameters"]}
    tex = maps(params)
    opts = [p["short"] for p in r["options"]]
    data = {
        "shader": str(path.relative_to(BASE)),
        "name": path.stem,
        "glass": False,
        "alpha": True,
        "emissive": False,
        "decal": True,
        "options": opts,
        "has_texture": False,
    }
    if "base_map" in tex:
        data["mask_bitmap"] = tex["base_map"]
    tile = None
    for key in ("tex0_sampler", "albedo_map", "diffuse_map", "detail_map"):
        if key in tex and (BASE / (tex[key] + ".bitmap")).exists():
            rgb, sampled_tile, curve = sample(tex[key])
            if rgb is not None:
                data["rgb"] = rgb.round(7).tolist()
                data["bitmap"] = tex[key]
                data["parameter"] = key
                data["curve"] = curve
                data["has_texture"] = sampled_tile is not None
                tile = sampled_tile
                break
    assert "rgb" in data, f"No authored color or texture data in {path}"
    return data, tile


def build_materials(shader_paths, atlas_path):
    standard = []
    fallbacks = []
    for sp in shader_paths:
        try:
            load_material(sp)
            standard.append(sp)
        except StopIteration:
            fallbacks.append(sp)

    ordered = standard + fallbacks
    remap = {sp: i for i, sp in enumerate(ordered)}
    records = table(standard, atlas_path, cols=COLS, tile_size=TILE, model=True)

    if fallbacks:
        rows = (len(ordered) + COLS - 1) // COLS
        with Image.open(atlas_path) as existing:
            sheet = existing.convert("RGB")
        if sheet.height < rows * TILE:
            grown = Image.new("RGB", (COLS * TILE, rows * TILE))
            grown.paste(sheet, (0, 0))
            sheet = grown
        for offset, sp in enumerate(fallbacks):
            idx = len(standard) + offset
            rec, tile = fallback_decal_material(sp)
            if tile is not None:
                resized = tile.resize((TILE, TILE), Image.Resampling.LANCZOS)
                sheet.paste(resized, ((idx % COLS) * TILE, (idx // COLS) * TILE))
            records.append(rec)
        with atomic_output(atlas_path) as temp:
            sheet.save(temp, compress_level=6)

    for rec, sp in zip(records, ordered, strict=True):
        r = Tag(sp).parse()["render_method"]
        params = {p["parameter name"]: p for p in r["parameters"]}
        cc = params.get("change_color_map")
        if cc and cc.get("bitmap") and cc["bitmap"].get("path"):
            rec["change_color"] = True
            rec["change_color_map"] = cc["bitmap"]["path"]

    return records, remap


def main():
    ASSETS.mkdir(exist_ok=True, parents=True)
    t_start = perf_counter()

    palette_vehicles, palettes_by_veh, placements_by_veh, scenario_count = scan_scenarios()
    palette_set = set(palette_vehicles)

    discovered = {}
    queue = deque((vp, "palette") for vp in palette_vehicles)
    model_cache = {}
    rm_cache = {}

    def load_model(mp):
        if mp not in model_cache:
            mf = tag_path(mp, "model")
            assert mf.exists(), f"Missing staged model: {mp}"
            model_cache[mp] = Tag(mf).parse()
        return model_cache[mp]

    def load_rm(rmp):
        if rmp not in rm_cache:
            rmf = tag_path(rmp, "render_model")
            assert rmf.exists(), f"Missing staged render_model: {rmp}"
            rm_cache[rmp] = Tag(rmf).parse()
        return rm_cache[rmp]

    while queue:
        vpath, role = queue.popleft()
        if vpath in discovered:
            continue
        vf = tag_path(vpath, "vehicle")
        assert vf.exists(), f"Missing staged vehicle: {vpath}"
        vtag = Tag(vf).parse()
        unit = vtag["unit"]
        obj = unit["object"]
        mpath = (obj.get("model") or {}).get("path", "")
        assert mpath, f"Vehicle has no model reference: {vpath}"
        mtag = load_model(mpath)
        rmpath = (mtag.get("render model") or {}).get("path", "")
        assert rmpath, f"Model has no render_model reference: {mpath}"
        load_rm(rmpath)

        for var in mtag.get("variants", []):
            for child in var.get("objects", []):
                ch = child.get("child object") or {}
                if ch.get("group") == "vehi" and ch.get("path") and ch["path"] not in discovered:
                    queue.append((ch["path"], "child_turret"))

        discovered[vpath] = {
            "role": role,
            "vtag": vtag,
            "mpath": mpath,
            "mtag": mtag,
            "rmpath": rmpath,
        }

    # Build rig info per render_model and verify FK == inverse_bind^-1.
    rigs = {}
    for rmpath, rm in sorted(rm_cache.items()):
        nodes = rm["nodes"]
        inv = inverse_bind_matrices(nodes)
        world, bind_col = fk_bind_matrices(nodes)
        for i in range(len(nodes)):
            err = float(np.abs(world[i] @ inv[i].T - np.eye(4)).max())
            assert err < 1e-3, f"FK/inverse_bind mismatch on {rmpath} node {i}: {err}"
        rigs[rmpath] = {
            "node_names": [n["name"] for n in nodes],
            "nodes": [
                {
                    "index": i,
                    "name": n["name"],
                    "parent": int(n["parent node"]),
                    "first_child": int(n["first child node"]),
                    "next_sibling": int(n["next sibling node"]),
                    "translation": round_list(n["default translation"]),
                    "rotation": round_list(n["default rotation"]),
                    "bind_position": round_list(world[i][:3, 3]),
                }
                for i, n in enumerate(nodes)
            ],
            "inverse_bind": [round(float(x), 6) for x in inv.ravel()],
            "bind_transforms": [round(float(x), 6) for x in bind_col.ravel()],
        }

    # Collect all unique (render_model, mesh_sections) across all vehicles & variants.
    mesh_key_to_idx = {}
    mesh_specs = []
    shader_order = []
    shader_seen = set()

    def register_mesh(rmpath, sections_tuple):
        key = (rmpath, sections_tuple)
        if key not in mesh_key_to_idx:
            mesh_key_to_idx[key] = len(mesh_specs)
            mesh_specs.append(key)
        return mesh_key_to_idx[key]

    models_out = {}
    for vpath in sorted(discovered):
        info = discovered[vpath]
        vtag, mtag = info["vtag"], info["mtag"]
        rmpath = info["rmpath"]
        rm = rm_cache[rmpath]
        unit = vtag["unit"]
        obj = unit["object"]

        m_variants = mtag.get("variants", [])
        vnames = [v["name"] for v in m_variants] or ["default"]
        default_variant = obj.get("default model variant", "") or vnames[0]
        if default_variant not in vnames:
            default_variant = vnames[0]

        var_by_name = {v["name"]: v for v in m_variants}
        default_markers = None
        variants_out = {}

        # Resolve default variant first so marker overrides can compare against it.
        ordered_vnames = [default_variant] + [v for v in vnames if v != default_variant]
        for vn in ordered_vnames:
            sel, perm_by_ridx = resolve_variant_regions(mtag, rm, vn)
            sections_tuple = tuple(mi for rname in sorted(sel) for mi in sel[rname][2])
            mesh_idx = register_mesh(rmpath, sections_tuple)

            var_tag = var_by_name.get(vn)
            attachments = []
            if var_tag:
                for ch in var_tag.get("objects", []):
                    cref = ch.get("child object") or {}
                    cpath = cref.get("path", "")
                    if not cpath:
                        continue
                    cvar = ch.get("child variant name", "")
                    if not cvar and cpath in discovered:
                        cobj = discovered[cpath]["vtag"]["unit"]["object"]
                        cm_vars = [v["name"] for v in discovered[cpath]["mtag"].get("variants", [])]
                        cvar = cobj.get("default model variant", "") or (
                            cm_vars[0] if cm_vars else "default"
                        )
                    attachments.append(
                        {
                            "parent_marker": ch.get("parent marker", ""),
                            "child_marker": ch.get("child marker", ""),
                            "child_group": cref.get("group", ""),
                            "child_vehicle": cpath,
                            "child_variant": cvar,
                        }
                    )

            m_active = active_markers(rm, perm_by_ridx)
            if vn == default_variant:
                default_markers = m_active

            v_rec = {
                "mesh": mesh_idx,
                "sections": list(sections_tuple),
                "regions": {rname: sel[rname][1] for rname in sorted(sel)},
                "attachments": attachments,
            }
            if vn != default_variant and m_active != default_markers:
                v_rec["markers"] = m_active
            variants_out[vn] = v_rec

        rig = rigs[rmpath]
        triggers = {}
        for tname in ("primary_trigger", "secondary_trigger", "muzzle_flash"):
            if tname in default_markers:
                triggers[tname] = default_markers[tname]

        entry = {
            "role": info["role"],
            "mesh": variants_out[default_variant]["mesh"],
            "default_variant": default_variant,
            "source": str(tag_path(rmpath, "render_model").relative_to(BASE)),
            "model": str(tag_path(info["mpath"], "model").relative_to(BASE)),
            "sections": variants_out[default_variant]["sections"],
            "attachments": variants_out[default_variant]["attachments"],
            "node_names": rig["node_names"],
            "nodes": rig["nodes"],
            "inverse_bind": rig["inverse_bind"],
            "bind_transforms": rig["bind_transforms"],
            "seats": extract_seats(unit),
            "weapons": extract_weapons(unit),
            "change_colors": extract_change_colors(obj),
            "triggers": triggers,
            "markers": default_markers,
            "variants": variants_out,
        }
        for tname in ("primary_trigger", "secondary_trigger"):
            if tname in default_markers:
                entry[tname] = [
                    [m["node"], *m["translation"]] for m in default_markers[tname]
                ]
        if vpath in palettes_by_veh:
            entry["palettes"] = palettes_by_veh[vpath]
        if vpath in placements_by_veh:
            entry["placements"] = placements_by_veh[vpath]

        models_out[vpath] = entry

    # Extract geometry for each unique mesh and collect all referenced shaders.
    extracted = []
    for rmpath, sections_tuple in mesh_specs:
        rm = rm_cache[rmpath]
        rg = rm["render geometry"]
        assert not rg.get("per mesh node map"), f"Unexpected per mesh node map: {rmpath}"
        comp = rg["compression info"][0] if rg.get("compression info") else None
        node_count = len(rm["nodes"])

        verts_list, faces_list, shader_ids_list, joints_list = [], [], [], []
        multi_weight_count = 0
        v_offset = 0
        for mi in sections_tuple:
            temp = rg["per mesh temporary"][mi]
            v, t, m = render(rg["meshes"][mi], temp, comp)
            if not len(t):
                continue
            raw = temp["raw vertices"]
            weights = raw["weights"]
            multi_weight_count += int(((weights > 0).sum(axis=1) > 1).sum())
            dom = raw["indices"][np.arange(len(raw)), weights.argmax(axis=1)].astype("u1")
            assert int(dom.max()) < node_count, (rmpath, mi, int(dom.max()), node_count)

            local_shaders = {}
            for j in np.unique(m):
                ref = rm["materials"][int(j)]["render method"]
                assert ref["group"] in GROUPS, (rmpath, ref)
                sp = shader_path(ref)
                assert sp.exists(), f"Missing staged shader: {sp}"
                if sp not in shader_seen:
                    shader_seen.add(sp)
                    shader_order.append(sp)
                local_shaders[int(j)] = sp

            faces_list.append(t + v_offset)
            v_offset += len(v)
            verts_list.append(v)
            shader_ids_list.append([local_shaders[int(j)] for j in m])
            joints_list.append(dom)

        a = np.concatenate(verts_list)
        t = np.concatenate(faces_list)
        face_shaders = [sp for chunk in shader_ids_list for sp in chunk]
        j = np.concatenate(joints_list)
        extracted.append((rmpath, sections_tuple, a, t, face_shaders, j, multi_weight_count))

    # Build atlas and material table, getting final remapped material indices.
    atlas_path = ASSETS / "vehicle_atlas.png"
    materials_out, shader_to_idx = build_materials(shader_order, atlas_path)

    # Simplify over-budget meshes (> 5000 tris) and pack all meshes into H3M2.
    packed_blobs = []
    meshes_out = []
    simp_time = 0.0
    print(f"{'Mesh':3} {'Render Model':55} {'Src':>6} {'Packed':>6} {'Verts':>6}")
    for mesh_idx, (rmpath, sections_tuple, a, t, face_shaders, j, multi_w) in enumerate(
        extracted
    ):
        mats = np.array([shader_to_idx[sp] for sp in face_shaders], dtype=int)
        src_tris = len(t)
        simplified = False
        if src_tris > MAX_UNSIMPLIFIED_TRIS:
            t0 = perf_counter()
            a, t, mats, j = simplify_vehicle_mesh(a, t, mats, j, SIMPLIFY_TARGET_TRIS)
            simp_time += perf_counter() - t0
            simplified = True

        blob, source = packed_mesh(
            a, t, mats, model=True, skin=j[:, None], preserve_winding=simplified
        )
        packed_joints = j[source]
        pts = a[source, :3]
        bounds = {
            "min": round_list(pts.min(axis=0)),
            "max": round_list(pts.max(axis=0)),
        }
        packed_blobs.append(blob)
        meshes_out.append(
            {
                "mesh": mesh_idx,
                "render_model": str(tag_path(rmpath, "render_model").relative_to(BASE)),
                "sections": list(sections_tuple),
                "vertices": len(source),
                "triangles": len(t),
                "source_triangles": src_tris,
                "simplified": simplified,
                "multi_weight_vertices": int(multi_w),
                "bounds": bounds,
                "materials": sorted(int(x) for x in np.unique(mats)),
                "joints": packed_joints.tolist(),
            }
        )
        print(
            f"{mesh_idx:3d} {rmpath:55} {src_tris:6d} {len(t):6d} {len(source):6d}"
            + (" *" if simplified else "")
        )

    # Backfill triangles, vertices, bounds onto models and variants.
    for entry in models_out.values():
        def_mesh = meshes_out[entry["mesh"]]
        entry["triangles"] = def_mesh["triangles"]
        entry["vertices"] = def_mesh["vertices"]
        entry["bounds"] = def_mesh["bounds"]
        for v_rec in entry["variants"].values():
            vm = meshes_out[v_rec["mesh"]]
            v_rec["triangles"] = vm["triangles"]
            v_rec["vertices"] = vm["vertices"]
            v_rec["bounds"] = vm["bounds"]

    pack(ASSETS / "vehicle_models.bin", b"H3M2", packed_blobs, [])

    child_vehicles = sorted(vp for vp in discovered if vp not in palette_set)
    manifest = {
        "schema_version": 1,
        "format": "H3M2",
        "scenarios_scanned": scenario_count,
        "palette_vehicles": palette_vehicles,
        "child_vehicles": child_vehicles,
        "meshes": meshes_out,
        "models": models_out,
        "materials": materials_out,
        "atlas_cols": COLS,
        "atlas_rows": (len(materials_out) + COLS - 1) // COLS,
        "tile_size": TILE,
    }
    compact(ASSETS / "vehicle_models.json", manifest)

    elapsed = perf_counter() - t_start
    print(
        f"Done in {elapsed:.2f}s (simplify {simp_time:.2f}s): "
        f"{len(palette_vehicles)} palette + {len(child_vehicles)} child vehicles, "
        f"{len(meshes_out)} unique meshes, {len(materials_out)} materials "
        f"({sum(m['has_texture'] for m in materials_out)} textured)"
    )


if __name__ == "__main__":
    main()
