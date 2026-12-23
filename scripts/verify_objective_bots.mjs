#!/usr/bin/env node
// Verify crates/h3-sim/native/objective_bots.cpp.in:
// 1. Source parity checks against the reference checkout (or H3_SOURCE).
// 2. Native x86_64-pc-windows-msvc and wasm32-unknown-unknown compilation with -Werror
//    (both standalone after objective_frame.cpp.in and combined with all build.rs templates).
// 3. Standalone native x64 behavioral test suite covering all 8 non-Slayer objective engines,
//    Slayer/Sandbox no-op, round re-initialization, memory bounds, and non-bot/dead filtering.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const NATIVE = path.join(ROOT, "crates/h3-sim/native");
const BUILD_RS = path.join(ROOT, "crates/h3-sim/build.rs");
const WORK_DIR = path.join(ROOT, "work/objective_bots");

function findH3Source() {
  if (process.env.H3_SOURCE) {
    const p = path.resolve(process.env.H3_SOURCE);
    if (fs.existsSync(path.join(p, "source"))) return p;
  }
  const local = path.resolve(ROOT, "../ref/halo-3");
  if (fs.existsSync(path.join(local, "source"))) return local;
  const home = process.env.USERPROFILE || os.homedir();
  const def = path.join(home, "tmp/halo3-decomp-ref");
  assert(fs.existsSync(path.join(def, "source")), `Missing Halo 3 decomp at ${def}`);
  return def;
}

function findClang() {
  const exe = process.platform === "win32" ? "clang++.exe" : "clang++";
  if (process.env.H3_LLVM_BIN) {
    const p = path.join(process.env.H3_LLVM_BIN, exe);
    if (fs.existsSync(p)) return p;
  }
  const home = process.env.USERPROFILE || os.homedir();
  const p = path.join(home, "tools/emsdk/upstream/bin", exe);
  assert(fs.existsSync(p), `Missing clang++ at ${p}`);
  return p;
}

function expandTemplates(h3Source, templateNames) {
  let unit = "";
  const importedFiles = new Set();
  let sourceDirectiveCount = 0;

  for (const name of templateNames) {
    const templatePath = path.join(NATIVE, name);
    unit += `#line 1 "${name}"\n`;
    const lines = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line === "// @reclaimer-modes") {
        const py = process.env.PYTHON || "python";
        const out = execFileSync(py, [path.join(ROOT, "tools/reclaimer_modes.py"), "--cpp"], {
          encoding: "utf8",
        });
        unit += out;
        unit += `#line ${idx + 2} "${name}"\n`;
      } else if (line.startsWith("// @source ")) {
        const args = line.slice("// @source ".length);
        const parts = args.split("|");
        const relPath = parts[0];
        const start = parts[1];
        const end = parts[2];
        const fullPath = path.join(h3Source, relPath);
        const body = fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
        const count = body.split(start).length - 1;
        assert.equal(count, 1, `expected one ${JSON.stringify(start)} in ${relPath}, found ${count}`);
        const offset = body.indexOf(start);
        const rest = body.slice(offset);
        let n;
        if (end === "}") {
          const pos = rest.indexOf("\n}");
          assert(pos >= 0, `missing \\n} after ${start} in ${relPath}`);
          n = pos + 2;
        } else if (end === "block") {
          const before = body.slice(0, offset);
          const lastNl = before.lastIndexOf("\n");
          const indent = lastNl >= 0 ? before.slice(lastNl + 1) : before;
          assert.equal(indent.trim(), "", `unaligned ${start} in ${relPath}`);
          const endTok = `\n${indent}}`;
          const pos = rest.indexOf(endTok);
          assert(pos >= 0, `unclosed ${start} in ${relPath}`);
          n = pos + endTok.length;
        } else if (end === ";") {
          const pos = rest.indexOf(";");
          assert(pos >= 0, `missing ; after ${start} in ${relPath}`);
          n = pos + 1;
        } else if (end === "") {
          const pos = rest.indexOf("\n");
          n = pos >= 0 ? pos : rest.length;
        } else {
          const pos = rest.indexOf(end);
          assert(pos >= 0, `missing ${JSON.stringify(end)} after ${start} in ${relPath}`);
          n = pos;
        }
        const fragment = rest.slice(0, n);
        const startLine = body.slice(0, offset).split("\n").length;
        unit += `#line ${startLine} "${relPath}"\n${fragment}\n#line ${idx + 2} "${name}"\n`;
        if (name === "objective_bots.cpp.in") {
          importedFiles.add(relPath);
          sourceDirectiveCount++;
        }
      } else {
        unit += line + "\n";
      }
    }
  }

  return { unit, importedFiles, sourceDirectiveCount };
}

function readBuildRsTemplates() {
  const text = fs.readFileSync(BUILD_RS, "utf8");
  const m = text.match(/for name in \[(.*?)\]/s);
  assert(m, "Could not find template list in crates/h3-sim/build.rs");
  const names = [...m[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((x) => x[1]);
  if (!names.includes("objective_frame.cpp.in")) names.push("objective_frame.cpp.in");
  if (!names.includes("objective_bots.cpp.in")) names.push("objective_bots.cpp.in");
  return names;
}

function verifySourceParity(h3Source) {
  const { importedFiles, sourceDirectiveCount } = expandTemplates(h3Source, [
    "objective_frame.cpp.in",
    "objective_bots.cpp.in",
  ]);
  assert(sourceDirectiveCount >= 18, `Expected >= 18 @source imports, got ${sourceDirectiveCount}`);
  for (const required of [
    "port/app/features/mp_bots.cpp",
    "port/sdk/bots/navigation.h",
    "port/sdk/bots/mode_policy.h",
    "port/sdk/bots/behavior.h",
    "port/sdk/bots/team_mind.h",
  ]) {
    assert(importedFiles.has(required), `Missing required @source import from ${required}`);
  }
  const tplText = fs.readFileSync(path.join(NATIVE, "objective_bots.cpp.in"), "utf8");
  assert(!tplText.includes("objective_ctf"), "Must not depend on objective_ctf");
  assert(!tplText.includes("objective_assault"), "Must not depend on objective_assault");
  assert(!tplText.includes("objective_king"), "Must not depend on objective_king");
  assert(!tplText.includes("objective_oddball"), "Must not depend on objective_oddball");
  assert(!tplText.includes("objective_territories"), "Must not depend on objective_territories");
  assert(!tplText.includes("objective_vip"), "Must not depend on objective_vip");
  assert(!tplText.includes("objective_infection"), "Must not depend on objective_infection");
  assert(!tplText.includes("objective_juggernaut"), "Must not depend on objective_juggernaut");
  console.log(
    `[OK] source parity: ${sourceDirectiveCount} @source imports across ${[...importedFiles].join(", ")}`
  );
}

function verifyCompiles(clang, h3Source) {
  fs.mkdirSync(WORK_DIR, { recursive: true });

  const commonFlags = [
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
  ];

  // 1. Standalone compile (bridge math macros + objective_frame.cpp.in + objective_bots.cpp.in)
  const standaloneExpanded = expandTemplates(h3Source, [
    "objective_frame.cpp.in",
    "objective_bots.cpp.in",
  ]);
  const standaloneSrc =
    "#define fabsf __builtin_fabsf\n#define sqrtf __builtin_sqrtf\n" + standaloneExpanded.unit;
  const standaloneCpp = path.join(WORK_DIR, "standalone_objective_bots.cpp");
  fs.writeFileSync(standaloneCpp, standaloneSrc, "utf8");

  for (const target of ["x86_64-pc-windows-msvc", "wasm32-unknown-unknown"]) {
    const obj = path.join(WORK_DIR, `standalone_${target}.o`);
    execFileSync(clang, [`--target=${target}`, ...commonFlags, standaloneCpp, "-o", obj], {
      stdio: "inherit",
    });
    console.log(`[OK] standalone compile (${target})`);
  }

  // 2. Full combined build.rs TU compile
  const templates = readBuildRsTemplates();
  const combinedExpanded = expandTemplates(h3Source, templates);
  const combinedCpp = path.join(WORK_DIR, "combined_source_port.cpp");
  fs.writeFileSync(combinedCpp, combinedExpanded.unit, "utf8");

  for (const target of ["x86_64-pc-windows-msvc", "wasm32-unknown-unknown"]) {
    const obj = path.join(WORK_DIR, `combined_${target}.o`);
    execFileSync(clang, [`--target=${target}`, ...commonFlags, combinedCpp, "-o", obj], {
      stdio: "inherit",
    });
    console.log(`[OK] combined build.rs TU compile (${target}, ${templates.length} templates)`);
  }
}

function verifyBehavior(clang, h3Source) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const expanded = expandTemplates(h3Source, ["objective_frame.cpp.in", "objective_bots.cpp.in"]);
  const testCpp = path.join(WORK_DIR, "test_objective_bots.cpp");
  const testExe = path.join(WORK_DIR, process.platform === "win32" ? "test_objective_bots.exe" : "test_objective_bots");

  const harness = `
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

extern "C" float h3_sin(float x) { return std::sin(x); }
extern "C" float h3_cos(float x) { return std::cos(x); }

#define fabsf __builtin_fabsf
#define sqrtf __builtin_sqrtf

${expanded.unit}

namespace {

static float dist3(const float a[3], const float b[3]) {
    float dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
    return std::sqrt(dx * dx + dy * dy + dz * dz);
}

#define CHECK(cond) do { \\
    if (!(cond)) { \\
        std::fprintf(stderr, "FAIL line %d: %s\\n", __LINE__, #cond); \\
        std::exit(1); \\
    } \\
} while (0)

struct AlignedMem {
    alignas(16) unsigned char buf[65536];
    void zero() { std::memset(buf, 0, sizeof(buf)); }
};

match_io::Frame make_frame(int engine, int teams, int player_count) {
    match_io::Frame f{};
    f.engine = engine;
    f.teams = teams;
    f.player_count = player_count;
    f.winning_team = -1;
    for (int i = 0; i < 16; ++i) {
        f.players[i].killed_by = -2;
        f.players[i].force_team = -1;
        f.players[i].enemies = -1;
        f.players[i].team = teams ? (i & 1) : i;
        f.players[i].alive = (i < player_count) ? 1 : 0;
        f.items[i].carrier = -1;
        f.items[i].home = -1;
    }
    for (int z = 0; z < 32; ++z) {
        f.zones[z].owner = -1;
        f.zones[z].team = 8;
    }
    return f;
}

void set_pos(float dst[3], float x, float y, float z) {
    dst[0] = x; dst[1] = y; dst[2] = z;
}

void init_match(AlignedMem &mem, match_io::Frame &f, unsigned mask) {
    mem.zero();
    f.initialize = 1;
    f.tick = 0;
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, mask, out);
    for (int i = 0; i < 16; ++i) {
        CHECK(out[i].valid == 0);
        CHECK(out[i].interact == 0);
        CHECK(out[i].drop == 0);
        CHECK(out[i].target_player == -1);
    }
    f.initialize = 0;
    f.tick = 1;
}

void test_slayer_and_filtering() {
    AlignedMem mem;
    auto f = make_frame(2, 1, 4);
    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    for (int i = 0; i < 16; ++i) {
        CHECK(out[i].valid == 0);
        CHECK(out[i].target_player == -1);
    }
    f.engine = 5; // Sandbox
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    for (int i = 0; i < 16; ++i) CHECK(out[i].valid == 0);
    std::printf("  [OK] Slayer/Sandbox no-op & init\\n");
}

void test_ctf() {
    AlignedMem mem;
    auto f = make_frame(1, 1, 6);
    // Team 0: slots 0, 2, 4. Team 1: slots 1, 3, 5.
    f.zone_count = 2;
    f.zones[0].kind = 17; f.zones[0].team = 0; f.zones[0].active = 1; set_pos(f.zones[0].pos, 0, 0, 0);
    f.zones[1].kind = 17; f.zones[1].team = 1; f.zones[1].active = 1; set_pos(f.zones[1].pos, 60, 0, 0);

    // Flags at home stands
    f.items[0].kind = 1; f.items[0].state = 1; f.items[0].team = 0; f.items[0].home = 0; set_pos(f.items[0].pos, 0, 0, 0);
    f.items[1].kind = 1; f.items[1].state = 1; f.items[1].team = 1; f.items[1].home = 1; set_pos(f.items[1].pos, 60, 0, 0);
    f.items[1].eligible = 0b010101u; // Team 0 eligible for Blue flag
    f.items[0].eligible = 0b101010u; // Team 1 eligible for Red flag

    set_pos(f.players[0].pos, 59, 0, 0);
    set_pos(f.players[2].pos, 10, 0, 0);
    set_pos(f.players[4].pos, 20, 0, 0);
    set_pos(f.players[1].pos, 55, 0, 0);
    set_pos(f.players[3].pos, 45, 0, 0);
    set_pos(f.players[5].pos, 35, 0, 0);
    f.items[1].touching = (1u << 0);

    unsigned mask = 0b111111u;
    init_match(mem, f, mask);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, mask, out);

    // Bot 0 (Team 0) goes to Blue flag (60,0,0) and interacts because touching+eligible!
    CHECK(out[0].valid == 1);
    CHECK(dist3(out[0].point, f.items[1].pos) < 0.1f);
    CHECK(out[0].interact == 1);
    CHECK(out[0].target_player == -1);

    // Non-bot & dead filtering
    f.players[4].alive = 0;
    h3_objective_bots(&f, mem.buf, 0b111011u, out); // slot 2 not a bot, slot 4 dead
    CHECK(out[2].valid == 0 && out[2].target_player == -1);
    CHECK(out[4].valid == 0 && out[4].target_player == -1);
    f.players[4].alive = 1;

    // Bot 0 picks up Blue flag and runs toward home (0,0,0) from (40,0,0): flag juggling after 24 ticks!
    f.items[1].state = 2; f.items[1].carrier = 0; f.players[0].role = 1;
    set_pos(f.players[0].pos, 40, 0, 0);
    set_pos(f.items[1].pos, 40, 0, 0);
    // Keep enemies far so no fight
    set_pos(f.players[1].pos, 100, 0, 0);
    set_pos(f.players[3].pos, 100, 0, 0);
    set_pos(f.players[5].pos, 100, 0, 0);
    f.tick = 10;
    h3_objective_bots(&f, mem.buf, mask, out);
    CHECK(out[0].valid == 1);
    CHECK(dist3(out[0].point, f.zones[0].pos) < 0.1f);
    CHECK(out[0].drop == 0);
    // Blue team intercepts Bot 0!
    CHECK(out[1].valid == 1 && out[1].target_player == 0);

    // After 24+ ticks carrying far from home, should_flag_juggle triggers drop=1
    f.tick = 35;
    h3_objective_bots(&f, mem.buf, mask, out);
    CHECK(out[0].drop == 1);

    // CTF Base Standoff: Bot 0 near home (8,0,0) while enemy Bot 1 carries Red flag!
    set_pos(f.players[0].pos, 8, 0, 0);
    f.items[0].state = 2; f.items[0].carrier = 1; f.players[1].role = 1;
    set_pos(f.players[1].pos, 50, 0, 0);
    f.tick = 40;
    h3_objective_bots(&f, mem.buf, mask, out);
    CHECK(out[0].valid == 1);
    // Standoff hides at perimeter_offset(home, 0, 6.0f), NOT right on (0,0,0)
    CHECK(dist3(out[0].point, f.zones[0].pos) > 5.0f && dist3(out[0].point, f.zones[0].pos) < 7.0f);

    // Dropped Red flag: human (slot 0, not in bot_mask) is within 5 WU -> bots yield flag_returner!
    f.items[0].state = 3; f.items[0].carrier = -1; f.players[1].role = 0;
    f.items[1].state = 1; f.items[1].carrier = -1; f.players[0].role = 0;
    set_pos(f.items[0].pos, 15, 0, 0);
    set_pos(f.players[0].pos, 16, 0, 0); // Human right on dropped flag
    set_pos(f.players[2].pos, 25, 0, 0); // Bot 2
    set_pos(f.players[4].pos, 35, 0, 0); // Bot 4
    f.tick = 45;
    h3_objective_bots(&f, mem.buf, 0b111110u, out); // slot 0 is human
    CHECK(out[2].valid == 1);
    // Bot 2 should be perimeter_guard (~10 WU from dropped flag), not dogpiling on (15,0,0)
    CHECK(dist3(out[2].point, f.items[0].pos) > 8.5f);

    // One-Flag Defense: only Blue flag exists (team 1), Blue defends home stand
    auto f1 = make_frame(1, 1, 4);
    f1.zone_count = 2;
    f1.zones[0].kind = 17; f1.zones[0].team = 0; f1.zones[0].active = 1; set_pos(f1.zones[0].pos, 0, 0, 0);
    f1.zones[1].kind = 17; f1.zones[1].team = 1; f1.zones[1].active = 1; set_pos(f1.zones[1].pos, 50, 0, 0);
    f1.items[0].kind = 1; f1.items[0].state = 1; f1.items[0].team = 1; f1.items[0].home = 1; set_pos(f1.items[0].pos, 50, 0, 0);
    set_pos(f1.players[0].pos, 5, 0, 0);
    set_pos(f1.players[1].pos, 45, 0, 0);
    init_match(mem, f1, 0b1111u);
    h3_objective_bots(&f1, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && dist3(out[0].point, f1.items[0].pos) < 0.1f); // Red attacks Blue flag
    CHECK(out[1].valid == 1 && dist3(out[1].point, f1.zones[1].pos) > 6.5f && dist3(out[1].point, f1.zones[1].pos) < 8.5f); // Blue guards home

    // Neutral Flag CTF (item.team == 8): both teams pursue neutral flag & round re-init clears avoid/claims
    auto fn = make_frame(1, 1, 4);
    fn.zone_count = 2;
    fn.zones[0].kind = 17; fn.zones[0].team = 0; fn.zones[0].active = 1; set_pos(fn.zones[0].pos, 0, 0, 0);
    fn.zones[1].kind = 17; fn.zones[1].team = 1; fn.zones[1].active = 1; set_pos(fn.zones[1].pos, 60, 0, 0);
    fn.items[0].kind = 1; fn.items[0].state = 1; fn.items[0].team = 8; set_pos(fn.items[0].pos, 30, 0, 0);
    fn.items[0].eligible = 0b1111u;
    fn.items[0].touching = (1u << 0);
    set_pos(fn.players[0].pos, 29.5f, 0, 0);
    set_pos(fn.players[1].pos, 35, 0, 0);
    init_match(mem, fn, 0b1111u);
    h3_objective_bots(&fn, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && out[0].interact == 1 && dist3(out[0].point, fn.items[0].pos) < 0.1f);
    CHECK(out[1].valid == 1 && dist3(out[1].point, fn.items[0].pos) < 0.1f);
    std::printf("  [OK] CTF (2-flag, juggle, standoff, human yield, 1-flag defense, neutral flag)\\n");
}

void test_oddball() {
    AlignedMem mem;
    auto f = make_frame(3, 0, 4); // FFA Oddball
    f.zone_count = 2;
    f.zones[0].kind = 14; set_pos(f.zones[0].pos, 0, 0, 0);
    f.zones[1].kind = 14; set_pos(f.zones[1].pos, 40, 0, 0);
    f.items[0].kind = 2; f.items[0].state = 1; f.items[0].team = 8; set_pos(f.items[0].pos, 20, 0, 0);
    f.items[0].eligible = 0b1111u;
    f.items[0].touching = (1u << 0);
    set_pos(f.players[0].pos, 19.5f, 0, 0);
    set_pos(f.players[1].pos, 5, 0, 0);
    set_pos(f.players[2].pos, 35, 0, 0);
    set_pos(f.players[3].pos, 10, 10, 0);

    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && out[0].interact == 1 && dist3(out[0].point, f.items[0].pos) < 0.1f);
    CHECK(out[1].valid == 1 && out[1].interact == 0 && dist3(out[1].point, f.items[0].pos) < 0.1f);

    // Bot 0 carries skull at (5,0,0), Enemy 1 is firing right next to (0,0,0): carrier kites to far zone (40,0,0)!
    f.items[0].state = 2; f.items[0].carrier = 0; f.players[0].role = 1;
    set_pos(f.players[0].pos, 5, 0, 0);
    set_pos(f.items[0].pos, 5, 0, 0);
    set_pos(f.players[1].pos, 1, 0, 0); f.players[1].firing = 1;
    set_pos(f.players[2].pos, 100, 0, 0);
    set_pos(f.players[3].pos, 100, 0, 0);
    f.tick = 5;
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && dist3(out[0].point, f.zones[1].pos) < 0.1f);
    CHECK(out[1].valid == 1 && out[1].target_player == 0);
    std::printf("  [OK] Oddball (pickup, carrier kiting, carrier hunt)\\n");
}

void test_king() {
    AlignedMem mem;
    auto f = make_frame(4, 1, 6); // Team KotH: Team 0 has slots 0, 2, 4
    f.zone_count = 2;
    f.zones[0].kind = 18; f.zones[0].active = 0; set_pos(f.zones[0].pos, 0, 0, 0);
    f.zones[1].kind = 18; f.zones[1].active = 1; set_pos(f.zones[1].pos, 30, 0, 0);
    set_pos(f.players[0].pos, 29, 0, 0);
    set_pos(f.players[2].pos, 28, 0, 0);
    set_pos(f.players[4].pos, 5, 0, 0); // furthest on Team 0 -> perimeter role!

    init_match(mem, f, 0b111111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b111111u, out);
    // 2 closest anchors on Team 0 go to hill center (30,0,0)
    int anchors = 0, perims = 0;
    const int team0[3] = {0, 2, 4};
    for (int s : team0) {
        CHECK(out[s].valid == 1 && out[s].target_player == -1);
        if (dist3(out[s].point, f.zones[1].pos) < 0.1f) anchors++;
        else perims++;
    }
    CHECK(anchors == 2 && perims == 1);
    std::printf("  [OK] King of the Hill (active hill selection, 2 anchors + perimeter)\\n");
}

void test_vip() {
    AlignedMem mem;
    auto f = make_frame(6, 1, 4); // Team 0: 0(VIP), 2. Team 1: 1(VIP), 3.
    f.players[0].role = 2;
    f.players[1].role = 2;
    f.zone_count = 1;
    f.zones[0].kind = 22; f.zones[0].active = 1; set_pos(f.zones[0].pos, 40, 10, 0);
    set_pos(f.players[0].pos, 0, 0, 0);
    set_pos(f.players[2].pos, 5, 0, 0);
    set_pos(f.players[1].pos, 50, 0, 0);
    set_pos(f.players[3].pos, 45, 0, 0);

    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    // VIP 0 moves to destination zone (40,10,0)
    CHECK(out[0].valid == 1 && dist3(out[0].point, f.zones[0].pos) < 0.1f && out[0].target_player == -1);
    // Non-VIP 2 hunts enemy VIP 1
    CHECK(out[2].valid == 1 && out[2].target_player == 1 && dist3(out[2].point, f.players[1].pos) < 0.1f);

    // Without active destination zone, VIP 0 moves to ally center (5,0,0)
    f.zones[0].active = 0;
    f.tick = 2;
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && dist3(out[0].point, f.players[2].pos) < 0.1f);
    std::printf("  [OK] VIP (destination zone, ally shelter, enemy VIP hunt)\\n");
}

void test_juggernaut() {
    AlignedMem mem;
    auto f = make_frame(7, 0, 4);
    f.players[2].role = 3; // Juggernaut
    set_pos(f.players[0].pos, 0, 0, 0);
    set_pos(f.players[1].pos, 10, 0, 0);
    set_pos(f.players[2].pos, 25, 5, 0);
    set_pos(f.players[3].pos, 30, 0, 0);

    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[0].valid == 1 && out[0].target_player == 2 && dist3(out[0].point, f.players[2].pos) < 0.1f);
    CHECK(out[1].valid == 1 && out[1].target_player == 2);
    CHECK(out[3].valid == 1 && out[3].target_player == 2);
    CHECK(out[2].valid == 0 && out[2].target_player == -1); // Juggernaut has no objective() goal in mp_bots.cpp
    std::printf("  [OK] Juggernaut (hunters target Juggernaut, Juggernaut has no invented goal)\\n");
}

void test_territories() {
    AlignedMem mem;
    auto f = make_frame(8, 1, 4); // Symmetric Territories (options[0] == 0)
    f.options[0] = 0;
    f.zone_count = 3;
    f.zones[0].kind = 20; f.zones[0].active = 1; f.zones[0].owner = 0; set_pos(f.zones[0].pos, 0, 0, 0);  // owned by Team 0
    f.zones[1].kind = 20; f.zones[1].active = 1; f.zones[1].owner = -1; set_pos(f.zones[1].pos, 20, 0, 0);
    f.zones[2].kind = 20; f.zones[2].active = 1; f.zones[2].owner = 1; set_pos(f.zones[2].pos, 40, 0, 0);
    set_pos(f.players[0].pos, 15, 0, 0);
    set_pos(f.players[2].pos, 25, 0, 0);

    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    // Team 0 skips zone 0 (already owned) and splits across zones 1 and 2 via assign_zones!
    CHECK(out[0].valid == 1 && out[2].valid == 1);
    CHECK(dist3(out[0].point, f.zones[0].pos) > 5.0f);
    CHECK(dist3(out[2].point, f.zones[0].pos) > 5.0f);
    CHECK(dist3(out[0].point, out[2].point) > 5.0f); // split across distinct zones!

    // One-sided Territories (options[0] == 1, defending == 1): defender rushes contested zone!
    f.options[0] = 1;
    f.defending = 1;
    f.zones[0].owner = 1; f.zones[0].active = 1; f.zones[0].progress = 0.0f;
    f.zones[1].owner = 1; f.zones[1].active = 2; f.zones[1].progress = 0.5f; // contested!
    f.zones[2].owner = 1; f.zones[2].active = 1; f.zones[2].progress = 0.0f;
    set_pos(f.players[1].pos, 2, 0, 0); // close to zone 0, but zone 1 is contested!
    f.tick = 2;
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[1].valid == 1);
    std::printf("  [OK] Territories (zone splitting, skip owned, one-sided defense)\\n");
}

void test_assault() {
    AlignedMem mem;
    auto f = make_frame(9, 1, 6); // Team 0: 0, 2, 4. Team 1: 1, 3, 5.
    f.zone_count = 2;
    f.zones[0].kind = 17; f.zones[0].team = 0; f.zones[0].active = 1; set_pos(f.zones[0].pos, 0, 0, 0);
    f.zones[1].kind = 17; f.zones[1].team = 1; f.zones[1].active = 1; set_pos(f.zones[1].pos, 60, 0, 0);

    // One-Bomb Assault: Team 0's bomb at (10,0,0), uncarried
    f.items[0].kind = 3; f.items[0].state = 1; f.items[0].team = 0; set_pos(f.items[0].pos, 10, 0, 0);
    f.items[0].eligible = 0b010101u;
    f.items[0].touching = (1u << 0);
    set_pos(f.players[0].pos, 10, 0, 0);
    set_pos(f.players[1].pos, 55, 0, 0);
    set_pos(f.players[3].pos, 50, 0, 0);

    init_match(mem, f, 0b111111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b111111u, out);
    // Team 0 grabs bomb; Team 1 defends own post (60,0,0) perimeter
    CHECK(out[0].valid == 1 && out[0].interact == 1 && dist3(out[0].point, f.items[0].pos) < 0.1f);
    CHECK(out[1].valid == 1 && dist3(out[1].point, f.zones[1].pos) > 6.5f && dist3(out[1].point, f.zones[1].pos) < 8.5f);

    // Bot 0 carries bomb to Blue post (60,0,0) and is arming within 3.5 WU -> drop must be 0
    f.items[0].state = 2; f.items[0].carrier = 0; f.players[0].role = 1;
    set_pos(f.players[0].pos, 58, 0, 0);
    set_pos(f.items[0].pos, 58, 0, 0);
    f.tick = 10;
    h3_objective_bots(&f, mem.buf, 0b111111u, out);
    CHECK(out[0].valid == 1 && dist3(out[0].point, f.zones[1].pos) < 0.1f && out[0].drop == 0);

    // Bomb planted at Blue post (60,0,0)!
    f.items[0].state = 4; f.items[0].carrier = -1; f.players[0].role = 0;
    set_pos(f.items[0].pos, 60, 0, 0);
    set_pos(f.players[1].pos, 59, 0, 0); // closest Blue defender -> disarms!
    set_pos(f.players[3].pos, 45, 0, 0); // 2nd Blue defender -> perimeter guard!
    f.tick = 20;
    h3_objective_bots(&f, mem.buf, 0b111111u, out);
    CHECK(out[1].valid == 1 && dist3(out[1].point, f.zones[1].pos) < 0.1f && out[1].interact == 1);
    CHECK(out[3].valid == 1 && dist3(out[3].point, f.zones[1].pos) > 7.5f);
    // Team 0 defends planted bomb perimeter (~7.5 WU)
    CHECK(out[0].valid == 1 && dist3(out[0].point, f.zones[1].pos) > 6.5f && dist3(out[0].point, f.zones[1].pos) < 8.5f);
    std::printf("  [OK] Assault (grab, arming hold, planted disarm claim, defense)\\n");
}

void test_infection() {
    AlignedMem mem;
    auto f = make_frame(10, 0, 4); // Slots 0, 1, 2 survivors; slot 3 zombie (role=4)
    f.players[0].role = 0;
    f.players[1].role = 0;
    f.players[2].role = 0;
    f.players[3].role = 4;
    f.zone_count = 3;
    f.zones[0].kind = 19; f.zones[0].active = 1; set_pos(f.zones[0].pos, 0, 0, 0);
    f.zones[1].kind = 19; f.zones[1].active = 1; set_pos(f.zones[1].pos, 10, 0, 0);
    f.zones[2].kind = 19; f.zones[2].active = 1; set_pos(f.zones[2].pos, 20, 0, 0);
    set_pos(f.players[0].pos, 1, 0, 0);
    set_pos(f.players[1].pos, 11, 0, 0);
    set_pos(f.players[2].pos, 21, 0, 0);
    set_pos(f.players[3].pos, 5, 0, 0); // Zombie within 9.5 WU of survivor 0!

    init_match(mem, f, 0b1111u);
    objective_bots::Goal out[16];
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    // Survivors claim distinct holdout havens
    CHECK(out[0].valid == 1 && out[1].valid == 1 && out[2].valid == 1);
    CHECK(dist3(out[0].point, out[1].point) > 3.5f);
    CHECK(dist3(out[1].point, out[2].point) > 3.5f);
    // Zombie detects survivor and targets them
    CHECK(out[3].valid == 1 && out[3].target_player >= 0 && out[3].target_player <= 2);

    // Zombie far from all quiet survivors sweeps havens
    set_pos(f.players[3].pos, 100, 100, 0);
    f.tick = 120;
    h3_objective_bots(&f, mem.buf, 0b1111u, out);
    CHECK(out[3].valid == 1 && out[3].target_player == -1);
    std::printf("  [OK] Infection (distributed survivor holdouts, zombie hunt & sweep)\\n");
}

} // namespace

int main() {
    std::printf("objective_bots::State sizeof=%zu alignof=%zu Goal sizeof=%zu\\n",
                sizeof(objective_bots::State), alignof(objective_bots::State), sizeof(objective_bots::Goal));
    test_slayer_and_filtering();
    test_ctf();
    test_oddball();
    test_king();
    test_vip();
    test_juggernaut();
    test_territories();
    test_assault();
    test_infection();
    std::printf("ALL OBJECTIVE BOTS TESTS PASSED\\n");
    return 0;
}
`;

  fs.writeFileSync(testCpp, harness, "utf8");
  execFileSync(
    clang,
    [
      "--target=x86_64-pc-windows-msvc",
      "-O2",
      "-std=c++17",
      "-fms-extensions",
      "-Werror",
      testCpp,
      "-o",
      testExe,
    ],
    { stdio: "inherit" }
  );
  execFileSync(testExe, [], { stdio: "inherit" });
}

const h3Source = findH3Source();
const clang = findClang();
verifySourceParity(h3Source);
verifyCompiles(clang, h3Source);
verifyBehavior(clang, h3Source);
console.log("verify_objective_bots OK");
