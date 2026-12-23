"""Extract multiplayer map water shader settings, bitmaps, and BSP water surfaces."""

import json
import math
import struct
import zlib

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag, compact
from geometry import deltas
from PIL import Image
from stage import ASSETS, atomic_write, extract, members

TEX_SIZE = 256
TEX_LAYERS = 5
CUBE_SIZE = 32
DEPTH_SCALE = 1.0

REFERENCE_SOURCES = [
    "shaders/water.render_method_definition",
    "shaders/water_options/*.render_method_option",
    "shaders/water_shading_fx.hlsl_include",
    "source/render/render_water.cpp:c_water_renderer::render_shading",
    "source/render/render_water.cpp:c_water_renderer::render_water_part",
    "source/render/render_water.cpp:c_water_renderer::update_water_part_list",
    "source/render_methods/render_method_submit.cpp:evaluate_function",
]


def srgb_to_linear(c):
    arr = np.clip(np.asarray(c, dtype=float), 0.0, None)
    return np.where(arr <= 0.04045, arr / 12.92, np.power((arr + 0.055) / 1.055, 2.4))


def round_list(vals, digits=6):
    return [round(float(x), digits) for x in vals]


def decode_bc5_snorm(data, w, h):
    bx, by = w // 4, h // 4
    raw = np.frombuffer(data[: bx * by * 16], dtype=np.uint8).reshape(by, bx, 2, 8)
    out = np.zeros((by * 4, bx * 4, 2), dtype=np.float32)
    for ch in range(2):
        blk = raw[:, :, ch, :]
        e0 = blk[:, :, 0].view(np.int8).astype(np.float32)
        e1 = blk[:, :, 1].view(np.int8).astype(np.float32)
        bits = np.zeros((by, bx), dtype=np.uint64)
        for k in range(6):
            bits |= blk[:, :, 2 + k].astype(np.uint64) << (8 * k)
        idx = np.stack([(bits >> (3 * i)) & 7 for i in range(16)], axis=-1)
        pal = np.zeros((by, bx, 8), dtype=np.float32)
        pal[:, :, 0] = e0
        pal[:, :, 1] = e1
        gt = e0 > e1
        for k in range(1, 7):
            pal[:, :, 1 + k] = np.where(gt, ((7 - k) * e0 + k * e1) / 7.0, 0.0)
        for k in range(1, 5):
            pal[:, :, 1 + k] = np.where(~gt, ((5 - k) * e0 + k * e1) / 5.0, pal[:, :, 1 + k])
        pal[:, :, 6] = np.where(~gt, -127.0, pal[:, :, 6])
        pal[:, :, 7] = np.where(~gt, 127.0, pal[:, :, 7])
        vals = np.take_along_axis(pal, idx, axis=-1).reshape(by, bx, 4, 4)
        out[:, :, ch] = vals.transpose(0, 2, 1, 3).reshape(h, w)
    return np.clip(out / 127.0, -1.0, 1.0)


def decode_bitmap_rgba(rel_path):
    tag = Tag(BASE / (rel_path + ".bitmap")).parse()
    bm = tag["bitmaps"][0]
    w, h, fmt = bm["width"], bm["height"], bm["format"]
    data = tag["processed pixel data"][bm["pixels offset"] :]
    if fmt in (14, 15, 16):
        img = Image.frombytes("RGBA", (w, h), data, "bcn", ({14: 1, 15: 2, 16: 3}[fmt],))
    elif fmt in (10, 11):
        img = Image.frombytes("RGBA", (w, h), data, "raw", "BGRA")
    else:
        raise ValueError(f"Unsupported bitmap format {fmt} for {rel_path}")
    return img, bm


def decode_cubemap_faces(rel_path, out_size):
    tag = Tag(BASE / (rel_path + ".bitmap")).parse()
    bm = tag["bitmaps"][0]
    w, h, fmt = bm["width"], bm["height"], bm["format"]
    assert bm["type"] == 2 and fmt in (10, 11, 14, 15, 16), (rel_path, bm["type"], fmt)
    data = tag["processed pixel data"][bm["pixels offset"] :]
    face_stride = len(data) // 6
    assert face_stride * 6 == len(data)
    faces = []
    linear_means = []
    curve = bm["curve"]
    for i in range(6):
        off = i * face_stride
        if fmt in (10, 11):
            assert face_stride >= w * h * 4
            raw = np.frombuffer(data[off : off + w * h * 4], dtype=np.uint8).reshape(h, w, 4)
            rgba = raw[:, :, [2, 1, 0, 3]].copy()
            img = Image.fromarray(rgba)
        else:
            img = Image.frombytes("RGBA", (w, h), data[off:], "bcn", ({14: 1, 15: 2, 16: 3}[fmt],))
            rgba = np.asarray(img, dtype=np.uint8)
        srgb = rgba[:, :, :3].astype(float) / 255.0
        lin = srgb if curve == 3 else srgb**2 if curve in (1, 2) else srgb_to_linear(srgb)
        linear_means.append(lin.mean(axis=(0, 1)))
        faces.append(resample_rgba(img, out_size))
    return np.stack(faces, axis=0), np.mean(linear_means, axis=0)


def decode_slope_map(scenario_name, sh):
    bump_rel = f"levels/multi/{scenario_name}/bitmaps/{scenario_name}_water_bump"
    if (BASE / (bump_rel + ".bitmap")).is_file():
        bump_tag = Tag(BASE / (bump_rel + ".bitmap")).parse()
        bump_bm = bump_tag["bitmaps"][0]
        bump_data = bump_tag["processed pixel data"][bump_bm["pixels offset"] :]
        slope_xy = decode_bc5_snorm(bump_data, bump_bm["width"], bump_bm["height"])
        source = bump_rel + ".bitmap"
        channels = "RG=BC5_SNORM slope mapped to [0,1], B=nz"
    else:
        slope_rel = sh["bitmaps"]["wave_slope_array"]
        bump_tag = Tag(BASE / (slope_rel + ".bitmap")).parse()
        bump_bm = bump_tag["bitmaps"][0]
        assert bump_bm["format"] == 22, (slope_rel, bump_bm["format"])
        w, h, d = bump_bm["width"], bump_bm["height"], bump_bm["depth"]
        bump_data = bump_tag["processed pixel data"][bump_bm["pixels offset"] :]
        u8 = np.frombuffer(bump_data[: w * h * d * 2], dtype=np.uint8).reshape(d, h, w, 2)
        slope_xy = np.clip((u8[0].astype(np.float32) / 127.0) * 2.0 - 1.0, -1.0, 1.0)
        source = slope_rel + ".bitmap"
        channels = "RG=V8U8 wave_slope_array slice 0 mapped to [0,1], B=nz"
    slope_rgba = np.stack(
        [
            np.rint(np.clip(slope_xy[:, :, 0] * 0.5 + 0.5, 0.0, 1.0) * 255.0),
            np.rint(np.clip(slope_xy[:, :, 1] * 0.5 + 0.5, 0.0, 1.0) * 255.0),
            np.full(slope_xy.shape[:2], 255.0, dtype=np.float32),
            np.full(slope_xy.shape[:2], 255.0, dtype=np.float32),
        ],
        axis=2,
    ).astype(np.uint8)
    if slope_rgba.shape[0] != TEX_SIZE or slope_rgba.shape[1] != TEX_SIZE:
        slope_rgba = resample_rgba(Image.fromarray(slope_rgba, "RGBA"), TEX_SIZE)
    return slope_rgba, bump_bm, source, channels


def stage_water_inputs():
    arch = set(members())
    wanted = {
        p
        for p in arch
        if p == "tags\\shaders\\water.render_method_definition"
        or (p.startswith("tags\\shaders\\water_options\\") and p.endswith(".render_method_option"))
    }
    for key in MAPS:
        meta_path = ASSETS / f"{key}_meta.json"
        if not meta_path.is_file():
            continue
        meta = json.loads(meta_path.read_bytes())
        for m in meta["materials"]:
            if not m["shader"].endswith(".shader_water"):
                continue
            rm = Tag(BASE / m["shader"]).parse()["render_method"]
            for p in rm["parameters"]:
                if p.get("bitmap") and p["bitmap"].get("path"):
                    ref = p["bitmap"]["path"].replace("/", "\\")
                    ap = f"tags\\{ref}.bitmap"
                    if ap in arch and not (BASE / (ref.replace("\\", "/") + ".bitmap")).is_file():
                        wanted.add(ap)
    missing = sorted(p for p in wanted if not (BASE.parent / p).is_file())
    if missing:
        extract(sorted(wanted), "water_inputs")


def option_defaults(options):
    rmd = Tag(BASE / "shaders/water.render_method_definition").parse()
    reals = {}
    opt_paths = []
    if rmd.get("global options") and rmd["global options"].get("path"):
        opt_paths.append(rmd["global options"]["path"])
    for cat, choice in zip(rmd["categories"], options, strict=True):
        entry = cat["options"][choice]
        if entry.get("option") and entry["option"].get("path"):
            opt_paths.append(entry["option"]["path"])
    for path in opt_paths:
        rmo = Tag(BASE / (path + ".render_method_option")).parse()
        for p in rmo["parameters"]:
            reals[p["parameter name"]] = float(p["default real value"])
    return reals


def resample_rgba(img, size, quantize_colors=None):
    # The shader reads the four channels independently. Alpha encodes
    # reflection intensity on the cube, and a mostly-zero mask on watercolor.
    # Resizing premultiplied RGBA would erase the riverbed color.
    resized = Image.merge("RGBA", [
        c.resize((size, size), Image.Resampling.LANCZOS) for c in img.split()
    ])
    if quantize_colors is not None:
        rgb = resized.convert("RGB").quantize(quantize_colors, dither=Image.Dither.NONE).convert("RGB")
        arr = np.asarray(resized, dtype=np.uint8).copy()
        arr[:, :, :3] = np.asarray(rgb, dtype=np.uint8)
        return arr
    return np.asarray(resized, dtype=np.uint8)


def parse_water_shader(rel_path):
    rm = Tag(BASE / rel_path).parse()["render_method"]
    options = [int(o["short"]) for o in rm["options"]]
    reals = {}
    colors_srgb = {}
    bitmaps = {}
    missing_bitmaps = []
    periods = {}
    uv_anim = {}

    for p in rm["parameters"]:
        name = p["parameter name"]
        if p.get("bitmap") and p["bitmap"].get("path"):
            ref = p["bitmap"]["path"].replace("\\", "/")
            bitmaps[name] = ref
            if not (BASE / (ref + ".bitmap")).is_file():
                missing_bitmaps.append(ref + ".bitmap")
        scale = [1.0, 1.0]
        scroll = [0.0, 0.0]
        has_uv = False
        for anim in p.get("animated parameters", []):
            atype = anim["type"]
            period = float(anim["time period"])
            data = bytes(anim["function"]["data"])
            fn_type = data[0] if data else 0
            if atype == 0 and len(data) >= 8:
                val = struct.unpack_from("<f", data, 4)[0]
                reals[name] = float(val)
                if period > 0.0:
                    periods[name] = period
            elif atype == 1 and len(data) >= 7:
                colors_srgb[name] = [int(data[6]), int(data[5]), int(data[4])]
            elif atype == 2 and len(data) >= 8:
                v = float(struct.unpack_from("<f", data, 4)[0])
                scale = [v, v]
                has_uv = True
            elif atype == 3 and len(data) >= 8:
                scale[0] = float(struct.unpack_from("<f", data, 4)[0])
                has_uv = True
            elif atype == 4 and len(data) >= 8:
                scale[1] = float(struct.unpack_from("<f", data, 4)[0])
                has_uv = True
            elif atype in (5, 6) and len(data) >= 12:
                v0, v1 = struct.unpack_from("<ff", data, 4)
                rate = (v1 - v0) / period if (fn_type == 2 and period > 1e-6) else 0.0
                scroll[0 if atype == 5 else 1] = float(rate)
                has_uv = True
        if has_uv:
            uv_anim[name] = {"scale": round_list(scale, 5), "scroll": round_list(scroll, 6)}

    return {
        "options": options,
        "reals": reals,
        "colors_srgb": colors_srgb,
        "bitmaps": bitmaps,
        "missing_bitmaps": sorted(set(missing_bitmaps)),
        "periods": periods,
        "uv_anim": uv_anim,
    }


def extract_bsp_water(level_key, scenario_name):
    meta = json.loads((ASSETS / f"{level_key}_meta.json").read_bytes())
    water_mats = [
        i for i, m in enumerate(meta["materials"]) if m["shader"].endswith(".shader_water")
    ]
    if not water_mats:
        return None

    bsp = Tag(BASE / f"levels/multi/{scenario_name}/{scenario_name}.scenario_structure_bsp").parse()
    rg = bsp["render geometry"]
    clusters = set(meta["clusters"])

    positions = []
    normals = []
    uvs = []
    depths = []
    velocities = []
    base_tcs = []
    indices = []
    cluster_meshes = []
    vertex_offset = 0

    for mi, (mesh, temp) in enumerate(zip(rg["meshes"], rg["per mesh temporary"], strict=True)):
        rwd = temp.get("raw water data")
        if not rwd:
            continue
        wdata = rwd[0]
        wverts = wdata["raw water vertices"]
        windices = wdata["raw water indices"]
        if not len(wverts) or not len(windices):
            continue
        for part in mesh["parts"]:
            rmi = part["render method index"]
            if rmi not in water_mats or not (part["part flags"] & 8):
                continue
            assert mi in clusters, f"Unexpected non-cluster water mesh {mi}"
            off = part["index start"] & 65535
            cnt = part["index count"] & 65535
            assert cnt == len(windices), (mi, cnt, len(windices))
            raw_idx = temp["raw indices"][off : off + cnt]
            pairs = {}
            for ri, wi in zip(raw_idx, windices, strict=True):
                wi_i = int(wi)
                ri_i = int(ri)
                assert wi_i not in pairs or pairs[wi_i] == ri_i, (mi, wi_i)
                pairs[wi_i] = ri_i
            verts = temp["raw vertices"]
            for i, wv in enumerate(wverts):
                ri_i = pairs[i]
                positions.append(verts["position"][ri_i])
                normals.append(verts["normal"][ri_i])
                uvs.append(verts["texcoord"][ri_i])
                depths.append(max(0.0, float(wv["local info"][1])))
                velocities.append(wv["water velocity"][:2])
                base_tcs.append(wv["base texcoord"])
            indices.extend((windices.astype(np.int32) + vertex_offset).tolist())
            vertex_offset += len(wverts)
            cluster_meshes.append(mi)

    pos = np.asarray(positions, dtype=np.float32)
    nrm = np.asarray(normals, dtype=np.float32)
    uv = np.asarray(uvs, dtype=np.float32)
    depth = np.asarray(depths, dtype=np.float32)
    vel = np.asarray(velocities, dtype=np.float32)
    btc = np.asarray(base_tcs, dtype=np.float32)
    idx = np.asarray(indices, dtype=np.uint32).reshape(-1, 3)

    assert len(pos) > 0 and len(idx) > 0
    assert np.isfinite(pos).all() and np.isfinite(uv).all()
    assert np.isfinite(depth).all() and np.isfinite(vel).all() and np.isfinite(btc).all()

    return {
        "material_indices": water_mats,
        "cluster_meshes": cluster_meshes,
        "pos": pos,
        "nrm": nrm,
        "uv": uv,
        "depth": depth,
        "vel": vel,
        "btc": btc,
        "tris": idx,
    }


def rasterize_water_field(geom, size):
    pos = geom["pos"]
    depth = geom["depth"]
    vel = geom["vel"]
    btz = np.clip(geom["btc"][:, 2], 0.0, 1.0)
    tris = geom["tris"]

    pad = 1.5
    min_x, min_y = float(pos[:, 0].min()) - pad, float(pos[:, 1].min()) - pad
    max_x, max_y = float(pos[:, 0].max()) + pad, float(pos[:, 1].max()) + pad
    span_x = max_x - min_x
    span_y = max_y - min_y
    max_vel = max(float(np.abs(vel).max()), 1.0)

    depth_img = np.zeros((size, size), dtype=np.float32)
    vx_img = np.zeros((size, size), dtype=np.float32)
    vy_img = np.zeros((size, size), dtype=np.float32)
    mask_img = np.zeros((size, size), dtype=np.float32)
    covered = np.zeros((size, size), dtype=bool)

    px = (pos[:, 0] - min_x) / span_x * (size - 1)
    py = (pos[:, 1] - min_y) / span_y * (size - 1)

    for i0, i1, i2 in tris:
        x0, y0 = px[i0], py[i0]
        x1, y1 = px[i1], py[i1]
        x2, y2 = px[i2], py[i2]
        denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(denom) < 1e-6:
            continue
        bx0 = max(0, math.floor(min(x0, x1, x2)))
        bx1 = min(size - 1, math.ceil(max(x0, x1, x2)))
        by0 = max(0, math.floor(min(y0, y1, y2)))
        by1 = min(size - 1, math.ceil(max(y0, y1, y2)))
        if bx1 < bx0 or by1 < by0:
            continue
        gx, gy = np.meshgrid(
            np.arange(bx0, bx1 + 1, dtype=np.float32),
            np.arange(by0, by1 + 1, dtype=np.float32),
        )
        inv_d = 1.0 / denom
        w0 = ((y1 - y2) * (gx - x2) + (x2 - x1) * (gy - y2)) * inv_d
        w1 = ((y2 - y0) * (gx - x2) + (x0 - x2) * (gy - y2)) * inv_d
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not inside.any():
            continue
        sub = slice(by0, by1 + 1), slice(bx0, bx1 + 1)
        depth_img[sub][inside] = (w0 * depth[i0] + w1 * depth[i1] + w2 * depth[i2])[inside]
        vx_img[sub][inside] = (w0 * vel[i0, 0] + w1 * vel[i1, 0] + w2 * vel[i2, 0])[inside]
        vy_img[sub][inside] = (w0 * vel[i0, 1] + w1 * vel[i1, 1] + w2 * vel[i2, 1])[inside]
        mask_img[sub][inside] = (w0 * btz[i0] + w1 * btz[i1] + w2 * btz[i2])[inside]
        covered[sub][inside] = True

    # Dilate covered shoreline texels so bilinear filtering stays accurate at edges.
    for _ in range(6):
        uncov = ~covered
        if not uncov.any():
            break
        acc_c = np.zeros((size, size), dtype=np.float32)
        acc_d = np.zeros((size, size), dtype=np.float32)
        acc_vx = np.zeros((size, size), dtype=np.float32)
        acc_vy = np.zeros((size, size), dtype=np.float32)
        acc_m = np.zeros((size, size), dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            sy = slice(max(0, -dy), size - max(0, dy))
            sx = slice(max(0, -dx), size - max(0, dx))
            ty = slice(max(0, dy), size - max(0, -dy))
            tx = slice(max(0, dx), size - max(0, -dx))
            c = covered[sy, sx].astype(np.float32)
            acc_c[ty, tx] += c
            acc_d[ty, tx] += depth_img[sy, sx] * c
            acc_vx[ty, tx] += vx_img[sy, sx] * c
            acc_vy[ty, tx] += vy_img[sy, sx] * c
            acc_m[ty, tx] += mask_img[sy, sx] * c
        fill = uncov & (acc_c > 0)
        if not fill.any():
            break
        depth_img[fill] = acc_d[fill] / acc_c[fill]
        vx_img[fill] = acc_vx[fill] / acc_c[fill]
        vy_img[fill] = acc_vy[fill] / acc_c[fill]
        mask_img[fill] = acc_m[fill] / acc_c[fill]
        covered[fill] = True

    depth_enc = np.clip(depth_img / (depth_img + DEPTH_SCALE), 0.0, 1.0)
    vx_enc = np.clip((vx_img / max_vel) * 0.5 + 0.5, 0.0, 1.0)
    vy_enc = np.clip((vy_img / max_vel) * 0.5 + 0.5, 0.0, 1.0)
    rgba = np.stack(
        [
            np.rint(depth_enc * 255.0),
            np.rint(vx_enc * 255.0),
            np.rint(vy_enc * 255.0),
            np.rint(np.clip(mask_img, 0.0, 1.0) * 255.0),
        ],
        axis=2,
    ).astype(np.uint8)
    return rgba, [min_x, min_y, max_x, max_y], max_vel


def pack_compressed_geometry(geom):
    attrs = np.column_stack(
        [geom["pos"], geom["uv"], geom["depth"][:, None], geom["vel"]]
    ).astype(np.float64)
    lo = attrs.min(axis=0)
    hi = attrs.max(axis=0)
    centers = ((lo + hi) * 0.5).astype("<f4")
    half = (hi - lo) * 0.5
    steps = np.where(half > 0.0, half / 32767.0, 1.0).astype("<f4")
    quant = np.clip(
        np.rint((attrs - centers.astype(np.float64)) / steps.astype(np.float64)),
        -32767,
        32767,
    ).astype("<i2")
    idx_bytes = deltas(geom["tris"].ravel())
    return centers.tobytes() + steps.tobytes() + quant.T.tobytes() + idx_bytes


def extract_underwater_settings(scenario_name):
    skya_path = BASE / f"levels/multi/{scenario_name}/sky/{scenario_name}.sky_atm_parameters"
    if not skya_path.is_file():
        return []
    skya = Tag(skya_path).parse()
    out = []
    for row in skya.get("underwater settings", []):
        out.append(
            {
                "name": str(row.get("Name", "")),
                "murkiness": round(float(row.get("Murkiness", 1.0)), 4),
                "fog_color": round_list(row.get("Fog Color", (0.1, 0.2, 0.12)), 5),
            }
        )
    return out


def build_map(level_key, scenario_name):
    geom = extract_bsp_water(level_key, scenario_name)
    if geom is None:
        return {
            "present": False,
            "scenario": f"levels/multi/{scenario_name}/{scenario_name}.scenario",
            "material_indices": [],
            "surface_count": 0,
            "triangle_count": 0,
            "vertex_count": 0,
            "limitations": ["No .shader_water materials or BSP raw water surfaces exist on this map."],
        }, None

    meta = json.loads((ASSETS / f"{level_key}_meta.json").read_bytes())
    shader_rel = meta["materials"][geom["material_indices"][0]]["shader"]
    sh = parse_water_shader(shader_rel)
    reals = option_defaults(sh["options"])
    reals.update(sh["reals"])
    colors = sh["colors_srgb"]

    # Fit exact 2x2 + translation affine world (x, y) -> base_texcoord.xy from BSP raw water vertices.
    pos = geom["pos"]
    btc = geom["btc"]
    design = np.column_stack([pos[:, 0], pos[:, 1], np.ones(len(pos))])
    coef, *_ = np.linalg.lstsq(design, btc[:, :2], rcond=None)
    fit_err = np.abs(design @ coef - btc[:, :2])
    p99_err = np.percentile(fit_err, 99, axis=0)
    assert float(p99_err.max()) < 1e-3, (level_key, p99_err)
    global_uv_affine = [
        float(coef[0, 0]),
        float(coef[1, 1]),
        float(coef[2, 0]),
        float(coef[2, 1]),
    ]
    global_uv_offdiag = [float(coef[1, 0]), float(coef[0, 1])]

    wc_img, wc_bm = decode_bitmap_rgba(sh["bitmaps"]["watercolor_texture"])
    gs_img, gs_bm = decode_bitmap_rgba(sh["bitmaps"]["global_shape_texture"])
    fm_img, fm_bm = decode_bitmap_rgba(sh["bitmaps"]["foam_texture"])
    slope_rgba, bump_bm, slope_source, slope_channels = decode_slope_map(scenario_name, sh)

    field_rgba, field_bounds, max_flow_axis = rasterize_water_field(geom, TEX_SIZE)
    cube_faces, cube_mean_lin = decode_cubemap_faces(sh["bitmaps"]["environment_map"], CUBE_SIZE)

    wc_arr = resample_rgba(wc_img, TEX_SIZE, quantize_colors=64)
    layers = [
        wc_arr,
        resample_rgba(gs_img, TEX_SIZE),
        resample_rgba(fm_img, TEX_SIZE, quantize_colors=96),
        slope_rgba,
        field_rgba,
    ]
    for layer in layers:
        assert layer.shape == (TEX_SIZE, TEX_SIZE, 4)
    assert cube_faces.shape == (6, CUBE_SIZE, CUBE_SIZE, 4)
    geom_bytes = pack_compressed_geometry(geom)
    header = struct.pack(
        "<4s7I4f",
        b"H3W1",
        1,
        TEX_SIZE,
        TEX_LAYERS,
        CUBE_SIZE,
        len(pos),
        len(geom["tris"]),
        0,
        *field_bounds,
    )
    raw_bin = header + b"".join(layer.tobytes() for layer in layers) + cube_faces.tobytes() + geom_bytes
    packed_bin = zlib.compress(raw_bin, 9)
    pack_name = f"{level_key}_water.bin"
    atomic_write(ASSETS / pack_name, packed_bin)

    assert sh["options"][0] == 0 and sh["options"][2] == 1 and sh["options"][3] == 1, (level_key, sh["options"])
    assert sh["options"][1] in (0, 1) and sh["options"][4] in (1, 2) and sh["options"][6] in (1, 2), (level_key, sh["options"])
    flow_speeds = np.linalg.norm(geom["vel"], axis=1)
    limitations = [
        "Browser refraction uses the resolved opaque color and depth. The browser draws the supplied mesh without hardware tessellation, GPU ripple memexport, or underwater post-processing.",
    ]
    if sh["missing_bitmaps"]:
        limitations.insert(0, "Unstaged shader bitmaps: " + ", ".join(sh["missing_bitmaps"]))

    entry = {
        "present": True,
        "scenario": f"levels/multi/{scenario_name}/{scenario_name}.scenario",
        "shader": shader_rel,
        "options": sh["options"],
        "material_indices": geom["material_indices"],
        "surface_count": len(geom["cluster_meshes"]),
        "cluster_meshes": geom["cluster_meshes"],
        "triangle_count": len(geom["tris"]),
        "vertex_count": len(pos),
        "world_bounds": {
            "min": round_list(pos.min(axis=0), 4),
            "max": round_list(pos.max(axis=0), 4),
        },
        "uv_bounds": {
            "min": round_list(geom["uv"].min(axis=0), 4),
            "max": round_list(geom["uv"].max(axis=0), 4),
        },
        "depth_range": round_list([geom["depth"].min(), geom["depth"].max()], 4),
        "flow_speed_range": round_list([flow_speeds.min(), flow_speeds.max()], 4),
        "max_flow_axis": round(float(max_flow_axis), 4),
        "depth_scale": DEPTH_SCALE,
        "global_uv_affine": round_list(global_uv_affine, 7),
        "global_uv_offdiag": round_list(global_uv_offdiag, 7),
        "global_uv_fit_p99_error": round_list(p99_err, 6),
        "field_bounds": round_list(field_bounds, 4),
        "params": {
            "water_color_srgb": colors["water_color"],
            "water_color_linear": round_list(srgb_to_linear(np.array(colors["water_color"]) / 255.0)),
            "water_diffuse_srgb": colors["water_diffuse"],
            "water_diffuse_linear": round_list(srgb_to_linear(np.array(colors["water_diffuse"]) / 255.0)),
            "water_color_pure_srgb": colors["water_color_pure"],
            "water_color_pure_linear": round_list(
                srgb_to_linear(np.array(colors["water_color_pure"]) / 255.0)
            ),
            "water_murkiness": round(reals["water_murkiness"], 5),
            "bankalpha_influence_depth": round(reals["bankalpha_infuence_depth"], 5),
            "globalshape_influence_depth": round(reals["globalshape_infuence_depth"], 5),
            "wave_visual_damping_distance": round(reals["wave_visual_damping_distance"], 5),
            "wave_height": round(reals["wave_height"], 5),
            "wave_height_aux": round(reals["wave_height_aux"], 5),
            "wave_scale": round(reals["wave_scale"], 5),
            "minimal_wave_disturbance": round(reals["minimal_wave_disturbance"], 5),
            "slope_range": round_list([reals["slope_range_x"], reals["slope_range_y"]], 5),
            "detail_slope_steepness": round(reals["detail_slope_steepness"], 5),
            "detail_slope_scale": round_list(
                [
                    reals["detail_slope_scale_x"],
                    reals["detail_slope_scale_y"],
                    reals["detail_slope_scale_z"],
                ],
                5,
            ),
            "displacement_range": round_list(
                [
                    reals["displacement_range_x"],
                    reals["displacement_range_y"],
                    reals["displacement_range_z"],
                ],
                5,
            ),
            "choppiness": {
                "forward": round(reals["choppiness_forward"], 5),
                "backward": round(reals["choppiness_backward"], 5),
                "side": round(reals["choppiness_side"], 5),
            },
            "foam_height": round(reals["foam_height"], 5),
            "fresnel_coefficient": round(reals["fresnel_coefficient"], 5),
            "reflection_coefficient": round(reals["reflection_coefficient"], 5),
            "sunspot_cut": round(reals["sunspot_cut"], 5),
            "shadow_intensity_mark": round(reals["shadow_intensity_mark"], 5),
            "refraction_texcoord_shift": round(reals["refraction_texcoord_shift"], 5),
            "refraction_extinct_distance": round(reals["refraction_extinct_distance"], 5),
            "refraction_depth_dominant_ratio": round(reals["refraction_depth_dominant_ratio"], 5),
            "time_warp_period": round(sh["periods"].get("time_warp", reals["time_warp"]), 5),
            "time_warp_aux_period": round(sh["periods"].get("time_warp_aux", reals["time_warp_aux"]), 5),
            "wave_displacement_uv": sh["uv_anim"]["wave_displacement_array"],
            "wave_slope_uv": sh["uv_anim"]["wave_slope_array"],
            "foam_uv": sh["uv_anim"]["foam_texture"],
            "foam_detail_uv": sh["uv_anim"]["foam_texture_detail"],
        },
        "underwater_settings": extract_underwater_settings(scenario_name),
        "textures": {
            "pack": pack_name,
            "format": "H3W1",
            "raw_bytes": len(raw_bin),
            "compressed_bytes": len(packed_bin),
            "array_size": TEX_SIZE,
            "array_layers": [
                {
                    "index": 0,
                    "name": "watercolor",
                    "source": sh["bitmaps"]["watercolor_texture"] + ".bitmap",
                    "orig_dims": [wc_bm["width"], wc_bm["height"]],
                },
                {
                    "index": 1,
                    "name": "global_shape",
                    "source": sh["bitmaps"]["global_shape_texture"] + ".bitmap",
                    "orig_dims": [gs_bm["width"], gs_bm["height"]],
                    "channels": "R=wave_scale, G=choppiness, B=foam_mask",
                },
                {
                    "index": 2,
                    "name": "foam",
                    "source": sh["bitmaps"]["foam_texture"] + ".bitmap",
                    "orig_dims": [fm_bm["width"], fm_bm["height"]],
                },
                {
                    "index": 3,
                    "name": "slope",
                    "source": slope_source,
                    "orig_dims": [bump_bm["width"], bump_bm["height"]],
                    "channels": slope_channels,
                },
                {
                    "index": 4,
                    "name": "bsp_field",
                    "source": f"levels/multi/{scenario_name}/{scenario_name}.scenario_structure_bsp",
                    "channels": "R=depth/(depth+1), GB=flow_velocity_xy, A=river_mask",
                },
            ],
            "cubemap": {
                "size": CUBE_SIZE,
                "source": sh["bitmaps"]["environment_map"] + ".bitmap",
                "mean_linear": round_list(cube_mean_lin),
            },
        },
        "limitations": limitations,
    }
    return entry, packed_bin


def build():
    ASSETS.mkdir(parents=True, exist_ok=True)
    stage_water_inputs()
    maps_meta = {}
    valhalla_bin = None

    for level_key, info in MAPS.items():
        entry, packed_bin = build_map(level_key, info.scenario)
        maps_meta[level_key] = entry
        compact(
            ASSETS / f"{level_key}_water.json",
            {
                "schema_version": 1,
                "format": "H3W1",
                "reference_sources": REFERENCE_SOURCES,
                "maps": {level_key: entry},
            },
        )
        if level_key == "valhalla":
            valhalla_bin = packed_bin
        if entry["present"]:
            print(
                f"water: {level_key} mats={entry['material_indices']} surfaces={entry['surface_count']} "
                f"tris={entry['triangle_count']} verts={entry['vertex_count']} "
                f"bin={entry['textures']['compressed_bytes']}B (raw {entry['textures']['raw_bytes']}B)"
            )
        else:
            print(f"water: {level_key} dry")

    # Preserve original water.json / water.bin for backward tests.
    assert valhalla_bin is not None
    atomic_write(ASSETS / "water.bin", valhalla_bin)
    legacy_maps = {}
    for k, v in maps_meta.items():
        if k == "valhalla":
            copy = dict(v)
            copy["textures"] = dict(v["textures"], pack="water.bin")
            legacy_maps[k] = copy
        else:
            legacy_maps[k] = v
    compact(
        ASSETS / "water.json",
        {
            "schema_version": 1,
            "format": "H3W1",
            "reference_sources": REFERENCE_SOURCES,
            "maps": legacy_maps,
        },
    )


if __name__ == "__main__":
    build()
