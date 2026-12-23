"""Export 21-bone Spartan poses, hand attachments and weapon animation graphs."""

import json
import struct
import zlib

import numpy as np
from animation_graph import (
    FPS,
    Graph,
    blend_screen_entry,
    decode,
    metadata,
    quantize,
    resource,
)
from blam import BASE, Tag, compact
from catalog import HANDHELD, files
from extract_fp import first_person
from extract_models import BONES
from stage import ASSETS, atomic_write

GRAPH = BASE / "objects/characters/masterchief/masterchief.model_animation_graph"
FRAME = np.dtype([("pelvis", "<3f"), ("rotation", "<i2", (BONES, 4))])
LOCOMOTION = ("idle", "move_front", "move_back", "move_left", "move_right")


def selections(g):
    # Look up action and overlay indices through the actual mode/class/type table.
    for stance in (
        "rifle",
        "pistol",
        "dual",
        "sword",
        "hammer",
        "missile",
        "support",
        "turret",
    ):
        prefix = "" if stance == "rifle" else stance + "_"
        for action in LOCOMOTION if stance in ("rifle", "pistol") else LOCOMOTION[:2]:
            yield prefix + action, g.aliases["combat", stance, "any", action], True
    for action in LOCOMOTION:
        yield "crouch_" + action, g.aliases["crouch", "rifle", "any", action], True
    for action in (
        "airborne",
        "airborne_arc",
        "land_soft",
        "land_hard",
        "turn_left",
        "turn_right",
        "throw_grenade",
        "throw_equipment",
        "ready",
        "put_away",
        "melee",
    ):
        yield action, g.aliases["combat", "rifle", "any", action], action == "airborne"
    for action in ("fire_1", "reload_1", "melee_strike_1"):
        yield action, g.aliases["combat", "rifle", "br", action], False
    for key, stance, weapon, action in (
        ("pistol_fire", "pistol", "hp", "fire_1"),
        ("pistol_reload", "pistol", "hp", "reload_1"),
        ("pistol_melee", "pistol", "hp", "melee_strike_1"),
        ("dual_reload_left", "dual", "smg", "reload_1_left"),
        ("sword_melee", "sword", "any", "melee_strike_1"),
        ("sword_melee_lunge", "sword", "any", "melee_lunge"),
        ("hammer_melee", "hammer", "any", "melee_strike_1"),
        ("hammer_melee_lunge", "hammer", "any", "melee_lunge"),
        ("missile_reload", "missile", "rl", "reload_1"),
        ("support_reload", "support", "bs", "reload_1"),
        ("turret_fire", "turret", "any", "fire_1"),
        ("turret_ready", "turret", "any", "ready"),
    ):
        yield key, g.aliases["combat", stance, weapon, action], False
    mode = next(m for m in g.graph["content"]["modes"] if m["label"] == "any")
    table = mode["weapon class"][0]["weapon type"][0]["death and damage"]
    kill = next(row for row in table if row["label"] == "h_kill")
    ref = kill["directions"][0]["regions"][0]["animation"]
    assert ref["graph index"] == -1 and ref["animation"] >= 0
    yield "death", g.clips[ref["animation"]], False


def pose(g, clip, row):
    member = resource(g.tag, g.graph, clip)
    (static, fixed), (animated, raw) = decode(member)
    if clip["name"] in ("combat:rifle:turn_left", "combat:rifle:turn_right"):
        sizes = member["data sizes"]
        assert (
            clip["frame info type"] == 2
            and sizes["movement_data"] == 12 * row["frames"]
        )
        offset = sizes["default_data"] + sizes["compressed_data"] + 48
        row["turn_deltas"] = np.frombuffer(
            member["animation_data"], "<3f", row["frames"], offset
        ).tolist()
    assert static[1] in (0x180000, 0x180001) and animated[1] in (0, 1)
    assert not (static[2] or animated[2])
    frames = np.empty(row["frames"], FRAME)
    rotations = np.repeat(
        np.array([n["default rotation"] for n in g.defaults[:BONES]])[:, None, :],
        len(frames),
        axis=1,
    )
    frames["pelvis"] = g.defaults[0]["default translation"]
    for masks, (q, p, _) in ((static, fixed), (animated, raw)):
        indices = [i for i in range(BONES) if masks[0] & (1 << i)]
        rotations[indices] = q[: len(indices)]
        if masks[1] & 1:
            frames["pelvis"] = p[0]
    frames["rotation"] = quantize(rotations).transpose(1, 0, 2)
    row["hand_translations"] = fixed[1][-2:, 0].tolist()
    # Static values in a layer are reference poses, including the legs.
    # Replacing those would pin the lower body during a reload.
    for i, channel in enumerate(("rot", "trans")):
        mask = (1 << BONES) - 1
        row["static_" + channel + "_mask"] = static[i] & mask
        row["animated_" + channel + "_mask"] = animated[i] & mask
        row[channel + "_mask"] = (
            animated[i] | (static[i] if row["animation_type"] == 0 else 0)
        ) & mask
    return frames


def marker(group):
    (m,) = group["markers"]
    return {"node": m["node index"], "pos": m["translation"], "quat": m["rotation"]}


def product(a, b):
    return np.r_[
        a[3] * b[:3] + b[3] * a[:3] + np.cross(a[:3], b[:3]),
        a[3] * b[3] - a[:3] @ b[:3],
    ]


def rotate(q, v):
    return v + 2 * np.cross(q[:3], np.cross(q[:3], v) + q[3] * v)


def attachment(model):
    groups = {m["name"]: m for m in model["marker groups"]}
    name = next((key for key in ("right_hand_mc", "right_hand") if key in groups), None)
    if name is None:
        # Most guns pivot at model origin. Their animation root may be offset.
        return {"source": None, "inverse": {"pos": [0, 0, 0], "quat": [0, 0, 0, 1]}}
    local = marker(groups[name])
    node = local["node"]
    pos = np.array(local["pos"])
    quat = np.array(local["quat"])
    while node >= 0:
        n = model["nodes"][node]
        q = np.array(n["default rotation"])
        pos = rotate(q, pos) + n["default translation"]
        quat = product(q, quat)
        node = n["parent node"]
    inverse = quat * [-1, -1, -1, 1] / np.linalg.norm(quat)
    return {
        "source": name,
        "local": local,
        "inverse": {"pos": rotate(inverse, -pos).tolist(), "quat": inverse.tolist()},
    }


def unit_tracks(g, register):
    # animation_manager.cpp::setup_aiming_channel and unit_animation.cpp.
    # Resolve combat/crouch and specific weapon types against the supplied
    # graph. Aliases often address the same underlying animation.
    actions = (*LOCOMOTION, "airborne", "airborne_arc", "land_soft", "land_hard",
               "fire_1", "fire_1_left", "melee_strike_1", "melee_lunge",
               "melee_lunge_airborne", "melee_lunge_unaimed", "melee_lunge_unaimed_airborne",
               "reload_1", "reload_1_left", "ready", "ready_left", "put_away", "put_away_left",
               "throw_grenade", "throw_equipment",
               "aim_still_up", "aim_move_up")
    paths = {p.stem: p for p in files() if p.suffix == ".weapon"}
    result = {}
    for name in HANDHELD:
        w = Tag(paths[name]).parse()
        stance, kind = w["weapon class"], w["weapon name"]
        modes = result[name] = {}
        for mode in ("combat", "crouch"):
            for dual in (False, True):
                if dual and not w["flags"] & (1 << 22):
                    continue
                cls = "dual" if dual else stance
                key = ("dual_" if dual else "") + mode
                rows = modes[key] = {}
                for action in actions:
                    # The class-level "any" binding is used only if a type
                    # has no override. Fall back to combat on a missing stance.
                    clip = next((
                        g.aliases[m, cls, t, action]
                        for m in dict.fromkeys((mode, "combat"))
                        for t in (kind, "any")
                        if (m, cls, t, action) in g.aliases
                    ), None)
                    if not clip:
                        continue
                    loop = action in LOCOMOTION or action == "airborne"
                    rows[action] = register(clip["name"], clip, loop)
    return result


def animations():
    g = Graph(GRAPH)
    models = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]
    render = Tag(BASE / models["mp_masterchief"]["source"]).parse()
    assert g.names == [n["name"] for n in render["nodes"]]
    assert g.parents == [n["parent node"] for n in render["nodes"]]
    hands = {
        m["name"]: marker(m)
        for m in render["marker groups"]
        if m["name"] in ("left_hand", "right_hand", "drop", "drop_left", "drop_right")
    }
    weapons = {
        key: attachment(Tag(BASE / models["world_" + key]["source"]).parse()) for key in HANDHELD
    }
    clips = {}
    data = bytearray(8)
    stored = {}

    def register(key, clip, loop):
        source = clip["name"]
        if source in stored and key == source:
            return stored[source]
        row = metadata(clip, len(data), loop)
        if clip["blend screen"] >= 0:
            screen = g.graph["definitions"]["blend screens"][clip["blend screen"]]
            row["screen"] = blend_screen_entry(screen)
        frames = pose(g, clip, row)
        clips[key] = row
        data.extend(frames.tobytes())
        stored[source] = key
        return key

    for key, clip, loop in selections(g):
        register(key, clip, loop)
    tracks = unit_tracks(g, register)
    struct.pack_into("<4sHH", data, 0, b"H3A2", BONES, len(clips))
    atomic_write(ASSETS / "spartan_anims.bin", zlib.compress(data, 9))
    compact(
        ASSETS / "spartan_anims.json",
        {
            "source": str(GRAPH.relative_to(BASE)),
            "fps": FPS,
            "frame_bytes": FRAME.itemsize,
            "bones": g.names[:BONES],
            "parents": g.parents[:BONES],
            "l_hand": 19,
            "r_hand": 20,
            "hand_markers": hands,
            "weapon_markers": weapons,
            "tracks": tracks,
            "clips": clips,
        },
    )
    print(
        len(clips), "Spartan clips", sum(c["frames"] for c in clips.values()), "frames"
    )


def timings():
    paths = files()
    weapons = {p.stem: p for p in paths if p.suffix == ".weapon"}
    graphs = {}
    for path in paths:
        if path.suffix == ".model_animation_graph" and path != GRAPH:
            animations = Tag(path).parse()["definitions"]["animations"]
            graphs[path] = {
                a["name"]: a["frame count"]
                for a in animations
                if any(k in a["name"] for k in (":ready", ":reload", ":melee"))
            }
    rows = {}
    for key in HANDHELD:
        fp = Tag(weapons[key]).parse()["player interface"]["first person"]
        path = (
            BASE / (fp[0]["first person animations"]["path"] + ".model_animation_graph")
            if fp
            else None
        )
        counts = graphs[path] if path else {}
        row = {
            "source": str(path.relative_to(BASE)) if path else None,
            "frames": counts,
        }
        for action, prefix in [
            ("reload", "reload_empty"),
            ("ready", "ready"),
            ("melee", "melee_strike_1"),
        ]:
            name = "first_person:" + prefix
            selected = next(
                (n for n in counts if n == name or n.startswith(name + ":")), None
            )
            if key == "shotgun" and action == "reload":
                selected = "first_person:reload_continue_empty"
            row[action + "_clip"] = selected
            row[action + "_duration_s"] = counts[selected] / FPS if selected else None
        rows[key] = row
    assert len(graphs) == 26 and {
        r["source"] for r in rows.values() if r["source"]
    } == {str(p.relative_to(BASE)) for p in graphs}
    compact(ASSETS / "fp_timings.json", {"fps": FPS, "weapons": rows})


if __name__ == "__main__":
    animations()
    timings()
    first_person()
