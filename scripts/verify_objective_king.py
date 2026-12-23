"""Standalone verification for Halo 3 King of the Hill (engine_type 4).

Checks:
1. All shipped MCC King of the Hill .bin decodes via swat.decode_variant + objective_king.decode.
2. Full build.rs combined-template compilation with -Werror for both
   x86_64-pc-windows-msvc and wasm32-unknown-unknown (whether already registered
   in build.rs or not).
3. Behavioral verification executing the compiled wasm32-unknown-unknown module
   via wasm-ld + Node.js WebAssembly.instantiate across FFA King, Team King,
   Mosh Pit, Hardcore King, hill cycling, contested/uncontested scoring, traits,
   and kill/outside points.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NATIVE_DIR = ROOT / "crates/h3-sim/native"
BUILD_RS = ROOT / "crates/h3-sim/build.rs"
TOOLS_DIR = ROOT / "tools"

sys.path.insert(0, str(TOOLS_DIR))
import objective_king
import swat


def _find_h3_source() -> Path:
    if env := os.environ.get("H3_SOURCE"):
        return Path(env).resolve()
    local = ROOT / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    return (Path.home() / "tmp/halo3-decomp-ref").resolve()


def _find_llvm_bin() -> Path:
    if env := os.environ.get("H3_LLVM_BIN"):
        return Path(env)
    local = Path.home() / "tools/emsdk/upstream/bin"
    if local.is_dir():
        return local
    raise RuntimeError("Set H3_LLVM_BIN to directory containing clang++ and wasm-ld")


def _parse_build_rs_templates() -> list[str]:
    src = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for name in \[(.*?)\]", src, re.DOTALL)
    assert m, "Could not locate template list in build.rs"
    return re.findall(r'"([^"]+)"', m.group(1))


def _compile_reclaimer_modes() -> str:
    modes = os.environ.get("H3_RECLAIMER_MODES")
    if not modes:
        local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData/Local")
        modes = str(Path(local_app) / "ProjectReclaimer/Game Modes/Project Reclaimer")
    env = os.environ.copy()
    env["H3_RECLAIMER_MODES"] = modes
    res = subprocess.run(
        [sys.executable, str(TOOLS_DIR / "reclaimer_modes.py"), "--cpp"],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    return res.stdout


def expand_templates(templates: list[str], h3_source: Path) -> str:
    """Exact mirror of crates/h3-sim/build.rs @source expansion."""
    parts: list[str] = []
    for name in templates:
        template = NATIVE_DIR / name
        parts.append(f'#line 1 "{name}"\n')
        for idx, line in enumerate(template.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                parts.append(_compile_reclaimer_modes())
                parts.append(f'#line {idx + 2} "{name}"\n')
            elif line.startswith("// @source "):
                args = line[len("// @source ") :]
                fields = args.split("|")
                path, start, end = fields[0], fields[1], fields[2]
                body = (h3_source / path).read_text(encoding="utf8").replace("\r\n", "\n")
                cnt = body.count(start)
                assert cnt == 1, f"expected one {start!r} in {path}, found {cnt}"
                offset = body.find(start)
                rest = body[offset:]
                if end == "}":
                    pos = rest.find("\n}")
                    assert pos != -1, f"missing \\n}} after {start!r} in {path}"
                    n = pos + 2
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    assert indent.strip() == "", f"unaligned {start!r} in {path}"
                    needle = f"\n{indent}}}"
                    pos = rest.find(needle)
                    assert pos != -1, f"unclosed {start!r} in {path}"
                    n = pos + len(needle)
                elif end == ";":
                    pos = rest.find(";")
                    assert pos != -1, f"missing ; after {start!r} in {path}"
                    n = pos + 1
                elif end == "":
                    pos = rest.find("\n")
                    n = len(rest) if pos == -1 else pos
                else:
                    pos = rest.find(end)
                    assert pos != -1, f"missing {end!r} after {start!r} in {path}"
                    n = pos
                fragment = rest[:n]
                start_line = body[:offset].count("\n") + 1
                parts.append(f'#line {start_line} "{path}"\n{fragment}\n#line {idx + 2} "{name}"\n')
            else:
                parts.append(line + "\n")
    return "".join(parts)


def verify_bin_decodes() -> dict[str, dict]:
    tables = swat._load_tag_tables()
    gv = swat.MCC / "halo3/game_variants"
    expected = {
        "king of the hill-0_010.bin": {
            "name": "king",
            "teams": False,
            "score_to_win": 100,
            "moving_hill": 3,
            "moving_hill_order": 0,
            "inside_hill_points": 1,
            "outside_hill_points": 0,
            "uncontested_hill_bonus": 0,
            "kill_points": 0,
            "team_scoring_method": 3,
            "has_traits": False,
        },
        "king of the hill-1_010.bin": {
            "name": "team_king",
            "teams": True,
            "score_to_win": 150,
            "moving_hill": 4,
            "moving_hill_order": 0,
            "inside_hill_points": 0,
            "outside_hill_points": 0,
            "uncontested_hill_bonus": 1,
            "kill_points": 0,
            "team_scoring_method": 3,
            "has_traits": False,
        },
        "king of the hill-2_010.bin": {
            "name": "mosh_pit",
            "teams": False,
            "score_to_win": 100,
            "moving_hill": 0,
            "moving_hill_order": 0,
            "inside_hill_points": 1,
            "outside_hill_points": 0,
            "uncontested_hill_bonus": 0,
            "kill_points": 0,
            "team_scoring_method": 3,
            "has_traits": True,
        },
        "h3_4v4_hardcoreKing_250points.bin": {
            "name": "HARDCORE KING",
            "teams": True,
            "score_to_win": 250,
            "moving_hill": 5,
            "moving_hill_order": 1,
            "inside_hill_points": 0,
            "outside_hill_points": 0,
            "uncontested_hill_bonus": 1,
            "kill_points": 0,
            "team_scoring_method": 3,
            "has_traits": False,
        },
    }
    decoded: dict[str, dict] = {}
    for filename, exp in expected.items():
        v = swat.decode_variant(gv / filename, tables, 4, objective_king.decode)
        obj = v["objective"]
        assert v["metadata"]["name"] == exp["name"], (filename, v["metadata"]["name"])
        assert v["misc"]["teams_enabled"] == exp["teams"], filename
        assert obj["symmetric"] is True, filename
        assert obj["sudden_death"] == 0, filename
        assert obj["score_to_win"] == exp["score_to_win"], filename
        assert len(obj["options"]) <= 32 and len(obj["traits"]) == 1, filename
        for k in (
            "score_to_win",
            "moving_hill",
            "moving_hill_order",
            "inside_hill_points",
            "outside_hill_points",
            "uncontested_hill_bonus",
            "kill_points",
            "team_scoring_method",
        ):
            assert obj["fields"][k] == exp[k], f"{filename}: {k}={obj['fields'][k]} != {exp[k]}"
        if exp["has_traits"]:
            sv = obj["traits"][0]["shield_vitality"]
            assert sv["damage_resistance"] == 6 and sv["shield_recharge_rate"] == 9 and sv["vampirism"] == 3
        decoded[filename] = v
    print(f"[PASS] Decoded all {len(decoded)} King of the Hill .bin variants with exact padding")
    return decoded


def verify_compile(h3_source: Path, llvm_bin: Path, tmp: Path) -> Path:
    clang = llvm_bin / "clang++.exe"
    wasm_ld = llvm_bin / "wasm-ld.exe"

    # 1. Combined build.rs TU + objective_frame + objective_king (handles already registered or not).
    templates = _parse_build_rs_templates()
    if "objective_frame.cpp.in" not in templates:
        templates.append("objective_frame.cpp.in")
    if "objective_king.cpp.in" not in templates:
        templates.append("objective_king.cpp.in")

    combined_cpp = tmp / "combined_king.cpp"
    combined_cpp.write_text(expand_templates(templates, h3_source), encoding="utf8")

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
        out_o = tmp / f"combined_king_{target}.o"
        res = subprocess.run(
            [str(clang), f"--target={target}", *common_flags, str(combined_cpp), "-o", str(out_o)],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            raise RuntimeError(f"Compile failed for {target}:\n{res.stderr}")
        print(f"[PASS] Combined TU compiled cleanly with -Werror for {target}")

    # 2. Standalone wasm module for behavioral testing.
    standalone_cpp = tmp / "standalone_king.cpp"
    standalone_cpp.write_text(
        expand_templates(["objective_frame.cpp.in", "objective_king.cpp.in"], h3_source),
        encoding="utf8",
    )
    standalone_o = tmp / "standalone_king.o"
    subprocess.run(
        [str(clang), "--target=wasm32-unknown-unknown", *common_flags, str(standalone_cpp), "-o", str(standalone_o)],
        check=True,
    )
    wasm_path = tmp / "objective_king.wasm"
    subprocess.run(
        [
            str(wasm_ld),
            "--no-entry",
            "--export=h3_objective_king",
            str(standalone_o),
            "-o",
            str(wasm_path),
        ],
        check=True,
    )
    return wasm_path


BEHAVIOR_JS = r"""
import fs from 'node:fs';
import assert from 'node:assert/strict';

const [wasmPath, variantsJson] = process.argv.slice(2);
const variants = JSON.parse(fs.readFileSync(variantsJson, 'utf8'));
const wasmBytes = fs.readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const mem = instance.exports.memory;
const stepFn = instance.exports.h3_objective_king;

// Grow memory for Frame + 32KB state buffer.
mem.grow(4);
const base = mem.buffer.byteLength - 65536;
const FRAME_PTR = base;
const STATE_PTR = base + 32768;

// Exact C++ match_io::Frame layout (32-bit wasm32, 4-byte aligned):
// Header: 10 ints (40 bytes) + options[32] (128 bytes) = 168 bytes
// Player: 25 ints/floats = 100 bytes; players[16] = 1600 bytes (off 168..1768)
// Zone: 21 ints/floats = 84 bytes; zones[32] = 2688 bytes (off 1768..4456)
// Item: 15 ints/floats = 60 bytes; items[16] = 960 bytes (off 4456..5416)
// Tail: team_score[2] (8), custom_team_score (4), round_over (4), overtime (4),
//       winning_team (4), event_count (4), events[16][4] (256) => total 5700 bytes.
const OFF_OPTIONS = 40;
const OFF_PLAYERS = 168;
const PLAYER_STRIDE = 100;
const OFF_ZONES = 1768;
const ZONE_STRIDE = 84;
const OFF_TEAM_SCORE = 5416;
const OFF_CUSTOM_TEAM_SCORE = 5424;
const OFF_ROUND_OVER = 5428;
const OFF_OVERTIME = 5432;
const OFF_WINNING_TEAM = 5436;
const OFF_EVENT_COUNT = 5440;
const OFF_EVENTS = 5444;

const i32 = () => new Int32Array(mem.buffer, FRAME_PTR, 1500);
const u32 = () => new Uint32Array(mem.buffer, FRAME_PTR, 1500);
const f32 = () => new Float32Array(mem.buffer, FRAME_PTR, 1500);

function resetMemory() {
    new Uint8Array(mem.buffer, FRAME_PTR, 65536).fill(0);
}

function setHeader({ engine = 4, initialize = 0, tick = 0, round = 0, seed = 0x12345678,
                     playerCount = 4, zoneCount = 3, teams = 0, defending = 0, seconds = 0, options = [] }) {
    const a = i32();
    a[0] = engine; a[1] = initialize; a[2] = tick; a[3] = round;
    u32()[4] = seed >>> 0;
    a[5] = playerCount; a[6] = zoneCount; a[7] = teams; a[8] = defending; a[9] = seconds;
    for (let i = 0; i < 32; i++) a[(OFF_OPTIONS >> 2) + i] = options[i] ?? 0;
}

function setPlayer(idx, { team, alive = 1, spawned = 0, killedBy = -2 }) {
    const a = i32();
    const o = (OFF_PLAYERS + idx * PLAYER_STRIDE) >> 2;
    a[o + 0] = team;
    a[o + 1] = alive;
    a[o + 2] = spawned;
    a[o + 3] = killedBy;
    // Parent resets per-tick outputs before calling controller
    a[o + 21] = 0;
    a[o + 22] = 0;
    a[o + 23] = -1;
    a[o + 24] = -1;
}

function getPlayer(idx) {
    const a = i32();
    const o = (OFF_PLAYERS + idx * PLAYER_STRIDE) >> 2;
    return {
        score: a[o + 20],
        role: a[o + 21],
        traits: a[o + 22],
        forceTeam: a[o + 23],
        enemies: a[o + 24],
    };
}

function setZone(idx, { kind = 18, team = 8, sequence = idx, inside = 0 }) {
    const a = i32();
    const u = u32();
    const o = (OFF_ZONES + idx * ZONE_STRIDE) >> 2;
    a[o + 0] = kind;
    a[o + 1] = team;
    a[o + 2] = sequence;
    a[o + 3] = 2;
    u[o + 17] = inside >>> 0;
}

function getZone(idx) {
    const a = i32();
    const f = f32();
    const o = (OFF_ZONES + idx * ZONE_STRIDE) >> 2;
    return { active: a[o + 18], owner: a[o + 19], progress: f[o + 20] };
}

function getEvents() {
    const a = i32();
    const n = a[OFF_EVENT_COUNT >> 2];
    const out = [];
    for (let i = 0; i < n; i++) {
        const o = (OFF_EVENTS >> 2) + i * 4;
        out.push([a[o], a[o + 1], a[o + 2], a[o + 3]]);
    }
    return out;
}

function findActiveZone(n) {
    const active = [];
    for (let z = 0; z < n; z++) {
        if (getZone(z).active > 0) active.push(z);
    }
    return active;
}

// --- Test 1: FFA King (king of the hill-0_010.bin) ---
{
    resetMemory();
    const v = variants['king of the hill-0_010.bin'];
    // Unsorted spawn_sequence: zone 0 seq=2, zone 1 seq=0, zone 2 seq=1 -> zone 1 MUST be initial hill.
    setHeader({ initialize: 1, tick: 0, playerCount: 3, zoneCount: 3, teams: 0, options: v.objective.options });
    for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 0 });
    setZone(0, { sequence: 2 });
    setZone(1, { sequence: 0 });
    setZone(2, { sequence: 1 });
    stepFn(FRAME_PTR, STATE_PTR);

    assert.deepEqual(findActiveZone(3), [1], 'initial hill must be lowest spawn_sequence');
    assert.equal(getZone(1).active, 1);
    assert.equal(getZone(1).owner, -1);

    // Tick 1: P0 enters hill 1
    setHeader({ initialize: 0, tick: 1, playerCount: 3, zoneCount: 3, teams: 0, options: v.objective.options });
    for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 1, spawned: 1 });
    setZone(1, { sequence: 0, inside: 1 << 0 });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getZone(1).active, 1);
    assert.equal(getZone(1).owner, 0);
    assert.equal(getPlayer(0).traits, 1);
    assert.equal(getPlayer(1).traits, 0);
    assert.ok(getEvents().some(e => e[0] === 1), 'hill controlled event expected');

    // Run ticks 2..30: P0 scores +1 at tick 30
    for (let t = 2; t <= 30; t++) {
        i32()[2] = t;
        for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 1 });
        setZone(1, { sequence: 0, inside: 1 << 0 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getPlayer(0).score, 1, 'P0 must score 1 point after 30 ticks in hill');

    // Tick 31: P1 also enters hill -> contested! Both still get traits=1 and inside_hill_points=1
    i32()[2] = 31;
    for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 1 });
    setZone(1, { sequence: 0, inside: (1 << 0) | (1 << 1) });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getZone(1).active, 2, 'FFA hill with 2 players must be contested');
    assert.equal(getZone(1).owner, -1);
    assert.equal(getPlayer(0).traits, 1);
    assert.equal(getPlayer(1).traits, 1);
    assert.ok(getEvents().some(e => e[0] === 2), 'hill contested event expected');

    // Run to tick 60 -> P0 gets +1 (at 60 ticks in hill), P1 gets +1 at tick 60 (30 ticks in hill)
    for (let t = 32; t <= 60; t++) {
        i32()[2] = t;
        for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 1 });
        setZone(1, { sequence: 0, inside: (1 << 0) | (1 << 1) });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getPlayer(0).score, 2);
    assert.equal(getPlayer(1).score, 1);

    // Run to tick 900 (moving_hill=3 => 30s = 900 ticks): hill must move!
    let moved = false;
    for (let t = 61; t <= 900; t++) {
        i32()[2] = t;
        for (let i = 0; i < 3; i++) setPlayer(i, { team: i, alive: 1 });
        setZone(1, { sequence: 0, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (getEvents().some(e => e[0] === 4)) moved = true;
    }
    assert.equal(moved, true, 'hill must move at 900 ticks');
    const newActive = findActiveZone(3);
    assert.equal(newActive.length, 1);
    assert.notEqual(newActive[0], 1, 'random hill move must not pick same hill when >1 areas exist');
    console.log('[PASS] Test 1: FFA King (king of the hill-0_010.bin)');
}

// --- Test 2: Team King (king of the hill-1_010.bin) ---
{
    resetMemory();
    const v = variants['king of the hill-1_010.bin'];
    setHeader({ initialize: 1, tick: 0, playerCount: 4, zoneCount: 3, teams: 1, options: v.objective.options });
    setPlayer(0, { team: 0, alive: 0 });
    setPlayer(1, { team: 0, alive: 0 });
    setPlayer(2, { team: 1, alive: 0 });
    setPlayer(3, { team: 1, alive: 0 });
    for (let z = 0; z < 3; z++) setZone(z, { sequence: z });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(i32()[OFF_CUSTOM_TEAM_SCORE >> 2], 1);

    // 2 teammates on Team 0 in hill 0 for 30 ticks -> team_scoring_method==3 awards +1 to ONLY ONE player, team_score[0]==1
    for (let t = 1; t <= 30; t++) {
        i32()[1] = 0; i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 0, alive: 1 });
        setPlayer(2, { team: 1, alive: 1 });
        setPlayer(3, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: (1 << 0) | (1 << 1) });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getZone(0).active, 1);
    assert.equal(getZone(0).owner, 0);
    assert.equal(getPlayer(0).score + getPlayer(1).score, 1, 'team_scoring_method=3 must award +1 to exactly one teammate');
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 1, 'team_score[0] must be 1');

    // Now P2 (Team 1) enters -> contested! Team King has inside_hill_points=0, uncontested_hill_bonus=1 -> NO points while contested!
    for (let t = 31; t <= 90; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 0, alive: 1 });
        setPlayer(2, { team: 1, alive: 1 });
        setPlayer(3, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: (1 << 0) | (1 << 2) });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getZone(0).active, 2, 'Team King must be contested with both teams inside');
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 1, 'Team 0 must not gain points while contested');
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 0, 'Team 1 must not gain points while contested');
    console.log('[PASS] Test 2: Team King (king of the hill-1_010.bin)');
}

// --- Test 3: Mosh Pit (king of the hill-2_010.bin) ---
{
    resetMemory();
    const v = variants['king of the hill-2_010.bin'];
    setHeader({ initialize: 1, tick: 0, playerCount: 2, zoneCount: 3, teams: 0, options: v.objective.options });
    setPlayer(0, { team: 0, alive: 0 });
    setPlayer(1, { team: 1, alive: 0 });
    for (let z = 0; z < 3; z++) setZone(z, { sequence: z });
    stepFn(FRAME_PTR, STATE_PTR);

    for (let t = 1; t <= 2000; t++) {
        i32()[1] = 0; i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: t <= 30 ? (1 << 0) : 0 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (t === 15) assert.equal(getPlayer(0).traits, 1, 'Mosh Pit inside-hill traits bit 0 must be set');
        if (t === 31) assert.equal(getPlayer(0).traits, 0, 'Mosh Pit traits must clear on leaving hill');
    }
    assert.deepEqual(findActiveZone(3), [0], 'Mosh Pit stationary hill must never move');
    assert.equal(getZone(0).progress, 0.0);
    console.log('[PASS] Test 3: Mosh Pit (king of the hill-2_010.bin)');
}

// --- Test 4: In-order cycling + kill_points + outside_hill_points ---
{
    resetMemory();
    // moving_hill=1 (10s=300 ticks), moving_hill_order=1 (in_order), inside=1, outside=2, uncontested=0, kill=3, tsm=3
    const opts = [0, 100, 1, 1, 1, 2, 0, 3, 3];
    setHeader({ initialize: 1, tick: 0, playerCount: 2, zoneCount: 3, teams: 0, options: opts });
    setPlayer(0, { team: 0, alive: 0 });
    setPlayer(1, { team: 1, alive: 0 });
    for (let z = 0; z < 3; z++) setZone(z, { sequence: z });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.deepEqual(findActiveZone(3), [0]);

    // Tick 1: P0 kills P1 -> +3 kill_points
    i32()[1] = 0; i32()[2] = 1;
    setPlayer(0, { team: 0, alive: 1 });
    setPlayer(1, { team: 1, alive: 0, killedBy: 0 });
    setZone(0, { sequence: 0, inside: 0 });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getPlayer(0).score, 3, 'kill_points must award +3');

    // Ticks 2..30: P0 outside hill for 30 ticks -> +2 outside_hill_points
    for (let t = 2; t <= 30; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getPlayer(0).score, 5, 'outside_hill_points must award +2 after 30 ticks');

    // Advance to tick 300 -> hill 1; tick 600 -> hill 2; tick 900 -> wraps to hill 0
    for (let t = 31; t <= 900; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (t === 300) assert.deepEqual(findActiveZone(3), [1], 'in-order move 1 -> hill 1');
        if (t === 600) assert.deepEqual(findActiveZone(3), [2], 'in-order move 2 -> hill 2');
        if (t === 900) assert.deepEqual(findActiveZone(3), [0], 'in-order move 3 -> wrap to hill 0');
    }
    console.log('[PASS] Test 4: In-order cycling, kill_points, outside_hill_points');
}
"""


def main() -> None:
    h3_source = _find_h3_source()
    llvm_bin = _find_llvm_bin()
    decoded = verify_bin_decodes()
    with tempfile.TemporaryDirectory(prefix="verify_objective_king_") as td:
        tmp = Path(td)
        wasm_path = verify_compile(h3_source, llvm_bin, tmp)
        variants_json = tmp / "variants.json"
        variants_json.write_text(json.dumps(decoded), encoding="utf8")
        js_path = tmp / "run.mjs"
        js_path.write_text(BEHAVIOR_JS, encoding="utf8")
        subprocess.run(["node", str(js_path), str(wasm_path), str(variants_json)], check=True)
    print("ALL KING OF THE HILL CHECKS PASSED")


if __name__ == "__main__":
    main()
