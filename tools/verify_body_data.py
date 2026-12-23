"""Verify exported ragdoll and loose-item rigid bodies against processed MCC maps."""

import json
import math
import mmap
import struct

import numpy as np
from blam import BASE, Tag
from catalog import EQUIPMENT, GRENADES, OBJECTIVE_WEAPONS, weapon_models
from extract_physics import body_signatures, node_bind_transform
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC

MAP_NAMES = ("guardian.map", "riverworld.map", "shrine.map", "sandbox.map")


def lookup_rigid_bodies(model, level):
    sigs = body_signatures(model)
    stride = 192
    found = set()
    first = sigs[0][1]
    at = level.find(first)
    while at != -1:
        base = at - 8
        at = level.find(first, at + 1)
        if base < 0 or base + stride * len(sigs) > len(level):
            continue
        rows = []
        for idx, (ids, bounds, flags_motion, shape) in enumerate(sigs):
            off = base + stride * idx
            if (
                level[off : off + 6] != ids
                or level[off + 8 : off + 24] != bounds
                or level[off + 24 : off + 28] != flags_motion
                or level[off + 88 : off + 92] != shape
            ):
                break
            linear, angular = struct.unpack_from("<2f", level, off + 36)
            mass, *data = struct.unpack_from("<f12x3f4x3f4x3f4x3f", level, off + 96)
            if mass <= 0 or not np.isfinite([mass, linear, angular, *data]).all():
                break
            rows.append((mass, tuple(data[:3]), tuple(data[3:]), linear, angular))
        else:
            found.add(tuple(rows))
    assert len(found) == 1, len(found)
    return next(iter(found))


def lookup_primitive(model, kind, idx, level):
    matches = set()
    if kind == 0:
        s = model["spheres"][idx]
        base = s["base"]
        sig = struct.pack("<f", base["volume "])
        at = level.find(sig)
        while at != -1:
            po = at - 20
            if po >= 0 and po + 0xA0 <= len(level):
                trans = struct.unpack_from("<3f", level, po + 0x90)
                rad = struct.unpack_from("<f", level, po + 0x40)[0]
                if np.allclose(trans, s["translate shape"]["translation"], atol=1e-6) and abs(
                    rad - s["sphere shape"]["radius"]
                ) < 1e-6:
                    prim = struct.unpack_from("<ihh5fhbb", level, po)
                    if prim[1] == base["material"] and prim[8] == base["mass distribution index"]:
                        matches.add((prim[4], prim[5], rad))
            at = level.find(sig, at + 1)
    elif kind == 1:
        s = model["pills"][idx]
        base = s["base"]
        sig = struct.pack("<3f", *s["bottom"])
        at = level.find(sig)
        while at != -1:
            po = at - 0x50
            if po >= 0 and po + 0x70 <= len(level):
                top = struct.unpack_from("<3f", level, po + 0x60)
                rad = struct.unpack_from("<f", level, po + 0x40)[0]
                prim = struct.unpack_from("<ihh5fhbb", level, po)
                if np.allclose(top, s["top"], atol=1e-6) and abs(prim[6] - base["volume "]) < 1e-6:
                    matches.add((prim[4], prim[5], rad))
            at = level.find(sig, at + 1)
    elif kind == 2:
        s = model["boxes"][idx]
        base = s["base"]
        sig = struct.pack("<3f", *s["half extents"])
        at = level.find(sig)
        while at != -1:
            for back in (0x40, 0x50, 0x60):
                po = at - back
                if po >= 0 and po + 0xE0 <= len(level):
                    prim = struct.unpack_from("<ihh5fhbb", level, po)
                    if (
                        abs(prim[6] - base["volume "]) < 1e-6
                        and prim[1] == base["material"]
                        and prim[8] == base["mass distribution index"]
                    ):
                        rad = struct.unpack_from("<f", level, at - 0x10)[0]
                        matches.add((prim[4], prim[5], rad))
            at = level.find(sig, at + 1)
    elif kind == 4:
        s = model["polyhedra"][idx]
        base = s["base"]
        sig = struct.pack("<3f", *s["aabb half extents"])
        at = level.find(sig)
        while at != -1:
            po = at - 0x50
            if po >= 0 and po + 0xA0 <= len(level):
                ctr = struct.unpack_from("<3f", level, po + 0x60)
                prim = struct.unpack_from("<ihh5fhbb", level, po)
                if np.allclose(ctr, s["aabb center"], atol=1e-5) and abs(prim[6] - base["volume "]) < 1e-6:
                    rad = struct.unpack_from("<f", level, po + 0x40)[0]
                    matches.add((prim[4], prim[5], rad))
            at = level.find(sig, at + 1)
    else:
        raise ValueError(kind)
    assert len(matches) == 1, (kind, idx, matches)
    return next(iter(matches))


def walk_refs(model, ref):
    kind, idx = ref["shape type"], ref["shape"]
    if kind == 15:
        kind, idx = 14, model["mopps"][idx]["list"]
    if kind == 14:
        start = sum(r["child shapes size"] for r in model["lists"][:idx])
        end = start + model["lists"][idx]["child shapes size"]
        for row in model["list shapes"][start:end]:
            yield from walk_refs(model, row["shape reference"])
    else:
        yield kind, idx


def check_inertia(exported, mass, center, local_tensor, label):
    ec, em, emom, eq = exported
    assert abs(em - mass) / mass < 1e-5, (label, em, mass)
    assert np.allclose(ec, center, atol=1e-5), (label, ec, center)
    rot = quat_to_mat3(eq)
    assert np.allclose(rot @ rot.T, np.eye(3), atol=1e-5), (label, "non-orthogonal q")
    reconstructed = rot @ np.diag(emom) @ rot.T
    assert np.allclose(reconstructed, local_tensor, atol=1e-5, rtol=1e-4), (
        label,
        reconstructed,
        local_tensor,
    )


def verify():
    data = json.loads((ASSETS / "ragdoll.json").read_bytes())
    manifest = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]
    sandbox = json.loads((ASSETS / "sandbox_data.json").read_bytes())

    fds = [(MCC / "halo3/maps" / name).open("rb") for name in MAP_NAMES]
    levels = [mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) for fd in fds]
    try:
        guardian = levels[0]

        mc = Tag(BASE / "objects/characters/masterchief/masterchief.physics_model").parse()
        mc_procs = [lookup_rigid_bodies(mc, lv) for lv in levels]
        assert len(set(mc_procs)) == 1, "masterchief differs across maps"
        mc_proc = mc_procs[0]
        assert len(data["bodies"]) == len(mc["rigid bodies"]) == 10

        total_mass = 0.0
        for idx, (exp, rb, proc) in enumerate(zip(data["bodies"], mc["rigid bodies"], mc_proc, strict=True)):
            mass, com, tensor, lin, ang = proc
            total_mass += exp["inertia"][1]
            local = np.reshape(tensor, (3, 3)) / mass
            check_inertia(exp["inertia"], mass, com, local, f"masterchief[{idx}]")
            assert abs(exp["linear"] - lin) < 1e-6 and abs(exp["angular"] - ang) < 1e-6
            assert exp["processed_inertia"] is True
            ref = rb["shape reference"]
            pf, pr, prad = lookup_primitive(mc, ref["shape type"], ref["shape"], guardian)
            assert abs(exp["friction"] - pf) < 1e-5 and abs(exp["restitution"] - pr) < 1e-5
            if ref["shape type"] == 4:
                assert abs(exp["radius"] - prad) < 1e-6, ("pelvis radius", exp.get("radius"), prad)
            else:
                assert abs(exp["pill"][2] - prad) < 1e-6
        assert abs(total_mass - 200.0) < 1e-3, total_mass

        assert len(data["joints"]) == 9
        rm_mc = Tag(BASE / "objects/characters/masterchief/mp_masterchief/mp_masterchief.render_model").parse()
        mc_nodes = rm_mc["nodes"]
        world_r = [None] * len(mc_nodes)
        for i, n in enumerate(mc_nodes):
            rl = quat_to_mat3(n["default rotation"])
            world_r[i] = rl if n["parent node"] < 0 else world_r[n["parent node"]] @ rl

        for j in data["joints"]:
            na, nb = j["nodes"]
            fa, fb = j["frames"]
            for side in (fa, fb):
                x, y = np.array(side[1]), np.array(side[2])
                assert abs(np.linalg.norm(x) - 1) < 1e-4
                assert abs(np.linalg.norm(y) - 1) < 1e-4
                assert abs(float(x @ y)) < 1e-4
            ra = np.column_stack([fa[1], fa[2], np.cross(fa[1], fa[2])])
            rb_f = np.column_stack([fb[1], fb[2], np.cross(fb[1], fb[2])])
            wa, wb = world_r[na] @ ra, world_r[nb] @ rb_f
            assert np.allclose(wa.T @ wb, np.eye(3), atol=1e-3), ("bind frame mismatch", na, nb)
            lo_z, hi_z = j["limits"][2]
            if j["kind"] == "hinge":
                assert lo_z < -0.9 and 0.2 < hi_z < 0.35, ("hinge sign", na, nb, lo_z, hi_z)
            elif nb in (2, 16):
                assert math.isclose(lo_z, math.radians(-60), abs_tol=1e-4) and abs(hi_z) < 1e-4
            elif nb in (1, 14):
                assert abs(lo_z) < 1e-4 and math.isclose(hi_z, math.radians(60), abs_tol=1e-4)

        rows = list(weapon_models())
        for key in GRENADES + EQUIPMENT:
            path = (
                sandbox["grenades"][key]["equipment"] + ".equipment"
                if key in GRENADES
                else sandbox["equipment"][key]["source"]
            )
            eq = Tag(BASE / path).parse()
            obj = eq["item"]["object"]
            model = Tag(BASE / (obj["model"]["path"] + ".model")).parse()
            pick = key + "_equipment"
            rows.append((pick if pick in manifest else key, obj, model))

        checked_items = 0
        checked_shapes = 0
        for key, _obj, model in rows:
            phmo = Tag(BASE / (model["physics_model"]["path"] + ".physics_model")).parse()
            body, = phmo["rigid bodies"]
            if body["motion type"] == 5:
                continue
            checked_items += 1
            exp = data["pickups"][str(manifest[key]["mesh"])]
            procs = [lookup_rigid_bodies(phmo, lv) for lv in levels]
            assert len(set(procs)) == 1, f"{key} differs across maps"
            mass, com, tensor, lin, ang = procs[0][0]
            local = np.reshape(tensor, (3, 3)) / mass
            center = np.array(com, dtype=float)
            if body["node"] >= 0:
                rm = Tag(BASE / (model["render model"]["path"] + ".render_model")).parse()
                rot, pos = node_bind_transform(rm, phmo["nodes"][body["node"]]["name"])
                center = rot @ center + pos
                local = rot @ local @ rot.T
            check_inertia(exp["inertia"], mass, center, local, key)
            assert abs(exp["linear"] - lin) < 1e-6 and abs(exp["angular"] - ang) < 1e-6, (key, exp["angular"], ang)
            assert exp["processed_inertia"] is True
            for (kind, sidx), geom in zip(walk_refs(phmo, body["shape reference"]), exp["shapes"], strict=True):
                checked_shapes += 1
                pf, pr, prad = lookup_primitive(phmo, kind, sidx, guardian)
                assert abs(geom["friction"] - pf) < 1e-5, (key, geom["friction"], pf)
                assert abs(geom["restitution"] - pr) < 1e-5, (key, geom["restitution"], pr)
                exp_rad = (
                    geom["sphere"][1] if "sphere" in geom else geom["pill"][2] if "pill" in geom else geom["radius"]
                )
                assert abs(exp_rad - prad) < 1e-6, (key, exp_rad, prad)

        # The flag, oddball and assault bomb add one rigid shape apiece.
        for key in OBJECTIVE_WEAPONS:
            assert len(data["pickups"][str(manifest[key]["mesh"])]["shapes"]) == 1
        assert checked_items == len(data["pickups"]) == 41 + len(OBJECTIVE_WEAPONS)
        assert checked_shapes == 45 + len(OBJECTIVE_WEAPONS)
        print(
            f"verify_body_data.py PASSED: masterchief (10 bodies, 9 joints, mass={total_mass:.2f}) "
            f"+ {checked_items} loose items ({checked_shapes} shapes) verified against {len(MAP_NAMES)} MCC maps"
        )
    finally:
        for lv in levels:
            lv.close()
        for fd in fds:
            fd.close()


if __name__ == "__main__":
    verify()
