"""Extract Spartan armor customization meshes and skin weights into armor.bin/armor.json."""

import hashlib
import json
import struct
import zlib

import numpy as np
from blam import BASE, Tag, compact
from catalog import shader_path
from extract_models import BONES, influences
from geometry import packed_mesh, render
from profile_layers import build_profile
from stage import ASSETS, atomic_write

MAGIC = b"H3AR"
MODEL_PATH = BASE / "objects/characters/masterchief/mp_masterchief/mp_masterchief.render_model"
GLOBALS_PATH = BASE / "multiplayer/multiplayer_globals.multiplayer_globals"
MANIFEST_PATH = ASSETS / "models_manifest.json"
CUSTOM_AREAS = ("helmet", "leftshoulder", "rightshoulder", "chest")
ARMOR_FALLBACK_SHADER = r"objects\characters\masterchief\shaders\mp_masterchief.shader"
VISOR_FALLBACK_SHADER = r"objects\characters\masterchief\shaders\visor.shader"
ACRONYMS = {"cqb", "eod", "eva", "odst", "v", "vi"}


def format_name(choice_id):
    return " ".join(
        token.upper() if token in ACRONYMS else token.capitalize()
        for token in choice_id.split("_")
    )


def choice_id_for(area, selection_name):
    if selection_name == "legacy":
        return "mark_vi"
    prefix = f"legacy_{area}_"
    if selection_name.startswith(prefix):
        return selection_name.removeprefix(prefix)
    return selection_name.removeprefix("legacy_")


def resolve_material_map(manifest_materials):
    by_shader = {m["shader"]: i for i, m in enumerate(manifest_materials)}
    armor_idx = by_shader[ARMOR_FALLBACK_SHADER]
    visor_idx = by_shader[VISOR_FALLBACK_SHADER]
    return by_shader, armor_idx, visor_idx


def map_shader(ref, by_shader, armor_idx, visor_idx, fallbacks):
    path = shader_path(ref)
    rel = str(path.relative_to(BASE))
    if rel in by_shader:
        return by_shader[rel]
    if path.stem.endswith("_visor"):
        mapped_to, idx = VISOR_FALLBACK_SHADER, visor_idx
    else:
        mapped_to, idx = ARMOR_FALLBACK_SHADER, armor_idx
    fallbacks[rel] = {
        "shader": rel,
        "mapped_to": mapped_to,
        "material_index": idx,
    }
    return idx


def geometry_signature(verts, tris, mapped_mats):
    corners = np.round(verts[tris, :3], 4)
    ordered = np.sort(corners, axis=1).reshape(len(tris), 9)
    rows = np.column_stack([ordered, mapped_mats.astype(float)])
    keys = np.lexsort(rows.T[::-1])
    return hashlib.sha256(rows[keys].astype("<f4").tobytes()).hexdigest()


def load_section(rm, mesh_idx, by_shader, armor_idx, visor_idx, fallbacks):
    rg = rm["render geometry"]
    assert not rg["per mesh node map"]
    mesh = rg["meshes"][mesh_idx]
    temp = rg["per mesh temporary"][mesh_idx]
    verts, tris, mats = render(mesh, temp, rg["compression info"][0])
    assert len(tris) > 0, mesh_idx
    skin = influences(rm["nodes"], temp["raw vertices"], BONES)
    palette = {
        int(j): map_shader(
            rm["materials"][int(j)]["render method"],
            by_shader,
            armor_idx,
            visor_idx,
            fallbacks,
        )
        for j in np.unique(mats)
    }
    mapped_mats = np.array([palette[int(j)] for j in mats], dtype=int)
    return verts, tris, mapped_mats, skin


def main():
    manifest = json.loads(MANIFEST_PATH.read_bytes())
    by_shader, armor_idx, visor_idx = resolve_material_map(manifest["materials"])

    rm = Tag(MODEL_PATH).parse()
    mg = Tag(GLOBALS_PATH).parse()

    spartan = next(
        c
        for c in mg["universal"][0]["customized characters"]
        if c["character name"] == "masterchief"
    )
    areas = {a["area name"]: a["customized selection"] for a in spartan["customized areas"]}

    region_perms = {}
    for region in rm["regions"]:
        region_perms[region["name"]] = {
            p["name"]: (p["mesh index"], p["mesh count"]) for p in region["permutations"]
        }

    body_mesh_idx, body_mesh_count = region_perms["body"]["legacy"]
    assert body_mesh_idx >= 0 and body_mesh_count == 1

    fallbacks = {}
    loaded_cache = {}

    def get_loaded(mesh_idx):
        if mesh_idx not in loaded_cache:
            loaded_cache[mesh_idx] = load_section(
                rm, mesh_idx, by_shader, armor_idx, visor_idx, fallbacks
            )
        return loaded_cache[mesh_idx]

    selected_sections = []
    source_to_packed = {}

    def register_section(mesh_idx, region_name, perm_name):
        if mesh_idx not in source_to_packed:
            source_to_packed[mesh_idx] = len(selected_sections)
            selected_sections.append((mesh_idx, region_name, perm_name))
        return source_to_packed[mesh_idx]

    body_packed_idx = register_section(body_mesh_idx, "body", "legacy")

    choices = {}
    defaults = {}
    skipped_missing = []
    skipped_duplicates = []

    for area in CUSTOM_AREAS:
        candidates = []
        for sel in areas[area]:
            sel_name = sel["selection name"]
            if sel_name != "legacy" and not sel_name.startswith("legacy_"):
                continue
            bits = sel["customized bits"]
            mesh_ids = []
            missing = False
            for bit in bits:
                rname, pname = bit["region name"], bit["permutation name"]
                entry = region_perms.get(rname, {}).get(pname)
                if entry is None:
                    missing = True
                    continue
                mi, mc = entry
                if mi < 0 or mc <= 0:
                    missing = True
                    continue
                mesh_ids.extend(range(mi, mi + mc))
            if area == "chest" and sel_name == "legacy":
                candidates.append((sel_name, "legacy", [body_mesh_idx], None))
                continue
            if missing or not mesh_ids:
                skipped_missing.append((area, sel_name))
                continue
            sig_parts = []
            for mi in mesh_ids:
                verts, tris, mapped_mats, _ = get_loaded(mi)
                sig_parts.append(geometry_signature(verts, tris, mapped_mats))
            perm_name = bits[0]["permutation name"]
            candidates.append((sel_name, perm_name, mesh_ids, tuple(sig_parts)))

        best_for_sig = {}
        for sel_name, perm_name, mesh_ids, sig in candidates:
            if sig is None:
                continue
            prev = best_for_sig.get(sig)
            if prev is None or min(mesh_ids) < min(prev[2]):
                best_for_sig[sig] = (sel_name, perm_name, mesh_ids)

        rows = []
        for sel_name, perm_name, mesh_ids, sig in candidates:
            if sig is not None and best_for_sig[sig][0] != sel_name:
                skipped_duplicates.append((area, sel_name, best_for_sig[sig][0]))
                continue
            cid = choice_id_for(area, sel_name)
            if area == "chest":
                if sel_name == "legacy":
                    packed_ids = [body_packed_idx]
                else:
                    packed_ids = [
                        body_packed_idx,
                        *[register_section(mi, area, perm_name) for mi in mesh_ids],
                    ]
            else:
                packed_ids = [register_section(mi, area, perm_name) for mi in mesh_ids]
            rows.append({"id": cid, "name": format_name(cid), "meshes": packed_ids})

        assert rows, area
        choices[area] = rows
        defaults[area] = rows[0]["id"]

    packed_blobs = []
    sections_meta = []
    total_verts = 0
    total_tris = 0

    for packed_idx, (mesh_idx, region_name, perm_name) in enumerate(selected_sections):
        verts, tris, mapped_mats, skin = get_loaded(mesh_idx)
        mesh_bytes, source = packed_mesh(
            verts, tris, mapped_mats, model=True, skin=skin
        )
        packed_skin = skin[source]
        assert len(packed_skin) == len(source)
        assert (packed_skin[:, :4] < BONES).all()
        assert (packed_skin[:, 4:].sum(1) == 255).all()
        packed_blobs.append(mesh_bytes + packed_skin.tobytes())
        total_verts += len(source)
        total_tris += len(tris)
        sections_meta.append(
            {
                "index": packed_idx,
                "source_mesh": mesh_idx,
                "region": region_name,
                "permutation": perm_name,
                "vertices": len(source),
                "triangles": len(tris),
            }
        )

    raw_pack = struct.pack("<4s2H", MAGIC, len(packed_blobs), BONES) + b"".join(
        packed_blobs
    )
    compressed = zlib.compress(raw_pack, 9)
    bin_path = ASSETS / "armor.bin"
    json_path = ASSETS / "armor.json"
    atomic_write(bin_path, compressed)

    armor_manifest = {
        "format": MAGIC.decode("ascii"),
        "source": str(MODEL_PATH.relative_to(BASE)),
        "bones": BONES,
        "mesh_count": len(packed_blobs),
        "defaults": defaults,
        "choices": choices,
        "profile": build_profile(),
        "sections": sections_meta,
        "shader_fallbacks": [fallbacks[k] for k in sorted(fallbacks)],
    }
    compact(json_path, armor_manifest)

    print(
        f"armor.bin {len(raw_pack)} decoded {bin_path.stat().st_size} stored "
        f"({len(packed_blobs)} meshes, {total_verts} verts, {total_tris} tris)"
    )
    print(f"armor.json {json_path.stat().st_size} bytes")
    for area, rows in choices.items():
        print(f"  {area:14} ({len(rows):2}): {[r['id'] for r in rows]}")
    print(f"defaults: {defaults}")
    print(f"shader fallbacks ({len(fallbacks)}):")
    for fb in armor_manifest["shader_fallbacks"]:
        print(f"  {fb['shader']} -> {fb['mapped_to']} (mat {fb['material_index']})")
    if skipped_missing:
        print("skipped missing (-1 / absent):", skipped_missing)
    if skipped_duplicates:
        print("skipped duplicate geometry:", skipped_duplicates)


if __name__ == "__main__":
    main()
