#!/usr/bin/env python3
"""Verify Halo 3 Oddball (engine_type 3) variant decoding, native+WASM builds, and runtime behavior."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "tools"
NATIVE = ROOT / "crates/h3-sim/native"
BUILD_RS = ROOT / "crates/h3-sim/build.rs"

sys.path.insert(0, str(TOOLS))
import objective_oddball
import swat


def find_h3_source() -> Path:
    env = os.environ.get("H3_SOURCE")
    if env:
        p = Path(env).resolve()
        if (p / "source").is_dir():
            return p
    local = ROOT.parent / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    default = home / "tmp/halo3-decomp-ref"
    assert (default / "source").is_dir(), f"Missing Halo 3 decomp at {default}"
    return default.resolve()


def find_clang() -> Path:
    env = os.environ.get("H3_LLVM_BIN")
    if env:
        p = Path(env) / ("clang++.exe" if os.name == "nt" else "clang++")
        if p.is_file():
            return p
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    p = home / "tools/emsdk/upstream/bin" / ("clang++.exe" if os.name == "nt" else "clang++")
    assert p.is_file(), f"Missing clang++ at {p}"
    return p


def expand_templates(h3_source: Path, template_names: list[str]) -> str:
    """Expand @source directives using the exact logic from crates/h3-sim/build.rs."""
    out: list[str] = []
    for name in template_names:
        template = NATIVE / name
        out.append(f'#line 1 "{name}"\n')
        for idx, line in enumerate(template.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                res = subprocess.run(
                    [sys.executable, str(TOOLS / "reclaimer_modes.py"), "--cpp"],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                out.append(res.stdout)
                out.append(f'#line {idx + 2} "{name}"\n')
            elif line.startswith("// @source "):
                args = line[len("// @source ") :]
                parts = args.split("|")
                path_s, start, end = parts[0], parts[1], parts[2]
                file_path = h3_source / path_s
                body = file_path.read_text(encoding="utf8").replace("\r\n", "\n")
                matches = body.count(start)
                assert matches == 1, f"expected one {start!r} in {path_s}, found {matches}"
                offset = body.index(start)
                rest = body[offset:]
                if end == "}":
                    n = rest.index("\n}") + 2
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    assert indent.strip() == "", f"unaligned {start!r} in {path_s}"
                    end_tok = f"\n{indent}}}"
                    n = rest.index(end_tok) + len(end_tok)
                elif end == ";":
                    n = rest.index(";") + 1
                elif end == "":
                    n = rest.index("\n")
                else:
                    assert end in rest, f"missing {end!r} after {start!r} in {path_s}"
                    n = rest.index(end)
                fragment = rest[:n]
                start_line = body[:offset].count("\n") + 1
                out.append(f'#line {start_line} "{path_s}"\n{fragment}\n#line {idx + 2} "{name}"\n')
            else:
                out.append(line + "\n")
    return "".join(out)


def read_build_rs_templates() -> list[str]:
    text = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for name in \[(.*?)\]", text, re.DOTALL)
    assert m, "Could not find template list in build.rs"
    names = re.findall(r'"([^"]+\.cpp\.in)"', m.group(1))
    if "objective_frame.cpp.in" not in names:
        names.append("objective_frame.cpp.in")
    if "objective_oddball.cpp.in" not in names:
        names.append("objective_oddball.cpp.in")
    return names


def verify_variants() -> dict[str, dict]:
    tables = swat._load_tag_tables()
    gv_dir = swat.MCC / "halo3/game_variants"
    expected = {
        "oddball-0_010.bin": ("oddball", False, 0, 50, 1, 1, 3, 30),
        "oddball-1_010.bin": ("team_oddball", True, 0, 100, 1, 1, 3, 30),
        "oddball-2_010.bin": ("lowball", True, 1, 25, 1, 1, 3, 30),
        "oddball-3_010.bin": ("ninja_ball", False, 0, 100, 1, 1, 3, 30),
        "oddball-4_010.bin": ("rocketball", False, 0, 50, 1, 1, 3, 30),
    }
    decoded: dict[str, dict] = {}
    for fname, (exp_name, exp_teams, exp_tsm, exp_stw, exp_cp, exp_bc, exp_bsd, exp_bird) in expected.items():
        v = swat.decode_variant(gv_dir / fname, tables, objective_oddball.ENGINE_TYPE, objective_oddball.decode)
        assert v["metadata"]["name"] == exp_name, (fname, v["metadata"]["name"], exp_name)
        assert v["misc"]["teams_enabled"] == exp_teams, fname
        assert v["misc"]["team_scoring_method"] == exp_tsm, fname
        obj = v["objective"]
        assert obj["score_to_win"] == exp_stw, fname
        assert obj["sudden_death"] == 0, fname
        assert obj["symmetric"] is True, fname
        assert len(obj["options"]) == 10 and len(obj["options"]) <= 32, fname
        assert len(obj["traits"]) == 1, fname
        f = obj["fields"]
        assert f["score_to_win"] == exp_stw, fname
        assert f["carrying_points"] == exp_cp, fname
        assert f["ball_count"] == exp_bc, fname
        assert f["ball_spawn_delay"] == exp_bsd, fname
        assert f["ball_inactive_respawn_delay"] == exp_bird, fname
        assert f["carrier_traits"]["appearance"]["waypoint"] == 3, fname
        decoded[fname] = v
        print(f"  [OK] {fname}: {exp_name} (teams={exp_teams}, tsm={exp_tsm}, win={exp_stw}, bits={v['bits_read']}/{v['payload_bytes']*8})")

    hardcore = gv_dir / "h3_4v4_hardcoreBall_250points.bin"
    if hardcore.is_file():
        v = swat.decode_variant(hardcore, tables, objective_oddball.ENGINE_TYPE, objective_oddball.decode)
        assert v["objective"]["score_to_win"] == 250
        print(f"  [OK] {hardcore.name}: {v['metadata']['name']} (win=250, bits={v['bits_read']}/{v['payload_bytes']*8})")

    return decoded


def verify_compiles(clang: Path, h3_source: Path, tmp: Path) -> None:
    templates = read_build_rs_templates()
    unit_src = expand_templates(h3_source, templates)
    cpp_path = tmp / "combined_source_port.cpp"
    cpp_path.write_text(unit_src, encoding="utf8")
    for target in ("x86_64-pc-windows-msvc", "wasm32-unknown-unknown"):
        obj_path = tmp / f"combined_{target}.o"
        cmd = [
            str(clang),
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
            raise RuntimeError(f"Compile failed for {target}")
        print(f"  [OK] Combined TU compiled cleanly with -Werror for {target} ({obj_path.stat().st_size} bytes)")


HARNESS_CPP = r"""
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>

#define CHECK(cond) do { \
    if (!(cond)) { \
        std::fprintf(stderr, "FAIL at line %d: %s\n", __LINE__, #cond); \
        std::exit(1); \
    } \
} while (0)

struct Sim {
    alignas(16) unsigned char mem[32768];
    match_io::Frame io;
    int team_scoring_method;

    void reset(const int opts[10], int teams, int tsm, int player_count, int zone_count, unsigned seed = 0x12345678u) {
        std::memset(mem, 0, sizeof(mem));
        std::memset(&io, 0, sizeof(io));
        team_scoring_method = tsm;
        io.engine = 3;
        io.initialize = 1;
        io.tick = 0;
        io.round = 0;
        io.seed = seed;
        io.player_count = player_count;
        io.zone_count = zone_count;
        io.teams = teams;
        io.winning_team = -1;
        for (int i = 0; i < 10; ++i) io.options[i] = opts[i];
        for (int i = 0; i < player_count; ++i) {
            io.players[i].team = teams ? (i % 2) : i;
            io.players[i].alive = 0;
            io.players[i].killed_by = -2;
            io.players[i].force_team = -1;
            io.players[i].enemies = -1;
        }
        for (int z = 0; z < zone_count; ++z) {
            io.zones[z].kind = 14;
            io.zones[z].team = 8;
            io.zones[z].sequence = z;
            io.zones[z].pos[0] = (float)(z * 10);
            io.zones[z].pos[1] = 0.0f;
            io.zones[z].pos[2] = 0.0f;
        }
        h3_objective_oddball(&io, mem);
        io.initialize = 0;
        for (int i = 0; i < player_count; ++i) {
            io.players[i].alive = 1;
            io.players[i].spawned = 1;
        }
    }

    void tick() {
        io.tick += 1;
        io.event_count = 0;
        for (int i = 0; i < io.player_count; ++i) {
            io.players[i].traits = 0;
            io.players[i].force_team = -1;
            io.players[i].role = 0;
            io.players[i].enemies = -1;
        }
        h3_objective_oddball(&io, mem);
        // Simulate parent team_scoring_method when custom_team_score == 0
        if (io.teams && io.custom_team_score == 0) {
            for (int t = 0; t < 2; ++t) {
                if (team_scoring_method == 0) {
                    int s = 0;
                    for (int i = 0; i < io.player_count; ++i)
                        if (io.players[i].team == t) s += io.players[i].score;
                    io.team_score[t] = s;
                } else if (team_scoring_method == 1) {
                    int mn = 0x7fffffff;
                    bool any = false;
                    for (int i = 0; i < io.player_count; ++i)
                        if (io.players[i].team == t) {
                            if (io.players[i].score < mn) mn = io.players[i].score;
                            any = true;
                        }
                    io.team_score[t] = any ? mn : 0;
                } else if (team_scoring_method == 2) {
                    int mx = -0x7fffffff;
                    bool any = false;
                    for (int i = 0; i < io.player_count; ++i)
                        if (io.players[i].team == t) {
                            if (io.players[i].score > mx) mx = io.players[i].score;
                            any = true;
                        }
                    io.team_score[t] = any ? mx : 0;
                }
            }
        }
        // Clear one-shot inputs
        for (int i = 0; i < io.player_count; ++i) {
            io.players[i].killed_by = -2;
            io.players[i].drop = 0;
        }
    }

    bool has_event(int code, int cause = -99) const {
        for (int i = 0; i < io.event_count; ++i) {
            if (io.events[i][0] == code && (cause == -99 || io.events[i][1] == cause)) return true;
        }
        return false;
    }
};

static void test_shipped_ffa_and_hold_score() {
    // oddball-0_010.bin: auto=0, fx=0, win=50, carry=1, kill=0, bkill=0, ckill=0, count=1, spawn=3, inactive=30
    int opts[10] = {0, 0, 50, 1, 0, 0, 0, 1, 3, 30};
    Sim s;
    s.reset(opts, 0, 0, 4, 3);
    CHECK(s.has_event(0));
    CHECK(s.io.items[0].kind == 2);
    CHECK(s.io.items[0].state == 0);

    // 89 ticks: still waiting for 3s (90 ticks) spawn delay
    for (int t = 1; t < 90; ++t) {
        s.tick();
        CHECK(s.io.items[0].state == 0);
    }
    // Tick 90: spawns at zone 0 (lowest spawn_sequence)
    s.tick();
    CHECK(s.io.items[0].state == 1);
    CHECK(s.io.items[0].home == 0);
    CHECK(s.io.items[0].pos[0] == 0.0f);
    CHECK(s.has_event(1));
    CHECK(s.io.items[0].eligible == 0xFu);

    // Touching without interact should NOT pick up when auto_ball_pickup == 0
    s.io.items[0].touching = 1u << 1;
    s.tick();
    CHECK(s.io.items[0].state == 1);
    CHECK(s.io.items[0].carrier == -1);
    CHECK(s.io.players[1].role == 0);
    CHECK(s.io.players[1].traits == 0);

    // Interact picks up ball, emits event 2, grants carrier role & traits bit 0
    s.io.players[1].interact = 1;
    s.tick();
    s.io.players[1].interact = 0;
    s.io.items[0].touching = 0;
    CHECK(s.io.items[0].state == 2);
    CHECK(s.io.items[0].carrier == 1);
    CHECK(s.io.players[1].role == 1);
    CHECK(s.io.players[1].traits == 1);
    CHECK(s.io.players[0].role == 0);
    CHECK(s.io.players[0].traits == 0);
    CHECK(s.has_event(2, 1));
    CHECK(s.io.players[1].score == 0);

    // Hold for 28 more ticks (total 29 ticks held): still 0 points
    for (int i = 0; i < 28; ++i) s.tick();
    CHECK(s.io.players[1].score == 0);

    // 30th tick of holding: +1 point!
    s.tick();
    CHECK(s.io.players[1].score == 1);

    // Hold for 24 more seconds (24 * 30 = 720 ticks) -> score == 25 -> 25 points to win (event 7)!
    bool saw_25 = false, saw_10 = false;
    for (int i = 0; i < 24 * 30; ++i) {
        s.tick();
        if (s.has_event(7, 1)) saw_25 = true;
    }
    CHECK(s.io.players[1].score == 25);
    CHECK(saw_25);

    // Hold for 15 more seconds -> score == 40 -> 10 points to win (event 6)!
    for (int i = 0; i < 15 * 30; ++i) {
        s.tick();
        if (s.has_event(6, 1)) saw_10 = true;
    }
    CHECK(s.io.players[1].score == 40);
    CHECK(saw_10);

    // Drop ball away from spawn
    s.io.players[1].pos[0] = 5.0f;
    s.io.players[1].drop = 1;
    s.io.items[0].touching = 1u << 1; // even if still touching, shouldn't re-pick on same tick
    s.tick();
    s.io.items[0].touching = 0;
    CHECK(s.io.items[0].state == 3);
    CHECK(s.io.items[0].carrier == -1);
    CHECK(s.io.players[1].role == 0);
    CHECK(s.io.players[1].traits == 0);
    CHECK(s.has_event(3, 1));

    // Inactive respawn timer: 30s = 900 ticks (1 tick already ran on drop tick -> 899 more ticks)
    for (int i = 0; i < 898; ++i) {
        s.tick();
        CHECK(s.io.items[0].state == 3);
        CHECK(s.io.items[0].progress > 0.0f && s.io.items[0].progress < 1.0f);
    }
    s.tick();
    CHECK(s.has_event(4));
    CHECK(s.io.items[0].state == 1);
    CHECK(s.io.items[0].pos[0] == 0.0f);
    CHECK(s.io.items[0].progress == 0.0f);
    std::printf("  [OK] test_shipped_ffa_and_hold_score\n");
}

static void test_lowball_team_scoring() {
    // oddball-2_010.bin (lowball): teams=1, tsm=1 (minimum), win=25, carry=1, count=1, spawn=0, inactive=30
    int opts[10] = {1, 0, 25, 1, 0, 0, 0, 1, 0, 30};
    Sim s;
    s.reset(opts, 1, 1, 4, 2); // players 0,2 on team 0; players 1,3 on team 1
    s.tick(); // spawn ball
    CHECK(s.io.items[0].state == 1);

    // Player 0 picks up (auto pickup enabled) and scores 15 points while teammate 2 has 0
    s.io.items[0].touching = 1u << 0;
    s.tick();
    s.io.items[0].touching = 0;
    bool premature_10 = false;
    for (int i = 0; i < 15 * 30 - 1; ++i) {
        s.tick();
        if (s.has_event(6)) premature_10 = true;
    }
    CHECK(s.io.players[0].score == 15);
    CHECK(s.io.players[2].score == 0);
    CHECK(s.io.team_score[0] == 0);
    CHECK(!premature_10);

    // Player 0 drops, teammate 2 picks up and scores 15 points -> team min reaches 15 -> event 6!
    s.io.players[0].drop = 1;
    s.tick();
    s.io.items[0].touching = 1u << 2;
    s.tick();
    s.io.items[0].touching = 0;
    bool saw_10_at_min_15 = false;
    for (int i = 0; i < 15 * 30 - 1; ++i) {
        s.tick();
        if (s.has_event(6, 2)) saw_10_at_min_15 = true;
    }
    CHECK(s.io.players[2].score == 15);
    CHECK(s.io.team_score[0] == 15);
    CHECK(saw_10_at_min_15);
    std::printf("  [OK] test_lowball_team_scoring\n");
}

static void test_multiball_and_oob() {
    // 3 balls, auto pickup, spawn delay 2s (60 ticks), inactive 5s
    int opts[10] = {1, 1, 100, 2, 0, 0, 0, 3, 2, 5};
    Sim s;
    s.reset(opts, 0, 0, 4, 3);
    for (int i = 0; i < 59; ++i) s.tick();
    CHECK(s.io.items[0].state == 0 && s.io.items[1].state == 0 && s.io.items[2].state == 0);

    // Tick 60: all 3 balls spawn at distinct zones 0, 1, 2
    s.tick();
    CHECK(s.io.items[0].state == 1 && s.io.items[0].home == 0);
    CHECK(s.io.items[1].state == 1 && s.io.items[1].home == 1);
    CHECK(s.io.items[2].state == 1 && s.io.items[2].home == 2);

    // Player 0 touches ball 0 and ball 1: can only carry ONE ball
    s.io.items[0].touching = 1u << 0;
    s.io.items[1].touching = (1u << 0) | (1u << 1);
    s.tick();
    s.io.items[0].touching = 0;
    s.io.items[1].touching = 0;
    CHECK(s.io.items[0].carrier == 0);
    CHECK(s.io.items[1].carrier == 1);
    CHECK(s.io.players[0].role == 1 && s.io.players[0].traits == 1);
    CHECK(s.io.players[1].role == 1 && s.io.players[1].traits == 1);
    CHECK(s.io.players[2].role == 0 && s.io.players[2].traits == 0);

    // Both carriers score +2 after 30 ticks
    for (int i = 0; i < 29; ++i) s.tick();
    CHECK(s.io.players[0].score == 2);
    CHECK(s.io.players[1].score == 2);

    // Ball 2 falls outside map -> deleted, then respawns after 60 ticks
    s.io.items[2].outside = 1;
    s.tick();
    s.io.items[2].outside = 0;
    CHECK(s.io.items[2].state == 0);
    for (int i = 0; i < 59; ++i) {
        s.tick();
        CHECK(s.io.items[2].state == 0);
    }
    s.tick();
    CHECK(s.io.items[2].state == 1);
    CHECK(s.has_event(1));
    std::printf("  [OK] test_multiball_and_oob\n");
}

static void test_kill_scoring_and_round_reinit() {
    // kill_points=1, ball_kill_points=3, carrier_kill_points=5
    int opts[10] = {1, 0, 100, 1, 1, 3, 5, 1, 0, 30};
    Sim s;
    s.reset(opts, 1, 0, 4, 2); // team 0: p0, p2; team 1: p1, p3
    s.tick(); // ball spawns
    s.io.items[0].touching = 1u << 0;
    s.tick(); // p0 picks up ball
    s.io.items[0].touching = 0;
    CHECK(s.io.items[0].carrier == 0);

    // A projectile released before the pickup does not earn the melee bonus.
    {
        Sim projectile;
        projectile.reset(opts, 1, 0, 4, 2);
        projectile.tick();
        projectile.io.items[0].touching = 1u;
        projectile.tick();
        CHECK(projectile.io.items[0].carrier == 0);
        projectile.io.players[1].alive = 0;
        projectile.io.players[1].killed_by = 0;
        projectile.tick();
        CHECK(projectile.io.players[0].score == 1);
        CHECK(projectile.io.team_score[0] == 1);
    }
    // Ball carrier p0 kills enemy p1 -> kill_points (1) + ball_kill_points (3) = +4
    s.io.players[1].alive = 0;
    s.io.players[1].killed_by = 0;
    s.io.melee_kills = 1u << 1;
    s.tick();
    s.io.melee_kills = 0;
    CHECK(s.io.players[0].score == 4);
    CHECK(s.io.team_score[0] == 4);

    // Enemy p3 kills ball carrier p0 -> kill_points (1) + carrier_kill_points (5) = +6, and p0 drops ball!
    s.io.players[0].alive = 0;
    s.io.players[0].killed_by = 3;
    s.tick();
    CHECK(s.io.players[3].score == 6);
    CHECK(s.io.team_score[1] == 6);
    CHECK(s.io.items[0].state == 3);
    CHECK(s.io.items[0].carrier == -1);
    CHECK(s.io.players[0].role == 0 && s.io.players[0].traits == 0);

    // Teamkill (p3 kills teammate p1) awards 0 points
    s.io.players[1].alive = 0;
    s.io.players[1].killed_by = 3;
    s.tick();
    CHECK(s.io.players[3].score == 6);

    // Round reinit clears state cleanly
    s.io.initialize = 1;
    s.io.round = 1;
    s.io.tick = 0;
    s.io.event_count = 0;
    h3_objective_oddball(&s.io, s.mem);
    CHECK(s.io.items[0].state == 0);
    CHECK(s.io.items[0].carrier == -1);
    CHECK(s.has_event(0));
    std::printf("  [OK] test_kill_scoring_and_round_reinit\n");
}

static void test_team_oddball_and_inactive_boundary() {
    // oddball-1_010.bin (team_oddball): teams=1, tsm=0 (sum), win=100, carry=1, count=1, spawn=3, inactive=30
    int opts[10] = {0, 0, 100, 1, 0, 0, 0, 1, 3, 30};
    Sim s;
    s.reset(opts, 1, 0, 4, 2); // team 0: p0, p2; team 1: p1, p3
    for (int i = 0; i < 90; ++i) s.tick();
    CHECK(s.io.items[0].state == 1);

    // Ball knocked away from spawn without pickup (dist^2 = 1.0 > 0.25) -> inactive timer resets after 900 ticks
    s.io.items[0].pos[0] = 1.0f;
    for (int i = 0; i < 899; ++i) {
        s.tick();
        CHECK(s.io.items[0].state == 3);
    }
    s.tick();
    CHECK(s.has_event(4));
    CHECK(s.io.items[0].state == 1);
    CHECK(s.io.items[0].pos[0] == 0.0f);

    // Pick up and drop right AT spawn (dist = 0.2 <= 0.5) -> timer must stay 0 and never reset
    s.io.items[0].touching = 1u << 0;
    s.io.players[0].interact = 1;
    s.tick();
    s.io.players[0].interact = 0;
    s.io.items[0].touching = 0;
    s.io.players[0].pos[0] = 0.2f;
    s.io.players[0].drop = 1;
    s.tick();
    for (int i = 0; i < 950; ++i) {
        s.tick();
        CHECK(!s.has_event(4));
        CHECK(s.io.items[0].progress == 0.0f);
    }

    // Team sum scoring: p0 holds 30s (30 pts), p2 holds 60s (60 pts) -> team_score[0] == 90, fires 50/25/10-to-win!
    s.io.items[0].touching = 1u << 0;
    s.io.players[0].interact = 1;
    s.tick();
    s.io.players[0].interact = 0;
    s.io.items[0].touching = 0;
    for (int i = 0; i < 30 * 30 - 1; ++i) s.tick();
    CHECK(s.io.players[0].score == 30);
    CHECK(s.io.team_score[0] == 30);

    s.io.players[0].drop = 1;
    s.tick();
    s.io.items[0].touching = 1u << 2;
    s.io.players[2].interact = 1;
    s.tick();
    s.io.players[2].interact = 0;
    s.io.items[0].touching = 0;
    bool saw_50 = false, saw_25 = false, saw_10 = false;
    for (int i = 0; i < 60 * 30 - 1; ++i) {
        s.tick();
        if (s.has_event(8, 2)) saw_50 = true;
        if (s.has_event(7, 2)) saw_25 = true;
        if (s.has_event(6, 2)) saw_10 = true;
    }
    CHECK(s.io.players[2].score == 60);
    CHECK(s.io.team_score[0] == 90);
    CHECK(saw_50 && saw_25 && saw_10);
    std::printf("  [OK] test_team_oddball_and_inactive_boundary\n");
}

static void test_spawn_tiebreak_and_trade_kill() {
    int opts[10] = {1, 0, 100, 1, 1, 2, 4, 1, 0, 30};
    Sim s;
    s.reset(opts, 0, 0, 2, 3, 0xCAFEBABEu);
    // Zone 0 is non-oddball (kind 18 = KOTH hill) -> must be ignored
    s.io.zones[0].kind = 18;
    s.io.zones[0].sequence = 0;
    // Zones 1 and 2 are oddball spawns tied at sequence 1
    s.io.zones[1].kind = 14;
    s.io.zones[1].sequence = 1;
    s.io.zones[2].kind = 14;
    s.io.zones[2].sequence = 1;
    unsigned seed_before = s.io.seed;
    s.tick();
    CHECK(s.io.items[0].state == 1);
    CHECK(s.io.items[0].home == 1 || s.io.items[0].home == 2);
    CHECK(s.io.seed != seed_before);

    // P0 picks up ball
    s.io.items[0].touching = 1u << 0;
    s.tick();
    s.io.items[0].touching = 0;
    CHECK(s.io.items[0].carrier == 0);

    // Simultaneous kill trade: P0 (carrier) and P1 kill each other on the same tick
    s.io.players[0].alive = 0;
    s.io.players[0].killed_by = 1;
    s.io.players[1].alive = 0;
    s.io.players[1].killed_by = 0;
    s.io.melee_kills = 1u << 1;
    s.tick();
    s.io.melee_kills = 0;
    CHECK(s.io.players[0].score == 3); // kill(1) + ball_kill(2)
    CHECK(s.io.players[1].score == 5); // kill(1) + carrier_kill(4)
    CHECK(s.io.items[0].state == 3);
    CHECK(s.io.items[0].carrier == -1);
    std::printf("  [OK] test_spawn_tiebreak_and_trade_kill\n");
}

int main() {
    test_shipped_ffa_and_hold_score();
    test_lowball_team_scoring();
    test_multiball_and_oob();
    test_kill_scoring_and_round_reinit();
    test_team_oddball_and_inactive_boundary();
    test_spawn_tiebreak_and_trade_kill();
    std::printf("ALL ODDBALL BEHAVIORAL TESTS PASSED\n");
    return 0;
}
"""


def verify_behavior(clang: Path, h3_source: Path, tmp: Path) -> None:
    unit_src = expand_templates(h3_source, ["objective_frame.cpp.in", "objective_oddball.cpp.in"])
    test_cpp = tmp / "test_objective_oddball.cpp"
    test_exe = tmp / ("test_objective_oddball.exe" if os.name == "nt" else "test_objective_oddball")
    test_cpp.write_text(unit_src + "\n" + HARNESS_CPP, encoding="utf8")
    cmd = [
        str(clang),
        "-O2",
        "-std=c++17",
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
        raise RuntimeError("Behavioral test compile failed")
    run = subprocess.run([str(test_exe)], check=False, capture_output=True, text=True)
    print(run.stdout, end="")
    if run.returncode != 0:
        print(run.stderr, end="")
        raise RuntimeError(f"Behavioral test failed with exit code {run.returncode}")


def main() -> None:
    h3_source = find_h3_source()
    clang = find_clang()
    print("1. Verifying shipped Oddball .bin decodes...")
    verify_variants()
    with tempfile.TemporaryDirectory(prefix="verify_oddball_") as td:
        tmp = Path(td)
        print("2. Verifying combined TU builds (-Werror, native + wasm32)...")
        verify_compiles(clang, h3_source, tmp)
        print("3. Verifying standalone Oddball behavioral tests...")
        verify_behavior(clang, h3_source, tmp)
    print("DONE: Oddball verification passed.")


if __name__ == "__main__":
    main()
