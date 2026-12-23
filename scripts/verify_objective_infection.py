#!/usr/bin/env python3
"""Verify Halo 3 Infection objective decoder, combined TU builds (MSVC + WASM), and runtime behavior."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TOOLS = REPO / "tools"
NATIVE_DIR = REPO / "crates/h3-sim/native"
BUILD_RS = REPO / "crates/h3-sim/build.rs"
SCRATCH = REPO / "work/objective_infection"

sys.path.insert(0, str(TOOLS))


def find_h3_source() -> Path:
    env_src = os.environ.get("H3_SOURCE")
    if env_src:
        p = Path(env_src).resolve()
        if (p / "source").is_dir():
            return p
    local = REPO / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    home = Path(os.environ.get("USERPROFILE", Path.home()))
    ref = home / "tmp/halo3-decomp-ref"
    assert (ref / "source").is_dir(), f"H3_SOURCE not found (checked {local} and {ref})"
    return ref.resolve()


def find_llvm_bin() -> Path:
    env_bin = os.environ.get("H3_LLVM_BIN")
    if env_bin:
        return Path(env_bin)
    home = Path(os.environ.get("USERPROFILE", Path.home()))
    emsdk_bin = home / "tools/emsdk/upstream/bin"
    if (emsdk_bin / "clang++.exe").is_file() or (emsdk_bin / "clang++").is_file():
        return emsdk_bin
    return Path("")


def clang_exe(llvm_bin: Path) -> str:
    if str(llvm_bin):
        for name in ("clang++.exe", "clang++"):
            cand = llvm_bin / name
            if cand.is_file():
                return str(cand)
    return "clang++"


def expand_templates(templates: list[str], root: Path) -> str:
    """Replicate crates/h3-sim/build.rs @source and @reclaimer-modes expansion."""
    home = Path(os.environ.get("USERPROFILE", Path.home()))
    out_lines: list[str] = []
    for name in templates:
        template = NATIVE_DIR / name
        assert template.is_file(), f"Missing template: {template}"
        out_lines.append(f'#line 1 "{name}"')
        for idx, line in enumerate(template.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                modes = Path(
                    os.environ.get(
                        "H3_RECLAIMER_MODES",
                        Path(os.environ.get("LOCALAPPDATA", home / "AppData/Local"))
                        / "ProjectReclaimer/Game Modes/Project Reclaimer",
                    )
                )
                env = os.environ.copy()
                env["H3_RECLAIMER_MODES"] = str(modes)
                res = subprocess.run(
                    [sys.executable, str(TOOLS / "reclaimer_modes.py"), "--cpp"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=True,
                )
                out_lines.append(res.stdout)
                out_lines.append(f'#line {idx + 2} "{name}"')
            elif line.startswith("// @source "):
                args = line[len("// @source ") :]
                fields = args.split("|")
                path_str, start, end = fields[0], fields[1], fields[2]
                src_file = root / path_str
                body = src_file.read_text(encoding="utf8").replace("\r\n", "\n")
                count = body.count(start)
                assert count == 1, f"expected 1 {start!r} in {path_str}, found {count}"
                offset = body.find(start)
                rest = body[offset:]
                if end == "}":
                    pos = rest.find("\n}")
                    assert pos != -1, f"missing closing brace after {start!r} in {path_str}"
                    n = pos + 2
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    assert indent.strip() == "", f"unaligned {start!r} in {path_str}"
                    needle = f"\n{indent}}}"
                    pos = rest.find(needle)
                    assert pos != -1, f"unclosed {start!r} in {path_str}"
                    n = pos + len(needle)
                elif end == ";":
                    pos = rest.find(";")
                    assert pos != -1, f"missing ';' after {start!r} in {path_str}"
                    n = pos + 1
                elif end == "":
                    pos = rest.find("\n")
                    n = len(rest) if pos == -1 else pos
                else:
                    pos = rest.find(end)
                    assert pos != -1, f"missing {end!r} after {start!r} in {path_str}"
                    n = pos
                fragment = rest[:n]
                start_line = body[:offset].count("\n") + 1
                out_lines.append(f'#line {start_line} "{path_str}"')
                out_lines.append(fragment)
                out_lines.append(f'#line {idx + 2} "{name}"')
            else:
                out_lines.append(line)
    return "\n".join(out_lines) + "\n"


def parse_build_rs_templates() -> list[str]:
    text = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for\s+name\s+in\s*\[(.*?)\]", text, re.DOTALL)
    assert m, "Could not locate template list in crates/h3-sim/build.rs"
    templates = re.findall(r'"([^"]+\.cpp\.in)"', m.group(1))
    if "objective_frame.cpp.in" not in templates:
        templates.append("objective_frame.cpp.in")
    if "objective_infection.cpp.in" not in templates:
        templates.append("objective_infection.cpp.in")
    return templates


def verify_bin_decodes() -> None:
    import objective_infection
    import swat
    from stage import MCC

    tables = swat._load_tag_tables()
    gv = MCC / "halo3/game_variants"
    expected = {
        "infection-0_010.bin": {
            "name": "infection",
            "initial_zombie_count": 0,
            "zombie_kill_points": 1,
            "infection_points": 1,
            "last_man_bonus_points": 0,
            "round_time_limit_minutes": 0,
            "round_limit": 3,
        },
        "infection-1_010.bin": {
            "name": "low_ammo_infect",
            "initial_zombie_count": 2,
            "zombie_kill_points": 1,
            "infection_points": 1,
            "last_man_bonus_points": 0,
            "round_time_limit_minutes": 0,
            "round_limit": 3,
        },
        "infection-2_010.bin": {
            "name": "alpha_zombie",
            "initial_zombie_count": 2,
            "zombie_kill_points": 1,
            "infection_points": 1,
            "last_man_bonus_points": 0,
            "round_time_limit_minutes": 0,
            "round_limit": 3,
        },
        "infection-3_010.bin": {
            "name": "hide_and_seek",
            "initial_zombie_count": 2,
            "zombie_kill_points": 0,
            "infection_points": 1,
            "last_man_bonus_points": 5,
            "round_time_limit_minutes": 3,
            "round_limit": 3,
        },
    }
    for fname, exp in expected.items():
        path = gv / fname
        assert path.is_file(), f"Missing MCC variant: {path}"
        v = swat.decode_variant(path, tables, 10, objective_infection.decode)
        obj = v["objective"]
        assert v["engine_type"] == 10
        assert v["metadata"]["name"] == exp["name"], f"{fname}: got {v['metadata']['name']}"
        assert obj["score_to_win"] == 0
        assert obj["sudden_death"] == 0
        assert obj["symmetric"] is False
        assert len(obj["options"]) == 11
        assert len(obj["traits"]) == 4
        assert v["misc"]["round_time_limit_minutes"] == exp["round_time_limit_minutes"]
        assert v["misc"]["round_limit"] == exp["round_limit"]
        fields = obj["fields"]
        assert fields["initial_zombie_count"] == exp["initial_zombie_count"]
        assert fields["zombie_kill_points"] == exp["zombie_kill_points"]
        assert fields["infection_points"] == exp["infection_points"]
        assert fields["last_man_bonus_points"] == exp["last_man_bonus_points"]
        print(f"  [OK] {fname} ({exp['name']}): {v['bits_read']} bits, options={obj['options']}")


def verify_combined_compile(root: Path, clang: str, tmpdir: Path) -> None:
    templates = parse_build_rs_templates()
    unit_src = expand_templates(templates, root)
    cpp_path = tmpdir / "combined_source_port.cpp"
    cpp_path.write_text(unit_src, encoding="utf8")
    for target in ("x86_64-pc-windows-msvc", "wasm32-unknown-unknown"):
        obj_path = tmpdir / f"combined_{target.replace('-', '_')}.o"
        cmd = [
            clang,
            f"--target={target}",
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
            str(cpp_path),
            "-o",
            str(obj_path),
        ]
        res = subprocess.run(cmd, check=False, capture_output=True, text=True)
        if res.returncode != 0:
            print(res.stdout)
            print(res.stderr)
            raise RuntimeError(f"Combined TU compile failed for {target}")
        print(f"  [OK] Combined TU compiled cleanly with -Werror for {target} ({obj_path.stat().st_size} bytes)")


HARNESS_CPP = r"""
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>

extern "C" void h3_objective_infection(match_io::Frame *io, void *memory);

static int g_failures = 0;
#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        std::fprintf(stderr, "FAIL [%s:%d]: %s\n", __FILE__, __LINE__, msg); \
        ++g_failures; \
    } \
} while (0)

struct Harness {
    alignas(16) unsigned char mem[32768];
    match_io::Frame f;

    void reset_match(int player_count, unsigned seed = 0x12345678u) {
        std::memset(mem, 0, sizeof(mem));
        std::memset(&f, 0, sizeof(f));
        f.engine = 10;
        f.seed = seed;
        f.player_count = player_count;
        f.winning_team = -1;
        // Standard infection defaults:
        // [0] respawn_on_haven_move, [1] safe_havens, [2] next_zombie, [3] initial_zombie_count,
        // [4] safe_haven_movement_time, [5] zombie_kill_pts, [6] infection_pts,
        // [7] safe_haven_arrival_pts, [8] suicide_pts, [9] betrayal_pts, [10] last_man_bonus_pts
        f.options[0] = 0;
        f.options[1] = 0;
        f.options[2] = 0;
        f.options[3] = 2; // 1 initial zombie
        f.options[4] = 0;
        f.options[5] = 1;
        f.options[6] = 1;
        f.options[7] = 0;
        f.options[8] = -1;
        f.options[9] = -1;
        f.options[10] = 0;
        for (int i = 0; i < 16; ++i) {
            f.players[i].team = i;
            f.players[i].killed_by = -2;
            f.players[i].force_team = -1;
            f.players[i].enemies = -1;
        }
    }

    void begin_round(int round_num) {
        f.initialize = 1;
        f.round = round_num;
        f.tick = 0;
        f.event_count = 0;
        for (int i = 0; i < f.player_count; ++i) {
            f.players[i].alive = 0;
            f.players[i].spawned = 0;
            f.players[i].killed_by = -2;
            f.players[i].score = 0;
            f.players[i].role = 0;
            f.players[i].traits = 0;
            f.players[i].force_team = -1;
            f.players[i].enemies = -1;
        }
        h3_objective_infection(&f, mem);
    }

    void step_tick(int tick_num) {
        f.initialize = 0;
        f.tick = tick_num;
        f.event_count = 0;
        for (int i = 0; i < f.player_count; ++i) {
            f.players[i].role = 0;
            f.players[i].traits = 0;
            f.players[i].force_team = -1;
            f.players[i].enemies = -1;
        }
        h3_objective_infection(&f, mem);
        for (int i = 0; i < f.player_count; ++i) {
            f.players[i].killed_by = -2;
        }
    }

    int count_role(int role) const {
        int c = 0;
        for (int i = 0; i < f.player_count; ++i)
            if (f.players[i].role == role) ++c;
        return c;
    }

    int first_with_role(int role) const {
        for (int i = 0; i < f.player_count; ++i)
            if (f.players[i].role == role) return i;
        return -1;
    }

    bool has_event(int code, int cause = -99, int effect = -99) const {
        for (int i = 0; i < f.event_count; ++i) {
            if (f.events[i][0] == code &&
                (cause == -99 || f.events[i][1] == cause) &&
                (effect == -99 || f.events[i][2] == effect))
                return true;
        }
        return false;
    }
};

static void test_initial_zombie_counts() {
    Harness h;
    // 8 players, 25% -> 2 alpha zombies
    h.reset_match(8, 101u);
    h.f.options[3] = 0;
    h.begin_round(0);
    CHECK(h.count_role(6) == 2, "8 players 25% => 2 alpha zombies");
    CHECK(h.count_role(0) == 6, "8 players 25% => 6 humans");

    // 8 players, 50% -> 4 alpha zombies
    h.reset_match(8, 102u);
    h.f.options[3] = 1;
    h.begin_round(0);
    CHECK(h.count_role(6) == 4, "8 players 50% => 4 alpha zombies");

    // 8 players, setting=4 (3 zombies)
    h.reset_match(8, 103u);
    h.f.options[3] = 4;
    h.begin_round(0);
    CHECK(h.count_role(6) == 3, "8 players setting=4 => 3 alpha zombies");

    // 4 players, setting=16 (15 zombies) -> clamped to 3
    h.reset_match(4, 104u);
    h.f.options[3] = 16;
    h.begin_round(0);
    CHECK(h.count_role(6) == 3, "4 players setting=16 clamped to 3 alpha zombies");
    CHECK(h.count_role(5) == 1, "4 players with 3 zombies => 1 last man standing");

    // Solo player -> 1 alpha zombie, round does not immediately end
    h.reset_match(1, 105u);
    h.f.options[3] = 2;
    h.begin_round(0);
    CHECK(h.count_role(6) == 1, "solo player => 1 alpha zombie");
    h.f.players[0].alive = 1;
    h.step_tick(1);
    CHECK(h.f.round_over == 0, "solo player round does not immediately end");
}

static void test_conversions_traits_relationships_and_scoring() {
    Harness h;
    h.reset_match(4, 777u);
    h.f.options[3] = 2;  // 1 initial zombie
    h.f.options[5] = 1;  // zombie_kill_points
    h.f.options[6] = 2;  // infection_points
    h.f.options[8] = -1; // suicide_points
    h.f.options[9] = -2; // betrayal_points
    h.f.options[10] = 5; // last_man_bonus_points
    h.begin_round(0);

    int alpha = h.first_with_role(6);
    CHECK(alpha >= 0 && alpha < 4, "alpha zombie selected before spawn");
    CHECK(h.f.players[alpha].force_team == 1, "alpha force_team == 1");
    CHECK(h.f.players[alpha].traits == 0x3, "alpha traits == zombie|first_zombie (0x3)");
    CHECK(h.has_event(3, alpha), "alpha zombie start event emitted");

    int humans[3];
    int hc = 0;
    for (int i = 0; i < 4; ++i) {
        if (i != alpha) {
            humans[hc++] = i;
            CHECK(h.f.players[i].role == 0, "human initial role == 0");
            CHECK(h.f.players[i].force_team == 0, "human force_team == 0");
            CHECK(h.f.players[i].traits == 0, "human initial traits == 0");
            CHECK(h.f.players[i].enemies == (1 << alpha), "human enemy mask is alpha only");
        }
    }
    int all_humans_mask = ((1 << 4) - 1) & ~(1 << alpha);
    CHECK(h.f.players[alpha].enemies == all_humans_mask, "alpha enemy mask is all humans");

    // Tick 1: all spawn
    for (int i = 0; i < 4; ++i) h.f.players[i].alive = 1;
    h.step_tick(1);
    CHECK(h.f.round_over == 0, "round active on tick 1");

    // Tick 2: Human 0 kills alpha zombie -> +1 zombie_kill_points
    h.f.players[alpha].alive = 0;
    h.f.players[alpha].killed_by = humans[0];
    h.step_tick(2);
    CHECK(h.f.players[humans[0]].score == 1, "human gets zombie_kill_points");
    CHECK(h.f.players[alpha].role == 6, "alpha remains alpha while dead");

    // Tick 3: Human 1 suicides (-1), Human 2 betrays Human 0 (-2)
    h.f.players[alpha].alive = 1; // alpha respawns
    h.f.players[humans[1]].alive = 0;
    h.f.players[humans[1]].killed_by = humans[1];
    h.f.players[humans[0]].alive = 0;
    h.f.players[humans[0]].killed_by = humans[2];
    h.step_tick(3);
    CHECK(h.f.players[humans[1]].score == -1, "suicide_points applied");
    CHECK(h.f.players[humans[2]].score == -2, "human betrayal_points applied");
    CHECK(h.f.players[humans[0]].role == 0, "betrayed human stays human");
    CHECK(h.f.players[humans[1]].role == 0, "suicided human stays human");

    // Tick 4: Environment death does not infect human
    h.f.players[humans[0]].alive = 1;
    h.f.players[humans[1]].alive = 1;
    h.f.players[humans[2]].alive = 0;
    h.f.players[humans[2]].killed_by = -1;
    h.step_tick(4);
    CHECK(h.f.players[humans[2]].role == 0, "environment death keeps human as human");

    // Tick 5: Alpha infects humans[0]
    h.f.players[humans[2]].alive = 1;
    h.f.players[humans[0]].alive = 0;
    h.f.players[humans[0]].killed_by = alpha;
    h.step_tick(5);
    CHECK(h.f.players[alpha].score == 2, "alpha gets infection_points (+2)");
    CHECK(h.f.players[humans[0]].role == 4, "converted zombie has role 4 (not alpha 6)");
    CHECK(h.f.players[humans[0]].force_team == 1, "converted zombie force_team == 1");
    CHECK(h.f.players[humans[0]].traits == 0x1, "converted zombie traits == zombie only (0x1)");
    CHECK(h.has_event(1, alpha, humans[0]), "infection event 1 emitted");
    CHECK(h.has_event(2, humans[0]), "converted zombie event 2 emitted");

    // Tick 6: Posthumous grenade from dead humans[0] kills humans[1] BEFORE humans[0] respawns -> betrayal, NOT infection!
    h.f.players[humans[1]].alive = 0;
    h.f.players[humans[1]].killed_by = humans[0];
    h.step_tick(6);
    CHECK(h.f.players[humans[1]].role == 0, "posthumous kill before zombie respawn does NOT infect");
    CHECK(h.f.players[humans[0]].score == -1, "posthumous kill scored as betrayal (1 - 2 = -1)");

    // Tick 7: humans[0] and humans[1] respawn; humans[0] is now active zombie on zombie_team_flags
    h.f.players[humans[0]].alive = 1;
    h.f.players[humans[1]].alive = 1;
    h.step_tick(7);
    int rem_humans = (1 << humans[1]) | (1 << humans[2]);
    CHECK(h.f.players[humans[0]].enemies == rem_humans, "respawned converted zombie enemies == remaining humans");
    CHECK((h.f.players[humans[0]].enemies & (1 << alpha)) == 0, "zombies are not enemies of each other");

    // Tick 8: humans[0] (now zombie) infects humans[1] -> humans[2] becomes Last Man Standing!
    h.f.players[humans[1]].alive = 0;
    h.f.players[humans[1]].killed_by = humans[0];
    h.step_tick(8);
    CHECK(h.f.players[humans[1]].role == 4, "humans[1] converted by respawned zombie");
    CHECK(h.f.players[humans[2]].role == 5, "humans[2] is Last Man Standing (role 5)");
    CHECK(h.f.players[humans[2]].traits == 0x4, "last man traits bit 2 set (0x4)");
    CHECK(h.has_event(4, humans[2], humans[2]), "last man standing event 4 emitted");

    // Tick 9: Zombie betrays zombie -> betrayal_points (-2)
    h.f.players[humans[1]].alive = 1;
    h.f.players[alpha].alive = 0;
    h.f.players[alpha].killed_by = humans[0];
    h.step_tick(9);
    CHECK(h.f.players[humans[0]].score == -1, "zombie betrayal_points applied (1 - 2 = -1)");

    // Tick 10: humans[0] infects final human humans[2] -> last man bonus (+5) to humans[2], round ends!
    h.f.players[alpha].alive = 1;
    h.f.players[humans[2]].alive = 0;
    h.f.players[humans[2]].killed_by = humans[0];
    h.step_tick(10);
    CHECK(h.f.players[humans[2]].score == 3, "final human gets last_man_bonus_points (-2 + 5 = 3)");
    CHECK(h.f.round_over == 1, "round ends when all humans infected");
}

static void test_safe_havens_and_time_limit() {
    Harness h;
    h.reset_match(3, 555u);
    h.f.seconds = 60;    // 1 minute = 1800 ticks
    h.f.options[1] = 1;  // sequential safe havens
    h.f.options[3] = 2;  // 1 initial zombie
    h.f.options[4] = 2;  // move every 2 seconds = 60 ticks
    h.f.options[7] = 3;  // safe_haven_arrival_points = +3
    h.f.options[10] = 5; // last_man_bonus_points = +5

    // 3 havens out of sequence order: zone 0 seq 3, zone 1 seq 1, zone 2 seq 2
    h.f.zone_count = 3;
    int seqs[3] = {3, 1, 2};
    for (int z = 0; z < 3; ++z) {
        h.f.zones[z].kind = 19; // _multiplayer_object_type_infection_haven
        h.f.zones[z].team = 8;  // neutral
        h.f.zones[z].sequence = seqs[z];
    }

    h.begin_round(0);
    int alpha = h.first_with_role(6);
    int human = (alpha + 1) % 3;
    CHECK(h.f.zones[1].active == 1 && h.f.zones[0].active == 0 && h.f.zones[2].active == 0,
          "sequential safe haven starts at lowest spawn_sequence (zone 1)");

    for (int i = 0; i < 3; ++i) h.f.players[i].alive = 1;
    // Human and alpha both enter zone 1 on tick 1
    h.f.zones[1].inside = (1u << human) | (1u << alpha);
    h.step_tick(1);
    CHECK(h.f.players[human].score == 3, "human gets safe_haven_arrival_points on entry");
    CHECK(h.f.players[human].traits == 0x8, "human gets safe_haven_defender_traits (bit 3)");
    CHECK(h.f.players[alpha].score == 0, "zombie does NOT get safe_haven_arrival_points");
    CHECK(h.f.players[alpha].traits == 0x3, "zombie does NOT get defender traits");

    // Staying inside on tick 2 does NOT award arrival points again
    h.step_tick(2);
    CHECK(h.f.players[human].score == 3, "staying in haven does not re-award arrival points");

    // Advance to tick 60 -> haven moves from zone 1 (seq 1) to zone 2 (seq 2)
    h.f.zones[1].inside = 0;
    for (int t = 3; t <= 60; ++t) h.step_tick(t);
    CHECK(h.f.zones[2].active == 1 && h.f.zones[1].active == 0,
          "haven moves sequentially to zone 2 (seq 2) after 60 ticks");

    // Advance another 60 ticks -> zone 0 (seq 3)
    for (int t = 61; t <= 120; ++t) h.step_tick(t);
    CHECK(h.f.zones[0].active == 1 && h.f.zones[2].active == 0,
          "haven moves sequentially to zone 0 (seq 3) after 120 ticks");

    // Infect the other human so `human` is Last Man Standing inside haven -> traits 0xC (bits 2 and 3)
    int other_human = (alpha + 2) % 3;
    h.f.players[other_human].alive = 0;
    h.f.players[other_human].killed_by = alpha;
    h.f.zones[0].inside = (1u << human);
    h.step_tick(121);
    CHECK(h.f.players[human].role == 5, "last man role 5");
    CHECK(h.f.players[human].traits == 0xC, "last man inside haven gets both last_human and defender traits (0xC)");

    // Jump to time limit tick 1800 -> round ends and last man gets +5 bonus
    int score_before = h.f.players[human].score;
    h.f.players[other_human].alive = 1;
    h.step_tick(1800);
    CHECK(h.f.round_over == 1, "round ends at time limit");
    CHECK(h.f.players[human].score == score_before + 5, "last man bonus awarded on time limit expiry");
}

static void test_next_zombie_modes() {
    // Mode 0: Winner becomes next alpha zombie
    {
        Harness h;
        h.reset_match(4, 200u);
        h.f.options[2] = 0; // winner
        h.f.options[3] = 2; // 1 zombie
        h.begin_round(0);
        int alpha = h.first_with_role(6);
        int top_human = (alpha + 1) % 4;
        for (int i = 0; i < 4; ++i) h.f.players[i].alive = 1;
        // top_human kills alpha 3 times -> score 3
        for (int t = 1; t <= 3; ++t) {
            h.f.players[alpha].alive = 0;
            h.f.players[alpha].killed_by = top_human;
            h.step_tick(t * 2 - 1);
            h.f.players[alpha].alive = 1;
            h.step_tick(t * 2);
        }
        CHECK(h.f.players[top_human].score == 3, "top_human has highest score 3");
        h.begin_round(1);
        CHECK(h.first_with_role(6) == top_human, "next_zombie=0 (winner) picks highest scorer for round 1");
    }

    // Mode 1: Chump (first infected human) becomes next alpha zombie
    {
        Harness h;
        h.reset_match(4, 300u);
        h.f.options[2] = 1; // chump
        h.f.options[3] = 2; // 1 zombie
        h.begin_round(0);
        int alpha = h.first_with_role(6);
        int chump = (alpha + 1) % 4;
        int second = (alpha + 2) % 4;
        int third = (alpha + 3) % 4;
        for (int i = 0; i < 4; ++i) h.f.players[i].alive = 1;
        h.step_tick(1);
        // chump infected at tick 60 (2s)
        h.f.players[chump].alive = 0;
        h.f.players[chump].killed_by = alpha;
        h.step_tick(60);
        // second infected at tick 150 (5s)
        h.f.players[chump].alive = 1;
        h.f.players[second].alive = 0;
        h.f.players[second].killed_by = alpha;
        h.step_tick(150);
        // third infected at tick 300 (10s) -> round ends
        h.f.players[second].alive = 1;
        h.f.players[third].alive = 0;
        h.f.players[third].killed_by = alpha;
        h.step_tick(300);
        CHECK(h.f.round_over == 1, "round 0 ended");
        h.begin_round(1);
        CHECK(h.first_with_role(6) == chump, "next_zombie=1 (chump) picks first infected human for round 1");
    }

    // Mode 2: Unchanged keeps same alpha zombie
    {
        Harness h;
        h.reset_match(4, 400u);
        h.f.options[2] = 2; // unchanged
        h.f.options[3] = 2; // 1 zombie
        h.begin_round(0);
        int alpha = h.first_with_role(6);
        for (int i = 0; i < 4; ++i) h.f.players[i].alive = 1;
        h.step_tick(1);
        h.begin_round(1);
        CHECK(h.first_with_role(6) == alpha, "next_zombie=2 (unchanged) keeps same alpha for round 1");
    }

    // Mode 3: Random prefers non-previous alpha zombies
    {
        Harness h;
        h.reset_match(4, 500u);
        h.f.options[2] = 3; // random
        h.f.options[3] = 2; // 1 zombie
        h.begin_round(0);
        int alpha0 = h.first_with_role(6);
        for (int i = 0; i < 4; ++i) h.f.players[i].alive = 1;
        h.step_tick(1);
        h.begin_round(1);
        int alpha1 = h.first_with_role(6);
        CHECK(alpha1 >= 0 && alpha1 != alpha0, "next_zombie=3 (random) prefers non-previous alpha");
    }
}

static void test_sprees_and_random_havens() {
    Harness h;
    h.reset_match(8, 999u);
    h.f.options[1] = 2; // random safe havens
    h.f.options[3] = 2; // 1 initial zombie
    h.f.options[4] = 1; // move every 1s = 30 ticks
    h.f.zone_count = 3;
    for (int z = 0; z < 3; ++z) {
        h.f.zones[z].kind = 19;
        h.f.zones[z].team = 8;
        h.f.zones[z].sequence = z;
    }
    h.begin_round(0);
    int alpha = h.first_with_role(6);
    int hunter = (alpha + 1) % 8;
    for (int i = 0; i < 8; ++i) h.f.players[i].alive = 1;
    h.step_tick(1);

    // 5 zombie kills in one life -> event 29 (Zombie Killing Spree)
    bool saw_zk_spree = false;
    for (int k = 0; k < 5; ++k) {
        h.f.players[alpha].alive = 0;
        h.f.players[alpha].killed_by = hunter;
        h.step_tick(2 + k * 2);
        if (h.has_event(29, hunter, alpha)) saw_zk_spree = true;
        h.f.players[alpha].alive = 1;
        h.step_tick(3 + k * 2);
    }
    CHECK(saw_zk_spree, "5 zombie kills in one life emits event 29");

    // 5 infections in one life -> event 27 (Infection Spree)
    bool saw_inf_spree = false;
    int infected_count = 0;
    for (int i = 0; i < 8 && infected_count < 5; ++i) {
        if (i == alpha) continue;
        h.f.players[i].alive = 0;
        h.f.players[i].killed_by = alpha;
        h.step_tick(20 + infected_count);
        if (h.has_event(27, alpha, i)) saw_inf_spree = true;
        ++infected_count;
    }
    CHECK(saw_inf_spree, "5 infections in one life emits event 27");

    // Random haven movement never picks the same zone consecutively when count > 1.
    // 16 step_tick calls have run so far; run 14 more so 30 ticks (1s) have elapsed.
    int prev_active = -1;
    for (int z = 0; z < 3; ++z) if (h.f.zones[z].active) prev_active = z;
    CHECK(prev_active == 0, "random haven starts at first zone in sequence");
    for (int t = 25; t < 39; ++t) h.step_tick(t);
    int next_active = -1;
    for (int z = 0; z < 3; ++z) if (h.f.zones[z].active) next_active = z;
    CHECK(next_active >= 0 && next_active != prev_active, "random haven moves to a different zone");
}

int main() {
    test_initial_zombie_counts();
    test_conversions_traits_relationships_and_scoring();
    test_safe_havens_and_time_limit();
    test_next_zombie_modes();
    test_sprees_and_random_havens();
    if (g_failures == 0) {
        std::printf("ALL INFECTION BEHAVIORAL TESTS PASSED\n");
        return 0;
    }
    std::fprintf(stderr, "%d FAILURE(S)\n", g_failures);
    return 1;
}
"""


def verify_standalone_behavior(root: Path, clang: str, tmpdir: Path) -> None:
    expanded = expand_templates(["objective_frame.cpp.in", "objective_infection.cpp.in"], root)
    test_cpp = tmpdir / "test_infection_harness.cpp"
    test_exe = tmpdir / "test_infection_harness.exe"
    test_cpp.write_text(expanded + "\n" + HARNESS_CPP, encoding="utf8")

    cmd = [
        clang,
        "--target=x86_64-pc-windows-msvc",
        "-O2",
        "-std=c++17",
        "-fno-exceptions",
        "-fno-rtti",
        "-ffp-contract=off",
        "-fms-extensions",
        "-Werror",
        str(test_cpp),
        "-o",
        str(test_exe),
    ]
    res = subprocess.run(cmd, check=False, capture_output=True, text=True)
    if res.returncode != 0:
        print(res.stdout)
        print(res.stderr)
        raise RuntimeError("Failed to compile standalone behavioral test harness")

    run = subprocess.run([str(test_exe)], check=False, capture_output=True, text=True)
    print(run.stdout.strip())
    if run.stderr.strip():
        print(run.stderr.strip())
    if run.returncode != 0:
        raise RuntimeError(f"Behavioral tests failed with exit code {run.returncode}")


def main() -> None:
    root = find_h3_source()
    llvm_bin = find_llvm_bin()
    clang = clang_exe(llvm_bin)
    print(f"H3_SOURCE: {root}")
    print(f"clang++:   {clang}")

    print("\n1. Verifying Infection .bin variant decodes...")
    verify_bin_decodes()

    SCRATCH.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="infection_verify_", dir=str(SCRATCH)) as td:
        tmpdir = Path(td)
        print("\n2. Verifying combined TU compile (-Werror, MSVC + WASM)...")
        verify_combined_compile(root, clang, tmpdir)

        print("\n3. Verifying standalone behavioral test suite...")
        verify_standalone_behavior(root, clang, tmpdir)

    print("\nALL VERIFICATION CHECKS PASSED.")


if __name__ == "__main__":
    main()
