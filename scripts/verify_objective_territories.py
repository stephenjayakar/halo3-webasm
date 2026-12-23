"""Standalone verification for Halo 3 Territories (engine_type 8).

Checks:
1. All shipped MCC Territories .bin decodes via swat.decode_variant + objective_territories.decode.
2. Full build.rs combined-template compilation with -Werror for both
   x86_64-pc-windows-msvc and wasm32-unknown-unknown (whether already registered
   in build.rs or not).
3. Behavioral verification executing the compiled wasm32-unknown-unknown module
   via wasm-ld + Node.js WebAssembly.instantiate across One-Sided Territories,
   Land Grab, Flag Rally, multi-player capture speeds (6/8/9), contested pause,
   progress decay, lock after capture, defender/attacker traits, round-end grace
   period, and sudden death.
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
import objective_territories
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
        "territories-0_010.bin": {
            "name": "territories",
            "one_sided": True,
            "lock_after_first_capture": True,
            "respawn_on_capture": 0,
            "capture_time": 30,
            "sudden_death_time": -1,
            "symmetric": False,
        },
        "territories-1_010.bin": {
            "name": "land_grab",
            "one_sided": False,
            "lock_after_first_capture": True,
            "respawn_on_capture": 0,
            "capture_time": 30,
            "sudden_death_time": -1,
            "symmetric": True,
        },
        "territories-2_010.bin": {
            "name": "flag_rally",
            "one_sided": False,
            "lock_after_first_capture": False,
            "respawn_on_capture": 0,
            "capture_time": 10,
            "sudden_death_time": -1,
            "symmetric": True,
        },
    }
    decoded: dict[str, dict] = {}
    for filename, exp in expected.items():
        v = swat.decode_variant(gv / filename, tables, 8, objective_territories.decode)
        obj = v["objective"]
        assert v["metadata"]["name"] == exp["name"], (filename, v["metadata"]["name"])
        assert v["misc"]["teams_enabled"] is True, filename
        assert obj["symmetric"] is exp["symmetric"], filename
        assert obj["score_to_win"] == 0, filename
        assert obj["sudden_death"] == exp["sudden_death_time"], filename
        assert len(obj["options"]) <= 32 and len(obj["traits"]) == 2, filename
        for k in (
            "one_sided",
            "lock_after_first_capture",
            "respawn_on_capture",
            "capture_time",
            "sudden_death_time",
        ):
            assert obj["fields"][k] == exp[k], f"{filename}: {k}={obj['fields'][k]} != {exp[k]}"
        decoded[filename] = v
    print(f"[PASS] Decoded all {len(decoded)} Territories .bin variants with exact padding")
    return decoded


def verify_compile(h3_source: Path, llvm_bin: Path, tmp: Path) -> Path:
    clang = llvm_bin / "clang++.exe"
    wasm_ld = llvm_bin / "wasm-ld.exe"

    # 1. Combined build.rs TU + objective_frame + objective_king + objective_territories
    #    (verifies zero symbol collisions when both engines are compiled together).
    templates = _parse_build_rs_templates()
    for name in ("objective_frame.cpp.in", "objective_king.cpp.in", "objective_territories.cpp.in"):
        if name not in templates and (NATIVE_DIR / name).is_file():
            templates.append(name)

    combined_cpp = tmp / "combined_territories.cpp"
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
        out_o = tmp / f"combined_territories_{target}.o"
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
    standalone_cpp = tmp / "standalone_territories.cpp"
    standalone_cpp.write_text(
        expand_templates(["objective_frame.cpp.in", "objective_territories.cpp.in"], h3_source),
        encoding="utf8",
    )
    standalone_o = tmp / "standalone_territories.o"
    subprocess.run(
        [str(clang), "--target=wasm32-unknown-unknown", *common_flags, str(standalone_cpp), "-o", str(standalone_o)],
        check=True,
    )
    wasm_path = tmp / "objective_territories.wasm"
    subprocess.run(
        [
            str(wasm_ld),
            "--no-entry",
            "--export=h3_objective_territories",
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
const stepFn = instance.exports.h3_objective_territories;

mem.grow(4);
const base = mem.buffer.byteLength - 65536;
const FRAME_PTR = base;
const STATE_PTR = base + 32768;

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

function setHeader({ engine = 8, initialize = 0, tick = 0, round = 0, seed = 0x12345678,
                     playerCount = 6, zoneCount = 3, teams = 1, defending = 0, seconds = 240, options = [] }) {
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
    a[o + 21] = 0;
    a[o + 22] = 0;
    a[o + 23] = -1;
    a[o + 24] = -1;
}

function getPlayer(idx) {
    const a = i32();
    const o = (OFF_PLAYERS + idx * PLAYER_STRIDE) >> 2;
    return { traits: a[o + 22] };
}

function setZone(idx, { kind = 20, team = 8, sequence = idx, inside = 0 }) {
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

// --- Test 1: One-Sided Territories (territories-0_010.bin) ---
// Speed scaling (+6/+8/+9), contested pause, decay (-6), traits (def=1, att=2),
// lock after capture, defender score not decremented, round-over on all locked.
{
    resetMemory();
    const v = variants['territories-0_010.bin']; // one_sided=1, lock=1, cap=30s (5400 progress units), sd=-1
    // Players 0,1,2 = Team 0 (defending), Players 3,4,5 = Team 1 (attacking)
    setHeader({ initialize: 1, tick: 0, round: 0, playerCount: 6, zoneCount: 2, defending: 0, seconds: 240, options: v.objective.options });
    for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 0 });
    setZone(0, { sequence: 0 });
    setZone(1, { sequence: 1 });
    stepFn(FRAME_PTR, STATE_PTR);

    assert.equal(i32()[OFF_CUSTOM_TEAM_SCORE >> 2], 1);
    assert.equal(getZone(0).owner, 0, 'one-sided territory 0 must start owned by defending team 0');
    assert.equal(getZone(1).owner, 0, 'one-sided territory 1 must start owned by defending team 0');
    assert.equal(getZone(0).active, 1);

    // Tick 1: Defender P0 in zone 0 -> traits=1; Attacker P3 in zone 1 -> traits=2, progress = 6/5400
    i32()[1] = 0; i32()[2] = 1;
    for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 1 });
    setZone(0, { sequence: 0, inside: 1 << 0 });
    setZone(1, { sequence: 1, inside: 1 << 3 });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getPlayer(0).traits, 1, 'defender in own territory must get defender_traits (bit 0)');
    assert.equal(getPlayer(3).traits, 2, 'attacker in enemy territory must get attacker_traits (bit 1)');
    assert.ok(Math.abs(getZone(1).progress - 6 / 5400) < 1e-6);

    // Tick 2: Contested in zone 1 (P0 + P3) -> active=2, progress stays 6/5400
    i32()[2] = 2;
    for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 1 });
    setZone(0, { sequence: 0, inside: 0 });
    setZone(1, { sequence: 1, inside: (1 << 0) | (1 << 3) });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getZone(1).active, 2, 'contested territory must have active=2');
    assert.ok(Math.abs(getZone(1).progress - 6 / 5400) < 1e-6, 'contested territory must pause capture');

    // Tick 3: Empty zone 1 -> decays by 6 back to 0!
    i32()[2] = 3;
    for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 1 });
    setZone(1, { sequence: 1, inside: 0 });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getZone(1).active, 1);
    assert.equal(getZone(1).progress, 0.0, 'progress must decay by 6 per tick when unoccupied');

    // Speed test: 2 attackers (P3, P4) in zone 0 -> +8/tick -> 5400 / 8 = 675 ticks to capture!
    for (let t = 4; t <= 4 + 674; t++) {
        i32()[2] = t;
        for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 1 });
        setZone(0, { sequence: 0, inside: (1 << 3) | (1 << 4) });
        setZone(1, { sequence: 1, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (t < 4 + 674) assert.equal(getZone(0).owner, 0);
    }
    assert.equal(getZone(0).owner, 1, 'zone 0 must be captured by Team 1 after exactly 675 ticks with 2 attackers');
    assert.equal(getZone(0).active, 0, 'zone 0 must lock (active=0) after first capture');
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 0, 'defending team score must NOT be decremented in one-sided');
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 1, 'attacking team score must increment to 1');
    assert.ok(getEvents().some(e => e[0] === 1), 'capture event (1) expected');
    assert.ok(getEvents().some(e => e[0] === 3), 'lock event (3) expected');
    assert.equal(i32()[OFF_ROUND_OVER >> 2], 0);

    // 3 attackers (P3, P4, P5) in zone 1 -> +9/tick -> 5400 / 9 = 600 ticks to capture!
    for (let t = 679; t <= 679 + 599; t++) {
        i32()[2] = t;
        for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 0 });
        setZone(1, { sequence: 1, inside: (1 << 3) | (1 << 4) | (1 << 5) });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getZone(1).owner, 1, 'zone 1 must be captured after exactly 600 ticks with 3 attackers');
    assert.equal(getZone(1).active, 0);
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 2);
    assert.equal(i32()[OFF_ROUND_OVER >> 2], 1, 'round must end immediately when all territories are locked');
    assert.equal(i32()[OFF_WINNING_TEAM >> 2], 1, 'attacking team 1 must win');

    // Round 1: Defending team flips to Team 1
    setHeader({ initialize: 1, tick: 0, round: 1, playerCount: 6, zoneCount: 2, defending: 1, seconds: 240, options: v.objective.options });
    for (let i = 0; i < 6; i++) setPlayer(i, { team: i < 3 ? 0 : 1, alive: 0 });
    setZone(0, { sequence: 0 });
    setZone(1, { sequence: 1 });
    stepFn(FRAME_PTR, STATE_PTR);
    assert.equal(getZone(0).owner, 1, 'round 1 defending team must be Team 1');
    assert.equal(getZone(1).owner, 1);
    console.log('[PASS] Test 1: One-Sided Territories (territories-0_010.bin)');
}

// --- Test 2: Land Grab (territories-1_010.bin) ---
{
    resetMemory();
    const v = variants['territories-1_010.bin']; // one_sided=0, lock=1, cap=30s (900 ticks for 1 player)
    setHeader({ initialize: 1, tick: 0, round: 0, playerCount: 4, zoneCount: 3, defending: 0, seconds: 180, options: v.objective.options });
    for (let i = 0; i < 4; i++) setPlayer(i, { team: i < 2 ? 0 : 1, alive: 0 });
    for (let z = 0; z < 3; z++) setZone(z, { sequence: z });
    stepFn(FRAME_PTR, STATE_PTR);

    for (let z = 0; z < 3; z++) {
        assert.equal(getZone(z).owner, -1, 'Land Grab territories must start neutral');
        assert.equal(getZone(z).active, 1);
    }

    // Team 0 captures zones 0 and 1 simultaneously (1 player each -> 900 ticks), Team 1 captures zone 2 (1 player -> 900 ticks)
    for (let t = 1; t <= 900; t++) {
        i32()[1] = 0; i32()[2] = t;
        for (let i = 0; i < 4; i++) setPlayer(i, { team: i < 2 ? 0 : 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 1 << 0 });
        setZone(1, { sequence: 1, inside: 1 << 1 });
        setZone(2, { sequence: 2, inside: 1 << 2 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 2);
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 1);
    assert.equal(i32()[OFF_ROUND_OVER >> 2], 1, 'Land Grab must end when all 3 territories are locked');
    assert.equal(i32()[OFF_WINNING_TEAM >> 2], 0, 'Team 0 (2 territories) must beat Team 1 (1 territory)');
    console.log('[PASS] Test 2: Land Grab (territories-1_010.bin)');
}

// --- Test 3: Flag Rally (territories-2_010.bin) ---
// Unlocked captures, stealing enemy territory (-1/+1), 6s grace period when 1 team owns all.
{
    resetMemory();
    const v = variants['territories-2_010.bin']; // one_sided=0, lock=0, cap=10s (300 ticks for 1 player)
    setHeader({ initialize: 1, tick: 0, round: 0, playerCount: 2, zoneCount: 2, defending: 0, seconds: 180, options: v.objective.options });
    setPlayer(0, { team: 0, alive: 0 });
    setPlayer(1, { team: 1, alive: 0 });
    setZone(0, { sequence: 0 });
    setZone(1, { sequence: 1 });
    stepFn(FRAME_PTR, STATE_PTR);

    // Team 0 captures zone 0 in 300 ticks -> unlocked (active=1)
    for (let t = 1; t <= 300; t++) {
        i32()[1] = 0; i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 1 << 0 });
        setZone(1, { sequence: 1, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(getZone(0).owner, 0);
    assert.equal(getZone(0).active, 1, 'Flag Rally territory must stay unlocked');
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 1);

    // Team 1 steals zone 0 in 300 ticks -> Team 0 loses 1, Team 1 gains 1
    let sawLost = false;
    for (let t = 301; t <= 600; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 1 << 1 });
        setZone(1, { sequence: 1, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (getEvents().some(e => e[0] === 2)) sawLost = true;
    }
    assert.equal(sawLost, true, 'stealing territory must emit lost event (2)');
    assert.equal(getZone(0).owner, 1);
    assert.equal(i32()[OFF_TEAM_SCORE >> 2], 0);
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 1);

    // Team 1 captures zone 1 too -> owns all 2 territories -> 6s grace period (179 ticks) then round_over=1!
    for (let t = 601; t <= 900; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 0 });
        setZone(1, { sequence: 1, inside: 1 << 1 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(i32()[(OFF_TEAM_SCORE >> 2) + 1], 2);
    assert.equal(i32()[OFF_ROUND_OVER >> 2], 0, 'must start 6s grace period before ending round');

    // Run 179 ticks of grace period (uncontested) -> ends on tick 900 + 179 = 1079
    for (let t = 901; t <= 1079; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 0 });
        setZone(1, { sequence: 1, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
        if (t < 1079) assert.equal(i32()[OFF_ROUND_OVER >> 2], 0);
    }
    assert.equal(i32()[OFF_ROUND_OVER >> 2], 1, 'round must end after 6s grace period');
    assert.equal(i32()[OFF_WINNING_TEAM >> 2], 1);
    console.log('[PASS] Test 3: Flag Rally (territories-2_010.bin)');
}

// --- Test 4: Sudden Death at time limit ---
{
    resetMemory();
    const v = variants['territories-2_010.bin']; // sd=-1 (unlimited sudden death), cap=10s
    // Short 10s round (300 ticks)
    setHeader({ initialize: 1, tick: 0, round: 0, playerCount: 2, zoneCount: 2, defending: 0, seconds: 10, options: v.objective.options });
    setPlayer(0, { team: 0, alive: 0 });
    setPlayer(1, { team: 1, alive: 0 });
    setZone(0, { sequence: 0 });
    setZone(1, { sequence: 1 });
    stepFn(FRAME_PTR, STATE_PTR);

    // At tick 300 (time_left == 0), P0 is actively capturing zone 0 while zone 1 is idle.
    i32()[1] = 0; i32()[2] = 300;
    setPlayer(0, { team: 0, alive: 1 });
    setPlayer(1, { team: 1, alive: 1 });
    setZone(0, { sequence: 0, inside: 1 << 0 });
    setZone(1, { sequence: 1, inside: 0 });
    stepFn(FRAME_PTR, STATE_PTR);

    assert.equal(i32()[OFF_OVERTIME >> 2], 1, 'sudden death must activate at time limit when territory is contested/capturing');
    assert.equal(getZone(1).active, 0, 'idle territories must lock when sudden death starts');
    assert.equal(getZone(0).active, 1, 'actively contested/capturing territory must stay active during sudden death');

    // P0 steps off -> 6s grace period (179 ticks), then overtime clears to 0
    for (let t = 301; t <= 480; t++) {
        i32()[2] = t;
        setPlayer(0, { team: 0, alive: 1 });
        setPlayer(1, { team: 1, alive: 1 });
        setZone(0, { sequence: 0, inside: 0 });
        setZone(1, { sequence: 1, inside: 0 });
        stepFn(FRAME_PTR, STATE_PTR);
    }
    assert.equal(i32()[OFF_OVERTIME >> 2], 0, 'overtime must clear after 6s uncontested grace period');
    console.log('[PASS] Test 4: Sudden Death & Grace Period');
}
"""


def main() -> None:
    h3_source = _find_h3_source()
    llvm_bin = _find_llvm_bin()
    decoded = verify_bin_decodes()
    with tempfile.TemporaryDirectory(prefix="verify_objective_territories_") as td:
        tmp = Path(td)
        wasm_path = verify_compile(h3_source, llvm_bin, tmp)
        variants_json = tmp / "variants.json"
        variants_json.write_text(json.dumps(decoded), encoding="utf8")
        js_path = tmp / "run.mjs"
        js_path.write_text(BEHAVIOR_JS, encoding="utf8")
        subprocess.run(["node", str(js_path), str(wasm_path), str(variants_json)], check=True)
    print("ALL TERRITORIES CHECKS PASSED")


if __name__ == "__main__":
    main()
