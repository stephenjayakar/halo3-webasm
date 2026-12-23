"""Compact motor task tables for the WebAssembly host of the supplied seat animations."""
import json
import struct
import zlib

import numpy as np
import vehicle_entry
from extract_boarding import mat4_from_pq
from stage import ASSETS

STANCES = ("rifle", "pistol", "dual", "sword", "hammer", "missile", "support", "turret")


def pack(out):
    # actions.cpp, motor_animation.cpp and unit_animation.cpp consume the same
    # graph frames as the renderer. Keep one quantized copy of the root motion
    # per unique action, not a second copy of the 21-bone animation.
    b = json.loads((ASSETS / "boarding.json").read_bytes())
    audio = json.loads((ASSETS / "seat_audio/manifest.json").read_bytes())
    raw = zlib.decompress((ASSETS / "boarding.bin").read_bytes())
    assert raw[:4] == b"H3A2" and b["fps"] == 30
    ids = b["engine"]["string_ids"]
    paths, indices = [], {}

    def channel(key):
        if key in indices:
            return indices[key]
        c = b["clips"][key]
        roots = np.array([struct.unpack_from("<3f", raw, c["offset"] + i * b["frame_bytes"])
                          for i in range(c["frames"])])
        assert np.max(np.abs(roots[-1] - c["root_end"]["pos"])) < 1e-5
        if c.get("movement"):
            motion = c["movement"]
            assert motion["frame_info_type"] == 1
            roots[:, :2] += np.cumsum(motion["deltas"], axis=0)
        roots = np.rint(roots * 10000)
        assert np.max(np.abs(roots)) < 32768
        index = len(paths)
        indices[key] = index
        # Keep asset records separate from the action's primary keyframe.
        # check_animation_frame_range_for_events evaluates the reference flags
        # and the time range, including frame zero and the final detach frame.
        events = []
        for event in c["sound_events"]:
            if event["sound"]:
                tag = event["sound"].replace(chr(92), "/").lower()
                events.append([event["frame"], event["reference_flags"], False,
                               [audio["keys_by_tag"][tag]], []])
        for event in c["effect_events"]:
            if event["effect"]:
                source = event["effect"] + ".effect"
                cues = audio["effects"][source.replace(chr(92), "/").lower()]["keys"]
                impacts = [part["type"] for row in out["tags"][source]["events"]
                           for part in row["parts"] if part["type"].endswith(".damage_effect")]
                events.append([event["frame"], event["reference_flags"], True, cues, impacts])
        assert len(events) <= 32
        emitted = sorted([event[0], cue] for event in events for cue in event[3])
        assert emitted == sorted(audio["clip_cues"].get(key, [])), key
        paths.append({"name": key, "events": events, "playback": c["playback_flags"],
                          "key": (c["primary_keyframe"] or {}).get("frame", -1),
                          "roots": roots.astype(int).tolist(), "forward": c["root_pill_end"]["forward"]})
        return index

    def mode(s):
        if not s.get("mode") or s.get("marker_missing"):
            return None
        table = b["modes"][s["mode"]]["weapon_classes"]
        actions = []
        # Preserve the exact animation graph fallback order used by boarding.js.
        for wc in ["any", *STANCES]:
            wt_map = table.get(wc)
            if not wt_map:
                continue
            lookup = dict(wt_map.get("any", {}).get("actions", {}))
            lookup.update(wt_map.get(s.get("weapon_type"), {}).get("actions", {}))
            for name, key in lookup.items():
                if name in ids:
                    actions.append([ids[name], -1 if wc == "any" else STANCES.index(wc), channel(key)])
        assert any(a[0] == ids["enter"] for a in actions), s["label"]
        marker = s["boarding_grenade_marker"]
        xf = mat4_from_pq(s["pos"], s["quat"])
        return {"label": s["label"], "flags": s["flags"], "pos": s["pos"],
                    "axes": xf[:3, :3].T.round(7).tolist(), "actions": actions,
                    "target": s.get("target_ride_seat_index"), "prompt": s["enter_seat_string"],
                    "grenade": marker["pos"] if marker and marker["present"] else None}

    camera = out["globals"]["camera"][0]
    for v in out["vehicle_defs"]:
        rows = b["vehicles"][v["id"]]
        v["entry"] = vehicle_entry.extract(v, b)
        v["seating"] = {
            "ride": [mode(s) for s in rows["ride_seats"]],
            "board": [mode(s) for s in rows["boarding_seats"]],
        }
        assert all((r is not None) == s["player_valid"]
                   for r, s in zip(v["seating"]["ride"], rows["ride_seats"], strict=True))
    out["seat_clips"] = {"paths": paths, "pelvis_z": b["bind_root"]["pos"][2],
                             "transition": [camera[k + " vehicle transition time"] for k in ("enter", "exit")]}
    print(len(paths), "unique seat motor paths", sum(len(p["roots"]) for p in paths), "root samples")
