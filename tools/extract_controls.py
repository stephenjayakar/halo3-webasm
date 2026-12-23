"""Read the supplied Xbox layouts and compiled player control settings."""
import json
import mmap
import struct

from blam import BASE, Tag
from extract_widgets import decode_rgba
from PIL import Image
from stage import ASSETS, MCC, atomic_output

PANES = "ui/halox/start_menu/panes/settings_controls"


def tag(path):
    return Tag(BASE / path).parse()


def strings(folder):
    data = tag(folder + "/strings.multilingual_unicode_string_list")
    raw = data["string data utf8"]
    return {r["string id"]: raw[r["english offset"]:].split(b"\0", 1)[0].decode("utf8")
            for r in data["string references"] if r["english offset"] >= 0}


def layouts(kind):
    data = tag(f"{PANES}/spinner_{kind}_layout.gui_datasource_definition")
    ids = {}
    for item in data["elements"]:
        index = next(n["value"] for n in item["integer nuggets"] if n["name"] == "value")
        ids[index] = next(n["value"] for n in item["string id nuggets"] if n["name"] == "name")
    return [ids[i] for i in range(len(ids))]


def processed(control):
    # game/player_control_constants.h. Tag-tool defaults for the last two
    # fields are absent on disk in globals.globals. Check both playable maps.
    fields = ["look default pitch rate", "look default yaw rate", "look peg threshold [0,1]",
              "look yaw acceleration time", "look yaw acceleration scale", "look pitch acceleration time",
              "look pitch acceleration scale", "look autolevelling scale"]
    rates = struct.pack("<8f", *(control[key] for key in fields))
    pairs = []
    for level in ("guardian", "riverworld"):
        with (
            (MCC / "halo3/maps" / f"{level}.map").open("rb") as file,
            mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as cache,
        ):
            loc = cache.find(rates)
            assert loc >= 0 and cache.find(rates, loc + 1) < 0, level
            pairs.append(struct.unpack_from("<2f", cache, loc + 0x40))
    assert pairs[0] == pairs[1]
    return pairs[0]


def pack():
    panes = tag(PANES + "_button/start_menu_settings_controls_button.gui_screen_widget_definition")
    labels = strings(PANES + "_button")
    stick_labels = strings(PANES + "_thumbstick")
    ui = strings(PANES)
    groups = {g["name"]: g for g in panes["groups"]}
    base = [e for e in groups["button_layout_standard"]["text items"]
            if not e["name"].endswith("_description")]
    schemes = []
    for key in layouts("button"):
        rows = [e for e in groups[key]["text items"] if not e["name"].endswith("_description")]
        # The three middle layouts have unnamed text widgets in template order.
        by_key = {x["name"] or base[i]["name"]: x["value identifier"] for i, x in enumerate(rows)}
        actions = {x["name"]: by_key[x["name"]] for x in base}
        schemes.append({"name": labels[key], "id": key, "actions": actions})
    assert len(schemes) == 6
    return {"layouts": schemes, "labels": {v: labels[v] for s in schemes for v in s["actions"].values()},
            "sticks": [stick_labels[k] for k in layouts("joystick")],
            "sensitivity": [ui[str(i)] for i in range(10)]}


if __name__ == "__main__":
    config = pack()
    with atomic_output(ASSETS / "controls.json") as dest:
        dest.write_text(json.dumps(config, ensure_ascii=False, separators=(",", ":")), encoding="utf8")
    with atomic_output(ASSETS / "controller.png") as dest:
        Image.fromarray(decode_rgba(PANES + "_button/buttons_ui")).save(dest, format="PNG", optimize=True)
    hold, threshold = processed(tag("globals/globals.globals")["player control"][0])
    print(f"{len(config['layouts'])} layouts, {len(config['sticks'])} stick presets, hold {hold:g}s, zoom {threshold:g}")
