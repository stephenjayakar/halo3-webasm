"""Local mulg response tables. Category ids come from game_engine_simulation.cpp."""
from functools import lru_cache

from blam import BASE, Tag

# e_game_engine_event_response_category (different from e_game_engine_type).
BLOCKS = {3: "ctf", 4: "oddball", 6: "king", 7: "vip", 8: "juggernaut",
          9: "territories", 10: "assault", 11: "infection"}


@lru_cache(None)
def runtime():
    return Tag(BASE / "multiplayer/multiplayer_globals.multiplayer_globals").parse()


def cue(row):
    sound = row.get("sound")
    if sound:
        return "mode_" + sound["path"].split("\\")[-1]
    return ""


def sounds():
    rows = runtime()["runtime"][0]
    out = {}
    for name in BLOCKS.values():
        for row in rows[name + " events"]:
            if key := cue(row):
                path = row["sound"]["path"].replace("\\", "/")
                assert out.setdefault(key, path) == path, (key, path)
    return out


def pack(out):
    from extract_messages import read_unic_english

    def strings(ref):
        return read_unic_english(ref["path"].replace("\\", "/") + ".multilingual_unicode_string_list")

    data = runtime()
    rows = data["runtime"][0]
    texts = strings(rows["in game text"])
    names = strings(data["universal"][0]["team names"])
    events = {}
    for category, name in BLOCKS.items():
        filters, messages = [], []
        for r in rows[name + " events"]:
            # The installed disc variants only use simple event sounds.
            assert not r["sound permutations"] and r["sound delay (announcer only)"] == 0
            filters.append([r["event"], r["audience"], r["required field"], r["excluded audience"]])
            sid = r["display string"]
            messages.append({"text": texts[sid] if sid and not (r["flags"] & 1) else "",
                                 "context": r["display context"], "sound": cue(r)})
        events[category] = {"filters": filters, "responses": messages}
    skin = Tag(BASE / "ui/chud/globals.chud_globals_definition").parse()["skins"][0]
    nav = [skin["waypoint minimum distance scale"], skin["waypoint maximum distance scale"],
           data["runtime"][0]["multiplayer constants"][0]["territories waypoint vertical offset"]]
    out["match_events"] = {"teams": [names[str(i)] for i in range(8)], "tables": events, "nav": nav}
