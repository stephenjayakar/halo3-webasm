"""Read the local HUD, menu, map, physics and sound dependencies."""
from pathlib import Path

from stage import extract, members

# The reflection samplers are not base textures. Material lookup textures
# and default inputs are separate resources in the renderer.
MATERIAL_INPUTS = {
    "shaders/implicit_hill_hlsl.hlsl_include",
    "shaders/warp_fx.hlsl_include",
    "shaders/shader_options/illum_detail.render_method_option",
    "shaders/shader_options/overlay_additive_detail.render_method_option",
    "shaders/shader_options/warp_from_texture.render_method_option",
    "objects/multi/bitmaps/koth_shield_bump.bitmap",
    "objects/multi/bitmaps/koth_shield_detail.bitmap",
    "objects/multi/bitmaps/koth_shield_lines.bitmap",
    "objects/multi/bitmaps/koth_shield_mask.bitmap",
    "shaders/overlays_fx.hlsl_include",
    "shaders/halogram_fx.hlsl_include",
    "shaders/self_illumination_halogram_fx.hlsl_include",
    "shaders/halogram.render_method_definition",
    "shaders/shader_options/edge_fade_simple.render_method_option",
    "shaders/shader_options/illum_simple.render_method_option",
    "shaders/default_bitmaps/bitmaps/gray_50_percent.bitmap",
    "objects/powerups/active_camouflage/bitmaps/powerup_noise_1.bitmap",
    "objects/powerups/active_camouflage/bitmaps/powerup_noise_2.bitmap",
    "globals/rasterizer_globals.rasterizer_globals",
    "shaders/default_bitmaps/bitmaps/auto_exposure_weight.bitmap",
    "rasterizer/cc0236.bitmap", "rasterizer/dd0236.bitmap", "rasterizer/c78d78.bitmap",
    "objects/bitmaps/reflection_maps/mirror_surface.bitmap",
    "objects/bitmaps/reflection_maps/dark_gray.bitmap",
    "objects/bitmaps/reflection_maps/chrome_reflections.bitmap",
    "levels/solo/030_outskirts/e3/sky/ark/bitmaps/ark_sky_cubemap.bitmap",
    "shaders/shader.render_method_definition",
    "shaders/shader_options/material_cook_torrance_option.render_method_option",
    "shaders/shader_options/material_two_lobe_phong_option.render_method_option",
    "shaders/shader_options/illum_plasma.render_method_option",
    "levels/multi/snowbound/bitmaps/airlock_field.bitmap",
    "levels/multi/snowbound/bitmaps/airlock_field2.bitmap",
    "objects/characters/jackal/bitmaps/shield_noise.bitmap",
    "objects/equipment/bitmaps/bubble_shield_pulsea.bitmap",
    "objects/equipment/bitmaps/bubble_shield_pulseb.bitmap",
    "objects/levels/multi/salvation/bitmaps/plasma_large_red_mask.bitmap",
    "objects/levels/multi/salvation/bitmaps/plasma_noise_vert.bitmap",
    "objects/weapons/melee/energy_blade/bitmaps/blade_shield_offset.bitmap",
    "objects/weapons/rifle/plasma_rifle/bitmaps/plasma_current_noise_a.bitmap",
    "shaders/default_bitmaps/bitmaps/clouds_a.bitmap",
}


def material_inputs(files):
    paths = [p for p in files if Path(p).as_posix().removeprefix("tags/") in MATERIAL_INPUTS]
    assert len(paths) == len(MATERIAL_INPUTS)
    extract(paths, "material_inputs")


def wanted(path):
    p = Path(path)
    k = p.as_posix().removeprefix("tags/")
    if k.startswith("ui/"):
        return p.suffix in {".bitmap", ".chud_animation_definition", ".user_interface_globals_definition",
                            ".user_interface_shared_globals_definition", ".multilingual_unicode_string_list"} or (
            p.suffix.startswith(".gui_") and not p.suffix.startswith(".gui_widget_")
        )
    if k.startswith(("sound/weapons/battle_rifle/", "sound/game_sfx/multiplayer/")):
        return p.suffix == ".sound"
    if k.startswith(("objects/gear/human/military/fusion_coil/", "objects/gear/human/military/drum_",
                     "objects/gear/covenant/military/battery/", "objects/gear/covenant/military/power_core",
                     "objects/gear/human/industrial/", "objects/gear/human/military/blitzcan/",
                     "objects/levels/shared/", "objects/weapons/grenade/")):
        return p.suffix in {".model", ".physics_model", ".render_model", ".collision_model", ".crate"}
    if k.startswith(("objects/vehicles/", "objects/characters/masterchief/", "objects/weapons/")):
        return p.suffix in {".model", ".physics_model", ".model_animation_graph"}
    return False


def wanted_interface(path):
    p = Path(path)
    key = p.as_posix().removeprefix("tags/")
    if key.startswith("multiplayer/"):
        return p.suffix == ".multilingual_unicode_string_list"
    if key.startswith("shaders/chud_"):
        return p.suffix == ".hlsl_include"
    return (key.startswith("ui/") and p.suffix.startswith(".gui_widget_")
            and p.suffix.endswith(("_animation_definition", "_animation_collection_definition")))


if __name__ == "__main__":
    files = members()
    material_inputs(files)
    extract([p for p in files if r"objects\weapons\multiplayer" in p and p.endswith((".cloth", ".bitmap"))], "objectives_detail")
    extract([p for p in files if wanted_interface(p)], "interface_inputs")
    extract([p for p in files if wanted(p)], "detail_inputs")
    extract([p for p in files if Path(p).suffix == ".sound" and Path(p).as_posix().startswith(
        ("tags/sound/weapons/", "tags/sound/vehicles/", "tags/sound/game_sfx/objects/"))], "sound_definitions")
