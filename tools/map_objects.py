"""Per-scenario object geometry, using the palette references at each placement.

The authored collision BSP is indexed by model node, not object origin. Apply
the bind node transform on the same basis as its render mesh. Never append a
detached component, alternate permutation, Forge helper or respawn hologram.
"""
from functools import lru_cache

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag, compact
from catalog import CRATES, GROUPS, maps, sections, shader_path
from extract_sky import scalar
from extract_vehicle_models import COLS, TILE, build_materials, fk_bind_matrices
from extract_widgets import decode_rgba
from geometry import pack, packed_mesh, render
from materials import colors
from PIL import Image
from stage import ASSETS, atomic_output
from stage_objects import definition, model_ref, objects
from tags import LEVELS, stem, world_transform

DAMAGEABLE = set(CRATES) | {"fusion_coil", "power_core_for"}


@lru_cache(maxsize=120)
def read(name, kind):
    return Tag(BASE / f"{name}.{kind}").parse()


def reference(model, name):
    ref = model[name]
    return ref and read(ref["path"], name.replace(" ", "_"))


def matrix(row):
    data = row["object data"]
    transform = np.eye(4)
    transform[:3, :3] = world_transform(row) * (data["scale"] or 1.0)
    transform[:3, 3] = data["position"]
    return transform


def placed(level):
    for kind, row in objects(level):
        path = row["path"]
        if path.startswith("objects\\multi\\"):
            continue
        if not (name := model_ref(path, kind)):
            continue
        yield kind, row, name, read(name, "model")


def collision_instances(level):
    """Yield one world transform per .coll node BSP in H3C1 instance order."""
    for kind, row, name, model in placed(level):
        cm = reference(model, "collision model")
        if not cm:
            continue
        rm = reference(model, "render model")
        nodes = fk_bind_matrices(rm["nodes"])[0] if rm else []
        transform = matrix(row)
        # Shield doors have a phantom physics body but a solid .coll material
        # for projectile tests. Do not add a wall to the character controller.
        pm = model.get("physics_model")
        shield = bool(pm and definition(row["path"], kind)["flags"] & (1 << 14)
                      and all(m["phantom type"] >= 0 for m in read(pm["path"], "physics_model")["materials"]))
        for region in cm["regions"]:
            for part in region["permutations"][0]["bsps"]:
                i = part["node index"]
                node = nodes[i] if i >= 0 and nodes else np.eye(4)
                if not part["bsp"]["surfaces"]:
                    continue
                yield row, name, cm["materials"], part["bsp"], transform @ node, shield


def object_mesh(rm, shaders):
    nodes = fk_bind_matrices(rm["nodes"])[0]
    rg = rm["render geometry"]
    comp = (rg["compression info"] or [None])[0]
    vertices, faces, indices = [], [], []
    for section in sections(rm):
        mesh = rg["meshes"][section]
        v, t, m = render(mesh, rg["per mesh temporary"][section], comp)
        if not len(t):
            continue
        node = mesh["rigid node index"]
        if node >= 0:
            xf = nodes[node]
            v[:, :3] = v[:, :3] @ xf[:3, :3].T + xf[:3, 3]
            v[:, 3:6] = v[:, 3:6] @ xf[:3, :3].T
        for slot in np.unique(m):
            ref = rm["materials"][slot]["render method"]
            if not ref or ref["group"] not in GROUPS:
                continue
            if ref["path"].startswith("fx\\null_object\\"):
                continue
            path = shader_path(ref)
            if not path.exists():
                raise FileNotFoundError(path)
            if path.stem in ("invisible", "nutblocker"):
                continue
            if path not in shaders:
                shaders[path] = len(shaders)
            tris = t[m == slot]
            indices.extend([shaders[path]] * len(tris))
            faces.append(tris + sum(map(len, vertices)))
        vertices.append(v)
    if not faces:
        return None
    a, t = np.concatenate(vertices), np.concatenate(faces)
    # Retain source normals, strip parity and two-sided surfaces, as in H3R1.
    return a, t, np.array(indices)


def export(level):
    shaders, groups, meshes, rows = {}, {}, [], []
    for kind, row, name, model in placed(level):
        if not model["render model"]:
            continue
        key = stem(row["path"])
        render_path = model["render model"]["path"]
        if render_path not in groups:
            source = read(render_path, "render_model")
            parts = object_mesh(source, shaders)
            groups[render_path] = None
            if parts:
                groups[render_path] = len(meshes)
                meshes.append(parts)
        mesh = groups[render_path]
        if mesh is None:
            continue
        source = definition(row["path"], kind)
        transform = matrix(row)
        rows.append({
            "id": key, "mesh": mesh,
            "matrix": transform.T.astype("<f4").ravel().tolist(),
            "radius": source["bounding radius"] * (row["object data"]["scale"] or 1.0),
            "name": row["name"], "type": kind,
            "damage": key in DAMAGEABLE, "lift": key in LEVELS[level][2],
        })
    atlas_path = ASSETS / f"{level}_objects.png"
    materials, palette = build_materials(shaders, atlas_path)
    with Image.open(atlas_path) as existing:
        sheet = existing.convert("RGBA")
    atlas_dirty = False
    for path, slot in palette.items():
        m = materials[slot]
        m.pop("cook_torrance", None)
        m.pop("two_lobe_phong", None)
        rm = Tag(path).parse()["render_method"]
        param = {r["parameter name"]: r for r in rm["parameters"]}
        tex = maps(param)
        swatches = dict(colors(param))
        opts = m.get("options") or []
        standard = path.suffix == ".shader"
        halogram = path.suffix == ".shader_halogram"
        blend = (opts[7] if len(opts) > 7 else 0) if standard else ((opts[2] if len(opts) > 2 else 0) if halogram else 0)
        cutout = bool(standard and len(opts) > 2 and opts[2] and blend == 0)
        col_x, row_y = (slot % COLS) * TILE, (slot // COLS) * TILE
        if blend == 1:
            m["additive"] = True
            m["glass"] = False
            def _pbmp(name):
                rel = tex.get(name)
                if not rel:
                    entry = param.get(name)
                    if entry and entry.get("bitmap"):
                        rel = entry["bitmap"]["path"]
                if rel:
                    rel = rel.replace("\\", "/")
                    if (BASE / (rel + ".bitmap")).is_file():
                        return rel
                return None

            if not m.get("has_texture"):
                mask_rel = _pbmp("alpha_mask_map")
                noise_rel = _pbmp("self_illum_map") or _pbmp("overlay_map") or _pbmp("noise_map_a") or _pbmp("base_map")
                if mask_rel:
                    mask_arr = np.asarray(
                        Image.fromarray(decode_rgba(mask_rel)).resize((TILE, TILE), Image.Resampling.LANCZOS),
                        dtype=np.float32,
                    )
                    m_rgb, m_a = mask_arr[..., :3], mask_arr[..., 3]
                    has_alpha_mask = float(m_a.min()) < 245.0
                    has_rgb_pattern = float(m_rgb.max()) > 16.0 and float(m_rgb.max() - m_rgb.min()) > 8.0
                    mask_f = (m_a / 255.0) if has_alpha_mask else (m_rgb.mean(axis=2) / 255.0)
                    if has_rgb_pattern:
                        out_rgb = m_rgb * mask_f[..., None]
                    elif noise_rel:
                        n_arr = np.asarray(
                            Image.fromarray(decode_rgba(noise_rel)).resize((TILE, TILE), Image.Resampling.LANCZOS),
                            dtype=np.float32,
                        )[..., :3]
                        n_mod = 0.35 + 0.65 * (n_arr / 255.0)
                        out_rgb = 255.0 * n_mod * mask_f[..., None]
                    else:
                        out_rgb = 255.0 * np.repeat(mask_f[..., None], 3, axis=2)
                    out_rgba = np.dstack([np.clip(out_rgb, 0, 255).astype(np.uint8), np.full((TILE, TILE), 255, dtype=np.uint8)])
                    sheet.paste(Image.fromarray(out_rgba), (col_x, row_y))
                    m["has_texture"] = True
                    atlas_dirty = True
                elif noise_rel:
                    arr = decode_rgba(noise_rel)
                    rgb_c, a_c = arr[..., :3], arr[..., 3]
                    if int(a_c.min()) < 245 and (
                        int(rgb_c.max() - rgb_c.min()) <= 4
                        or (int(rgb_c[..., 1].max()) == 0 and int(rgb_c[..., 2].max()) == 0)
                    ):
                        arr = np.stack([a_c, a_c, a_c, np.full_like(a_c, 255)], axis=2)
                    else:
                        arr = np.dstack([rgb_c, np.full_like(a_c, 255)])
                    sheet.paste(Image.fromarray(arr).resize((TILE, TILE), Image.Resampling.LANCZOS), (col_x, row_y))
                    m["has_texture"] = True
                    atlas_dirty = True
            else:
                rel = m.get("bitmap")
                if rel and (BASE / (rel + ".bitmap")).is_file():
                    arr = decode_rgba(rel)
                    a_c = arr[..., 3]
                    if int(a_c.min()) < 245:
                        tile_img = sheet.crop((col_x, row_y, col_x + TILE, row_y + TILE))
                        tile_img.putalpha(Image.fromarray(a_c).resize((TILE, TILE), Image.Resampling.LANCZOS))
                        sheet.paste(tile_img, (col_x, row_y))
                        atlas_dirty = True
            tint = swatches.get("self_illum_color")
            if not tint or sum(tint) == 0:
                tint = swatches.get("color_sharp") or swatches.get("edge_fade_center_tint") or swatches.get("albedo_color")
            if tint and sum(tint) > 0:
                m["additive_tint"] = tint
            if "self_illum_intensity" in param:
                val = float(scalar(param, "self_illum_intensity"))
                if val > 0:
                    m["additive_intensity"] = round(min(val, 4.0), 4)
            if "edge_fade_power" in param or (halogram and len(opts) > 6 and opts[6] == 1):
                efp = float(scalar(param, "edge_fade_power")) if "edge_fade_power" in param else 0.0
                if efp > 0 or (halogram and len(opts) > 6 and opts[6] == 1):
                    m["edge_fade"] = round(efp if efp > 0 else 1.5, 4)
        elif cutout:
            m["cutout"] = True
            m["glass"] = False
            rel = tex.get("alpha_test_map") or tex.get("base_map")
            if rel and (BASE / (rel + ".bitmap")).is_file():
                a_c = decode_rgba(rel)[..., 3]
                tile_img = sheet.crop((col_x, row_y, col_x + TILE, row_y + TILE))
                tile_img.putalpha(Image.fromarray(a_c).resize((TILE, TILE), Image.Resampling.LANCZOS))
                sheet.paste(tile_img, (col_x, row_y))
                atlas_dirty = True
        elif blend in (3, 5) or m.get("alpha"):
            m["glass"] = True
            rel = tex.get("alpha_test_map") or tex.get("base_map")
            if rel and (BASE / (rel + ".bitmap")).is_file():
                a_c = decode_rgba(rel)[..., 3]
                if int(a_c.min()) < 245:
                    tile_img = sheet.crop((col_x, row_y, col_x + TILE, row_y + TILE))
                    tile_img.putalpha(Image.fromarray(a_c).resize((TILE, TILE), Image.Resampling.LANCZOS))
                    sheet.paste(tile_img, (col_x, row_y))
                    m["has_alpha"] = True
                    atlas_dirty = True
    if atlas_dirty:
        with atomic_output(atlas_path) as temp:
            sheet.save(temp, compress_level=6)
    remap = np.array([palette[path] for path in shaders])
    packed = [packed_mesh(a, t, remap[m]) for a, t, m in meshes]
    pack(ASSETS / f"{level}_objects.bin", b"H3M2", packed, [])
    compact(ASSETS / f"{level}_objects.json", {
        "map": level, "atlas_cols": COLS, "atlas_rows": (len(materials) + COLS - 1) // COLS,
        "tile_size": TILE, "materials": materials, "models": {},
        "meshes": [{"source": path} for path, index in groups.items() if index is not None],
        "placements": rows,
    })
    print(level, len(rows), "placed objects,", len(meshes), "meshes,", len(materials), "materials")
    read.cache_clear()


if __name__ == "__main__":
    import sys
    for level in sys.argv[1:] or MAPS:
        export(level)
