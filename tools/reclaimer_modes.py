"""Import the installed Project Reclaimer modes. The scripts stay outside the repo.

The header overrides the stock Slayer game variant. The executable part is a
small subset of RMEG, not Lua. Lower its typed registers, player loops and
conditionals to freestanding C++ at build time. Never forward script text to
the compiler. Both the Rust host and the WASM build use the same source.
"""
import argparse
import hashlib
import os
import re
import tomllib
from pathlib import Path

MODES = {8: "gun-game", 9: "one-in-the-chamber"}
ROOT = Path(os.environ["H3_RECLAIMER_MODES"]) if os.environ.get("H3_RECLAIMER_MODES") else None

# RMEG identifiers that differ from multiplayer_globals.weapon_selections.
SELECTION = {
    "fuel_rod_gun": "flak_cannon", "mauler": "excavator", "spiker": "spike_rifle",
    "machine_gun_turret": "human_turret", "plasma_cannon": "plasma_turret",
    "sentinel_beam": "sentinel_gun",
}


class Script:
    def __init__(self, path):
        self.path = path
        self.text = path.read_text(encoding="utf-8-sig")
        self.fingerprint = int(hashlib.sha256(self.text.encode()).hexdigest()[:8], 16)
        header, stop, self.body = self.text.partition("]=]")
        if not stop or "--[=[ mode" not in header:
            raise ValueError(f"No mode header in {path.name}")
        self.header = tomllib.loads(header.partition("--[=[ mode")[2])
        self.start = header.count("\n") + 1
        self.weapons = []
        self.alias = {}
        self.constants = {
            "no_player": "-1", "true": "1", "damage_mod.none": "mod_none",
            "damage_mod.assassination": "mod_assassination",
        }

    def value(self, token):
        if re.fullmatch(r"-?\d+", token):
            return str(int(token))
        if token in self.constants:
            return self.constants[token]
        fields = {
            "biped": "biped", "score": "score", "get_ammo()": "ammo",
            "is_not_respawning()": "is_not_respawning()", "get_kill_count()": "kills",
            "get_death_count()": "deaths", "get_killer()": "killer",
            "get_death_damage_mod()": "damage_mod",
        }
        player, dot, name = token.partition(".")
        if dot and (player == "current_player" or player in self.alias):
            who = "p" if player == "current_player" else f"resolve_player({self.value(player)})"
            if name in fields:
                return who + "." + fields[name]
            reg = self.alias[name]
            if re.fullmatch(r"player\.(number\[[012]\]|object\[0\])", reg):
                return who + "." + reg.split(".")[1]
            raise ValueError(f"Unsupported player field {reg}")
        reg = self.alias.get(token, token)
        if re.fullmatch(r"temporaries\.(number\[[01]\]|player\[0\])", reg):
            return reg
        raise ValueError(f"Unsupported register {token!r}")

    def condition(self, expression):
        def term(t):
            if t in ("and", "or"):
                return "&&" if t == "and" else "||"
            if t in ("==", "!=", ">", ">=", "<", "<="):
                return t
            return self.value(t)
        return " ".join(term(t) for t in expression.split())

    def translate(self, line, stack):
        if m := re.fullmatch(r"alias (\w+) = (\w+\.\w+\[\d+\])", line):
            self.alias[m[1]] = m[2]
            return ""
        if m := re.fullmatch(r"declare (\S+) = (-?\d+)", line):
            key = self.alias.get(m[1], m[1])
            if re.fullmatch(r"global\.number\[[01]\]", key):
                self.constants[m[1]] = self.value(m[2])
                return ""
            if re.fullmatch(r"player\.number\[[012]\]", key):
                return f"if (reset) for (int i=0; i<count; ++i) players[i].{key.split('.')[1]} = {self.value(m[2])};"
        if line == "for each player do" and not stack:
            stack.append("loop")
            return "for (int i=0; i<count; ++i) { Player &p=players[i];"
        if not stack:
            raise ValueError("Expected a player loop")
        if line == "end":
            stack.pop()
            return "}"
        if m := re.fullmatch(r"(altif|if) (.+) then", line):
            if m[1] == "if":
                stack.append("if")
                prefix = ""
            elif stack[-1] == "if":
                prefix = "} else "
            else:
                raise ValueError("Unexpected altif")
            return prefix + "if (" + self.condition(m[2]) + ") {"
        if m := re.fullmatch(r"current_player\.set_weapon\((\w+)\)", line):
            if m[1] not in self.weapons:
                self.weapons.append(m[1])
            return f"p.weapon = {self.weapons.index(m[1])};"
        if m := re.fullmatch(r"current_player\.set_(ammo|lethal_damage)\((\w+)\)", line):
            return f"p.{m[1]} = {self.value(m[2])};"
        if m := re.fullmatch(r"([\w.]+) (=|\+=|-=) (\S+)", line):
            return f"{self.value(m[1])} {m[2]} {self.value(m[3])};"
        raise ValueError(f"Unknown RMEG statement {line!r}")

    def compile(self, mode):
        stack = []
        out = [f"case {mode}: {{", f"if (fingerprint != 0x{self.fingerprint:08x}u) return 0;"]
        for n, text in enumerate(self.body.splitlines(), self.start):
            line = text.partition("--")[0].strip()
            if line:
                try:
                    result = self.translate(line, stack)
                except (ValueError, KeyError) as error:
                    raise ValueError(f"{self.path.name}:{n} {error}") from error
                if result:
                    out += [f'#line {n} "{self.path.name}"', result]
        if stack:
            raise ValueError(f"Unclosed scope in {self.path.name}")
        # Count zero asks for the compiled weapon table length plus one. Zero
        # signals a different script revision. Never run operations on a probe.
        out.insert(2, f"if (!count) return {1 + len(self.weapons)};")
        return "\n".join(out + ["return 1;", "}"])


def sources():
    if ROOT is None:
        return
    for mode, name in MODES.items():
        path = ROOT / (name + ".rmeg")
        if not path.is_file():
            raise FileNotFoundError(f"Set H3_RECLAIMER_MODES to the installed mode directory containing {path.name}")
        script = Script(path)
        yield mode, script, script.compile(mode)


def pack(out):
    import swat
    tables = swat._load_tag_tables()
    selections = {s["name"]: s["weapon_id"] for s in tables["weapon_selections"]}
    modes = []
    for mode, script, _ in sources():
        data = script.header
        # The RMEG default engine is Slayer. Preserve the MCC baseline's
        # fields not overridden by the installed mode header.
        if data.get("mode", "Slayer") != "Slayer":
            raise ValueError(f"Unsupported engine {script.path.name}")
        v = swat.decode_slayer_variant(swat.MCC / "halo3/game_variants/slayer-0_010.bin", tables)
        v["source_file"] = script.path.name
        v["metadata"].update(name=data["name"], display_name=data["name"])
        if data["rules"].keys() - v["slayer"].keys():
            raise ValueError(f"Unsupported rules {script.path.name}")
        v["slayer"].update(data["rules"])
        base = v["map_override"]["base_player_traits"]
        options = {
            "rounds.teams": (v["misc"], "teams_enabled"),
            "rounds.reset_players": (v["misc"], "round_reset_players"),
            "rounds.limit": (v["misc"], "round_limit"),
            "rounds.minutes": (v["misc"], "round_time_limit_minutes"),
            "respawn.lives": (v["respawn"], "lives_per_round"),
            "player.shields": (base["shield_vitality"], "shield_multiplier"),
            "player.primary_weapon": (base["weapons"], "initial_primary_weapon"),
            "player.secondary_weapon": (base["weapons"], "initial_secondary_weapon"),
            "player.grenades": (base["weapons"], "grenade_count"),
            "player.pickup": (base["weapons"], "weapon_pickup"),
            "player.ammo": (base["weapons"], "infinite_ammo"),
        }
        for name, value in data["options"].items():
            if name in ("map.weapons", "map.vehicles"):
                kind = name[4:-1]
                row = tables[f"{kind}_sets"][value]
                v["map_override"].update({
                    f"{kind}_set_index": value,
                    f"{kind}_set_name": row["name"],
                    f"{kind}_remaps": row["remaps"],
                })
            else:
                obj, field = options[name]
                obj[field] = type(obj[field])(value)
        v["misc"]["round_time_limit_seconds"] = 60 * v["misc"]["round_time_limit_minutes"]
        v["resolved"] = swat._resolve_rules(v, tables)
        weapons = [selections[SELECTION.get(w, w)] for w in script.weapons]
        if not set(weapons) <= set(out["weapons"]):
            raise ValueError(f"Missing weapon in {script.path.name}: {set(weapons)-set(out['weapons'])}")
        modes.append({"mode": mode, "fingerprint": script.fingerprint, "weapons": weapons, "variant": v})
    out["swat"]["scripts"] = modes
    return modes


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cpp", action="store_true")
    args = parser.parse_args()
    if args.cpp:
        for _, _, cpp in sources():
            print(cpp)
    else:
        import json

        from stage import ASSETS
        for row in pack(json.loads((ASSETS / "sandbox_data.json").read_text(encoding="utf-8"))):
            print(row["mode"], row["variant"]["source_file"], row["variant"]["resolved"], row["weapons"])
