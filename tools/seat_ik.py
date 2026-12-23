"""Extract Halo 3 seated mode IK, weapon IK, playback flags and marker data."""

import json

import numpy as np
from animation_graph import Graph
from blam import BASE, Tag, compact
from catalog import WEAPONS
from extract_animations import GRAPH, marker, product, rotate
from extract_models import BONES
from stage import ASSETS

SPARTAN_IK_MARKERS = ("left_hand", "right_hand", "left_foot", "right_foot")
DISABLE_VEHICLE_IK_BIT = 1 << 2  # animations/animation_playback_flags.h _animation_playback_complete_bit
DISABLE_WEAPON_IK_BIT = 1 << 3  # _animation_playback_disable_weapon_ik_bit
FORCE_WEAPON_IK_ON_BIT = 1 << 7  # _animation_playback_force_weapon_ik_on_bit


def _round_vec(vec):
    return [round(float(v), 6) for v in vec]


def _resolve_marker_in_model(model, group):
    # render_models.cpp::render_model_get_markers_by_group_index against default node chain.
    local = marker(group)
    node = int(local["node"])
    pos = np.array(local["pos"], dtype=np.float64)
    quat = np.array(local["quat"], dtype=np.float64)
    while node >= 0:
        n = model["nodes"][node]
        q = np.array(n["default rotation"], dtype=np.float64)
        pos = rotate(q, pos) + np.array(n["default translation"], dtype=np.float64)
        quat = product(q, quat)
        node = int(n["parent node"])
    norm = float(np.linalg.norm(quat)) or 1.0
    quat = quat / norm
    return {
        "node": int(local["node"]),
        "pos": _round_vec(pos),
        "quat": _round_vec(quat),
    }


def _spartan_node_topology(render_nodes, count):
    # Match models/models.cpp::model_adjust_node_matrices_children_recursive
    # while clipping children outside the 21-bone runtime skin (fingers >= 21).
    children = [[] for _ in range(count)]
    for i in range(count):
        parent = int(render_nodes[i]["parent node"])
        if 0 <= parent < count:
            children[parent].append(i)
    first_child = [-1] * count
    next_sibling = [-1] * count
    for parent_idx, kids in enumerate(children):
        if kids:
            first_child[parent_idx] = kids[0]
            for j in range(len(kids) - 1):
                next_sibling[kids[j]] = kids[j + 1]
    nodes = []
    for i in range(count):
        n = render_nodes[i]
        nodes.append(
            {
                "index": i,
                "name": n["name"],
                "parent": int(n["parent node"]),
                "first_child": first_child[i],
                "next_sibling": next_sibling[i],
            }
        )
    return nodes


def build():
    seats_meta = json.loads((ASSETS / "seats.json").read_bytes())
    vmodels = json.loads((ASSETS / "vehicle_models.json").read_bytes())["models"]
    models = json.loads((ASSETS / "models_manifest.json").read_bytes())["models"]

    g = Graph(GRAPH)
    spartan_source = models["mp_masterchief"]["source"]
    render = Tag(BASE / spartan_source).parse()
    assert g.names == [n["name"] for n in render["nodes"]]
    assert g.parents == [n["parent node"] for n in render["nodes"]]

    spartan_nodes = _spartan_node_topology(render["nodes"], BONES)
    spartan_markers = {}
    for mg in render["marker groups"]:
        if mg["name"] in SPARTAN_IK_MARKERS:
            m = marker(mg)
            spartan_markers[mg["name"]] = {
                "node": int(m["node"]),
                "pos": _round_vec(m["pos"]),
                "quat": _round_vec(m["quat"]),
            }
    assert set(spartan_markers) == set(SPARTAN_IK_MARKERS)

    seat_labels = set(seats_meta["modes"].keys())
    modes_by_label = {m["label"]: m for m in g.graph["content"]["modes"]}

    mode_ik = {}
    weapon_ik = {}
    referenced_weapon_markers = set()

    for lbl in sorted(seat_labels | {"any"}):
        m = modes_by_label.get(lbl)
        if not m:
            continue
        pts = [
            {
                "marker": pt["marker"],
                "attach_to_marker": pt["attach to marker"],
            }
            for pt in m.get("mode ik", [])
            if pt.get("marker") and pt.get("attach to marker")
        ]
        if pts:
            mode_ik[lbl] = pts
        wc_map = {}
        for wc in m.get("weapon class", []):
            wpts = [
                {
                    "marker": pt["marker"],
                    "attach_to_marker": pt["attach to marker"],
                }
                for pt in wc.get("weapon ik", [])
                if pt.get("marker") and pt.get("attach to marker")
            ]
            if wpts:
                wc_map[wc["label"]] = wpts
                for pt in wpts:
                    referenced_weapon_markers.add(pt["attach_to_marker"])
        if wc_map:
            weapon_ik[lbl] = wc_map

    clips_by_name = {c["name"]: c for c in g.clips}
    clip_flags = {}
    for cname in sorted(seats_meta["clips"].keys()):
        clip = clips_by_name[cname]
        clip_flags[cname] = int(clip["playback flags"])
    # Also export every clip in the graph that sets vehicle-IK-disable bit 2 so
    # tests can exercise non-effects directly from the real animation graph.
    for clip in g.clips:
        pf = int(clip["playback flags"])
        if pf & DISABLE_VEHICLE_IK_BIT:
            clip_flags[clip["name"]] = pf

    weapon_markers = {}
    for wid in WEAPONS:
        wmodel = Tag(BASE / models["world_" + wid]["source"]).parse()
        groups = {mg["name"]: mg for mg in wmodel["marker groups"]}
        entry = {}
        for mk in sorted(referenced_weapon_markers):
            if mk in groups and groups[mk]["markers"]:
                entry[mk] = _resolve_marker_in_model(wmodel, groups[mk])
        weapon_markers[wid] = entry

    seat_audit = {}
    valid_seat_count = 0
    ik_seat_count = 0
    resolved_points = 0
    missing_points = 0
    for vid, vrow in sorted(seats_meta["vehicles"].items()):
        audited = []
        for s in vrow["seats"]:
            if not s.get("player_valid"):
                continue
            valid_seat_count += 1
            lbl = s["label"]
            comp_model = vmodels[s["component_path"]]
            pts = mode_ik.get(lbl, []) + mode_ik.get("any", [])
            if pts:
                ik_seat_count += 1
            pt_rows = []
            for pt in pts:
                att = pt["attach_to_marker"]
                in_comp = att in comp_model["markers"] and len(comp_model["markers"][att]) > 0
                if in_comp:
                    resolved_points += 1
                    node_idx = int(comp_model["markers"][att][0]["node"])
                    node_name = comp_model["node_names"][node_idx] if node_idx >= 0 else None
                else:
                    missing_points += 1
                    node_idx = -1
                    node_name = None
                pt_rows.append(
                    {
                        "marker": pt["marker"],
                        "attach_to_marker": att,
                        "resolved": in_comp,
                        "target_node": node_idx,
                        "target_node_name": node_name,
                    }
                )
            audited.append(
                {
                    "seat_index": int(s["index"]),
                    "label": lbl,
                    "component": int(s["component"]),
                    "component_path": s["component_path"],
                    "seat_node": int(s["node"]),
                    "seat_node_name": s["node_name"],
                    "points": pt_rows,
                }
            )
        seat_audit[vid] = audited

    assert valid_seat_count == 48, f"expected 48 player-valid seats, got {valid_seat_count}"

    out = {
        "schema_version": 1,
        "source": str(GRAPH.relative_to(BASE)),
        "render_model": spartan_source,
        "bone_count": BONES,
        "playback_flags": {
            "disable_vehicle_ik": DISABLE_VEHICLE_IK_BIT,
            "disable_weapon_ik": DISABLE_WEAPON_IK_BIT,
            "force_weapon_ik_on": FORCE_WEAPON_IK_ON_BIT,
        },
        "nodes": spartan_nodes,
        "markers": spartan_markers,
        "mode_ik": mode_ik,
        "weapon_ik": weapon_ik,
        "clip_flags": clip_flags,
        "weapon_markers": weapon_markers,
        "seat_audit": seat_audit,
        "summary": {
            "player_valid_seats": valid_seat_count,
            "seats_with_mode_ik": ik_seat_count,
            "seats_without_mode_ik": valid_seat_count - ik_seat_count,
            "resolved_mode_ik_points": resolved_points,
            "missing_mode_ik_points": missing_points,
        },
    }
    compact(ASSETS / "seat_ik.json", out)
    print(
        f"seat_ik.json: {valid_seat_count} player-valid seats "
        f"({ik_seat_count} with mode_ik, {valid_seat_count - ik_seat_count} without), "
        f"{resolved_points} resolved / {missing_points} missing markers, "
        f"{len(clip_flags)} clip flag entries, {len(weapon_markers)} weapons"
    )


if __name__ == "__main__":
    build()
