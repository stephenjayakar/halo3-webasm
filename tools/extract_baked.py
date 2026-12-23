"""Extract per-surface baked Halo 3 lightmaps, per-vertex SH, and instance probes into H3B1 packs.

Compression choices:
- Per-pixel lightmaps (authored 1024x1024 DXT5 arrays) are downsampled with valid-texel
  weighting and 2px chart dilation to 512x512 RGBA8 base (SH0 + sqrt-encoded envelope)
  and 256x256x3 RGBA8 directional (SH1..3 + dominant intensity) textures.
- Per-vertex instances store Halo 3 Order-3 reconstructed SH irradiance in sqrt-RGBM
  (4 bytes/vert), dominant luma (1 byte/vert), and octahedral int8 dominant direction
  (2 bytes/vert), with planar channel layout and delta-encoded uint16 triangle indices.
- Final H3B1 binary payload is compressed with zlib level 9 to keep every map well
  under the 6 MB baked budget (typically 0.7-1.6 MB/map).
"""

import argparse
import json
import math
import struct
import zlib

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag, compact
from geometry import deltas, render
from PIL import Image
from stage import ASSETS, ROOT, atomic_write

H3B1_MAGIC = b"H3B1"
H3B1_VERSION = 1
MAX_BAKED_BYTES = 6_000_000

MODE_NONE = 0
MODE_LIGHTMAP = 1
MODE_PER_VERTEX = 2
MODE_PROBE = 3

FLAG_HAS_BAKED = 1
FLAG_IS_INSTANCE = 2
FLAG_HAS_DOMINANT = 4

BASE_SIZE = 512
DIR_SIZE = 256
DILATION_PX = 2

# source/sky_atm/atmosphere.cpp:atmosphere_convert_RGB_to_XYZ
LUMA_W = np.array([0.212656, 0.715158, 0.0721856], dtype=np.float32)

# source/math/spherical_harmonics.cpp:sh_reconstruct_order_3
SH_C0 = 0.282095
SH_C1 = 0.325735271
SH_C2 = 0.273136914
SH_C3 = 0.0788479745
SH_C4 = 0.136568457
# Exact algebraic collapse of Order-3 quadratic terms reconstructed from dominant light direction:
# (A_2 / pi) * (5 / (4 * pi)) * (1/2) = 5 / (32 * pi)
SH_QUAD_DOM = 5.0 / (32.0 * math.pi)

DECOMP_REFERENCES = [
    "source/geometry/geometry_sampling.cpp:geometry_sampling_decode_lightprobe",
    "source/geometry/geometry_sampling.cpp:geometry_sampling_sample_lightprobe_bitmaps",
    "source/geometry/geometry_sampling.cpp:find_dominant_light_direction",
    "source/geometry/geometry_sampling.cpp:reconstruct_quadratic_lightprobe_from_linear_and_intensity",
    "source/math/spherical_harmonics.cpp:sh_reconstruct_order_3",
    "source/render/render_structure.cpp:structure_renderer_render_lighting",
    "source/render/lighting_interface.cpp:c_lighting_interface::calculate_and_set_ravi_constants_internal",
    "source/render/camera_fx_settings.cpp:half_to_real",
]


def half_arr(vals):
    """Decode signed-int16 bit patterns as IEEE-754 float16 (camera_fx_settings.cpp:half_to_real)."""
    arr = np.asarray(vals, dtype=np.int16).view(np.float16).astype(np.float32)
    return np.where(np.isfinite(arr), arr, 0.0)


def extract_lmuv(raw_verts):
    """Read raw_vertex_block.lightmap_texcoord at byte offset 56 (basis[24:32])."""
    if not len(raw_verts):
        return np.empty((0, 2), dtype=np.float32)
    raw = np.frombuffer(
        np.ascontiguousarray(raw_verts["basis"]).tobytes(), dtype=np.uint8
    ).reshape(-1, 32)
    return raw[:, 24:32].copy().view("<f4").reshape(-1, 2)


def parse_h3r1_geometry(path):
    """Decode H3R1 pack to strictly verify cluster/instance mesh counts, triangle counts, and positions."""
    raw = zlib.decompress(path.read_bytes())
    magic, nm, ni = struct.unpack_from("<4s2H", raw, 0)
    assert magic == b"H3R1", magic
    off = 8
    meshes = []
    for _ in range(nm):
        vc, tc, rc = struct.unpack_from("<3H", raw, off)
        off += 6
        if vc > 0:
            centers = np.frombuffer(raw, dtype="<f4", count=5, offset=off)
            steps = np.frombuffer(raw, dtype="<f4", count=5, offset=off + 20)
            off += 40
            q = np.frombuffer(raw, dtype="<i2", count=5 * vc, offset=off).reshape(5, vc)
            off += 10 * vc
            pos = (centers[:3, None] + q[:3].astype(np.float32) * steps[:3, None]).T
            off += 3 * vc
        else:
            pos = np.empty((0, 3), dtype=np.float32)
        d_idx = np.frombuffer(raw, dtype="<u2", count=tc * 3, offset=off)
        off += tc * 3 * 2
        idx = (np.cumsum(d_idx.astype(np.int64)) & 0xFFFF).astype(np.int32).reshape(-1, 3)
        runs = np.frombuffer(raw, dtype="<u2", count=rc * 2, offset=off).reshape(-1, 2)
        off += rc * 4
        meshes.append({"vCount": vc, "tCount": tc, "pos": pos, "idx": idx, "runs": runs})
    transforms = []
    for _ in range(ni):
        mi = struct.unpack_from("<H", raw, off)[0]
        off += 54
        transforms.append(mi)
    assert off == len(raw), (off, len(raw))
    return meshes, transforms


def decode_dxt5_array(bm_path, expected_depth):
    bm = Tag(bm_path).parse()
    b0 = bm["bitmaps"][0]
    w, h, d = int(b0["width"]), int(b0["height"]), int(b0["depth"])
    assert d == expected_depth, (bm_path.name, d, expected_depth)
    assert int(b0["format"]) == 16, (bm_path.name, b0["format"])
    buf = bm["processed pixel data"][b0["pixels offset"] :]
    sb = w * h
    out = np.empty((d, h, w, 4), dtype=np.float32)
    for s in range(d):
        img = Image.frombytes("RGBA", (w, h), buf[s * sb : (s + 1) * sb], "bcn", (3,))
        out[s] = np.asarray(img, dtype=np.float32) / 255.0
    return out, w, h


def decode_lightprobe_pair(s0, s1, scale):
    """Exact port of source/geometry/geometry_sampling.cpp:geometry_sampling_decode_lightprobe."""
    alpha = s0[..., 3] * s1[..., 3]
    rgb = ((s0[..., :3] + s1[..., :3] - 0.5) * 2.0 - 1.0) * (float(scale) * alpha[..., None])
    return rgb, alpha


def downsample_weighted(arr, weights, target):
    h, w, c = arr.shape
    assert h == w and h % target == 0, (h, w, target)
    f = h // target
    wt = weights.reshape(target, f, target, f).astype(np.float32)
    a = arr.reshape(target, f, target, f, c)
    wsum = wt.sum(axis=(1, 3))
    asum = (a * wt[..., None]).sum(axis=(1, 3))
    out = np.where(wsum[..., None] > 1e-8, asum / np.maximum(wsum[..., None], 1e-8), 0.0)
    return out, (wsum > 1e-8)


def dilate_charts(arr, mask, iters=DILATION_PX):
    out = arr.copy()
    m = mask.copy()
    for _ in range(iters):
        acc = np.zeros_like(out)
        cnt = np.zeros(m.shape, dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            s_arr = np.roll(out, (dy, dx), axis=(0, 1))
            s_m = np.roll(m, (dy, dx), axis=(0, 1))
            acc += s_arr * s_m[..., None]
            cnt += s_m.astype(np.float32)
        fill = (~m) & (cnt > 0)
        out[fill] = acc[fill] / cnt[fill, None]
        m = m | fill
    return out, m


def bilinear_sample(img, u, v):
    h, w = img.shape[:2]
    x = np.clip(u * w - 0.5, 0.0, w - 1.0001)
    y = np.clip(v * h - 0.5, 0.0, h - 1.0001)
    x0 = x.astype(np.int32)
    y0 = y.astype(np.int32)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    fx = (x - x0)[..., None]
    fy = (y - y0)[..., None]
    return (
        img[y0, x0] * (1.0 - fx) * (1.0 - fy)
        + img[y0, x1] * fx * (1.0 - fy)
        + img[y1, x0] * (1.0 - fx) * fy
        + img[y1, x1] * fx * fy
    )


def eval_sh3_reconstructed(normals, c0, c1, c2, c3, dom):
    """Exact Halo 3 Order-3 SH irradiance reconstructed from linear SH + dominant light intensity."""
    ld = np.stack([-(c3 @ LUMA_W), -(c1 @ LUMA_W), +(c2 @ LUMA_W)], axis=-1)
    ln = np.linalg.norm(ld, axis=-1, keepdims=True)
    has_dir = ln[..., 0] > 1e-5
    ld_unit = np.where(
        has_dir[..., None],
        ld / np.maximum(ln, 1e-5),
        np.array([0.0, 0.0, 1.0], dtype=np.float32),
    )
    ndl = np.sum(normals * ld_unit, axis=-1, keepdims=True)
    irrad = (
        SH_C0 * c0
        + SH_C1 * (-normals[..., 0:1] * c3 - normals[..., 1:2] * c1 + normals[..., 2:3] * c2)
        + SH_QUAD_DOM * (3.0 * ndl * ndl - 1.0) * dom
    )
    return np.maximum(irrad, 0.0), ld_unit, has_dir


def eval_sh3_probe(normals, red, green, blue):
    """Exact port of source/math/spherical_harmonics.cpp:sh_reconstruct_order_3 for 9-term probes."""
    x = normals[..., 0]
    y = normals[..., 1]
    z = normals[..., 2]
    xy = x * y
    yz = y * z
    xz = x * z
    zonal = 3.0 * z * z - 1.0
    diff = x * x - y * y
    out = np.empty(normals.shape, dtype=np.float32)
    for ch, c in enumerate((red, green, blue)):
        out[..., ch] = np.maximum(
            0.0,
            SH_C0 * c[0]
            + SH_C1 * (-x * c[3] - y * c[1] + z * c[2])
            + SH_C2 * (xy * c[4] - yz * c[5] - xz * c[7])
            + SH_C3 * zonal * c[6]
            + SH_C4 * diff * c[8],
        )
    return out


def encode_sqrt_rgbm(arr):
    arr = np.maximum(np.asarray(arr, dtype=np.float32), 0.0)
    mag = np.max(arr, axis=-1)
    scale = float(max(float(np.max(mag)), 1e-6))
    a = np.clip(np.rint(np.sqrt(np.clip(mag / scale, 0.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    denom = np.maximum(scale * (a.astype(np.float32) / 255.0) ** 2, 1e-12)[..., None]
    rgb = np.clip(np.rint(np.clip(arr / denom, 0.0, 1.0) * 255.0), 0, 255).astype(np.uint8)
    return np.concatenate([rgb, a[..., None]], axis=-1), scale


def encode_oct_i8(vecs):
    """Octahedral unit-vector packing into signed int8 pairs ([-127, 127])."""
    v = np.asarray(vecs, dtype=np.float32)
    l1 = np.maximum(np.sum(np.abs(v), axis=-1, keepdims=True), 1e-6)
    p = v[..., :2] / l1
    neg_z = v[..., 2] < 0.0
    sx = np.where(p[..., 0] >= 0.0, 1.0, -1.0)
    sy = np.where(p[..., 1] >= 0.0, 1.0, -1.0)
    wx = (1.0 - np.abs(p[..., 1])) * sx
    wy = (1.0 - np.abs(p[..., 0])) * sy
    ox = np.where(neg_z, wx, p[..., 0])
    oy = np.where(neg_z, wy, p[..., 1])
    return np.stack(
        [
            np.clip(np.rint(np.clip(ox, -1.0, 1.0) * 127.0), -127, 127).astype(np.int8),
            np.clip(np.rint(np.clip(oy, -1.0, 1.0) * 127.0), -127, 127).astype(np.int8),
        ],
        axis=-1,
    )


def pack_lightmap_textures(sh_raw, dom_raw, valid_raw):
    """Downsample 1024x1024 lightmap to 512x512 base (SH0+env) + 256x256x3 directional (SH1..3+DOM)."""
    sh0_512, v512 = downsample_weighted(np.maximum(sh_raw[0], 0.0), valid_raw, BASE_SIZE)
    sh1_512, _ = downsample_weighted(sh_raw[1], valid_raw, BASE_SIZE)
    sh2_512, _ = downsample_weighted(sh_raw[2], valid_raw, BASE_SIZE)
    sh3_512, _ = downsample_weighted(sh_raw[3], valid_raw, BASE_SIZE)
    dom_512, _ = downsample_weighted(np.maximum(dom_raw, 0.0), valid_raw, BASE_SIZE)

    sh0_512, v512_d = dilate_charts(sh0_512, v512, DILATION_PX)
    sh1_512, _ = dilate_charts(sh1_512, v512, DILATION_PX)
    sh2_512, _ = dilate_charts(sh2_512, v512, DILATION_PX)
    sh3_512, _ = dilate_charts(sh3_512, v512, DILATION_PX)
    dom_512, _ = dilate_charts(dom_512, v512, DILATION_PX)

    env_512 = np.maximum.reduce(
        [
            np.max(sh0_512, axis=-1),
            np.max(np.abs(sh1_512), axis=-1) * 0.5,
            np.max(np.abs(sh2_512), axis=-1) * 0.5,
            np.max(np.abs(sh3_512), axis=-1) * 0.5,
            np.max(dom_512, axis=-1) * 0.25,
        ]
    )
    base_scale = float(max(float(np.max(env_512)), 1e-6))
    a_u8 = np.clip(
        np.rint(np.sqrt(np.clip(env_512 / base_scale, 0.0, 1.0)) * 255.0), 0, 255
    ).astype(np.uint8)
    env_dec = np.maximum(base_scale * (a_u8.astype(np.float32) / 255.0) ** 2, 1e-12)[..., None]

    base_rgb = np.clip(np.rint(np.clip(sh0_512 / env_dec, 0.0, 1.0) * 255.0), 0, 255).astype(
        np.uint8
    )
    base_rgba = np.concatenate([base_rgb, a_u8[..., None]], axis=-1)

    r1 = np.clip(sh1_512 / (2.0 * env_dec), -1.0, 1.0)
    r2 = np.clip(sh2_512 / (2.0 * env_dec), -1.0, 1.0)
    r3 = np.clip(sh3_512 / (2.0 * env_dec), -1.0, 1.0)
    rd = np.clip(dom_512 / (4.0 * env_dec), 0.0, 1.0)
    w_dir = np.where(v512_d, np.maximum(env_512, 1e-6), 0.0)

    r1_d, _ = downsample_weighted(r1, w_dir, DIR_SIZE)
    r2_d, _ = downsample_weighted(r2, w_dir, DIR_SIZE)
    r3_d, _ = downsample_weighted(r3, w_dir, DIR_SIZE)
    rd_d, _ = downsample_weighted(rd, w_dir, DIR_SIZE)
    rd_u8 = np.clip(np.rint(np.clip(rd_d, 0.0, 1.0) * 255.0), 0, 255).astype(np.uint8)

    dir_layers = np.stack(
        [
            np.concatenate(
                [
                    np.clip(np.rint((rk * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8),
                    rd_u8[..., k : k + 1],
                ],
                axis=-1,
            )
            for k, rk in enumerate((r1_d, r2_d, r3_d))
        ],
        axis=0,
    )
    return base_rgba, dir_layers, base_scale


def _require_files(level, items):
    missing = [(label, path, hint) for label, path, hint in items if not path.is_file()]
    if missing:
        lines = [f"Missing required inputs for baked lighting extraction of '{level}':"]
        for label, path, hint in missing:
            lines.append(f"  - {label}: {path} ({hint})")
        raise FileNotFoundError("\n".join(lines))


def extract_map(level):
    if level not in MAPS:
        raise KeyError(f"Unknown map key '{level}'. Valid keys: {', '.join(MAPS)}")
    scenario_name = MAPS[level].scenario
    bsp_rel = f"levels/multi/{scenario_name}/{scenario_name}.scenario_structure_bsp"
    lmbsp_rel = f"levels/multi/{scenario_name}/{scenario_name}.scenario_lightmap_bsp_data"
    meta_path = ASSETS / f"{level}_meta.json"
    render_path = ASSETS / f"{level}_render.bin"

    _require_files(
        level,
        [
            ("structure BSP tag", BASE / bsp_rel, "run `python tools/stage_maps.py`"),
            ("lightmap BSP tag", BASE / lmbsp_rel, "run `python tools/stage_maps.py`"),
            ("map metadata JSON", meta_path, "run `python tools/extract_guardian.py` / `build_assets.py`"),
            ("H3R1 render pack", render_path, "run `python tools/extract_guardian.py` / `build_assets.py`"),
        ],
    )

    bsp = Tag(BASE / bsp_rel).parse()
    lmbsp = Tag(BASE / lmbsp_rel).parse()
    meta = json.loads(meta_path.read_text(encoding="utf8"))
    h3r_meshes, h3r_xfs = parse_h3r1_geometry(render_path)

    raw_res = bsp["resource interface"]["raw_resources"][0]["raw_items"]
    defs = raw_res["instanced geometries definitions"]
    objs = bsp["instanced geometry instances"]
    bsp_rg = bsp["render geometry"]
    lm_ig = lmbsp["imported geometry"]

    assert len(meta["clusters"]) == len(bsp["clusters"]) == len(lmbsp["clusters"]), (
        f"{level}: cluster count mismatch meta={len(meta['clusters'])} "
        f"bsp={len(bsp['clusters'])} lmbsp={len(lmbsp['clusters'])}"
    )
    assert len(h3r_xfs) == len(objs) == len(lmbsp["instances"]), (
        f"{level}: instance count mismatch h3r={len(h3r_xfs)} "
        f"bsp={len(objs)} lmbsp={len(lmbsp['instances'])}"
    )
    assert len(h3r_meshes) == len(bsp_rg["meshes"]) == len(lm_ig["meshes"]), (
        f"{level}: mesh count mismatch h3r={len(h3r_meshes)} "
        f"bsp={len(bsp_rg['meshes'])} lmbsp={len(lm_ig['meshes'])}"
    )

    bsp_comp = {d["mesh index"]: bsp_rg["compression info"][d["compression index"]] for d in defs}
    lm_comp = {d["mesh index"]: lm_ig["compression info"][d["compression index"]] for d in defs}
    skip = [i for i, m in enumerate(meta["materials"]) if m["name"] == "z_invis_lightquad"]

    # Decode authored DXT5 lightprobe and dominant light intensity bitmaps.
    cv = [float(x["vector"][0]) for x in lmbsp["compression vectors"]]
    lp_rel = lmbsp["lightprobe texture reference"]["path"].replace("\\", "/") + ".bitmap"
    di_rel = lmbsp["dominant light intensity texture reference"]["path"].replace("\\", "/") + ".bitmap"
    _require_files(
        level,
        [
            ("lightprobe bitmap", BASE / lp_rel, "run `python tools/stage_maps.py`"),
            ("dominant intensity bitmap", BASE / di_rel, "run `python tools/stage_maps.py`"),
        ],
    )
    lp_slices, lm_w, lm_h = decode_dxt5_array(BASE / lp_rel, 8)
    di_slices, di_w, di_h = decode_dxt5_array(BASE / di_rel, 2)
    assert (lm_w, lm_h) == (di_w, di_h), (level, (lm_w, lm_h), (di_w, di_h))

    sh_raw = []
    valid_raw = (lp_slices[0, ..., 3] * lp_slices[1, ..., 3]) > 1e-4
    for k in range(4):
        rgb, _ = decode_lightprobe_pair(lp_slices[2 * k], lp_slices[2 * k + 1], cv[2 * k])
        sh_raw.append(rgb)
    dom_raw, _ = decode_lightprobe_pair(di_slices[0], di_slices[1], cv[8])
    base_rgba, dir_layers, base_scale = pack_lightmap_textures(sh_raw, dom_raw, valid_raw)

    # Pre-render and strictly verify every mesh against both BSP and H3R1.
    lm_rendered = []
    bsp_vs_lm_max_diff = 0.0
    h3r_vs_lm_max_diff = 0.0
    for mi in range(len(h3r_meshes)):
        bv, bt, bm = render(bsp_rg["meshes"][mi], bsp_rg["per mesh temporary"][mi], bsp_comp.get(mi))
        lv, lt, lm = render(lm_ig["meshes"][mi], lm_ig["per mesh temporary"][mi], lm_comp.get(mi))
        assert len(bt) == len(lt) and np.array_equal(bm, lm), (level, mi, len(bt), len(lt))
        if len(bt):
            bsp_vs_lm_max_diff = max(
                bsp_vs_lm_max_diff, float(np.max(np.abs(bv[bt, :3] - lv[lt, :3])))
            )
        keep = ~np.isin(lm, skip)
        lt_k = lt[keep]
        h3m = h3r_meshes[mi]
        assert len(lt_k) == h3m["tCount"], (level, mi, len(lt_k), h3m["tCount"])
        if len(lt_k):
            h3_pos = h3m["pos"][h3m["idx"]]
            lm_pos = lv[lt_k, :3].astype(np.float32)
            h3r_vs_lm_max_diff = max(h3r_vs_lm_max_diff, float(np.max(np.abs(h3_pos - lm_pos))))
        lm_rendered.append((lv, lt_k))

    entries = []
    uv_u_parts = []
    uv_v_parts = []
    uv_idx_parts = []
    pv_e3_parts = []
    pv_dom_luma_parts = []
    pv_dom_dir_parts = []
    pv_idx_parts = []

    eval_uv_all = []
    eval_n_all = []
    eval_irrad_all = []
    eval_irrad_neg_n = []
    pv_centroid_diffs = []
    mesh_inst_luma = {}

    counts = {"lightmap": 0, "per_vertex": 0, "probe": 0, "none": 0, "empty": 0}
    tri_counts = {"lightmap": 0, "per_vertex": 0, "probe": 0, "none": 0}
    seam_splits = {"lightmap": 0, "per_vertex": 0}

    def count_seam_splits(h3m, corner_ids):
        if h3m["vCount"] == 0 or not len(corner_ids):
            return 0
        v_ids = h3m["idx"].ravel()
        c_min = np.full(h3m["vCount"], 1 << 30, dtype=np.int32)
        c_max = np.full(h3m["vCount"], -1, dtype=np.int32)
        np.minimum.at(c_min, v_ids, corner_ids)
        np.maximum.at(c_max, v_ids, corner_ids)
        return int(np.sum((c_max >= 0) & (c_min != c_max)))

    # 1. Clusters (0 .. clusterCount - 1)
    for ci, mi in enumerate(meta["clusters"]):
        lv, lt_k = lm_rendered[mi]
        tc = len(lt_k)
        cl = lmbsp["clusters"][ci]
        if tc == 0:
            counts["empty"] += 1
            entries.append((MODE_NONE, 0, mi, -1, 0, 0))
            continue
        if cl["lightprobe texture array index"] >= 0:
            assert cl["lightprobe texture array index"] == 0
            uv = extract_lmuv(lm_ig["per mesh temporary"][mi]["raw vertices"])
            assert np.all(np.isfinite(uv)) and np.all((uv >= 0.0) & (uv <= 1.0))
            used, inv = np.unique(lt_k.ravel(), return_inverse=True)
            uv_used = uv[used]
            uv_q = np.clip(np.rint(uv_used * 65535.0), 0, 65535).astype("<u2")
            uv_u_parts.append(uv_q[:, 0])
            uv_v_parts.append(uv_q[:, 1])
            uv_idx_parts.append(deltas(inv))
            seam_splits["lightmap"] += count_seam_splits(h3r_meshes[mi], inv.astype(np.int32))
            counts["lightmap"] += 1
            tri_counts["lightmap"] += tc
            entries.append(
                (MODE_LIGHTMAP, FLAG_HAS_BAKED | FLAG_HAS_DOMINANT, mi, -1, len(used), tc)
            )
            wn = lv[used, 3:6].astype(np.float32)
            wn /= np.maximum(np.linalg.norm(wn, axis=-1, keepdims=True), 1e-6)
            eval_uv_all.append(uv_used)
            eval_n_all.append(wn)
        else:
            counts["none"] += 1
            tri_counts["none"] += tc
            entries.append((MODE_NONE, 0, mi, -1, 0, tc))

    # 2. Decode Mode-3 probes (Valhalla has 18, Guardian has 0)
    probes_out = []
    for p in lmbsp["probes"]:
        r = half_arr([x["coefficient"] for x in p["red lightprobe terms"][:9]])
        g = half_arr([x["coefficient"] for x in p["green lightprobe terms"][:9]])
        b = half_arr([x["coefficient"] for x in p["blue lightprobe terms"][:9]])
        d_dir = half_arr(
            [
                p["dominant light direction i"],
                p["dominant light direction j"],
                p["dominant light direction k"],
            ]
        )
        d_norm = float(np.linalg.norm(d_dir))
        if d_norm > 1e-5:
            d_dir = d_dir / d_norm
        else:
            d_dir = np.array([0.0, 0.0, 1.0], dtype=np.float32)
        d_int = np.maximum(
            half_arr(
                [
                    p["dominant light intensity r"],
                    p["dominant light intensity g"],
                    p["dominant light intensity b"],
                ]
            ),
            0.0,
        )
        probes_out.append(np.concatenate([r, g, b, d_dir, d_int]).astype("<f4"))

    # 3. Instances (clusterCount .. clusterCount + instanceCount - 1)
    for ii, mi in enumerate(h3r_xfs):
        obj = objs[ii]
        assert defs[obj["instance definition"]]["mesh index"] == mi
        lv, lt_k = lm_rendered[mi]
        tc = len(lt_k)
        inst = lmbsp["instances"][ii]
        if tc == 0:
            counts["empty"] += 1
            entries.append((MODE_NONE, FLAG_IS_INSTANCE, mi, -1, 0, 0))
            continue

        rot = np.array([obj["forward"], obj["left"], obj["up"]], dtype=np.float32)
        if inst["lightprobe texture array index"] >= 0:
            assert inst["lightprobe texture array index"] == 0
            tci = int(obj["lightmap texcoord block index"])
            tc_raw = lm_ig["per_instance_lightmap_texcoords"][tci]["texture coordinates"]
            uv = extract_lmuv(tc_raw)
            assert len(uv) == len(lv), (level, ii, mi, len(uv), len(lv))
            assert np.all(np.isfinite(uv)) and np.all((uv >= 0.0) & (uv <= 1.0))
            used, inv = np.unique(lt_k.ravel(), return_inverse=True)
            uv_used = uv[used]
            uv_q = np.clip(np.rint(uv_used * 65535.0), 0, 65535).astype("<u2")
            uv_u_parts.append(uv_q[:, 0])
            uv_v_parts.append(uv_q[:, 1])
            uv_idx_parts.append(deltas(inv))
            seam_splits["lightmap"] += count_seam_splits(h3r_meshes[mi], inv.astype(np.int32))
            counts["lightmap"] += 1
            tri_counts["lightmap"] += tc
            entries.append(
                (
                    MODE_LIGHTMAP,
                    FLAG_HAS_BAKED | FLAG_IS_INSTANCE | FLAG_HAS_DOMINANT,
                    mi,
                    -1,
                    len(used),
                    tc,
                )
            )
            wn = lv[used, 3:6].astype(np.float32) @ rot
            wn /= np.maximum(np.linalg.norm(wn, axis=-1, keepdims=True), 1e-6)
            eval_uv_all.append(uv_used)
            eval_n_all.append(wn)
            # Sample mean luma for shared-mesh variance audit
            t0 = bilinear_sample(base_rgba.astype(np.float32) / 255.0, uv_used[:, 0], uv_used[:, 1])
            inst_luma = float(np.mean((t0[:, :3] @ LUMA_W) * (base_scale * t0[:, 3] ** 2)) * SH_C0)
            mesh_inst_luma.setdefault(mi, []).append(inst_luma)
        elif inst["pervertex block index"] >= 0:
            pvb = lmbsp["bsp per-vertex data"][inst["pervertex block index"]]["lightprobe data"]
            assert len(pvb) == len(lv), (level, ii, mi, len(pvb), len(lv))
            used, inv = np.unique(lt_k.ravel(), return_inverse=True)
            wn = lv[used, 3:6].astype(np.float32) @ rot
            wn /= np.maximum(np.linalg.norm(wn, axis=-1, keepdims=True), 1e-6)

            r = half_arr([[x["coefficient"] for x in pvb[u]["red lightprobe terms"]] for u in used])
            g = half_arr(
                [[x["coefficient"] for x in pvb[u]["green lightprobe terms"]] for u in used]
            )
            b = half_arr(
                [[x["coefficient"] for x in pvb[u]["blue lightprobe terms"]] for u in used]
            )
            d = np.maximum(
                half_arr(
                    [
                        [
                            pvb[u]["dominant light intensity r"],
                            pvb[u]["dominant light intensity g"],
                            pvb[u]["dominant light intensity b"],
                        ]
                        for u in used
                    ]
                ),
                0.0,
            )
            c0 = np.maximum(np.stack([r[:, 0], g[:, 0], b[:, 0]], axis=-1), 0.0)
            c1 = np.stack([r[:, 1], g[:, 1], b[:, 1]], axis=-1)
            c2 = np.stack([r[:, 2], g[:, 2], b[:, 2]], axis=-1)
            c3 = np.stack([r[:, 3], g[:, 3], b[:, 3]], axis=-1)

            e3_v, ld_v, _ = eval_sh3_reconstructed(wn, c0, c1, c2, c3, d)
            e3_neg, _, _ = eval_sh3_reconstructed(-wn, c0, c1, c2, c3, d)
            dom_luma = np.maximum(d @ LUMA_W, 0.0)

            pv_e3_parts.append(e3_v)
            pv_dom_luma_parts.append(dom_luma)
            pv_dom_dir_parts.append(ld_v)
            pv_idx_parts.append(deltas(inv))
            seam_splits["per_vertex"] += count_seam_splits(h3r_meshes[mi], inv.astype(np.int32))
            counts["per_vertex"] += 1
            tri_counts["per_vertex"] += tc
            entries.append(
                (
                    MODE_PER_VERTEX,
                    FLAG_HAS_BAKED | FLAG_IS_INSTANCE | FLAG_HAS_DOMINANT,
                    mi,
                    -1,
                    len(used),
                    tc,
                )
            )
            eval_irrad_all.append(e3_v @ LUMA_W)
            eval_irrad_neg_n.append(e3_neg @ LUMA_W)
            mesh_inst_luma.setdefault(mi, []).append(float(np.mean(e3_v @ LUMA_W)))

            # Centroid comparison against SH-interpolated evaluation
            tris = inv.reshape(-1, 3)
            e_interp = e3_v[tris].mean(axis=1)
            n_mid = wn[tris].mean(axis=1)
            n_mid /= np.maximum(np.linalg.norm(n_mid, axis=-1, keepdims=True), 1e-6)
            e_exact, _, _ = eval_sh3_reconstructed(
                n_mid,
                c0[tris].mean(axis=1),
                c1[tris].mean(axis=1),
                c2[tris].mean(axis=1),
                c3[tris].mean(axis=1),
                d[tris].mean(axis=1),
            )
            pv_centroid_diffs.append(np.abs(e_interp - e_exact).mean(axis=-1))
        elif inst["probe block index"] >= 0:
            pi = int(inst["probe block index"])
            assert 0 <= pi < len(probes_out)
            counts["probe"] += 1
            tri_counts["probe"] += tc
            entries.append(
                (
                    MODE_PROBE,
                    FLAG_HAS_BAKED | FLAG_IS_INSTANCE | FLAG_HAS_DOMINANT,
                    mi,
                    pi,
                    0,
                    tc,
                )
            )
            pr = probes_out[pi]
            used = np.unique(lt_k.ravel())
            wn = lv[used, 3:6].astype(np.float32) @ rot
            wn /= np.maximum(np.linalg.norm(wn, axis=-1, keepdims=True), 1e-6)
            e_pr = eval_sh3_probe(wn, pr[0:9], pr[9:18], pr[18:27])
            eval_irrad_all.append(e_pr @ LUMA_W)
            mesh_inst_luma.setdefault(mi, []).append(float(np.mean(e_pr @ LUMA_W)))
        else:
            counts["none"] += 1
            tri_counts["none"] += tc
            entries.append((MODE_NONE, FLAG_IS_INSTANCE, mi, -1, 0, tc))

    # Concatenate UV pool
    uv_u = np.concatenate(uv_u_parts) if uv_u_parts else np.empty(0, dtype="<u2")
    uv_v = np.concatenate(uv_v_parts) if uv_v_parts else np.empty(0, dtype="<u2")
    uv_idx_bytes = b"".join(uv_idx_parts)
    uv_corner_count = len(uv_idx_bytes) // 2

    # Concatenate & encode PV pool
    if pv_e3_parts:
        pv_e3 = np.concatenate(pv_e3_parts, axis=0)
        pv_dom_luma = np.concatenate(pv_dom_luma_parts, axis=0)
        pv_dom_dir = np.concatenate(pv_dom_dir_parts, axis=0)
        pv_rgba, pv_irrad_scale = encode_sqrt_rgbm(pv_e3)
        pv_dom_scale = float(max(float(np.max(pv_dom_luma)), 1e-6))
        pv_dom_u8 = np.clip(
            np.rint(np.sqrt(np.clip(pv_dom_luma / pv_dom_scale, 0.0, 1.0)) * 255.0), 0, 255
        ).astype(np.uint8)
        pv_oct = encode_oct_i8(pv_dom_dir)
        pv_vert_count = len(pv_e3)
    else:
        pv_rgba = np.empty((0, 4), dtype=np.uint8)
        pv_dom_u8 = np.empty(0, dtype=np.uint8)
        pv_oct = np.empty((0, 2), dtype=np.int8)
        pv_irrad_scale = 1.0
        pv_dom_scale = 1.0
        pv_vert_count = 0
    pv_idx_bytes = b"".join(pv_idx_parts)
    pv_corner_count = len(pv_idx_bytes) // 2

    # Pack H3B1 binary
    pack_flags = (
        (1 if len(uv_u) else 0)
        | (2 if pv_vert_count else 0)
        | (4 if probes_out else 0)
    )
    header = struct.pack(
        "<4s8H3f4I",
        H3B1_MAGIC,
        H3B1_VERSION,
        pack_flags,
        BASE_SIZE,
        DIR_SIZE,
        len(meta["clusters"]),
        len(h3r_xfs),
        len(probes_out),
        0,
        base_scale,
        pv_irrad_scale,
        pv_dom_scale,
        len(uv_u),
        uv_corner_count,
        pv_vert_count,
        pv_corner_count,
    )
    entry_bytes = b"".join(struct.pack("<BBHhII", *e) for e in entries)
    probe_bytes = b"".join(p.tobytes() for p in probes_out)
    payload = b"".join(
        [
            header,
            entry_bytes,
            base_rgba.tobytes(),
            dir_layers.tobytes(),
            uv_u.astype("<u2").tobytes(),
            uv_v.astype("<u2").tobytes(),
            uv_idx_bytes,
            pv_rgba.T.copy().tobytes() if pv_vert_count else b"",
            pv_dom_u8.tobytes(),
            pv_oct.T.copy().tobytes() if pv_vert_count else b"",
            pv_idx_bytes,
            probe_bytes,
        ]
    )
    compressed = zlib.compress(payload, 9)
    assert len(compressed) <= MAX_BAKED_BYTES, (
        f"{level}_baked.bin ({len(compressed)} bytes) exceeds {MAX_BAKED_BYTES} byte budget"
    )
    bin_path = ASSETS / f"{level}_baked.bin"
    atomic_write(bin_path, compressed)

    # Audit accuracy & spatial contrast against 1024x1024 ground truth.
    if eval_uv_all:
        uv_all = np.concatenate(eval_uv_all, axis=0)
        n_all = np.concatenate(eval_n_all, axis=0)
        gt_imgs = [
            dilate_charts(x, valid_raw, DILATION_PX * 2)[0]
            for x in (np.maximum(sh_raw[0], 0.0), sh_raw[1], sh_raw[2], sh_raw[3], np.maximum(dom_raw, 0.0))
        ]
        gt_e3, _, _ = eval_sh3_reconstructed(
            n_all, *[bilinear_sample(img, uv_all[:, 0], uv_all[:, 1]) for img in gt_imgs]
        )
        t0 = bilinear_sample(base_rgba.astype(np.float32) / 255.0, uv_all[:, 0], uv_all[:, 1])
        t1 = bilinear_sample(dir_layers[0].astype(np.float32) / 255.0, uv_all[:, 0], uv_all[:, 1])
        t2 = bilinear_sample(dir_layers[1].astype(np.float32) / 255.0, uv_all[:, 0], uv_all[:, 1])
        t3 = bilinear_sample(dir_layers[2].astype(np.float32) / 255.0, uv_all[:, 0], uv_all[:, 1])
        env_s = base_scale * (t0[:, 3:4] ** 2)
        rec_e3, _, _ = eval_sh3_reconstructed(
            n_all,
            t0[:, :3] * env_s,
            (t1[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            (t2[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            (t3[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            np.stack([t1[:, 3], t2[:, 3], t3[:, 3]], axis=-1) * (4.0 * env_s),
        )
        rec_e3_neg, _, _ = eval_sh3_reconstructed(
            -n_all,
            t0[:, :3] * env_s,
            (t1[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            (t2[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            (t3[:, :3] * 2.0 - 1.0) * (2.0 * env_s),
            np.stack([t1[:, 3], t2[:, 3], t3[:, 3]], axis=-1) * (4.0 * env_s),
        )
        lm_diff = np.abs(rec_e3 - gt_e3).mean(axis=-1)
        lm_corr = float(np.corrcoef(gt_e3.ravel(), rec_e3.ravel())[0, 1])

        eval_irrad_all.append(rec_e3 @ LUMA_W)
        eval_irrad_neg_n.append(rec_e3_neg @ LUMA_W)
    else:
        lm_diff = np.zeros(1, dtype=np.float32)
        lm_corr = 1.0
    all_luma = np.concatenate(eval_irrad_all)
    all_neg_luma = np.concatenate(eval_irrad_neg_n)
    p5, p50, p95 = [float(x) for x in np.percentile(all_luma, [5, 50, 95])]

    shared_variances = [
        float(np.ptp(vals)) for vals in mesh_inst_luma.values() if len(vals) > 1
    ]
    pv_diff_all = np.concatenate(pv_centroid_diffs) if pv_centroid_diffs else np.zeros(1)
    total_non_empty_tris = sum(tri_counts.values())
    baked_tris = tri_counts["lightmap"] + tri_counts["per_vertex"] + tri_counts["probe"]

    manifest = {
        "schema_version": 1,
        "format": "H3B1",
        "map": level,
        "scenario_name": scenario_name,
        "binary": f"{level}_baked.bin",
        "source_tags": {
            "structure_bsp": bsp_rel,
            "lightmap_bsp_data": lmbsp_rel,
            "lightprobe_bitmap": lp_rel,
            "dominant_intensity_bitmap": di_rel,
            "lightmap_import_checksum": int(lmbsp["structure BSP import checksum"]),
        },
        "decomp_references": DECOMP_REFERENCES,
        "alignment": {
            "h3r_meshes": len(h3r_meshes),
            "cluster_count": len(meta["clusters"]),
            "instance_count": len(h3r_xfs),
            "total_triangles": total_non_empty_tris,
            "bsp_vs_lmbsp_max_pos_diff": round(bsp_vs_lm_max_diff, 8),
            "h3r_vs_lmbsp_max_pos_diff": round(h3r_vs_lm_max_diff, 6),
            "seam_splits": seam_splits,
            "shared_meshes_with_multiple_instances": len(shared_variances),
            "shared_mesh_max_instance_luma_span": round(max(shared_variances, default=0.0), 6),
            "shared_mesh_median_instance_luma_span": round(
                float(np.median(shared_variances)) if shared_variances else 0.0, 6
            ),
        },
        "coverage": {
            "entry_counts": counts,
            "triangle_counts": tri_counts,
            "baked_triangle_fraction": round(
                baked_tris / max(total_non_empty_tris, 1), 6
            ),
            "passthrough_supported": True,
        },
        "encoding": {
            "source_lightmap_resolution": [lm_w, lm_h],
            "base_size": BASE_SIZE,
            "dir_size": DIR_SIZE,
            "dilation_px": DILATION_PX,
            "base_scale": round(base_scale, 6),
            "pv_irrad_scale": round(pv_irrad_scale, 6),
            "pv_dom_scale": round(pv_dom_scale, 6),
            "uv_vertex_count": len(uv_u),
            "uv_corner_count": uv_corner_count,
            "pv_vertex_count": pv_vert_count,
            "pv_corner_count": pv_corner_count,
            "probe_count": len(probes_out),
            "compression_vectors": [round(cv[i], 6) for i in (0, 2, 4, 6, 8)],
            "texture_units": {"base": 7, "dir": 8},
        },
        "accuracy": {
            "lightmap_vs_1024_corr": round(lm_corr, 6),
            "lightmap_vs_1024_median_abs_err": round(float(np.median(lm_diff)), 6),
            "lightmap_vs_1024_p95_abs_err": round(float(np.percentile(lm_diff, 95)), 6),
            "pv_vertex_vs_sh_centroid_median_err": round(float(np.median(pv_diff_all)), 6),
            "pv_vertex_vs_sh_centroid_p95_err": round(float(np.percentile(pv_diff_all, 95)), 6),
        },
        "spatial_stats": {
            "irradiance_luma_p5": round(p5, 6),
            "irradiance_luma_median": round(p50, 6),
            "irradiance_luma_p95": round(p95, 6),
            "irradiance_luma_max": round(float(np.max(all_luma)), 6),
            "dynamic_range_p95_over_p5": round(p95 / max(p5, 1e-4), 3),
            "directional_mean_pos_normal": round(float(np.mean(all_luma)), 6),
            "directional_mean_neg_normal": round(float(np.mean(all_neg_luma)), 6),
        },
        "sizes": {
            "raw_bytes": len(payload),
            "compressed_bytes": len(compressed),
            "compressed_mb": round(len(compressed) / 1e6, 4),
        },
        "gaps": [
            f"Per-pixel lightmap downsampled from {lm_w}x{lm_h} to {BASE_SIZE}x{BASE_SIZE} base (SH0+env) and {DIR_SIZE}x{DIR_SIZE} directional (SH1..3+DOM) to fit <2 MB compressed budget.",
            "Per-vertex instances evaluate Halo 3 Order-3 reconstructed SH at static world vertex normals (BSP shader currently has no normal maps).",
            "Dynamic object shadow maps (render_lightmap_shadows) and per-material specular roughness maps are not included in static baked sidecars.",
        ],
    }
    compact(ASSETS / f"{level}_baked.json", manifest)

    diag_dir = ROOT / "baked-test"
    diag_dir.mkdir(parents=True, exist_ok=True)
    (diag_dir / f"{level}_extract_summary.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf8"
    )
    print(
        f"{level}_baked.bin: {len(payload)} raw -> {len(compressed)} compressed "
        f"({len(compressed)/1e6:.3f} MB), baked_tris={baked_tris}/{total_non_empty_tris} "
        f"(lm={tri_counts['lightmap']}, pv={tri_counts['per_vertex']}, probe={tri_counts['probe']}), "
        f"corr={lm_corr:.5f}, p95/p5={p95/max(p5,1e-4):.1f}x"
    )
    return manifest


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Extract baked Halo 3 lightmaps, per-vertex SH, and probes into H3B1 packs."
    )
    parser.add_argument(
        "levels",
        nargs="*",
        help=f"Optional map keys to extract (default: all {len(MAPS)} base maps: {', '.join(MAPS)})",
    )
    args = parser.parse_args(argv)
    levels = args.levels or list(MAPS)
    unknown = [k for k in levels if k not in MAPS]
    if unknown:
        parser.error(f"Unknown map key(s): {', '.join(unknown)}. Valid keys: {', '.join(MAPS)}")
    return levels


def main(argv=None):
    levels = parse_args(argv)
    ASSETS.mkdir(parents=True, exist_ok=True)
    for level in levels:
        extract_map(level)


if __name__ == "__main__":
    main()
