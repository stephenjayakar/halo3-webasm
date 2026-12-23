from pathlib import Path
from struct import unpack_from

from stage import PC


def samples(name):
    path = PC / (name + ".fsb")
    info = Path(str(path) + ".info").read_bytes()
    with path.open("rb") as f:
        magic, ver, count, hsize, nsize, dsize, codec = unpack_from("<4s6I", f.read(60))
        assert (
            magic == b"FSB5" and ver == 1 and codec == 15 and len(info) == 280 * count
        )
        h = f.read(hsize)
        names = f.read(nsize)
        start = 60 + hsize + nsize
        assert path.stat().st_size == start + dsize
        p = 0
        rows = []
        for i in range(count):
            (x,) = unpack_from("<Q", h, p)
            p += 8
            more = x & 1
            rate = [
                4000,
                8000,
                11000,
                11025,
                16000,
                22050,
                24000,
                32000,
                44100,
                48000,
                96000,
            ][(x >> 1) & 15]
            ch = [1, 2, 6, 8][(x >> 5) & 3]
            offset = ((x >> 7) & 0x7FFFFFF) * 32
            frames = x >> 34
            crc = None
            while more:
                (m,) = unpack_from("<I", h, p)
                p += 4
                more = m & 1
                size = (m >> 1) & 0xFFFFFF
                kind = m >> 25
                if kind == 11:
                    (crc,) = unpack_from("<I", h, p)
                if kind == 1:
                    ch = h[p]
                if kind == 2:
                    (rate,) = unpack_from("<I", h, p)
                p += size
            nm = unpack_from("<I", names, i * 4)[0]
            sid = names[nm : names.index(b"\0", nm)].decode()
            label = info[280 * i + 24 : 280 * i + 280].split(b"\0")[0].decode("latin1")
            rows.append(
                {
                    "i": i,
                    "rate": rate,
                    "channels": ch,
                    "offset": start + offset,
                    "frames": frames,
                    "crc": crc,
                    "sid": sid,
                    "label": label,
                }
            )
        assert p == hsize
        for i, r in enumerate(rows):
            r["length"] = (
                rows[i + 1]["offset"] if i + 1 < count else start + dsize
            ) - r["offset"]
            assert r["length"] > 0
        return rows
