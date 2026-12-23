"""Endpoint QEM reduction for rigid models. A point can own several UV/material wedges."""

import heapq
import math

import numpy as np
from catalog import GRENADES

CREASE = math.cos(math.radians(32))


def budget(key, count):
    if key in GRENADES:
        return min(count, round(120 + count * 0.30))
    if key == "energy_blade":
        return min(count, 700)
    if key in {"magnum", "automag", "smg", "smg_silenced", "plasma_pistol"}:
        return min(650, round(375 + count * 0.095))
    if key in {
        "brute_shot",
        "rocket_launcher",
        "spartan_laser",
        "flak_cannon",
        "gravity_hammer",
        "flamethrower",
        "machinegun_turret",
        "plasma_cannon",
        "missile_pod",
    }:
        return min(950, round(535 + count * 0.115))
    return min(800, round(410 + count * 0.12))


def dot(a, b):
    return np.einsum("ij,ij->i", a, b)


def normals(p, t):
    x, y, z = p[t].transpose(1, 0, 2)
    return np.cross(y - x, z - x)


def quadrics(p, t, normal, *, preserve_creases=False):
    # Strong line constraints on open silhouettes. Interior planes use sqrt(area)
    # weights so thin bevels still count alongside large flat surfaces.
    length = np.linalg.norm(normal, axis=1)
    unit = normal / length[:, None]
    q = np.zeros((len(p), 4, 4))

    def add(idx, n, weights):
        plane = np.column_stack((n, -dot(n, p[idx[:, 0]])))
        outer = plane[:, :, None] * plane[:, None, :] * weights[:, None, None]
        for col in idx.T:
            np.add.at(q, col, outer)

    add(t, unit, np.sqrt(length))
    a, b = t.ravel(), t[:, [1, 2, 0]].ravel()
    edge = np.minimum(a, b) * len(p) + np.maximum(a, b)
    _, first, count = np.unique(edge, return_index=True, return_counts=True)
    boundary = first[count == 1]
    i, j = a[boundary], b[boundary]
    side = np.cross(p[i] - p[j], unit[boundary // 3])
    width = np.linalg.norm(side, axis=1)
    add(np.column_stack((i, j)), side / width[:, None], 4 * width)
    if preserve_creases:
        # In the first-person pass a narrow bevel can be hundreds of pixels
        # long. Keep the line of intersection between the two planes. A
        # coplanar triangulation or a soft bend needs no such constraint.
        ordered = edge.argsort(kind="stable")
        starts = (count.cumsum() - count)[count == 2]
        one, two = ordered[starts], ordered[starts + 1]
        cosine = dot(unit[one // 3], unit[two // 3])
        crease = one[cosine < CREASE]
        i, j = a[crease], b[crease]
        side = np.cross(p[i] - p[j], unit[crease // 3])
        width = np.linalg.norm(side, axis=1)
        add(np.column_stack((i, j)), side / width[:, None], width)
    return q[:, *np.triu_indices(4)].tolist()


def collapse(p, w, t, q, original, target, locked, *, preserve_creases=False):
    """Move all copies of a position together, mapping each through its own chart."""
    xyz = p.tolist()
    min_height_sq = float(np.ptp(p, axis=0).max() / 32767) ** 2
    point = w[:, 0].astype(int).tolist()
    uv = w[:, 1:3].tolist()
    faces = t.tolist()
    reference = original.tolist()
    adjacent = [set() for _ in p]
    for f, tri in enumerate(faces):
        for v in tri:
            adjacent[point[v]].add(f)

    # At an existing endpoint the destination's accumulated quadric is zero.
    # Only edges leaving a modified vertex need fresh scores.
    fixed = {point[v] for v in t[locked].ravel()}
    heap = []
    version = [0] * len(p)

    def enqueue(i, destinations=None):
        if i in fixed:
            return
        a, b, c, d, e, f, g, h, k, l = q[i]
        x0, y0, z0 = xyz[i]
        if destinations is None:
            destinations = {point[v] for face in adjacent[i] for v in faces[face]}
            destinations.discard(i)
        for j in destinations:
            x, y, z = xyz[j]
            cost = (
                x * (a * x + 2 * (b * y + c * z + d))
                + y * (e * y + 2 * (f * z + g))
                + z * (h * z + 2 * k)
                + l
            )
            dist = (x - x0) ** 2 + (y - y0) ** 2 + (z - z0) ** 2
            heapq.heappush(
                heap, (max(0, cost) + 0.002 * (a + e + h) * dist, i, j, version[i])
            )

    def valid(face, tri, old):
        a, b, c = tri
        x, y, z = xyz[point[a]]
        u, v, s = xyz[point[b]]
        r, t, h = xyz[point[c]]
        u, v, s, r, t, h = u - x, v - y, s - z, r - x, t - y, h - z
        nx, ny, nz = v * h - s * t, s * r - u * h, u * t - v * r
        # Reserve enough altitude for subsequent i16 position quantization.
        if nx * nx + ny * ny + nz * nz <= min_height_sq * (
            u * u + v * v + s * s + r * r + t * t + h * h
        ):
            return None
        for dx, dy, dz in (reference[face], current[face]):
            alignment = nx * dx + ny * dy + nz * dz
            if alignment <= 0:
                return None
            if preserve_creases and alignment**2 < CREASE**2 * (
                nx * nx + ny * ny + nz * nz
            ) * (dx * dx + dy * dy + dz * dz):
                return None
        old_area = area(old)
        if old_area and area(tri) * old_area <= 0:
            return None
        return nx, ny, nz

    def area(tri):
        a, b, c = tri
        x, y = uv[a]
        u, v = uv[b]
        s, t = uv[c]
        return (u - x) * (t - y) - (v - y) * (s - x)

    current = reference.copy()
    for i in range(len(p)):
        enqueue(i)
    remaining = len(t)
    while remaining > target and heap:
        _, i, j, stamp = heapq.heappop(heap)
        if stamp != version[i] or not adjacent[j]:
            continue
        removed = adjacent[i] & adjacent[j]
        if not removed or removed == adjacent[i] or removed == adjacent[j]:
            continue
        # The link condition prevents pinching surfaces or creating duplicate faces.
        ring = {point[v] for f in adjacent[i] for v in faces[f]}
        ring.difference_update(point[v] for f in removed for v in faces[f])
        if any(point[v] in ring for f in adjacent[j] for v in faces[f]):
            continue
        # A seam can shorten along its length only when each source wedge
        # has an unambiguous destination on the very same material run.
        remap = {}
        for f in removed:
            a = next(v for v in faces[f] if point[v] == i)
            b = next(v for v in faces[f] if point[v] == j)
            if remap.setdefault(a, b) != b:
                break
        else:
            if len(set(remap.values())) != len(remap):
                continue
            updates = []
            for f in adjacent[i] - removed:
                old = faces[f]
                idx = next(k for k, v in enumerate(old) if point[v] == i)
                if old[idx] not in remap:
                    break
                tri = old.copy()
                tri[idx] = remap[old[idx]]
                n = valid(f, tri, old)
                if n is None:
                    break
                updates.append((f, tri, n))
            else:
                for f in removed:
                    for v in faces[f]:
                        adjacent[point[v]].remove(f)
                    faces[f] = None
                for f, tri, n in updates:
                    faces[f], current[f] = tri, n
                    adjacent[j].add(f)
                remaining -= len(removed)
                adjacent[i].clear()
                version[i] += 1
                version[j] += 1
                q[j] = [x + y for x, y in zip(q[i], q[j])]
                enqueue(j)
                for neighbor in ring:
                    enqueue(neighbor, (j,))
    keep = np.array([f is not None for f in faces])
    return np.array([f for f in faces if f is not None]), keep


def creased_normals(tri, normal):
    """Average only edge-connected fans with pairwise angles below 32 degrees."""
    unit = normal / np.linalg.norm(normal, axis=1)[:, None]
    fans = {}
    faces = tri.tolist()
    directions = unit.tolist()
    # Never bridge a hard edge through a series of shallow bends.
    for f, face in enumerate(faces):
        x, y, z = directions[f]
        for corner, w in enumerate(face):
            groups = fans.setdefault(w, [])
            for group, neighbors in groups:
                if neighbors.isdisjoint(face):
                    continue
                if all(
                    x * a + y * b + z * c > CREASE
                    for a, b, c in (directions[i // 3] for i in group)
                ):
                    break
            else:
                group, neighbors = [], set()
                groups.append((group, neighbors))
            group.append(f * 3 + corner)
            neighbors.update(face)
            neighbors.discard(w)
    labels = np.empty(tri.size, int)
    for groups in fans.values():
        for group, _ in groups:
            labels[group] = group[0]
    sums = np.zeros((tri.size, 3))
    np.add.at(sums, labels, normal.repeat(3, axis=0))
    smooth = sums[labels]
    return smooth / np.linalg.norm(smooth, axis=1)[:, None]


def simplify(key, a, t, m, protected=(), *, return_faces=False, rigid_nodes=None):
    assert np.isfinite(a).all()
    near = rigid_nodes is not None
    if near:
        # Each animated part has its own topology. The same bind position
        # can be on both sides of an articulated joint or a moving panel.
        assert len(rigid_nodes) == len(t)
        records = np.column_stack((t.ravel(), rigid_nodes.repeat(3)))
        records, inverse = np.unique(records, axis=0, return_inverse=True)
        a, t = a[records[:, 0]], inverse.reshape(-1, 3)
        coords = np.column_stack((a[:, :3], records[:, 1]))
        p, pos = np.unique(coords, axis=0, return_inverse=True)
        node_ids = p[:, 3].copy()
        p = p[:, :3]
    else:
        p, pos = np.unique(a[:, :3], axis=0, return_inverse=True)
    pos = pos.ravel()
    source = normals(p, pos[t])
    orientation = dot(source, a[t, 3:6].sum(1))
    assert (orientation != 0).all()
    t = t.copy()
    t[orientation < 0] = t[orientation < 0, ::-1]
    source[orientation < 0] *= -1
    runs = np.cumsum(np.r_[True, m[1:] != m[:-1]])
    wedges, inverse = np.unique(
        np.column_stack((pos[t.ravel()], a[t.ravel(), 6:], runs.repeat(3))),
        axis=0,
        return_inverse=True,
    )
    q = quadrics(p, pos[t], source, preserve_creases=near)
    locked = np.bincount(runs)[runs] <= 40
    locked |= np.isin(m, list(protected))
    target = budget(key, len(t))
    if near:
        target = max(target, min(1800, round(len(t) * 0.54)))
    tri, keep = collapse(
        p,
        wedges,
        inverse.reshape(-1, 3),
        q,
        source,
        target,
        locked,
        preserve_creases=near,
    )
    points = wedges[:, 0].astype(int)
    normal = normals(p, points[tri])
    assert (dot(normal, source[keep]) > 0).all()
    if near:
        assert (
            dot(normal, source[keep])
            >= CREASE
            * np.linalg.norm(normal, axis=1)
            * np.linalg.norm(source[keep], axis=1)
        ).all(), key
        assert (node_ids[points[tri]] == rigid_nodes[keep, None]).all(), key
    assert set(runs[keep]) == set(runs), key
    smooth = creased_normals(tri, normal)
    out = np.column_stack((p[points[tri.ravel()]], smooth, wedges[tri.ravel(), 1:3]))
    result = out, np.arange(tri.size).reshape(-1, 3), m[keep]
    return (*result, keep) if return_faces else result
