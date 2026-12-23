"""Extract Halo 3 turret detach metadata directly from local H3EK tags.

Reads unmodified tag fields for static detachable mounts (machinegun_turret,
plasma_cannon, and any future vehicle with seat flag bit 22 / exit_and_detach):
  - unit.seats[].flags (bit 22 = allow detach, bit 24 = exit to ground program)
  - unit.seats[].in-seat string (unit_seat::detach_weapon_string)
  - unit.exit and detach weapon (unit_definition::detached_weapon)
  - unit.exit and detach damage (unit_definition::detachment_damage -> jpt!)
  - model.new damage info instant responses matching custom_response_label
  - ui/hud/hud_messages.multilingual_unicode_string_list localized prompts
"""

import argparse
import json
from pathlib import Path

from blam import BASE, Tag
from extract_messages import read_unic_english, substitute_glyphs

HUD_MESSAGES_UNIC = "ui/hud/hud_messages.multilingual_unicode_string_list"
SEAT_FLAG_ALLOW_DETACH_BIT = 22
SEAT_FLAG_EXIT_TO_GROUND_BIT = 24
RESPONSE_FLAG_KILLS_OBJECT_BIT = 0
RESPONSE_FLAG_DESTROYS_OBJECT_BIT = 7


def _norm_path(ref):
    if not ref or not ref.get("path"):
        return None
    return ref["path"].replace("\\", "/")


def extract_vehicle_detach(vehicle_tag_rel, hud_strings=None):
    """Extract exact detach fields from a .vehicle tag relative to BASE."""
    rel = vehicle_tag_rel.replace("\\", "/")
    if not rel.endswith(".vehicle"):
        rel += ".vehicle"
    vt = Tag(BASE / rel).parse()
    unit = vt["unit"]

    weapon_path = _norm_path(unit.get("exit and detach weapon"))
    damage_path = _norm_path(unit.get("exit and detach damage"))
    weapon_id = Path(weapon_path).name if weapon_path else None

    damage_info = None
    if damage_path:
        dt = Tag(BASE / (damage_path + ".damage_effect")).parse()
        upper = dt.get("damage upper bound", (0.0, 0.0))
        if isinstance(upper, (list, tuple)):
            upper_lo, upper_hi = float(upper[0]), float(upper[1])
        else:
            upper_lo = upper_hi = float(upper)
        damage_info = {
            "path": damage_path,
            "lower": float(dt.get("damage lower bound", 0.0)),
            "upper": [upper_lo, upper_hi],
            "custom_response_label": dt.get("custom response label", ""),
        }

    # Inspect model damage section instant responses for matching custom_response_label.
    model_path = _norm_path(unit["object"].get("model"))
    detach_response = None
    if model_path and damage_info and damage_info["custom_response_label"]:
        mt = Tag(BASE / (model_path + ".model")).parse()
        label = damage_info["custom_response_label"]
        for dinfo in mt.get("new damage info", []):
            body_vitality = float(dinfo.get("body", {}).get("maximum vitality", 0.0))
            for sec in dinfo.get("damage sections", []):
                for resp in sec.get("instant responses", []):
                    if resp.get("custom response label") == label and resp.get("custom response behavior") == 1:
                        rflags = int(resp.get("flags", 0))
                        spec = _norm_path(resp.get("transition effect (specific)"))
                        gen = _norm_path(resp.get("transition effect (generic)"))
                        detach_response = {
                            "body_vitality": body_vitality,
                            "flags": rflags,
                            "kills_object": bool(rflags & (1 << RESPONSE_FLAG_KILLS_OBJECT_BIT)),
                            "destroys_object": bool(rflags & (1 << RESPONSE_FLAG_DESTROYS_OBJECT_BIT)),
                            "custom_response_behavior": int(resp.get("custom response behavior", 0)),
                            "specific_effect": spec,
                            "generic_effect": gen,
                        }
                        break

    if hud_strings is None:
        hud_strings = read_unic_english(HUD_MESSAGES_UNIC)

    seats = []
    for idx, s in enumerate(unit.get("seats", [])):
        flags = int(s.get("flags", 0))
        allow_detach = bool(flags & (1 << SEAT_FLAG_ALLOW_DETACH_BIT))
        exit_to_ground = bool(flags & (1 << SEAT_FLAG_EXIT_TO_GROUND_BIT))
        prompt_id = s.get("in-seat string", "") or ""
        raw_prompt = hud_strings.get(prompt_id, "") if prompt_id else ""
        prompt_text = substitute_glyphs(raw_prompt) if raw_prompt else ""
        seats.append(
            {
                "seat_index": idx,
                "label": s.get("label", ""),
                "flags": flags,
                "allow_detach": allow_detach,
                "exit_to_ground": exit_to_ground,
                "detach_prompt_id": prompt_id,
                "detach_prompt_raw": raw_prompt,
                "detach_prompt": prompt_text,
            }
        )

    any_detach = any(s["allow_detach"] for s in seats) or bool(weapon_id) or bool(damage_info)
    if not any_detach:
        return None

    return {
        "weapon": weapon_id,
        "weapon_path": weapon_path,
        "damage": damage_info,
        "response": detach_response,
        "seats": seats,
    }


def extract_detach_prompts(hud_strings=None):
    """Return {vehicle_id: {prompt_id, text}} for all detachable multiplayer turrets."""
    if hud_strings is None:
        hud_strings = read_unic_english(HUD_MESSAGES_UNIC)
    out = {}
    for vid, rel in (
        ("machinegun_turret", "objects/weapons/turret/machinegun_turret/machinegun_turret.vehicle"),
        ("plasma_cannon", "objects/weapons/turret/plasma_cannon/plasma_cannon.vehicle"),
    ):
        info = extract_vehicle_detach(rel, hud_strings)
        if info and info["seats"] and info["seats"][0]["detach_prompt"]:
            s0 = info["seats"][0]
            out[vid] = {
                "prompt_id": s0["detach_prompt_id"],
                "text": s0["detach_prompt"],
                "raw": s0["detach_prompt_raw"],
            }
    return out


def pack(out):
    """Patch sandbox_data.json dict in-place (mirrors tools/seat_actions.py::pack)."""
    hud_strings = read_unic_english(HUD_MESSAGES_UNIC)
    for v in out.get("vehicle_defs", []):
        info = extract_vehicle_detach(v["path"], hud_strings)
        if info is not None:
            s0 = info["seats"][0] if info["seats"] else {}
            dmg = info["damage"] or {}
            v["detach"] = {
                "weapon": info["weapon"] or "",
                "damage": float(dmg.get("lower", 0.0)),
                "custom_response_label": dmg.get("custom_response_label", ""),
                "kills_object": bool((info["response"] or {}).get("kills_object", False)),
                "prompt_id": s0.get("detach_prompt_id", ""),
                "prompt": s0.get("detach_prompt", ""),
            }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dump", type=Path, help="Write extracted tag dump JSON to path")
    args = parser.parse_args()

    hud_strings = read_unic_english(HUD_MESSAGES_UNIC)
    vehicles = {}
    for vid, rel in (
        ("machinegun_turret", "objects/weapons/turret/machinegun_turret/machinegun_turret.vehicle"),
        ("plasma_cannon", "objects/weapons/turret/plasma_cannon/plasma_cannon.vehicle"),
        ("missile_pod", "objects/weapons/turret/missile_pod/missile_pod.vehicle"),
        ("warthog", "objects/vehicles/warthog/warthog.vehicle"),
        ("shade", "objects/vehicles/shade/shade.vehicle"),
    ):
        vehicles[vid] = extract_vehicle_detach(rel, hud_strings)

    payload = {
        "vehicles": vehicles,
        "prompts": extract_detach_prompts(hud_strings),
    }
    text = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.dump:
        args.dump.parent.mkdir(parents=True, exist_ok=True)
        args.dump.write_text(text + "\n", encoding="utf8")
    else:
        print(text)


if __name__ == "__main__":
    main()
