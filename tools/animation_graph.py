"""Read H3EK graph aliases, static channels and raw node-major tracks."""

import struct

import numpy as np
from blam import Tag, chunks, take

FPS = 30


def resource(tag, graph, clip):
    group = graph["tag resource groups"][clip["resource_group"]]
    data = group["tag_resource"]
    assert data["chunk"] == "tgrc" and len(tag.resources) == 1
    stream = chunks(data["raw"])
    record = tag.record(
        tag.resources[0][2], take(stream, "tgdt"), chunks(take(stream, "tgst"))
    )
    members = record["group_members"]
    assert len(members) == group["reference_count"]
    member = members[clip["resource_group_member"]]
    assert member["animation_checksum"] == clip["production checksum"]
    assert member["frame count"] == clip["frame count"]
    assert (
        member["node count"]
        == clip["node count"]
        == len(graph["definitions"]["skeleton nodes"])
    )
    return member


def tracks(block, codec, count, flags):
    kind, nr, nt, ns, translation, scale = struct.unpack_from("<4B8xII", block)
    assert kind == codec and (nr, nt, ns) == tuple(x.bit_count() for x in flags)
    dtype = "<f4" if codec == 2 else "<i2"
    assert translation == 32 + nr * count * 4 * np.dtype(dtype).itemsize
    assert scale == translation + nt * count * 12
    assert len(block) == scale + ns * count * 4
    rot = np.frombuffer(block, dtype, nr * count * 4, 32).reshape(nr, count, 4)
    pos = np.frombuffer(block, "<f4", nt * count * 3, translation).reshape(nt, count, 3)
    scales = np.frombuffer(block, "<f4", ns * count, scale).reshape(ns, count)
    return (rot if codec == 2 else rot / 32767), pos, scales


def decode(member):
    sizes = member["data sizes"]
    blob = memoryview(member["animation_data"])
    count = member["frame count"]
    assert len(blob) == sum(sizes.values())
    width = sizes["static_node_flags"]
    assert width == sizes["animated_node_flags"] and width in (12, 24)
    a = sizes["default_data"]
    b = a + sizes["compressed_data"]
    c = len(blob) - sizes["uncompressed_data"]
    assert c == b + 2 * width + sizes["movement_data"] + sizes["pill_offset_data"]
    masks = "<3I" if width == 12 else "<3Q"
    static = struct.unpack_from(masks, blob, b)
    animated = struct.unpack_from(masks, blob, b + width)
    assert all(
        not (s & m) and (s | m) < 1 << member["node count"]
        for s, m in zip(static, animated)
    )
    fixed = tracks(blob[:a], 1, 1, static)
    raw = tracks(blob[c:], 2, count, animated)
    # Some graph members have a different secondary compression codec.
    # The final uncompressed codec 2 is present irrespective of that choice.
    if blob[a] == 3:
        packed = tracks(blob[a:b], 3, count, animated)
        assert np.allclose(packed[0], raw[0], atol=1 / 32767, rtol=0)
        assert np.array_equal(packed[1], raw[1]) and np.array_equal(packed[2], raw[2])
    return (static, fixed), (animated, raw)


def quantize(rotations):
    """N tracks of F XYZW samples, keeping adjacent keys in one hemisphere."""
    q = rotations.astype(float)
    lengths = np.linalg.norm(q, axis=2, keepdims=True)
    assert np.allclose(lengths, 1, atol=0.0001)
    q /= lengths
    flips = (q[:, :-1] * q[:, 1:]).sum(2) < 0
    q[:, 1:] *= np.cumprod(np.where(flips, -1, 1), axis=1)[:, :, None]
    return np.rint(q * 32767).astype("<i2")


def bind(node):
    return {
        "pos": node["default translation"],
        "quat": node["default rotation"],
        "scale": node.get("default scale", 1),
    }


def blend_screen_entry(bs):
    scr = bs["aiming screen"]
    return {
        "right_yaw": float(scr["right yaw per frame"]),
        "left_yaw": float(scr["left yaw per frame"]),
        "right_frames": int(scr["right frame count"]),
        "left_frames": int(scr["left frame count"]),
        "down_pitch": float(scr["down pitch per frame"]),
        "up_pitch": float(scr["up pitch per frame"]),
        "down_frames": int(scr["down pitch frame count"]),
        "up_frames": int(scr["up pitch frame count"]),
    }


def metadata(clip, offset, loop):
    return {
        "source": clip["name"],
        "offset": offset,
        "frames": clip["frame count"],
        "loop": loop,
        "loop_frame": clip["loop frame index"],
        "fps": FPS,
        "animation_type": clip["animation type"],
        "keyframes": clip["frame events"],
    }


class Graph:
    def __init__(self, path):
        self.tag = Tag(path)
        self.graph = self.tag.parse()
        # Older vehicle graphs keep 32-node masks and clip data inline.
        if "definitions" not in self.graph:
            self.graph["definitions"] = self.graph["resources"]
        self.nodes = self.graph["definitions"]["skeleton nodes"]
        self.names = [n["name"] for n in self.nodes]
        self.parents = [n["parent node index"] for n in self.nodes]
        self.defaults = self.graph["additional node data"]
        assert [n["node name"] for n in self.defaults] == self.names[
            : len(self.defaults)
        ]
        self.clips = self.graph["definitions"]["animations"]
        self.aliases = {}
        for mode in self.graph["content"]["modes"]:
            for group in mode["weapon class"]:
                for weapon in group["weapon type"]:
                    for item in weapon["actions"] + weapon["overlays"]:
                        key = (
                            mode["label"],
                            group["label"],
                            weapon["label"],
                            item["label"],
                        )
                        ref = item["animation"]
                        if ref["animation"] >= 0 and ref["graph index"] == -1:
                            self.aliases[key] = self.clips[ref["animation"]]

    def channels(self, clip):
        if "animation data" in clip:
            return decode({**clip, "animation_data": clip["animation data"]})
        return decode(resource(self.tag, self.graph, clip))


def normalized(q):
    lengths = np.linalg.norm(q, axis=-1, keepdims=True)
    assert np.max(np.abs(lengths - 1)) < 1e-4
    return q / lengths


def fp_matrices(raw, g, c):
    n = g["node_count"]
    f = c["frames"]
    off = c["offset"]
    q, p = [
        np.tile([r[k] for r in g["bind"]], (f, 1, 1)).astype(float)
        for k in ("quat", "pos")
    ]
    s = np.tile([r["scale"] for r in g["bind"]], (f, 1)).astype(float)[:, :, None]
    seen = set()
    for kind, count in (("static", 1), ("animated", f)):
        for dest, mask, width, dtype in (
            (q, "rot_mask", 4, "<i2"),
            (p, "trans_mask", 3, "<f4"),
            (s, "scale_mask", 1, "<f4"),
        ):
            words = c[kind][mask]
            assert len(words) == 2 and all(0 <= w < 2**32 for w in words)
            ids = [i for i in range(64) if (words[i // 32] >> (i % 32)) & 1]
            assert all(i < n and (mask, i) not in seen for i in ids)
            seen.update((mask, i) for i in ids)
            values = np.frombuffer(raw, dtype, len(ids) * count * width, off)
            off += values.nbytes
            samples = values.reshape(len(ids), count, width).transpose(1, 0, 2)
            if dest is q:
                samples = samples / 32767
                assert ((samples[1:] * samples[:-1]).sum(2) >= -1e-4).all()
            dest[:, ids] = samples
    assert off == c["offset"] + c["bytes"]
    x, y, z, w = normalized(q).transpose(2, 0, 1)
    m = np.zeros((f, n, 4, 4))
    basis = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    m[:, :, :3, :3] = basis.transpose(2, 3, 0, 1) * s[:, :, :, None]
    m[:, :, :3, 3] = p
    m[:, :, 3, 3] = 1
    for i, parent in enumerate(g["parents"]):
        if i:
            assert 0 <= parent < i
            m[:, i] = m[:, parent] @ m[:, i]
    assert np.isfinite(m).all()
    return m
