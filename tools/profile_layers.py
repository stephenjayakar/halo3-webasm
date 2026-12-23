"""Pack the local profile tint masks and the two channels of the emblem picker."""

import numpy as np
from blam import BASE, Tag
from extract_menus import decode_unic_strings
from PIL import Image
from stage import ASSETS, atomic_output

# Maintain player choices already saved by the eight-colour browser profile.
_INITIAL = (3, 18, 12, 9, 19, 24, 15, 0)
FFA_PROFILE_INDICES = _INITIAL + tuple(i for i in range(30) if i not in _INITIAL)


def read(path):
    return Tag(BASE / path).parse()


def names(pane, datasource, prefix):
    folder = "ui/halox/start_menu/panes/settings_appearance_" + pane + "/"
    rows = read(folder + datasource + ".gui_datasource_definition")["elements"]
    buttons = {row["integer nuggets"][0]["value"]: row["string id nuggets"][0]["value"] for row in rows}
    text = decode_unic_strings(folder + "strings.multilingual_unicode_string_list", buttons.values())
    assert all(value.startswith(prefix + "_") for value in buttons.values())
    return [text[buttons[i]] for i in range(len(rows))]


def shader_inputs(name):
    shader = read("objects/characters/masterchief/shaders/" + name)["render_method"]
    return {param["parameter name"]: param["bitmap"]["path"] for param in shader["parameters"] if param["bitmap"]}


def layer(ref):
    bitmap = read(ref + ".bitmap")
    info = bitmap["bitmaps"][0]
    bc = {14: 1, 16: 3}[info["format"]]
    data = bitmap["processed pixel data"][info["pixels offset"]:]
    img = Image.frombytes("RGBA", (info["width"], info["height"]), data, "bcn", (bc,))
    # These are independent data channels. Alpha here controls a shader
    # parameter, so a premultiplied-alpha image resize would erase RGB.
    return Image.merge("RGBA", [ch.resize((256, 256), Image.Resampling.BOX) for ch in img.split()])


def build_profile():
    # c_player_profile.cpp, objects/emblems.cpp. Player masks use linear
    # data. Keep the sampled channels intact until the renderer applies tints.
    profile = read("globals/globals.globals")["profile colors"]
    colors = names("colors", "colors", "color")
    labels = [f"color_{kind}{i}" for kind in ("armor", "emblem") for i in range(1, 4)]
    strings = decode_unic_strings(
        "ui/halox/start_menu/panes/settings_appearance_colors/strings.multilingual_unicode_string_list", labels)
    icons = names("emblem", "foreground_emblems", "foreground")
    backgrounds = names("emblem", "background_emblems", "background")
    emblems = shader_inputs("mc_emblem.shader_decal")
    assert emblems["tex0_sampler"] == emblems["tex1_sampler"]
    bitmap = read(emblems["tex0_sampler"] + ".bitmap")
    assert len(icons) == len(bitmap["bitmaps"]) == 80 and len(backgrounds) == 48
    assert len(profile) == len(colors) == len(FFA_PROFILE_INDICES)
    atlas = Image.new("RGB", (1024, 576))
    for i, info in enumerate(bitmap["bitmaps"]):
        # A4R4G4B4, foreground in R and G, background in B. The first
        # background is blank. All 80 foregrounds share the same UVs.
        assert (info["width"], info["height"], info["format"]) == (128, 128, 9)
        words = np.frombuffer(bitmap["processed pixel data"], dtype="<u2", count=128**2, offset=info["pixels offset"])
        rgb = np.stack([((words >> shift) & 15) * 17 for shift in (8, 4, 0)], axis=1).astype("u1")
        assert np.all(words >> 12 == 15)
        assert rgb[:, :2].any()
        assert rgb[:, 2].any() == (0 < i < len(backgrounds))
        tile = Image.fromarray(rgb.reshape(128, 128, 3)).resize((64, 64), Image.Resampling.BOX)
        atlas.paste(tile, (i % 16 * 64, i // 16 * 64))
    # Local .shader change_color_map. The .shader_decal has a constant
    # detail colour in B and uses its own alpha for actual coverage.
    detail = layer(shader_inputs("mp_personal_decals.shader_decal")["change_color_map"])
    assert detail.getextrema()[:3] == ((0, 0), (0, 0), (255, 255))
    for index, shader in enumerate(("mp_masterchief.shader", "efp_mp_arms_metal.shader")):
        inputs = shader_inputs(shader)
        cc = layer(inputs["change_color_map"]).convert("RGB")
        if index == 0:
            assert cc.getchannel("B").getextrema() == (0, 0)
            cc = Image.merge("RGB", (cc.getchannel("R"), cc.getchannel("G"), detail.getchannel("A")))
        atlas.paste(cc, (index * 512, 320))
        atlas.paste(layer(inputs["base_map"]).convert("RGB"), (index * 512 + 256, 320))

    with atomic_output(ASSETS / "profile.png") as tmp:
        atlas.save(tmp, format="PNG", optimize=True)
    return {
        "colors": [{"index": i, "name": colors[i], "linear": profile[i]["color"]} for i in FFA_PROFILE_INDICES],
        "labels": [strings[key] for key in labels],
        "icons": icons, "backgrounds": backgrounds,
        # The stock player profile initializes armor to index 13. Emblem
        # colors and flags come from the same initializer.
        "defaults": [FFA_PROFILE_INDICES.index(i) for i in (13, 13, 13, 27, 10, 2)],
    }
