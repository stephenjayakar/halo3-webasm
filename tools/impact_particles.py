"""Extract Halo 3 bullet/plasma impact particle definitions and bitmaps.

Produces:
- web/assets/impact_particles.bin  (H3IP binary pack for C++/Rust/WASM runtime)
- web/assets/impact_particles.json (manifest + atlas UVs + sprite sequences)
- web/assets/impact_particles.png  (packed RGBA atlas of real H3EK particle bitmaps)

Source references (halo3-decomp-ref):
- source/effects/effects.cpp (build_common_effect_vectors, effect_start_event)
- source/effects/particle_states.h (e_particle_state)
- source/effects/particle_emitter_definitions.h (c_particle_emitter_definition)
- source/effects/particle_definitions.h (c_particle_definition)
- source/math/function_definition_types.h (s_function_definition_internal)
- source/math/function_definitions.cpp (c_function_definition::evaluate_legacy)
- source/effects/material_effect_enums.h (e_effect_type)
"""

import hashlib
import json
import math
import struct
import subprocess

import geometry
import numpy as np
import particle_render_data
from base_maps import MAPS
from blam import BASE, Tag
from PIL import Image
from stage import ARCHIVE, ASSETS, EXE, PROJECT, atomic_output, atomic_write

SCRATCH = PROJECT / "work/impact_particles"
STAGE = SCRATCH / "stage"
STAGE_TAGS = STAGE / "tags"

MAGIC = b"H3IP"
VERSION = 2

# Location marker names resolved from build_common_effect_vectors (effects.cpp).
LOCATION_KINDS = {
    "normal": 0,
    "forward": 1,
    "backward": 2,
    "reflection": 3,
    "gravity": 4,
    "up": 5,
    "water_surface": 5,
}

# Impact material_effect types from material_effect_enums.h:
# _effect_type_impact=15, _effect_type_fizzle=16, _effect_type_bounce=19, _effect_type_ricochet=20
IMPACT_EFFECT_TYPES = (15, 16, 19, 20)

# e_particle_state indices in source/effects/particle_states.h
STATE_PARTICLE_RANDOM_SLOTS = (4, 5, 6, 7, 21, 22, 23, 24)
STATE_SYSTEM_RANDOM_SLOTS = (8, 9, 25, 26)
TAG_TO_RUNTIME_STATE = {
    0: 0,    # _particle_age
    1: 1,    # _system_age
    4: 4,    # _particle_random_1 (correlation 1)
    5: 5,    # _particle_random_2 (correlation 2)
    6: 6,    # _particle_random_3 (correlation 3)
    7: 7,    # _particle_random_4 (correlation 4)
    8: 8,    # _system_random_1 (system correlation 1)
    9: 9,    # _system_random_2 (system correlation 2)
    10: 10,  # _particle_correlation_1 (emission time)
    11: 11,  # _location_lod
    12: 12,  # _game_time
    13: 13,  # _effect_a_scale
    14: 14,  # _effect_b_scale
    15: 15,  # _physics_rotation
    16: 16,  # _location_random
    17: 18,  # _distance_from_emitter
    18: 20,  # explosion animation -> zero
    19: 20,  # explosion rotation -> zero
    20: 20,  # _particle_states_zero
}

# Guaranteed staple impact families on Guardian & Valhalla if impact_materials.json is absent.
EXTRA_MATERIALS = {
    "default_material",
    "hard_metal_solid",
    "hard_metal_thick",
    "hard_metal_thin",
    "hard_terrain_stone",
    "hard_terrain_concrete",
    "tough_terrain_dirt",
    "tough_terrain_grass",
    "tough_terrain_sand",
    "tough_terrain_mud",
    "soft_terrain_snow",
    "tough_organic_wood",
    "brittle_glass",
    "liquid_water",
}


def normalize_path(rel):
    p = rel.strip().replace("/", "\\").lower()
    return p.removesuffix(".effect")


def stage_from_archive(member_paths, stamp_name):
    """Extract only requested H3EK.7z members into work/impact_particles/stage."""
    SCRATCH.mkdir(parents=True, exist_ok=True)
    STAGE.mkdir(parents=True, exist_ok=True)
    unique = sorted({m.replace("/", "\\") for m in member_paths})
    if not unique:
        return
    sel = SCRATCH / f"{stamp_name}.txt"
    sel.write_text("\n".join(unique), encoding="utf8")
    stat = ARCHIVE.stat()
    rev = f"{stat.st_size}/{stat.st_mtime_ns}/{hashlib.sha256(sel.read_bytes()).hexdigest()}"
    stamp = SCRATCH / f"{stamp_name}.stamp"
    if (
        not stamp.exists()
        or stamp.read_text(encoding="utf8") != rev
        or any(not (STAGE / p.replace("\\", "/")).is_file() for p in unique)
    ):
        subprocess.run(
            [str(EXE), "x", str(ARCHIVE), "@" + sel.name, "-ostage", "-aoa", "-bsp0"],
            cwd=SCRATCH,
            check=True,
            stdout=subprocess.DEVNULL,
        )
        stamp.write_text(rev, encoding="utf8")


def find_tag(rel_with_ext):
    """Read from read-only work/stage/tags first, then our scratch stage."""
    rel_posix = rel_with_ext.replace("\\", "/")
    p = BASE / rel_posix
    if p.is_file():
        return p
    p2 = STAGE_TAGS / rel_posix
    if p2.is_file():
        return p2
    return None


def resolve_shader_materials(shader_list):
    mats = set()
    for entry in shader_list:
        if "\\" not in entry:
            mats.add(entry)
            continue
        rel = entry.replace("\\", "/")
        for ext in (
            ".shader",
            ".shader_terrain",
            ".shader_water",
            ".shader_halogram",
            ".shader_foliage",
            ".shader_custom",
            ".shader_decal",
        ):
            p = find_tag(rel + ext)
            if p is not None:
                tag = Tag(p).parse()
                for key in (
                    "material name",
                    "material name 0",
                    "material name 1",
                    "material name 2",
                    "material name 3",
                ):
                    val = tag.get(key)
                    if val:
                        mats.add(val)
                break
    return mats


def discover_impact_effects():
    """Discover impact .effect paths from impact_materials.json + H3EK material_effects."""
    effects = set()

    # 1. Resolve the simulator's ordered effect table.
    im_path = ASSETS / "impact_materials.json"
    if im_path.is_file():
        im = json.loads(im_path.read_text(encoding="utf8"))
        for row in im.get("effects", []):
            if isinstance(row, dict) and row.get("path"):
                effects.add(normalize_path(row["path"]))
            elif isinstance(row, str) and row:
                effects.add(normalize_path(row))

    # 2. Collect the material union for the disc maps.
    used_mats = set(EXTRA_MATERIALS)
    for map_name in MAPS:
        meta_path = ASSETS / f"{map_name}_meta.json"
        if meta_path.is_file():
            meta = json.loads(meta_path.read_text(encoding="utf8"))
            used_mats |= resolve_shader_materials(meta.get("collision_materials", []))

    globals_tag = Tag(BASE / "globals/globals.globals").parse()
    mat_parent = {m["name"]: m.get("parent name", "") for m in globals_tag.get("materials", [])}

    # 3. Collect projectile material_effects and direct impact effects from sandbox_data.json.
    sandbox = json.loads((ASSETS / "sandbox_data.json").read_text(encoding="utf8"))
    proj_paths = sorted(k for k in sandbox.get("tags", {}) if k.endswith(".projectile"))
    mefx_members = set()
    for proj in proj_paths:
        p = find_tag(proj)
        if p is None:
            continue
        pt = Tag(p).parse()
        for attachment in pt["object"].get("attachments", []):
            target = attachment.get("type") or {}
            if target.get("group") == "effe":
                effects.add(normalize_path(target["path"]))
        for key in ("impact effect", "object impact effect"):
            ref = pt.get(key)
            if isinstance(ref, dict) and ref.get("path"):
                effects.add(normalize_path(ref["path"]))
        me = (pt.get("object") or {}).get("material effects")
        if isinstance(me, dict) and me.get("path"):
            mefx_members.add("tags\\" + me["path"] + ".material_effects")

    stage_from_archive(mefx_members, "material_effects")

    for member in sorted(mefx_members):
        mf = STAGE / member.replace("\\", "/")
        if not mf.is_file():
            continue
        mt = Tag(mf).parse()
        blocks = mt.get("effects", [])
        for eff_type in IMPACT_EFFECT_TYPES:
            if eff_type >= len(blocks):
                continue
            entries = {
                e.get("material name", ""): e for e in blocks[eff_type].get("effects", [])
            }
            for mat in used_mats:
                cur = mat
                while True:
                    if cur in entries:
                        row = entries[cur]
                        for ref_key in (
                            "tag (effect or sound)",
                            "secondary tag (effect or sound)",
                        ):
                            ref = row.get(ref_key)
                            if (
                                isinstance(ref, dict)
                                and ref.get("group") == "effe"
                                and ref.get("path")
                            ):
                                effects.add(normalize_path(ref["path"]))
                        break
                    nxt = mat_parent.get(cur, "")
                    if not nxt or nxt == cur:
                        if "" in entries:
                            row = entries[""]
                            for ref_key in (
                                "tag (effect or sound)",
                                "secondary tag (effect or sound)",
                            ):
                                ref = row.get(ref_key)
                                if (
                                    isinstance(ref, dict)
                                    and ref.get("group") == "effe"
                                    and ref.get("path")
                                ):
                                    effects.add(normalize_path(ref["path"]))
                        break
                    cur = nxt

    # Stage any .effect tags not already in work/stage/tags.
    missing_effs = [
        "tags\\" + ep + ".effect" for ep in sorted(effects) if find_tag(ep + ".effect") is None
    ]
    if missing_effs:
        stage_from_archive(missing_effs, "extra_effects")

    return sorted(ep for ep in effects if find_tag(ep + ".effect") is not None)


def compact_function_bytes(raw):
    """Slice exact s_function_definition_internal + compact_data runtime bytes.

    Matches source/math/function_definition_types.h and function_definitions.cpp.
    """
    if not raw or len(raw) < 32:
        return b""
    ftype, flags = raw[0], raw[1]
    ranged = bool(flags & 1)
    curves = 2 if ranged else 1
    if ftype in (0, 1, 6):
        end = 32
    elif ftype == 2:
        # c_transition_function_compact: 12 bytes (u8 + 3 pad + 2 floats)
        end = 32 + 12 * curves
    elif ftype == 3:
        # c_periodic_function_compact: 20 bytes (u8 + 3 pad + 4 floats)
        end = 32 + 20 * curves
    elif ftype == 4:
        # c_linear_function_compact: 8 bytes (2 floats)
        end = 32 + 8 * curves
    elif ftype == 5:
        # c_linear_key_function: 80 bytes
        end = 32 + 80 * curves
    elif ftype == 7:
        # c_spline_function_compact: 16 bytes
        end = 32 + 16 * curves
    elif ftype == 9:
        # c_exponent_function_compact: 12 bytes
        end = 32 + 12 * curves
    elif ftype == 10:
        # c_spline2_function_compact: 28 bytes
        end = 32 + 28 * curves
    elif ftype == 8:
        # c_multi_part_function_compact: 4 + sum(part_sizes) per curve
        off = 32
        for _ in range(curves):
            if off + 4 > len(raw):
                break
            part_count = struct.unpack_from("<i", raw, off)[0]
            off += 4
            for _p in range(max(0, part_count)):
                if off >= len(raw):
                    break
                ptype = raw[off]
                off += 16 if ptype == 4 else (24 if ptype == 7 else 36)
        end = off
    else:
        end = len(raw)
    end = min(len(raw), max(32, end))
    return bytes(raw[:end])


class FunctionPool:
    def __init__(self):
        self.buf = bytearray()
        self.cache = {}

    def intern(self, blob):
        if not blob:
            return 0xFFFFFFFF, 0
        hit = self.cache.get(blob)
        if hit is not None:
            return hit
        # 4-byte alignment for direct C++ float/long reads
        while len(self.buf) & 3:
            self.buf.append(0)
        off = len(self.buf)
        self.buf.extend(blob)
        rec = (off, len(blob))
        self.cache[blob] = rec
        return rec


class StateMapper:
    """Assign distinct runtime random slots for tag 'particle random'(2) / 'system random'(3)."""

    def __init__(self):
        self.p_idx = 0
        self.s_idx = 0

    def map_state(self, tag_state):
        if tag_state == 2:
            slot = STATE_PARTICLE_RANDOM_SLOTS[self.p_idx % len(STATE_PARTICLE_RANDOM_SLOTS)]
            self.p_idx += 1
            return slot
        if tag_state == 3:
            slot = STATE_SYSTEM_RANDOM_SLOTS[self.s_idx % len(STATE_SYSTEM_RANDOM_SLOTS)]
            self.s_idx += 1
            return slot
        return TAG_TO_RUNTIME_STATE.get(tag_state, 20)


def encode_property(prop, fn_pool, mapper, is_color=False, default_val=0.0):
    """Pack a c_editable_property_base into 20 bytes matching C++ runtime."""
    if not isinstance(prop, dict):
        # Constant default property
        return struct.pack("<BBBBBBBBIIf", 20, 20, 0, 0xFF, 0xA0, 0, 0, 0, 0xFFFFFFFF, 0, float(default_val))

    in_var = mapper.map_state(int(prop.get("Input Variable", 20)))
    rng_var = mapper.map_state(int(prop.get("Range Variable", 20)))
    mod = int(prop.get("Output Modifier", 0))
    mod_in = mapper.map_state(int(prop.get("Output Modifier Input", 20))) if mod != 0 else 0xFF

    raw = (prop.get("Mapping") or {}).get("data", b"")
    blob = compact_function_bytes(raw)
    fn_off, fn_size = fn_pool.intern(blob)

    flags = 0
    const_val = float(default_val)
    if blob and len(blob) >= 12 and not is_color:
        ftype, fflags = blob[0], blob[1]
        if ftype == 1 and not (fflags & 1) and mod == 0:
            flags |= 0x20 | 0x80
            const_val = struct.unpack_from("<f", blob, 4)[0]
        elif in_var != 0 and in_var != 1 and in_var != 12 and rng_var != 0 and rng_var != 1 and (mod == 0 or mod_in not in (0, 1, 12)):
            flags |= 0x80
    elif not blob:
        flags |= 0x20 | 0x80

    return struct.pack(
        "<BBBBBBBBIIf",
        in_var,
        rng_var,
        mod,
        mod_in,
        flags,
        0,
        0,
        0,
        fn_off,
        fn_size,
        const_val,
    )


def spherical_to_vec3(entry):
    if not isinstance(entry, dict):
        return (1.0, 0.0, 0.0)
    euler = entry.get("Euler angles") or (0.0, 0.0)
    yaw, pitch = float(euler[0]), float(euler[1])
    cp = math.cos(pitch)
    return (math.cos(yaw) * cp, math.sin(yaw) * cp, math.sin(pitch))


def vec3_tuple(v, default=(0.0, 0.0, 0.0)):
    if isinstance(v, (list, tuple)) and len(v) >= 3:
        return (float(v[0]), float(v[1]), float(v[2]))
    return default


def decode_bitmap_rgba(tag_path):
    """Decode H3EK .bitmap into PIL RGBA + sprite sequences."""
    bt = Tag(tag_path).parse()
    row = bt["bitmaps"][0]
    fmt = row["format"]
    w, h = int(row["width"]), int(row["height"])
    raw = bt["processed pixel data"][row["pixels offset"] :]
    if fmt == 0:
        # A8: white RGB with alpha channel
        a = np.frombuffer(raw, dtype=np.uint8, count=w * h).reshape(h, w)
        rgba = np.full((h, w, 4), 255, dtype=np.uint8)
        rgba[:, :, 3] = a
        img = Image.fromarray(rgba, "RGBA")
    elif fmt == 1:
        # Y8: grayscale RGB, opaque alpha
        y = np.frombuffer(raw, dtype=np.uint8, count=w * h).reshape(h, w)
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        rgba[:, :, 0] = y
        rgba[:, :, 1] = y
        rgba[:, :, 2] = y
        rgba[:, :, 3] = 255
        img = Image.fromarray(rgba, "RGBA")
    elif fmt == 2:
        # AY8: grayscale replicated into both RGB and A
        ay = np.frombuffer(raw, dtype=np.uint8, count=w * h).reshape(h, w)
        rgba = np.repeat(ay[:, :, None], 4, axis=2)
        img = Image.fromarray(rgba, "RGBA")
    elif fmt == 3:
        # A8Y8: little-endian [Y, A]
        pairs = np.frombuffer(raw, dtype=np.uint8, count=w * h * 2).reshape(h, w, 2)
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        rgba[:, :, 0] = pairs[:, :, 0]
        rgba[:, :, 1] = pairs[:, :, 0]
        rgba[:, :, 2] = pairs[:, :, 0]
        rgba[:, :, 3] = pairs[:, :, 1]
        img = Image.fromarray(rgba, "RGBA")
    elif fmt == 9:
        # A4R4G4B4
        words = np.frombuffer(raw, dtype="<u2", count=w * h).reshape(h, w)
        rgba = np.stack(
            [((words >> shift) & 15) * 17 for shift in (8, 4, 0, 12)], axis=2
        ).astype(np.uint8)
        img = Image.fromarray(rgba, "RGBA")
    elif fmt == 10:
        img = Image.frombytes("RGB", (w, h), raw, "raw", "BGRX").convert("RGBA")
    elif fmt == 11:
        img = Image.frombytes("RGBA", (w, h), raw, "raw", "BGRA")
    elif fmt in (14, 15, 16):
        img = Image.frombytes("RGBA", (w, h), raw, "bcn", {14: 1, 15: 2, 16: 3}[fmt])
    elif fmt == 33:
        # DXN / BC5 (2-channel normal/distortion map)
        from impact_decals import decode_bc5_snorm
        xy = decode_bc5_snorm(raw, w, h)
        rgba = np.zeros((h, w, 4), dtype=np.uint8)
        rgba[:, :, :2] = np.rint(xy * 127.0 + 128.0).astype(np.uint8)
        rgba[:, :, 3] = 255
        img = Image.fromarray(rgba)
    else:
        raise ValueError(f"Unsupported bitmap format {fmt} in {tag_path}")

    # Keep the full authored texel density, including multi-frame smoke and
    # fire sheets. Scaling the entire sheet to 128px blurred every frame.
    sequences = []
    for seq in bt.get("sequences", []):
        sprites = []
        for sp in seq.get("sprites", []):
            sprites.append(
                [
                    round(float(sp["left"]), 5),
                    round(float(sp["top"]), 5),
                    round(float(sp["right"]), 5),
                    round(float(sp["bottom"]), 5),
                ]
            )
        if sprites:
            sequences.append(sprites)

    return img, int(row.get("curve", 3)), sequences


def pack_atlas(images_by_key, pad=2):
    """Shelf-pack RGBA images into a single power-of-two-width atlas with edge-clamped gutters."""
    items = sorted(images_by_key.items(), key=lambda kv: (-kv[1].height, -kv[1].width, kv[0]))
    atlas_w = 2048
    x = pad
    y = pad
    row_h = 0
    placements = {}
    for key, img in items:
        w, h = img.size
        if x + w + pad > atlas_w:
            x = pad
            y += row_h + pad * 2
            row_h = 0
        placements[key] = (x, y, w, h)
        x += w + pad * 2
        row_h = max(row_h, h)
    atlas_h = max(16, y + row_h + pad)
    # Round height up to multiple of 16
    atlas_h = (atlas_h + 15) & ~15
    assert atlas_h <= 4096, (atlas_w, atlas_h)
    atlas = Image.new("RGBA", (atlas_w, atlas_h), (0, 0, 0, 0))

    for key, (px, py, w, h) in placements.items():
        img = images_by_key[key]
        atlas.paste(img, (px, py))
        # Clamp 1px gutter border to eliminate bilinear edge bleed
        if pad >= 1:
            top_row = img.crop((0, 0, w, 1))
            bot_row = img.crop((0, h - 1, w, h))
            left_col = img.crop((0, 0, 1, h))
            right_col = img.crop((w - 1, 0, w, h))
            atlas.paste(top_row, (px, py - 1))
            atlas.paste(bot_row, (px, py + h))
            atlas.paste(left_col, (px - 1, py))
            atlas.paste(right_col, (px + w, py))

    uv_rects = {}
    for key, (px, py, w, h) in placements.items():
        uv_rects[key] = [
            round(px / atlas_w, 6),
            round(py / atlas_h, 6),
            round(w / atlas_w, 6),
            round(h / atlas_h, 6),
        ]
    return atlas, uv_rects


def particle_model(path):
    """Expand the inclusive mesh ranges consumed by particle_render_hlsl."""
    model = Tag(find_tag(path + ".particle_model")).parse()
    geometry_data = model["render geometry"]
    temp, = geometry_data["per mesh temporary"]
    compression = (geometry_data["compression info"] or [None])[0]
    # Particle models have no draw parts. Their first GPU record holds the
    # variant count and longest strip. Subsequent records select index ranges.
    header, *spans = [[int(x["runtime gpu_real"]) for x in row["runtime m_count"]]
                      for row in model["m_gpu_data"]["m_variants"]]
    assert header[0] == len(spans) and header[1] == max(b-a+1 for a, b, *_ in spans)
    triangles = []
    for first, last, *_ in spans:
        assert 0 <= first < last < len(temp["raw indices"])
        mesh = {"index buffer type": 5, "parts": [
            {"index start": first, "index count": last-first+1, "render method index": 0},
        ]}
        verts, faces, _ = geometry.render(mesh, temp, compression)
        assert len(faces)
        triangles.append(faces.ravel().tolist())
    return {"path": path, "vertices": verts[:, [0, 1, 2, 6, 7, 3, 4, 5]].round(8).ravel().tolist(),
            "indices": triangles}


def extract():
    effect_paths = discover_impact_effects()
    print(f"Discovered {len(effect_paths)} impact .effect tags")

    # Pass 1: parse effects and gather referenced .particle tags
    parsed_effects = []
    particle_paths = set()
    for ep in effect_paths:
        ef = find_tag(ep + ".effect")
        if ef is None:
            continue
        et = Tag(ef).parse()
        has_ps = False
        for ev in et.get("events", []):
            for ps in ev.get("particle systems", []):
                pref = ps.get("particle")
                if isinstance(pref, dict) and pref.get("path"):
                    particle_paths.add(normalize_path(pref["path"]))
                    has_ps = True
        if has_ps:
            parsed_effects.append((ep, et))

    stage_from_archive(
        ["tags\\" + pp + ".particle" for pp in sorted(particle_paths)],
        "particles",
    )

    # shield_on uses a continuous glow, a distant hex mesh and a separate
    # near-field distortion mesh. Preserve their tag order and individual LODs.
    shell_path = r"objects\equipment\bubbleshield\fx\active"
    attachment = Tag(find_tag(shell_path + ".effect")).parse()
    shell_event, = [e for e in attachment["events"] if e["event name"] == "shield_on"]
    systems = [s for s in shell_event["particle systems"]
               if s["particle"]["path"].split("\\")[-1].startswith("shield_sphere")]
    assert len(systems) == 3 and shell_event["delay bounds"][0] == shell_event["delay bounds"][1]
    assert all(s["flags"] & 8 and s["coordinate system"] == 1 and len(s["emitters"]) == 1 for s in systems)
    parsed_effects.append((shell_path, {**attachment, "events": [{**shell_event, "particle systems": systems}]}))
    # The freestanding runtime looks up projectile attachments by binary search.
    parsed_effects.sort(key=lambda item: item[0])
    assert len({k for k, _ in parsed_effects}) == len(parsed_effects)
    shell_tags = [normalize_path(s["particle"]["path"]) for s in systems]
    particle_paths.update(shell_tags)
    stage_from_archive(["tags\\" + tag + ".particle" for tag in shell_tags], "shell_particle")
    eq = Tag(BASE/"objects/equipment/bubbleshield/bubbleshield.equipment").parse()
    shell = {
        "effect": next(i for i, row in enumerate(parsed_effects) if row[0] == shell_path),
        "duration": eq["proximity mine"][0]["self destruct time"],
        "systems": [[s[name] for name in ("LOD in distance", "LOD feather in delta",
                                          "LOD out distance", "LOD feather out delta")] for s in systems],
    }

    # Pass 2: parse all .particle tags and gather sampled .bitmap tags
    particle_list = sorted(particle_paths)
    particle_index = {pp: i for i, pp in enumerate(particle_list)}
    parsed_particles = {}
    bitmap_paths = set()

    for pp in particle_list:
        pf = find_tag(pp + ".particle")
        if pf is None:
            raise FileNotFoundError(f"Missing .particle tag: {pp}")
        pt = Tag(pf).parse()
        rm = pt.get("actual shader?") or {}
        opts = [
            int(o.get("short", 0)) if isinstance(o, dict) else 0
            for o in rm.get("options", [])
        ]
        opts += [0] * max(0, 10 - len(opts))
        albedo_opt = opts[0]
        params = {}
        for param in rm.get("parameters", []):
            pname = param.get("parameter name")
            if pname:
                params[pname] = param

        # Distortion-only particles use a linear displacement map in place of albedo.
        spec_opt = opts[2]
        is_distortion_only = spec_opt in (1, 2)
        base_bm = (params.get("base_map") or {}).get("bitmap")
        alpha_bm = (params.get("alpha_map") or {}).get("bitmap")
        pal_bm = (params.get("palette") or {}).get("bitmap")
        used_base = (
            normalize_path(base_bm["path"])
            if isinstance(base_bm, dict) and base_bm.get("path")
            else ""
        )
        used_alpha = (
            normalize_path(alpha_bm["path"])
            if not is_distortion_only and albedo_opt in (1, 3, 4, 5) and isinstance(alpha_bm, dict) and alpha_bm.get("path")
            else ""
        )
        used_pal = (
            normalize_path(pal_bm["path"])
            if not is_distortion_only and albedo_opt in (2, 3, 5) and isinstance(pal_bm, dict) and pal_bm.get("path")
            else ""
        )
        for b in (used_base, used_alpha, used_pal):
            if b:
                bitmap_paths.add(b)
        parsed_particles[pp] = (pt, opts, params, used_base, used_alpha, used_pal)

    stage_from_archive(
        ["tags\\" + bp + ".bitmap" for bp in sorted(bitmap_paths)],
        "bitmaps",
    )

    model_paths = sorted({normalize_path(pt["Model"]["path"]) for pt, *_ in parsed_particles.values()
                          if (pt.get("Model") or {}).get("path")})
    stage_from_archive(["tags\\" + path + ".particle_model" for path in model_paths], "models")
    models = [particle_model(path) for path in model_paths]

    # Pass 3: decode all bitmaps and pack single RGBA atlas
    images = {}
    bitmap_meta = {}
    for bp in sorted(bitmap_paths):
        bf = find_tag(bp + ".bitmap")
        if bf is None:
            raise FileNotFoundError(f"Missing sampled .bitmap tag: {bp}")
        img, curve, sequences = decode_bitmap_rgba(bf)
        images[bp] = img
        bitmap_meta[bp] = {
            "w": img.width,
            "h": img.height,
            "curve": curve,
            "sequences": sequences,
        }

    atlas_img, uv_rects = pack_atlas(images, pad=2)
    for bp, meta in bitmap_meta.items():
        meta["uv"] = uv_rects[bp]

    # Pass 4: encode H3IP binary tables
    fn_pool = FunctionPool()
    path_bytes = bytearray()

    shader_options = (
        "shaders/particle.render_method_definition",
        "shaders/particle_options/self_illumination_constant_color.render_method_option",
        "shaders/particle_options/specialized_rendering_distortion.render_method_option",
    )
    stage_from_archive(["tags/" + name for name in shader_options], "particle_shader_options")
    definition, illumination, distortion = [Tag(find_tag(name)).parse() for name in shader_options]
    assert [c["category name"] for c in definition["categories"][2:]] == [
        "specialized_rendering", "lighting", "render_targets", "depth_fade", "black_point",
        "fog", "frame_blend", "self_illumination",
    ]
    default_color = illumination["parameters"][0]
    assert default_color["parameter name"] == "self_illum_color"
    distortion_param = distortion["parameters"][0]
    assert distortion_param["parameter name"] == "distortion_scale"
    particle_records = bytearray()
    particle_manifest = []
    sprites = particle_render_data.read_sprites(particle_list)
    render_emitters = []
    for pp in particle_list:
        pt, opts, params, used_base, used_alpha, used_pal = parsed_particles[pp]
        mapper = StateMapper()
        main_flags = int(pt.get("main flags", 0))
        sprite = sprites[pp]
        app_flags = sprite["appearance_flags"]
        model = (pt.get("Model") or {}).get("path")
        if model:
            # Tool sets _particle_is_particle_model_bit on the processed tag.
            # c_particle_emitter_definition::initialize_particle uses it to compute m_axis.
            app_flags |= 1 << 15
            assert pt["animation flags"] == 0
        else:
            assert not (app_flags & (1 << 15))
        anim_flags = sprite["animation_flags"]
        billboard = sprite["billboard"]
        first_seq = int(pt.get("first sequence index", 0))
        seq_count = int(pt.get("sequence count", 0))
        center = pt.get("center offset") or (0.0, 0.0)
        cx, cy = float(center[0]), float(center[1])

        albedo_opt = opts[0]
        blend_mode = opts[1]
        spec_opt = opts[2]
        black_pt_opt = opts[6]
        frame_blend_opt = opts[8]
        self_illum_opt = opts[9]
        # player_view_render_distortion submits these via its own pass.
        # Keep blend_mode intact for the packed simulation and the renderer.
        if spec_opt:
            assert spec_opt in (1, 2) and albedo_opt == 0 and not frame_blend_opt, pp
            assert spec_opt != 2 or model, pp
            scale = params.get("distortion_scale")
            if scale and scale.get("animated parameters"):
                fn, = scale["animated parameters"]
                raw = fn["function"]["data"]
                assert raw[0] == 1 and not fn["input name"], pp
                scale["real"], = struct.unpack_from("<f", raw, 4)

        # function_definitions.cpp, c_function_definition::map_to_color_range_legacy
        # and function_definitions_pixel32_to_real_rgb_color. Only constant
        # functions occur in this pack. A curve must go through the evaluator.
        pixel = default_color["default color"]
        if self_illum_opt and "self_illum_color" in params:
            fn, = params["self_illum_color"]["animated parameters"]
            data = fn["function"]["data"]
            assert data[0] == 1 and (not data[1] & 1 or data[2] <= 1), pp
            pixel, = struct.unpack_from("<I", data, 4)
        si_rgb = [((pixel >> i) & 255) / 255 for i in (16, 8, 0)]
        assert bool(opts[5]) == bool(app_flags & 4096), pp

        # ParticleDef binary header (44 bytes, 4-byte aligned) + 7 properties (140 bytes) = 184 bytes
        particle_records.extend(
            struct.pack(
                "<IIIBBBBBBhH2B2f3f",
                main_flags,
                app_flags,
                anim_flags,
                billboard,
                albedo_opt,
                blend_mode,
                black_pt_opt,
                frame_blend_opt,
                self_illum_opt,
                first_seq,
                seq_count,
                0,
                0,
                cx,
                cy,
                si_rgb[0],
                si_rgb[1],
                si_rgb[2],
            )
        )
        particle_records.extend(encode_property(pt.get("aspect ratio"), fn_pool, mapper, default_val=1.0))
        particle_records.extend(encode_property(pt.get("color"), fn_pool, mapper, is_color=True))
        particle_records.extend(encode_property(pt.get("intensity"), fn_pool, mapper, default_val=1.0))
        particle_records.extend(encode_property(pt.get("alpha"), fn_pool, mapper, default_val=1.0))
        particle_records.extend(encode_property(pt.get("frame index"), fn_pool, mapper, default_val=0.0))
        particle_records.extend(encode_property(pt.get("animation rate"), fn_pool, mapper, default_val=0.0))
        particle_records.extend(encode_property(pt.get("palette animation"), fn_pool, mapper, default_val=0.0))

        base_info = bitmap_meta.get(used_base)
        alpha_info = bitmap_meta.get(used_alpha)
        pal_info = bitmap_meta.get(used_pal)
        particle_manifest.append(
            {
                "path": pp,
                **({"model": model_paths.index(normalize_path(model))} if model else {}),
                "main_flags": main_flags,
                **sprite,
                **particle_render_data.shader_parameters(params),
                "albedo": albedo_opt,
                "blend": blend_mode,
                "black_point": black_pt_opt,
                "frame_blend": frame_blend_opt,
                "self_illum": self_illum_opt,
                "add": si_rgb,
                "lighting": opts[3],
                "fog": opts[7],
                "curvature": float(pt["curvature"]),
                **({"expensive": True} if spec_opt == 2 else {}),
                **({"distortion": params.get("distortion_scale", {}).get(
                    "real", distortion_param["default real value"],
                )} if spec_opt else {}),
                "first_seq": first_seq,
                "seq_count": seq_count,
                "center": [round(cx, 5), round(cy, 5)],
                "base_uv": base_info["uv"] if base_info else None,
                "base_curve": base_info["curve"] if base_info else 3,
                "sequences": base_info["sequences"] if base_info else [],
                "alpha_uv": alpha_info["uv"] if alpha_info else None,
                "palette_uv": pal_info["uv"] if pal_info else None,
                "palette_curve": pal_info["curve"] if pal_info else 3,
            }
        )

    controller_records = bytearray()
    controller_count = 0
    emitter_records = bytearray()
    emitter_count = 0
    ps_records = bytearray()
    ps_count = 0
    event_records = bytearray()
    event_count = 0
    effect_records = bytearray()
    effect_manifest = []

    lod_tables = particle_render_data.read_lod_tables(ep for ep, _ in parsed_effects)
    for ep, et in parsed_effects:
        locs = [
            LOCATION_KINDS.get((loc.get("marker name") or "normal").lower(), 0)
            for loc in et.get("locations", [])
        ]
        ev_first = event_count
        for ev_i, ev in enumerate(et.get("events", [])):
            ps_first = ps_count
            for ps_i, ps in enumerate(ev.get("particle systems", [])):
                pref = ps.get("particle")
                if not (isinstance(pref, dict) and pref.get("path")):
                    continue
                p_idx = particle_index[normalize_path(pref["path"])]
                loc_idx = int(ps.get("location", 0))
                loc_kind = locs[loc_idx] if 0 <= loc_idx < len(locs) else 0
                coord_sys = int(ps.get("coordinate system", 0))
                cam_mode = int(ps.get("camera mode", 0))
                ps_flags, fades = particle_render_data.system_lod(lod_tables[ep], ev_i, ps_i, ps)

                em_first = emitter_count
                for em in ps.get("emitters", []):
                    mapper = StateMapper()
                    shape = int(em.get("emission shape", 0))
                    eflags = int(em.get("flags", 0))
                    p_axis = int(em.get("particle axis (for models)", 0))
                    p_ref_axis = int(em.get("particle reference axis", 0))
                    uv_scroll = em.get("uv scrolling") or (0.0, 0.0)
                    uv_sx, uv_sy = float(uv_scroll[0]), float(uv_scroll[1])
                    render_emitters.append([
                        # Older effect revisions have no camera fade block.
                        ps.get("near fade range", 0.0), ps.get("near fade cutoff", 0.0),
                        ps.get("near fade override", 0.0), ps_flags, uv_sx, uv_sy,
                    ])

                    off_prop = em.get("translational offset") or {}
                    off_s = vec3_tuple(off_prop.get("Starting interpolant"))
                    off_e = vec3_tuple(off_prop.get("Ending interpolant"))

                    dir_prop = em.get("relative direction") or {}
                    dir_s = spherical_to_vec3(dir_prop.get("Starting interpolant"))
                    dir_e = spherical_to_vec3(dir_prop.get("Ending interpolant"))

                    acc_prop = em.get("particle self-acceleration") or {}
                    acc_s = vec3_tuple(acc_prop.get("Starting interpolant"))
                    acc_e = vec3_tuple(acc_prop.get("Ending interpolant"))

                    mv = em.get("particle movement") or {}
                    mv_flags = int(mv.get("flags", 0))
                    ctrl_first = controller_count
                    for ctrl in mv.get("movements", []):
                        ctype = int(ctrl.get("type", 0))
                        cparams = ctrl.get("parameters", [])
                        # Map parameter id -> slot 0..2
                        slots = [None, None, None]
                        for pi, prm in enumerate(cparams):
                            pid = int(prm.get("parameter id", pi))
                            if 0 <= pid < 3:
                                slots[pid] = prm.get("property")
                        # ControllerDef: u32 type, u32 flags, u32 param_count + 3*PropertyDef(60) = 72 bytes
                        controller_records.extend(
                            struct.pack("<III", ctype, mv_flags, min(3, len(cparams)))
                        )
                        for slot_prop in slots:
                            controller_records.extend(
                                encode_property(slot_prop, fn_pool, mapper, default_val=0.0)
                            )
                        controller_count += 1
                    ctrl_cnt = controller_count - ctrl_first

                    # EmitterDef:
                    # 4B(u8x4) + 8B(uv) + 72B(3*2*vec3) + 12B(mv_flags, ctrl_first, ctrl_cnt) = 96B
                    # + 18*PropertyDef(360B) = 456B
                    emitter_records.extend(
                        struct.pack(
                            "<BBBB2f3f3f3f3f3f3fIII",
                            shape,
                            eflags,
                            p_axis,
                            p_ref_axis,
                            uv_sx,
                            uv_sy,
                            *off_s,
                            *off_e,
                            *dir_s,
                            *dir_e,
                            *acc_s,
                            *acc_e,
                            mv_flags,
                            ctrl_first,
                            ctrl_cnt,
                        )
                    )
                    emitter_records.extend(encode_property(off_prop, fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(dir_prop, fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(acc_prop, fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("emission radius"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("emission angle"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("emission axis angle"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle starting count"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle max count"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle emission rate"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle lifespan"), fn_pool, mapper, default_val=0.5))
                    emitter_records.extend(encode_property(em.get("particle initial velocity"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle rotation"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle initial rotation rate"), fn_pool, mapper, default_val=0.0))
                    emitter_records.extend(encode_property(em.get("particle size"), fn_pool, mapper, default_val=0.1))
                    emitter_records.extend(encode_property(em.get("particle scale"), fn_pool, mapper, default_val=1.0))
                    emitter_records.extend(encode_property(em.get("particle tint"), fn_pool, mapper, is_color=True))
                    emitter_records.extend(encode_property(em.get("particle alpha"), fn_pool, mapper, default_val=1.0))
                    emitter_records.extend(encode_property(em.get("particle alpha black point"), fn_pool, mapper, default_val=0.0))
                    emitter_count += 1

                em_cnt = emitter_count - em_first
                # ParticleSystemDef: 44 bytes
                ps_records.extend(
                    struct.pack(
                        "<IBBBBIII6f",
                        p_idx,
                        loc_kind,
                        coord_sys,
                        cam_mode,
                        0,
                        ps_flags,
                        em_first,
                        em_cnt, *fades,
                    )
                )
                ps_count += 1

            ps_cnt = ps_count - ps_first
            delay = ev.get("delay bounds") or (0.0, 0.0)
            dur = ev.get("duration bounds") or (0.0, 0.0)
            # EventDef: 28 bytes
            event_records.extend(
                struct.pack(
                    "<4fIIf",
                    float(delay[0]),
                    float(delay[1]),
                    float(dur[0]),
                    float(dur[1]),
                    ps_first,
                    ps_cnt, float(ev.get("skip fraction", 0)),
                )
            )
            event_count += 1

        ev_cnt = event_count - ev_first
        p_off = len(path_bytes)
        ep_enc = ep.encode("utf8")
        path_bytes.extend(ep_enc)
        # EffectDef: 20 bytes
        effect_records.extend(
            struct.pack(
                "<IIIII",
                p_off,
                len(ep_enc),
                int(et.get("flags", 0)),
                ev_first,
                ev_cnt,
            )
        )
        effect_manifest.append(ep)

    # Pad path_bytes and fn_pool to 4 bytes
    while len(path_bytes) & 3:
        path_bytes.append(0)
    while len(fn_pool.buf) & 3:
        fn_pool.buf.append(0)

    # Assemble H3IP binary pack:
    # Header: 64 bytes (magic 4, version u32, 7 counts, 7 offsets)
    sections = [
        bytes(effect_records),
        bytes(event_records),
        bytes(ps_records),
        bytes(emitter_records),
        bytes(controller_records),
        bytes(particle_records),
        bytes(path_bytes),
        bytes(fn_pool.buf),
    ]
    header_size = 72
    offsets = []
    cur = header_size
    for sec in sections:
        offsets.append(cur)
        cur += len(sec)

    header = struct.pack(
        "<4sI8I8I",
        MAGIC,
        VERSION,
        len(parsed_effects),
        event_count,
        ps_count,
        emitter_count,
        controller_count,
        len(particle_list),
        len(path_bytes),
        len(fn_pool.buf),
        *offsets,
    )
    assert len(header) == header_size
    bin_out = bytearray(header)
    for sec in sections:
        bin_out.extend(sec)

    ASSETS.mkdir(parents=True, exist_ok=True)
    atomic_write(ASSETS / "impact_particles.bin", bytes(bin_out))

    with atomic_output(ASSETS / "impact_particles.png") as tmp_png:
        atlas_img.save(tmp_png, format="PNG", optimize=True)

    manifest = {
        "format": "H3IP2",
        "atlas": {"width": atlas_img.width, "height": atlas_img.height},
        "effects": effect_manifest,
        "particles": particle_manifest,
        "render_emitters": render_emitters,
        "models": models,
        "bubble": shell,
        "bitmaps": {bp: {"w": m["w"], "h": m["h"], "uv": m["uv"], "curve": m["curve"]} for bp, m in sorted(bitmap_meta.items())},
        "counts": {
            "effects": len(parsed_effects),
            "events": event_count,
            "particle_systems": ps_count,
            "emitters": emitter_count,
            "controllers": controller_count,
            "particles": len(particle_list),
            "bitmaps": len(bitmap_meta),
            "fn_blob_bytes": len(fn_pool.buf),
        },
    }
    atomic_write(
        ASSETS / "impact_particles.json",
        json.dumps(manifest, separators=(",", ":"), allow_nan=False).encode("utf8"),
    )

    png_size = (ASSETS / "impact_particles.png").stat().st_size
    json_size = (ASSETS / "impact_particles.json").stat().st_size
    print(
        f"impact_particles OK: {len(parsed_effects)} effects, {len(particle_list)} particles, "
        f"{emitter_count} emitters, {len(bitmap_meta)} bitmaps -> "
        f"bin={len(bin_out)//1024}KB json={json_size//1024}KB png={png_size//1024}KB ({atlas_img.width}x{atlas_img.height})"
    )


if __name__ == "__main__":
    extract()
