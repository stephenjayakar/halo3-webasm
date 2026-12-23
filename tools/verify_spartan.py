"""Independent readers for H3S1, H3A2, H3FP and first-person timing metadata."""

import json
import struct
import zlib

import numpy as np
from animation_graph import fp_matrices, normalized
from catalog import HANDHELD, OBJECTIVE_WEAPONS, WEAPONS
from stage import ASSETS

NAMES = [
    "pelvis",
    "l_thigh",
    "r_thigh",
    "spine",
    "l_calf",
    "r_calf",
    "spine1",
    "l_foot",
    "r_foot",
    "l_clavicle",
    "neck",
    "r_clavicle",
    "l_toe",
    "r_toe",
    "l_upperarm",
    "head",
    "r_upperarm",
    "l_forearm",
    "r_forearm",
    "l_hand",
    "r_hand",
]


def matrix(position, rotation):
    x, y, z, w = rotation
    result = np.eye(4)
    result[:3, :3] = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
        [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
        [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
    ]
    result[:3, 3] = position
    return result


def skin(name, vertex_count, expected_parents):
    raw = (ASSETS / (name + "_skin.bin")).read_bytes()
    magic, count, bones = struct.unpack_from("<4sHH", raw)
    assert (magic, count, bones) == (b"H3S1", vertex_count, len(expected_parents))
    parents = np.frombuffer(raw, "i1", bones, 8)
    assert parents.tolist() == expected_parents and parents[0] == -1
    offset = (8 + bones + 3) & ~3
    assert raw[8 + bones : offset] == bytes(offset - 8 - bones)
    pos = np.frombuffer(raw, "<3f", bones, offset).astype(float)
    rot = np.frombuffer(raw, "<4f", bones, offset + 12 * bones).astype(float)
    inverse = (
        np.frombuffer(raw, "<16f", bones, offset + 28 * bones)
        .reshape(bones, 4, 4)
        .transpose(0, 2, 1)
    )
    assert np.allclose(np.linalg.norm(rot, axis=1), 1, atol=1e-5)
    world = []
    for i, parent in enumerate(parents):
        local = matrix(pos[i], rot[i])
        if i:
            assert 0 <= parent < i
            local = world[parent] @ local
        world.append(local)
    error = np.max(np.abs(world @ inverse - np.eye(4)))
    assert error < (1e-4 if bones == 37 else 2e-6)
    records = np.frombuffer(raw, "u1", offset=offset + 92 * bones).reshape(count, 8)
    ids, weights = records[:, :4], records[:, 4:]
    assert (ids < bones).all() and (weights.sum(1) == 255).all()
    active = set(ids[weights > 0])
    if bones == 21:
        assert {1, 2, 4, 5, 14, 16, 17, 18, 19, 20} <= active
    else:
        assert set(range(1, 37)) <= active
    print(count, "skinned vertices,", bones, "inverse binds, max error", error)
    return pos, inverse


def check_clip(c):
    assert c["source"] and c["animation_type"] in (0, 1, 2)
    # A non-looping landing has an unused loop marker beyond the last pose.
    assert c["fps"] == 30 and c["frames"] > 0
    if not 0 <= c["loop_frame"] < c["frames"]:
        assert (c["source"], c["loop"], c["loop_frame"], c["frames"]) == (
            "combat:pistol:land_soft", False, 30, 29
        )
    assert isinstance(c["loop"], bool)
    # Event markers are authored separately and may follow the end of a clip.
    assert all(isinstance(k["type"], int) and k["frame"] >= 0 for k in c["keyframes"])


def transform(row):
    return matrix(row["pos"], normalized(np.array(row["quat"])))


def verify_markers(meta, pos, idle, models):
    from blam import BASE, Tag

    body = Tag(BASE / models["mp_masterchief"]["source"]).parse()
    markers = meta["hand_markers"]
    for name, i in (("left_hand", 19), ("right_hand", 20)):
        src = next(m for m in body["marker groups"] if m["name"] == name)["markers"][0]
        assert markers[name] == {
            "node": i,
            "pos": list(src["translation"]),
            "quat": list(src["rotation"]),
        }
        assert src["node index"] == i
    pos[0] = idle["root"][0]
    pos[19:] = meta["clips"]["idle"]["hand_translations"]
    bones = []
    for i, parent in enumerate(meta["parents"]):
        m = matrix(pos[i], normalized(idle["q"][0, i] / 32767))
        bones.append(m if parent < 0 else bones[parent] @ m)
    hand = bones[20] @ transform(markers["right_hand"])
    yaw = np.degrees(np.arctan2(hand[1, 0], hand[0, 0]))
    angle = np.degrees(np.arccos(np.clip(hand[0, 0], -1, 1)))
    assert abs(yaw) < 0.1 and angle < 1.5
    print("right_hand yaw", yaw, "forward error", angle, "degrees")
    assert set(meta["weapon_markers"]) == set(HANDHELD)
    for key, record in meta["weapon_markers"].items():
        model = Tag(BASE / models["world_" + key]["source"]).parse()
        groups = {g["name"]: g for g in model["marker groups"]}
        name = next((n for n in ("right_hand_mc", "right_hand") if n in groups), None)
        assert record["source"] == name
        m = np.eye(4)
        if name:
            src = groups[name]["markers"][0]
            m = matrix(src["translation"], src["rotation"])
            index = src["node index"]
            while index >= 0:
                node = model["nodes"][index]
                m = matrix(node["default translation"], node["default rotation"]) @ m
                index = node["parent node"]
        assert np.max(abs(hand @ transform(record["inverse"]) @ m - hand)) < 1e-5, key


def verify_spartan(models):
    meta = json.loads((ASSETS / "spartan_anims.json").read_bytes())
    assert meta["bones"] == NAMES and (meta["l_hand"], meta["r_hand"]) == (19, 20)
    pos, _ = skin("spartan", models["mp_masterchief"]["vertices"], meta["parents"])
    clips = meta["clips"]
    expected = {
        "airborne",
        "airborne_arc",
        "land_soft",
        "land_hard",
        "turn_left",
        "turn_right",
        "melee",
        "melee_strike_1",
        "throw_grenade",
        "throw_equipment",
        "ready",
        "put_away",
        "fire_1",
        "reload_1",
        "death",
        "pistol_fire",
        "pistol_reload",
        "pistol_melee",
        "dual_reload_left",
        "sword_melee",
        "sword_melee_lunge",
        "hammer_melee",
        "hammer_melee_lunge",
        "missile_reload",
        "support_reload",
        "turret_fire",
    }
    for prefix in (
        "",
        "crouch_",
        "pistol_",
        "dual_",
        "sword_",
        "hammer_",
        "missile_",
        "support_",
        "turret_",
    ):
        expected.update((prefix + "idle", prefix + "move_front"))
        if prefix in ("", "crouch_", "pistol_"):
            expected.update(prefix + "move_" + d for d in ("left", "right", "back"))
    tracks = meta["tracks"]
    assert set(tracks) == set(HANDHELD)
    assert sum("dual_combat" in modes for modes in tracks.values()) == 7
    for modes in tracks.values():
        assert {"combat", "crouch"} <= modes.keys()
        for aliases in modes.values():
            assert {"idle", "move_front", "move_back", "move_left", "move_right",
                    "airborne", "aim_still_up", "aim_move_up"} <= aliases.keys()
            for name, key in aliases.items():
                clip = clips[key]
                if name.startswith("aim_"):
                    bs = clip["screen"]
                    assert clip["animation_type"] == 1
                    assert clip["frames"] == (
                        (1 + bs["up_frames"] + bs["down_frames"])
                        * (1 + bs["left_frames"] + bs["right_frames"])
                    )
            expected.update(aliases.values())
    assert set(clips) == expected, set(clips) ^ expected
    assert clips["fire_1"]["source"] == "combat:rifle:br:fire_1"
    assert clips["reload_1"]["source"] == "combat:rifle:br:reload_1"
    assert (
        clips["airborne"]["loop_frame"] == 40 and clips["fire_1"]["animation_type"] == 1
    )
    raw = zlib.decompress((ASSETS / "spartan_anims.bin").read_bytes())
    assert struct.unpack_from("<4sHH", raw) == (b"H3A2", 21, len(clips))
    frame = np.dtype([("root", "<3f"), ("q", "<i2", (21, 4))])
    assert frame.itemsize == meta["frame_bytes"] == 180
    off = 8
    poses = {}
    legs = [1, 2, 4, 5, 7, 8, 12, 13]
    lower = 1 + sum(1 << i for i in legs)
    for key, c in clips.items():
        check_clip(c)
        assert c["offset"] == off
        for kind in ("rot_mask", "trans_mask"):
            fixed, moving = c["static_" + kind], c["animated_" + kind]
            assert not (fixed & moving) and 0 <= fixed | moving < 1 << 21
            assert c[kind] == (moving if c["animation_type"] else fixed | moving)
        if c["animation_type"] == 2:
            if key == "combat:ball:put_away":
                # This replacement includes the pelvis and both legs.
                assert (c["rot_mask"], c["trans_mask"]) == (2083838, 1)
            else:
                assert not (lower & (c["rot_mask"] | c["trans_mask"]))
            assert c["rot_mask"] & (3 << 19)
        hands = np.array(c["hand_translations"])
        assert hands.shape == (2, 3) and np.isfinite(hands).all()
        data = np.frombuffer(raw, frame, c["frames"], off)
        off += data.nbytes
        poses[key] = data
        q = normalized(data["q"] / 32767)
        assert (
            np.isfinite(data["root"]).all() and ((q[1:] * q[:-1]).sum(2) >= -1e-4).all()
        )
        angle = np.degrees(2 * np.arccos(np.clip(abs((q * q[0]).sum(2)).min(0), 0, 1)))
        if key in ("turn_left", "turn_right"):
            movement = np.array(c["turn_deltas"])
            assert movement.shape == (c["frames"], 3) and np.isfinite(movement).all()
            target = 90 if key == "turn_left" else -90
            assert abs(np.degrees(movement[:, 2].sum()) - target) < 0.001
        elif c["frames"] == 1:
            assert c["source"] == "combat:missile:sl:fire_1" and c["animation_type"] == 1
        else:
            assert angle.max() > 0.1, key
        if key == "move_front":
            assert np.ptp(data["root"][:, 2]) > 0.01 and angle[[1, 2, 4, 5]].min() > 30
        if key == "melee":
            assert angle[[14, 16, 17, 18]].min() > 30
    assert off == len(raw)
    run = poses["move_front"]["q"]
    for key in ("melee_strike_1", "reload_1", "throw_grenade", "throw_equipment"):
        c = clips[key]
        assert c["animation_type"] == 2
        replace = [i for i in range(21) if c["rot_mask"] & (1 << i)]
        layered = run.copy()
        layered[:, replace] = poses[key]["q"][: len(run), replace]
        assert np.array_equal(layered[:, legs], run[:, legs])
        assert np.any(layered[:, replace] != run[:, replace]) and np.any(
            np.diff(layered[:, legs], axis=0)
        )
    verify_markers(meta, pos, poses["idle"], models)
    print(
        len(clips), "H3A2 clips", (off - 8) // 180, "frames, lower-body motion verified"
    )
    verify_fp(models)
    verify_timings()


def verify_timings():
    timings = json.loads((ASSETS / "fp_timings.json").read_bytes())
    rows = timings["weapons"]
    assert timings["fps"] == 30 and set(rows) == set(
        WEAPONS + ["ball", "flag", "assault_bomb"]
    )
    assert len({r["source"] for r in rows.values() if r["source"]}) == 26
    for key, row in rows.items():
        assert bool(row["source"]) == (
            key
            not in ("flamethrower", "missile_pod", "plasma_cannon", "machinegun_turret")
        )
        for action in ("reload", "ready", "melee"):
            duration = row[action + "_duration_s"]
            name = row[action + "_clip"]
            if name is None:
                assert duration is None and (not row["source"] or action == "reload")
            else:
                assert duration == row["frames"][name] / 30 > 0
    assert rows["battle_rifle"]["reload_duration_s"] == 58 / 30
    assert rows["shotgun"]["reload_duration_s"] == 16 / 30


# Independent frame-zero FK from the tag's unquantized idle tracks, before
# placement and inverse render-root bind. Rows contain XYZ basis and origin.
IDLE_ROOTS = {
    "fp_assault_rifle": [
        [1, -0.000036262, -0.000015636, 0.081324560],
        [0.000036261, 1, -0.000038656, -0.037339818],
        [0.000015637, 0.000038655, 1, -0.068570791],
    ],
    "fp_battle_rifle": [
        [0.999959949, 0.002521913, -0.008587214, 0.081324560],
        [-0.002534294, 0.999995765, -0.001431163, -0.037339818],
        [0.008583568, 0.001452868, 0.999962105, -0.068570784],
    ],
    "fp_magnum": [
        [0.999937994, 0.000251987, -0.011133, 0.226029391],
        [-0.000270040, 0.999998651, -0.001620109, -0.040271453],
        [0.011132576, 0.001623015, 0.999936714, -0.038066149],
    ],
}


def verify_fp(models):
    meta = json.loads((ASSETS / "fp_anims.json").read_bytes())
    raw = zlib.decompress((ASSETS / "fp_anims.bin").read_bytes())
    graphs = meta["graphs"]
    assert struct.unpack_from("<4sHHI", raw) == (b"H3FP", 1, 26, meta["clip_count"])
    assert len(graphs) == 26 and meta["version"] == 1
    aliases = {k: "fp_" + k for k in WEAPONS[:23] + ["golf_club"] + OBJECTIVE_WEAPONS}
    aliases.update(plasma_rifle_red="fp_plasma_rifle", sentinel_gun="fp_sentinel_beam")
    assert meta["weapons"] == aliases and set(aliases.values()) == set(graphs)
    sandbox = json.loads((ASSETS / "sandbox_data.json").read_bytes())
    for key, name in aliases.items():
        for k in (
            "first_person_weapon_offset",
            "first_person_weapon_offset_override",
            "zoom_time",
        ):
            category = "objective_weapons" if key in OBJECTIVE_WEAPONS else "weapons"
            assert sandbox[category][key][k] == graphs[name][k]
    arms = graphs["fp_assault_rifle"]
    _, inverse = skin("fp_arms", models["fp_arms"]["vertices"], arms["parents"][:37])
    off = 12
    total = frames = dual = 0
    for name, g in graphs.items():
        n = g["node_count"]
        assert (
            n == len(g["nodes"]) == len(g["parents"]) == len(g["bind"])
            and (n == 39 if name[3:] in OBJECTIVE_WEAPONS else 40 <= n <= 53)
        )
        assert (
            g["parents"][:37] == arms["parents"][:37]
            and g["nodes"][:37] == arms["nodes"][:37]
        )
        assert g["weapon_root_node"] == 37 and g["parents"][37] == 6
        assert g["camera_control_node"] == n - 1 and g["nodes"][-1] == "camera_control"
        assert (
            np.array_equal(transform(g["bind"][-1]), np.eye(4))
            and g["bind"][-1]["scale"] == 1
        )
        clips = g["clips"]
        assert {
            "idle",
            "moving",
            "ready",
            "put_away",
            "melee_strike_1",
            "throw_equipment",
        } <= clips.keys()
        if name[3:] not in OBJECTIVE_WEAPONS:
            assert {"throw_grenade", "overlays", "pitch_and_turn"} <= clips.keys()
        if name[3:] in OBJECTIVE_WEAPONS:
            assert "fire_1" not in clips and "throw_grenade" not in clips
        elif name in ("fp_gravity_hammer", "fp_golf_club", "fp_energy_blade"):
            assert {"melee_lunge", "melee_dash"} <= clips.keys()
        else:
            assert "fire_1" in clips
        if name == "fp_shotgun":
            assert [
                clips[k]["frames"]
                for k in ("reload_enter", "reload_continue_empty", "reload_exit")
            ] == [14, 16, 34]
        if "idle_right" in clips:
            dual += 1
            for action in ("fire_1", "idle", "moving", "ready", "put_away"):
                assert clips[action + "_left"] == dict(
                    clips[action + "_right"], mirror_y=True
                )
        records = {}
        for key, c in clips.items():
            check_clip(c)
            assert (
                c["source"].startswith("first_person:") and "posing" not in c["source"]
            )
            if c["offset"] in records:
                assert dict(c, mirror_y=False) == dict(
                    records[c["offset"]], mirror_y=False
                )
                continue
            assert c["offset"] == off and c["bytes"] > 0
            records[off] = c
            m = fp_matrices(raw, g, c)
            assert np.isfinite(m[:, :37] @ inverse).all()
            assert np.isfinite(
                m[:, 37] @ np.linalg.inv(transform(g["weapon_root_bind"]))
            ).all()
            if key == "idle" and name in IDLE_ROOTS:
                gap = np.abs(m[0, 37, :3] - IDLE_ROOTS[name])
                assert gap[:, :3].max() < 1.5e-4 and gap[:, 3].max() < 2e-5, (name, gap)
                print(name, "idle root", m[0, 37, :3, 3], "max FK error", gap.max())
            off += c["bytes"]
            frames += c["frames"]
            total += 1
    ammo = meta["graphs"]["fp_needler"]["clips"]["ammunition"]
    assert ammo["frames"] == 29 and ammo["animation_type"] == 2
    assert ammo["animated"]["scale_mask"][1].bit_count() == 14
    assert off == len(raw) and total == meta["clip_count"] == 440 and dual == 7
    print(
        total, "H3FP clips", frames, "frames,", dual, "dual graphs, all matrices finite"
    )
