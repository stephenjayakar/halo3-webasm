"""Audit Halo 3 weapon pickup, swap, put-away, ready, and dual-wield parameters
against supplied MCC maps and H3EK tags.
"""

from __future__ import annotations

import json
import mmap
import pathlib
import struct
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

from animation_graph import Graph
from blam import BASE, Tag
from catalog import WEAPONS
from stage import ASSETS, MCC

OUT_PATH = ROOT / "work" / "pickup_swap" / "authored_audit.json"

WEAPON_CLASS_MAP = {
    "assault_rifle": ("rifle", "any"),
    "automag": ("pistol", "any"),
    "battle_rifle": ("rifle", "any"),
    "beam_rifle": ("rifle", "any"),
    "brute_shot": ("support", "any"),
    "covenant_carbine": ("rifle", "any"),
    "energy_blade": ("sword", "any"),
    "excavator": ("pistol", "any"),
    "flak_cannon": ("missile", "any"),
    "flamethrower": ("turret", "ftt"),
    "golf_club": ("hammer", "any"),
    "gravity_hammer": ("hammer", "any"),
    "machinegun_turret": ("turret", "any"),
    "magnum": ("pistol", "any"),
    "missile_pod": ("turret", "mp"),
    "needler": ("pistol", "any"),
    "plasma_cannon": ("turret", "pgt"),
    "plasma_pistol": ("pistol", "any"),
    "plasma_rifle": ("rifle", "pr"),
    "plasma_rifle_red": ("rifle", "pr"),
    "rocket_launcher": ("missile", "any"),
    "sentinel_gun": ("support", "any"),
    "shotgun": ("rifle", "any"),
    "smg": ("rifle", "smg"),
    "smg_silenced": ("rifle", "smg"),
    "sniper_rifle": ("rifle", "any"),
    "spartan_laser": ("missile", "any"),
    "spike_rifle": ("pistol", "any"),
}


def mode1_ticks(frame_count: int, kf4: int) -> int:
    if frame_count <= 0:
        return 0
    dur = min(frame_count, kf4) if kf4 != -1 else frame_count
    if dur <= 0:
        return 0
    return max(1, int(dur + 0.5))


def read_mcc_player_control(h3ek_pc: dict) -> dict[str, dict]:
    fields = [
        "look default pitch rate",
        "look default yaw rate",
        "look peg threshold [0,1]",
        "look yaw acceleration time",
        "look yaw acceleration scale",
        "look pitch acceleration time",
        "look pitch acceleration scale",
        "look autolevelling scale",
    ]
    needle = struct.pack("<8f", *(h3ek_pc[k] for k in fields))
    out: dict[str, dict] = {}
    for level in ("guardian", "riverworld"):
        map_path = MCC / "halo3" / "maps" / f"{level}.map"
        with (
            map_path.open("rb") as f,
            mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm,
        ):
            loc = mm.find(needle)
            if loc < 0 or mm.find(needle, loc + 1) >= 0:
                raise RuntimeError(f"Unique player_control_constants block not found in {map_path}")
            hold_s, zoom_thresh = struct.unpack_from("<2f", mm, loc + 0x40)
            out[level] = {
                "minimum_hold_time_s": hold_s,
                "minimum_hold_msec": int(hold_s * 1000.0),
                "pegged_zoom_suppression_threshold": zoom_thresh,
            }
    return out


def lookup_3p(graph: Graph, mode: str, wcls: str, wtype: str, action: str) -> dict | None:
    for key in (
        (mode, wcls, wtype, action),
        (mode, wcls, "any", action),
    ):
        clip = graph.aliases.get(key)
        if clip is not None:
            kf4 = next((e["frame"] for e in clip.get("frame events", []) if e.get("type") == 4), -1)
            return {
                "clip": clip["name"],
                "frames": int(clip["frame count"]),
                "kf4": int(kf4),
            }
    return None


def audit() -> dict:
    g_tag = Tag(BASE / "globals/globals.globals").parse()
    h3ek_pc = g_tag["player control"][0]
    mcc_pc = read_mcc_player_control(h3ek_pc)

    sb = json.loads((ASSETS / "sandbox.json").read_text(encoding="utf-8"))
    fp = json.loads((ASSETS / "fp_anims.json").read_text(encoding="utf-8"))
    sp_graph = Graph(BASE / "objects/characters/masterchief/masterchief.model_animation_graph")

    weapon_paths = {p.stem: p for p in BASE.rglob("*.weapon")}

    weapons_out: dict[str, dict] = {}
    for wid in sorted(WEAPONS):
        tag_path = weapon_paths[wid]
        wtag = Tag(tag_path).parse()
        w_sb = sb["weapons"][wid]
        flags = int(wtag.get("flags", 0))
        assert flags == int(w_sb.get("flags", 0)), f"flags mismatch for {wid}"

        fp_graph_name = fp["weapons"].get(wid)
        fp_clips = fp["graphs"][fp_graph_name]["clips"] if fp_graph_name else {}

        def fp_info(clip_name: str, clips: dict = fp_clips) -> dict | None:
            c = clips.get(clip_name)
            if not c:
                return None
            frames = int(c["frames"])
            kf4 = next((int(k["frame"]) for k in c.get("keyframes", []) if k.get("type") == 4), -1)
            return {
                "frames": frames,
                "kf4": kf4,
                "mode1_ticks": mode1_ticks(frames, kf4),
            }

        wcls, wtype = WEAPON_CLASS_MAP[wid]
        dual_wieldable = bool((flags >> 22) & 1)
        tp_put_away = lookup_3p(sp_graph, "combat", wcls, wtype, "put_away")
        tp_ready = lookup_3p(sp_graph, "combat", wcls, wtype, "ready")
        tp_dual_pa = lookup_3p(sp_graph, "combat", "dual", "any", "put_away") if dual_wieldable else None
        tp_dual_pa_l = lookup_3p(sp_graph, "combat", "dual", "any", "put_away_left") if dual_wieldable else None
        tp_dual_rd = lookup_3p(sp_graph, "combat", "dual", "any", "ready") if dual_wieldable else None
        tp_dual_rd_l = lookup_3p(sp_graph, "combat", "dual", "any", "ready_left") if dual_wieldable else None

        weapons_out[wid] = {
            "flags": flags,
            "must_be_readied": bool((flags >> 3) & 1),
            "does_not_count_inventory": bool((flags >> 4) & 1),
            "support_weapon": bool((flags >> 13) & 1),
            "can_be_dual_wielded": dual_wieldable,
            "can_only_be_dual_wielded": bool((flags >> 23) & 1),
            "turn_on_time_s": float(wtag.get("turn on time", 0.0)),
            "ready_time_s": float(wtag.get("ready time", 0.0)),
            "ready_for_use_time_s": float(wtag.get("weapon ready-for-use time", 0.0)),
            "fp": {
                "ready": fp_info("ready"),
                "ready_right": fp_info("ready_right"),
                "ready_left": fp_info("ready_left"),
                "put_away": fp_info("put_away"),
                "put_away_right": fp_info("put_away_right"),
                "put_away_left": fp_info("put_away_left"),
            },
            "tp": {
                "put_away": tp_put_away,
                "ready": tp_ready,
                "dual_put_away": tp_dual_pa,
                "dual_put_away_left": tp_dual_pa_l,
                "dual_ready": tp_dual_rd,
                "dual_ready_left": tp_dual_rd_l,
            },
        }

    report = {
        "h3ek_raw_minimum_hold_time_s": float(h3ek_pc.get("minimum action hold time", 0.0)),
        "sandbox_minimum_hold_time_s": float(sb["globals"]["player control"][0]["minimum action hold time"]),
        "mcc_maps": mcc_pc,
        "weapons": weapons_out,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(report, indent=2, sort_keys=True), encoding="utf-8")
    return report


if __name__ == "__main__":
    rep = audit()
    g_hold = rep["mcc_maps"]["guardian"]["minimum_hold_time_s"]
    r_hold = rep["mcc_maps"]["riverworld"]["minimum_hold_time_s"]
    assert abs(g_hold - 0.1) < 1e-6 and abs(r_hold - 0.1) < 1e-6
    assert abs(rep["sandbox_minimum_hold_time_s"] - g_hold) < 1e-6
    print(
        f"Audited {len(rep['weapons'])} weapons | MCC minimum_hold_time={g_hold:.3f}s "
        f"(100ms) | H3EK raw={rep['h3ek_raw_minimum_hold_time_s']:.3f}s -> {OUT_PATH}"
    )
