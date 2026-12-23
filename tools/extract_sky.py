"""Pack the supplied scenario sky objects, including their actual layer geometry."""
import json
import os
import re
import struct
import zlib
from pathlib import Path

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag
from extract_environment import calculate_dominant_light
from extract_terrain import uv
from extract_widgets import bitmap_tag, decode_rgba
from geometry import pack, packed_mesh, render
from materials import colors, maps
from PIL import Image
from stage import ASSETS, PROJECT, atomic_write, extract, members

SLOTS = (
    "base_map",
    "detail_map",
    "detail_map2",
    "detail_map3",
    "detail_map_overlay",
    "self_illum_map",
    "self_illum_detail_map",
)

SHADER_EXT = {
    "rmsh": ".shader",
    "rmhg": ".shader_halogram",
}


def periodic_samples(index):
    # The sky and surface tags use exact byte-quantized lookup tables.
    local = PROJECT / "ref/halo-3"
    fallback = local if (local / "source").is_dir() else Path.home() / "tmp/halo3-decomp-ref"
    root = Path(os.environ.get("H3_SOURCE", fallback))
    src = (root / "source/math/periodic_functions.cpp").read_text(encoding="utf8")
    data = src.split("k_periodic_function_tables[12][1024] = {", 1)[1].split("};", 1)[0]
    values = [int(x, 16) for x in re.findall(r"0x[0-9a-fA-F]{2}", data)]
    assert len(values) == 12 * 1024
    return values[index * 1024:(index + 1) * 1024]


def animations(param):
    for row in param.get("animated parameters", ()):
        b = row["function"]["data"]
        if len(b) >= 12:
            yield row, b


def scalar(params, key, default=1.0, kind=0):
    for row, data in animations(params.get(key, {})):
        if row["type"] == kind and data[0] == 1:
            return struct.unpack_from("<f", data, 4)[0]
    return default


def layer_transform(param):
    # c_function_definition::evaluate, source/math/function_definitions.cpp.
    # These sky UV offsets are constant, linear or periodic.
    offsets = []
    for row, data in animations(param):
        if row["type"] not in (5, 6):
            continue
        a, b = struct.unpack_from("<ff", data, 4)
        assert data[0] in (1, 2, 3)
        if data[0] == 2:
            assert data[32] == 0
            offsets.append([row["type"] - 5, data[0], row["time period"], a, b])
        elif data[0] == 3:
            assert struct.unpack_from("<4f", data, 36) == (1., 0., 0., 1.)
            offsets.append([row["type"] - 5, data[0], row["time period"], a, b, int(data[32])])
        else:
            offsets.append([row["type"] - 5, data[0], row["time period"], a, b])
    return [*uv(param), 0.0, 0.0], offsets


def image_layer(rel, arrays, layers):
    for i, layer in enumerate(layers):
        if layer["path"] == rel:
            return i
    rec = bitmap_tag(rel)["bitmaps"][0]
    rgba = Image.fromarray(decode_rgba(rel))
    # Preserve alpha even when it carries a material blend instead of opacity.
    # The authored alpha-tested branches benefit most from the larger mip.
    edge = 512 if "branches" in rel or "tree_strip" in rel else 256
    size = tuple(min(n, edge) for n in rgba.size)
    if size != rgba.size:
        rgba = Image.merge("RGBA", [p.resize(size, Image.Resampling.LANCZOS) for p in rgba.split()])
    arrays.append(rgba.tobytes())
    layers.append({"path": rel, "width": size[0], "height": size[1], "curve": rec["curve"]})
    return len(layers) - 1


def shader_path(ref):
    ext = SHADER_EXT.get(ref["group"])
    assert ext, f"Unsupported sky render method group {ref['group']!r} for {ref['path']}"
    return BASE / (ref["path"] + ext)


def sky_material(ref, layers, arrays, missing):
    path = shader_path(ref)
    rm = Tag(path).parse()["render_method"]
    params = {row["parameter name"]: row for row in rm["parameters"]}
    tex = maps(params)
    opts = [v["short"] for v in rm["options"]]
    standard = path.suffix == ".shader"
    albedo = opts[0]
    cutout = bool(opts[2]) if standard else False
    illum = opts[6] if standard else opts[1]
    blend = opts[7] if standard else opts[2]
    assert blend in (0, 1, 2, 3, 4, 5), (path, blend)
    if cutout:
        assert tex["alpha_test_map"] == tex["base_map"]
    samples = []
    for key in SLOTS:
        if key.startswith("self_illum") and not illum:
            samples.append(None)
            continue
        rel = tex.get(key)
        if not rel:
            samples.append(None)
            continue
        if not (BASE / (rel + ".bitmap")).is_file():
            missing.add(rel)
            samples.append(None)
            continue
        transform, offsets = layer_transform(params[key])
        samples.append({"index": image_layer(rel, arrays, layers), "uv": transform, "scroll": offsets})
    for rel in tex.values():
        if not (BASE / (rel + ".bitmap")).is_file():
            missing.add(rel)
    colors_by_name = dict(colors(params))
    tint = np.array(colors_by_name.get("albedo_color", [255] * 3)) / 255.0
    emit = np.array(colors_by_name.get("self_illum_color", [255] * 3)) / 255.0
    return {
        "name": path.stem,
        "albedo": albedo,
        "test": cutout,
        "blend": blend,
        "tint": [*tint, scalar(params, "albedo_color", kind=8)],
        "emit": (emit * (scalar(params, "self_illum_intensity") if illum else 0)).tolist(),
        "samples": samples,
    }


def stage_sky_inputs(map_items=None):
    """Stage missing sky bitmaps and shaders into work/stage via work/sky_inputs.txt."""
    if map_items is None:
        map_items = [(k, v.scenario) for k, v in MAPS.items()]
    needed = set()
    for _, folder in map_items:
        sc = Tag(BASE / f"levels/multi/{folder}/{folder}.scenario").parse()
        source, = [v["sky"] for v in sc["skies"] if v["active on bsps"] & 1]
        scenery = Tag(BASE / (source["path"] + ".scenery")).parse()["object"]
        model = Tag(BASE / (scenery["model"]["path"] + ".model")).parse()
        sky = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
        for row in sky["materials"]:
            ref = row["render method"]
            sp = shader_path(ref)
            if not sp.is_file():
                needed.add("tags\\" + str(sp.relative_to(BASE)).replace("/", "\\"))
                continue
            rm = Tag(sp).parse()["render_method"]
            params = {p["parameter name"]: p for p in rm["parameters"]}
            for rel in maps(params).values():
                if not (BASE / (rel + ".bitmap")).is_file():
                    needed.add("tags\\" + rel.replace("/", "\\") + ".bitmap")
    if not needed:
        return
    available = set(members())
    to_extract = sorted(needed & available)
    if to_extract:
        print(f"Staging {len(to_extract)} sky input tags", flush=True)
        extract(to_extract, "sky_inputs")


def build(key, folder):
    # scenario/scenario_sky.cpp::create_sky_object instantiates this scen at
    # the world origin. Each base multiplayer map has one active sky and one permutation.
    sc = Tag(BASE / f"levels/multi/{folder}/{folder}.scenario").parse()
    source, = [v["sky"] for v in sc["skies"] if v["active on bsps"] & 1]
    scenery = Tag(BASE / (source["path"] + ".scenery")).parse()["object"]
    model = Tag(BASE / (scenery["model"]["path"] + ".model")).parse()
    sky = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
    geo = sky["render geometry"]
    assert len(sky["nodes"]) == 1
    node = sky["nodes"][0]
    q = node["default rotation"]
    assert abs(q[0]) < 1e-6 and abs(q[1]) < 1e-6 and abs(q[2]) < 1e-6 and abs(abs(q[3]) - 1.0) < 1e-6
    node_offset = np.array(node["default translation"], dtype=np.float32)
    light = np.array([[e["coefficient"] for e in sky["default lightprobe " + k][:9]] for k in "rgb"])
    direction, color, _ = calculate_dominant_light(*light)
    arrays, layers, missing = [], [], set()
    materials = [sky_material(row["render method"], layers, arrays, missing) for row in sky["materials"]]
    meshes, regions, vertex_colors = [], [], []
    extent = 0
    count = 0
    for region in sky["regions"]:
        perm, = region["permutations"]
        for i in range(perm["mesh index"], perm["mesh index"] + perm["mesh count"]):
            verts, faces, mats = render(geo["meshes"][i], geo["per mesh temporary"][i],
                                        (geo["compression info"] or [None])[0])
            if np.any(node_offset != 0.0):
                verts = verts.copy()
                verts[:, :3] += node_offset
            assert np.isfinite(verts).all() and len(faces) and 0 <= mats.min() <= mats.max() < len(materials)
            # render/render_mesh.cpp chooses _entry_point_static_per_vertex_color
            # for flag 0. Painted skydomes carry color directly on the mesh.
            painted = bool(geo["meshes"][i]["mesh flags"] & 1)
            vcolors = geo["per mesh temporary"][i]["raw vertices"]["color"]
            unique_mats = np.unique(mats)
            has_base = any(materials[j]["samples"][0] for j in unique_mats)
            has_illum = any(
                materials[j]["samples"][5] and any(c > 0 for c in materials[j]["emit"])
                for j in unique_mats
            )
            if not has_base:
                if region["name"] == "100" and (not painted or not vcolors.any()):
                    continue  # Valhalla has no data for its empty skydome layer.
                assert has_illum or (painted and vcolors.any()), (key, region["name"], unique_mats)
            extent = max(extent, float(np.linalg.norm(verts[:, :3], axis=1).max()))
            count += len(faces)
            meshes.append(packed_mesh(verts, faces, mats, preserve_order=painted))
            if painted:
                assert np.isfinite(vcolors).all() and vcolors.min() >= 0
                vertex_colors.append((len(meshes) - 1, vcolors.astype("<f4").tobytes()))
            regions.append(int(region["name"]) if region["name"].isdigit() else 0)
    pack(ASSETS / f"{key}_sky_render.bin", b"H3R1", meshes, [])
    periodic_ids = sorted({
        (v[5] if len(v) > 5 else 2)
        for m in materials
        for t in m["samples"]
        if t
        for v in t["scroll"]
        if v[1] == 3
    })
    meta = {
        "source": source["path"],
        "regions": regions,
        "painted": [i for i, _ in vertex_colors],
        "periodic": periodic_samples(2) if 2 in periodic_ids else None,
        "periodic_tables": {str(idx): periodic_samples(idx) for idx in periodic_ids} if periodic_ids else None,
        "probe": [*light.ravel(), *direction, *color],
        "extent": extent,
        "triangles": count,
        "materials": materials,
        "layers": layers,
        "missing": sorted(missing),
    }
    header = json.dumps(meta, separators=(",", ":"), allow_nan=False).encode()
    payload = struct.pack("<4sI", b"H3SK", len(header)) + header + b"".join(arrays)
    payload += b"".join(data for _, data in vertex_colors)
    out = ASSETS / f"{key}_sky.bin"
    atomic_write(out, zlib.compress(payload, 9))
    mesh_size = (ASSETS / f"{key}_sky_render.bin").stat().st_size
    total_size = out.stat().st_size + mesh_size
    print(f"{key:12s} sky: {count:5d} tris, {len(layers):2d} maps, sky={out.stat().st_size:,}B + mesh={mesh_size:,}B = {total_size:,}B")


if __name__ == "__main__":
    items = [(k, v.scenario) for k, v in MAPS.items()]
    stage_sky_inputs(items)
    for key, folder in items:
        build(key, folder)
