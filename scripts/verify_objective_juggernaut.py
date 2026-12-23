"""Verify Halo 3 Juggernaut (engine_type 7) decoder, dual-target compilation, and gameplay."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

import objective_juggernaut
import swat
from stage import MCC

BUILD_RS = ROOT / "crates/h3-sim/build.rs"
NATIVE_DIR = ROOT / "crates/h3-sim/native"
GAME_VARIANTS = MCC / "halo3/game_variants"


def find_h3_source() -> Path:
    if os.environ.get("H3_SOURCE"):
        return Path(os.environ["H3_SOURCE"]).resolve()
    local = ROOT / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    return (Path(os.environ.get("USERPROFILE", str(Path.home()))) / "tmp/halo3-decomp-ref").resolve()


def find_llvm_bin() -> Path:
    if os.environ.get("H3_LLVM_BIN"):
        return Path(os.environ["H3_LLVM_BIN"])
    local = Path(os.environ.get("USERPROFILE", str(Path.home()))) / "tools/emsdk/upstream/bin"
    if local.is_dir():
        return local
    return Path()


def expand_templates(templates: list[str], h3_source: Path) -> str:
    reclaimer_cache: str | None = None
    chunks: list[str] = []
    for name in templates:
        tpl = NATIVE_DIR / name
        chunks.append(f'#line 1 "{name}"\n')
        for idx, line in enumerate(tpl.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                if reclaimer_cache is None:
                    res = subprocess.run(
                        [sys.executable, str(ROOT / "tools/reclaimer_modes.py"), "--cpp"],
                        check=True,
                        capture_output=True,
                        text=True,
                    )
                    reclaimer_cache = res.stdout
                chunks.append(reclaimer_cache)
                chunks.append(f'#line {idx + 2} "{name}"\n')
            elif line.startswith("// @source "):
                args = line[len("// @source ") :]
                parts = args.split("|")
                path, start, end = parts[0], parts[1], parts[2]
                file_path = h3_source / path
                body = file_path.read_text(encoding="utf8").replace("\r\n", "\n")
                count = body.count(start)
                assert count == 1, f"expected 1 match for {start!r} in {path}, got {count}"
                offset = body.find(start)
                rest = body[offset:]
                if end == "}":
                    n = rest.find("\n}") + 2
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    assert indent.strip() == "", f"unaligned {start} in {path}"
                    marker = f"\n{indent}}}"
                    pos = rest.find(marker)
                    assert pos != -1, f"unclosed {start} in {path}"
                    n = pos + len(marker)
                elif end == ";":
                    n = rest.find(";") + 1
                elif end == "":
                    n = rest.find("\n")
                else:
                    pos = rest.find(end)
                    assert pos != -1, f"missing {end!r} after {start!r} in {path}"
                    n = pos
                fragment = rest[:n]
                start_line = body[:offset].count("\n") + 1
                chunks.append(f'#line {start_line} "{path}"\n{fragment}\n#line {idx + 2} "{name}"\n')
            else:
                chunks.append(line + "\n")
    return "".join(chunks)


def build_rs_templates() -> list[str]:
    text = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for name in \[(.*?)\]", text, re.DOTALL)
    assert m, "could not parse template list from build.rs"
    names = re.findall(r'"([^"]+\.cpp\.in)"', m.group(1))
    for extra in ("objective_frame.cpp.in", "objective_juggernaut.cpp.in"):
        if extra not in names:
            names.append(extra)
    return names


def verify_bin_decodes() -> dict[str, dict]:
    tables = swat._load_tag_tables()
    expected = {
        "juggernaut-0_010.bin": {
            "name": "juggernaut",
            "allied_against_juggernaut": True,
            "respawn_on_lone_juggernaut": False,
            "destination_zones_enabled": False,
            "score_to_win": 10,
            "initial_juggernaut": 0,
            "next_juggernaut": 0,
            "zone_movement": 0,
            "juggernaut_kill_points": 1,
            "kill_as_juggernaut_points": 1,
            "destination_arrival_points": 0,
            "juggernaut_delay": 3,
            "symmetric": False,
        },
        "juggernaut-1_010.bin": {
            "name": "mad_dash",
            "allied_against_juggernaut": True,
            "respawn_on_lone_juggernaut": False,
            "destination_zones_enabled": True,
            "score_to_win": 5,
            "initial_juggernaut": 0,
            "next_juggernaut": 0,
            "zone_movement": 10,
            "zone_order": 0,
            "juggernaut_kill_points": 0,
            "kill_as_juggernaut_points": 0,
            "destination_arrival_points": 1,
            "juggernaut_delay": 5,
            "symmetric": False,
        },
        "juggernaut-2_010.bin": {
            "name": "ninjanaut",
            "allied_against_juggernaut": True,
            "respawn_on_lone_juggernaut": False,
            "destination_zones_enabled": False,
            "score_to_win": 10,
            "initial_juggernaut": 0,
            "next_juggernaut": 0,
            "zone_movement": 0,
            "juggernaut_kill_points": 1,
            "kill_as_juggernaut_points": 1,
            "destination_arrival_points": 0,
            "juggernaut_delay": 3,
            "symmetric": False,
        },
    }
    decoded: dict[str, dict] = {}
    for fname, exp in expected.items():
        path = GAME_VARIANTS / fname
        assert path.is_file(), f"missing stock variant {path}"
        var = swat.decode_variant(path, tables, 7, objective_juggernaut.decode)
        obj = var["objective"]
        assert len(obj["options"]) <= 32
        assert len(obj["traits"]) == 1
        assert obj["sudden_death"] == 0
        assert var["metadata"]["name"] == exp["name"]
        assert obj["score_to_win"] == exp["score_to_win"]
        assert obj["symmetric"] == exp["symmetric"]
        for k, v in exp.items():
            if k in ("name", "score_to_win", "symmetric"):
                continue
            assert obj["fields"][k] == v, f"{fname}: {k}={obj['fields'][k]!r} != {v!r}"
        decoded[fname] = var
        print(f"[decode] OK {fname} ({exp['name']}, bits={var['bits_read']}/{var['payload_bytes'] * 8})")
    return decoded


def verify_compile(h3_source: Path, llvm_bin: Path, tmp: Path) -> None:
    clang = str(llvm_bin / "clang++") if str(llvm_bin) else "clang++"
    combined_cpp = tmp / "combined_juggernaut.cpp"
    combined_cpp.write_text(expand_templates(build_rs_templates(), h3_source), encoding="utf8")

    common_flags = [
        "-c",
        "-O2",
        "-std=c++17",
        "-ffreestanding",
        "-fno-exceptions",
        "-fno-rtti",
        "-ffp-contract=off",
        "-fno-stack-protector",
        "-fms-extensions",
        "-Werror",
    ]
    for target in ("x86_64-pc-windows-msvc", "wasm32-unknown-unknown"):
        obj = tmp / f"combined_juggernaut_{target}.o"
        cmd = [clang, f"--target={target}", *common_flags, str(combined_cpp), "-o", str(obj)]
        res = subprocess.run(cmd, check=False, capture_output=True, text=True)
        if res.returncode != 0:
            print(res.stdout)
            print(res.stderr)
            raise RuntimeError(f"compile failed for {target}")
        print(f"[compile] OK {target} ({obj.stat().st_size} bytes)")


HARNESS_CPP = r"""
#include <cstdio>
#include <cstdlib>
#include <cstring>

extern "C" void h3_objective_juggernaut(match_io::Frame *io, void *memory);

static void check(bool cond, const char *msg) {
    if (!cond) {
        std::fprintf(stderr, "FAIL: %s\n", msg);
        std::exit(1);
    }
}

static void reset_frame(match_io::Frame &f, int players) {
    std::memset(&f, 0, sizeof(f));
    f.engine = 7;
    f.seed = 0x2468ace1u;
    f.player_count = players;
    f.teams = 0;
    f.defending = -1;
    f.winning_team = -1;
    for (int i = 0; i < players; ++i) {
        f.players[i].team = i;
        f.players[i].killed_by = -2;
        f.players[i].forward[0] = 1.0f;
    }
}

static void clear_per_tick_outputs(match_io::Frame &f) {
    for (int i = 0; i < f.player_count; ++i) {
        f.players[i].role = 0;
        f.players[i].traits = 0;
        f.players[i].force_team = -1;
        f.players[i].enemies = -1;
    }
}

static void set_options(match_io::Frame &f, const int *opts, int count) {
    for (int i = 0; i < count; ++i) f.options[i] = opts[i];
}

static int find_juggernaut(const match_io::Frame &f) {
    int found = -1;
    for (int i = 0; i < f.player_count; ++i) {
        if (f.players[i].role == 3) {
            check(found == -1, "multiple active juggernauts");
            found = i;
        }
    }
    return found;
}

static int find_active_zone(const match_io::Frame &f) {
    int found = -1;
    for (int z = 0; z < f.zone_count; ++z) {
        if (f.zones[z].active == 1) {
            check(found == -1, "multiple active juggernaut zones");
            found = z;
        }
    }
    return found;
}

static bool has_event(const match_io::Frame &f, int code, int cause = -999, int effect = -999) {
    for (int i = 0; i < f.event_count; ++i) {
        if (f.events[i][0] == code &&
            (cause == -999 || f.events[i][1] == cause) &&
            (effect == -999 || f.events[i][2] == effect))
            return true;
    }
    return false;
}

int main() {
    alignas(16) unsigned char mem[32768];
    match_io::Frame f;

    // 1. Stock juggernaut-0_010.bin (Juggernaut: allied=1, delay=3s=90t, next=killer, kill_as_jugg=1, jugg_kill=1)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4);
        const int opts[13] = {__JUGG0_OPTS__};
        set_options(f, opts, 13);
        f.initialize = 1;
        f.tick = 0;
        h3_objective_juggernaut(&f, mem);
        // During 3s delay, nobody is active juggernaut yet and nobody is enemy (allied_against_juggernaut)
        check(find_juggernaut(f) == -1, "jugg0: no active juggernaut during initial 3s delay");
        for (int i = 0; i < 4; ++i) {
            check(f.players[i].traits == 0, "jugg0: no juggernaut traits during delay");
            check(f.players[i].enemies == 0, "jugg0: enemies==0 for all during delay");
        }

        // Advance 89 ticks -> still in delay
        f.initialize = 0;
        for (int t = 1; t <= 89; ++t) {
            f.tick = t;
            for (int i = 0; i < 4; ++i) {
                f.players[i].alive = 1;
                f.players[i].spawned = (t == 1) ? 1 : 0;
                f.players[i].killed_by = -2;
            }
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
            check(find_juggernaut(f) == -1, "jugg0: still in delay before tick 90");
        }

        // Tick 90 -> delay hits 0, juggernaut activates!
        f.tick = 90;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        int jugg = find_juggernaut(f);
        check(jugg >= 0, "jugg0: juggernaut activates at tick 90");
        check(has_event(f, 1, jugg), "jugg0: jugg_new_juggernaut event emitted");
        check(f.players[jugg].traits == 1, "jugg0: active juggernaut gets juggernaut_traits bit 0");
        int all_mask = (1 << 4) - 1;
        check(f.players[jugg].enemies == (all_mask ^ (1 << jugg)),
              "jugg0: juggernaut's enemies are all other players");
        for (int i = 0; i < 4; ++i) {
            if (i != jugg) {
                check(f.players[i].traits == 0, "jugg0: hunter has no juggernaut traits");
                check(f.players[i].enemies == (1 << jugg),
                      "jugg0: hunter's only enemy is juggernaut (allied against juggernaut)");
            }
        }

        // Juggernaut kills hunter -> +1 for juggernaut
        int hunter1 = (jugg + 1) % 4;
        int hunter2 = (jugg + 2) % 4;
        f.tick = 91;
        f.players[hunter1].alive = 0;
        f.players[hunter1].killed_by = jugg;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[jugg].score == 1, "jugg0: kill as juggernaut awards +1");

        // Hunter2 kills juggernaut -> hunter2 gets +1, event 3, hunter2 becomes pending juggernaut (90t delay)
        f.tick = 92;
        f.players[hunter1].killed_by = -2;
        f.players[hunter1].alive = 1;
        f.players[jugg].alive = 0;
        f.players[jugg].killed_by = hunter2;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[hunter2].score == 1, "jugg0: killing juggernaut awards +1");
        check(has_event(f, 3, hunter2, jugg), "jugg0: jugg_kill event emitted");
        check(find_juggernaut(f) == -1, "jugg0: new juggernaut enters 90-tick delay");

        // Note: update() ran update_delay_timers() once on tick 92 (90->89), so 89 more ticks activates hunter2!
        f.players[jugg].killed_by = -2;
        f.players[jugg].alive = 1;
        for (int k = 1; k <= 89; ++k) {
            f.tick = 92 + k;
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
        }
        check(find_juggernaut(f) == hunter2, "jugg0: killer becomes active juggernaut after delay");

        // Juggernaut suicides -> next_juggernaut=0 randomly chooses a DIFFERENT player
        f.tick = 182;
        f.players[hunter2].alive = 0;
        f.players[hunter2].killed_by = -1;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        f.players[hunter2].killed_by = -2;
        f.players[hunter2].alive = 1;
        for (int k = 1; k <= 89; ++k) {
            f.tick = 182 + k;
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
        }
        int after_suicide = find_juggernaut(f);
        check(after_suicide >= 0 && after_suicide != hunter2,
              "jugg0: juggernaut suicide transfers role to a different random player");
    }

    // 2. Stock juggernaut-1_010.bin (Mad Dash: destination zones, zone_movement=10 on-switch/arrival, delay=5s=150t)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4);
        const int opts[13] = {__JUGG1_OPTS__};
        set_options(f, opts, 13);
        f.zone_count = 3;
        int seqs[3] = {20, 10, 30};
        for (int z = 0; z < 3; ++z) {
            f.zones[z].kind = 23;
            f.zones[z].team = 8;
            f.zones[z].sequence = seqs[z];
        }
        f.initialize = 1;
        f.tick = 0;
        h3_objective_juggernaut(&f, mem);
        check(find_active_zone(f) == 1, "jugg1: initial active zone is lowest spawn_sequence (10 -> zone 1)");

        // Advance 150 ticks for 5s delay -> juggernaut activates AND zone_movement=10 cycles zone!
        f.initialize = 0;
        int activated_events = 0;
        for (int t = 1; t <= 150; ++t) {
            f.tick = t;
            for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = (t == 1) ? 1 : 0; }
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
            if (t == 150) {
                check(has_event(f, 1), "jugg1: new juggernaut event at tick 150");
                check(has_event(f, 2), "jugg1: zone_movement=10 cycles zone on juggernaut activation");
                activated_events = 1;
            }
        }
        check(activated_events == 1, "jugg1: reached tick 150");
        int jugg = find_juggernaut(f);
        check(jugg >= 0, "jugg1: active juggernaut after 5s delay");
        int z1 = find_active_zone(f);
        check(z1 >= 0 && z1 != 1, "jugg1: zone cycled away from zone 1");

        // Non-juggernaut enters active zone -> no score, zone stays
        int hunter = (jugg + 1) % 4;
        f.tick = 151;
        f.zones[z1].inside = (1u << hunter);
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[hunter].score == 0 && find_active_zone(f) == z1,
              "jugg1: non-juggernaut cannot score destination arrival");

        // Juggernaut enters active zone -> +1, zone moves to a different zone!
        f.tick = 152;
        f.zones[z1].inside = (1u << jugg);
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[jugg].score == 1, "jugg1: juggernaut arrival awards +1");
        check(has_event(f, 2), "jugg1: arrival cycles zone with event 2");
        int z2 = find_active_zone(f);
        check(z2 >= 0 && z2 != z1, "jugg1: zone moved to different destination");

        // Juggernaut enters new zone z2 -> can score again (+1 -> total 2)!
        f.tick = 153;
        f.zones[z1].inside = 0;
        f.zones[z2].inside = (1u << jugg);
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[jugg].score == 2, "jugg1: state_byte reset allows scoring at new zone");
    }

    // 3. Stock juggernaut-2_010.bin (Ninjanaut)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4);
        const int opts[13] = {__JUGG2_OPTS__};
        set_options(f, opts, 13);
        f.initialize = 1;
        h3_objective_juggernaut(&f, mem);
        f.initialize = 0;
        for (int t = 1; t <= 90; ++t) {
            f.tick = t;
            for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = (t == 1) ? 1 : 0; }
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
        }
        int jugg = find_juggernaut(f);
        check(jugg >= 0 && f.players[jugg].traits == 1, "jugg2: ninjanaut activates with traits after 3s delay");
    }

    // 4. FFA (allied_against_juggernaut=0), initial=first_kill (1), next=killed_by (1), delay=0, kill_points=2
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4);
        // flags=0 (not allied, no respawn_on_lone, no zones), score=10, initial=1(first_kill), next=1(killed_by),
        // zone_move=0, zone_order=1, kill_pts=2, jugg_kill=1, kill_as_jugg=1, arrival=0, suicide=-1, betrayal=-2, delay=0
        const int opts[13] = {0, 10, 1, 1, 0, 1, 2, 1, 1, 0, -1, -2, 0};
        set_options(f, opts, 13);
        f.initialize = 1;
        h3_objective_juggernaut(&f, mem);
        check(find_juggernaut(f) == -1, "jugg_ffa: no initial juggernaut under first_kill");
        int all_mask = (1 << 4) - 1;
        for (int i = 0; i < 4; ++i)
            check(f.players[i].enemies == (all_mask ^ (1 << i)), "jugg_ffa: pure FFA enemy masks");

        // Tick 1: player 1 kills player 2 -> player 1 gets kill_points (+2) AND becomes juggernaut immediately (delay=0)
        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        f.players[2].alive = 0;
        f.players[2].killed_by = 1;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[1].score == 2, "jugg_ffa: hunter-on-hunter kill awards kill_points (+2)");
        check(find_juggernaut(f) == 1, "jugg_ffa: first killer immediately becomes juggernaut");

        // Tick 2: juggernaut (1) kills player 3 -> player 1 gets +1 AND under next=killed_by(1), player 3 becomes juggernaut!
        f.tick = 2;
        for (int i = 0; i < 4; ++i) { f.players[i].spawned = 0; f.players[i].killed_by = -2; }
        f.players[2].alive = 1;
        f.players[3].alive = 0;
        f.players[3].killed_by = 1;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[1].score == 3, "jugg_ffa: kill as juggernaut awards +1");
        check(find_juggernaut(f) == 3, "jugg_ffa: next=killed_by transfers juggernaut to victim");
    }

    // 5. Delay=0 immediate initial juggernaut, timed zone movement (10s=300t), betrayal scoring when allied,
    //    lone juggernaut round end when all other players leave
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 3);
        // flags=5 (allied=1 | zones=4), score=10, initial=0(random), next=2(unchanged),
        // zone_move=1(10s), zone_order=1(seq), kill=0, jugg_kill=1, kill_as_jugg=1, arrival=1, suicide=-1, betrayal=-2, delay=0
        const int opts[13] = {5, 10, 0, 2, 1, 1, 0, 1, 1, 1, -1, -2, 0};
        set_options(f, opts, 13);
        f.zone_count = 2;
        f.zones[0].kind = 23; f.zones[0].team = 8; f.zones[0].sequence = 1;
        f.zones[1].kind = 23; f.zones[1].team = 8; f.zones[1].sequence = 2;
        f.initialize = 1;
        h3_objective_juggernaut(&f, mem);
        int jugg = find_juggernaut(f);
        check(jugg >= 0 && f.players[jugg].traits == 1,
              "jugg_extra: delay=0 activates juggernaut immediately on initialize");
        check(find_active_zone(f) == 0, "jugg_extra: zone 0 active initially");

        // Hunter betrays fellow hunter -> betrayal_points (-2)
        int h1 = (jugg + 1) % 3;
        int h2 = (jugg + 2) % 3;
        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 3; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        f.players[h2].alive = 0;
        f.players[h2].killed_by = h1;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.players[h1].score == -2, "jugg_extra: hunter killing allied hunter applies betrayal_points (-2)");

        // Tick 300 -> timed zone movement cycles zone 0 -> zone 1
        f.tick = 300;
        for (int i = 0; i < 3; ++i) { f.players[i].spawned = 0; f.players[i].killed_by = -2; f.players[i].alive = 1; }
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(find_active_zone(f) == 1 && has_event(f, 2),
              "jugg_extra: timed zone movement cycles at tick 300");

        // All other players leave so only juggernaut (player 0) remains -> lone juggernaut ends round
        if (jugg != 0) {
            // Re-init with 2 players, force jugg to player 0 via first_kill
            std::memset(mem, 0, sizeof(mem));
            reset_frame(f, 2);
            const int opts2[13] = {1, 10, 1, 2, 0, 1, 0, 1, 1, 0, 0, 0, 0};
            set_options(f, opts2, 13);
            f.initialize = 1;
            h3_objective_juggernaut(&f, mem);
            f.initialize = 0;
            f.tick = 1;
            f.players[0].alive = 1; f.players[1].alive = 0; f.players[1].killed_by = 0;
            clear_per_tick_outputs(f);
            h3_objective_juggernaut(&f, mem);
            check(find_juggernaut(f) == 0, "jugg_extra: player 0 is juggernaut");
        }
        f.tick = 301;
        f.player_count = 1;
        f.players[0].killed_by = -2;
        f.players[0].alive = 1;
        clear_per_tick_outputs(f);
        h3_objective_juggernaut(&f, mem);
        check(f.round_over == 1, "jugg_extra: lone juggernaut ends round when all other players leave");
    }

    std::printf("[behavior] ALL JUGGERNAUT TESTS PASSED\n");
    return 0;
}
"""


def verify_behavior(decoded: dict[str, dict], h3_source: Path, llvm_bin: Path, tmp: Path) -> None:
    clang = str(llvm_bin / "clang++") if str(llvm_bin) else "clang++"
    unit_src = expand_templates(["objective_frame.cpp.in", "objective_juggernaut.cpp.in"], h3_source)
    harness = HARNESS_CPP
    for i in range(3):
        opts_str = ", ".join(str(x) for x in decoded[f"juggernaut-{i}_010.bin"]["objective"]["options"])
        harness = harness.replace(f"__JUGG{i}_OPTS__", opts_str)
    test_cpp = tmp / "test_juggernaut.cpp"
    test_exe = tmp / "test_juggernaut.exe"
    test_cpp.write_text(unit_src + "\n" + harness, encoding="utf8")
    res = subprocess.run(
        [
            clang,
            "--target=x86_64-pc-windows-msvc",
            "-O2",
            "-std=c++17",
            "-fno-exceptions",
            "-fno-rtti",
            "-fms-extensions",
            "-Werror",
            str(test_cpp),
            "-o",
            str(test_exe),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print(res.stdout)
        print(res.stderr)
        raise RuntimeError("Juggernaut harness compile failed")
    run = subprocess.run([str(test_exe)], check=False, capture_output=True, text=True)
    print(run.stdout, end="")
    if run.stderr:
        print(run.stderr, end="")
    if run.returncode != 0:
        raise RuntimeError(f"Juggernaut harness failed with exit code {run.returncode}")


def main() -> None:
    h3_source = find_h3_source()
    llvm_bin = find_llvm_bin()
    decoded = verify_bin_decodes()
    with tempfile.TemporaryDirectory(prefix="verify_objective_juggernaut_") as td:
        tmp = Path(td)
        verify_compile(h3_source, llvm_bin, tmp)
        verify_behavior(decoded, h3_source, llvm_bin, tmp)
    print("verify_objective_juggernaut: OK")


if __name__ == "__main__":
    main()
