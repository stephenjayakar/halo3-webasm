"""The original multiplayer disc scenarios in front-end order.

scenario.map id and scenario paths come from each installed .scenario tag.
Public keys are stable across local saves, room packets and asset filenames.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class Map:
    name: str
    scenario: str
    id: int


MAPS = {
    "construct": Map("Construct", "construct", 300),
    "epitaph": Map("Epitaph", "salvation", 350),
    "guardian": Map("Guardian", "guardian", 320),
    "high_ground": Map("High Ground", "deadlock", 310),
    "isolation": Map("Isolation", "isolation", 330),
    "last_resort": Map("Last Resort", "zanzibar", 30),
    "narrows": Map("Narrows", "chill", 380),
    "sandtrap": Map("Sandtrap", "shrine", 400),
    "snowbound": Map("Snowbound", "snowbound", 360),
    "the_pit": Map("The Pit", "cyberdyne", 390),
    "valhalla": Map("Valhalla", "riverworld", 340),
}
