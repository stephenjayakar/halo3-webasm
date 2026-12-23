"""Verify Halo 3 VIP (engine_type 6) decoder, dual-target compilation, and gameplay."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

import objective_vip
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
    for extra in ("objective_frame.cpp.in", "objective_vip.cpp.in"):
        if extra not in names:
            names.append(extra)
    return names


def verify_bin_decodes() -> dict[str, dict]:
    tables = swat._load_tag_tables()
    expected = {
        "vip-0_010.bin": {
            "name": "vip",
            "single_vip": False,
            "destination_zones_enabled": False,
            "end_round_on_vip_death": False,
            "score_to_win": 10,
            "takedown_points": 1,
            "vip_suicide_points": -1,
            "vip_selection": 2,
            "influence_radius": 0,
            "symmetric": True,
        },
        "vip-1_010.bin": {
            "name": "one_sided_vip",
            "single_vip": True,
            "destination_zones_enabled": False,
            "end_round_on_vip_death": True,
            "score_to_win": 1,
            "takedown_points": 1,
            "vip_suicide_points": -1,
            "vip_selection": 2,
            "influence_radius": 0,
            "symmetric": False,
        },
        "vip-2_010.bin": {
            "name": "escort",
            "single_vip": True,
            "destination_zones_enabled": True,
            "end_round_on_vip_death": True,
            "score_to_win": 3,
            "destination_arrival_points": 1,
            "vip_suicide_points": -1,
            "vip_selection": 3,
            "zone_movement": 9,
            "zone_order": 1,
            "symmetric": False,
        },
        "vip-3_010.bin": {
            "name": "influential_vip",
            "single_vip": False,
            "destination_zones_enabled": False,
            "end_round_on_vip_death": False,
            "score_to_win": 10,
            "takedown_points": 1,
            "vip_suicide_points": -1,
            "vip_selection": 2,
            "influence_radius": 5,
            "symmetric": True,
        },
    }
    decoded: dict[str, dict] = {}
    for fname, exp in expected.items():
        path = GAME_VARIANTS / fname
        assert path.is_file(), f"missing stock variant {path}"
        var = swat.decode_variant(path, tables, 6, objective_vip.decode)
        obj = var["objective"]
        assert len(obj["options"]) <= 32
        assert len(obj["traits"]) == 3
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
    combined_cpp = tmp / "combined_vip.cpp"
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
        obj = tmp / f"combined_vip_{target}.o"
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

extern "C" void h3_objective_vip(match_io::Frame *io, void *memory);

static void check(bool cond, const char *msg) {
    if (!cond) {
        std::fprintf(stderr, "FAIL: %s\n", msg);
        std::exit(1);
    }
}

static void reset_frame(match_io::Frame &f, int players, int teams) {
    std::memset(&f, 0, sizeof(f));
    f.engine = 6;
    f.seed = 0x12345678u;
    f.player_count = players;
    f.teams = teams;
    f.defending = -1;
    f.winning_team = -1;
    for (int i = 0; i < players; ++i) {
        f.players[i].team = teams ? (i & 1) : i;
        f.players[i].killed_by = -2;
        f.players[i].forward[0] = 1.0f;
        f.players[i].role = -1;
        f.players[i].traits = -1;
        f.players[i].force_team = -99;
        f.players[i].enemies = -99;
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

static int find_vip_on_team(const match_io::Frame &f, int team) {
    int found = -1;
    for (int i = 0; i < f.player_count; ++i) {
        if (f.players[i].team == team && f.players[i].role == 2) {
            check(found == -1, "multiple VIPs on same team");
            found = i;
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

    // 1. Stock vip-0_010.bin (Team VIP, next-to-die selection, takedown=1, vip_suicide=-1)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4, 1);
        const int opts[14] = {__VIP0_OPTS__};
        set_options(f, opts, 14);
        f.initialize = 1;
        f.tick = 0;
        h3_objective_vip(&f, mem);
        int vip0 = find_vip_on_team(f, 0);
        int vip1 = find_vip_on_team(f, 1);
        check(vip0 >= 0 && vip1 >= 0, "vip0: both teams have initial VIP before spawn");
        check(f.players[vip0].traits == (1 << 2), "vip0: VIP has vip_traits bit 2 before spawn");
        check(f.players[vip1].traits == (1 << 2), "vip0: team 1 VIP has vip_traits bit 2");
        int other0 = (vip0 == 0) ? 2 : 0;
        check(f.players[other0].traits == 0, "vip0: non-VIP teammate has no traits");
        check(f.players[vip0].enemies == -1, "vip0: enemies uses default team rules");

        // Tick 1: all players spawn
        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(has_event(f, 1, vip0), "vip0: vip_new_vip event emitted on spawn for team 0 VIP");
        check(has_event(f, 1, vip1), "vip0: vip_new_vip event emitted on spawn for team 1 VIP");

        // Tick 2: team 1 player kills team 0 VIP -> takedown +1, team 0 has no VIP (next-to-die)
        f.tick = 2;
        for (int i = 0; i < 4; ++i) { f.players[i].spawned = 0; f.players[i].killed_by = -2; }
        f.players[vip0].alive = 0;
        f.players[vip0].killed_by = vip1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip1].score == 1, "vip0: takedown awards +1");
        check(has_event(f, 2, vip1, vip0), "vip0: vip_killed event emitted");
        check(find_vip_on_team(f, 0) == -1, "vip0: team 0 has no VIP after enemy kill (next-to-die)");

        // Tick 3: non-VIP teammate on team 0 dies -> becomes next VIP!
        f.tick = 3;
        for (int i = 0; i < 4; ++i) f.players[i].killed_by = -2;
        f.players[other0].alive = 0;
        f.players[other0].killed_by = vip1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(find_vip_on_team(f, 0) == other0, "vip0: next teammate to die becomes VIP");

        // Tick 4: team 1 VIP suicides -> vip_suicide_points (-1), stays VIP under next-to-die
        f.tick = 4;
        for (int i = 0; i < 4; ++i) f.players[i].killed_by = -2;
        f.players[vip1].alive = 0;
        f.players[vip1].killed_by = -1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip1].score == 0, "vip0: VIP suicide applies -1");
        check(has_event(f, 3, -1, vip1), "vip0: vip_death event emitted on suicide");
        check(find_vip_on_team(f, 1) == vip1, "vip0: VIP stays on same player after suicide in next-to-die");

        // Tick 5: betrayal of team 1 VIP -> betrayer gets vip_suicide_points (-1) once
        int other1 = (vip1 == 1) ? 3 : 1;
        f.tick = 5;
        for (int i = 0; i < 4; ++i) f.players[i].killed_by = -2;
        f.players[vip1].alive = 1;
        f.players[vip1].spawned = 1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        f.tick = 6;
        f.players[vip1].spawned = 0;
        f.players[vip1].alive = 0;
        f.players[vip1].killed_by = other1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[other1].score == -1, "vip0: betraying own VIP applies vip_suicide_points once");
    }

    // 2. Stock vip-1_010.bin (One-Sided VIP: single_vip=1, end_round_on_vip_death=1)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4, 1);
        const int opts[14] = {__VIP1_OPTS__};
        set_options(f, opts, 14);
        f.defending = 0;
        f.round = 0;
        f.initialize = 1;
        h3_objective_vip(&f, mem);
        int vip0 = find_vip_on_team(f, 0);
        check(vip0 >= 0, "vip1: defending team 0 has VIP");
        check(find_vip_on_team(f, 1) == -1, "vip1: attacking team 1 has no VIP");
        int other0 = (vip0 == 0) ? 2 : 0;
        check(f.players[other0].traits == (1 << 0), "vip1: defending non-VIP gets vip_team_traits bit 0");
        check(f.players[1].traits == 0 && f.players[3].traits == 0, "vip1: attacking team gets no traits");

        // Kill VIP -> round ends
        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        f.tick = 2;
        for (int i = 0; i < 4; ++i) { f.players[i].spawned = 0; f.players[i].killed_by = -2; }
        f.players[vip0].alive = 0;
        f.players[vip0].killed_by = 1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.round_over == 1, "vip1: killing VIP ends round");
        check(f.players[1].score == 1, "vip1: killer gets takedown point");

        // Round 1 with defending = -1 rotates defending team from 0 -> 1
        f.round = 1;
        f.round_over = 0;
        f.defending = -1;
        f.initialize = 1;
        f.tick = 0;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 0; f.players[i].killed_by = -2; }
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(find_vip_on_team(f, 0) == -1 && find_vip_on_team(f, 1) >= 0,
              "vip1: round 1 rotates defending team to team 1");
    }

    // 3. Stock vip-2_010.bin (Escort: destination_zones, sequential, on-arrival, score_to_win=3)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4, 1);
        const int opts[14] = {__VIP2_OPTS__};
        set_options(f, opts, 14);
        f.defending = 0;
        f.zone_count = 3;
        int seqs[3] = {20, 10, 30};
        for (int z = 0; z < 3; ++z) {
            f.zones[z].kind = 22;
            f.zones[z].team = 8;
            f.zones[z].sequence = seqs[z];
        }
        f.initialize = 1;
        h3_objective_vip(&f, mem);
        int vip = find_vip_on_team(f, 0);
        check(vip >= 0, "vip2: escort has defending VIP");
        check(f.zones[1].active == 1 && f.zones[0].active == 0 && f.zones[2].active == 0,
              "vip2: first active zone is lowest spawn_sequence (10 -> zone 1)");

        // Spawn all
        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);

        // Non-VIP enters zone 1 -> no arrival
        int other0 = (vip == 0) ? 2 : 0;
        f.tick = 2;
        for (int i = 0; i < 4; ++i) f.players[i].spawned = 0;
        f.zones[1].inside = (1u << other0);
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[other0].score == 0 && f.zones[1].active == 1,
              "vip2: non-VIP cannot trigger destination arrival");

        // VIP arrives at zone 1 -> +1, moves to zone 0 (seq 20)
        f.tick = 3;
        f.zones[1].inside = (1u << vip);
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip].score == 1, "vip2: VIP arrival awards +1");
        check(has_event(f, 5, vip), "vip2: arrival event emitted");
        check(has_event(f, 6), "vip2: zone moved event emitted");
        check(f.zones[0].active == 1 && f.zones[1].active == 0,
              "vip2: sequential order moves from seq 10 (zone 1) to seq 20 (zone 0)");

        // VIP arrives at zone 0 -> +1 (total 2), moves to zone 2 (seq 30)
        f.tick = 4;
        f.zones[1].inside = 0;
        f.zones[0].inside = (1u << vip);
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip].score == 2 && f.zones[2].active == 1,
              "vip2: second arrival moves to seq 30 (zone 2)");

        // VIP arrives at zone 2 -> score hits 3 == score_to_win, zone stays on zone 2
        f.tick = 5;
        f.zones[0].inside = 0;
        f.zones[2].inside = (1u << vip);
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip].score == 3 && f.zones[2].active == 1,
              "vip2: reaching score_to_win does not cycle zone");
    }

    // 4. Stock vip-3_010.bin (Influential VIP: influence_radius=5 cylinder +1.5/-0.5)
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4, 1);
        const int opts[14] = {__VIP3_OPTS__};
        set_options(f, opts, 14);
        f.initialize = 1;
        h3_objective_vip(&f, mem);
        int vip0 = find_vip_on_team(f, 0);
        int mate0 = (vip0 == 0) ? 2 : 0;
        int vip1 = find_vip_on_team(f, 1);
        int enemy1 = (vip1 == 1) ? 3 : 1;

        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        // Place vip0 at (0,0,0), mate0 at (3,0,0) (inside r=5), vip1 at (100,0,0), enemy1 at (1,0,0)
        f.players[vip0].pos[0] = 0.0f; f.players[vip0].center[0] = 0.0f;
        f.players[mate0].pos[0] = 3.0f; f.players[mate0].center[0] = 3.0f;
        f.players[vip1].pos[0] = 100.0f; f.players[vip1].center[0] = 100.0f;
        f.players[enemy1].pos[0] = 1.0f; f.players[enemy1].center[0] = 1.0f;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip0].traits == (1 << 2), "vip3: VIP gets vip_traits");
        check(f.players[mate0].traits == (1 << 1), "vip3: teammate within 5u gets vip_influence_traits");
        check(f.players[enemy1].traits == 0, "vip3: enemy within 1u of enemy VIP gets no influence traits");

        // Move mate0 outside radius (6u)
        f.tick = 2;
        for (int i = 0; i < 4; ++i) f.players[i].spawned = 0;
        f.players[mate0].pos[0] = 6.0f; f.players[mate0].center[0] = 6.0f;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[mate0].traits == 0, "vip3: teammate outside radius loses influence traits");

        // Move mate0 within radius horizontally (2u) but above +height (z = 3.0 > 1.5)
        f.tick = 3;
        f.players[mate0].pos[0] = 2.0f; f.players[mate0].pos[2] = 3.0f;
        f.players[mate0].center[0] = 2.0f; f.players[mate0].center[2] = 3.5f;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[mate0].traits == 0, "vip3: teammate above cylinder +height gets no influence traits");

        // Move mate0 back inside (2u, z=0), kill vip0 -> dead VIP grants no influence
        f.tick = 4;
        f.players[mate0].pos[2] = 0.0f; f.players[mate0].center[2] = 0.5f;
        f.players[vip0].alive = 0; f.players[vip0].killed_by = vip1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[mate0].traits == 0, "vip3: dead VIP grants no influence traits");
    }

    // 5. Additional rules: next-to-spawn (selection=1), timed zone movement (10s = 300 ticks),
    //    kill_as_vip_points, vip_death_points
    {
        std::memset(mem, 0, sizeof(mem));
        reset_frame(f, 4, 1);
        // flags: destination_zones_enabled (bit 1)
        const int opts[14] = {2, 10, 0, 1, 2, -1, 1, 0, -1, -2, 1, 1, 1, 0};
        set_options(f, opts, 14);
        f.zone_count = 2;
        f.zones[0].kind = 22; f.zones[0].team = 8; f.zones[0].sequence = 1;
        f.zones[1].kind = 22; f.zones[1].team = 8; f.zones[1].sequence = 2;
        f.initialize = 1;
        h3_objective_vip(&f, mem);
        int vip0 = find_vip_on_team(f, 0);
        int vip1 = find_vip_on_team(f, 1);
        int mate0 = (vip0 == 0) ? 2 : 0;
        check(f.zones[0].active == 1, "vip_extra: initial zone 0 active");

        f.initialize = 0;
        f.tick = 1;
        for (int i = 0; i < 4; ++i) { f.players[i].alive = 1; f.players[i].spawned = 1; }
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);

        // vip1 kills vip0 -> vip1 gets takedown (+1) + kill_as_vip (+2) = +3; vip0 gets vip_death (-1)
        f.tick = 2;
        for (int i = 0; i < 4; ++i) f.players[i].spawned = 0;
        f.players[vip0].alive = 0;
        f.players[vip0].killed_by = vip1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.players[vip1].score == 3, "vip_extra: VIP killing enemy VIP gets takedown + kill_as_vip");
        check(f.players[vip0].score == -1, "vip_extra: VIP death applies vip_death_points");
        check(find_vip_on_team(f, 0) == -1, "vip_extra: selection=1 clears VIP until next spawn");

        // mate0 spawns -> becomes new VIP
        f.tick = 3;
        f.players[vip0].killed_by = -2;
        f.players[mate0].spawned = 1;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(find_vip_on_team(f, 0) == mate0, "vip_extra: selection=1 assigns next player to spawn");

        // Timed zone movement at tick 300 (10 seconds * 30 Hz)
        f.tick = 300;
        f.players[mate0].spawned = 0;
        clear_per_tick_outputs(f);
        h3_objective_vip(&f, mem);
        check(f.zones[1].active == 1 && f.zones[0].active == 0,
              "vip_extra: timed zone movement cycles at tick 300");
        check(has_event(f, 6), "vip_extra: timed zone movement emits event 6");
    }

    std::printf("[behavior] ALL VIP TESTS PASSED\n");
    return 0;
}
"""


def verify_behavior(decoded: dict[str, dict], h3_source: Path, llvm_bin: Path, tmp: Path) -> None:
    clang = str(llvm_bin / "clang++") if str(llvm_bin) else "clang++"
    unit_src = expand_templates(["objective_frame.cpp.in", "objective_vip.cpp.in"], h3_source)
    harness = HARNESS_CPP
    for i in range(4):
        opts_str = ", ".join(str(x) for x in decoded[f"vip-{i}_010.bin"]["objective"]["options"])
        harness = harness.replace(f"__VIP{i}_OPTS__", opts_str)
    test_cpp = tmp / "test_vip.cpp"
    test_exe = tmp / "test_vip.exe"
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
        raise RuntimeError("VIP harness compile failed")
    run = subprocess.run([str(test_exe)], check=False, capture_output=True, text=True)
    print(run.stdout, end="")
    if run.stderr:
        print(run.stderr, end="")
    if run.returncode != 0:
        raise RuntimeError(f"VIP harness failed with exit code {run.returncode}")


def main() -> None:
    h3_source = find_h3_source()
    llvm_bin = find_llvm_bin()
    decoded = verify_bin_decodes()
    with tempfile.TemporaryDirectory(prefix="verify_objective_vip_") as td:
        tmp = Path(td)
        verify_compile(h3_source, llvm_bin, tmp)
        verify_behavior(decoded, h3_source, llvm_bin, tmp)
    print("verify_objective_vip: OK")


if __name__ == "__main__":
    main()
