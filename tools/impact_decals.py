"""Extract original Halo 3 environment impact decals from staged tags and H3EK.7z.

Reads web/assets/impact_materials.json when present (effects:[{path}]) and
discovers projectile/weapon material_effects and direct impact/detonation
effects from sandbox_data.json + H3EK.7z. Missing tags and bitmaps are
extracted read-only from H3EK.7z into work/impact_decals/stage/.

Outputs (gitignored under web/assets/):
  - web/assets/impact_decals.json  Effect -> decal_system manifest & parameters
  - web/assets/impact_decals.bin   Zlib-compressed H3ID pack (JSON + color
                                   SRGB8_ALPHA8 2D array + palette RGBA8 rows +
                                   linear RG8 BC5 bump 2D array)
  - web/assets/impact_decals.png   Representative sprite contact sheet
"""

import json
import struct
import subprocess
import zlib

import numpy as np
from blam import BASE, Tag
from PIL import Image
from stage import ARCHIVE, ASSETS, EXE, ROOT, atomic_output, atomic_write, members

MAGIC = b"H3ID"
SCHEMA_VERSION = 1
TILE_SIZE = 128
PALETTE_WIDTH = 256

SCRATCH = ROOT / "impact_decals"
SCRATCH_STAGE = SCRATCH / "stage"
SCRATCH_TAGS = SCRATCH_STAGE / "tags"

OPTION_TAGS = (
    "shaders/decal_options/albedo_diffuse_only",
    "shaders/decal_options/albedo_palettized",
    "shaders/decal_options/albedo_palettized_plus_alpha",
    "shaders/decal_options/albedo_diffuse_plus_alpha",
    "shaders/decal_options/specular_modulate",
    "shaders/decal_options/bump_mapping_standard",
    "shaders/decal_options/tinting_unmodulated",
    "shaders/decal_options/tinting_partially_modulated",
    "shaders/decal_options/tinting_fully_modulated",
)

LOCATION_IDS = {
    "normal": 0,
    "forward": 1,
    "backward": 2,
    "reflection": 3,
    "gravity": 4,
    "up": 5,
    "water_surface": 6,
}


def srgb_to_linear(x):
    arr = np.asarray(x, dtype=np.float64)
    return np.where(arr <= 0.04045, arr / 12.92, ((arr + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x):
    arr = np.clip(np.asarray(x, dtype=np.float64), 0.0, 1.0)
    return np.where(
        arr <= 0.0031308, arr * 12.92, 1.055 * (arr ** (1.0 / 2.4)) - 0.055
    )


def norm_backslash(path):
    return path.replace("/", "\\").strip("\\")


def resolve_tag(rel_with_ext):
    norm = rel_with_ext.replace("\\", "/")
    p = BASE / norm
    if p.is_file():
        return p
    p2 = SCRATCH_TAGS / norm
    if p2.is_file():
        return p2
    return None


def ensure_tags(rel_paths, archive_set, label):
    missing = [r for r in sorted(set(rel_paths)) if resolve_tag(r) is None]
    if not missing:
        return []
    extractable = []
    absent = []
    for rel in missing:
        member = "tags\\" + norm_backslash(rel)
        if member in archive_set:
            extractable.append(member)
        else:
            absent.append(rel)
    if extractable:
        SCRATCH_STAGE.mkdir(parents=True, exist_ok=True)
        sel = SCRATCH / f"{label}.txt"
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
            stdout=subprocess.DEVNULL,
            check=True,
        )
        for member in extractable:
            assert (SCRATCH_STAGE / member.replace("\\", "/")).is_file(), member
    return absent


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
    w, h, fmt, curve = (
        int(b0["width"]),
        int(b0["height"]),
        int(b0["format"]),
        int(b0["curve"]),
    )
    buf = bm["processed pixel data"][b0["pixels offset"] :]
    if fmt == 11:
        img = Image.frombytes("RGBA", (w, h), buf, "raw", "BGRA")
    elif fmt == 10:
        img = Image.frombytes("RGB", (w, h), buf, "raw", "BGRX").convert("RGBA")
    elif fmt == 0:
        a = Image.frombytes("L", (w, h), buf)
        z = Image.new("L", (w, h), 0)
        img = Image.merge("RGBA", (z, z, z, a))
    elif fmt in (14, 15, 16):
        bc = {14: 1, 15: 2, 16: 3}[fmt]
        img = Image.frombytes("RGBA", (w, h), buf, "bcn", (bc,))
    else:
        raise ValueError(f"Unsupported RGBA bitmap format {fmt} in {rel}")
    return bm, img, curve


def apply_srgb_encode(rgb_u8, curve):
    """Encode decoded RGB into sRGB bytes for GL_SRGB8_ALPHA8 hardware decode."""
    if curve == 3:
        lut = np.rint(linear_to_srgb(np.arange(256) / 255.0) * 255.0).astype(np.uint8)
        return lut[rgb_u8]
    if curve in (1, 2):
        lut = np.rint(
            linear_to_srgb((np.arange(256) / 255.0) ** 2.0) * 255.0
        ).astype(np.uint8)
        return lut[rgb_u8]
    return rgb_u8


def pack_color_tile(rel):
    _, img, curve = decode_rgba_bitmap(rel)
    channels = [
        ch.resize((TILE_SIZE, TILE_SIZE), Image.Resampling.LANCZOS)
        for ch in img.split()
    ]
    arr = np.stack([np.asarray(ch, dtype=np.uint8) for ch in channels], axis=2)
    arr[:, :, :3] = apply_srgb_encode(arr[:, :, :3], curve)
    return arr


def pack_palette_row(rel):
    _, img, curve = decode_rgba_bitmap(rel)
    row = img.crop((0, 0, img.width, 1))
    channels = [
        ch.resize((PALETTE_WIDTH, 1), Image.Resampling.BILINEAR) for ch in row.split()
    ]
    arr = np.stack([np.asarray(ch, dtype=np.uint8) for ch in channels], axis=2)
    arr[:, :, :3] = apply_srgb_encode(arr[:, :, :3], curve)
    return arr.reshape(PALETTE_WIDTH, 4)


def pack_bump_tile(rel):
    p = resolve_tag(rel + ".bitmap")
    assert p is not None, f"Missing bump bitmap: {rel}"
    bm = Tag(p).parse()
    b0 = bm["bitmaps"][0]
    w, h, fmt = int(b0["width"]), int(b0["height"]), int(b0["format"])
    assert fmt == 33, f"Expected BC5_SNORM (33) for bump {rel}, got {fmt}"
    xy = decode_bc5_snorm(bm["processed pixel data"][b0["pixels offset"] :], w, h)
    ch0 = np.asarray(
        Image.fromarray(xy[:, :, 0], mode="F").resize(
            (TILE_SIZE, TILE_SIZE), Image.Resampling.BOX
        )
    )
    ch1 = np.asarray(
        Image.fromarray(xy[:, :, 1], mode="F").resize(
            (TILE_SIZE, TILE_SIZE), Image.Resampling.BOX
        )
    )
    rg = np.clip(np.stack([ch0, ch1], axis=2), -1.0, 1.0)
    return np.rint((rg * 0.5 + 0.5) * 255.0).astype(np.uint8)


def extract_bitmap_sprites(rel):
    """Extract c_decal::choose_sprite sequence/sprite bounds and aspect ratio."""
    p = resolve_tag(rel + ".bitmap")
    assert p is not None, f"Missing bitmap: {rel}"
    bm = Tag(p).parse()
    b0 = bm["bitmaps"][0]
    w, h = float(b0["width"]), float(b0["height"])
    raw_seqs = bm.get("manual sequences") or bm.get("sequences") or []
    seqs = []
    aspect = w / h if h > 0 else 1.0
    for seq in raw_seqs:
        sprites = []
        for sp in seq.get("sprites") or []:
            x0, x1 = float(sp["left"]), float(sp["right"])
            y0, y1 = float(sp["top"]), float(sp["bottom"])
            sw, sh = x1 - x0, y1 - y0
            if sw > 0 and sh > 0:
                sprites.append([round(x0, 6), round(y0, 6), round(sw, 6), round(sh, 6)])
        if sprites:
            seqs.append(sprites)
    if seqs:
        sw, sh = seqs[0][0][2], seqs[0][0][3]
        if sh * h > 0:
            aspect = (sw * w) / (sh * h)
    return seqs, round(float(aspect), 6)


def parse_function(data, is_color=False):
    """Parse c_function_definition payload (source/math/function_definitions.cpp)."""
    b = bytes(data)
    kind, flags, count = int(b[0]), int(b[1]), int(b[2])
    rec = {"type": kind, "flags": flags, "clamp": bool(flags & 4)}
    if is_color:
        slot_map = {1: [0], 2: [0, 3], 3: [0, 1, 3], 4: [0, 1, 2, 3]}
        slots = slot_map.get(count, [0])
        # s_function_definition_internal::colors[i] is ARGB little-endian (B,G,R,A)
        rec["colors"] = [
            [
                round(int(b[4 + i * 4 + 2]) / 255.0, 6),
                round(int(b[4 + i * 4 + 1]) / 255.0, 6),
                round(int(b[4 + i * 4 + 0]) / 255.0, 6),
            ]
            for i in slots
        ]
    else:
        lo, hi = struct.unpack_from("<ff", b, 4)
        rec["constant"] = bool(count)
        rec["range"] = [round(float(lo), 6), round(float(hi), 6)]
    if kind == 8:
        nparts = struct.unpack_from("<I", b, 32)[0]
        parts = []
        off = 36
        for _ in range(nparts):
            pt = int(b[off])
            dom = float(struct.unpack_from("<f", b, off + 4)[0])
            if pt == 4:
                slope, offset = struct.unpack_from("<ff", b, off + 8)
                parts.append(
                    {
                        "type": 4,
                        "domain_max": 1e30 if dom > 1e30 else round(dom, 6),
                        "slope": round(float(slope), 6),
                        "offset": round(float(offset), 6),
                    }
                )
                off += 16
            elif pt == 7:
                c0, c1, c2, c3 = struct.unpack_from("<4f", b, off + 8)
                parts.append(
                    {
                        "type": 7,
                        "domain_max": 1e30 if dom > 1e30 else round(dom, 6),
                        "coeff": [
                            round(float(c0), 6),
                            round(float(c1), 6),
                            round(float(c2), 6),
                            round(float(c3), 6),
                        ],
                    }
                )
                off += 24
            else:
                raise ValueError(f"Unsupported multi-part function type {pt}")
        rec["parts"] = parts
    return rec


def load_option_defaults(archive_set):
    ensure_tags([f"{opt}.render_method_option" for opt in OPTION_TAGS], archive_set, "rmop")
    out = {}
    for opt in OPTION_TAGS:
        p = resolve_tag(f"{opt}.render_method_option")
        assert p is not None, f"Missing option tag: {opt}"
        t = Tag(p).parse()
        params = {}
        for prm in t.get("parameters") or []:
            c = int(prm["default color"])
            rgb = [((c >> 16) & 255) / 255.0, ((c >> 8) & 255) / 255.0, (c & 255) / 255.0]
            params[prm["parameter name"]] = {
                "real": round(float(prm["default real value"]), 6),
                "rgb": [round(v, 6) for v in rgb],
                "bitmap": norm_backslash(prm["default bitmap"]["path"])
                if prm.get("default bitmap")
                else None,
            }
        out[opt.split("/")[-1]] = params
    return out


def discover_effect_paths(archive_set):
    """Discover all impact/detonation effect paths (backslash, no extension)."""
    effe_paths = set()
    mat_fx_tags = set()
    sources = []

    im_path = ASSETS / "impact_materials.json"
    if im_path.is_file():
        im = json.loads(im_path.read_text(encoding="utf8"))
        for row in im.get("effects") or []:
            p = row["path"] if isinstance(row, dict) else str(row)
            if p:
                p = norm_backslash(p)
                if p.lower().endswith(".effect"):
                    p = p[:-7]
                effe_paths.add(p)
        sources.append("impact_materials.json")

    sd_path = ASSETS / "sandbox_data.json"
    if sd_path.is_file():
        sd = json.loads(sd_path.read_text(encoding="utf8"))
        for k in sd.get("tags") or {}:
            if k.endswith(".projectile"):
                p = resolve_tag(k)
                if not p:
                    continue
                t = Tag(p).parse()
                me = (t.get("object") or {}).get("material effects")
                if isinstance(me, dict) and me.get("path"):
                    mat_fx_tags.add(norm_backslash(me["path"]) + ".material_effects")
                for v in t.values():
                    if isinstance(v, dict) and v.get("group") == "effe" and v.get("path"):
                        effe_paths.add(norm_backslash(v["path"]))
            elif k.endswith((".weapon", ".vehicle")):
                p = resolve_tag(k)
                if not p:
                    continue
                t = Tag(p).parse()
                obj = (
                    t.get("object")
                    or (t.get("item") or {}).get("object")
                    or (t.get("unit") or {}).get("object")
                    or {}
                )
                me = obj.get("material effects")
                if isinstance(me, dict) and me.get("path"):
                    mat_fx_tags.add(norm_backslash(me["path"]) + ".material_effects")
        sources.append("sandbox_data.json")

    for m in archive_set:
        if m.startswith("tags\\fx\\material_effects\\objects\\weapons\\") and m.endswith(
            ".material_effects"
        ):
            mat_fx_tags.add(m[5:])
    sources.append("H3EK.7z:fx\\material_effects\\objects\\weapons\\*")

    ensure_tags(mat_fx_tags, archive_set, "material_effects")
    for mf in sorted(mat_fx_tags):
        p = resolve_tag(mf)
        if not p:
            continue
        t = Tag(p).parse()
        for blk in t.get("effects") or []:
            for list_key in ("effects", "old materials (DO NOT USE)"):
                for row in blk.get(list_key) or []:
                    for rk in ("tag (effect or sound)", "effect", "tag"):
                        ref = row.get(rk)
                        if (
                            isinstance(ref, dict)
                            and ref.get("group") == "effe"
                            and ref.get("path")
                        ):
                            effe_paths.add(norm_backslash(ref["path"]))

    ensure_tags([e + ".effect" for e in effe_paths], archive_set, "effects")
    return sorted(effe_paths), sources


def build_contact_sheet(color_tiles, color_names, out_path):
    """Build a compact visual contact sheet of representative impact decals."""
    pick_keys = [
        "impact_hard_metal_medium",
        "impact_hard_metal_large",
        "impact_tough_terrain_medium",
        "impact_hard_terrain_medium",
        "impact_plasma\\_bitmaps\\impact_hard_metal_medium",
        "plasma_impact_medium",
        "impact_hard_metal_explosion",
        "blast_scorch_medium",
        "blast_scorch_ring",
        "impact_hard_terrain_concrete_medium",
        "impact_soft_medium",
        "impact_brittle_medium",
    ]
    chosen = []
    for k in pick_keys:
        for i, name in enumerate(color_names):
            if k in name and i not in chosen:
                chosen.append(i)
                break
    if not chosen:
        chosen = list(range(min(12, len(color_tiles))))
    cols = 4
    rows = max(1, (len(chosen) + cols - 1) // cols)
    sheet = Image.new("RGBA", (cols * TILE_SIZE, rows * TILE_SIZE), (24, 24, 28, 255))
    for idx, tile_i in enumerate(chosen):
        c, r = idx % cols, idx // cols
        tile_img = Image.fromarray(color_tiles[tile_i], mode="RGBA")
        sheet.paste(tile_img, (c * TILE_SIZE, r * TILE_SIZE))
    with atomic_output(out_path) as tmp:
        sheet.save(tmp, format="PNG", optimize=True)


def build():
    archive_set = set(members())
    option_defaults = load_option_defaults(archive_set)
    effe_paths, discovery_sources = discover_effect_paths(archive_set)

    effect_entries = {}
    decs_set = set()
    for ep in effe_paths:
        p = resolve_tag(ep + ".effect")
        if not p:
            continue
        t = Tag(p).parse()
        locs = t.get("locations") or []
        parts_out = []
        for ev in t.get("events") or []:
            ev_flags = int(ev.get("flags", 0))
            if ev_flags & 1:
                continue  # disabled for debugging
            skip_fraction = round(float(ev.get("skip fraction", 0.0)), 6)
            delay_min, delay_max = ev.get("delay bounds") or (0.0, 0.0)
            for part in ev.get("parts") or []:
                ref = part.get("type")
                if not (
                    isinstance(ref, dict)
                    and ref.get("group") == "decs"
                    and ref.get("path")
                ):
                    continue
                pflags = int(part.get("flags", 0))
                if pflags & 8:
                    continue  # disabled for debugging
                decs_path = norm_backslash(ref["path"])
                decs_set.add(decs_path)
                li = int(part.get("location", -1))
                lname = (
                    locs[li].get("marker name", "forward")
                    if 0 <= li < len(locs)
                    else "forward"
                )
                vmin, vmax = part.get("velocity bounds") or (0.0, 0.0)
                parts_out.append(
                    {
                        "decal_system": decs_path,
                        "location": lname,
                        "location_id": LOCATION_IDS.get(lname, 1),
                        "flags": pflags,
                        "skip_fraction": skip_fraction,
                        "delay_min": round(float(delay_min), 6),
                        "delay_max": round(float(delay_max), 6),
                        "velocity_min": round(float(vmin), 6),
                        "velocity_max": round(float(vmax), 6),
                        "velocity_cone_angle": round(
                            float(part.get("velocity cone angle", 0.0)), 6
                        ),
                    }
                )
        if parts_out:
            effect_entries[ep] = parts_out

    ensure_tags([d + ".decal_system" for d in decs_set], archive_set, "decal_systems")

    # Collect all active bitmaps before decoding.
    active_color_bms = set()
    active_palette_bms = set()
    active_bump_bms = set()
    parsed_systems = {}
    for dp in sorted(decs_set):
        p = resolve_tag(dp + ".decal_system")
        if not p:
            continue
        t = Tag(p).parse()
        parsed_systems[dp] = t
        for d in t.get("decals") or []:
            rm = d.get("actual shader?") or {}
            opts = [
                int(o["short"] if isinstance(o, dict) else o)
                for o in (rm.get("options") or [])
            ]
            while len(opts) < 6:
                opts.append(0)
            albedo, bump = opts[0], opts[4]
            params = {pr["parameter name"]: pr for pr in (rm.get("parameters") or [])}
            bm_base = (params.get("base_map") or {}).get("bitmap")
            if isinstance(bm_base, dict) and bm_base.get("path"):
                active_color_bms.add(norm_backslash(bm_base["path"]))
            if albedo in (1, 2):
                bm_pal = (params.get("palette") or {}).get("bitmap")
                if isinstance(bm_pal, dict) and bm_pal.get("path"):
                    active_palette_bms.add(norm_backslash(bm_pal["path"]))
            if albedo in (2, 3):
                bm_a = (params.get("alpha_map") or {}).get("bitmap")
                if isinstance(bm_a, dict) and bm_a.get("path"):
                    active_color_bms.add(norm_backslash(bm_a["path"]))
            if bump in (1, 2):
                bm_b = (params.get("bump_map") or {}).get("bitmap")
                if isinstance(bm_b, dict) and bm_b.get("path"):
                    active_bump_bms.add(norm_backslash(bm_b["path"]))

    all_bms = active_color_bms | active_palette_bms | active_bump_bms
    absent_bms = ensure_tags([b + ".bitmap" for b in all_bms], archive_set, "bitmaps")
    assert not absent_bms, f"Missing active decal bitmaps: {absent_bms}"

    color_names = sorted(active_color_bms)
    palette_names = sorted(active_palette_bms)
    bump_names = sorted(active_bump_bms)
    color_idx = {n: i for i, n in enumerate(color_names)}
    palette_idx = {n: i for i, n in enumerate(palette_names)}
    bump_idx = {n: i for i, n in enumerate(bump_names)}

    color_tiles = [pack_color_tile(n) for n in color_names]
    palette_rows = [pack_palette_row(n) for n in palette_names]
    bump_tiles = [pack_bump_tile(n) for n in bump_names]
    sprite_cache = {n: extract_bitmap_sprites(n) for n in color_names}

    # Compile decal_system definitions matching s_decals_system_definition & c_decal_definition.
    system_list = []
    system_idx_map = {}
    for dp in sorted(parsed_systems):
        t = parsed_systems[dp]
        sys_idx = len(system_list)
        system_idx_map[dp] = sys_idx
        near_d, far_d = t.get("distance fade range") or (0.0, 0.0)
        # Confirmed in MCC guardian.map: tag postprocess defaults (0, 0) to (10.0, 15.0).
        if near_d == 0.0 and far_d == 0.0:
            near_d, far_d = 10.0, 15.0
        layers = []
        max_rad = float(t.get("runtime max radius", 0.0))
        for d in t.get("decals") or []:
            rm = d.get("actual shader?") or {}
            opts = [
                int(o["short"] if isinstance(o, dict) else o)
                for o in (rm.get("options") or [])
            ]
            while len(opts) < 6:
                opts.append(0)
            albedo, _blend_mode, render_pass, specular, bump_mapping, tinting = opts[:6]
            params = {pr["parameter name"]: pr for pr in (rm.get("parameters") or [])}

            base_bm = norm_backslash(params["base_map"]["bitmap"]["path"])
            seqs, aspect = sprite_cache[base_bm]
            has_sprite = len(seqs) > 0

            alpha_bm = None
            if albedo in (2, 3) and (params.get("alpha_map") or {}).get("bitmap"):
                alpha_bm = norm_backslash(params["alpha_map"]["bitmap"]["path"])
            pal_bm = None
            if albedo in (1, 2) and (params.get("palette") or {}).get("bitmap"):
                pal_bm = norm_backslash(params["palette"]["bitmap"]["path"])
            bump_bm = None
            if bump_mapping in (1, 2) and (params.get("bump_map") or {}).get("bitmap"):
                bump_bm = norm_backslash(params["bump_map"]["bitmap"]["path"])

            # Runtime flags from source/effects/decals.cpp & render_mesh.cpp:
            # bit 0: specular modulate; bit 1: needs normals (bump); bit 2: has sprite
            rt_flags = (
                (1 if specular == 1 else 0)
                | (2 if bump_mapping in (1, 2) else 0)
                | (4 if has_sprite else 0)
            )

            # Extract constant & decal_age-animated shader parameters.
            def get_scalar(name, default_val, _params=params):
                pr = _params.get(name)
                if not pr:
                    return default_val, None
                for an in pr.get("animated parameters") or []:
                    if an["type"] == 0:
                        fn = parse_function(an["function"]["data"], is_color=False)
                        if an.get("input name") == "decal_age":
                            return fn["range"][0], fn
                        if fn["type"] == 1:
                            return fn["range"][0], None
                v = float(pr.get("real", 0.0))
                return (v if v != 0.0 else default_val), None

            def get_color(name, default_rgb, _params=params):
                pr = _params.get(name)
                if not pr:
                    return list(default_rgb), None
                for an in pr.get("animated parameters") or []:
                    if an["type"] == 1:
                        fn = parse_function(an["function"]["data"], is_color=True)
                        if an.get("input name") == "decal_age":
                            return fn["colors"][0], fn
                        if fn["colors"]:
                            return fn["colors"][0], None
                return list(default_rgb), None

            tint_def = option_defaults.get(
                {
                    1: "tinting_unmodulated",
                    2: "tinting_partially_modulated",
                    3: "tinting_fully_modulated",
                }.get(tinting, "tinting_unmodulated"),
                {},
            )
            u_tiles, _ = get_scalar("u_tiles", 1.0)
            v_tiles, _ = get_scalar("v_tiles", 1.0)
            spec_mult, _ = get_scalar("specular_multiplier", 0.0)
            intensity, _ = get_scalar(
                "intensity", (tint_def.get("intensity") or {}).get("real", 1.0)
            )
            mod_default = (
                1.0
                if tinting == 3
                else (tint_def.get("modulation_factor") or {}).get("real", 1.0)
                if tinting == 2
                else 0.0
            )
            mod_factor, mod_anim = get_scalar("modulation_factor", mod_default)
            tint_rgb, tint_anim = get_color(
                "tint_color", (tint_def.get("tint_color") or {}).get("rgb", [1.0, 1.0, 1.0])
            )

            rmin, rmax = d.get("radius") or (0.05, 0.05)
            dmin, dmax = d.get("decay time") or (5.0, 5.0)
            lmin, lmax = d.get("lifespan") or (10.0, 10.0)
            max_rad = max(max_rad, float(rmin), float(rmax))

            layers.append(
                {
                    "name": d.get("decal name", ""),
                    "flags": rt_flags,
                    "radius_min": round(float(rmin), 6),
                    "radius_max": round(float(rmax), 6),
                    "decay_min": round(float(dmin), 6),
                    "decay_max": round(float(dmax), 6),
                    "lifespan_min": round(float(lmin), 6),
                    "lifespan_max": round(float(lmax), 6),
                    "clamp_angle": round(float(d.get("clamp angle", 25.0)), 6),
                    "cull_angle": round(float(d.get("cull angle", 110.0)), 6),
                    "pass": render_pass,
                    "specular_multiplier": round(float(spec_mult), 6),
                    "bitmap_aspect": aspect,
                    "options": opts[:6],
                    "base_tex": color_idx[base_bm],
                    "alpha_tex": color_idx[alpha_bm] if alpha_bm is not None else -1,
                    "palette_row": palette_idx[pal_bm] if pal_bm is not None else -1,
                    "bump_tex": bump_idx[bump_bm] if bump_bm is not None else -1,
                    "u_tiles": round(float(u_tiles), 6),
                    "v_tiles": round(float(v_tiles), 6),
                    "tint_color": tint_rgb,
                    "intensity": round(float(intensity), 6),
                    "modulation_factor": round(float(mod_factor), 6),
                    "tint_anim": tint_anim,
                    "modulation_anim": mod_anim,
                    "sequences": seqs,
                }
            )

        system_list.append(
            {
                "path": dp,
                "flags": int(t.get("flags", 0)),
                "overlap_max_count": int(t.get("max overlapping", 0)),
                "overlap_amount": round(float(t.get("overlapping threshold", 0.0)), 6),
                "near_distance": round(float(near_d), 6),
                "far_distance": round(float(far_d), 6),
                "radius_max": round(float(max_rad), 6),
                "decals": layers,
            }
        )

    # Remap effect part decal_system paths to indices (and keep path for readability).
    effects_manifest = {}
    for ep, parts in sorted(effect_entries.items()):
        resolved_parts = []
        for pt in parts:
            if pt["decal_system"] not in system_idx_map:
                continue
            resolved_parts.append(
                {
                    **pt,
                    "system_index": system_idx_map[pt["decal_system"]],
                }
            )
        if resolved_parts:
            effects_manifest[ep] = resolved_parts

    manifest = {
        "format": "H3ID",
        "version": SCHEMA_VERSION,
        "tile_size": TILE_SIZE,
        "palette_width": PALETTE_WIDTH,
        "sources": discovery_sources,
        "color_textures": color_names,
        "palette_textures": palette_names,
        "bump_textures": bump_names,
        "systems": system_list,
        "effects": effects_manifest,
    }

    ASSETS.mkdir(parents=True, exist_ok=True)
    json_path = ASSETS / "impact_decals.json"
    atomic_write(
        json_path,
        (json.dumps(manifest, separators=(",", ":"), allow_nan=False) + "\n").encode(
            "utf8"
        ),
    )

    header = json.dumps(manifest, separators=(",", ":"), allow_nan=False).encode("utf8")
    header += b" " * ((-len(header)) % 4)
    color_bytes = b"".join(tile.tobytes() for tile in color_tiles)
    palette_bytes = b"".join(row.tobytes() for row in palette_rows)
    bump_bytes = b"".join(tile.tobytes() for tile in bump_tiles)
    raw = (
        struct.pack("<4sI", MAGIC, len(header))
        + header
        + color_bytes
        + palette_bytes
        + bump_bytes
    )
    bin_path = ASSETS / "impact_decals.bin"
    atomic_write(bin_path, zlib.compress(raw, 9))

    png_path = ASSETS / "impact_decals.png"
    build_contact_sheet(color_tiles, color_names, png_path)

    print(
        f"impact_decals: {len(effects_manifest)} effects, {len(system_list)} systems, "
        f"{sum(len(s['decals']) for s in system_list)} layers, "
        f"{len(color_names)} color + {len(palette_names)} palette + {len(bump_names)} bump textures; "
        f"bin={bin_path.stat().st_size:,} B, json={json_path.stat().st_size:,} B, png={png_path.stat().st_size:,} B"
    )


if __name__ == "__main__":
    build()
