"""Extract Halo 3 vehicle animation channel bindings and clips from local tags.

Mirrors the exact lookup and execution order of:
- objects/objects.cpp::internal_object_compute_animated_node_orientations
- animations/animation_manager.cpp::object_apply_function_overlay_node_orientations
- units/vehicles.cpp::vehicle_process_animation_channels / vehicle_process_type_animation_channels
- units/vehicle_type_{human_jeep,alien_scout,alien_fighter,vtol,chopper}.cpp::process_animation_channels
- animations/animation_manager.cpp::animation_manager_find_acceleration_overlay_id
"""
import json
from functools import lru_cache

import numpy as np
from animation_graph import Graph, blend_screen_entry
from blam import BASE, Tag, compact
from extract_menus import decode_function_definition
from stage import ASSETS, ROOT

# units/vehicles.cpp::vehicle_process_type_animation_channels
# Maps info["kind"] to ordered (graph overlay label, runtime channel source) pairs.
_TYPE_CHANNELS = {
    "human_jeep": (
        ("ground_speed", "ground_speed"),
        ("ground_speed_rear", "ground_speed_rear"),
        ("steering", "steering"),
    ),
    "chopper": (
        ("ground_speed", "ground_speed"),
        ("steering", "steering"),
    ),
    "alien_scout": (
        ("steering", "steering"),
    ),
    "alien_fighter": (
        ("steering", "steering"),
    ),
    "vtol": (
        ("l_lift_aim", "left_lift"),
        ("r_lift_aim", "right_lift"),
    ),
    "human_tank": (),
    "turret": (),
}

# animations/animation_manager.cpp::animation_manager_find_acceleration_overlay_id
# Maps axis index (0=i, 1=j, 2=k) to global string_id 81/82/83 overlay labels.
_ACCEL_OVERLAYS = (
    (0, "acc_front_back"),
    (1, "acc_left_right"),
    (2, "acc_up_down"),
)

# Built-in vehicle compute_function_value outputs directly consumable by object overlays.
_DIRECT_VEHICLE_FUNCTIONS = {
    "gear_position",
}


@lru_cache(None)
def _vehicle_graph(path):
    return Graph(BASE / (path + ".model_animation_graph"))


def _impulse_clip(graph, clip):
    """Decode sparse type-1 overlay clip matching extract_vehicles.impulse_clip."""
    assert clip.get("animation type", clip.get("type")) == 1, clip["name"]
    count = clip["frame count"]
    tracks = []
    # animation_compute_orientations.cpp:1097 applies static flags only for
    # type-0 base clips; overlay clips (type 1) apply animated tracks only.
    for masks, keys in graph.channels(clip)[1:]:
        for kind, mask, values in zip("qps", masks, keys):
            ids = [n for n in range(len(graph.names)) if mask & (1 << n)]
            for node, samples in zip(ids, values, strict=True):
                arr = samples.astype(float)
                assert len(arr) in (1, count) and np.isfinite(arr).all(), (clip["name"], node, kind, len(arr), count)
                if len(arr) == 1 and count > 1:
                    arr = np.repeat(arr, count, axis=0)
                if kind == "q":
                    lengths = np.linalg.norm(arr, axis=-1, keepdims=True)
                    assert np.max(np.abs(lengths - 1)) < 0.0001, clip["name"]
                    arr /= lengths
                tracks.append([node, kind, arr.flatten().round(7).tolist()])
    screen = clip["blend screen"]
    bounds = (
        blend_screen_entry(graph.graph["definitions"]["blend screens"][screen])
        if screen >= 0
        else None
    )
    return {"source": clip["name"], "frames": count, "screen": bounds, "tracks": tracks}


def _find_mode_overlay(graph, label):
    """Resolve find_parallel_impulse_animation_id(226, 226, label) in default mode."""
    for mode in graph.graph["content"].get("modes", ()):
        if mode["label"] != "any":
            continue
        for wc in mode.get("weapon class", ()):
            if wc["label"] != "any":
                continue
            for wt in wc.get("weapon type", ()):
                if wt["label"] != "any":
                    continue
                for item in wt.get("overlays", ()):
                    if item["label"] == label:
                        ref = item["animation"]
                        if ref["graph index"] == -1 and ref["animation"] >= 0:
                            return graph.clips[ref["animation"]]
    return None


def _resolve_object_function_source(v, fn_name):
    """Resolve object overlay function name to a vehicle runtime source, or None for weapon-only functions."""
    if fn_name in _DIRECT_VEHICLE_FUNCTIONS:
        return fn_name
    for row in v["unit"]["object"].get("functions", ()):
        if row.get("export name") != fn_name:
            continue
        decoded = decode_function_definition(row["default function"]["data"])
        if decoded["type"] != "identity" or decoded["lower"] != 0.0 or decoded["upper"] != 1.0:
            raise ValueError(f"Unsupported object overlay mapping function {fn_name!r}: {decoded}")
        return row["import name"]
    return None


def extract(v, entry, model, info):
    """Return updated motion clips and ordered animation channel bindings for info.update(...).

    Called from tools/extract_vehicles.py::build after drive_animation(model, entry, info).
    """
    anim_ref = model.get("animation") or {}
    anim_path = anim_ref.get("path")
    motion = dict(info.get("motion", {}))
    channels = []
    if not anim_path:
        return {"motion": motion, "channels": channels}

    graph = _vehicle_graph(anim_path)
    assert entry["node_names"] == graph.names, (anim_path, len(entry["node_names"]), len(graph.names))

    def put_clip(key, clip):
        if key not in motion:
            motion[key] = _impulse_clip(graph, clip)

    # 1. Object function overlays (objects.cpp:6737 -> animation_manager.cpp:2196).
    for ov in graph.graph["content"].get("object overlays", ()):
        ref = ov["animation"]
        assert ref["graph index"] == -1 and ref["animation"] >= 0, (anim_path, ov)
        clip = graph.clips[ref["animation"]]
        label = ov["label"]
        fn_name = ov["function"]
        mode = int(ov["function controls"])
        assert mode in (0, 1), (anim_path, label, mode)
        source = _resolve_object_function_source(v, fn_name)
        if source is None:
            continue
        put_clip(label, clip)
        channels.append(
            {
                "phase": "object_overlay",
                "clip": label,
                "function": fn_name,
                "source": source,
                "mode": mode,
            }
        )

    # 2. Vehicle-type animation channels (vehicles.cpp:173).
    kind = info["kind"]
    if kind not in _TYPE_CHANNELS:
        raise ValueError(f"Unsupported vehicle kind for animation channels: {kind!r}")
    for label, source in _TYPE_CHANNELS[kind]:
        clip = _find_mode_overlay(graph, label)
        if clip is not None:
            put_clip(label, clip)
            channels.append({"phase": "vehicle_type", "clip": label, "source": source})

    # 3. Seat acceleration overlays (vehicles.cpp:804-808, 816-826).
    acc_block = v["unit"].get("acceleration") or {}
    acc_range = [float(x) for x in acc_block.get("acceleration range", (0.0, 0.0, 0.0))]
    for axis, label in _ACCEL_OVERLAYS:
        clip = _find_mode_overlay(graph, label)
        if clip is not None:
            put_clip(label, clip)
            channels.append(
                {
                    "phase": "accel_overlay",
                    "clip": label,
                    "source": label,
                    "axis": axis,
                    "range": acc_range[axis] if axis < len(acc_range) else 0.0,
                }
            )

    return {"motion": motion, "channels": channels}


def build_work_pack(out_path=None):
    """Build an independent enriched vehicles.json under work/channels/ without mutating shared packs."""
    out_path = out_path or (ROOT / "channels" / "vehicles.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    vehicles_data = json.loads((ASSETS / "vehicles.json").read_bytes())
    rigs = json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]
    enriched = []
    for cls in vehicles_data["classes"]:
        path = cls["path"]
        v = Tag(BASE / (path + ".vehicle")).parse()
        model = Tag(BASE / (v["unit"]["object"]["model"]["path"] + ".model")).parse()
        updated = dict(cls)
        updated.update(extract(v, rigs[path], model, cls))
        enriched.append(updated)
    result = dict(vehicles_data, classes=enriched)
    compact(out_path, result)
    return out_path, result


if __name__ == "__main__":
    out_path, data = build_work_pack()
    bound = sum(len(c["channels"]) for c in data["classes"])
    print(f"Wrote {out_path} ({len(data['classes'])} classes, {bound} channel bindings)")
    for c in data["classes"]:
        if c["channels"]:
            summary = [(ch["phase"], ch["clip"], ch["source"]) for ch in c["channels"]]
            print(f"  {c['id']:24s} ({c['kind']:13s}): {summary}")
