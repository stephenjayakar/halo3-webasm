"""First-person arm and weapon tracks from the Spartan player interface."""

import struct
import zlib

from animation_graph import FPS, Graph, bind, blend_screen_entry, metadata, quantize
from blam import BASE, Tag, compact
from catalog import HANDHELD, files
from extract_models import FP_BONES
from stage import ASSETS, atomic_write

ACTIONS = (
    "idle",
    "ammunition",
    "moving",
    "fire_1",
    "fire_2",
    "reload_empty",
    "reload_full",
    "reload_enter",
    "reload_continue_empty",
    "reload_exit",
    "melee_strike_1",
    "melee_strike_2",
    "melee_lunge",
    "melee_lunge_airborne",
    "melee_lunge_unaimed",
    "melee_lunge_unaimed_airborne",
    "melee_dash",
    "ready",
    "put_away",
    "throw_grenade",
    "throw_equipment",
    "overheating",
    "o_h_exit",
    "overcharged",
    "overheated",
    "overlays",
    "pitch_and_turn",
)
DUAL = (
    "fire_1",
    "fire_2",
    "overlays",
    "pitch_and_turn",
    "reload_empty",
    "reload_full",
    "idle",
    "moving",
    "ready",
    "put_away",
)


def masks(flags):
    return {
        k: [v & 0xFFFFFFFF, v >> 32]
        for k, v in zip(("rot_mask", "trans_mask", "scale_mask"), flags, strict=True)
    }


def append_clip(data, graph, clip, action):
    row = metadata(clip, len(data), action in ("idle", "moving"))
    # first_person_weapons.cpp checks animation_flags bit 4 before applying
    # movement overlays. The supplied clip owns its pitch/yaw sample spacing.
    row["disable_overlays"] = bool(clip["playback flags"] & 16)
    if action == "pitch_and_turn" and clip["blend screen"] >= 0:
        screens = graph.graph["definitions"]["blend screens"]
        row["blend_screen"] = blend_screen_entry(screens[clip["blend screen"]])
    for kind, (flags, (q, p, s)) in zip(
        ("static", "animated"), graph.channels(clip), strict=True
    ):
        row[kind] = masks(flags)
        data.extend(quantize(q).tobytes())
        data.extend(p.tobytes())
        data.extend(s.tobytes())
    row["weight"] = clip["weight"]
    row["bytes"] = len(data) - row["offset"]
    return row


def export_graph(data, path, arms, placement):
    g = Graph(path)
    assert g.names[:FP_BONES] == [n["name"] for n in arms]
    assert g.parents[:FP_BONES] == [n["parent node"] for n in arms]
    assert g.names[-1] == "camera_control" and len(g.defaults) == len(g.nodes) - 1
    assert g.parents[FP_BONES] == 6 and FP_BONES + 2 <= len(g.nodes) <= 53
    defaults = [bind(n) for n in g.defaults]
    defaults.append({"pos": [0, 0, 0], "quat": [0, 0, 0, 1], "scale": 1})
    clips = {}
    records = {}
    for group, actions in (("any", ACTIONS), ("dual", DUAL)):
        for action in actions:
            clip = g.aliases.get(("any", group, "any", action))
            if not clip:
                continue
            suffix = ""
            while True:
                source = clip["name"]
                if source not in records:
                    records[source] = append_clip(data, g, clip, action)
                row = records[source]
                if group == "dual":
                    # A single authored right-hand skeleton serves both views.
                    clips[action + "_right" + suffix] = dict(row, mirror_y=False)
                    clips[action + "_left" + suffix] = dict(row, mirror_y=True)
                else:
                    clips[action + suffix] = row
                if clip["next animation"] < 0 or not (
                    action == "fire_1"
                    or (group == "dual" and action.startswith("reload_"))
                ):
                    break
                clip = g.clips[clip["next animation"]]
                suffix = "_" + clip["name"].split(":")[-1]
                assert clip["name"] not in records
    assert "idle" in clips and "moving" in clips
    return dict(
        source=str(path.relative_to(BASE)),
        node_count=len(g.nodes),
        nodes=g.names,
        parents=g.parents,
        weapon_root_node=FP_BONES,
        camera_control_node=len(g.nodes) - 1,
        bind=defaults,
        clips=clips,
        **placement,
    ), len(records)


def first_person():
    paths = {p.name: p for p in files()}
    arms = Tag(paths["fp.render_model"]).parse()["nodes"]
    graphs = {}
    aliases = {}
    data = bytearray(12)
    count = 0
    for key in HANDHELD:
        w = Tag(paths[key + ".weapon"]).parse()
        refs = w["player interface"]["first person"]
        if not refs:
            continue
        ref = refs[0]
        path = BASE / (
            ref["first person animations"]["path"] + ".model_animation_graph"
        )
        model = BASE / (ref["first person model"]["path"] + ".render_model")
        root = Tag(model).parse()["nodes"][0]
        placement = {
            "first_person_weapon_offset": w["first person weapon offset"],
            "first_person_weapon_offset_override": w[
                "first person weapon offset override"
            ],
            "zoom_time": w["weapon zoom time"],
            "weapon_root_bind": bind(root),
        }
        name = path.stem
        aliases[key] = name
        if name in graphs:
            assert all(graphs[name][k] == v for k, v in placement.items())
            continue
        graphs[name], n = export_graph(data, path, arms, placement)
        assert graphs[name]["nodes"][FP_BONES] == root["name"]
        count += n
    assert len(graphs) == 26 and len(aliases) == 27
    struct.pack_into("<4sHHI", data, 0, b"H3FP", 1, len(graphs), count)
    atomic_write(ASSETS / "fp_anims.bin", zlib.compress(data, 9))
    compact(
        ASSETS / "fp_anims.json",
        {
            "version": 1,
            "fps": FPS,
            "clip_count": count,
            "weapons": aliases,
            "graphs": graphs,
        },
    )
    print(
        len(aliases),
        "weapons",
        len(graphs),
        "graphs",
        count,
        "FP clips",
        len(data),
        "inflated",
        (ASSETS / "fp_anims.bin").stat().st_size,
        "stored",
    )


if __name__ == "__main__":
    first_person()
