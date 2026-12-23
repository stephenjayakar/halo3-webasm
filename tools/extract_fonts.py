"""Build a private browser subset of the project's supplied PC font package.

Use the original A4 coverage and layout for Canvas text. HTML form controls
need scalable outlines, generated from the half-coverage contour of each
glyph. Only the in-game subset is emitted, never the source package.
"""

import argparse
import os
import struct
from pathlib import Path

import numpy as np
from blam import compact
from PIL import Image
from stage import ASSETS, atomic_output

PACKAGE = os.environ.get("H3_FONT_PACKAGE")
PAGE_SIZE = 0xC000
# source/text/font_id_types.h. Font indices within each package are indirect.
PUBLIC = {"body": 1, "title": 2, "large": 4, "hud": 6, "numbers": 8, "menu": 10}
CODES = (
    set(range(32, 127))
    | set(range(160, 256))
    | {0xE065}  # chud_draw.cpp: infinite inventory, charge and range
    | set(
        map(
            ord,
            "\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u2190\u2191\u2192\u2193\u25a1",
        )
    )
)


def unpack_alpha(stream, count):
    """text/font_group.cpp, font_unpack_character_pixels and font_make_pixel."""
    alpha = [17 * ((v << 1) | (v & 1)) for v in range(8)]
    out = bytearray()
    i = 0
    while i < len(stream):
        b = stream[i]
        i += 1
        op = b >> 6
        if not b:
            # The 16-bit literal is big-endian ARGB4444 even on PC.
            assert i + 2 <= len(stream)
            out.append((stream[i] >> 4) * 17)
            i += 2
        elif op < 2:
            out.extend([255 * op] * (b & 63))
        else:
            out.append(alpha[(b >> 3) & 7])
            low = b & 7
            if op == 3:
                out.append(alpha[low])
            elif low:
                out.extend(([255] * (5 - low)) if low < 4 else ([0] * (9 - low)))
    assert len(out) == count, (len(out), count)
    return bytes(out)


class Package:
    def __init__(self, path):
        self.data = path.read_bytes()
        version, count = self.read("II", 0)
        assert version == 0xC0000004 and 0 < count <= 64
        # text/font_package_types.h. PC revision 4 has 64 entries, plus a
        # 64-element public-to-private lookup in place of the console's 16.
        self.index = self.read("64i", 8 + 64 * 12)
        start, size, self.ranges, pages = self.read("4I", 8 + 64 * 16)
        assert start == 1048 and start + size == self.ranges
        assert (pages + 1) * PAGE_SIZE == len(self.data)
        assert self.ranges + 8 * pages <= PAGE_SIZE

    def read(self, fmt, pos):
        return struct.unpack_from("<" + fmt, self.data, pos)

    def get(self, public):
        idx = self.index[public]
        assert 0 <= idx < 64
        off, n, first, count = self.read("IIHH", 8 + idx * 12)
        assert n == 360 and self.read("I", off)[0] == 0xF0000006
        name = self.data[off + 4 : off + 36].split(b"\0", 1)[0].decode("ascii")
        up, down, leading = self.read("3h", off + 36)
        assert not self.read("I", off + 48)[0], "unhandled kerning table"
        face = {
            "index": idx,
            "public": public,
            "name": name,
            "ascent": up,
            "descent": down,
            "leading": leading,
            "glyphs": {},
        }
        masks = {}
        for page in range(first, first + count):
            low, high = self.read("II", self.ranges + page * 8)
            assert low >> 16 == idx and high >> 16 == idx
            base = (page + 1) * PAGE_SIZE
            head, entries, begin, length = self.read("4H", base)
            assert (
                head == 8
                and head + entries * 8 <= begin
                and begin + length <= PAGE_SIZE
            )
            for i in range(entries):
                full_id, pos = self.read("II", base + head + i * 8)
                cp = full_id & 65535
                if cp not in CODES:
                    continue
                assert low <= full_id <= high and begin <= pos < begin + length
                # PC s_font_character widens the first two fields to 32 bits.
                advance, packed, w, h, left, top = self.read("IIHHhh", base + pos)
                start = base + pos + 16
                assert start + packed <= base + begin + length
                a = unpack_alpha(self.data[start : start + packed], w * h)
                face["glyphs"][chr(cp)] = [0, 0, w, h, left, top, advance]
                masks[chr(cp)] = np.frombuffer(a, dtype=np.uint8).reshape(h, w)
        assert all(chr(i) in masks for i in range(32, 127))
        return face, masks


def web_face(role, face, masks):
    """DOM form fields render with CSS. Preserve advances, baseline and holes."""
    import contourpy
    from fontTools.fontBuilder import FontBuilder
    from fontTools.pens.ttGlyphPen import TTGlyphPen

    unit = 32
    up, down = face["ascent"] * unit, face["descent"] * unit
    fb = FontBuilder(up + down, isTTF=True)
    cmap = {ord(c): f"uni{ord(c):04X}" for c in masks}
    glyphs = {".notdef": TTGlyphPen(None).glyph()}
    metrics = {".notdef": (up, 0)}
    for char, a in masks.items():
        name = cmap[ord(char)]
        _, _, _, _, left, top, advance = face["glyphs"][char]
        pen = TTGlyphPen(None)
        minimum = 0
        if a.size and a.any():
            # Padding closes contours through edge pixels. Grid coordinates
            # denote sample centers, y increases downwards in the package.
            shapes = contourpy.contour_generator(z=np.pad(a, 1)).lines(127.5)
            for shape in shapes:
                assert np.array_equal(shape[0], shape[-1])
                coords = np.rint(
                    (shape[:-1] - [0.5 - left, top + 0.5]) * [unit, -unit]
                ).astype(int)
                if len(np.unique(coords, axis=0)) < 3:
                    continue
                pen.moveTo(tuple(coords[0]))
                for pt in coords[1:]:
                    pen.lineTo(tuple(pt))
                pen.closePath()
        glyphs[name] = g = pen.glyph()
        if g.numberOfContours:
            minimum = min(x for x, y in g.coordinates)
        metrics[name] = (advance * unit, minimum)
    fb.setupGlyphOrder(list(glyphs))
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=up, descent=-down)
    family = "Local " + role.title()
    fb.setupNameTable(
        {
            "familyName": family,
            "styleName": "Regular",
            "fullName": family + " Regular",
            "psName": family.replace(" ", "") + "-Regular",
        }
    )
    fb.setupOS2(
        sTypoAscender=up, sTypoDescender=-down, usWinAscent=up, usWinDescent=down
    )
    fb.setupPost()
    fb.font.flavor = "woff2"
    fb.font.recalcTimestamp = False
    fb.font["head"].created = fb.font["head"].modified = 2082844800
    with atomic_output(ASSETS / f"{role}.woff2") as tmp:
        fb.save(str(tmp))


class LocalFonts:
    """Use the open DejaVu faces when no PC font cache is available."""
    def __init__(self):
        from importlib.metadata import distribution
        from shutil import copyfile

        self.root = distribution("matplotlib").locate_file("matplotlib/mpl-data/fonts/ttf")
        copyfile(self.root / "LICENSE_DEJAVU", ASSETS / "LICENSE_DEJAVU")
        self.index = {i: i for i in PUBLIC.values()}
        self.index[PUBLIC["numbers"]] = PUBLIC["hud"]

    def get(self, public):
        from PIL import ImageFont

        name = "DejaVuSans-Bold.ttf" if public == PUBLIC["title"] else "DejaVuSans.ttf"
        font = ImageFont.truetype(self.root / name, 32)
        up, down = font.getmetrics()
        glyphs, masks = {}, {}
        for cp in sorted(CODES - {0xad}):
            char = chr(cp)
            ink = "∞" if cp == 0xe065 else char
            mask, (x, y) = font.getmask2(ink, mode="L", anchor="ls")
            width, height = mask.size
            pixels = np.frombuffer(bytes(mask), dtype=np.uint8).reshape(height, width)
            masks[char] = np.rint(pixels / 17).astype(np.uint8) * 17
            glyphs[char] = [0, 0, width, height, x, -y, round(font.getlength(ink))]
        return dict(index=public, public=public, name=font.getname()[0],
                    ascent=up, descent=down, leading=0, glyphs=glyphs), masks


def extract(path):
    ASSETS.mkdir(parents=True, exist_ok=True)
    pkg = Package(path) if path else LocalFonts()
    faces = {}
    atlas = Image.new("L", (1024, 2048))
    x = y = line = 1
    for role in ("body", "title", "hud"):
        face, masks = pkg.get(PUBLIC[role])
        faces[role] = face
        if role in ("body", "title"):
            web_face(role, face, masks)
        for char, a in masks.items():
            entry = face["glyphs"][char]
            w, h = entry[2:4]
            if x + w + 1 >= atlas.width:
                x, y, line = 1, y + line + 2, 0
            assert y + h + 1 < atlas.height
            entry[:2] = x, y
            if h and w:
                atlas.paste(Image.fromarray(a), (x, y))
            x += w + 2
            line = max(line, h)
    # HUD digits and fullscreen HUD messages resolve to the same face.
    assert pkg.index[PUBLIC["numbers"]] == faces["hud"]["index"]
    alpha = atlas.crop((0, 0, atlas.width, y + line + 1))
    image = Image.new("LA", alpha.size, (255, 0))
    image.putalpha(alpha)
    with atomic_output(ASSETS / "fonts.png") as tmp:
        image.save(tmp, optimize=True)
    compact(
        ASSETS / "fonts.json",
        {
            "format": "H3FT1",
            "faces": faces,
            "roles": {k: PUBLIC[k] for k in ("hud", "body", "title", "numbers")},
        },
    )
    print(
        "PC UI",
        alpha.size,
        [(name, face["name"], len(face["glyphs"])) for name, face in faces.items()],
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--package", type=Path, default=PACKAGE
    )
    extract(parser.parse_args().package)
