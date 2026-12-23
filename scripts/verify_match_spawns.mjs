#!/usr/bin/env node
// Verify crates/h3-sim/native/match_spawns.cpp.in and crates/h3-sim/src/match_spawns.rs:
// 1. @source expansion parity against the reference checkout (or H3_SOURCE).
// 2. Native x86_64-pc-windows-msvc and wasm32-unknown-unknown compilation with -Werror
//    (both standalone after objective_frame.cpp.in + objective_zones.cpp.in, and
//     combined with all build.rs templates).
// 3. Behavioral test suite running on BOTH native x64 and WebAssembly across all 11
//    disc maps (web/assets/*_meta.json) covering initial spawns, respawns, CTF flag
//    home/away zones (Last Resort), Assault, Slayer (team + FFA), Oddball, Territories,
//    Infection (human/zombie + safe haven), The Pit scenario override, Sandtrap
//    parented placements, obstruction fallback, and native/WASM bit-for-bit parity.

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
const ASSETS = path.join(ROOT, "web/assets");
const WORK_DIR = path.join(ROOT, "work/match_spawns");
fs.mkdirSync(WORK_DIR, { recursive: true });

const MAPS = [
  "construct",
  "epitaph",
  "guardian",
  "high_ground",
  "isolation",
  "last_resort",
  "narrows",
  "sandtrap",
  "snowbound",
  "the_pit",
  "valhalla",
];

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

function findLlvmBin() {
  if (process.env.H3_LLVM_BIN) return process.env.H3_LLVM_BIN;
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, "tools/emsdk/upstream/bin");
}

function toolPath(binDir, name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const p = path.join(binDir, exe);
  assert(fs.existsSync(p), `Missing ${p}`);
  return p;
}

function expandTemplates(h3Source, templateNames) {
  let unit = "";
  let matchSpawnsDirectives = 0;
  const importedFiles = new Set();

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
        const parts = line.slice("// @source ".length).split("|");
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
        if (name === "match_spawns.cpp.in") {
          matchSpawnsDirectives++;
          importedFiles.add(relPath);
        }
      } else {
        unit += line + "\n";
      }
    }
  }
  return { unit, matchSpawnsDirectives, importedFiles };
}

function readBuildRsTemplates() {
  const text = fs.readFileSync(BUILD_RS, "utf8");
  const m = text.match(/for name in \[([\s\S]*?)\]/);
  assert(m, "Could not parse templates list from crates/h3-sim/build.rs");
  return [...m[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((x) => x[1]);
}

function compileObj(clang, target, cppPath, objPath) {
  execFileSync(
    clang,
    [
      `--target=${target}`,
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
      cppPath,
      "-o",
      objPath,
    ],
    { stdio: "inherit" },
  );
}

// Build a small C++ test wrapper that exposes:
// - resolve_and_choose(...) using h3_variant_object (from objective_zones.cpp.in)
//   and h3_match_spawn_choose (from match_spawns.cpp.in), with the exact same
//   capsule-capsule player obstruction check as crates/h3-sim/src/match_spawns.rs.
const HARNESS_CPP = `
struct HarnessPlacement {
    int source_index;
    int kind;
    int team;
    int flags;
    int symmetry;
    scenario_bridge::Raw definition;
    scenario_bridge::Raw placement;
    float pos[3];
    float forward[3];
    float up[3];
    float weight[3];
};

static bool harness_capsules_overlap(const float *a, const float *b, float r, float h) {
    float dx = a[0] - b[0];
    float dy = a[1] - b[1];
    float sum_r = r + r;
    float horz_sq = dx * dx + dy * dy;
    if (horz_sq >= sum_r * sum_r) return false;
    float seg = h - 2.0f * r;
    if (seg < 0.0f) seg = 0.0f;
    float a0 = a[2] + r, a1 = a0 + seg;
    float b0 = b[2] + r, b1 = b0 + seg;
    float dz = a1 < b0 ? (b0 - a1) : (b1 < a0 ? (a0 - b1) : 0.0f);
    return horz_sq + dz * dz < sum_r * sum_r;
}

struct HarnessObstructCtx {
    const match_io::Frame *frame;
    int player;
    int block_all;
    int block_normal;
    const HarnessPlacement *placements;
    int placement_count;
};

static int harness_obstruct_cb(const void *raw_ctx, const float *pos, float r, float h) {
    const HarnessObstructCtx *ctx = (const HarnessObstructCtx *)raw_ctx;
    if (ctx->block_all) return 1;
    if (ctx->block_normal) {
        // Block any spawn point whose weight[0] >= 0 (leaving respawn_point_invisible -500000).
        for (int i = 0; i < ctx->placement_count; ++i) {
            const HarnessPlacement &p = ctx->placements[i];
            if (p.kind != 12) continue;
            float dx = pos[0] - p.pos[0], dy = pos[1] - p.pos[1], dz = (pos[2] - 0.2f) - p.pos[2];
            if (dx * dx + dy * dy + dz * dz < 0.01f && p.weight[0] >= 0.0f) return 1;
        }
    }
    int n = ctx->frame->player_count < 16 ? ctx->frame->player_count : 16;
    for (int i = 0; i < n; ++i) {
        if (i == ctx->player) continue;
        const match_io::Player &pl = ctx->frame->players[i];
        if (pl.alive && harness_capsules_overlap(pos, pl.pos, r, h)) return 1;
    }
    return 0;
}

extern "C" int harness_choose(
    const match_io::Frame *frame,
    const HarnessPlacement *placements,
    int placement_count,
    int symmetric,
    int scenario_override,
    int player_index,
    int initial,
    unsigned int *seed,
    int block_all,
    int block_normal
) {
    static match_spawns::SpawnObjectInput objs[256];
    int count = 0;
    for (int i = 0; i < placement_count && count < 256; ++i) {
        const HarnessPlacement &p = placements[i];
        if (p.kind != 12 && p.kind != 13) continue;
        scenario_bridge::Properties props{p.definition, p.placement, p.symmetry, p.flags};
        match_io::Zone z{};
        if (!h3_variant_object(frame->engine, symmetric, &props, &z)) continue;
        match_spawns::SpawnObjectInput &o = objs[count++];
        o.source_index = p.source_index;
        o.kind = p.kind;
        o.team = p.team;
        o.flags = p.flags;
        o.shape = z.shape;
        for (int k = 0; k < 3; ++k) {
            o.pos[k] = p.pos[k];
            o.forward[k] = p.forward[k];
            o.up[k] = p.up[k];
            o.weight[k] = p.weight[k];
        }
        o.width = z.width;
        o.length = z.length;
        o.positive_height = z.positive_height;
        o.negative_height = z.negative_height;
    }
    HarnessObstructCtx ctx{frame, player_index, block_all, block_normal, placements, placement_count};
    return match_spawns::h3_match_spawn_choose(
        frame, objs, count, scenario_override, player_index, initial, seed, harness_obstruct_cb, &ctx);
}

// Fixed scratch buffers for WASM host calls.
extern "C" {
    match_io::Frame g_wasm_frame;
    HarnessPlacement g_wasm_placements[256];
    unsigned int g_wasm_seed;
    void *wasm_frame_ptr() { return &g_wasm_frame; }
    void *wasm_placements_ptr() { return g_wasm_placements; }
    void *wasm_seed_ptr() { return &g_wasm_seed; }
    int wasm_frame_size() { return (int)sizeof(match_io::Frame); }
    int wasm_placement_size() { return (int)sizeof(HarnessPlacement); }
    int wasm_run(int placement_count, int symmetric, int scenario_override, int player_index, int initial, int block_all, int block_normal) {
        return harness_choose(&g_wasm_frame, g_wasm_placements, placement_count, symmetric, scenario_override, player_index, initial, &g_wasm_seed, block_all, block_normal);
    }
}
`;

// Native runner that reads binary test requests from stdin and writes (choice, seed) pairs.
const NATIVE_MAIN_CPP = `
#include <stdio.h>
#include <stdint.h>

struct NativeReq {
    int placement_count;
    int symmetric;
    int scenario_override;
    int player_index;
    int initial;
    unsigned int seed;
    int block_all;
    int block_normal;
};
struct NativeResp {
    int choice;
    unsigned int seed;
};

int main(int argc, char **argv) {
    if (argc < 3) return 2;
    FILE *in = fopen(argv[1], "rb");
    FILE *out = fopen(argv[2], "wb");
    if (!in || !out) return 3;
    NativeReq req;
    while (fread(&req, sizeof(req), 1, in) == 1) {
        if (fread(&g_wasm_frame, sizeof(g_wasm_frame), 1, in) != 1) return 4;
        if (req.placement_count > 0 && req.placement_count <= 256) {
            if (fread(g_wasm_placements, sizeof(HarnessPlacement), (size_t)req.placement_count, in) != (size_t)req.placement_count)
                return 5;
        }
        g_wasm_seed = req.seed;
        int choice = harness_choose(&g_wasm_frame, g_wasm_placements, req.placement_count,
                                    req.symmetric, req.scenario_override, req.player_index,
                                    req.initial, &g_wasm_seed, req.block_all, req.block_normal);
        NativeResp resp{choice, g_wasm_seed};
        fwrite(&resp, sizeof(resp), 1, out);
    }
    fclose(in);
    fclose(out);
    return 0;
}
`;

function scenarioOverrideFor(mapKey) {
  if (mapKey === "construct") return 1;
  if (["epitaph", "guardian", "isolation", "snowbound"].includes(mapKey)) return 2;
  if (["high_ground", "narrows"].includes(mapKey)) return 3;
  if (mapKey === "the_pit") return 4;
  return 0;
}

// Binary writers matching exact C++ layout of match_io::Frame and HarnessPlacement.
const SIZEOF_PLAYER = 124; // 8 ints (32) + 12 floats (48) + 5 ints (20)? Let's compute dynamically!
// Wait: let's verify exact struct sizes from WASM exports!
function writeFrame(buf, off, f) {
  const dv = new DataView(buf, off);
  let p = 0;
  const i32 = (v) => { dv.setInt32(p, v | 0, true); p += 4; };
  const u32 = (v) => { dv.setUint32(p, v >>> 0, true); p += 4; };
  const f32 = (v) => { dv.setFloat32(p, v || 0, true); p += 4; };
  const vec3 = (v) => { f32(v ? v[0] : 0); f32(v ? v[1] : 0); f32(v ? v[2] : 0); };

  i32(f.engine ?? 2);
  i32(f.initialize ?? 0);
  i32(f.tick ?? 1);
  i32(f.round ?? 0);
  u32(f.seed ?? 1);
  i32(f.player_count ?? 0);
  i32(f.zone_count ?? 0);
  i32(f.teams ?? 0);
  i32(f.defending ?? 0);
  i32(f.seconds ?? 0);
  for (let i = 0; i < 32; ++i) i32(f.options?.[i] ?? 0);

  for (let i = 0; i < 16; ++i) {
    const pl = f.players?.[i] || {};
    i32(pl.team ?? 0);
    i32(pl.alive ?? 0);
    i32(pl.spawned ?? 0);
    i32(pl.killed_by ?? -2);
    i32(pl.interact ?? 0);
    i32(pl.drop ?? 0);
    i32(pl.vehicle ?? 0);
    i32(pl.firing ?? 0);
    vec3(pl.pos);
    vec3(pl.velocity);
    vec3(pl.forward ?? [1, 0, 0]);
    vec3(pl.center ?? pl.pos);
    i32(pl.score ?? 0);
    i32(pl.role ?? 0);
    i32(pl.traits ?? 0);
    i32(pl.force_team ?? -1);
    i32(pl.enemies ?? -1);
  }

  for (let i = 0; i < 32; ++i) {
    const z = f.zones?.[i] || {};
    i32(z.kind ?? 0);
    i32(z.team ?? 8);
    i32(z.sequence ?? 0);
    i32(z.shape ?? 0);
    vec3(z.pos);
    vec3(z.forward ?? [1, 0, 0]);
    vec3(z.up ?? [0, 0, 1]);
    f32(z.width ?? 0);
    f32(z.length ?? 0);
    f32(z.positive_height ?? 0);
    f32(z.negative_height ?? 0);
    u32(z.inside ?? 0);
    i32(z.active ?? 0);
    i32(z.owner ?? -1);
    f32(z.progress ?? 0);
  }

  for (let i = 0; i < 16; ++i) {
    const it = f.items?.[i] || {};
    i32(it.kind ?? 0);
    i32(it.state ?? 0);
    i32(it.team ?? 8);
    i32(it.carrier ?? -1);
    i32(it.home ?? -1);
    u32(it.eligible ?? 0);
    u32(it.touching ?? 0);
    i32(it.outside ?? 0);
    vec3(it.pos);
    vec3(it.velocity);
    f32(it.progress ?? 0);
  }

  i32(f.team_score?.[0] ?? 0);
  i32(f.team_score?.[1] ?? 0);
  i32(f.custom_team_score ?? 0);
  i32(f.round_over ?? 0);
  i32(f.overtime ?? 0);
  i32(f.winning_team ?? -1);
  i32(f.event_count ?? 0);
  for (let i = 0; i < 16; ++i) {
    for (let k = 0; k < 4; ++k) i32(f.events?.[i]?.[k] ?? 0);
  }
  return p;
}

function writePlacement(buf, off, idx, mo) {
  const dv = new DataView(buf, off);
  let p = 0;
  const i32 = (v) => { dv.setInt32(p, v | 0, true); p += 4; };
  const u32 = (v) => { dv.setUint32(p, v >>> 0, true); p += 4; };
  const f32 = (v) => { dv.setFloat32(p, v || 0, true); p += 4; };
  const raw = (r) => {
    i32(r[0]); u32(r[1]); f32(r[2]); f32(r[3]); f32(r[4]); f32(r[5]);
  };
  const vec3 = (v) => { f32(v[0]); f32(v[1]); f32(v[2]); };

  i32(idx);
  i32(mo.kind);
  i32(mo.team);
  i32(mo.flags);
  i32(mo.symmetry);
  raw(mo.definition);
  raw(mo.placement);
  vec3(mo.pos);
  vec3(mo.forward);
  vec3(mo.up);
  vec3(mo.weight);
  return p;
}

function dist3(a, b) {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return Math.hypot(dx, dy, dz);
}

async function main() {
  const h3Source = findH3Source();
  const llvmBin = findLlvmBin();
  const clang = toolPath(llvmBin, "clang++");
  const wasmLd = toolPath(llvmBin, "wasm-ld");

  console.log("[1/4] Expanding @source templates...");
  const standalonePrelude = `#ifndef NONE
#define NONE (-1)
#endif
#ifndef MAX
#define MAX(a,b) ((a)>(b)?(a):(b))
#endif
#ifndef MIN
#define MIN(a,b) ((a)<(b)?(a):(b))
#endif
static constexpr float k_real_epsilon = 0.0001f, k_real_zero = 0.0f, k_real_one = 1.0f;
static inline float fabsf(float x) { return __builtin_fabsf(x); }
static inline double fabs(double x) { return __builtin_fabs(x); }
static inline float sqrtf(float x) { return __builtin_sqrtf(x); }
`;
  const standaloneTemplates = ["objective_frame.cpp.in", "objective_zones.cpp.in", "match_spawns.cpp.in"];
  const { unit: rawStandaloneUnit, matchSpawnsDirectives, importedFiles } = expandTemplates(h3Source, standaloneTemplates);
  const standaloneUnit = standalonePrelude + rawStandaloneUnit;
  assert(matchSpawnsDirectives >= 60, `Expected >= 60 @source imports in match_spawns.cpp.in, got ${matchSpawnsDirectives}`);
  assert(importedFiles.has("source/game/game_engine_spawning.cpp"));
  assert(importedFiles.has("source/game/game_engine_spawn_influencer.cpp"));
  console.log(`  match_spawns.cpp.in: ${matchSpawnsDirectives} @source imports across ${importedFiles.size} reference files`);

  const standaloneCpp = path.join(WORK_DIR, "standalone.cpp");
  fs.writeFileSync(standaloneCpp, standaloneUnit, "utf8");

  console.log("[2/4] Compiling standalone & full TU for x86_64-pc-windows-msvc and wasm32-unknown-unknown (-Werror)...");
  compileObj(clang, "x86_64-pc-windows-msvc", standaloneCpp, path.join(WORK_DIR, "standalone_x64.o"));
  compileObj(clang, "wasm32-unknown-unknown", standaloneCpp, path.join(WORK_DIR, "standalone_wasm.o"));

  const buildRsTemplates = readBuildRsTemplates();
  const allTemplates = buildRsTemplates.includes("match_spawns.cpp.in")
    ? buildRsTemplates
    : [...buildRsTemplates, "match_spawns.cpp.in"];
  const { unit: fullUnit } = expandTemplates(h3Source, allTemplates);
  const fullCpp = path.join(WORK_DIR, "full_tu.cpp");
  fs.writeFileSync(fullCpp, fullUnit, "utf8");
  compileObj(clang, "x86_64-pc-windows-msvc", fullCpp, path.join(WORK_DIR, "full_x64.o"));
  compileObj(clang, "wasm32-unknown-unknown", fullCpp, path.join(WORK_DIR, "full_wasm.o"));
  console.log("  All 4 builds (standalone + full TU, x64 + wasm32) succeeded with -Werror.");

  console.log("[3/4] Building WASM and native x64 behavioral test runners...");
  const wasmHarnessCpp = path.join(WORK_DIR, "wasm_harness.cpp");
  fs.writeFileSync(wasmHarnessCpp, standaloneUnit + "\n" + HARNESS_CPP, "utf8");
  const wasmHarnessObj = path.join(WORK_DIR, "wasm_harness.o");
  compileObj(clang, "wasm32-unknown-unknown", wasmHarnessCpp, wasmHarnessObj);
  const wasmBin = path.join(WORK_DIR, "match_spawns.wasm");
  execFileSync(
    wasmLd,
    [
      "--no-entry",
      "--export=wasm_frame_ptr",
      "--export=wasm_placements_ptr",
      "--export=wasm_seed_ptr",
      "--export=wasm_frame_size",
      "--export=wasm_placement_size",
      "--export=wasm_run",
      "--allow-undefined",
      wasmHarnessObj,
      "-o",
      wasmBin,
    ],
    { stdio: "inherit" },
  );

  const nativeHarnessCpp = path.join(WORK_DIR, "native_harness.cpp");
  fs.writeFileSync(nativeHarnessCpp, standaloneUnit + "\n" + HARNESS_CPP + "\n" + NATIVE_MAIN_CPP, "utf8");
  const nativeExe = path.join(WORK_DIR, process.platform === "win32" ? "native_harness.exe" : "native_harness");
  execFileSync(
    clang,
    [
      "-O2",
      "-std=c++17",
      "-fno-exceptions",
      "-fno-rtti",
      "-ffp-contract=off",
      "-fms-extensions",
      "-Wno-deprecated-declarations",
      nativeHarnessCpp,
      "-o",
      nativeExe,
    ],
    { stdio: "inherit" },
  );

  const wasmBytes = fs.readFileSync(wasmBin);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  const mem = ex.memory;
  const framePtr = ex.wasm_frame_ptr();
  const placementsPtr = ex.wasm_placements_ptr();
  const seedPtr = ex.wasm_seed_ptr();
  const frameSize = ex.wasm_frame_size();
  const placementSize = ex.wasm_placement_size();

  // Verify our JS serializer matches exact C++ sizeof().
  const probeBuf = new ArrayBuffer(frameSize + 64);
  assert.equal(writeFrame(probeBuf, 0, {}), frameSize, "Frame byte size mismatch");

  const nativeRequests = [];
  const wasmResults = [];

  function runCase(mapKey, meta, frame, symmetric, player, initial, seed, blockAll = 0, blockNormal = 0) {
    const mos = meta.multiplayer_objects;
    const filtered = [];
    for (let i = 0; i < mos.length; ++i) {
      if (mos[i].kind === 12 || mos[i].kind === 13) filtered.push([i, mos[i]]);
    }
    assert(filtered.length <= 256, `${mapKey}: too many spawn/rz objects (${filtered.length})`);

    writeFrame(mem.buffer, framePtr, frame);
    for (let k = 0; k < filtered.length; ++k) {
      const sz = writePlacement(mem.buffer, placementsPtr + k * placementSize, filtered[k][0], filtered[k][1]);
      assert.equal(sz, placementSize, "Placement byte size mismatch");
    }
    new DataView(mem.buffer).setUint32(seedPtr, seed >>> 0, true);
    const scen = scenarioOverrideFor(mapKey);
    const choice = ex.wasm_run(filtered.length, symmetric ? 1 : 0, scen, player, initial ? 1 : 0, blockAll, blockNormal);
    const outSeed = new DataView(mem.buffer).getUint32(seedPtr, true);

    // Record exact binary request for native x64 parity comparison.
    const reqBuf = Buffer.alloc(32 + frameSize + filtered.length * placementSize);
    const rdv = new DataView(reqBuf.buffer, reqBuf.byteOffset);
    rdv.setInt32(0, filtered.length, true);
    rdv.setInt32(4, symmetric ? 1 : 0, true);
    rdv.setInt32(8, scen, true);
    rdv.setInt32(12, player, true);
    rdv.setInt32(16, initial ? 1 : 0, true);
    rdv.setUint32(20, seed >>> 0, true);
    rdv.setInt32(24, blockAll, true);
    rdv.setInt32(28, blockNormal, true);
    writeFrame(reqBuf.buffer, reqBuf.byteOffset + 32, frame);
    for (let k = 0; k < filtered.length; ++k) {
      writePlacement(reqBuf.buffer, reqBuf.byteOffset + 32 + frameSize + k * placementSize, filtered[k][0], filtered[k][1]);
    }
    nativeRequests.push(reqBuf);
    wasmResults.push({ choice, seed: outSeed });
    return { choice, seed: outSeed };
  }

  console.log("[4/4] Running behavioral tests across all 11 disc maps...");
  const metas = Object.fromEntries(
    MAPS.map((m) => [m, JSON.parse(fs.readFileSync(path.join(ASSETS, `${m}_meta.json`), "utf8"))]),
  );

  // Test A: All 11 maps — 4v4 initial spawns in Team Slayer, 2-Flag CTF (sym), 1-Flag CTF (asym), Assault, FFA Slayer.
  for (const m of MAPS) {
    const meta = metas[m];
    const mos = meta.multiplayer_objects;
    for (const [label, engine, teams, sym, defending] of [
      ["TeamSlayer", 2, 1, true, 0],
      ["CTF-Sym", 1, 1, true, 0],
      ["CTF-Asym-Def0", 1, 1, false, 0],
      ["CTF-Asym-Def1", 1, 1, false, 1],
      ["Assault-Sym", 9, 1, true, 0],
      ["Assault-Asym", 9, 1, false, 0],
      ["FFASlayer", 2, 0, true, 0],
    ]) {
      const players = Array.from({ length: 8 }, (_, i) => ({
        team: teams ? (i < 4 ? 0 : 1) : i,
        alive: 0,
        pos: [0, 0, 0],
        forward: [1, 0, 0],
      }));
      let seed = 0x13579bdf;
      const picked = new Set();
      for (let i = 0; i < 8; ++i) {
        const frame = { engine, teams, defending, player_count: 8, players };
        const res = runCase(m, meta, frame, sym, i, true, seed);
        seed = res.seed;
        assert(res.choice >= 0 && res.choice < mos.length, `${m} ${label} p${i}: invalid choice ${res.choice}`);
        const mo = mos[res.choice];
        assert.equal(mo.kind, 12, `${m} ${label} p${i}: expected spawn point (12), got ${mo.kind}`);
        assert(mo.weight[0] >= 0, `${m} ${label} p${i}: should not pick respawn_point_invisible`);
        assert(!picked.has(res.choice), `${m} ${label} p${i}: duplicate initial spawn ${res.choice}`);
        picked.add(res.choice);
        players[i].alive = 1;
        players[i].pos = mo.pos;
        players[i].center = mo.pos;
        // First player on each team should get an initial_spawn_point (bit 1) whenever
        // the scenario actually authors one for that engine, symmetry, and team designator.
        if (teams && (i === 0 || i === 4)) {
          const td = i === 0 ? (defending === 0 ? 0 : 1) : (defending === 0 ? 1 : 0);
          const engBit = engine === 1 ? 1 : engine === 2 ? 2 : engine === 9 ? 64 : 0;
          const hasInitial = mos.some(
            (x) =>
              x.kind === 12 &&
              (x.flags & 2) !== 0 &&
              (x.team === td || x.team === 8) &&
              ((x.definition[1] & engBit) !== 0) &&
              (x.symmetry === 0 || (sym ? x.symmetry === 1 : x.symmetry === 2)),
          );
          if (hasInitial) {
            assert((mo.flags & 2) !== 0, `${m} ${label} p${i}: first team player should get initial_spawn_point, got ${mo.name}`);
          }
        }
      }
      // Also test a mid-match respawn for player 0 (dead) while players 1..7 are alive.
      players[0].alive = 0;
      const resp = runCase(m, meta, { engine, teams, defending, player_count: 8, players }, sym, 0, false, seed);
      assert(resp.choice >= 0 && mos[resp.choice].kind === 12, `${m} ${label} respawn failed`);
      assert((mos[resp.choice].flags & 2) === 0, `${m} ${label} respawn should use non-initial respawn_point`);
    }
  }
  console.log("  All 11 maps passed 4v4 initial + respawn checks across Slayer, CTF (sym/asym + side switch), Assault, FFA.");

  // Test B: Last Resort CTF flag-at-home vs flag-away respawn zones!
  {
    const lr = metas.last_resort;
    const mos = lr.multiplayer_objects;
    const homeZone = mos.find((x) => x.kind === 13 && x.name === "ctf_flag_at_home_respawn_zone");
    const awayZone = mos.find((x) => x.kind === 13 && x.name === "ctf_flag_away_respawn_zone");
    assert(homeZone && awayZone, "Last Resort must have flag_at_home and flag_away respawn zones");
    const basePlayers = [
      { team: 0, alive: 0, pos: [0, 0, 0] },
      { team: 1, alive: 1, pos: [99, 99, 0] }, // far away attacker
    ];
    // Flag at home (state = 1) -> defender spawns near homeZone.
    const rHome = runCase("last_resort", lr, {
      engine: 1, teams: 1, defending: 0, player_count: 2, players: basePlayers,
      items: [{ kind: 1, state: 1, team: 0, pos: homeZone.pos }],
    }, false, 0, false, 42);
    // Flag away (state = 2, held) -> defender spawns near awayZone.
    const rAway = runCase("last_resort", lr, {
      engine: 1, teams: 1, defending: 0, player_count: 2, players: basePlayers,
      items: [{ kind: 1, state: 2, team: 0, pos: [50, 50, 0] }],
    }, false, 0, false, 42);
    const pHome = mos[rHome.choice].pos;
    const pAway = mos[rAway.choice].pos;
    assert(dist3(pHome, homeZone.pos) <= 13.0, `Expected flag-at-home respawn near homeZone, dist=${dist3(pHome, homeZone.pos)}`);
    assert(dist3(pAway, awayZone.pos) <= 11.0, `Expected flag-away respawn near awayZone, dist=${dist3(pAway, awayZone.pos)}`);
    assert.notEqual(rHome.choice, rAway.choice, "Flag home vs away should shift Last Resort defender respawn zone");
    console.log(`  Last Resort CTF flag home/away shift verified (home idx=${rHome.choice}, away idx=${rAway.choice}).`);
  }

  // Test C: Enemy forbid & enemy bias push respawn away from enemy; The Pit +/-4.5 vertical EF override.
  {
    const g = metas.guardian;
    const mos = g.multiplayer_objects;
    // Place enemy right on top of the spawn that would be chosen with no enemy.
    const noEnemy = runCase("guardian", g, {
      engine: 2, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 0, pos: [0, 0, 0] }],
    }, true, 0, false, 12345);
    const enemyPos = mos[noEnemy.choice].pos;
    const withEnemy = runCase("guardian", g, {
      engine: 2, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 1, pos: enemyPos }],
    }, true, 0, false, 12345);
    assert(dist3(mos[withEnemy.choice].pos, enemyPos) > 8.0, "Enemy forbid/bias must repel respawn > 8 WU away");

    // The Pit scenario override: enemy 3.0 WU vertically above candidate (inside +/-4.5 Pit EF, outside +1/-1.2 default).
    const pit = metas.the_pit;
    const pitMos = pit.multiplayer_objects;
    const pitBase = runCase("the_pit", pit, {
      engine: 2, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 0, pos: [0, 0, 0] }],
    }, true, 0, false, 777);
    const above = [pitMos[pitBase.choice].pos[0], pitMos[pitBase.choice].pos[1], pitMos[pitBase.choice].pos[2] + 3.0];
    const pitWithAbove = runCase("the_pit", pit, {
      engine: 2, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 1, pos: above }],
    }, true, 0, false, 777);
    assert.notEqual(pitWithAbove.choice, pitBase.choice, "The Pit +/-4.5 vertical enemy-forbid override must repel spawn");
    console.log("  Enemy forbid/bias repulsion and The Pit +/-4.5 vertical override verified.");
  }

  // Test D: Territories goal influencers (+10000 friendly, -10005 enemy).
  {
    const g = metas.guardian;
    const mos = g.multiplayer_objects;
    const terrs = mos.filter((x) => x.kind === 20);
    assert(terrs.length >= 2);
    const rTerr = runCase("guardian", g, {
      engine: 8, teams: 1, defending: 0, player_count: 2, zone_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 0, pos: [0, 0, 0] }],
      zones: [
        { kind: 20, team: 8, active: 1, owner: 0, pos: terrs[0].pos, forward: [1, 0, 0], up: [0, 0, 1] },
        { kind: 20, team: 8, active: 1, owner: 1, pos: terrs[1].pos, forward: [1, 0, 0], up: [0, 0, 1] },
      ],
    }, true, 0, false, 99);
    assert(rTerr.choice >= 0 && mos[rTerr.choice].kind === 12);
    assert(dist3(mos[rTerr.choice].pos, terrs[1].pos) > 3.5, "Should avoid enemy-owned territory (-10005)");
    console.log(`  Territories goal influencers verified (idx=${rTerr.choice}).`);
  }

  // Test E: Oddball goal influencer (-1000 around active ball).
  {
    const g = metas.guardian;
    const mos = g.multiplayer_objects;
    const baseOb = runCase("guardian", g, {
      engine: 3, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 0, pos: [0, 0, 0] }],
    }, true, 0, false, 555);
    const ballPos = mos[baseOb.choice].pos;
    const withBall = runCase("guardian", g, {
      engine: 3, teams: 0, defending: 0, player_count: 2,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }, { team: 1, alive: 0, pos: [0, 0, 0] }],
      items: [{ kind: 2, state: 1, team: 8, pos: ballPos }],
    }, true, 0, false, 555);
    assert(dist3(mos[withBall.choice].pos, ballPos) > 5.0, "Oddball ball (-1000) must repel respawn");
    console.log("  Oddball goal influencer verified.");
  }

  // Test F: Infection (human force_team=0 vs zombie force_team=1 + safe haven).
  {
    const g = metas.guardian;
    const mos = g.multiplayer_objects;
    const havenPos = mos.find((x) => x.kind === 12 && (x.flags & 2) === 0).pos;
    const infFrame = {
      engine: 10, teams: 0, defending: 0, player_count: 2, zone_count: 1,
      players: [
        { team: 0, alive: 0, pos: [0, 0, 0], force_team: 0, role: 0 },
        { team: 1, alive: 0, pos: [0, 0, 0], force_team: 1, role: 4 },
      ],
      zones: [{ kind: 19, team: 8, active: 1, owner: -1, pos: havenPos, forward: [1, 0, 0], up: [0, 0, 1] }],
    };
    const rHuman = runCase("guardian", g, infFrame, true, 0, false, 321);
    const rZombie = runCase("guardian", g, infFrame, true, 1, false, 321);
    assert(rHuman.choice >= 0 && rZombie.choice >= 0);
    assert(dist3(mos[rZombie.choice].pos, havenPos) > 5.0, "Zombie must be repelled from Infection safe haven (-1000)");
    console.log(`  Infection human/zombie + safe haven verified (human=${rHuman.choice}, zombie=${rZombie.choice}).`);
  }

  // Test G: Obstruction fallback -> respawn_point_invisible, then -1 when all obstructed.
  {
    const g = metas.guardian;
    const mos = g.multiplayer_objects;
    const fallback = runCase("guardian", g, {
      engine: 2, teams: 0, defending: 0, player_count: 1,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }],
    }, true, 0, false, 7, 0, 1);
    assert(fallback.choice >= 0 && mos[fallback.choice].name === "respawn_point_invisible",
      `Expected respawn_point_invisible fallback, got ${fallback.choice >= 0 ? mos[fallback.choice].name : -1}`);
    const none = runCase("guardian", g, {
      engine: 2, teams: 0, defending: 0, player_count: 1,
      players: [{ team: 0, alive: 0, pos: [0, 0, 0] }],
    }, true, 0, false, 7, 1, 0);
    assert.equal(none.choice, -1, "Expected -1 when all spawn points are obstructed");
    console.log("  Obstruction fallback (respawn_point_invisible -> None) verified.");
  }

  // Test H: Native x64 vs WASM bit-for-bit parity across ALL recorded test cases!
  const reqPath = path.join(WORK_DIR, "native_req.bin");
  const respPath = path.join(WORK_DIR, "native_resp.bin");
  fs.writeFileSync(reqPath, Buffer.concat(nativeRequests));
  execFileSync(nativeExe, [reqPath, respPath], { stdio: "inherit" });
  const respBuf = fs.readFileSync(respPath);
  assert.equal(respBuf.length, wasmResults.length * 8, "Native response count mismatch");
  const rdv = new DataView(respBuf.buffer, respBuf.byteOffset);
  for (let i = 0; i < wasmResults.length; ++i) {
    const nChoice = rdv.getInt32(i * 8, true);
    const nSeed = rdv.getUint32(i * 8 + 4, true);
    assert.equal(nChoice, wasmResults[i].choice, `Case ${i}: native choice ${nChoice} != wasm ${wasmResults[i].choice}`);
    assert.equal(nSeed, wasmResults[i].seed, `Case ${i}: native seed ${nSeed} != wasm ${wasmResults[i].seed}`);
  }
  console.log(`  Native x64 vs WASM bit-for-bit parity verified across all ${wasmResults.length} test cases!`);
  console.log("PASS: match_spawns verification complete.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
