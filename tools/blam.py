"""Read H3EK self-describing tag files. No game process or tag editor required."""

import base64
import json
import math
import struct

from stage import ROOT, atomic_write

BASE = ROOT / "stage/tags"
G = BASE / "levels/multi/guardian"
BSP = G / "guardian.scenario_structure_bsp"


def chunks(data, start=0, end=None):
    end = len(data) if end is None else end
    while start < end:
        k, _v, size = struct.unpack_from("<4sII", data, start)
        start += 12
        assert start + size <= end, (k, start, size, end)
        yield k[::-1].decode("ascii"), data[start : start + size]
        start += size


def take(it, kind):
    k, b = next(it)
    assert k == kind, (k, kind, len(b))
    return b


def string(b):
    return bytes(b).split(b"\0", 1)[0].decode("utf8", "replace")


def val(t, b):
    if t in ("string", "long string"):
        return string(b)
    if t == "tag":
        return bytes(b)[::-1].decode("latin1")
    if t.startswith(("real", "angle")):
        a = struct.unpack("<" + "f" * (len(b) // 4), b)
        if not all(map(math.isfinite, a)):
            return {"raw": b.hex()}
        return a if len(a) > 1 else a[0]
    if t in ("short integer bounds", "rectangle 2d", "point 2d"):
        return struct.unpack("<" + "h" * (len(b) // 2), b)
    return int.from_bytes(b, "little", signed="flags" not in t and "color" not in t)


class Tag:
    def __init__(self, source):
        self.source = source
        self.data = memoryview(source.read_bytes())
        assert self.data[60:64] == b"MALB"
        self.top = list(chunks(self.data, 64))
        it = chunks(self.top[0][1])
        layout = take(it, "blay")
        version = struct.unpack_from("<I", layout, 20)[0]
        legacy = version == 1
        self.legacy = legacy
        if legacy:
            L = {}
            offset = 60
            for key, size, n in zip(
                ["str*", "sz+x", "sz[]", "csbn", "dtnm", "arr!", "tgft", "gras", "old"],
                [1, 4, 12, 4, 4, 12, 12, 12, 28],
                struct.unpack_from("<9I", layout, 24),
            ):
                L[key] = layout[offset : offset + n * size]
                offset += size * n
            assert offset == len(layout)
        else:
            L = dict(chunks(layout, 84 if version == 2 else 88))

        def name(i):
            return string(L["str*"][i : i + 512])

        def table(k, fmt="<III"):
            return list(struct.iter_unpack(fmt, L[k]))

        self.types = [(name(i), l, c) for i, l, c in table("tgft")]
        self.fields = [(name(i), *self.types[t], x) for i, t, x in table("gras")]
        if legacy:
            old = table("old", "<16xIII")
            self.structs = [(name(i), x) for i, n, x in old]
            self.blocks = [(i, n, j) for j, (i, n, x) in enumerate(old)]
        else:
            self.structs = [(name(i), x) for i, x in table("stv2", "<16xII")]
            self.blocks = table("blv2")
        self.arrays = table("arr!")
        self.resources = [] if legacy else table("rcv2")
        self.enums = {}
        opts = [name(i) for (i,) in table("sz+x", "<I")]
        for j, (i, n, a) in enumerate(table("sz[]")):
            self.enums[j] = opts[a : a + n]
        self.root = (
            0 if legacy else self.blocks[struct.unpack_from("<I", layout, 24)[0]][2]
        )
        self.buf = take(chunks(take(it, "bdat")), "tgbl")
        self.cache = {}

    def schema(self, s):
        if s in self.cache:
            return self.cache[s]
        _name, i = self.structs[s]
        pos = 0
        fields = []
        seen = set()
        for k, t, l, c, x in self.fields[i:]:
            if t == "terminator X":
                break
            # Version 1 stores skipped bytes inline (e.g. the import timestamp
            # and BSP node records in Zanzibar dome_light.collision_model).
            if t == "pad" or (self.legacy and t == "skip"):
                l = x
            if t == "struct":
                l = self.schema(x)[0]
            if t == "array":
                _, n, j = self.arrays[x]
                l = self.schema(j)[0] * n
            if t not in ("custom", "pad", "skip"):
                key = k or t
                i = 2
                while key in seen:
                    key = f"{k or t} #{i}"
                    i += 1
                seen.add(key)
                fields.append((key, t, x, pos, l, c))
            pos += l
        self.cache[s] = pos, fields
        return pos, fields

    def block(self, s, b):
        count, simple = struct.unpack_from("<II", b)
        if not count:
            return []
        size, F = self.schema(s)
        off = 8 + size * count
        assert off <= len(b), (self.structs[s], size, count, len(b))
        if simple:
            assert off == len(b), (self.structs[s], size, count, len(b))
        if self.structs[s][0] in ("raw_vertex_block", "indices_word_block"):
            import numpy as np

            if size == 2:
                return np.frombuffer(b[:off], dtype="<u2", offset=8)
            assert size >= 32 and [(k, p) for k, t, x, p, l, c in F[:3]] == [
                ("position", 0),
                ("texcoord", 12),
                ("normal", 20),
            ]
            extra = [("rest", "V" + str(size - 32))]
            if size == 96 and {
                k: (p, l) for k, t, x, p, l, c in F if k.startswith("node ")
            } == {"node indices": (64, 4), "node weights": (68, 16)}:
                extra = [
                    ("basis", "V32"),
                    ("indices", "4u1"),
                    ("weights", "<4f"),
                    ("color", "<3f"),
                ]
            return np.frombuffer(
                b[:off],
                dtype=[
                    ("position", "<3f"),
                    ("texcoord", "<2f"),
                    ("normal", "<3f"),
                    *extra,
                ],
                offset=8,
            )
        it = chunks(b, off)
        result = []
        for i in range(count):
            body = () if simple else chunks(take(it, "tgst"))
            result.append(
                self.record(s, b[8 + i * size : 8 + (i + 1) * size], iter(body))
            )
        assert next(it, None) is None
        return result

    def record(self, s, b, it, shared=False):
        out = {}
        for k, t, x, pos, l, c in self.schema(s)[1]:
            raw = b[pos : pos + l]
            if t == "array":
                _, n, j = self.arrays[x]
                size = self.schema(j)[0]
                v = [
                    self.record(j, raw[i * size : (i + 1) * size], it, True)
                    for i in range(n)
                ]
            elif not c:
                v = val(t, raw)
            elif t == "struct":
                v = self.record(x, raw, chunks(take(it, "tgst")))
            elif t == "block":
                v = self.block(self.blocks[x][2], take(it, "tgbl"))
            elif t == "tag reference":
                r = take(it, "tgrf")
                v = (
                    {
                        "group": bytes(r[:4])[::-1].decode("latin1"),
                        "path": string(r[4:]),
                    }
                    if r
                    else None
                )
            elif t in ("string id", "old string id"):
                v = string(take(it, "tgsi"))
            elif t == "data":
                v = bytes(take(it, "tgda"))
            else:
                kind, chunk = next(it)
                v = {"chunk": kind, "size": len(chunk), "raw": bytes(chunk)}
            out[k] = v
        if not shared:
            for extra, data in it:
                assert extra == "tgst" and not data, (self.structs[s], extra, len(data))
        return out

    def parse(self):
        return self.block(self.root, self.buf)[0]


def dump(path, v):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            v,
            indent=1,
            allow_nan=False,
            default=lambda b: {"base64": base64.b64encode(b).decode()},
        ),
        encoding="utf8",
    )


def compact(path, record):
    path.parent.mkdir(exist_ok=True, parents=True)
    atomic_write(
        path, json.dumps(record, separators=(",", ":"), allow_nan=False).encode()
    )
