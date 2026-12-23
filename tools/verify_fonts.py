"""Cross-check the packed UI mask against the scalable browser fonts."""

import json

import numpy as np
from extract_fonts import unpack_alpha
from fontTools.ttLib import TTFont
from PIL import Image
from stage import ASSETS


def verify_fonts():
    # Cover all four opcodes and the short repeated-pixel run lengths.
    assert unpack_alpha(b"\x00\x8f\xff\x01\x41\xd7", 5) == bytes([136, 0, 255, 68, 255])
    for low, count in enumerate((0, 4, 3, 2, 5, 4, 3, 2)):
        assert unpack_alpha(bytes([0x88 | low]), 1 + count) == bytes(
            [51] + [255 if low < 4 else 0] * count
        )
    meta = json.loads((ASSETS / "fonts.json").read_bytes())
    assert meta["format"] == "H3FT1"
    assert meta["roles"]["numbers"] == 8 and meta["faces"]["hud"]["public"] == 6
    alpha = np.asarray(Image.open(ASSETS / "fonts.png").getchannel("A"))
    assert not (alpha % 17).any()
    total = 0
    for role, face in meta["faces"].items():
        assert all(chr(code) in face["glyphs"] for code in range(32, 127))
        em = face["ascent"] + face["descent"]
        for ch, (x, y, w, h, _left, _top, advance) in face["glyphs"].items():
            assert (
                advance > 0
                and 0 <= x <= x + w <= alpha.shape[1]
                and 0 <= y <= y + h <= alpha.shape[0]
            )
            if ch.isprintable() and not ch.isspace():
                assert alpha[y : y + h, x : x + w].any(), (role, ch)
            total += 1
        if role in ("body", "title"):
            with TTFont(ASSETS / f"{role}.woff2") as font:
                cmap = font.getBestCmap()
                assert font["head"].unitsPerEm == em * 32
                for ch, glyph in face["glyphs"].items():
                    name = cmap[ord(ch)]
                    assert font["hmtx"][name][0] == glyph[6] * 32
                    if ch.isprintable() and not ch.isspace():
                        assert font["glyf"][name].numberOfContours > 0
    print(total, "UI glyphs, HUD alpha and DOM advances verified")


if __name__ == "__main__":
    verify_fonts()
