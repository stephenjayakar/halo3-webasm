"""Offline verification of web/assets/contacts.json against H3C1 and MCC maps."""

import json
import math
import struct
from collections import Counter

from blam import BASE, Tag
from catalog import shader_path
from extract_contacts import (
    SLIP_SURFACE_FLAG,
    decode_h3c1_surfaces,
    resolve_pair,
)
from extract_physics import material_properties
from map_objects import DAMAGEABLE, collision_instances, read
from stage import ASSETS, MCC
from tags import LEVELS, stem

MATG_MATERIALS_OFFSET = 0x464
MATG_MATERIAL_STRIDE = 0x170
SBSP_COLLISION_MATERIALS_OFFSET = 0x28
HLMT_MATERIALS_OFFSET = 0x7C


class MCCMap:
    """Minimal read-only tag-table reader for 64-bit MCC Halo 3 cache files."""

    def __init__(self, path):
        self.data = path.read_bytes()
        m = self.data
        assert m[:4] == b"daeh", path
        self.vbase = struct.unpack_from("<Q", m, 0x2E0)[0]
        tags_vaddr = struct.unpack_from("<Q", m, 0x2E8)[0]
        # Texture payloads can contain the same four bytes as the tag header.
        # The header is word aligned and repeats the external filename count.
        n = struct.unpack_from("<I", m, 0x20)[0]
        sgat_off = m.find(b"sgat", 0x44)
        while sgat_off != -1 and (sgat_off % 4 or struct.unpack_from("<I", m, sgat_off - 0x34)[0] != n):
            sgat_off = m.find(b"sgat", sgat_off + 1)
        assert sgat_off > 0x44, path
        tags_hdr_off = sgat_off - 0x44
        self.tag_file_base = tags_hdr_off - (tags_vaddr - self.vbase)
        grp_cnt, _, grp_va, tag_cnt, _, tag_va = struct.unpack_from("<IIQIIQ", m, tags_hdr_off)

        f_cnt, f_off_va, _, f_idx_va = struct.unpack_from("<4I", m, 0x20)
        _, _, _, s_idx_va = struct.unpack_from("<4I", m, 0x30)
        assert f_cnt == tag_cnt
        debug_off = None
        for cand in (0x3000, 0x4000, 0x5000):
            probe = cand + (f_off_va - s_idx_va)
            if m.find(b"globals\\globals\x00", probe, probe + 256) >= 0:
                debug_off = cand
                break
        assert debug_off is not None, path
        debug_delta = s_idx_va - debug_off
        f_off = f_off_va - debug_delta
        f_idx = f_idx_va - debug_delta

        tag_names = []
        for i in range(tag_cnt):
            idx = struct.unpack_from("<i", m, f_idx + i * 4)[0]
            if idx < 0:
                tag_names.append("")
            else:
                end = m.index(b"\0", f_off + idx)
                tag_names.append(m[f_off + idx : end].decode("latin1"))

        grp_off = self.va_to_file(grp_va)
        groups = [
            m[grp_off + i * 16 : grp_off + i * 16 + 4][::-1].decode("latin1")
            for i in range(grp_cnt)
        ]
        tag_off = self.va_to_file(tag_va)
        self.tags = []
        self.by_key = {}
        for i in range(tag_cnt):
            gi, _salt, addr = struct.unpack_from("<hHI", m, tag_off + i * 8)
            grp = groups[gi] if 0 <= gi < len(groups) else None
            self.tags.append((grp, tag_names[i], addr))
            if grp is not None and tag_names[i]:
                self.by_key[(grp, tag_names[i])] = i

    def va_to_file(self, va):
        return self.tag_file_base + (va - self.vbase)

    def ptr_to_file(self, addr32):
        return self.tag_file_base + (addr32 * 4 - self.vbase)

    def block(self, file_off):
        cnt, addr, _ = struct.unpack_from("<iII", self.data, file_off)
        return cnt, self.ptr_to_file(addr) if cnt > 0 else 0

    def tag_offset(self, group, name):
        idx = self.by_key[(group, name)]
        return self.ptr_to_file(self.tags[idx][2])


def verify_override_logic():
    """Unit check for instance_overrides + slip_pairs precedence in resolve_pair."""
    synthetic = {
        "pairs": [[0.0, 0.3], [0.8, 0.35], [0.85, 0.3]],
        "default_pair": 1,
        "slots": [1, None],
        "slip_pairs": [None, None, 0],
        "instance_overrides": {"99": {"0": 2}},
    }
    assert resolve_pair(synthetic, 0, 0, 0) == 1
    assert resolve_pair(synthetic, 99, 0, 0) == 2
    assert resolve_pair(synthetic, 99, 0, SLIP_SURFACE_FLAG) == 0
    assert resolve_pair(synthetic, 99, 255, 0) == 1


def verify_level(level, entry, tag_mats, globals_names):
    name = LEVELS[level][0]
    meta = json.loads((ASSETS / f"{level}_meta.json").read_text(encoding="utf8"))
    meta_slots = meta["collision_materials"]
    bsp = Tag(BASE / f"levels/multi/{name}/{name}.scenario_structure_bsp").parse()
    bsp_cm = bsp["collision materials"]
    bsp_objs = bsp["instanced geometry instances"]
    bsp_inst_count = sum(1 for o in bsp_objs if o["flags"] & 8)

    # Confirm all BSP instanced geometry physics shapes have runtime model index == -1
    # (so c_collision_surface_shape::get_global_material_type indexes sbsp.collision_materials).
    for o in bsp_objs:
        for bp in o["bsp_physics"]:
            assert bp["runtime model definition tag index"] == -1, (level, o["name"])

    assert entry["bsp_slot_count"] == len(bsp_cm)
    assert entry["bsp_instance_count"] == bsp_inst_count
    assert len(entry["slots"]) == len(meta_slots)
    assert len(entry["materials"]) == len(meta_slots)
    assert len(entry["sources"]) == len(meta_slots)
    assert len(entry["slip_pairs"]) == len(entry["pairs"])

    pairs = entry["pairs"]
    assert pairs == sorted(pairs) and len({tuple(p) for p in pairs}) == len(pairs)
    for fric, rest in pairs:
        assert math.isfinite(fric) and math.isfinite(rest)
        assert 0.0 <= fric <= 2.0 and 0.0 <= rest <= 1.0, (level, fric, rest)

    # 1. Cross-check against processed MCC .map cache.
    map_path = MCC / f"halo3/maps/{name}.map"
    mp = MCCMap(map_path)

    # 1a. Verify all 245 matg global materials match extract_physics.material_properties().
    matg_off = mp.tag_offset("matg", "globals\\globals")
    m_cnt, m_off = mp.block(matg_off + MATG_MATERIALS_OFFSET)
    assert m_cnt == len(globals_names) == 245, (level, m_cnt)
    mcc_mats = []
    for i, gname in enumerate(globals_names):
        fric, rest, dens = struct.unpack_from("<fff", mp.data, m_off + i * MATG_MATERIAL_STRIDE + 0x18)
        tp = tag_mats[gname]
        assert abs(fric - tp["friction"]) < 1e-6, (level, gname, fric, tp["friction"])
        assert abs(rest - tp["restitution"]) < 1e-6, (level, gname, rest, tp["restitution"])
        assert abs(dens - tp["density"]) < 1e-3, (level, gname, dens, tp["density"])
        mcc_mats.append((gname, fric, rest))

    # 1b. Verify every sbsp.collision_materials entry matches contacts.json and MCC.
    sbsp_off = mp.tag_offset("sbsp", f"levels\\multi\\{name}\\{name}")
    cm_cnt, cm_off = mp.block(sbsp_off + SBSP_COLLISION_MATERIALS_OFFSET)
    assert cm_cnt == len(bsp_cm), (level, cm_cnt, len(bsp_cm))
    rmtr_multi = []
    for i in range(cm_cnt):
        row = cm_off + i * 0x18
        grp_raw = mp.data[row : row + 4][::-1].decode("latin1")
        datum = struct.unpack_from("<i", mp.data, row + 12)[0]
        gmat, conv, _seam, _flg = struct.unpack_from("<hhhH", mp.data, row + 16)
        assert conv == -1, (level, i, conv)
        rm_idx = datum & 0xFFFF if datum != -1 else -1
        rm_path = mp.tags[rm_idx][1] if rm_idx >= 0 else None
        assert meta_slots[i] == rm_path, (level, i, meta_slots[i], rm_path)
        assert 0 <= gmat < len(mcc_mats), (level, i, gmat)
        mcc_name, mcc_f, mcc_r = mcc_mats[gmat]
        assert entry["materials"][i] == mcc_name, (level, i, entry["materials"][i], mcc_name)
        pair_idx = entry["slots"][i]
        assert pair_idx is not None and 0 <= pair_idx < len(pairs), (level, i, pair_idx)
        assert abs(pairs[pair_idx][0] - mcc_f) < 1e-6, (level, i, pairs[pair_idx], (mcc_f, mcc_r))
        assert abs(pairs[pair_idx][1] - mcc_r) < 1e-6, (level, i, pairs[pair_idx], (mcc_f, mcc_r))
        if grp_raw == "rmtr":
            assert entry["sources"][i] in ("rmtr", "rmtr_empty")
            shader = Tag(shader_path(bsp_cm[i]["render method"])).parse()
            layer_mats = [shader.get(f"material name {k}", "") for k in range(4)]
            layer_pairs = {
                (round(tag_mats[m]["friction"], 6), round(tag_mats[m]["restitution"], 6))
                for m in layer_mats
                if m
            }
            if len(layer_pairs) > 1:
                rmtr_multi.append((i, rm_path, mcc_name, layer_mats))
        else:
            assert grp_raw in {"rmsh", "rmhg", "rmcs", "rmfl"}
            assert entry["sources"][i] in (grp_raw, f"{grp_raw}_empty")

    # 2. Decode H3C1 and verify every single face, grouped by BSP / BSP instance / crate.
    meshes, transforms = decode_h3c1_surfaces(ASSETS / f"{level}_collision.bin")
    crate_records = []
    for row, model_name, materials, bsp_part, transform, shield in collision_instances(level):
        st = stem(row["path"])
        idx = len(crate_records)
        instance = meta["object_colliders"][idx]
        assert instance["model"] == model_name and instance["id"] == st
        assert instance["instance"] == bsp_inst_count + idx + 1 and instance["shield"] == shield
        assert instance["damage"] == (st in DAMAGEABLE), (level, row["path"])
        crate_records.append((model_name, st, instance["damage"], read(model_name, "model")))
    assert len(crate_records) == entry["crate_instance_count"]
    assert bsp_inst_count + len(crate_records) == len(transforms)

    # Confirm damageable crate instance IDs match meta["crates"].
    dmg_inst_from_crates = [
        bsp_inst_count + ci + 1
        for ci, (_, _, is_dmg, _) in enumerate(crate_records)
        if is_dmg
    ]
    dmg_inst_from_meta = [
        inst for c in meta["crates"] for inst in c["damage"]["instances"]
    ]
    assert dmg_inst_from_crates == dmg_inst_from_meta, (level, dmg_inst_from_crates, dmg_inst_from_meta)

    # Read the actual runtime collision values. The phmo primitive block order
    # and 64-bit strides are in physics_model_definition_types.h and
    # physics_model_definitions.cpp. A shared local .coll name need not
    # resolve to the same global material on two different instances.
    crate_expected = {}
    for ci, (cpath, st, is_dmg, model) in enumerate(crate_records):
        inst_id = bsp_inst_count + ci + 1
        pm_ref = model.get("physics_model")
        pm_tag = read(pm_ref["path"], "physics_model") if pm_ref else None
        solid = {i: m["name"] for i, m in enumerate(pm_tag["materials"] if pm_tag else [])
                 if m["phantom type"] < 0}
        contact = {}
        if solid:
            phmo_off = mp.tag_offset("phmo", pm_ref["path"])
            for b, stride in enumerate((0xA0, 0xD0, 0x70, 0xE0, 0x90, 0xA0)):
                cnt, start = mp.block(phmo_off + 0x70 + b * 12)
                for k in range(cnt):
                    material, f, r = struct.unpack_from("<h6xff", mp.data, start + k * stride + 4)
                    if material in solid:
                        assert contact.setdefault(material, (f, r)) == (f, r), (level, cpath, material)
        else:
            hlmt_off = mp.tag_offset("hlmt", cpath)
            h_cnt, h_off = mp.block(hlmt_off + HLMT_MATERIALS_OFFSET)
            cm_tag = read(model["collision model"]["path"], "collision_model")
            for k in range(h_cnt):
                rec = h_off + k * 0x14
                _msid, _mtype, _dsec, rcoll, _rdmg, _gsid, gmat = struct.unpack_from("<ihhhhih", mp.data, rec)
                if rcoll >= 0:
                    contact[cm_tag["materials"][rcoll]["name"]] = mcc_mats[gmat][1:3]
        for word in set(meshes[transforms[inst_id - 1]]):
            slot = word & 255
            if slot == 255:
                continue
            key = meta_slots[slot]
            if solid:
                key = next((i for i, v in solid.items() if v == key), next(iter(solid)))
            assert key in contact, (level, cpath, key, contact)
            crate_expected[inst_id, slot] = contact[key]

    # Walk every single H3C1 face in all 3 categories.
    pair_face_counts = Counter()
    slot_face_counts = Counter()
    category_counts = Counter()
    slip_counts = Counter()
    unassigned_counts = Counter()

    def check_face(category, inst_id, word):
        slot = word & 255
        flags = word >> 8
        if category in ("bsp_main", "bsp_instance"):
            assert slot == 255 or 0 <= slot < len(bsp_cm), (level, category, inst_id, slot)
        else:
            assert slot == 255 or len(bsp_cm) <= slot < len(meta_slots), (level, category, inst_id, slot)
        pair_idx = resolve_pair(entry, inst_id, slot, flags, SLIP_SURFACE_FLAG)
        assert 0 <= pair_idx < len(pairs)
        fric, rest = pairs[pair_idx]
        if slot == 255:
            unassigned_counts[category] += 1
            base_f, base_r = mcc_mats[0][1], mcc_mats[0][2]
        elif category in ("bsp_main", "bsp_instance"):
            base_idx = entry["slots"][slot]
            base_f, base_r = pairs[base_idx]
        else:
            base_f, base_r = crate_expected[inst_id, slot]
        if flags & SLIP_SURFACE_FLAG:
            slip_counts[category] += 1
            assert fric == 0.0 and abs(rest - base_r) < 1e-6, (level, inst_id, slot, flags, (fric, rest), (base_f, base_r))
        else:
            assert abs(fric - base_f) < 1e-6 and abs(rest - base_r) < 1e-6, (
                level,
                inst_id,
                slot,
                (fric, rest),
                (base_f, base_r),
            )
        pair_face_counts[pair_idx] += 1
        slot_face_counts[slot] += 1
        category_counts[category] += 1

    for word in meshes[0]:
        check_face("bsp_main", 0, word)
    for ti in range(bsp_inst_count):
        for word in meshes[transforms[ti]]:
            check_face("bsp_instance", ti + 1, word)
    for ci, (_, _, is_dmg, _) in enumerate(crate_records):
        inst_id = bsp_inst_count + ci + 1
        cat = "crate_damageable" if is_dmg else "static_object"
        crate_pairs = set()
        for word in meshes[transforms[bsp_inst_count + ci]]:
            check_face(cat, inst_id, word)
            crate_pairs.add(resolve_pair(entry, inst_id, word & 255, word >> 8, SLIP_SURFACE_FLAG))
        if is_dmg:
            assert len(crate_pairs) == 1, (level, inst_id, crate_pairs)

    # Confirm stripped phantom slots have 0 faces and null mapping.
    for slot, cname in enumerate(meta_slots):
        if slot >= len(bsp_cm) and cname and cname.startswith("phantom"):
            assert slot_face_counts[slot] == 0
            assert entry["slots"][slot] is None
            assert entry["materials"][slot] is None
            assert entry["sources"][slot] == "phantom"
        else:
            assert entry["slots"][slot] is not None

    # Confirm 100% of pairs are actually referenced by >= 1 face (zero dead pairs).
    assert set(pair_face_counts.keys()) == set(range(len(pairs))), (
        level,
        set(range(len(pairs))) - set(pair_face_counts.keys()),
    )

    total = sum(category_counts.values())
    print(
        f"VERIFIED {level} ({name}.map): {total} faces "
        f"(bsp={category_counts['bsp_main']}, bsp_inst={category_counts['bsp_instance']}, "
        f"prop={category_counts['static_object']}, dmg_crate={category_counts['crate_damageable']}), "
        f"default_255={sum(unassigned_counts.values())}, slip={sum(slip_counts.values())}, "
        f"pairs={len(pairs)}, overrides={len(entry['instance_overrides'])}"
    )
    for p_idx, (f, r) in enumerate(pairs):
        print(f"  pair[{p_idx}] = ({f:.4f}, {r:.4f}) : {pair_face_counts[p_idx]:6d} faces")
    if rmtr_multi:
        print(f"  note: {len(rmtr_multi)} rmtr slots have multi-layer shaders (Havok friction/restitution uses layer 0 per calculate_havok_shape_properties):")
        for idx, path, gname, layers in rmtr_multi:
            print(f"    cm[{idx}] {path}: active={gname}, layers={layers}")


def verify():
    verify_override_logic()
    contacts = json.loads((ASSETS / "contacts.json").read_text(encoding="utf8"))
    assert contacts["version"] == 1
    assert contacts["combine"] == "geometric_mean"
    assert contacts["slip_flag"] == SLIP_SURFACE_FLAG
    tag_mats = material_properties()
    default = tag_mats["default_material"]
    assert abs(contacts["default_material"][0] - default["friction"]) < 1e-6
    assert abs(contacts["default_material"][1] - default["restitution"]) < 1e-6
    globals_tag = Tag(BASE / "globals/globals.globals").parse()
    globals_names = [m["name"] for m in globals_tag["materials"]]
    assert set(contacts["maps"].keys()) == set(LEVELS.keys())
    for level in LEVELS:
        verify_level(level, contacts["maps"][level], tag_mats, globals_names)
    print("OK: all faces, slots, crates, slip surfaces, and MCC material tables verified.")


if __name__ == "__main__":
    verify()
