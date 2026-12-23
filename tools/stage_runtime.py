"""Select additional local runtime data without changing the base model catalog."""

from pathlib import Path

from stage import extract, members


def wanted_runtime(member):
    path = Path(member)
    ext = path.suffix
    key = path.as_posix().removeprefix("tags/")
    if key.startswith("objects/weapons/") and ext in (".model", ".physics_model", ".collision_model"):
        return True
    if ext == ".scenario" and key.startswith(("levels/multi/", "levels/dlc/")):
        # Forge palettes share entries across multiplayer scenarios.
        return True
    if key.startswith("levels/multi/riverworld/"):
        return ext.startswith(".scenario") and "lightmap" not in key
    if key.startswith("ui/chud/"):
        return ext in (".chud_definition", ".chud_globals_definition") or path.stem in (
            "hud_reticles", "hud_vehicle_reticles",
        )
    if key in (
        "objects/characters/masterchief/masterchief.physics_model",
        "objects/weapons/pistol/plasma_pistol/bitmaps/plasma_pistol_display.bitmap",
        "objects/weapons/rifle/assault_rifle/bitmaps/display.bitmap",
    ):
        return True
    return key.startswith((
        "objects/vehicles/", "objects/weapons/turret/", "objects/levels/multi/riverworld/",
        "objects/levels/multi/shrine/behemoth/", "objects/levels/dlc/shared/golf_club/",
        "objects/levels/dlc/sidewinder/", "objects/levels/dlc/avalanche/",
        "objects/levels/dlc/sidewinder/hornet_lite/", "objects/characters/monitor/",
        "objects/levels/multi/s3d_sky_bridge/hornet_lite/",
    )) and ext in (
        ".biped", ".model", ".collision_model", ".render_model", ".physics_model",
        ".crate", ".vehicle", ".model_animation_graph",
    )


if __name__ == "__main__":
    extract([p for p in members() if wanted_runtime(p)], "runtime_inputs")
