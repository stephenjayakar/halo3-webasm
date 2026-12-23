"""One-command build. Each stage runs in a fresh interpreter to release large tag buffers."""

import subprocess
import sys
from pathlib import Path

if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Build requires assertions enabled")
    for name in (
        "stage_runtime",
        "stage_detail",
        "stage_match",
        "stage",
        "stage_maps",
        "stage_textures",
        "stage_objects",
        "map_objects",
        "extract_guardian",
        "extract_terrain",
        "extract_water",
        "extract_baked",
        "extract_sky",
        "extract_surfaces",
        "extract_reflections",
        "extract_models",
        "extract_plasma",
        "match_boundaries",
        "match_cloth",
        "extract_vehicle_models",
        "extract_vehicles",
        "extract_armor",
        "armor_surfaces",
        "extract_animations",
        "preview_pose",
        "extract_seats",
        "extract_boarding",
        "seat_ik",
        "extract_contacts",
        "extract_audio",
        "extract_match_audio",
        "extract_seat_audio",
        "extract_map_audio",
        "match_catalog",
        "extract_sandbox",
        "impact_decals",
        "impact_particles",
        "impact_audio",
        "extract_fonts",
        "extract_chud",
        "extract_binoculars",
        "extract_widgets",
        "extract_match_hud",
        "extract_scoreboard",
        "extract_messages",
        "extract_menus",
        "extract_controls",
        "extract_physics",
        "extract_effects",
        "extract_environment",
        "verify_contacts",
        "verify_body_data",
        "verify_assets",
    ):
        print(f"=== {name} ===", flush=True)
        subprocess.run(
            [sys.executable, Path(__file__).with_name(name + ".py")], check=True
        )
