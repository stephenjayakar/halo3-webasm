"""Package the processed CTF/Territories widget, marker transforms and material.

H3EK stores the generator parameters only. The finished clwd in the installed
map contains the topology and rest lengths actually consumed by cloth.cpp.
"""
import json
import struct
import zlib

import numpy as np
from armor_surfaces import decode_bc5_snorm, decode_rgba_bitmap
from blam import BASE, Tag
from catalog import parameters
from extract_plasma import function
from extract_sky import periodic_samples
from extract_vehicle_models import fk_bind_matrices, quat_to_mat3
from match_events import runtime
from materials import material, response
from stage import ASSETS, MCC, atomic_write
from verify_contacts import MCCMap


def read(path):
    return Tag(BASE / path).parse()


def processed_cloth(cloth, path):
    shipping = MCCMap(MCC / "halo3/maps/guardian.map")
    start = shipping.tag_offset("clwd", path)
    header = bytearray(shipping.data[start:start+148])
    # Validate editing-kit vs shipped constants, then remove cache addresses
    # and the unused shader reference. Replace block addresses with offsets.
    assert cloth["flags"] == 0 and not cloth["collision spheres"]
    assert struct.unpack_from("<ih", header, 0)[0] == 0
    assert struct.unpack_from("<hhff", header, 28) == tuple(
        cloth["grid " + k] for k in ("x dimension", "y dimension", "spacing x", "spacing y"))
    props = cloth["properties"]
    assert struct.unpack_from("<hh5f", header, 52) == tuple(props[k] for k in (
        "Integration type", "Number iterations", "weight", "drag", "wind_scale", "wind_flappiness_scale",
        "longest_rod"))
    header[12:28] = bytes(16)
    header[40:52] = bytes(12)
    header[76:100] = bytes(24)
    for offset, count, stride in ((100, 64, 20), (112, 294, 2), (124, 0, 2), (136, 252, 8)):
        n, base = shipping.block(start + offset)
        assert n == count
        struct.pack_into("<3i", header, offset, n, len(header) if n else 0, 0)
        if n:
            header.extend(shipping.data[base:base+n*stride])
    assert len(header) == 4032
    return header


def marker_matrices(rm, name):
    nodes, _ = fk_bind_matrices(rm["nodes"])
    group, = [g for g in rm["marker groups"] if g["name"] == name]
    for marker in group["markers"]:
        transform = np.eye(4)
        transform[:3, :3] = quat_to_mat3(marker["rotation"])
        transform[:3, 3] = marker["translation"]
        yield nodes[marker["node index"]] @ transform


def texture(path, size):
    bitmap = read(path + ".bitmap")
    b = bitmap["bitmaps"][0]
    width, height = b["width"], b["height"]
    assert (width, height) == size
    pixels = bitmap["processed pixel data"][b["pixels offset"]:]
    if b["format"] == 33:
        normal = decode_bc5_snorm(pixels, width, height)
        return np.rint(np.clip(normal * 0.5 + 0.5, 0, 1) * 255).astype(np.uint8)
    if b["format"] == 0:
        return np.frombuffer(pixels, dtype=np.uint8, count=width*height).reshape(height, width, 1)
    rgba, curve = decode_rgba_bitmap(path)
    assert curve in (1, 3)
    return np.asarray(rgba)


def extract():
    source = runtime()
    path = source["runtime"][0]["flag"]["path"]
    obj = read(path + ".weapon")["item"]["object"]
    widget, = obj["widgets"]
    ref = widget["type"]
    assert ref["group"] == "clwd"
    cloth = read(ref["path"] + ".cloth")
    tag = processed_cloth(cloth, ref["path"])
    rm = read(read(obj["model"]["path"] + ".model")["render model"]["path"] + ".render_model")
    markers = [xf[:3, 3].tolist() for group in ("marker attachment name", "secondary axis attachment name")
               for xf in marker_matrices(rm, cloth[group])]
    assert len(markers) == 4
    # objects.cpp::object_attach_to_marker, game_engine_ctf.cpp::create_flag,
    # game_engine_territories.cpp::create_territory_flag. Both use 'spawn'.
    base = read("objects/multi/models/mp_flag_base/mp_flag_base.render_model")
    parent, = marker_matrices(base, "spawn")
    child, = marker_matrices(rm, "spawn")
    attach = parent @ np.linalg.inv(child)
    assert np.max(np.abs(attach @ child - parent)) < 1e-6
    shader = BASE / (cloth["Shader"]["path"] + ".shader")
    record, _ = material(shader)
    response(record, shader, 128)
    assert "two_lobe_phong" in record and record["options"][:10] == [3, 2, 1, 1, 2, 2, 0, 0, 2, 0]
    args = parameters(shader)
    modes, tracks = set(), []
    for name in ("detail_map", "bump_detail_map", "height_scale"):
        for p in args[name]["animated parameters"]:
            assert not p["input name"] and not p["range name"]
            tracks.append([name, p["type"], p["time period"], function(p["function"]["data"], modes)])
    assert args["height_map"]["animated parameters"] == args["detail_map"]["animated parameters"]

    def layer(name, size=(384, 768)):
        return texture(args[name]["bitmap"]["path"], size)

    # Keep authored pixel dimensions, independent cutout and specular masks.
    # The two albedo masks have the curve of the change-color bitmap.
    albedo = layer("base_map")
    masks = np.dstack((layer("change_color_map")[:, :, :2], layer("alpha_test_map")))
    bump = layer("bump_map")
    detail = layer("detail_map", (256, 256))
    detail_normal = layer("bump_detail_map", (256, 256))
    height = layer("height_map", (256, 256))[:, :, 1:2]
    meta = {
        "center": obj["bounding offset"], "markers": markers, "attachment": attach.T.ravel().tolist(),
        "team": [t["color"] for t in source["universal"][0]["team colors"]],
        # network_utilities.cpp::network_get_team_color defaults to k_argb_pink.
        "neutral": [1.0, 0.41, 0.7], "phong": record["two_lobe_phong"],
        "tracks": tracks, "tables": {k: periodic_samples(k) for k in sorted(modes)},
    }
    data = json.dumps(meta, allow_nan=False, separators=(",", ":")).encode()
    raw = struct.pack("<4sI", b"H3CL", len(data)) + data + tag
    for layer_data in (albedo, masks, bump, detail, detail_normal, height):
        raw += layer_data.tobytes()
    packed = zlib.compress(raw, 9)
    atomic_write(ASSETS / "flag_cloth.bin", packed)
    print(f"Processed flag widget and material, {len(markers)} markers, {len(packed):,} bytes")


if __name__ == "__main__":
    extract()
