"""Sample H3EK PC processed pixel data, retaining the parameter used for each swatch."""

import struct
import zlib
from functools import lru_cache
from pathlib import Path

import numpy as np
from blam import BASE, Tag
from catalog import maps, parameters
from PIL import Image, ImageFilter
from stage import ASSETS, atomic_output, atomic_write


@lru_cache(None)
def sample(path, frame=0):
    tag = Tag(BASE / (path + ".bitmap")).parse()
    info = tag["bitmaps"][frame]
    w, h = info["width"], info["height"]
    fmt = info["format"]
    buf = tag["processed pixel data"][info["pixels offset"] :]
    if fmt == 0:
        # A8 masks contain no color. Use the shader's authored color key.
        return None, None, info["curve"]
    if fmt == 9:
        words = np.frombuffer(buf, dtype="<u2", count=w * h).reshape(h, w)
        image = Image.fromarray(
            np.stack([((words >> b) & 15) * 17 for b in (8, 4, 0)], axis=2).astype("u1")
        )
    elif fmt in (10, 11):
        image = Image.frombytes("RGB", (w, h), buf, "raw", "BGRX")
    else:
        bc = {14: 1, 15: 2, 16: 3}[fmt]
        image = Image.frombytes("RGBA", (w, h), buf, "bcn", (bc,)).convert("RGB")
    tile = image.resize((256, 256), Image.Resampling.LANCZOS)
    # Average in linear space, before reducing to the atlas tile.
    values = np.arange(256, dtype=float) / 255
    curve = info["curve"]
    assert curve in (0, 1, 2, 3, 5)
    linear = values if curve == 3 else values**2 if curve in (1, 2) else srgb(values)
    rgb = np.array(image.histogram()).reshape(3, 256) @ linear / (w * h)
    return rgb, tile, curve


def srgb(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def colors(params):
    for name, p in params.items():
        for animation in p["animated parameters"]:
            b = animation["function"]["data"]
            if animation["type"] == 1 and len(b) >= 8:
                yield name, list(b[4:7][::-1])


def constant(params, key):
    """Constant c_function_definition payloads, source/math/function_definitions.cpp."""
    row = params[key]
    for anim in row["animated parameters"]:
        if anim["type"] == 0:
            data = anim["function"]["data"]
            assert len(data) >= 8 and data[0] == 1, key
            return round(struct.unpack_from("<f", data, 4)[0], 6)
    return row["real"]


@lru_cache(None)
def bitmap_count(path, parameter="self_illum_map"):
    bitmap = maps(parameters(path))[parameter]
    return len(Tag(BASE / (bitmap + ".bitmap")).parse()["bitmaps"])


def compass_function(path, parameter="self_illum_map"):
    """Type-7 bitmap index animation from render_method_submit.cpp and function_definitions.cpp."""
    row = parameters(path)[parameter]
    anim = next(a for a in row["animated parameters"] if a["type"] == 7)
    data = anim["function"]["data"]
    fn_type, flags, constant = data[0], data[1], data[2]
    lower, upper = struct.unpack_from("<ff", data, 4)
    excluded_lower, excluded_upper, compact_size = struct.unpack_from("<ffI", data, 20)
    assert fn_type == 2 and compact_size == 12 and not (flags & 1), path
    transition_type = data[32]
    transition_lower, transition_upper = struct.unpack_from("<ff", data, 36)
    assert transition_type == 0, path
    return {
        "input": anim["input name"],
        "count": bitmap_count(path, parameter),
        "type": fn_type,
        "flags": flags,
        "constant": bool(constant),
        "lower": round(lower, 6),
        "upper": round(upper, 6),
        "excluded_lower": round(excluded_lower, 6),
        "excluded_upper": round(excluded_upper, 6),
        "transition_type": transition_type,
        "transition_lower": round(transition_lower, 6),
        "transition_upper": round(transition_upper, 6),
    }


@lru_cache(None)
def specular_mask(bitmap, size, frame=0):
    """specular_mask_fx: calc_specular_mask_from_diffuse_ps uses base_map.a."""
    t = Tag(BASE / (bitmap + ".bitmap")).parse()
    row = t["bitmaps"][frame]
    fmt = row["format"]
    if fmt in (10, 14):  # XRGB, BC1
        return None
    buf = t["processed pixel data"][row["pixels offset"]:]
    codec, mode = ("raw", "BGRA") if fmt == 11 else ("bcn", {15: 2, 16: 3}[fmt])
    tex = Image.frombytes("RGBA", (row["width"], row["height"]), buf, codec, mode)
    return tex.getchannel("A").resize((size, size), Image.Resampling.BOX)


@lru_cache(None)
def model_defaults(kind):
    file = BASE / f"shaders/shader_options/material_{kind}_option.render_method_option"
    return {p["parameter name"]: p for p in Tag(file).parse()["parameters"]}


def response(record, path, size, frame=0):
    """Only attach explicit shader inputs. Missing effects keep their own path."""
    params = parameters(path)
    if record["name"] in {"display", "compass", "tens", "ones"}:
        record["self_illum_intensity"] = constant(params, "self_illum_intensity")
        if record["options"][6] == 8:
            return specular_mask(record["bitmap"], size, frame)
    opts = record["options"]
    if path.suffix != ".shader" or opts[4] not in (1,2) or record["parameter"] != "base_map":
        return None
    kind = "cook_torrance" if opts[4] == 1 else "two_lobe_phong"
    defaults = model_defaults(kind)
    fields = ("roughness", "albedo_blend") if opts[4] == 1 else (
        "normal_specular_power", "glancing_specular_power",
        "fresnel_curve_steepness", "albedo_specular_tint_blend")
    data = {}
    for key in (*fields, "diffuse_coefficient", "specular_coefficient",
        "area_specular_contribution", "analytical_specular_contribution",
        "environment_map_specular_contribution", "env_roughness_scale",
    ):
        if key in params:
            data[key] = constant(params, key)
        elif key in defaults:
            data[key] = round(defaults[key]["default real value"], 6)
    swatches = dict(colors(params))
    for key in ("specular_tint", "fresnel_color", "env_tint_color",
                "normal_specular_tint", "glancing_specular_tint"):
        if key in swatches:
            data[key] = swatches[key]
        elif key in defaults:
            packed = defaults[key]["default color"]
            data[key] = [(packed >> shift) & 255 for shift in (16,8,0)]
    data["order3"] = bool(params.get("order3_area_specular",{}).get("int/bool"))
    if opts[5] == 1 and params.get("environment_map",{}).get("bitmap"):
        data["cube"] = params["environment_map"]["bitmap"]["path"]
    record[kind] = data
    if opts[3] == 1:
        return specular_mask(record["bitmap"], size)
    return None


def write_material_inputs(records):
    """Pre-integrated specular terms and fixed per-pixel environment samplers."""
    for record in records:
        data = record.get("cook_torrance") or record.get("two_lobe_phong")
        if data and "cube" in data:
            assert (BASE / (data["cube"] + ".bitmap")).is_file(), data["cube"]
    cubes = sorted({
        m[k]["cube"] for m in records for k in ("cook_torrance", "two_lobe_phong")
        if k in m and "cube" in m[k]
    })
    assert len(cubes) <= 4
    out = bytearray(struct.pack("<4sI", b"H3MF", len(cubes)))
    for key in ("cc0236", "dd0236", "c78d78"):
        t = Tag(BASE / f"rasterizer/{key}.bitmap").parse()
        b = t["bitmaps"][0]
        assert (b["format"], b["width"], b["height"], b["curve"]) == (25,32,32,3)
        assert len(t["processed pixel data"]) == 8192
        out += t["processed pixel data"]
    for key in cubes:
        t = Tag(BASE / (key + ".bitmap")).parse()
        b = t["bitmaps"][0]
        assert b["width"] == b["height"] and b["type"] == 2
        w = b["width"]
        bc = {14: 1,16: 3}[b["format"]]
        image = Image.frombytes("RGBA", (w, 6*w), t["processed pixel data"], "bcn", bc)
        # environment_mapping_fx per-pixel path selects mip 0 on the console.
        out += struct.pack("<2H",w,b["curve"])
        out += image.tobytes()
    atomic_write(ASSETS / "model_lighting.bin", zlib.compress(out))
    return cubes


@lru_cache(None)
def material(path):
    r = Tag(path).parse()["render_method"]
    params = {p["parameter name"]: p for p in r["parameters"]}
    swatches = dict(colors(params))
    tex = maps(params)
    opts = [p["short"] for p in r["options"]]
    standard = path.suffix == ".shader"
    glass = "glass" in path.stem.split("_") and standard and bool(opts[7])
    alpha = (
        standard
        and bool(opts[2] or opts[7])
        or path.suffix == ".shader_halogram"
        and bool(opts[2])
    )
    emissive = (
        standard
        and bool(opts[6])
        or path.suffix == ".shader_halogram"
        and bool(opts[1])
    )
    data = {
        "shader": str(path.relative_to(BASE)),
        "name": path.stem,
        "glass": glass,
        "alpha": alpha,
        "emissive": emissive,
        "options": opts,
    }
    tile = None
    name = next(
        (
            k
            for k in (
                "base_map",
                "base_map_m_0",
                "albedo_map",
                "diffuse_map",
                "self_illum_map",
                "detail_map",
                "detail_map_m_0",
                "tex0_sampler",
                "alpha_test_map",
            )
            if k in tex and (BASE / (tex[k] + ".bitmap")).exists()
        ),
        None,
    )
    rgb = None
    if name:
        rgb, tile, curve = sample(tex[name])
        data["curve"] = curve
        data.update(bitmap=tex[name], parameter=name)
    elif "environment_map" in tex and not swatches:
        # A reflection cube supplies a swatch, not a UV-addressed diffuse map.
        rgb, _, curve = sample(tex["environment_map"])
        data.update(
            bitmap=tex["environment_map"], parameter="environment_map", curve=curve
        )
    if rgb is None:
        data.pop("bitmap", None)
        name = next(
            k
            for k in (
                "self_illum_color",
                "color_sharp",
                "color_wide",
                "albedo_color",
                "env_tint_color",
                "water_diffuse",
                "water_color",
            )
            if k in swatches
        )
        rgb = srgb(np.array(swatches[name]) / 255)
        data.update(parameter=name)
    data["rgb"] = rgb.round(7).tolist()
    if path.suffix == ".shader_water":
        data["water"] = True
        data["glass"] = True
        tile = Image.new("RGB", (1, 1), tuple(swatches[name]))
    for key in ("self_illum_color", "albedo_color", "color_sharp"):
        if key in swatches:
            data[key] = swatches[key]
    return data, tile


@lru_cache(None)
def paint(bitmap, size):
    """Filter grime before palette selection. Max coverage retains rare accents."""
    tile = sample(bitmap)[1].resize((size, size), Image.Resampling.LANCZOS)
    clean = tile.filter(ImageFilter.MedianFilter(5 if size >= 256 else 3))
    # Lift dark albedo into the range of the preview's directional lighting.
    clean = clean.point([round(255 * (i / 255) ** 0.77) for i in range(256)] * 3)
    return clean.quantize(
        colors=8, method=Image.Quantize.MAXCOVERAGE, kmeans=3, dither=Image.Dither.NONE
    ).convert("RGB")


DEDICATED = ("luminous", "scope_screen", "emitters", "test_button")


@lru_cache(None)
def mixed_mask(path):
    record, tile = material(path)
    if not record["emissive"] or tile is None or any(s in path.stem for s in DEDICATED):
        return None
    illum = maps(parameters(path)).get("self_illum_map")
    if not illum or illum == record["bitmap"]:
        return None
    mask = sample(illum)[1]
    if mask is None or not mask.getbbox():
        return None
    return np.asarray(mask).max(axis=2)


def luminous_faces(path, uv):
    """Separate faces inside a light patch from the rest of a mixed shader."""
    mask = mixed_mask(path)
    if mask is None:
        return np.zeros(len(uv), bool)
    # Interior barycentric samples avoid texture padding at triangle edges.
    weights = (
        np.array([(x, y, 7 - x - y) for x in range(1, 6) for y in range(1, 7 - x)]) / 7
    )
    x, y = ((weights @ uv % 1) * mask.shape[0]).astype(int).transpose(2, 0, 1)
    return (mask[y, x] >= mask.max() * 0.3).mean(1) >= 0.85


def stylize(path, record, tile, size, light_only=False, frame=0):
    if tile is None:
        return None
    bitmap = record["bitmap"]
    if not record["emissive"]:
        return paint(bitmap, size)
    params = parameters(path)
    name = record["name"]
    color = record.get("self_illum_color")
    if not color or not any(color):
        color = dict(colors(params)).get("meter_color_on")
        if color:
            record["self_illum_color"] = color
        elif "self_illum_color" in record:
            # Zero is the idle key of an animated meter. Use the real mask tint.
            record["self_illum_color"] = np.asarray(tile).max((0, 1)).tolist()
    if name in ("tens", "ones", "compass"):
        # Shader inputs primary_ammunition_{ones,tens} and compass select bitmap frames.
        rgb, tile, _ = sample(bitmap, frame)
        record["rgb"] = rgb.round(7).tolist()
    illum = maps(params).get("self_illum_map")
    if record["parameter"] == "self_illum_map" or illum == bitmap:
        # Keep narrow strokes sharp. Do not median-filter masks or digits.
        tile = tile.resize((size, size), Image.Resampling.LANCZOS)
        if name in {"tens", "ones", "display", "compass"}:
            values = np.asarray(tile, float)
            # Compress the scan lines into solid strokes, preserving cyan edges.
            if name in {"tens", "ones"}:
                # Derive a saturated tint from the shader's color key.
                tint = (np.array(color) / max(color)) ** 3
                intensity = np.clip((values.max(2) - 30) / 81, 0, 1)
                values = intensity[..., None] * tint * 255
            else:
                values = np.minimum(255, values * 1.65)
            tile = Image.fromarray(values.astype("u1"))
        if not tile.getbbox():
            record["emissive"] = False
        return tile.quantize(
            colors=10, method=Image.Quantize.MAXCOVERAGE, dither=Image.Dither.NONE
        ).convert("RGB")
    if not illum:
        # Shield and blade layers have their own shader color keys.
        return paint(bitmap, size)
    # Mixed materials bake only lit texels. Enabling the entire run would make
    # painted metal glow in the renderer, even where the mask is black.
    record["emissive"] = light_only or any(s in name for s in DEDICATED)
    base = paint(bitmap, size)
    mask = sample(illum)[1]
    if mask is None or not mask.getbbox():
        record["emissive"] = False
        return base
    # Max-pool so tiny isolated lights survive the final downsample.
    values = (
        np.asarray(mask, float)
        .reshape(size, 256 // size, size, 256 // size, 3)
        .max((1, 3))
    )
    peak = values.max(axis=2)
    if color and any(color):
        values = peak[..., None] * np.array(color) / 255
    # Two brightness bands from the actual illumination map.
    strength = np.where(peak >= 0.5 * peak.max(), 1.0, 0.55)
    glow = values / np.maximum(1, peak[..., None]) * 255 * strength[..., None]
    lit = peak >= max(16, peak.max() * 0.16)
    # Quantize the sparse lights separately so the albedo palette cannot erase them.
    accents = Image.fromarray(np.clip(glow[lit], 0, 255).astype("u1")[None])
    accents = accents.quantize(colors=2, dither=Image.Dither.NONE).convert("RGB")
    if light_only:
        rgb, _, curve = sample(illum)
        record.update(
            name=Path(illum).stem,
            parameter="self_illum_map",
            bitmap=illum,
            curve=curve,
            rgb=rgb.round(7).tolist(),
        )
        if not color:
            record["self_illum_color"] = np.asarray(accents).max((0, 1)).tolist()
        result = np.zeros_like(base)
    else:
        result = np.array(base)
    result[lit] = np.asarray(accents)[0]
    return Image.fromarray(result)


def table(
    paths,
    atlas,
    *,
    cols=11,
    tile_size=64,
    model=False,
    stylized=(),
    lights=(),
    extra=(),
):
    digits = [p for p in paths if model and p.stem in ("tens", "ones")]
    digit_frames = [digits[0]] * 10 if digits else []
    compass = [p for p in paths if model and p.stem == "compass"]
    compass_frames = [compass[0]] * bitmap_count(compass[0]) if compass else []
    total = len(paths) + len(lights) + len(extra) + len(digit_frames) + len(compass_frames)
    rows = (total + cols - 1) // cols
    sheet = Image.new("RGBA" if stylized else "RGB", (tile_size * cols, tile_size * rows))
    result = []
    digit_start = len(paths) + len(lights) + len(extra)
    compass_start = digit_start + len(digit_frames)
    for i, path in enumerate([*paths, *lights, *extra, *digit_frames, *compass_frames]):
        record, tile = material(path)
        if model:
            record = dict(record, has_texture=tile is not None)
        elif tile is None:
            # Constant albedo/emissive materials have no diffuse bitmap
            # (e.g. Narrows' beam). Store the authored swatch in the atlas.
            value = np.asarray(record["rgb"])
            srgb8 = np.where(value <= 0.0031308, 12.92 * value, 1.055 * value ** (1 / 2.4) - 0.055)
            tile = Image.new("RGB", (1, 1), tuple(np.rint(srgb8 * 255).clip(0, 255).astype(int)))
        if path in stylized:
            frame = (
                i - compass_start
                if i >= compass_start
                else i - digit_start
                if i >= digit_start
                else 0
            )
            tile = stylize(
                path,
                record,
                tile,
                tile_size,
                len(paths) <= i < len(paths) + len(lights),
                frame=frame,
            )
            mask = response(record, path, tile_size, frame=frame)
            if tile is not None and mask is not None:
                # paint() caches by bitmap. Rubber and metal may share RGB.
                tile = tile.copy()
                tile.putalpha(mask)
            if i >= compass_start:
                record["name"] = f"compass_{frame}"
            elif i >= digit_start:
                record["name"] = f"rounds_{frame}"
        elif tile is not None:
            tile = tile.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
        if tile is not None:
            sheet.paste(tile, ((i % cols) * tile_size, (i // cols) * tile_size))
        result.append(record)
    with atomic_output(atlas) as temp:
        sheet.save(temp, compress_level=6)
    return result
