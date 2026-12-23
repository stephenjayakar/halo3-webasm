"""Extract Halo 3 Spartan armor & visor shader surfaces, maps, and section runs.

Reads local staged tags and extracts missing armor bitmaps / option defaults /
default_dynamic_cube_map from H3EK.7z into isolated work/armor_surfaces/stage/.
Never modifies existing packs (armor.bin, models.bin, profile.png) or Steam.

Outputs:
  - web/assets/armor_surfaces.json  Manifest of 27 surfaces, 35 section runs,
                                    texture layers, cubemap info, and missing refs.
  - web/assets/armor_surfaces.bin   Zlib-compressed H3AS pack containing RGBA32F
                                    material table, SRGB8_ALPHA8 color layers,
                                    linear RG8 bump / RGBA8 change-color layers,
                                    and prefiltered default_dynamic_cube_map mips.
"""

import json
import struct
import subprocess
import zlib

import numpy as np
from blam import BASE, Tag, compact
from geometry import render
from PIL import Image
from stage import ARCHIVE, ASSETS, EXE, ROOT, atomic_write, members

MAGIC = b"H3AS"
SCHEMA_VERSION = 1
TILE_SIZE = 256
COLUMNS = 9

MODEL_PATH = BASE / "objects/characters/masterchief/mp_masterchief/mp_masterchief.render_model"
ARMOR_JSON = ASSETS / "armor.json"
MANIFEST_JSON = ASSETS / "models_manifest.json"
DEFAULT_CUBEMAP = "shaders/default_bitmaps/bitmaps/default_dynamic_cube_map"

SCRATCH = ROOT / "armor_surfaces"
SCRATCH_STAGE = SCRATCH / "stage"
SCRATCH_TAGS = SCRATCH_STAGE / "tags"

OPTION_TAGS = (
    "shaders/shader_options/albedo_default",
    "shaders/shader_options/albedo_two_change_color",
    "shaders/shader_options/albedo_four_change_color",
    "shaders/shader_options/bump_default",
    "shaders/shader_options/bump_detail",
    "shaders/shader_options/material_cook_torrance_option",
    "shaders/shader_options/material_diffuse_only",
    "shaders/shader_options/env_map_dynamic",
    "shaders/shader_options/illum_times_diffuse",
)

SOURCES = {
    "albedo_hlsl": "shaders/albedo_fx.hlsl_include",
    "bump_hlsl": "shaders/bump_mapping_fx.hlsl_include",
    "specular_mask_hlsl": "shaders/specular_mask_fx.hlsl_include",
    "cook_torrance_hlsl": "shaders/cook_torrance_fx.hlsl_include",
    "environment_mapping_hlsl": "shaders/environment_mapping_fx.hlsl_include",
    "simple_lights_hlsl": "shaders/simple_lights_fx.hlsl_include",
    "self_illumination_hlsl": "shaders/self_illumination_fx.hlsl_include",
    "entry_points_hlsl": "shaders/entry_points_fx.hlsl_include",
    "spherical_harmonics_hlsl": "shaders/spherical_harmonics_fx.hlsl_include",
    "render_method_submit_cpp": "source/render_methods/render_method_submit.cpp",
    "render_lights_cpp": "source/render/render_lights.cpp",
    "lighting_interface_cpp": "source/render/lighting_interface.cpp",
    "textures_cache_cpp": "source/rasterizer/rasterizer_textures_cache.cpp",
    "static_lighting_cpp": "source/render/render_objects_static_lighting.cpp",
    "render_model": "objects/characters/masterchief/mp_masterchief/mp_masterchief.render_model",
    "default_cubemap": DEFAULT_CUBEMAP,
}


def srgb_to_linear(x):
    arr = np.asarray(x, dtype=np.float64)
    return np.where(arr <= 0.04045, arr / 12.92, ((arr + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x):
    arr = np.clip(np.asarray(x, dtype=np.float64), 0.0, 1.0)
    return np.where(arr <= 0.0031308, arr * 12.92, 1.055 * (arr ** (1.0 / 2.4)) - 0.055)


def resolve_tag(rel):
    p = BASE / rel
    if p.is_file():
        return p
    p2 = SCRATCH_TAGS / rel
    if p2.is_file():
        return p2
    return None


def ensure_tags(rel_paths):
    missing = [r for r in sorted(set(rel_paths)) if resolve_tag(r) is None]
    if not missing:
        return []
    avail = set(members())
    extractable = []
    absent = []
    for rel in missing:
        member = "tags\\" + rel.replace("/", "\\")
        if member in avail:
            extractable.append(member)
        else:
            absent.append(rel)
    if extractable:
        SCRATCH_STAGE.mkdir(parents=True, exist_ok=True)
        sel = SCRATCH / "extract_list.txt"
        sel.write_text("\n".join(extractable), encoding="utf8")
        subprocess.run(
            [
                str(EXE),
                "x",
                str(ARCHIVE),
                "@" + str(sel.resolve()),
                "-o" + str(SCRATCH_STAGE.resolve()),
                "-aoa",
                "-bsp0",
            ],
            check=True,
        )
        for member in extractable:
            assert (SCRATCH_STAGE / member).is_file(), f"Extraction failed: {member}"
    return absent


def load_option_defaults():
    ensure_tags([f"{opt}.render_method_option" for opt in OPTION_TAGS])
    out = {}
    for opt in OPTION_TAGS:
        p = resolve_tag(f"{opt}.render_method_option")
        assert p is not None, f"Missing option tag: {opt}"
        t = Tag(p).parse()
        params = {}
        for prm in t["parameters"]:
            c = prm["default color"]
            rgb = [(c >> 16) & 255, (c >> 8) & 255, c & 255] if c else None
            params[prm["parameter name"]] = {
                "real": round(float(prm["default real value"]), 6),
                "rgb": rgb,
                "bitmap": prm["default bitmap"]["path"].replace("\\", "/") if prm["default bitmap"] else None,
            }
        out[opt.split("/")[-1]] = params
    return out


def parse_color_anim(param):
    for anim in reversed(param["animated parameters"]):
        if anim["type"] == 1:
            b = bytes(anim["function"]["data"])
            if len(b) >= 8:
                return [int(b[6]), int(b[5]), int(b[4])]
    return None


def parse_real_anim(param, anim_type=0):
    for anim in reversed(param["animated parameters"]):
        if anim["type"] == anim_type:
            b = bytes(anim["function"]["data"])
            if len(b) >= 8 and b[0] == 1:
                return round(float(struct.unpack_from("<f", b, 4)[0]), 6)
    return None


def parse_uv_scale(param):
    sx = sy = 1.0
    for anim in param["animated parameters"]:
        b = bytes(anim["function"]["data"])
        if len(b) >= 8 and b[0] == 1:
            v = float(struct.unpack_from("<f", b, 4)[0])
            if anim["type"] == 2:
                sx = sy = v
            elif anim["type"] == 3:
                sx = v
            elif anim["type"] == 4:
                sy = v
    return round(sx, 6), round(sy, 6)


def decode_bc5_snorm(buf, w, h):
    """Decode Halo 3 DXN (format 33) signed BC5 normal map to float32 XY in [-1, 1]."""
    bx, by = (w + 3) // 4, (h + 3) // 4
    blocks = np.frombuffer(buf[: bx * by * 16], dtype=np.uint8).reshape(by, bx, 2, 8)
    out = np.empty((by * 4, bx * 4, 2), dtype=np.float32)
    shifts = np.arange(16, dtype=np.uint64) * np.uint64(3)
    for ch in range(2):
        blk = blocks[:, :, ch, :]
        e0 = np.maximum(blk[:, :, 0].view(np.int8).astype(np.float32), -127.0) / 127.0
        e1 = np.maximum(blk[:, :, 1].view(np.int8).astype(np.float32), -127.0) / 127.0
        bits = np.zeros((by, bx), dtype=np.uint64)
        for k in range(6):
            bits |= blk[:, :, 2 + k].astype(np.uint64) << np.uint64(8 * k)
        idx = ((bits[:, :, None] >> shifts) & np.uint64(7)).astype(np.int32)
        pal = np.empty((by, bx, 8), dtype=np.float32)
        pal[:, :, 0] = e0
        pal[:, :, 1] = e1
        gt = e0 > e1
        for k in range(6):
            w0, w1 = (6 - k) / 7.0, (1 + k) / 7.0
            pal[:, :, 2 + k] = np.where(gt, w0 * e0 + w1 * e1, 0.0)
        for k in range(4):
            w0, w1 = (4 - k) / 5.0, (1 + k) / 5.0
            pal[:, :, 2 + k] = np.where(gt, pal[:, :, 2 + k], w0 * e0 + w1 * e1)
        pal[:, :, 6] = np.where(gt, pal[:, :, 6], -1.0)
        pal[:, :, 7] = np.where(gt, pal[:, :, 7], 1.0)
        vals = (
            np.take_along_axis(pal, idx, axis=2)
            .reshape(by, bx, 4, 4)
            .transpose(0, 2, 1, 3)
            .reshape(by * 4, bx * 4)
        )
        out[:, :, ch] = vals
    return out[:h, :w, :]


def decode_rgba_bitmap(rel):
    p = resolve_tag(rel + ".bitmap")
    assert p is not None, f"Missing bitmap: {rel}"
    bm = Tag(p).parse()
    b0 = bm["bitmaps"][0]
    w, h, fmt, curve = int(b0["width"]), int(b0["height"]), int(b0["format"]), int(b0["curve"])
    buf = bm["processed pixel data"][b0["pixels offset"] :]
    if fmt == 11:
        img = Image.frombytes("RGBA", (w, h), buf, "raw", "BGRA")
    elif fmt == 10:
        img = Image.frombytes("RGB", (w, h), buf, "raw", "BGRX").convert("RGBA")
    elif fmt in (14, 15, 16):
        bc = {14: 1, 15: 2, 16: 3}[fmt]
        img = Image.frombytes("RGBA", (w, h), buf, "bcn", (bc,))
    else:
        raise ValueError(f"Unsupported RGBA bitmap format {fmt} in {rel}")
    return img, curve


def pack_color_layer(rel):
    """Return TILE_SIZE x TILE_SIZE RGBA8 bytes for GL_SRGB8_ALPHA8 (linear alpha)."""
    img, curve = decode_rgba_bitmap(rel)
    channels = [ch.resize((TILE_SIZE, TILE_SIZE), Image.Resampling.LANCZOS) for ch in img.split()]
    arr = np.stack([np.asarray(ch, dtype=np.uint8) for ch in channels], axis=2)
    # rasterizer_textures_cache.cpp:41: color_srgb = curve == 1 || curve == 5.
    # For curve == 3 (linear), encode RGB to sRGB so SRGB8_ALPHA8 decodes back to linear.
    if curve == 3:
        lut = np.rint(linear_to_srgb(np.arange(256) / 255.0) * 255.0).astype(np.uint8)
        arr[:, :, :3] = lut[arr[:, :, :3]]
    elif curve == 2:
        lut = np.rint(linear_to_srgb((np.arange(256) / 255.0) ** 2.0) * 255.0).astype(np.uint8)
        arr[:, :, :3] = lut[arr[:, :, :3]]
    return arr.tobytes()


def pack_bump_layer(rel):
    """Return TILE_SIZE x TILE_SIZE RG8 bytes encoding signed tangent XY in [-1, 1]."""
    p = resolve_tag(rel + ".bitmap")
    assert p is not None, f"Missing bump bitmap: {rel}"
    bm = Tag(p).parse()
    b0 = bm["bitmaps"][0]
    w, h, fmt = int(b0["width"]), int(b0["height"]), int(b0["format"])
    assert fmt == 33, f"Expected BC5_SNORM (33) for bump {rel}, got {fmt}"
    xy = decode_bc5_snorm(bm["processed pixel data"][b0["pixels offset"] :], w, h)
    # Resize each signed float channel independently so filtering stays in tangent space.
    ch0 = np.asarray(Image.fromarray(xy[:, :, 0], mode="F").resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BOX))
    ch1 = np.asarray(Image.fromarray(xy[:, :, 1], mode="F").resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BOX))
    rg = np.stack([ch0, ch1], axis=2)
    rg = np.clip(rg, -1.0, 1.0)
    return np.rint((rg * 0.5 + 0.5) * 255.0).astype(np.uint8).tobytes()


def pack_cc_layer(rel):
    """Return TILE_SIZE x TILE_SIZE linear RGBA8 bytes for change_color_map."""
    img, curve = decode_rgba_bitmap(rel)
    arr = np.asarray(img, dtype=np.uint8).copy()
    if curve in (1, 5):
        lut = np.rint(srgb_to_linear(np.arange(256) / 255.0) * 255.0).astype(np.uint8)
        arr[:, :, :3] = lut[arr[:, :, :3]]
    elif curve == 2:
        lut = np.rint(((np.arange(256) / 255.0) ** 2.0) * 255.0).astype(np.uint8)
        arr[:, :, :3] = lut[arr[:, :, :3]]
    resized = [
        np.asarray(Image.fromarray(arr[:, :, k]).resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BOX), dtype=np.uint8)
        for k in range(4)
    ]
    return np.stack(resized, axis=2).tobytes()


def pack_default_cubemap():
    """Decode prefiltered default_dynamic_cube_map.bitmap (64x64 BC3 RGBW, 7 mips, 6 faces/mip)."""
    ensure_tags([DEFAULT_CUBEMAP + ".bitmap"])
    p = resolve_tag(DEFAULT_CUBEMAP + ".bitmap")
    assert p is not None, f"Missing {DEFAULT_CUBEMAP}"
    bm = Tag(p).parse()
    b0 = bm["bitmaps"][0]
    side = int(b0["width"])
    mips = int(b0["mipmap count"]) + 1
    curve = int(b0["curve"])
    assert b0["type"] == 2 and b0["format"] == 16 and side == b0["height"] and curve == 1
    raw = bm["processed pixel data"][b0["pixels offset"] :]
    out = bytearray()
    off = 0
    for lod in range(mips):
        w = max(1, side >> lod)
        bw = max(1, (w + 3) // 4)
        face_bytes = bw * bw * 16
        for _face in range(6):
            # Pillow bcn(3) decodes block-padded 4x4 for sub-4px mips; crop to w x w.
            dec_w = max(4, w)
            img = Image.frombytes("RGBA", (dec_w, dec_w), raw[off : off + face_bytes], "bcn", (3,))
            if w < dec_w:
                img = img.crop((0, 0, w, w))
            out.extend(img.tobytes())
            off += face_bytes
    assert off == len(raw), (off, len(raw))
    return bytes(out), {"path": DEFAULT_CUBEMAP, "side": side, "mips": mips, "curve": curve}


def build():
    armor = json.loads(ARMOR_JSON.read_bytes())
    manifest = json.loads(MANIFEST_JSON.read_bytes())
    by_shader = {m["shader"].replace("\\", "/"): i for i, m in enumerate(manifest["materials"])}
    rm = Tag(MODEL_PATH).parse()
    rg = rm["render geometry"]
    opt_defaults = load_option_defaults()

    # 1. Discover all 27 unique shaders and exact per-section triangle runs.
    shader_order = []
    section_runs = []
    for sec in armor["sections"]:
        mi = sec["source_mesh"]
        _, tris, mats = render(rg["meshes"][mi], rg["per mesh temporary"][mi], rg["compression info"][0])
        assert len(tris) == sec["triangles"], (sec["index"], len(tris), sec["triangles"])
        runs = []
        if len(mats):
            cur, cnt = int(mats[0]), 1
            for x in mats[1:]:
                if int(x) == cur:
                    cnt += 1
                else:
                    runs.append((cnt, cur))
                    cur, cnt = int(x), 1
            runs.append((cnt, cur))
        packed_runs = []
        by_legacy = {}
        legacy_counts = {}
        for cnt, mat_idx in runs:
            sh_rel = rm["materials"][mat_idx]["render method"]["path"].replace("\\", "/")
            if sh_rel not in shader_order:
                shader_order.append(sh_rel)
            surf_id = shader_order.index(sh_rel)
            # Match extract_armor.py legacy fallback mapping for compatibility verification.
            sh_tag = sh_rel + (".shader" if (BASE / (sh_rel + ".shader")).is_file() else ".shader_decal")
            if sh_tag in by_shader:
                legacy_mat = by_shader[sh_tag]
            elif sh_rel.endswith("_visor"):
                legacy_mat = by_shader["objects/characters/masterchief/shaders/visor.shader"]
            else:
                legacy_mat = by_shader["objects/characters/masterchief/shaders/mp_masterchief.shader"]
            packed_runs.append([cnt, surf_id, legacy_mat])
            if cnt > legacy_counts.get(legacy_mat, -1):
                legacy_counts[legacy_mat] = cnt
                by_legacy[str(legacy_mat)] = surf_id
        # Detect if extract_armor.py merged adjacent runs with identical legacy_mat.
        merged = any(packed_runs[i][2] == packed_runs[i + 1][2] for i in range(len(packed_runs) - 1))
        section_runs.append(
            {
                "section": sec["index"],
                "region": sec["region"],
                "permutation": sec["permutation"],
                "source_mesh": mi,
                "triangles": sec["triangles"],
                "merged_legacy_run": merged,
                "runs": packed_runs,
                "by_legacy_mat": by_legacy,
            }
        )

    # 2. Parse all 27 shaders and extract active bitmaps.
    parsed_shaders = []
    active_bitmaps = set()
    all_referenced_bitmaps = set()
    for sh_rel in shader_order:
        p = BASE / (sh_rel + ".shader")
        is_decal = False
        if not p.is_file():
            p = BASE / (sh_rel + ".shader_decal")
            is_decal = True
        assert p.is_file(), sh_rel
        rm_data = Tag(p).parse()["render_method"]
        opts = [int(o["short"]) for o in rm_data["options"]]
        by_name = {}
        for prm in rm_data["parameters"]:
            by_name.setdefault(prm["parameter name"], []).append(prm)
            if prm["bitmap"]:
                all_referenced_bitmaps.add(prm["bitmap"]["path"].replace("\\", "/"))
        parsed_shaders.append((sh_rel, p.suffix, is_decal, opts, by_name))

    def get_bmp(by_name, name):
        for prm in reversed(by_name.get(name, [])):
            if prm["bitmap"]:
                return prm["bitmap"]["path"].replace("\\", "/"), parse_uv_scale(prm)
        return None, (1.0, 1.0)

    def get_color(by_name, name, default_rgb):
        for prm in reversed(by_name.get(name, [])):
            c = parse_color_anim(prm)
            if c is not None:
                return c
        return list(default_rgb)

    def get_real(by_name, name, default_val):
        for prm in reversed(by_name.get(name, [])):
            v = parse_real_anim(prm, 0)
            if v is not None:
                return v
            if prm["real"] != 0.0:
                return round(float(prm["real"]), 6)
        return float(default_val)

    def get_bool(by_name, name, default_val=False):
        for prm in reversed(by_name.get(name, [])):
            if prm["int/bool"]:
                return True
        return bool(default_val)

    # Identify active bitmaps required by active shader options.
    for sh_rel, _suf, is_decal, opts, by_name in parsed_shaders:
        if is_decal:
            if sh_rel.endswith("mp_personal_decals"):
                cc, _ = get_bmp(by_name, "change_color_map")
                if cc:
                    active_bitmaps.add(cc)
            continue
        for key in ("base_map", "detail_map"):
            bmp, _ = get_bmp(by_name, key)
            if bmp:
                active_bitmaps.add(bmp)
        if opts[0] in (3, 4):
            cc, _ = get_bmp(by_name, "change_color_map")
            if cc:
                active_bitmaps.add(cc)
        if opts[1] >= 1:
            bm, _ = get_bmp(by_name, "bump_map")
            if bm:
                active_bitmaps.add(bm)
        if opts[1] == 2:
            bd, _ = get_bmp(by_name, "bump_detail_map")
            if bd:
                active_bitmaps.add(bd)
        if opts[6] != 0:
            il, _ = get_bmp(by_name, "self_illum_map")
            if il:
                active_bitmaps.add(il)

    missing_active = ensure_tags([b + ".bitmap" for b in sorted(active_bitmaps)])
    assert not missing_active, f"Active armor bitmaps missing from H3EK: {missing_active}"

    # Audit unused/missing bitmap refs for transparent reporting.
    avail = set(members())
    missing_unused = sorted(
        b
        for b in all_referenced_bitmaps
        if b not in active_bitmaps
        and resolve_tag(b + ".bitmap") is None
        and ("tags\\" + b.replace("/", "\\") + ".bitmap") not in avail
    )

    # 3. Build deduplicated color and linear data texture arrays + RGBA32F param table.
    color_layers = []
    color_pixels = []
    data_layers = []
    data_kinds = []
    data_pixels = []

    def add_color(rel):
        if rel is None:
            return -1
        if rel not in color_layers:
            color_layers.append(rel)
            color_pixels.append(pack_color_layer(rel))
        return color_layers.index(rel)

    def add_data(rel, kind):
        if rel is None:
            return -1
        key = (rel, kind)
        for i, entry in enumerate(data_layers):
            if (entry["path"], entry["kind"]) == key:
                return i
        idx = len(data_layers)
        data_layers.append({"path": rel, "kind": kind})
        data_kinds.append(0 if kind == "bump" else 1)
        data_pixels.append(pack_bump_layer(rel) if kind == "bump" else pack_cc_layer(rel))
        return idx

    ct_def = opt_defaults["material_cook_torrance_option"]
    alb_def = opt_defaults["albedo_default"]
    env_def = opt_defaults["env_map_dynamic"]
    ill_def = opt_defaults["illum_times_diffuse"]

    params_table = np.zeros((len(parsed_shaders), COLUMNS, 4), dtype="<f4")
    surfaces_meta = []

    for idx, (sh_rel, suffix, is_decal, opts, by_name) in enumerate(parsed_shaders):
        name = sh_rel.split("/")[-1]
        is_visor = name == "visor" or name.endswith("_visor")

        if is_decal:
            albedo_mode = 6 if name == "mc_emblem" else 5
            cc_rel, _ = get_bmp(by_name, "change_color_map") if albedo_mode == 5 else (None, (1.0, 1.0))
            cc_layer = add_data(cc_rel, "cc")
            params_table[idx, 0] = [-1, cc_layer, -1, -1]
            params_table[idx, 1] = [-1, -1, 1.0, 1.0]
            params_table[idx, 2] = [albedo_mode, 0, 0, 0]
            params_table[idx, 3] = [1.0, 0.0, 0.4, 0.0]
            params_table[idx, 4] = [0.0, 0.0, 0.0, 1.0]
            params_table[idx, 5] = [1.0, 1.0, 1.0, 0.0]
            params_table[idx, 6] = [0.0, 0.0, 0.0, 0.0]
            params_table[idx, 7] = [1.0, 1.0, 1.0, 0.0]
            params_table[idx, 8] = [1.0, 1.0, 1.0, 1.0]
            surfaces_meta.append(
                {
                    "id": idx,
                    "name": name,
                    "shader": sh_rel + suffix,
                    "is_decal": True,
                    "is_visor": False,
                    "options": opts,
                    "albedo_mode": albedo_mode,
                    "layers": {"base": -1, "cc": cc_layer, "bump": -1, "detail": -1, "bump_detail": -1, "illum": -1},
                }
            )
            continue

        albedo_mode = opts[0]
        bump_mode = opts[1]
        spec_mask_mode = opts[3]
        material_model = opts[4]
        env_map_mode = opts[5]
        illum_mode = opts[6]
        blend_mode = opts[7]

        base_rel, _ = get_bmp(by_name, "base_map")
        det_rel, det_uv = get_bmp(by_name, "detail_map")
        cc_rel, _ = get_bmp(by_name, "change_color_map") if albedo_mode in (3, 4) else (None, (1.0, 1.0))
        bump_rel, _ = get_bmp(by_name, "bump_map") if bump_mode >= 1 else (None, (1.0, 1.0))
        bdet_rel, bdet_uv = get_bmp(by_name, "bump_detail_map") if bump_mode == 2 else (None, (1.0, 1.0))
        ill_rel, _ = get_bmp(by_name, "self_illum_map") if illum_mode != 0 else (None, (1.0, 1.0))

        base_layer = add_color(base_rel)
        det_layer = add_color(det_rel)
        ill_layer = add_color(ill_rel)
        cc_layer = add_data(cc_rel, "cc")
        bump_layer = add_data(bump_rel, "bump")
        bdet_layer = add_data(bdet_rel, "bump")

        is_ct = material_model == 1
        diffuse_coeff = get_real(by_name, "diffuse_coefficient", ct_def["diffuse_coefficient"]["real"] if is_ct else 1.0)
        spec_coeff = get_real(by_name, "specular_coefficient", ct_def["specular_coefficient"]["real"]) if is_ct else 0.0
        roughness = get_real(by_name, "roughness", ct_def["roughness"]["real"])
        albedo_blend = get_real(by_name, "albedo_blend", ct_def["albedo_blend"]["real"])
        area_spec = get_real(by_name, "area_specular_contribution", ct_def["area_specular_contribution"]["real"])
        analytic_spec = get_real(
            by_name, "analytical_specular_contribution", ct_def["analytical_specular_contribution"]["real"]
        )
        env_spec = (
            get_real(
                by_name,
                "environment_map_specular_contribution",
                ct_def["environment_map_specular_contribution"]["real"],
            )
            if env_map_mode == 2 and is_ct
            else 0.0
        )
        env_rough_scale = get_real(by_name, "env_roughness_scale", env_def["env_roughness_scale"]["real"])
        order3 = get_bool(by_name, "order3_area_specular", False)

        # Authoritative tag colors: specular_tint, fresnel_color, env_tint_color use sRGB->linear
        # (matching model_materials.js); albedo_color (argb_color) uses direct linear /255
        # (matching render_method_submit.cpp:1257 & extract_surfaces.py:92).
        spec_tint_srgb = get_color(by_name, "specular_tint", ct_def["specular_tint"]["rgb"])
        fresnel_srgb = get_color(by_name, "fresnel_color", ct_def["fresnel_color"]["rgb"])
        env_tint_srgb = get_color(by_name, "env_tint_color", env_def["env_tint_color"]["rgb"])
        albedo_col_u8 = get_color(by_name, "albedo_color", alb_def["albedo_color"]["rgb"])
        illum_col_u8 = get_color(by_name, "self_illum_color", ill_def["self_illum_color"]["rgb"])
        illum_intensity = (
            get_real(by_name, "self_illum_intensity", ill_def["self_illum_intensity"]["real"])
            if illum_mode != 0
            else 0.0
        )

        spec_tint_lin = [round(float(x), 6) for x in srgb_to_linear(np.array(spec_tint_srgb) / 255.0)]
        fresnel_lin = [round(float(x), 6) for x in srgb_to_linear(np.array(fresnel_srgb) / 255.0)]
        env_tint_lin = [round(float(x), 6) for x in srgb_to_linear(np.array(env_tint_srgb) / 255.0)]
        albedo_col_lin = [round(c / 255.0, 6) for c in albedo_col_u8]
        illum_col_lin = [round(float(x), 6) for x in srgb_to_linear(np.array(illum_col_u8) / 255.0)]

        mat_flags = (
            (1 if is_ct else 0)
            | (2 if illum_mode == 7 else 0)
            | (4 if blend_mode == 1 else 0)
        )

        params_table[idx, 0] = [base_layer, cc_layer, bump_layer, det_layer]
        params_table[idx, 1] = [bdet_layer, ill_layer, det_uv[0], bdet_uv[0]]
        params_table[idx, 2] = [albedo_mode, bump_mode, spec_mask_mode, env_map_mode]
        params_table[idx, 3] = [diffuse_coeff, spec_coeff, roughness, albedo_blend]
        params_table[idx, 4] = [area_spec, analytic_spec, env_spec, env_rough_scale]
        params_table[idx, 5] = [*spec_tint_lin, 1.0 if order3 else 0.0]
        params_table[idx, 6] = [*fresnel_lin, illum_intensity]
        params_table[idx, 7] = [*env_tint_lin, float(mat_flags)]
        params_table[idx, 8] = [*albedo_col_lin, 1.0]

        surfaces_meta.append(
            {
                "id": idx,
                "name": name,
                "shader": sh_rel + suffix,
                "is_decal": False,
                "is_visor": is_visor,
                "options": opts,
                "albedo_mode": albedo_mode,
                "bump_mode": bump_mode,
                "spec_mask_mode": spec_mask_mode,
                "material_model": material_model,
                "env_map_mode": env_map_mode,
                "illum_mode": illum_mode,
                "blend_mode": blend_mode,
                "layers": {
                    "base": base_layer,
                    "cc": cc_layer,
                    "bump": bump_layer,
                    "detail": det_layer,
                    "bump_detail": bdet_layer,
                    "illum": ill_layer,
                },
                "scales": {"detail": det_uv[0], "bump_detail": bdet_uv[0]},
                "params": {
                    "diffuse_coefficient": diffuse_coeff,
                    "specular_coefficient": spec_coeff,
                    "roughness": roughness,
                    "albedo_blend": albedo_blend,
                    "area_specular_contribution": area_spec,
                    "analytical_specular_contribution": analytic_spec,
                    "environment_map_specular_contribution": env_spec,
                    "env_roughness_scale": env_rough_scale,
                    "order3_area_specular": order3,
                    "self_illum_intensity": illum_intensity,
                },
                "colors_srgb": {
                    "specular_tint": spec_tint_srgb,
                    "fresnel_color": fresnel_srgb,
                    "env_tint_color": env_tint_srgb,
                    "albedo_color": albedo_col_u8,
                    "self_illum_color": illum_col_u8,
                },
                "colors_linear": {
                    "specular_tint": spec_tint_lin,
                    "fresnel_color": fresnel_lin,
                    "env_tint_color": env_tint_lin,
                    "albedo_color": albedo_col_lin,
                    "self_illum_color": illum_col_lin,
                },
            }
        )

    assert np.isfinite(params_table).all()

    cube_bytes, cube_meta = pack_default_cubemap()

    # 4. Pack H3AS binary.
    kinds_bytes = bytes(data_kinds)
    kinds_pad = (-len(kinds_bytes)) % 4
    header = struct.pack(
        "<4s8H",
        MAGIC,
        SCHEMA_VERSION,
        len(parsed_shaders),
        COLUMNS,
        TILE_SIZE,
        len(color_layers),
        len(data_layers),
        cube_meta["side"],
        cube_meta["mips"],
    )
    raw_bin = (
        header
        + params_table.tobytes()
        + b"".join(color_pixels)
        + kinds_bytes
        + bytes(kinds_pad)
        + b"".join(data_pixels)
        + cube_bytes
    )
    compressed = zlib.compress(raw_bin, 9)
    bin_path = ASSETS / "armor_surfaces.bin"
    json_path = ASSETS / "armor_surfaces.json"
    atomic_write(bin_path, compressed)

    manifest_out = {
        "format": MAGIC.decode("ascii"),
        "schema_version": SCHEMA_VERSION,
        "binary": "armor_surfaces.bin",
        "tile_size": TILE_SIZE,
        "columns": COLUMNS,
        "surface_count": len(surfaces_meta),
        "color_layers": color_layers,
        "data_layers": data_layers,
        "cubemap": cube_meta,
        "sources": SOURCES,
        "missing_unused_bitmaps": missing_unused,
        "surfaces": surfaces_meta,
        "section_runs": section_runs,
    }
    compact(json_path, manifest_out)

    print(
        f"armor_surfaces.bin {len(raw_bin):,} decoded {bin_path.stat().st_size:,} stored "
        f"({len(surfaces_meta)} surfaces, {len(color_layers)} color layers, "
        f"{len(data_layers)} data layers, {cube_meta['side']}x{cube_meta['side']}x{cube_meta['mips']} cube)"
    )
    print(f"armor_surfaces.json {json_path.stat().st_size:,} bytes")
    print(f"missing_unused_bitmaps ({len(missing_unused)}): {missing_unused}")


if __name__ == "__main__":
    build()
