"""Standalone verification for Halo 3 Assault (engine_type 9):
1. Decodes all shipped MCC/halo3/game_variants/assault-*.bin (and hopper assault variants).
2. Expands @source directives with build.rs rules and compiles the combined TU with -Werror
   for both x86_64-pc-windows-msvc and wasm32-unknown-unknown.
3. Builds and runs a native behavioral test suite covering Multi-Bomb, Neutral Bomb,
   One-Bomb side-switch, pickup/drop/reset, arming/planting/disarming/detonation,
   roles/traits, kill scoring, and infinite + timed sudden death overtime.
"""

import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NATIVE_DIR = ROOT / "crates/h3-sim/native"
BUILD_RS = ROOT / "crates/h3-sim/build.rs"
SCRATCH = ROOT / "work/objective_assault"

sys.path.insert(0, str(ROOT / "tools"))
import objective_assault
import swat
from stage import MCC


def find_h3_source() -> Path:
    env_src = os.environ.get("H3_SOURCE")
    if env_src:
        return Path(env_src).resolve()
    local = ROOT / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    return (home / "tmp/halo3-decomp-ref").resolve()


def find_clang() -> Path:
    env_bin = os.environ.get("H3_LLVM_BIN")
    if env_bin:
        return Path(env_bin) / "clang++.exe"
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    cand = home / "tools/emsdk/upstream/bin/clang++.exe"
    if cand.is_file():
        return cand
    return Path("clang++")


def parse_build_rs_templates() -> list[str]:
    text = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for name in \[(.*?)\]", text, re.DOTALL)
    assert m, "could not find template list in build.rs"
    names = re.findall(r'"([^"]+)"', m.group(1))
    if "objective_frame.cpp.in" not in names:
        names.append("objective_frame.cpp.in")
    if "objective_assault.cpp.in" not in names:
        names.append("objective_assault.cpp.in")
    return names


def expand_templates(templates: list[str], h3_source: Path) -> str:
    reclaimer_cpp = None
    out = []
    for name in templates:
        path = NATIVE_DIR / name
        out.append(f'#line 1 "{name}"\n')
        for idx, line in enumerate(path.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                if reclaimer_cpp is None:
                    res = subprocess.run(
                        [sys.executable, str(ROOT / "tools/reclaimer_modes.py"), "--cpp"],
                        capture_output=True,
                        text=True,
                        check=True,
                    )
                    reclaimer_cpp = res.stdout
                out.append(reclaimer_cpp)
                out.append(f'#line {idx + 2} "{name}"\n')
            elif line.startswith("// @source "):
                args = line[len("// @source ") :]
                fields = args.split("|")
                rel_path, start, end = fields[0], fields[1], fields[2]
                file_path = h3_source / rel_path
                body = file_path.read_text(encoding="utf8").replace("\r\n", "\n")
                matches = body.count(start)
                assert matches == 1, f"expected 1 match for {start!r} in {rel_path}, got {matches}"
                offset = body.find(start)
                rest = body[offset:]
                if end == "}":
                    n = rest.find("\n}") + 2
                    assert n >= 2, f"missing closing brace for {start!r} in {rel_path}"
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    assert indent.strip() == "", f"unaligned {start!r} in {rel_path}"
                    marker = f"\n{indent}}}"
                    pos = rest.find(marker)
                    assert pos != -1, f"unclosed {start!r} in {rel_path}"
                    n = pos + len(marker)
                elif end == ";":
                    n = rest.find(";") + 1
                elif end == "":
                    n = rest.find("\n")
                else:
                    pos = rest.find(end)
                    assert pos != -1, f"missing {end!r} after {start!r} in {rel_path}"
                    n = pos
                fragment = rest[:n]
                start_line = body[:offset].count("\n") + 1
                out.append(f'#line {start_line} "{rel_path}"\n{fragment}\n#line {idx + 2} "{name}"\n')
            else:
                out.append(line + "\n")
    return "".join(out)


def verify_variants() -> dict:
    tables = swat._load_tag_tables()
    gv = MCC / "halo3/game_variants"
    shipped = sorted(gv.glob("assault-*.bin"))
    assert len(shipped) == 4, f"expected 4 shipped assault-*.bin files, got {len(shipped)}"
    decoded = {}
    for p in shipped:
        v = swat.decode_variant(p, tables, 9, objective_assault.decode)
        obj = v["objective"]
        assert len(obj["options"]) == 10
        assert len(obj["traits"]) == 2
        assert isinstance(obj["symmetric"], bool)
        assert isinstance(obj["score_to_win"], int)
        assert isinstance(obj["sudden_death"], int)
        decoded[p.name] = v
        print(
            f"[decode] {p.name}: name={v['metadata']['name']!r} type={obj['fields']['game_type']} "
            f"sym={obj['symmetric']} score={obj['score_to_win']} sd={obj['sudden_death']} "
            f"arm={obj['fields']['bomb_arming_time']} dis={obj['fields']['bomb_disarming_time']} "
            f"fuse={obj['fields']['bomb_fuse_time']} rst={obj['fields']['bomb_reset_time']}"
        )

    assert decoded["assault-0_010.bin"]["objective"]["fields"]["game_type"] == 0
    assert decoded["assault-0_010.bin"]["objective"]["symmetric"] is True
    assert decoded["assault-1_010.bin"]["objective"]["fields"]["game_type"] == 2
    assert decoded["assault-1_010.bin"]["objective"]["symmetric"] is True
    assert decoded["assault-2_010.bin"]["objective"]["fields"]["game_type"] == 1
    assert decoded["assault-2_010.bin"]["objective"]["symmetric"] is False
    assert decoded["assault-3_010.bin"]["objective"]["fields"]["game_type"] == 2
    assert decoded["assault-3_010.bin"]["objective"]["fields"]["respawn"] == 3

    hv = MCC / "halo3/hopper_game_variants"
    hopper_count = 0
    for p in sorted(hv.glob("*.bin")):
        if "assault" in p.name.lower():
            swat.decode_variant(p, tables, 9, objective_assault.decode)
            hopper_count += 1
    print(f"[decode] verified {len(shipped)} shipped + {hopper_count} hopper assault variants")
    return decoded


def verify_compile(h3_source: Path, clang: Path) -> None:
    SCRATCH.mkdir(parents=True, exist_ok=True)
    templates = parse_build_rs_templates()
    unit_src = expand_templates(templates, h3_source)
    cpp_path = SCRATCH / "combined_source_port.cpp"
    cpp_path.write_text(unit_src, encoding="utf8")

    for target in ["x86_64-pc-windows-msvc", "wasm32-unknown-unknown"]:
        obj_path = SCRATCH / f"combined_{target.split('-')[0]}.o"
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
            print(res.stderr, file=sys.stderr)
            raise RuntimeError(f"compile failed for {target}")
        print(f"[compile] {target} OK ({obj_path.stat().st_size} bytes)")


HARNESS_CPP = r"""
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>

static int g_failures = 0;
#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        std::printf("FAIL (%s:%d): %s\n", __FILE__, __LINE__, msg); \
        g_failures++; \
    } \
} while (0)

static bool has_event(const match_io::Frame &f, int code) {
    for (int i = 0; i < f.event_count; ++i)
        if (f.events[i][0] == code) return true;
    return false;
}

static void init_zone(match_io::Zone &z, int kind, int team, int seq, float x, float y, float zz) {
    std::memset(&z, 0, sizeof(z));
    z.kind = kind;
    z.team = team;
    z.sequence = seq;
    z.shape = 1; // sphere
    z.pos[0] = x; z.pos[1] = y; z.pos[2] = zz;
    z.forward[0] = 1.0f;
    z.up[2] = 1.0f;
    z.width = 3.0f;
    z.length = 3.0f;
    z.positive_height = 3.0f;
    z.negative_height = 1.0f;
}

static void setup_base_frame(match_io::Frame &f, const int opts[10]) {
    std::memset(&f, 0, sizeof(f));
    f.engine = 9;
    f.initialize = 1;
    f.tick = 0;
    f.round = 0;
    f.seed = 0x12345678u;
    f.player_count = 4;
    f.teams = 1;
    f.defending = 0;
    f.seconds = 240;
    f.winning_team = -1;
    for (int i = 0; i < 10; ++i) f.options[i] = opts[i];
    for (int p = 0; p < 4; ++p) {
        f.players[p].team = p < 2 ? 0 : 1;
        f.players[p].alive = 0;
        f.players[p].killed_by = -2;
        f.players[p].force_team = -1;
        f.players[p].enemies = -1;
    }
}

static void step(match_io::Frame &f, void *mem) {
    f.event_count = 0;
    for (int p = 0; p < f.player_count; ++p) {
        f.players[p].role = 0;
        f.players[p].traits = 0;
        f.players[p].force_team = -1;
        f.players[p].enemies = -1;
    }
    h3_objective_assault(&f, mem);
}

static void test_multi_bomb_full_cycle() {
    alignas(16) unsigned char mem[32768];
    std::memset(mem, 0, sizeof(mem));
    match_io::Frame f;
    // assault-0_010.bin options: reset_on_disarm=1, game_type=0, respawn=0, wp=1, score=3, sd=-1, arm=2, dis=2, fuse=3, rst=2
    const int opts[10] = {1, 0, 0, 1, 3, -1, 2, 2, 3, 2};
    setup_base_frame(f, opts);
    f.zone_count = 4;
    init_zone(f.zones[0], 15, 0, 0, -10, 0, 0); // team 0 bomb spawn
    init_zone(f.zones[1], 17, 0, 0, -12, 0, 0); // team 0 goal
    init_zone(f.zones[2], 15, 1, 0,  10, 0, 0); // team 1 bomb spawn
    init_zone(f.zones[3], 17, 1, 0,  12, 0, 0); // team 1 goal

    step(f, mem);
    CHECK(has_event(f, 0), "multi-bomb emits game start event on round 0");
    CHECK(f.items[0].kind == 3 && f.items[0].state == 1, "team 0 bomb spawned at home");
    CHECK(f.items[1].kind == 3 && f.items[1].state == 1, "team 1 bomb spawned at home");
    CHECK(f.items[8].state == 0, "neutral bomb absent in multi-bomb");

    // Spawn players on tick 1
    f.initialize = 0;
    for (int p = 0; p < 4; ++p) {
        f.players[p].alive = 1;
        f.players[p].spawned = 1;
        f.players[p].pos[0] = p < 2 ? -10.0f : 10.0f;
    }
    f.tick = 1;
    step(f, mem);
    CHECK(f.items[0].eligible == 0x3u, "only team 0 (p0,p1) eligible for team 0 bomb");
    CHECK(f.items[1].eligible == 0xCu, "only team 1 (p2,p3) eligible for team 1 bomb");

    // Enemy player p2 tries to pick up team 0 bomb -> denied
    f.tick = 2;
    f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    step(f, mem);
    CHECK(f.items[0].state == 1 && f.items[0].carrier == -1, "enemy cannot pick up team 0 bomb");

    // Walking over a friendly bomb cannot pick it up.
    f.tick = 3;
    f.items[0].touching = 1;
    step(f, mem);
    CHECK(f.items[0].state == 1, "pickup requires the interaction action");
    f.tick = 4;
    f.players[0].interact = 1; f.items[0].touching = (1u << 0);
    step(f, mem);
    CHECK(f.items[0].state == 2 && f.items[0].carrier == 0, "p0 picked up team 0 bomb");
    CHECK(f.players[0].role == 1 && f.players[0].traits == 1, "p0 has carrier role and carrier traits bit 0");
    CHECK(has_event(f, 1), "bomb taken event emitted");
    f.items[0].touching = 0;

    // p0 drops bomb voluntarily -> dropped state + event 2
    f.tick = 4;
    f.players[0].drop = 1;
    step(f, mem);
    f.players[0].drop = 0;
    CHECK(f.items[0].state == 3 && f.items[0].carrier == -1, "p0 dropped bomb");
    CHECK(has_event(f, 2), "bomb dropped event emitted");

    // Wait 2 seconds (bomb_reset_time=2) -> bomb resets to spawn with event 4
    bool saw_reset = false;
    for (int t = 0; t < 100; ++t) {
        f.tick++;
        step(f, mem);
        if (f.items[0].state == 1) {
            saw_reset = has_event(f, 4);
            break;
        }
    }
    CHECK(saw_reset && f.items[0].state == 1, "dropped bomb auto-resets after bomb_reset_time with event 4");

    // p0 picks up bomb again and enters enemy goal (zone 3) to arm (2s = 60 ticks)
    f.tick++;
    f.players[0].interact = 1; f.items[0].touching = (1u << 0);
    step(f, mem);
    f.items[0].touching = 0;
    CHECK(f.items[0].state == 2 && f.items[0].carrier == 0, "p0 re-picked bomb");

    f.players[0].pos[0] = 12.0f;
    f.zones[3].inside = (1u << 0);
    bool saw_arm_start = false, saw_arm_traits = false, saw_planted = false;
    for (int t = 0; t < 70; ++t) {
        f.tick++;
        step(f, mem);
        if (has_event(f, 14)) saw_arm_start = true;
        if (f.players[0].traits == 3) saw_arm_traits = true;
        if (f.items[0].state == 4 && has_event(f, 13)) {
            saw_planted = true;
            break;
        }
    }
    CHECK(saw_arm_start, "arming start event 14 emitted");
    CHECK(saw_arm_traits, "carrier+arming traits (bit 0 | bit 1 = 3) active during arming");
    CHECK(saw_planted && f.items[0].state == 4 && f.items[0].carrier == -1, "bomb planted in enemy goal with event 13");
    CHECK(f.items[0].eligible == 0, "planted bomb not pickable");
    CHECK(f.zones[3].active == 2, "goal zone marked contested when bomb planted");
    f.zones[3].inside = 0;

    // Wait fuse_time (3s) -> detonation!
    bool saw_detonate = false, saw_spurious_reset = false;
    for (int t = 0; t < 150; ++t) {
        f.tick++;
        step(f, mem);
        if (has_event(f, 5)) {
            saw_detonate = true;
            if (has_event(f, 4) || has_event(f, 3)) saw_spurious_reset = true;
            break;
        }
    }
    CHECK(saw_detonate, "bomb detonated after fuse_time with event 5");
    CHECK(!saw_spurious_reset, "detonation suppresses bomb reset/return event");
    CHECK(f.players[0].score == 1, "planter p0 scored +1 on detonation");
    CHECK(f.items[0].state == 1, "bomb returned to spawn after detonation");

    // Test disarming with reset_bomb_on_disarm=1, plus vehicle blocking disarm
    f.tick++;
    f.players[0].pos[0] = -10.0f;
    f.players[0].interact = 1; f.items[0].touching = (1u << 0);
    step(f, mem);
    f.items[0].touching = 0;
    f.players[0].pos[0] = 12.0f;
    f.zones[3].inside = (1u << 0);
    for (int t = 0; t < 70 && f.items[0].state != 4; ++t) { f.tick++; step(f, mem); }
    CHECK(f.items[0].state == 4, "bomb planted for disarm test");

    // Defender p2 enters zone 3 IN A VEHICLE -> cannot disarm
    f.zones[3].inside = (1u << 2);
    f.players[2].pos[0] = 12.0f;
    f.players[2].vehicle = 1;
    for (int t = 0; t < 20; ++t) { f.tick++; step(f, mem); }
    CHECK(f.zones[3].progress == 0.0f, "defender in vehicle cannot disarm");

    // Defender p2 exits vehicle -> disarms in 2s (60 ticks), resets bomb to spawn since reset_on_disarm=1
    f.players[2].vehicle = 0;
    bool saw_disarm = false;
    for (int t = 0; t < 80; ++t) {
        f.tick++;
        step(f, mem);
        if (has_event(f, 12)) { saw_disarm = true; break; }
    }
    CHECK(saw_disarm, "defender disarmed bomb with event 12");
    CHECK(f.items[0].state == 1, "reset_bomb_on_disarm=1 returns bomb to spawn immediately");
}

static void test_neutral_bomb_and_disarm_drop() {
    alignas(16) unsigned char mem[32768];
    std::memset(mem, 0, sizeof(mem));
    match_io::Frame f;
    // assault-1_010.bin style: reset_on_disarm=0, game_type=2 (neutral), arm=0, dis=1, fuse=5, rst=2
    const int opts[10] = {0, 2, 0, 1, 3, -1, 0, 1, 5, 2};
    setup_base_frame(f, opts);
    f.zone_count = 3;
    init_zone(f.zones[0], 15, 8, 0,   0, 0, 0); // neutral bomb spawn
    init_zone(f.zones[1], 17, 0, 0, -12, 0, 0); // team 0 goal
    init_zone(f.zones[2], 17, 1, 0,  12, 0, 0); // team 1 goal

    step(f, mem);
    CHECK(f.items[8].kind == 3 && f.items[8].state == 1 && f.items[8].team == 8, "neutral bomb spawned at slot 8");
    CHECK(f.items[0].state == 0 && f.items[1].state == 0, "no team bombs in neutral assault");

    f.initialize = 0;
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].spawned = 1; }
    f.tick = 1;
    step(f, mem);
    CHECK(f.items[8].eligible == 0xFu, "all 4 players on both teams eligible for neutral bomb");

    // p2 (team 1) picks up neutral bomb and plants in team 0 goal (zone 1) with arm=0
    f.tick = 2;
    f.players[2].interact = 1; f.items[8].touching = (1u << 2);
    step(f, mem);
    f.items[8].touching = 0;
    CHECK(f.items[8].state == 2 && f.items[8].carrier == 2, "p2 picked up neutral bomb");

    f.players[2].pos[0] = -12.0f;
    f.zones[1].inside = (1u << 2);
    f.tick = 3; step(f, mem); // arming_time=0 -> armed on tick 3
    f.tick = 4; step(f, mem); // planted on tick 4
    CHECK(f.items[8].state == 4 && has_event(f, 13), "instant arm (0s) plants neutral bomb by next tick");

    // Team 0 defender p0 disarms (1s = 30 ticks); with reset_bomb_on_disarm=0 bomb drops at post (state 3)!
    f.zones[1].inside = (1u << 0);
    f.players[0].pos[0] = -12.0f;
    bool saw_disarm = false;
    for (int t = 0; t < 45; ++t) {
        f.tick++;
        step(f, mem);
        if (has_event(f, 12)) { saw_disarm = true; break; }
    }
    CHECK(saw_disarm && f.items[8].state == 3, "reset_bomb_on_disarm=0 leaves bomb dropped at post (state 3)");

    // Let dropped neutral bomb time out -> resets with event 17 (neutral reset)!
    bool saw_neutral_reset = false;
    for (int t = 0; t < 100; ++t) {
        f.tick++;
        step(f, mem);
        if (f.items[8].state == 1 && has_event(f, 17)) { saw_neutral_reset = true; break; }
    }
    CHECK(saw_neutral_reset, "dropped neutral bomb resets with neutral event 17");
}

static void test_one_bomb_side_switch_and_kills() {
    alignas(16) unsigned char mem[32768];
    std::memset(mem, 0, sizeof(mem));
    match_io::Frame f;
    // assault-2_010.bin style: reset_on_disarm=1, game_type=1 (one-bomb), score=1
    const int opts[10] = {1, 1, 0, 1, 1, -1, 0, 5, 15, 30};
    setup_base_frame(f, opts);
    f.defending = 0; // Round 0: team 0 defends, team 1 attacks
    f.zone_count = 2;
    init_zone(f.zones[0], 17, 0, 0, -12, 0, 0); // designator 0: defender goal
    init_zone(f.zones[1], 15, 1, 0,  10, 0, 0); // designator 1: attacker bomb spawn

    step(f, mem);
    CHECK(f.items[1].kind == 3 && f.items[1].state == 1, "round 0: attacking team 1 has bomb");
    CHECK(f.items[0].state == 0, "round 0: defending team 0 has no bomb");
    CHECK(f.zones[0].owner == 0 && f.zones[0].active == 1, "round 0: team 0 owns goal area");

    // Carrier killed -> drops bomb, 0 kill score awarded
    f.initialize = 0;
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].spawned = 1; }
    f.tick = 1;
    f.players[2].interact = 1; f.items[1].touching = (1u << 2);
    step(f, mem);
    f.items[1].touching = 0;
    CHECK(f.items[1].carrier == 2, "p2 carrying team 1 bomb");

    f.tick = 2;
    f.players[2].alive = 0;
    f.players[2].killed_by = 0; // p0 killed p2
    step(f, mem);
    f.players[2].killed_by = -2;
    CHECK(f.items[1].state == 3 && f.items[1].carrier == -1, "killed carrier drops bomb");
    CHECK(f.players[0].score == 0 && f.players[2].score == 0, "Assault awards 0 points for kills");

    // Round 1: sides switch (defending=1 -> team 1 defends, team 0 attacks!)
    f.initialize = 1;
    f.round = 1;
    f.tick = 0;
    f.defending = 1;
    step(f, mem);
    CHECK(f.items[0].kind == 3 && f.items[0].state == 1, "round 1: attacking team 0 now has bomb");
    CHECK(f.items[1].state == 0, "round 1: defending team 1 now has no bomb");
    CHECK(f.zones[0].owner == 1 && f.zones[0].active == 1, "round 1: team 1 now owns goal area");
}

static void test_sudden_death_infinite_and_timed() {
    // 1. Infinite sudden death (sd = -1)
    {
        alignas(16) unsigned char mem[32768];
        std::memset(mem, 0, sizeof(mem));
        match_io::Frame f;
        const int opts[10] = {1, 0, 0, 1, 3, -1, 0, 5, 15, 30};
        setup_base_frame(f, opts);
        f.seconds = 10; // 300 ticks
        f.zone_count = 4;
        init_zone(f.zones[0], 15, 0, 0, -10, 0, 0);
        init_zone(f.zones[1], 17, 0, 0, -12, 0, 0);
        init_zone(f.zones[2], 15, 1, 0,  10, 0, 0);
        init_zone(f.zones[3], 17, 1, 0,  12, 0, 0);
        step(f, mem);

        f.initialize = 0;
        for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].spawned = 1; f.players[p].pos[0] = 100.0f; }
        f.players[0].pos[0] = 50.0f;
        // p0 holds bomb at time_left == 1 (tick 299)
        f.tick = 1;
        f.players[0].interact = 1; f.items[0].touching = (1u << 0);
        step(f, mem);
        f.items[0].touching = 0;

        f.tick = 299; // time_left == 1
        step(f, mem);
        CHECK(f.overtime == 1, "infinite sudden death activates when bomb carried at time_left==1");

        // Drop bomb and move away -> 6s grace (180 ticks) then overtime ends
        f.tick = 300;
        f.players[0].drop = 1;
        step(f, mem);
        f.players[0].drop = 0;
        f.players[0].pos[0] = 100.0f;
        CHECK(f.overtime == 1, "overtime stays active during 6s ending grace");
        for (int t = 0; t < 185; ++t) { f.tick++; step(f, mem); }
        CHECK(f.overtime == 0, "overtime clears after 6s uncontested grace");
    }

    // 2. Timed sudden death (sd = 2 seconds = 60 ticks)
    {
        alignas(16) unsigned char mem[32768];
        std::memset(mem, 0, sizeof(mem));
        match_io::Frame f;
        const int opts[10] = {1, 0, 0, 1, 3, 2, 0, 5, 15, 30};
        setup_base_frame(f, opts);
        f.seconds = 10;
        f.zone_count = 4;
        init_zone(f.zones[0], 15, 0, 0, -10, 0, 0);
        init_zone(f.zones[1], 17, 0, 0, -12, 0, 0);
        init_zone(f.zones[2], 15, 1, 0,  10, 0, 0);
        init_zone(f.zones[3], 17, 1, 0,  12, 0, 0);
        step(f, mem);

        f.initialize = 0;
        for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].spawned = 1; f.players[p].pos[0] = 100.0f; }
        f.players[0].pos[0] = 50.0f;
        f.tick = 1;
        f.players[0].interact = 1; f.items[0].touching = (1u << 0);
        step(f, mem);
        f.items[0].touching = 0;

        f.tick = 299;
        step(f, mem);
        CHECK(f.overtime == 1, "timed sudden death activates at time_left==1");
        for (int t = 0; t < 65; ++t) { f.tick++; step(f, mem); }
        CHECK(f.overtime == 0, "timed sudden death expires after sudden_death_time seconds");
    }

    // 3. Armed/planted bomb keeps sudden death alive even with nobody nearby
    {
        alignas(16) unsigned char mem[32768];
        std::memset(mem, 0, sizeof(mem));
        match_io::Frame f;
        const int opts[10] = {1, 0, 0, 1, 3, -1, 0, 5, 15, 30};
        setup_base_frame(f, opts);
        f.seconds = 10;
        f.zone_count = 4;
        init_zone(f.zones[0], 15, 0, 0, -10, 0, 0);
        init_zone(f.zones[1], 17, 0, 0, -12, 0, 0);
        init_zone(f.zones[2], 15, 1, 0,  10, 0, 0);
        init_zone(f.zones[3], 17, 1, 0,  12, 0, 0);
        step(f, mem);

        f.initialize = 0;
        for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].spawned = 1; f.players[p].pos[0] = 100.0f; }
        f.tick = 1;
        f.players[0].interact = 1; f.items[0].touching = (1u << 0);
        step(f, mem);
        f.items[0].touching = 0;
        f.players[0].pos[0] = 12.0f;
        f.zones[3].inside = (1u << 0);
        f.tick = 2; step(f, mem);
        f.tick = 3; step(f, mem);
        CHECK(f.items[0].state == 4, "bomb planted before overtime check");
        f.zones[3].inside = 0;
        f.players[0].pos[0] = 100.0f; // everyone far away from planted bomb

        f.tick = 299;
        step(f, mem);
        CHECK(f.overtime == 1, "planted armed bomb keeps sudden death alive with nobody nearby");
    }
}

int main() {
    test_multi_bomb_full_cycle();
    test_neutral_bomb_and_disarm_drop();
    test_one_bomb_side_switch_and_kills();
    test_sudden_death_infinite_and_timed();
    if (g_failures == 0) {
        std::printf("ALL ASSAULT BEHAVIORAL TESTS PASSED\n");
        return 0;
    }
    std::printf("%d FAILURES\n", g_failures);
    return 1;
}
"""


def verify_behavior(h3_source: Path, clang: Path) -> None:
    SCRATCH.mkdir(parents=True, exist_ok=True)
    unit_src = expand_templates(["objective_frame.cpp.in", "objective_assault.cpp.in"], h3_source)
    harness_path = SCRATCH / "test_assault.cpp"
    harness_path.write_text(unit_src + "\n" + HARNESS_CPP, encoding="utf8")
    exe_path = SCRATCH / "test_assault.exe"
    cmd = [
        str(clang),
        "--target=x86_64-pc-windows-msvc",
        "-O2",
        "-std=c++17",
        "-fno-exceptions",
        "-fno-rtti",
        "-ffp-contract=off",
        "-fms-extensions",
        "-Werror",
        str(harness_path),
        "-o",
        str(exe_path),
    ]
    res = subprocess.run(cmd, check=False, capture_output=True, text=True)
    if res.returncode != 0:
        print(res.stdout)
        print(res.stderr, file=sys.stderr)
        raise RuntimeError("behavioral harness compile failed")
    run_res = subprocess.run([str(exe_path)], check=False, capture_output=True, text=True)
    print(run_res.stdout.strip())
    if run_res.returncode != 0:
        print(run_res.stderr, file=sys.stderr)
        raise RuntimeError("behavioral tests failed")


def main() -> None:
    h3_source = find_h3_source()
    clang = find_clang()
    verify_variants()
    verify_compile(h3_source, clang)
    verify_behavior(h3_source, clang)
    print("[ok] verify_objective_assault complete")


if __name__ == "__main__":
    main()
