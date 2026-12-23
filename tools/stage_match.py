"""Stage the selected maps' rendering, seat cameras and vehicle dependencies."""
from pathlib import Path

from stage import extract, members


def wanted(path):
    p = Path(path)
    key = p.as_posix().removeprefix("tags/")
    if key.startswith("globals/collision_damage/"):
        return p.suffix in {".collision_damage", ".damage_effect"}
    if key.startswith(("camera/", "objects/vehicles/", "objects/weapons/turret/",
                       "objects/levels/multi/shrine/behemoth/", "objects/levels/dlc/sidewinder/",
                       "objects/levels/multi/s3d_sky_bridge/hornet_lite/")):
        return p.suffix in {".camera_track", ".weapon", ".projectile", ".effect", ".damage_effect",
                            ".contrail_system", ".light_volume_system", ".light", ".particle"}
    if key.startswith(("levels/multi/guardian/", "levels/multi/riverworld/")):
        return ("/sky/" in key or "/fx/" in key or p.suffix in {
            ".scenario_lightmap_bsp_data", ".scenario_lightmap", ".camera_fx_settings",
            ".sky_atm_parameters", ".bitmap", ".shader_water"
        })
    if key.startswith(("fx/particles/", "fx/bitmaps/", "fx/scenery_fx/explosions/", "fx/objects/vehicles/",
                       "fx/objects/weapons/", "objects/weapons/support_high/brute_shot/")):
        return p.suffix in {".effect", ".particle", ".bitmap", ".light", ".damage_effect",
                            ".contrail_system", ".light_volume_system"}
    return False


if __name__ == "__main__":
    extract([p for p in members() if wanted(p)], "match_inputs")
