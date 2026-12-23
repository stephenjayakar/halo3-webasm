"""Read the map shaders' bitmap scales, animation functions, masks and light colors."""
import json
import struct
import zlib
from pathlib import Path

import numpy as np
from base_maps import MAPS
from blam import BASE, Tag
from extract_sky import animations, periodic_samples, scalar
from extract_terrain import uv
from extract_widgets import bitmap_tag, decode_rgba
from materials import colors, maps
from PIL import Image
from stage import ASSETS, atomic_write, extract, members

SIZE = 128
SLOTS = ("base_map", "detail_map", "detail_map2", "self_illum_map", "self_illum_detail_map")
COLUMNS = len(SLOTS) + 3
HANDLED_SUFFIXES = (".shader", ".shader_foliage", ".shader_halogram")


def tile(rel, alpha_rel=None):
    """Use sRGB8 for hardware linear filtering. Alpha is always linear."""
    if rel:
        rec = bitmap_tag(rel)["bitmaps"][0]
        src = Image.fromarray(decode_rgba(rel))
        rgb = np.array(src.convert("RGB").resize((SIZE, SIZE), Image.Resampling.LANCZOS))
        if rec["curve"] in (1, 2, 3):
            lin = np.arange(256) / 255.
            if rec["curve"] != 3:
                lin = lin**2
            srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * lin ** (1 / 2.4) - 0.055)
            rgb = np.rint(srgb[rgb] * 255).astype("u1")
        a = src.getchannel("A").resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    else:
        rgb = np.full((SIZE, SIZE, 3), 64, dtype="u1")
        a = Image.new("L", (SIZE, SIZE), 255)
    if alpha_rel and alpha_rel != rel:
        a = Image.fromarray(decode_rgba(alpha_rel)).getchannel("A").resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    return np.dstack((rgb, np.asarray(a)))


def texture_offsets(param):
    output = []
    for row, data in animations(param):
        if row["type"] not in (5, 6) or row["input name"]:
            # The turbine's custom object function has no value in H3R1.
            continue
        assert data[0] in (1, 2, 3, 8), data[0]
        lo, hi = struct.unpack_from("<ff", data, 4)
        if data[0] == 8:
            # c_multi_part_function_compact, source/math/function_definitions.cpp
            part_count = struct.unpack_from("<i", data, 32)[0]
            assert part_count == 1 and data[36] == 4, (part_count, data[36])
            domain_max, slope, intercept = struct.unpack_from("<fff", data, 40)
            assert domain_max >= 1.0, domain_max
            lo, hi = lo + (hi - lo) * intercept, lo + (hi - lo) * (intercept + slope)
            kind = 0
        else:
            kind = data[32] if data[0] == 3 else 0
            assert kind in (0, 2, 3, 6), kind
            if kind:
                assert struct.unpack_from("<4f", data, 36) == (1., 0., 0., 1.)
        output.append([row["type"] - 5, kind, row["time period"], lo, hi])
    return output


def _param_bitmap(param, name):
    entry = param.get(name)
    if entry and entry.get("bitmap"):
        return entry["bitmap"]["path"]
    return None


def mask_tile(rel):
    """Build an RGBA mask tile for plasma/halogram alpha_mask_map / noise_map_a."""
    arr = decode_rgba(rel)
    rgb = arr[..., :3]
    a = arr[..., 3]
    # Masks like z_steamvent_mask or wispy_snow_area store the falloff purely in alpha
    # while RGB is constant white/red. Promote alpha to RGB so additive glow fades to 0.
    if int(a.min()) < 245 and int(rgb.max() - rgb.min()) <= 4 or (
        int(a.min()) < 245 and int(rgb[..., 1].max()) == 0 and int(rgb[..., 2].max()) == 0
    ):
        rgba = np.stack([a, a, a, a], axis=2)
    else:
        rgba = arr
    img = Image.fromarray(rgba).resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    return np.asarray(img)


def stage_surface_bitmaps():
    arch = set(members())
    wanted = set()
    for key in MAPS:
        meta_path = ASSETS / f"{key}_meta.json"
        if not meta_path.is_file():
            continue
        for mat in json.loads(meta_path.read_text())["materials"]:
            shader = Path(mat["shader"])
            if shader.suffix not in HANDLED_SUFFIXES or mat["name"] == "z_invis_lightquad":
                continue
            rm = Tag(BASE / shader).parse()["render_method"]
            param = {r["parameter name"]: r for r in rm["parameters"]}
            tex = maps(param)
            for name in (*SLOTS, "alpha_test_map", "alpha_mask_map", "noise_map_a"):
                rel = tex.get(name) or _param_bitmap(param, name)
                if not rel:
                    continue
                ap = f"tags\\{rel.replace('/', chr(92))}.bitmap"
                if ap in arch:
                    wanted.add(ap)
    missing = [p for p in wanted if not (BASE.parent / p).is_file()]
    if missing:
        extract(sorted(wanted), "surface_bitmaps")


def build(key):
    mats = json.loads((ASSETS / f"{key}_meta.json").read_text())["materials"]
    info = np.zeros((len(mats), COLUMNS, 4), dtype="<f4")
    info[:, :len(SLOTS), 2] = -1
    offsets, bitmaps, pixels, missing = [[]], [], [], set()
    for i, mat in enumerate(mats):
        shader = Path(mat["shader"])
        if shader.suffix not in HANDLED_SUFFIXES:
            continue  # Separate paths for terrain, water and decals.
        if mat["name"] == "z_invis_lightquad":
            continue
        rm = Tag(BASE / shader).parse()["render_method"]
        param = {r["parameter name"]: r for r in rm["parameters"]}
        tex = maps(param)
        opts = mat["options"]
        standard = shader.suffix == ".shader"
        tree = shader.suffix == ".shader_foliage"
        halogram = shader.suffix == ".shader_halogram"
        cutout = bool(opts[2]) if standard else (tree and bool(opts[1]))
        blend = opts[7] if standard else 0 if tree else opts[2]
        assert blend in (0, 1, 3, 4, 5), (key, mat["name"], blend)
        alpha_rel = tex.get("alpha_test_map") if cutout else None
        if cutout and alpha_rel and tex.get("base_map") and alpha_rel != tex["base_map"]:
            assert uv(param["alpha_test_map"]) == uv(param["base_map"]), (key, mat["name"])
        swatches = dict(colors(param))
        plasma_illum = (standard and len(opts) > 6 and opts[6] == 3) or (halogram and len(opts) > 1 and opts[1] == 3)
        for slot, name in enumerate(SLOTS):
            if name.startswith("self_illum") and not mat["emissive"]:
                continue
            rel = tex.get(name)
            use_mask = False
            src_name = name
            if not rel and plasma_illum and slot == 3:
                for cand in ("alpha_mask_map", "noise_map_a"):
                    cand_rel = tex.get(cand) or _param_bitmap(param, cand)
                    if cand_rel:
                        rel = cand_rel
                        src_name = cand
                        use_mask = True
                        break
            elif not rel and plasma_illum and slot == 4:
                noise_rel = tex.get("noise_map_a") or _param_bitmap(param, "noise_map_a")
                mask_rel = tex.get("alpha_mask_map") or _param_bitmap(param, "alpha_mask_map")
                if noise_rel and mask_rel:
                    rel = noise_rel
                    src_name = "noise_map_a"
                    use_mask = True
            slot_alpha = alpha_rel if slot == 0 and cutout and alpha_rel != rel else None
            if not rel and not slot_alpha:
                continue
            if rel and not (BASE / (rel + ".bitmap")).is_file():
                missing.add(rel)
                continue
            if slot_alpha and not (BASE / (slot_alpha + ".bitmap")).is_file():
                missing.add(slot_alpha)
                continue
            tex_key = f"mask:{rel}" if use_mask else (f"{rel or ''}|{slot_alpha}" if slot_alpha else rel)
            if tex_key not in bitmaps:
                bitmaps.append(tex_key)
                pixels.append((mask_tile(rel) if use_mask else tile(rel, slot_alpha)).tobytes())
            src_param = param[src_name] if rel else param["alpha_test_map"]
            shift = texture_offsets(src_param)
            if shift not in offsets:
                offsets.append(shift)
            info[i, slot] = [*uv(src_param), bitmaps.index(tex_key), offsets.index(shift)]
        intensity = scalar(param, "self_illum_intensity") if mat["emissive"] else 0.
        if blend == 1 and plasma_illum:
            intensity = min(intensity, 4.0)
        info[i, 5] = [int(cutout), blend, intensity, opts[0]]
        default_albedo = [0, 0, 0] if (blend == 1 and opts[0] == 2) else [255, 255, 255]
        info[i, 6, :3] = np.array(swatches.get("albedo_color", default_albedo)) / 255
        info[i, 6, 3] = scalar(param, "albedo_color", kind=8)
        illum_rgb = swatches.get("self_illum_color")
        if illum_rgb is None or (plasma_illum and sum(illum_rgb) == 0):
            illum_rgb = swatches.get("color_sharp") or swatches.get("edge_fade_center_tint") or [255, 255, 255]
        info[i, 7, :3] = np.array(illum_rgb) / 255
        edge_fade = 1.0
        if halogram and len(opts) > 6 and opts[6] == 1:
            efp = scalar(param, "edge_fade_power") if "edge_fade_power" in param else 0.0
            edge_fade = 2.0 + (efp if efp > 0.0 else 1.5)
        info[i, 7, 3] = edge_fade
    assert len(bitmaps) <= 256 and len(offsets) <= 32 and np.isfinite(info).all()
    kinds = sorted({a[1] for seq in offsets for a in seq if a[1]})
    meta = {
        "materials": len(mats),
        "textures": bitmaps,
        "size": SIZE,
        "columns": COLUMNS,
        "offsets": offsets,
        "functions": {i: periodic_samples(i) for i in kinds},
        "missing": sorted(missing),
    }
    header = json.dumps(meta, separators=(",", ":"), allow_nan=False).encode()
    header += b" " * ((-len(header)) % 4)
    raw = struct.pack("<4sI", b"H3SF", len(header)) + header + info.tobytes() + b"".join(pixels)
    path = ASSETS / f"{key}_surfaces.bin"
    atomic_write(path, zlib.compress(raw, 9))
    print(f"{key}: {len(bitmaps)} bitmaps, {len(offsets)} transforms, {path.stat().st_size:,} bytes")


if __name__ == "__main__":
    stage_surface_bitmaps()
    for map_name in MAPS:
        build(map_name)
