"""Geometry codecs shared by the Guardian and object exporters."""

import struct
import zlib

import numpy as np
from stage import atomic_write


def render(mesh, temp, comp):
    verts = temp["raw vertices"]
    if not len(verts):
        return np.empty((0, 8)), np.empty((0, 3), int), np.empty(0, int)
    v = np.column_stack([verts[k] for k in ("position", "normal", "texcoord")]).astype(
        float
    )
    if comp:
        for bit, key, a in [(1, "position", v[:, :3]), (2, "texcoord", v[:, 6:])]:
            if comp["compression flags"] & bit:
                bounds = np.array(
                    comp[key + " bounds 0"] + comp[key + " bounds 1"]
                ).reshape(-1, 2)
                a[:] = bounds[:, 0] + a * (bounds[:, 1] - bounds[:, 0])
    faces = []
    materials = []
    for part in mesh["parts"]:
        offset = part["index start"] & 65535
        idx = temp["raw indices"][offset : offset + (part["index count"] & 65535)]
        if mesh.get("index buffer type", 5) == 5:
            # Triangle strips restart at part boundaries. Degenerate connectors still advance parity.
            t = np.lib.stride_tricks.sliding_window_view(idx, 3).copy()
            t[1::2, :2] = t[1::2, 1::-1]
            t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])]
        else:
            assert mesh["index buffer type"] == 3
            t = idx.reshape(-1, 3)
        assert not len(t) or t.max() < len(v)
        faces.extend(t)
        materials.extend([part["render method index"]] * len(t))
    return v, np.array(faces, int).reshape(-1, 3), np.array(materials, int)


def runs(a):
    if not len(a):
        return b""
    starts = np.flatnonzero(np.r_[True, a[1:] != a[:-1]])
    return (
        np.column_stack([np.diff(np.r_[starts, len(a)]), a[starts]])
        .astype("<u2")
        .tobytes()
    )


def deltas(a):
    return np.diff(a.astype(np.int32), prepend=0).astype("<u2").tobytes()


def packed_mesh(
    v, t, m, *, model=False, skin=None, preserve_winding=False, preserve_order=False
):
    if not len(t):
        assert not model
        return struct.pack("<3H", 0, 0, 0)
    pos = v[:, [0, 1, 2, 6, 7]]
    center = (pos.max(0) + pos.min(0)) / 2
    extent = np.ptp(pos, axis=0)
    step = extent / 65534
    if not model:
        # Preserve all 16 texture-coordinate bits. A cluster can include
        # both large wrapping UVs and details tiled 300x across a blend map.
        # Coarsening both into the same 510 steps collapsed entire triangles.
        step[:3] = np.maximum(step[:3], np.minimum(extent[:3] / 2046, 0.001))
    n = np.clip(np.rint(v[:, 3:6] * 127), -127, 127).astype("i1")
    # Three thin faces on the Automag and Spiker collapse on a centered grid.
    # Try sub-step shifts of the origin to keep every authored face.
    if preserve_winding:
        x, y, z = pos[t, :3].transpose(1, 0, 2)
        original = np.cross(y - x, z - x)
    for phase in (0, 0.25, -0.25, 0.375, -0.375, 0.125, -0.125):
        origin = (center + phase * step).astype("<f4")
        q = np.rint(
            (pos - (center + phase * step)) / np.where(step == 0, 1, step)
        ).astype("<i2")
        decoded = origin + q.astype(float) * step.astype("<f4")
        # A single Valhalla scenery mesh can span the entire valley. Bound
        # error by half a 16-bit step plus one float32 ULP of the origin.
        error = np.abs(decoded[:, :3] - pos[:, :3])
        bound = np.maximum(0.001, step[:3]*0.5 + np.spacing(np.abs(origin[:3])) +
                           extent[:3]*np.finfo(np.float32).eps)
        assert (error <= bound).all()
        if not model:
            break
        x, y, z = decoded.astype("<f4").astype(float)[t, :3].transpose(1, 0, 2)
        dot = (np.cross(y - x, z - x) * n[t].sum(1)).sum(1)
        if preserve_winding:
            alignment = (np.cross(y - x, z - x) * original).sum(1)
            if (dot > 0).all() and (alignment > 0).all():
                break
        elif (dot != 0).all():
            # Orient the packed faces consistently with the source normals.
            t = t.copy()
            t[dot < 0] = t[dot < 0, ::-1]
            break
    else:
        raise ValueError("Model contains a collapsed triangle")
    # Keep hard edges, UV seams and distinct skinning influences when welding.
    if preserve_order:
        t0 = np.arange(len(v))
        indices = t.ravel()
    else:
        columns = [q, n] if skin is None else [q, n, skin]
        _, first, rev = np.unique(
            np.column_stack(columns)[t.ravel()],
            axis=0,
            return_index=True,
            return_inverse=True,
        )
        order = first.argsort()
        t0 = t.ravel()[first[order]]
        indices = order.argsort()[rev.ravel()]
    assert len(t0) < 65536 and len(t) < 65536 and 0 <= m.min() <= m.max() < 65536
    r = runs(m)
    header = struct.pack("<3H", len(t0), len(t), len(r) // 4)
    data = (
        header
        + np.array([origin, step], "<f4").tobytes()
        + q[t0].T.tobytes()
        + n[t0].T.tobytes()
        + deltas(indices)
        + r
    )
    return (data, t0) if model else data


def transform(index, obj):
    return struct.pack(
        "<H13f",
        index,
        obj["scale"],
        *obj["forward"],
        *obj["left"],
        *obj["up"],
        *obj["position"],
    )


def pack(path, magic, meshes, instances):
    data = (
        struct.pack("<4s2H", magic, len(meshes), len(instances))
        + b"".join(meshes)
        + b"".join(instances)
    )
    atomic_write(path, zlib.compress(data, 9) if magic != b"H3C1" else data)
    print(path.name, len(data), "decoded", path.stat().st_size, "stored")


def collision(data):
    verts = np.array([x["point"] for x in data["vertices"]]).reshape(-1, 3)
    planes = np.array([x["plane"] for x in data["planes"]]).reshape(-1, 4)
    edges = data["edges"]
    faces = []
    props = []
    loops = []
    for i, s in enumerate(data["surfaces"]):
        j = s["first edge"] & 65535
        loop = []
        while True:
            e = edges[j]
            # These tag indices are unsigned 16-bit values. Valhalla's
            # main BSP crosses the signed range for edge links.
            if (e["left surface"] & 65535) == i:
                loop.append(e["start vertex"] & 65535)
                j = e["forward edge"] & 65535
            else:
                assert (e["right surface"] & 65535) == i
                loop.append(e["end vertex"] & 65535)
                j = e["reverse edge"] & 65535
            if j == (s["first edge"] & 65535):
                break
            assert 0 <= j < len(edges) and len(loop) <= len(edges)
        assert len(loop) >= 3
        loops.append(loop)
        for k in range(1, len(loop) - 1):
            faces.append([loop[0], loop[k], loop[k + 1]])
            props.append((s["material"], s["flags"], i, s["plane"]))
    idx = np.array(faces, dtype=int).reshape(-1, 3)
    mat, flags, surf, pid = np.array(props, dtype=int).reshape(-1, 4).T
    eq = planes[pid & 32767] * np.where(pid < 0, -1, 1)[:, None]
    return {
        "vertices": verts,
        "triangles": idx,
        "material": mat,
        "flags": flags,
        "surface": surf,
        "planes": eq,
    }, loops
