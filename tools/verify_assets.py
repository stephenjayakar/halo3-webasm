"""Read the public packs from scratch. Verify collision against the pre-pack triangle soup."""

import gzip
import json
import re
import struct
import subprocess
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import PureWindowsPath

import numpy as np
from base_maps import MAPS
from catalog import EQUIPMENT, GRENADES, HANDHELD, LIFTS, WEAPONS
from PIL import Image
from stage import ASSETS, ROOT, atomic_write
from verify_fonts import verify_fonts
from verify_spartan import verify_spartan


def read(name):
    return json.loads((ASSETS / name).read_bytes())


def decode(name, magic, material_count, rigid=()):
    raw = (ASSETS / name).read_bytes()
    collision = magic == b"H3C1"
    if not collision:
        raw = zlib.decompress(raw)
    signature, nm, ni = struct.unpack_from("<4sHH", raw)
    assert signature == magic
    if magic == b"H3M2":
        assert (nm, ni) == (66 + len(HANDHELD) + 3, 0)
    off = 8

    def take(dtype, count):
        nonlocal off
        a = np.frombuffer(raw, dtype, count, off)
        off += a.nbytes
        return a

    meshes = []
    for mesh_index in range(nm):
        n, t, r = map(int, take("<u2", 3))
        if collision:
            points = take("<f4", 3 * n).reshape(n, 3).astype(float)
        elif n:
            width = 5
            a, b = take("<f4", width * 2).reshape(2, width).astype(float)
            q = take("<i2", width * n)
            values = a + q.reshape(width, n).T * b
            assert np.isfinite(values).all() and (b >= 0).all()
            points = values[:, :3]
            if magic == b"H3M2":
                assert n and t and r and (b[:3] > 0).all()
                assert np.ptp(values[:, 3:], axis=0).max() > 0, mesh_index
                points = points.astype("<f4").astype(float)
            normals = take("i1", 3 * n).reshape(3, n) / 127
            assert np.allclose(np.linalg.norm(normals, axis=0), 1, atol=0.01)
        else:
            assert t == r == 0
            points = np.empty((0, 3))
        idx = take("<u2", 3 * t).cumsum().astype("<u2").reshape(t, 3)
        runs = take("<u2", 2 * r).reshape(r, 2)
        assert not t or idx.max() < n
        assert np.isfinite(points).all() and runs[:, 0].sum() == t
        m = runs[:, 1] & 255 if collision else runs[:, 1]
        assert ((m < material_count) | ((m == 255) & collision)).all()
        if magic == b"H3M2":
            assert n and t and r and (runs[:, 0] > 0).all()
            x, y, z = points[idx].transpose(1, 0, 2)
            face = np.cross(y - x, z - x)
            dot = np.sum(face * normals.T[idx].sum(1), axis=1)
            assert (dot > 0).all(), (mesh_index, (dot <= 0).sum())
            if mesh_index in rigid:
                # Some authored UVs wrap. Evaluate every corner after f32 decoding
                # and allow one degree of error for i8 normal quantization.
                # The club shaft wraps its detail map just over six times.
                uv_limit = 6.14 if mesh_index == WEAPONS.index("golf_club") else 2
                assert np.abs(values[:, 3:]).max() < uv_limit, mesh_index
                unit = face / np.linalg.norm(face, axis=1)[:, None]
                cosine = (unit[:, None] * normals.T[idx]).sum(2)
                assert cosine.min() > np.cos(np.radians(33)), mesh_index
        meshes.append((points, idx, set(m)) if magic == b"H3M2" else (points, idx))
    world = []
    if collision:
        world.append(meshes[0][0][meshes[0][1]])
    for _ in range(ni):
        i = int(take("<u2", 1)[0])
        s, *values = take("<f4", 13).astype(float)
        rotation = np.array(values[:9]).reshape(3, 3)
        assert s > 0 and np.allclose(rotation @ rotation.T, np.eye(3), atol=0.0001)
        points, idx = meshes[i]
        if collision:
            world.append(((points @ rotation) * s + values[9:])[idx])
    assert off == len(raw)
    print(
        name,
        nm,
        "meshes",
        ni,
        "transforms",
        sum(len(mesh[1]) for mesh in meshes),
        "stored faces",
    )
    if collision:
        return np.concatenate(world).astype("<f4")
    if magic == b"H3R1":
        assert (nm, ni) == (238, 479)
    return meshes


def verify_arm_vertices(entry, points):
    from blam import BASE, Tag

    geo = Tag(BASE / entry["source"]).parse()["render geometry"]
    raw = geo["per mesh temporary"][0]["raw vertices"]
    info = geo["compression info"][0]
    assert info["compression flags"] & 1
    low, high = (
        np.array(info["position bounds 0"] + info["position bounds 1"]).reshape(3, 2).T
    )
    source = low + raw["position"] * (high - low)
    assert np.max(abs(points - source)) < 6e-6
    # Compare each vertex's total influence on each joint independently of
    # exporter sorting, including duplicate slots and zero-weight padding.
    data = (ASSETS / "fp_arms_skin.bin").read_bytes()
    packed = np.frombuffer(data, "u1", offset=3452).reshape(len(raw), 8)
    difference = np.zeros((len(raw), 37))
    rows = np.arange(len(raw))[:, None]
    np.add.at(difference, (rows, packed[:, :4]), packed[:, 4:] / 255)
    valid = raw["weights"] > 0
    np.add.at(
        difference,
        (np.nonzero(valid)[0], raw["indices"][valid]),
        -raw["weights"][valid],
    )
    assert np.max(np.abs(difference)) <= 1 / 255


def geometry(meta, manifest):
    assert len(meta["materials"]) == 88 and len(meta["clusters"]) == 26
    assert (
        len(meta["weapons"]) == 20
        and len(meta["equipment"]) == 12
        and len(meta["lifts"]) == 4
    )
    assert sum(len(l["fields"]) for l in meta["lifts"]) == 12
    assert abs(meta["kill_drop_top_z"] - 13.647212) < 1e-6
    with Image.open(ASSETS / "guardian_atlas.png") as im:
        assert im.size == (704, 512)
        im.verify()
    for m in meta["materials"] + manifest["materials"]:
        assert (
            len(m["rgb"]) == 3
            and all(0 <= value <= 1 for value in m["rgb"])
            and m["parameter"]
        )
    decode("guardian_render.bin", b"H3R1", 88)
    materials = manifest["materials"]
    cols, rows, tile = (
        manifest["atlas_cols"],
        manifest["atlas_rows"],
        manifest["tile_size"],
    )
    assert tile == 256 and rows == (len(materials) + cols - 1) // cols
    digits = {}
    posterized = set()
    with Image.open(ASSETS / "models_atlas.png") as atlas:
        assert atlas.size == (cols * tile, rows * tile)
        assert atlas.mode == "RGBA"
        gloss = atlas.getchannel("A")
        atlas = atlas.convert("RGB")
        for i, m in enumerate(materials):
            if m["has_texture"]:
                x, y = i % cols * tile, i // cols * tile
                # Two authored black maps are intentionally empty in RGB.
                image = atlas.crop((x, y, x + tile, y + tile))
                if m["name"] in {"assault_rifle", "battle_rifle_metal", "hammer"}:
                    assert "cook_torrance" in m
                    assert gloss.crop((x, y, x + tile, y + tile)).getextrema()[0] < 255
                assert m["bitmap"] and bool(image.getbbox()) == any(m["rgb"]), m["name"]
                if image.getcolors(10) is not None:
                    posterized.add(i)
                if m["name"] in {"tens", "ones"}:
                    assert m["self_illum_intensity"] == 3
                    assert m["emissive"] and image.getextrema()[2][1] >= 240
                    digits[PureWindowsPath(m["shader"]).parts[-3], m["name"]] = (
                        image.tobytes()
                    )
        start = manifest["digit_start"]
        frames = []
        for frame in range(10):
            index = start + frame
            assert materials[index]["name"] == f"rounds_{frame}"
            x, y = index % cols * tile, index // cols * tile
            frames.append(atlas.crop((x, y, x + tile, y + tile)).tobytes())
        assert len(set(frames)) == 10
        compass_start = manifest["compass_start"]
        compass_fn = manifest["compass"]
        assert compass_start == start + 10
        assert compass_fn["input"] == "compass" and compass_fn["count"] == 8
        assert (compass_fn["type"], compass_fn["lower"], compass_fn["upper"]) == (2, 9.0, 0.0)
        assert (
            compass_fn["transition_type"],
            compass_fn["transition_lower"],
            compass_fn["transition_upper"],
        ) == (0, 0.0, 1.0)
        compass_base = next(i for i, m in enumerate(materials) if m["name"] == "compass")
        bx, by = compass_base % cols * tile, compass_base // cols * tile
        compass_base_bytes = atlas.crop((bx, by, bx + tile, by + tile)).tobytes()
        compass_frames = []
        for frame in range(compass_fn["count"]):
            index = compass_start + frame
            cm = materials[index]
            assert cm["name"] == f"compass_{frame}"
            assert cm["emissive"] and cm["self_illum_intensity"] == 3
            assert cm["options"][6] == 8 and cm["options"][7] == 1
            x, y = index % cols * tile, index // cols * tile
            compass_frames.append(atlas.crop((x, y, x + tile, y + tile)).tobytes())
        assert len(set(compass_frames)) == 8
        assert compass_frames[0] == compass_base_bytes
    assert len(digits) == 4 and set(digits.values()) == {frames[0]}
    assert digits["assault_rifle", "tens"] == digits["battle_rifle", "tens"]
    glowing = {m["name"] for m in materials if m["emissive"]}
    assert {
        "display",
        "energy_blade",
        "needler_luminous",
        "gravity_hammer_illum",
        "spartan_laser_luminous",
        "plasma_rifle_luminous",
        "plasma_pistol_display",
    } <= glowing
    assert glowing.isdisjoint(
        {
            "assault_rifle",
            "hammer",
            "battle_rifle_metal",
            "energy_blade_handle",
            "plasma_rifle_metal",
        }
    )
    for name in (
        "gravity_hammer",
        "battle_rifle",
        "assault_rifle",
        "sniper_rifle",
        "needler",
        "rocket_launcher",
        "mp_masterchief",
    ):
        assert any(m["has_texture"] and name in m["bitmap"] for m in materials), name
    ids = manifest["models"]
    rigid = {ids[k]["mesh"] for k in WEAPONS + GRENADES}
    meshes = decode("models.bin", b"H3M2", len(materials), rigid)
    assert len(meshes) == len(ids) == 66 + len(HANDHELD) + 3
    order = WEAPONS + GRENADES
    for name in EQUIPMENT:
        order.append(name)
        if name in {
            "bubbleshield",
            "regenerator",
            "powerdrain",
            "gravlift",
            "tripmine",
            "instantcover",
            "superflare",
            "jammer",
            "autoturret",
        }:
            order.append(name + "_equipment")
    order += LIFTS + [
        "battery",
        "power_core_for_stable",
        "mp_masterchief",
        "assault_bomb",
        "ball",
        "fp_arms",
        "needler_shard",
        "man_cannon_river",
        "flag",
    ]
    assert [ids[name]["mesh"] for name in order] == list(range(66))
    for i, name in enumerate(HANDHELD, 66):
        world = ids["world_" + name]
        assert world["mesh"] == i and "joints" not in world
        assert np.ptp(meshes[i][0], axis=0).min() > 0
        assert world["triangles"] <= 950
    for name, count in {"mp_flag_base": 288, "mp_circle": 988, "mp_area_emitter": 461}.items():
        assert len(meshes[ids[name]["mesh"]][1]) == count
    # Include the golf club and count the two simplification budgets separately.
    assert sum(len(meshes[i][1]) for i in rigid) == 37002
    assert all(ids[name]["triangles"] >= ids["world_" + name]["triangles"] for name in WEAPONS)
    assert ids["fp_arms"]["sections"] == [0]
    assert (len(meshes[ids['fp_arms']['mesh']][0]), len(meshes[ids['fp_arms']['mesh']][1])) == (2948, 3660)
    assert {materials[i]["name"] for i in meshes[ids['fp_arms']['mesh']][2]} == {
        "efp_mp_arms_metal",
        "efp_mp_arms_rubber",
    }
    assert meshes[ids['fp_arms']['mesh']][2] <= posterized
    for key, model in ids.items():
        points, triangles, used = meshes[model["mesh"]]
        if "joints" in model:
            parts = np.array(model["joints"])
            assert len(parts) == len(points) and (np.ptp(parts[triangles], axis=1) == 0).all()
            assert len(model["inverse_bind"]) == 16 * len(model["node_names"])
            assert 0 <= parts.min() <= parts.max() < len(model["node_names"])
            if key == "needler":
                assert set(parts) == set(range(15))
        if key in WEAPONS + GRENADES or key.removesuffix("_equipment") in EQUIPMENT:
            assert all(
                i in posterized or not materials[i]["has_texture"] for i in used
            ), key
        assert (
            len(triangles) == model["triangles"] > 0
            and len(points) == model["vertices"]
        )
        assert "lod_" not in model["source"]
        if key in WEAPONS + GRENADES:
            low, high = (450, 950) if key in WEAPONS else (120, 260)
            if "joints" in model:
                # The camera-facing pack has its own simplification budget.
                # Bound the deviation from the target and the source mesh.
                original = model["source_triangles"]
                target = min(1800,round(original*.54))
                assert target-2 <= len(triangles) < original
                high = max(high,target)
            assert low <= len(triangles) <= high, (key, len(triangles))
            assert np.linalg.matrix_rank(points - points.mean(0)) == 3
    assert ids["mp_masterchief"]["triangles"] == 5342
    assert ids["mp_masterchief"]["vertices"] == 4340
    assert 500 <= ids["energy_blade"]["triangles"] <= 764
    print("Verified 28 weapons and 4 grenades, 4340 Spartan vertices")
    verify_arm_vertices(ids["fp_arms"], meshes[ids['fp_arms']['mesh']][0])
    verify_spartan(ids)
    for k in ("weapons", "equipment", "lifts", "crates"):
        assert all(x["id"] in ids for x in meta[k])
    xyz = decode("guardian_collision.bin", b"H3C1", len(meta["collision_materials"]))
    # Exact equality covers every retained face, including slopes, edges and overhangs.
    ref = np.load(ROOT / "reference_faces.npy", allow_pickle=False)
    assert np.array_equal(xyz, ref), "a world triangle changed during packing"
    p, q, r = xyz.astype(float).transpose(1, 0, 2)
    u = q - p
    v = r - p
    normal = np.cross(u, v)
    length = np.linalg.norm(normal, axis=1)
    assert length.min() >= 2e-7
    floor = normal[:, 2] > 0.5 * length
    p, u, v, det = p[floor], u[floor], v[floor], normal[floor, 2]
    gaps = []
    kinds = [x["kind"] for x in meta["spawns"]]
    assert (
        len(kinds),
        kinds.count("respawn_point"),
        kinds.count("respawn_point_invisible"),
    ) == (69, 47, 6)
    assert sum(k.endswith("_initial_spawn_point") for k in kinds) == 16
    assert len(xyz) == 112643 and floor.sum() == 19989
    for spawn in meta["spawns"]:
        x, y, z = spawn["position"]
        dx = x - p[:, 0]
        dy = y - p[:, 1]
        b = (dx * v[:, 1] - dy * v[:, 0]) / det
        c = (dy * u[:, 0] - dx * u[:, 1]) / det
        h = p[:, 2] + b * u[:, 2] + c * v[:, 2]
        hits = h[(b >= -1e-5) & (c >= -1e-5) & (b + c <= 1.00001) & (h <= z + 0.005)]
        assert len(hits) and abs(z - hits.max()) <= 0.005, spawn
        gaps.append(abs(z - hits.max()))
    print(
        len(xyz),
        "identical world faces including",
        floor.sum(),
        "floor candidates, 69 grounded, max gap",
        max(gaps),
    )


def sandbox(s, models):
    tags = s["tags"]
    # The simulation consumes a subset of the renderer's vehicle data. Don't
    # let a partial rebuild give the two different marker indices or seats.
    import player_look
    import seat_actions
    import seat_camera_data
    import seat_detach
    from blam import BASE, Tag

    vehicles = read("vehicles.json")["classes"]
    boarding = read("boarding.json")
    expected = {"tags": s["tags"], "globals": json.loads(json.dumps(s["globals"])), "weapons": s["weapons"]}
    expected["objective_weapons"] = s["objective_weapons"]
    expected["vehicle_defs"] = []
    for v in vehicles:
        unit = Tag(BASE / (v["path"] + ".vehicle")).parse()["unit"]
        entry = {k: val for k, val in v.items() if k not in {"shapes", "linear", "angular", "motion"}}
        entry["blip_size"] = unit["motion sensor blip size"]
        entry["unit_flags"] = unit["flags"] & 0xffffffff
        expected["vehicle_defs"].append(entry)
    # Reconstruct simulation-only fields independently from the staged tags
    # and animation packs, preserving exact comparison of all shared fields.
    seat_actions.pack(expected)
    player_look.pack(expected, boarding)
    seat_camera_data.pack(expected, boarding=boarding)
    seat_detach.pack(expected)
    assert expected["globals"] == s["globals"], "Stale input timings"
    del expected["tags"], expected["globals"], expected["weapons"], expected["objective_weapons"]
    expected = json.loads(json.dumps(expected))
    for key in ("seat_clips", "player_look", "biped_camera"):
        assert expected[key] == s[key], (key, "Rebuild sandbox_data.json.")
    for runtime, source in zip(s["vehicle_defs"], expected["vehicle_defs"], strict=True):
        assert runtime == source, (source["id"], "Rebuild sandbox_data.json after extracting vehicles.")
        for marker in runtime["targets"]:
            assert len(marker["points"]) in (1, 2)
            assert marker["radius"] > 0 and marker["lock on distance"] >= 0
            assert np.isclose(np.linalg.norm(marker["forward"]), 1, atol=1e-4)
    for group, names in [
        ("weapons", WEAPONS),
        ("equipment", EQUIPMENT),
        ("grenades", GRENADES),
    ]:
        assert set(s[group]) == set(names)
        for name, row in s[group].items():
            pickup = name + "_equipment" if group == "equipment" and name + "_equipment" in models else name
            assert row["model"] in models and row["model"] == pickup
            if group == "weapons":
                for k in (
                    "first_person_weapon_offset",
                    "first_person_weapon_offset_override",
                ):
                    assert row[k] == row[k.replace("_", " ")] and len(row[k]) == 3
                assert row["weapon zoom time"] == row["zoom_time"] >= 0
                assert (
                    row.get("barrels")
                    or row["melee damage parameters"]["1st hit melee damage"] in tags
                )
                for b in row.get("barrels", []):
                    if b.get("projectile"):
                        assert tags[b["projectile"]]["initial velocity"] > 0
            elif group == "grenades":
                assert (
                    row["maximum count"] == 2
                    and row["throw_velocity"] > 0
                    and row["projectile"] in tags
                )
            else:
                assert (
                    row["charges"] > 0
                    or row.get("spawner")
                    or row.get("multiplayer powerup")
                )
    assert all(k in models for k in LIFTS + ["mp_masterchief"])
    for k, cap, vel, damage in [
        ("assault_rifle", 32, 80, 7.5),
        ("battle_rifle", 36, 180, 6),
        ("sniper_rifle", 4, 1200, 80),
        ("shotgun", 6, 480, 10),
        ("magnum", 8, 180, 15),
    ]:
        w = s["weapons"][k]
        p = tags[w["barrels"][0]["projectile"]]
        assert (
            w["magazines"][0]["rounds loaded maximum"] == cap
            and p["initial velocity"] == vel
        )
        assert tags[p["impact damage"]]["damage upper bound"][0] == damage
    b = s["biped"]["damage"]
    assert (
        b["body"]["maximum vitality"] == 45
        and b["shield"]["maximum shield vitality"] == 70
    )
    assert [len(t) for t in s["damage_table"]] == [21, 21]
    assert [sum(map(len, t.values())) for t in s["damage_table"]] == [680, 688]
    for key in ("shotgun", "excavator"):
        projectile = tags[s["weapons"][key]["barrels"][0]["projectile"]]
        spread = projectile["conical spread"][0]
        assert spread["pitch count"] * spread["yaw count"] == 15
    charged = tags[s["weapons"]["plasma_pistol"]["barrels"][1]["projectile"]]
    assert tags[charged["impact damage"]]["emp"]
    needle = tags[s["weapons"]["needler"]["barrels"][0]["projectile"]]
    assert needle["super det. projectile count"] == 7
    frag = tags[s["grenades"]["claymore_grenade"]["projectile"]]
    explosion = tags[frag["detonation effect (ground)"]]
    assert (
        sum(
            p["type"].endswith(".projectile")
            for e in explosion["events"]
            for p in e["parts"]
        )
        == 20
    )
    for name, item in s["equipment"].items():
        if name.startswith("powerup_"):
            key = name.split("_")[1] + " powerup traits name"
            assert s["slayer"]["map override options"][0][key] in s["traits"]
        else:
            assert item["damage"][0]["body"]["maximum vitality"] > 0
            assert item["physics"]["rigid bodies"]
    assert not any(
        k.endswith((".projectile", ".damage_effect")) for k in s["unresolved"]
    )
    print("sandbox", s["counts"])


def probe(item):
    path, clip = item
    stream = json.loads(
        subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,channels,duration",
                "-of",
                "json",
                path,
            ]
        )
    )["streams"][0]
    log = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-nostdin",
            "-i",
            path,
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stderr
    mean = float(re.search(r"mean_volume: ([-.0-9]+) dB", log)[1])
    assert (
        stream["channels"] == clip["channels"]
        and stream["codec_name"] == "opus"
        and mean > -80
        and 0 < float(stream["duration"])
        and abs(float(stream["duration"]) - clip["duration"]) < .02
    ), path
    return mean


def audio():
    clips = read("audio/manifest.json")["clips"]
    assert all(w + "_fire" in clips for w in WEAPONS)
    paths = {ASSETS / "audio" / x["file"]: x for x in clips.values()}
    assert set(paths) == set((ASSETS / "audio").glob("*.ogg"))
    with ThreadPoolExecutor(4) as pool:
        levels = list(pool.map(probe, sorted(paths.items())))
    print(len(paths), "Opus clips, quietest mean", min(levels), "dBFS")


def sizes():
    total = compressed = audio_bytes = 0
    report = {}
    for p in sorted(ASSETS.rglob("*")):
        if not p.is_file():
            continue
        data = p.read_bytes()
        n = len(data)
        z = len(gzip.compress(data, compresslevel=9, mtime=0))
        report[p.relative_to(ASSETS).as_posix()] = [n, z]
        total += n
        compressed += z
        if p.parent.name == "audio":
            audio_bytes += n
        else:
            print(p.name, n, z)
    atomic_write(ROOT / "sizes.json", json.dumps(report, indent=1).encode())
    print(
        "audio",
        audio_bytes,
        sum(z for k, (n, z) in report.items() if k.startswith("audio/")),
    )
    print("TOTAL", total, "bytes,", compressed, "gzip")
    # Upper bound for each cold start. Even count optional and tooling-only
    # common packs, every shared clip, and both preview/game Wasm modules.
    # verify_disc_browser.mjs measures the actual network and decoded bytes.
    game = ASSETS.parent
    common = sum(f.stat().st_size for f in game.rglob("*")
                 if f.is_file() and not f.is_relative_to(ASSETS))
    prefixes = tuple(k + "_" for k in MAPS)
    common += sum(n for k, (n, _) in report.items() if not k.startswith(prefixes))
    budgets = {}
    for level in MAPS:
        for suffix in ("level.json", "collision.bin", "render.bin", "baked.bin", "reflections.bin",
                       "objects.bin", "sky.bin", "surfaces.bin", "environment.json", "water.json", "terrain.bin"):
            assert report[f"{level}_{suffix}"][0] > 0
        selected = sum(n for k, (n, _) in report.items() if k.startswith(level + "_"))
        budgets[level] = selected + common
        print(level, selected, "bytes map only,", budgets[level], "bytes including shared files")
        assert budgets[level] < 100_000_000, (level, budgets[level])
    atomic_write(ROOT / "cold-upper-bounds.json", json.dumps(budgets, indent=2).encode())


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Verification requires Python assertions enabled")
    sizes()
    verify_fonts()
    manifest = read("models_manifest.json")
    geometry(read("guardian_meta.json"), manifest)
    assert read("sandbox.json") == read("sandbox_data.json")
    sandbox(read("sandbox_data.json"), manifest["models"])
    audio()
