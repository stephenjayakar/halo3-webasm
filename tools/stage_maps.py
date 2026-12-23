"""Stage the selected multiplayer scenarios and complete object graphs locally."""
from pathlib import Path

from base_maps import MAPS
from stage import STAGE, extract, members


def wanted(path):
    tag = Path(path).as_posix().removeprefix('tags/')
    return tag.startswith(PREFIXES) or (
        tag.startswith(('objects/gear/', 'objects/multi/', 'objects/levels/shared/',
                        'objects/props/', 'objects/vehicles/', 'objects/flags/'))
        and Path(path).suffix in GAME_OBJECTS
    )


PREFIXES = tuple(p + info.scenario + '/' for info in MAPS.values()
                 for p in ('levels/multi/', 'objects/levels/multi/'))
GAME_OBJECTS = {'.crate', '.scenery', '.device_control', '.device_machine', '.model',
                '.render_model', '.collision_model', '.physics_model', '.vehicle', '.weapon',
                '.equipment', '.model_animation_graph', '.structure_design', '.biped'}


if __name__ == "__main__":
    paths = [p for p in members() if Path(p).suffix and wanted(p) and not (STAGE / p).is_file()]
    if paths:
        print(f"Staging {len(paths)} additional files", flush=True)
        extract(paths, "base_map_inputs")
