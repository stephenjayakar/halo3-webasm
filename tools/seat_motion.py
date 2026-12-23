"""Extract Halo 3 unit seat acceleration scales and powered seat ramps from local tags.

Matches Tool's postprocess of unit_definition::acceleration (units/unit_seat.h)
and unit_definition::seat_accelerations ("powered seats", units/units.cpp:1562),
cross-verified against processed MCC Halo 3 cache maps.
"""
import json
import struct
from functools import lru_cache

from blam import BASE, Tag
from stage import ASSETS, MCC

VERIFY_MAPS = ("riverworld.map", "shrine.map", "sidewinder.map")


def _reciprocal_scale(value):
    val = float(value)
    return (1.0 / val) if val != 0.0 else 0.0


def extract(v, entry, model, info):
    """Return Definition field 'seat_motion' dict with original tag/cache values.

    Intended for info.update(seat_motion.extract(v, entry, model, info)) in
    tools/extract_vehicles.py::build.
    """
    _ = (entry, model, info)
    unit = v["unit"]
    acc = unit.get("acceleration") or {}
    rng = acc.get("acceleration range", (0.0, 0.0, 0.0))
    if len(rng) != 3:
        raise ValueError(f"Expected 3-component acceleration range, got {rng!r}")
    scales = [_reciprocal_scale(x) for x in rng]
    powered = [
        [float(row["driver powerup time"]), float(row["driver powerdown time"])]
        for row in (unit.get("powered seats") or ())
    ]
    return {
        "seat_motion": {
            "acceleration_scales": scales,
            "stun_threshold": float(acc.get("accel action scale", 0.0)),
            "eject_threshold": float(acc.get("accel attach scale", 0.0)),
            "powered_seats": powered,
            "unit_flags": int(unit.get("flags", 0)) & 0xFFFFFFFF,
        }
    }


@lru_cache(None)
def _load_mcc_vehicle_records(map_name):
    """Read processed vehi acceleration (+0x14c) and powered seats (+0x240) from an MCC map."""
    path = MCC / "halo3/maps" / map_name
    if not path.is_file():
        return {}
    data = path.read_bytes()
    assert data[:4] == b"daeh", path
    vbase = struct.unpack_from("<Q", data, 0x2E0)[0]
    tags_vaddr = struct.unpack_from("<Q", data, 0x2E8)[0]
    f_cnt, f_off_va, _, f_idx_va = struct.unpack_from("<4I", data, 0x20)
    _, _, _, s_idx_va = struct.unpack_from("<4I", data, 0x30)

    tags_hdr_off = None
    pos = data.find(b"sgat")
    while pos > 0x44:
        cand = pos - 0x44
        grp_cnt, _, grp_va, tag_cnt, _, tag_va = struct.unpack_from("<IIQIIQ", data, cand)
        if tag_cnt == f_cnt and 0 < grp_cnt < 1000:
            tags_hdr_off = cand
            break
        pos = data.find(b"sgat", pos + 1)
    assert tags_hdr_off is not None, path

    tag_file_base = tags_hdr_off - (tags_vaddr - vbase)
    debug_off = None
    for cand in (0x3000, 0x4000, 0x5000):
        probe = cand + (f_off_va - s_idx_va)
        if data.find(b"globals\\globals\x00", probe, probe + 256) >= 0:
            debug_off = cand
            break
    assert debug_off is not None, path

    debug_delta = s_idx_va - debug_off
    f_off = f_off_va - debug_delta
    f_idx = f_idx_va - debug_delta
    grp_off = tag_file_base + (grp_va - vbase)
    groups = [
        data[grp_off + i * 16 : grp_off + i * 16 + 4][::-1].decode("latin1")
        for i in range(grp_cnt)
    ]
    tag_off = tag_file_base + (tag_va - vbase)

    out = {}
    for i in range(tag_cnt):
        gi, _salt, addr = struct.unpack_from("<hHI", data, tag_off + i * 8)
        if 0 <= gi < len(groups) and groups[gi] == "vehi":
            idx = struct.unpack_from("<i", data, f_idx + i * 4)[0]
            if idx < 0:
                continue
            end = data.index(b"\0", f_off + idx)
            name = data[f_off + idx : end].decode("latin1")
            off = tag_file_base + (addr * 4 - vbase)
            acc = struct.unpack_from("<5f", data, off + 0x14C)
            cnt, p32, _ = struct.unpack_from("<iII", data, off + 0x240)
            powered = []
            if cnt > 0:
                poff = tag_file_base + (p32 * 4 - vbase)
                powered = [list(struct.unpack_from("<2f", data, poff + 8 * k)) for k in range(cnt)]
            out[name] = {"acceleration": list(acc), "powered_seats": powered}
    return out


def verify_all(vehicles_path=None):
    """Extract and verify every palette vehicle's seat_motion values against MCC maps."""
    vehicles_path = vehicles_path or (ASSETS / "vehicles.json")
    vehicles_data = json.loads(vehicles_path.read_bytes())
    rigs = json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]
    mcc_maps = {name: _load_mcc_vehicle_records(name) for name in VERIFY_MAPS}

    results = {}
    for cls in vehicles_data["classes"]:
        path = cls["path"]
        v = Tag(BASE / (path + ".vehicle")).parse()
        model = Tag(BASE / (v["unit"]["object"]["model"]["path"] + ".model")).parse()
        sm = extract(v, rigs[path], model, cls)["seat_motion"]
        expected_acc = sm["acceleration_scales"] + [sm["stun_threshold"], sm["eject_threshold"]]
        tag_name = path.replace("/", "\\")
        matched = None
        for map_name, records in mcc_maps.items():
            if tag_name in records:
                matched = (map_name, records[tag_name])
                break
        if matched is None:
            raise ValueError(f"Vehicle {path!r} not found in MCC verification maps {VERIFY_MAPS}")
        map_name, rec = matched
        for i, (got, ref) in enumerate(zip(expected_acc, rec["acceleration"], strict=True)):
            if abs(got - ref) > 1e-6:
                raise ValueError(
                    f"{cls['id']} ({map_name}) accel[{i}] mismatch: tag={got} cache={ref}"
                )
        if len(sm["powered_seats"]) != len(rec["powered_seats"]):
            raise ValueError(
                f"{cls['id']} ({map_name}) powered_seats len mismatch: "
                f"{len(sm['powered_seats'])} vs {len(rec['powered_seats'])}"
            )
        for i, (got_pair, ref_pair) in enumerate(
            zip(sm["powered_seats"], rec["powered_seats"], strict=True)
        ):
            for j in range(2):
                if abs(got_pair[j] - ref_pair[j]) > 1e-6:
                    raise ValueError(
                        f"{cls['id']} ({map_name}) powered_seats[{i}][{j}] mismatch: "
                        f"tag={got_pair[j]} cache={ref_pair[j]}"
                    )
        results[cls["id"]] = (map_name, sm)
    return results


if __name__ == "__main__":
    verified = verify_all()
    print(f"Verified {len(verified)}/{len(verified)} vehicles against MCC cache maps {VERIFY_MAPS}:")
    for vid, (mname, sm) in verified.items():
        print(
            f"  {vid:22s} ({mname:14s}): scales={[round(x, 6) for x in sm['acceleration_scales']]} "
            f"powered={[[round(a, 4), round(b, 4)] for a, b in sm['powered_seats']]}"
        )
