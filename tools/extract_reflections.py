"""Pack the local level's reflection probes, spatial partitions and filtered cube faces.

Compression choices:
- Authored prefiltered RGBW (DXT5) cube mip chains (ending at 32x32) are preserved
  verbatim from each scenario's `*_cubemaps.bitmap` tag; mip levels are never
  regenerated from the top level.
- The H3RP payload (BSP3D partition tree, plane list, cluster probe assignments,
  and raw BC3/DXT5 cube faces) is compressed with zlib level 6, keeping Guardian
  and Valhalla byte-identical and all 11 base maps well under the 10 MB/map budget.
"""

import argparse
import json
import math
import mmap
import struct
import zlib
from itertools import chain

from base_maps import MAPS
from blam import BASE, Tag
from stage import ASSETS, MCC, ROOT, atomic_write

MAX_REFLECTIONS_BYTES = 10_000_000


def _require_files(key, items):
    missing = [(label, path, hint) for label, path, hint in items if not path.is_file()]
    if missing:
        lines = [f"Missing required inputs for reflection extraction of '{key}':"]
        for label, path, hint in missing:
            lines.append(f"  - {label}: {path} ({hint})")
        raise FileNotFoundError("\n".join(lines))


def cluster_assignments(name, clusters, points):
    """Read the processed s_structure_cluster_cubemap_info blocks.

    structure_bsp_tag.h defines the position and the two signed indices. The
    editor has empty cluster_cubemaps blocks. The local PC cache places this
    block at the end of each expanded structure_cluster. Resolve its 4-byte
    addresses by matching the bounds and a corresponding scenario probe,
    then check *every* position and bitmap before accepting the relocation.
    """
    bounds = [c["bounds x"] + c["bounds y"] + c["bounds z"] for c in clusters]
    map_path = MCC / f"halo3/maps/{name}.map"
    with map_path.open("rb") as fd, mmap.mmap(
        fd.fileno(), 0, access=mmap.ACCESS_READ
    ) as level:
        i = next(
            idx
            for idx in range(len(bounds) - 1)
            if abs(bounds[idx][0]) < 1e30 and abs(bounds[idx + 1][0]) < 1e30
        )
        start = level.find(struct.pack("<6f", *bounds[i]))
        after = level.find(struct.pack("<6f", *bounds[i + 1]), start + 24)
        stride = after - start
        assert start > 0 and stride == 280, (name, start, stride)
        blocks = []
        for j, row in enumerate(bounds):
            offset = start + (j - i) * stride
            assert struct.unpack_from("<6f", level, offset) == row, (name, j)
            count, address = struct.unpack_from("<II", level, offset + stride - 12)
            assert 0 < count <= len(points), (name, j, count, len(points))
            blocks.append((count, address * 4))

        probe_order = ([1] if len(points) > 1 else []) + [
            pi for pi in range(len(points)) if pi != 1
        ]
        bases = set()
        for pi in probe_order:
            at = level.find(struct.pack("<3f2h", *points[pi], pi, pi))
            if at < 0:
                continue
            for count, addr in blocks:
                for slot in range(count):
                    base = at - addr - 16 * slot
                    if not base % 4096:
                        bases.add(base)
            if bases:
                break
        assert bases, f"{name}: could not locate cubemap sample table in {map_path}"

        candidates = []
        for base in sorted(bases):
            if not all(0 <= base + a <= len(level) - 16 * n for n, a in blocks):
                continue
            groups = [
                [struct.unpack_from("<3fhh", level, base + addr + j * 16) for j in range(n)]
                for n, addr in blocks
            ]
            if all(
                0 <= scene < len(points)
                and 0 <= tex < len(points)
                and math.dist((x, y, z), points[scene]) < 0.0001
                for x, y, z, scene, tex in chain.from_iterable(groups)
            ):
                candidates.append(groups)
        assert len(candidates) == 1, (name, len(candidates))
        return candidates[0]


def partition(bsp):
    """Inline leaf -> cluster for scenario_cluster_reference_from_point.

    source/physics/bsp3d.h uses a 16-bit plane followed by the two 24-bit
    children. Preserve the -1 exterior leaf. Only collapse identical children.
    """
    collision = bsp["resource interface"]["raw_resources"][0]["raw_items"]["collision bsp"][0]
    src = collision["bsp3d nodes"]
    leaves = [-(row["cluster"] + 2) for row in bsp["leaves"]]
    links = [None] * len(src)
    nodes = []
    planes = {}

    def child(bits):
        index = bits & 0xffffff
        if index == 0xffffff:
            return -1
        if index & 0x800000:
            return leaves[index & 0x7fffff]
        assert links[index] is not None
        return links[index]

    for i in reversed(range(len(src))):
        bits = src[i]["node data designator"]
        back, front = child(bits >> 16), child(bits >> 40)
        if back == front:
            links[i] = back
        else:
            plane = planes.setdefault(bits & 65535, len(planes))
            links[i] = len(nodes)
            nodes.append((plane, back, front))
    assert links[0] == len(nodes) - 1
    return nodes, [collision["planes"][index]["plane"] for index in planes]


def remap_missing_bitmaps(key, groups, points, bitmap_count):
    """Remap out-of-range cubemap bitmap indices to the nearest authored cubemap.

    H3EK's cubemaps.bitmap for Construct (17 vs 22) and Last Resort (26 vs 41)
    contains fewer bitmaps than the shipped scenario/MCC cache cubemap tables.
    Preserve each sample's authored 3D position and scenario index while
    pointing out-of-range texture indices to the nearest authored cubemap.
    """
    remapped = {}
    out_groups = []
    for group in groups:
        assert 0 < len(group) <= bitmap_count, (key, len(group), bitmap_count)
        new_group = []
        for x, y, z, scene, tex in group:
            if tex >= bitmap_count:
                if tex not in remapped:
                    best = min(
                        range(bitmap_count),
                        key=lambda j: math.dist((x, y, z), points[j]),
                    )
                    remapped[tex] = (best, round(math.dist((x, y, z), points[best]), 4))
                tex = remapped[tex][0]
            new_group.append((x, y, z, scene, tex))
        out_groups.append(new_group)
    return out_groups, remapped


def extract(name, key):
    root = BASE / f"levels/multi/{name}"
    scenario_path = root / f"{name}.scenario"
    bsp_path = root / f"{name}.scenario_structure_bsp"
    cubemap_path = root / f"{name}_{name}_cubemaps.bitmap"
    map_path = MCC / f"halo3/maps/{name}.map"
    _require_files(
        key,
        [
            ("scenario tag", scenario_path, "run `python tools/stage_maps.py`"),
            ("structure BSP tag", bsp_path, "run `python tools/stage_maps.py`"),
            ("cubemaps bitmap tag", cubemap_path, "run `python tools/stage_maps.py`"),
            ("MCC Halo 3 map cache", map_path, f"verify MCC Halo 3 install at {MCC / 'halo3/maps'}"),
        ],
    )

    points = [
        row["cubemap position"]
        for row in Tag(scenario_path).parse()["cubemaps"]
    ]
    bsp = Tag(bsp_path).parse()
    groups = cluster_assignments(name, bsp["clusters"], points)
    nodes, planes = partition(bsp)
    textures = Tag(cubemap_path).parse()
    info = textures["bitmaps"]
    assert 0 < len(info) <= len(points), (key, len(info), len(points))

    remapped = {}
    if len(info) == len(points):
        assert {row[4] for row in chain.from_iterable(groups)} == set(range(len(info))), (
            f"{key}: not all {len(info)} cubemaps are referenced by cluster groups"
        )
    else:
        referenced_in_range = {
            row[4] for row in chain.from_iterable(groups) if row[4] < len(info)
        }
        assert referenced_in_range == set(range(len(info))), (
            f"{key}: expected all {len(info)} authored cubemaps to be referenced, "
            f"got {len(referenced_in_range)}"
        )
        groups, remapped = remap_missing_bitmaps(key, groups, points, len(info))

    out = bytearray(struct.pack("<4s4I", b"H3RP", len(nodes), len(planes), len(groups), len(info)))
    for node in nodes:
        out += struct.pack("<3i", *node)
    for plane in planes:
        out += struct.pack("<4f", *plane)
    for group in groups:
        out += struct.pack("<I", len(group))
        for sample in group:
            out += struct.pack("<3fhh", *sample)

    # Preserve the authored RGBW (DXT5), six faces per mip. These mip levels
    # are prefiltered. Do not regenerate them from the brightest level.
    pixels = textures["processed pixel data"]
    for i, tex in enumerate(info):
        assert tex["type"] == 2 and tex["format"] == 16 and tex["curve"] == 1, (key, i, tex)
        side, levels = tex["width"], 1 + tex["mipmap count"]
        assert side == tex["height"] and (side >> (levels - 1)) == 32, (key, i, side, levels)
        start = tex["pixels offset"]
        size = 6 * sum((side >> j) ** 2 for j in range(levels))
        assert start + size == (info[i + 1]["pixels offset"] if i + 1 < len(info) else len(pixels))
        out += struct.pack("<2H", side, levels)
        out += pixels[start:start + size]
    packed = zlib.compress(out, level=6)
    assert len(packed) <= MAX_REFLECTIONS_BYTES, (
        f"{key}_reflections.bin ({len(packed)} bytes) exceeds {MAX_REFLECTIONS_BYTES} byte budget"
    )
    atomic_write(ASSETS / f"{key}_reflections.bin", packed)

    summary = {
        "format": "H3RP",
        "map": key,
        "scenario_name": name,
        "binary": f"{key}_reflections.bin",
        "scenario_cubemap_count": len(points),
        "authored_bitmap_count": len(info),
        "cluster_count": len(groups),
        "partition_nodes": len(nodes),
        "partition_planes": len(planes),
        "raw_bytes": len(out),
        "compressed_bytes": len(packed),
        "compressed_mb": round(len(packed) / 1e6, 4),
        "zlib_level": 6,
        "remapped_probes": {
            str(src): {"target_bitmap": dst, "distance_wu": dist}
            for src, (dst, dist) in sorted(remapped.items())
        },
    }
    diag_dir = ROOT / "baked-test"
    diag_dir.mkdir(parents=True, exist_ok=True)
    (diag_dir / f"{key}_reflections_summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf8"
    )
    note = f" [remapped {len(remapped)}/{len(points)} OOB H3EK probes]" if remapped else ""
    print(
        f"{key}: {len(info)} cube maps, {len(groups)} clusters, {len(nodes)} nodes, "
        f"{len(packed)} bytes ({len(packed)/1e6:.3f} MB){note}"
    )
    return summary


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Extract Halo 3 reflection cubemaps and BSP3D cluster partitions into H3RP packs."
    )
    parser.add_argument(
        "levels",
        nargs="*",
        help=f"Optional map keys to extract (default: all {len(MAPS)} base maps: {', '.join(MAPS)})",
    )
    args = parser.parse_args(argv)
    levels = args.levels or list(MAPS)
    unknown = [k for k in levels if k not in MAPS]
    if unknown:
        parser.error(f"Unknown map key(s): {', '.join(unknown)}. Valid keys: {', '.join(MAPS)}")
    return levels


def main(argv=None):
    levels = parse_args(argv)
    ASSETS.mkdir(parents=True, exist_ok=True)
    for key in levels:
        extract(MAPS[key].scenario, key)


if __name__ == "__main__":
    main()
