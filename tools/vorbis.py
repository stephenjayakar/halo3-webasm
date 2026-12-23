import ctypes as C
import zlib
from functools import lru_cache

from stage import EK

lib = C.CDLL(str(EK / "bin/x64/libfsbvorbis64.dll"))


def checked(result):
    if result:
        raise ValueError("Vorbis status " + str(result))


class Packet(C.Structure):
    _fields_ = [
        ("packet", C.c_void_p),
        ("bytes", C.c_int32),
        ("bos", C.c_int32),
        ("eos", C.c_int32),
        ("granule", C.c_int64),
        ("number", C.c_int64),
    ]


def generate(ch, hz, q):
    info, comment, dsp = [C.create_string_buffer(8192) for i in range(3)]
    lib.vorbis_info_init(info)
    lib.vorbis_comment_init(comment)
    try:
        if lib.vorbis_encode_init_vbr(info, ch, hz, C.c_float(q)):
            return
        if lib.vorbis_analysis_init(dsp, info):
            return
        headers = [Packet() for _ in range(3)]
        checked(lib.vorbis_analysis_headerout(dsp, comment, *map(C.byref, headers)))
        return [C.string_at(p.packet, p.bytes) for p in headers]
    finally:
        lib.vorbis_dsp_clear(dsp)
        lib.vorbis_comment_clear(comment)
        lib.vorbis_info_clear(info)


@lru_cache(None)
def headers(ch, hz, crc):
    for i in range(-10, 101):
        h = generate(ch, hz, i / 100)
        if h and zlib.crc32(h[2]) == crc:
            print("matched", ch, hz, hex(crc), i / 100)
            return h
    raise ValueError(hex(crc))


def decode(data, meta):
    """Decode FSB5 Vorbis (1, 2, 4, or 6 channels) with no resampling."""
    import struct

    import numpy as np

    ch = meta["channels"]
    if ch not in (1, 2, 4, 6):
        raise ValueError(f"unsupported channel count: {ch}")
    if ch > 2:
        # FSB5 multichannel Vorbis uses the uncoupled 1-channel setup header with ident[11] = ch.
        h1 = headers(1, meta["rate"], meta["crc"])
        ident = bytearray(h1[0])
        ident[11] = ch
        h = [bytes(ident), h1[1], h1[2]]
    else:
        h = headers(ch, meta["rate"], meta["crc"])
    info, comment, dsp, block = [C.create_string_buffer(8192) for i in range(4)]
    lib.vorbis_info_init(info)
    lib.vorbis_comment_init(comment)

    def make(b, i):
        return Packet(C.cast(C.c_char_p(b), C.c_void_p), len(b), int(i == 0), 0, -1, i)

    try:
        for i, b in enumerate(h):
            checked(lib.vorbis_synthesis_headerin(info, comment, C.byref(make(b, i))))
        checked(lib.vorbis_synthesis_init(dsp, info))
        checked(lib.vorbis_block_init(dsp, block))
        out = []
        pos = 0
        seq = 3
        while pos + 2 <= len(data):
            (n,) = struct.unpack_from("<H", data, pos)
            pos += 2
            if n in (0, 65535):
                break
            assert pos + n <= len(data)
            b = data[pos : pos + n]
            pos += n
            checked(lib.vorbis_synthesis(block, C.byref(make(b, seq))))
            seq += 1
            checked(lib.vorbis_synthesis_blockin(dsp, block))
            pcm = C.POINTER(C.POINTER(C.c_float))()
            count = lib.vorbis_synthesis_pcmout(dsp, C.byref(pcm))
            if count:
                out.append(
                    np.stack(
                        [
                            np.ctypeslib.as_array(pcm[j], shape=(count,))
                            for j in range(ch)
                        ],
                        axis=1,
                    )
                )
                checked(lib.vorbis_synthesis_read(dsp, count))
        samples = np.concatenate(out)
        assert meta["frames"] <= len(samples) <= meta["frames"] + 2048
        return samples[: meta["frames"]]
    finally:
        lib.vorbis_block_clear(block)
        lib.vorbis_dsp_clear(dsp)
        lib.vorbis_comment_clear(comment)
        lib.vorbis_info_clear(info)
