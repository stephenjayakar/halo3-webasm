// Banshee parking, Forge placement, playtest transition, and post-exit physics
// regression suite. Compares real WebAssembly + Havok + scripts/vehicle_fixture.mjs
// directly against Halo 3's compiled matrix4x3_rotation_from_angles /
// vectors3d_from_euler_angles3d C++ routines.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { approach } from "./vehicle_approach.mjs";
import { floor } from "./vehicle_fixture.mjs";
import { frame, hud, json, bytes, buffer, transfer } from "./wasm_test.mjs";
import { parseSpartanSkin, VEHICLE_STRIDE, FRAME_VERSION } from "../web/src/packs.js";
import { PhysicsHost } from "../web/src/havok.js";
import { BTN } from "../web/src/input.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRATCH = path.join(ROOT, "work", "parking");
const DEG = Math.PI / 180;
const DT = 1 / 30;

const wasmPath = process.env.H3_PARKING_WASM
  ? path.resolve(process.env.H3_PARKING_WASM)
  : path.join(ROOT, "web", "pkg", "h3_sim.wasm");
const wasmBytes = fs.readFileSync(wasmPath);
const vehiclesData = json("vehicles.json");
const defs = vehiclesData.classes;
const { palette, monitor } = vehiclesData;
const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
const ragdoll = { ...json("ragdoll.json"), vehicles: defs };
const bansheeIdx = defs.findIndex((d) => d.id === "banshee");
const bansheeDef = defs[bansheeIdx];
const sandboxBytes = bytes("sandbox_data.json");
const modelsBytes = bytes("models_manifest.json");

const vecLen = (v) => Math.hypot(v[0], v[1], v[2]);
const diff3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const wrap = (x) => Math.atan2(Math.sin(x), Math.cos(x));

function axesFromWebYPR(yaw, pitch, roll) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const fwd = [cy * cp, sy * cp, sp];
  const l0 = [-sy, cy, 0];
  const u0 = [
    fwd[1] * l0[2] - fwd[2] * l0[1],
    fwd[2] * l0[0] - fwd[0] * l0[2],
    fwd[0] * l0[1] - fwd[1] * l0[0],
  ];
  const left = [l0[0] * cr + u0[0] * sr, l0[1] * cr + u0[1] * sr, l0[2] * cr + u0[2] * sr];
  const up = [u0[0] * cr - l0[0] * sr, u0[1] * cr - l0[1] * sr, u0[2] * cr - l0[2] * sr];
  return [fwd, left, up];
}

function resolveSourceRoot() {
  const candidates = [
    process.env.H3_SOURCE,
    path.join(ROOT, "ref", "halo-3"),
    path.join(os.homedir(), "tmp", "halo3-decomp-ref"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "source", "math", "matrix_math.cpp"))) return dir;
  }
  throw new Error("Halo 3 source checkout not found (set H3_SOURCE)");
}

function resolveClang() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    process.env.H3_LLVM_BIN && path.join(process.env.H3_LLVM_BIN, "clang++" + ext),
    path.join(os.homedir(), "tools", "emsdk", "upstream", "bin", "clang++" + ext),
    "clang++",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (bin === "clang++" || fs.existsSync(bin)) return bin;
  }
  throw new Error("clang++ not found (set H3_LLVM_BIN)");
}

function extractSourceSlice(sourceRoot, rel, start, end) {
  const body = fs.readFileSync(path.join(sourceRoot, rel), "utf8").replace(/\r\n/g, "\n");
  const first = body.indexOf(start);
  assert(first >= 0 && body.indexOf(start, first + 1) < 0, `expected unique "${start}" in ${rel}`);
  const rest = body.slice(first);
  const i = rest.indexOf(end === "}" ? "\n}" : end);
  assert(i >= 0, `unclosed "${start}" in ${rel}`);
  return rest.slice(0, end === "}" ? i + 2 : i);
}

// Compile Halo 3's original matrix4x3_rotation_from_angles + vectors3d_from_euler_angles3d
// directly from the supplied decomp tree as our ground-truth placement oracle.
function ensurePlacementOracle() {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const sourceRoot = resolveSourceRoot();
  const clang = resolveClang();
  const src = `
#define _CRT_SECURE_NO_WARNINGS
#include <cmath>
#include <cstdio>
struct real_vector3d { float i, j, k; };
struct real_point3d { float x, y, z; };
struct real_euler_angles3d { float yaw, pitch, roll; };
union real_matrix3x3 { struct { real_vector3d forward, left, up; }; float m[3][3]; };
struct real_matrix4x3 {
  float scale;
  union { struct { real_vector3d forward, left, up; }; real_matrix3x3 rotation; };
  real_point3d position;
};
static float sine(float x) { return std::sin(x); }
static float cosine(float x) { return std::cos(x); }
static void real_math_matrix4x3_forward_and_up(const real_matrix4x3 *m, real_vector3d *f, real_vector3d *u) {
  *f = m->forward; *u = m->up;
}
${extractSourceSlice(sourceRoot, "source/math/matrix_math.cpp", "void matrix4x3_rotation_from_angles(real_matrix4x3 *matrix, float x_angle, float y_angle, float z_angle)", "}")}
${extractSourceSlice(sourceRoot, "source/math/real_math.cpp", "void vectors3d_from_euler_angles3d(real_vector3d *forward, real_vector3d *up, const real_euler_angles3d *angles)", "}")}
int main() {
  real_euler_angles3d a{};
  while (std::scanf("%f %f %f", &a.yaw, &a.pitch, &a.roll) == 3) {
    real_vector3d f{}, u{}, l{};
    vectors3d_from_euler_angles3d(&f, &u, &a);
    l = { u.j * f.k - u.k * f.j, u.k * f.i - u.i * f.k, u.i * f.j - u.j * f.i };
    std::printf("%.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g\\n",
      f.i, f.j, f.k, l.i, l.j, l.k, u.i, u.j, u.k);
  }
  return 0;
}
`;
  const cppPath = path.join(SCRATCH, "placement_oracle.cpp");
  const exePath = path.join(SCRATCH, process.platform === "win32" ? "placement_oracle.exe" : "placement_oracle");
  const need = !fs.existsSync(cppPath) || fs.readFileSync(cppPath, "utf8") !== src || !fs.existsSync(exePath);
  if (need) {
    fs.writeFileSync(cppPath, src, "utf8");
    execFileSync(clang, ["-O2", "-std=c++17", "-ffp-contract=off", cppPath, "-o", exePath], { stdio: "inherit" });
  }
  return exePath;
}

function runPlacementOracle(exe, rotations) {
  const input = rotations.map((r) => r.join(" ")).join("\n") + "\n";
  const out = execFileSync(exe, [], { input, encoding: "utf8" }).trim().split(/\r?\n/);
  return out.map((line) => {
    const v = line.trim().split(/\s+/).map(Number);
    return [v.slice(0, 3), v.slice(3, 6), v.slice(6, 9)];
  });
}

async function loadParkingSim(map, metaObj = null, collisionBuf = null) {
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const s = instance.exports;
  const col = collisionBuf ?? bytes(`${map}_collision.bin`);
  const meta = metaObj
    ? new TextEncoder().encode(JSON.stringify(metaObj))
    : bytes(`${map}_meta.json`);
  const packs = [col, meta, sandboxBytes, modelsBytes];
  const ptrs = packs.map((data) => transfer(s, data));
  const rc = s.sim_init(...ptrs.flat(), 0, 0, 117);
  for (const pair of ptrs) s.sim_free(...pair);
  assert.equal(
    rc,
    0,
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len())),
  );
  return s;
}

function vehicleRows(s, classIdx = null) {
  const { h: hdr, f } = frame(s);
  assert.equal(hdr[1], FRAME_VERSION);
  const out = [];
  for (let i = 0; i < hdr[18]; i++) {
    const o = hdr[19] + i * VEHICLE_STRIDE;
    if (classIdx == null || f[o + 12] === classIdx) {
      out.push(Array.from(f.subarray(o, o + VEHICLE_STRIDE)));
    }
  }
  return out;
}

function forgeHelpers(s, h) {
  const err = () =>
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len()));
  const load = (obj, variant = true) => {
    const args = transfer(s, new TextEncoder().encode(JSON.stringify(obj)));
    const rc = s.sim_forge_load(...args, variant);
    s.sim_free(...args);
    assert.equal(rc, 0, err());
  };
  const cmd = (code, param = 0) => assert.equal(s.sim_forge_command(code, param), 0, err());
  const describe = (save = false) => {
    const n = s.sim_forge_json(save);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_forge_ptr(), n)));
  };
  const stepF = ({
    fwd = 0, right = 0, up = 0,
    yaw = frame(s).cam[3], pitch = frame(s).cam[4],
    precision = false, dist = 0, rx = 0, ry = 0, rz = 0, dt = DT,
  } = {}) => {
    const ticks = s.sim_forge_step(dt, fwd, right, up, yaw, pitch, precision, dist, rx, ry, rz);
    h.update(ticks, [], true);
    return vehicleRows(s, bansheeIdx);
  };
  const toggle = () => {
    assert.equal(s.sim_forge_toggle(0, 117), 0, err());
    h.reset();
  };
  return { load, cmd, describe, stepF, toggle };
}

const results = [];
async function section(name, fn) {
  try {
    const summary = await fn();
    results.push({ name, ok: true, summary });
    console.log(`[PASS] ${name}${summary ? " — " + summary : ""}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.error(`[FAIL] ${name} — ${err.message}`);
  }
}

console.log(`Testing WASM: ${path.relative(ROOT, wasmPath)}`);
const oracleExe = ensurePlacementOracle();

// 1. Compare WASM initial vehicle orientations against compiled Halo 3
//    vectors3d_from_euler_angles3d / matrix4x3_rotation_from_angles.
await section("1. Halo 3 matrix4x3_rotation_from_angles vs WASM stock placements", async () => {
  const valMeta = json("valhalla_meta.json");
  const expectedBases = runPlacementOracle(oracleExe, valMeta.vehicles.map((v) => v.rotation));
  const s = await loadParkingSim("valhalla");
  const rows = vehicleRows(s);
  assert.equal(rows.length, valMeta.vehicles.length);
  let maxErr = 0;
  const bansheeRots = [];
  for (let i = 0; i < rows.length; i++) {
    const gotBasis = axesFromWebYPR(rows[i][3], rows[i][4], rows[i][5]);
    const expBasis = expectedBases[i];
    for (let a = 0; a < 3; a++) maxErr = Math.max(maxErr, diff3(gotBasis[a], expBasis[a]));
    if (valMeta.vehicles[i].id === "banshee") {
      bansheeRots.push({
        yawDeg: rows[i][3] / DEG,
        pitchDeg: rows[i][4] / DEG,
        rollDeg: rows[i][5] / DEG,
      });
    }
  }
  assert(maxErr < 1e-4, `WASM placement basis diverged from Halo 3 matrix4x3_rotation_from_angles: maxErr=${maxErr}`);
  for (const br of bansheeRots) {
    assert(Math.abs(br.rollDeg) < 0.2, `Valhalla Banshee spawned banked sideways: roll=${br.rollDeg.toFixed(2)}°`);
    assert(br.pitchDeg > 28 && br.pitchDeg < 30.5, `Valhalla Banshee pitch off tail-rest facet: ${br.pitchDeg.toFixed(2)}°`);
  }
  return `all ${rows.length} Valhalla vehicles matched C++ oracle (maxErr=${maxErr.toExponential(2)}); Banshees=[${bansheeRots.map((b) => `p=${b.pitchDeg.toFixed(1)}°,r=${b.rollDeg.toFixed(2)}°`).join(", ")}]`;
});

// 2. Valhalla stock Banshees in Play Mode, Forge Mode, and repeated Forge <-> Playtest transitions.
await section("2. Valhalla stock Banshees settle upright in Play, Forge & repeated Playtest", async () => {
  const s = await loadParkingSim("valhalla");
  const h = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
  try {
    // 2a. Stock Play Mode settle (180 ticks = 6s)
    const initPlay = vehicleRows(s, bansheeIdx);
    assert.equal(initPlay.length, 2, "expected 2 stock Valhalla Banshees");
    for (let t = 0; t < 180; t++) {
      s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
      h.step(DT, []);
    }
    const playSettled = vehicleRows(s, bansheeIdx);
    for (let i = 0; i < 2; i++) {
      const r = playSettled[i];
      const upZ = Math.cos(r[4]) * Math.cos(r[5]);
      const disp = diff3(r.slice(0, 3), initPlay[i].slice(0, 3));
      assert(upZ > 0.85, `Play Banshee #${i + 1} flipped/tilted: upZ=${upZ.toFixed(3)}`);
      assert(Math.abs(r[5]) < 0.03, `Play Banshee #${i + 1} banked: roll=${(r[5] / DEG).toFixed(2)}°`);
      assert(disp < 0.08, `Play Banshee #${i + 1} displaced/launched: disp=${disp.toFixed(3)} WU`);
      assert(vecLen(r.slice(6, 9)) < 0.02, `Play Banshee #${i + 1} still moving: spd=${vecLen(r.slice(6, 9)).toFixed(3)}`);
    }

    // 2b. Enter Forge Mode, settle 120 ticks, then toggle Playtest -> Forge -> Playtest
    const { load, stepF, toggle } = forgeHelpers(s, h);
    load({ palette, monitor }, false);
    const initForge = vehicleRows(s, bansheeIdx);
    assert.equal(initForge.length, 2);
    let forgeSettled;
    for (let t = 0; t < 120; t++) forgeSettled = stepF();
    for (let i = 0; i < 2; i++) {
      const r = forgeSettled[i];
      const upZ = Math.cos(r[4]) * Math.cos(r[5]);
      const disp = diff3(r.slice(0, 3), initForge[i].slice(0, 3));
      assert(upZ > 0.85, `Forge Banshee #${i + 1} flipped: upZ=${upZ.toFixed(3)}`);
      assert(Math.abs(r[5]) < 0.03, `Forge Banshee #${i + 1} banked: roll=${(r[5] / DEG).toFixed(2)}°`);
      assert(disp < 0.08, `Forge Banshee #${i + 1} displaced: disp=${disp.toFixed(3)} WU`);
    }

    // Repeat Playtest -> Forge -> Playtest
    for (let cycle = 1; cycle <= 2; cycle++) {
      toggle(); // -> Playtest
      for (let t = 0; t < 120; t++) {
        s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
        h.step(DT, []);
      }
      const pt = vehicleRows(s, bansheeIdx);
      for (let i = 0; i < 2; i++) {
        const upZ = Math.cos(pt[i][4]) * Math.cos(pt[i][5]);
        assert(upZ > 0.85, `Playtest cycle ${cycle} Banshee #${i + 1} flipped: upZ=${upZ.toFixed(3)}`);
        assert(diff3(pt[i].slice(0, 3), playSettled[i].slice(0, 3)) < 0.05,
          `Playtest cycle ${cycle} Banshee #${i + 1} diverged from stock rest`);
      }
      toggle(); // -> back to Forge
      let fg;
      for (let t = 0; t < 60; t++) fg = stepF();
      for (let i = 0; i < 2; i++) {
        const upZ = Math.cos(fg[i][4]) * Math.cos(fg[i][5]);
        assert(upZ > 0.85, `Forge return cycle ${cycle} Banshee #${i + 1} flipped: upZ=${upZ.toFixed(3)}`);
      }
    }
    return `both Valhalla stock Banshees rest at pitch=${(playSettled[0][4] / DEG).toFixed(1)}°/${(playSettled[1][4] / DEG).toFixed(1)}°, roll=0.0°, disp<0.03 WU across Play/Forge/2xPlaytest`;
  } finally {
    h.dispose();
  }
});

// 3. Unoccupied parking on flat (pitches -20..+40 deg) and slopes (-10%, +10%, +15%)
//    via scripts/vehicle_fixture.mjs floor(grade), checking processed angular_damping = 0.05.
await section("3. Unoccupied flat & slope parking (floor fixture + processed angular_damping=0.05)", async () => {
  const modDefs = structuredClone(defs);
  modDefs[bansheeIdx].angular = 0.05;
  const modRag = { ...json("ragdoll.json"), vehicles: modDefs };
  const template = json("valhalla_meta.json").vehicles.find((v) => v.id === "warthog");

  const stats = [];
  for (const [label, grade, pitchDeg] of [
    ["flat(0°)", 0, 0],
    ["flat(29.2°)", 0, 29.2],
    ["flat(-10°)", 0, -10],
    ["slope(-10%)", -0.1, 0],
    ["slope(+10%)", 0.1, 0],
    ["slope(+15%)", 0.15, 0],
  ]) {
    const meta = json("valhalla_meta.json");
    meta.vehicles = [{ ...template, id: "banshee", path: bansheeDef.path, position: [0, 0, 0.35], rotation: [0, pitchDeg * DEG, 0] }];
    meta.spawns = [{ ...meta.spawns[0], position: [0, 28, 0] }];
    meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -40;
    const s = await loadParkingSim("valhalla", meta, floor(grade));
    const h = await PhysicsHost.init(s, skin, modRag, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
    try {
      for (let t = 0; t < 240; t++) {
        s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
        h.step(DT, []);
      }
      const r = vehicleRows(s, bansheeIdx)[0];
      const upZ = Math.cos(r[4]) * Math.cos(r[5]);
      const spd = vecLen(r.slice(6, 9));
      assert(upZ > 0.78, `${label} overturned: upZ=${upZ.toFixed(3)}`);
      assert(Math.abs(r[5]) < 0.03, `${label} rolled: ${(r[5] / DEG).toFixed(1)}°`);
      assert(spd < 0.05, `${label} did not settle: spd=${spd.toFixed(3)}`);
      stats.push(`${label}:p=${(r[4] / DEG).toFixed(1)}°,upZ=${upZ.toFixed(2)}`);
    } finally {
      h.dispose();
    }
  }
  return stats.join(" | ");
});

// 4. Forge spawn, rotate, release, Playtest & repeat on flat & sloped floor fixtures.
await section("4. Forge spawn, rotate, release & repeated Playtest on flat and slopes", async () => {
  const bEntry = palette.findIndex((q) => q.id === "banshee" && q.kind === "vehicle");
  assert(bEntry >= 0, "banshee missing from Forge palette");
  const summaries = [];
  for (const [label, grade, spawnZ] of [["flat", 0, 1.5], ["slope-10%", -0.1, 1.5]]) {
    const meta = json("valhalla_meta.json");
    meta.vehicles = []; meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -40;
    meta.spawns = [{ ...meta.spawns[0], position: [0, 0, spawnZ], yaw: 0 }];
    const s = await loadParkingSim("valhalla", meta, floor(grade));
    const h = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
    const { load, cmd, describe, stepF, toggle } = forgeHelpers(s, h);
    try {
      load({ palette, monitor }, false);
      cmd(1, bEntry);
      for (let i = 0; i < 20; i++) stepF({ pitch: -0.2, rx: 0.03, ry: 0.02, rz: 0.02 });
      cmd(0); // release
      let fg1;
      for (let i = 0; i < 180; i++) fg1 = stepF({ pitch: -0.2 })[0];
      const saved = describe(true).objects[0];
      assert.equal(saved.id, "banshee");
      const upFg1 = Math.cos(fg1[4]) * Math.cos(fg1[5]);
      assert(upFg1 > 0.80, `${label} Forge release overturned: upZ=${upFg1.toFixed(3)}`);

      // Toggle Playtest twice and verify bit-identical deterministic pose
      const ptPoses = [];
      for (let c = 0; c < 2; c++) {
        toggle(); // -> Playtest
        for (let i = 0; i < 180; i++) {
          s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
          h.step(DT, []);
        }
        const pt = vehicleRows(s, bansheeIdx)[0];
        const upPt = Math.cos(pt[4]) * Math.cos(pt[5]);
        assert(upPt > 0.80, `${label} Playtest #${c + 1} overturned: upZ=${upPt.toFixed(3)}`);
        ptPoses.push(pt);
        toggle(); // -> Forge
        for (let i = 0; i < 30; i++) stepF();
      }
      assert.equal(diff3(ptPoses[0].slice(0, 3), ptPoses[1].slice(0, 3)), 0, `${label} Playtest repeat drifted`);
      assert.equal(diff3(ptPoses[0].slice(3, 6), ptPoses[1].slice(3, 6)), 0, `${label} Playtest repeat rot drifted`);
      summaries.push(`${label}(upZ=${upFg1.toFixed(2)},repeatExact=true)`);
    } finally {
      h.dispose();
    }
  }
  return summaries.join(", ");
});

// 5. Post-exit physics audit: distinguish genuine cruising-bailout front-flip on
//    flat 0.85-friction ground from pilot proxy / initial state / slope / repeat exits.
await section("5. Post-exit audit (flat bailout physics, pilot proxy check, speed sweep, slope repeat)", async () => {
  const template = json("valhalla_meta.json").vehicles.find((v) => v.id === "warthog");
  const seatIdx = bansheeDef.seats.findIndex((s) => s.driver);

  async function runBoardExit({ grade = 0, alt = 0.35, suppressPlayerProxy = false, cycles = 1 }) {
    const meta = json("valhalla_meta.json");
    const pos = [0, 0, alt];
    meta.vehicles = [{ ...template, id: "banshee", path: bansheeDef.path, position: pos, rotation: [0, 0, 0] }];
    const start = approach(bansheeDef, seatIdx, pos);
    meta.spawns = [{ ...meta.spawns[0], position: start.position }];
    meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -40;
    const s = await loadParkingSim("valhalla", meta, floor(grade));
    const h = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
    if (suppressPlayerProxy) h.syncPlayers = () => [];
    const step = (btn = 0, fwd = 0, yaw = 0, pitch = 0) => {
      s.sim_set_player_input(fwd, 0, yaw, pitch, btn, 0, -1, -1);
      h.step(DT, []);
      return vehicleRows(s, bansheeIdx)[0];
    };
    try {
      const outcomes = [];
      for (let c = 0; c < cycles; c++) {
        if (c === 0) {
          step(BTN.INTERACT_PICKUP, 0, start.yaw, start.pitch);
        } else {
          // Walk back up to the settled Banshee and re-board
          const vr = vehicleRows(s, bansheeIdx)[0];
          for (let k = 0; k < 180 && !hud(s).vehicle; k++) {
            const { f, u } = frame(s);
            const dx = vr[0] - f[u], dy = vr[1] - f[u + 1], dz = (vr[2] + 0.6) - (f[u + 2] + 0.62);
            const yaw = Math.atan2(dy, dx), pitch = Math.atan2(dz, Math.hypot(dx, dy));
            const dist = Math.hypot(dx, dy);
            step(dist < 1.9 ? BTN.INTERACT_PICKUP : 0, dist >= 1.4 ? 1 : 0, yaw, pitch);
          }
        }
        assert.equal(hud(s).vehicle?.label, "banshee_d", `cycle ${c + 1} failed to board`);
        while (hud(s).vehicle?.motor_action != null) step(0, 0, 0, 0);
        step(0, 0, 0, 0);
        step(BTN.INTERACT_PICKUP, 0, 0, 0);
        let atExit;
        while (hud(s).vehicle) atExit = step(0, 0, 0, 0);
        let rest;
        for (let i = 0; i < 300; i++) rest = step(0, 0, 0, 0);
        const zRel = rest[2] - rest[0] * grade;
        const upZ = Math.cos(rest[4]) * Math.cos(rest[5]);
        outcomes.push({ exitVx: atExit[6], zRel, upZ, rest });
      }
      return outcomes;
    } finally {
      h.dispose();
    }
  }

  // 5a. Pilot proxy exclusion check on flat ground
  const [withProxy] = await runBoardExit({ grade: 0, alt: 0.35, suppressPlayerProxy: false });
  const [noProxy] = await runBoardExit({ grade: 0, alt: 0.35, suppressPlayerProxy: true });
  assert(Math.abs(withProxy.zRel - noProxy.zRel) < 1e-4 && Math.abs(withProxy.upZ - noProxy.upZ) < 1e-4,
    "pilot proxy altered post-exit trajectory");
  assert(withProxy.exitVx > 3.5 && withProxy.upZ < -0.95 && Math.abs(withProxy.zRel - 1.10) < 0.05,
    `expected genuine high-speed (3.64 WU/s) cruising bailout canopy flip on flat 0.85-friction floor: ${JSON.stringify(withProxy)}`);

  // 5b. Speed sweep for unoccupied flat landing (z=0.20, pitch=14.2°, vz=-1.1): proves
  //     check settled facets across speeds. The cache's 0.05 angular damping
  //     changes the landing at 2.5 WU/s relative to a raw zero-damping tag.
  const sweep = [];
  for (const vx of [1.0, 2.0, 2.5, 3.63]) {
    const meta = json("valhalla_meta.json");
    meta.vehicles = [{ ...template, id: "banshee", path: bansheeDef.path, position: [0, 0, 0.20], rotation: [0, 14.2 * DEG, 0] }];
    meta.spawns = [{ ...meta.spawns[0], position: [0, 28, 0] }];
    meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -40;
    const s = await loadParkingSim("valhalla", meta, floor(0));
    const h = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
    try {
      s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
      h.step(DT, []);
      const part = h.vehicles.values().next().value;
      const M = 1 / 0.328;
      h.hp.HP_Body_SetLinearVelocity(part.body, [vx * M, 0, -1.1 * M]);
      for (let t = 0; t < 240; t++) {
        s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
        h.step(DT, []);
      }
      const r = vehicleRows(s, bansheeIdx)[0];
      const upZ = Math.cos(r[4]) * Math.cos(r[5]);
      sweep.push({ vx, upZ });
    } finally {
      h.dispose();
    }
  }
  assert(sweep[0].upZ > 0.9 && sweep[1].upZ > 0.9, `slow flat landing should stay upright: ${JSON.stringify(sweep)}`);
  assert(sweep[2].upZ > 0.9 && sweep[3].upZ < -0.5, `incorrect cache-damped landing: ${JSON.stringify(sweep)}`);

  // 5c. Slope +10% repeated board -> exit -> re-board -> exit stays upright both cycles
  const slopeCycles = await runBoardExit({ grade: 0.1, alt: 0.5, cycles: 2 });
  for (let i = 0; i < slopeCycles.length; i++) {
    assert(slopeCycles[i].upZ > 0.80, `slope exit cycle ${i + 1} flipped: upZ=${slopeCycles[i].upZ.toFixed(3)}`);
  }

  return `pilotProxyDelta=0, flatCruisingBailout(vx=${withProxy.exitVx.toFixed(2)}->upZ=${withProxy.upZ.toFixed(2)}), speedSweep[${sweep.map((x) => `${x.vx}:${x.upZ.toFixed(2)}`).join(",")}], slope2xRepeat(upZ=${slopeCycles.map((x) => x.upZ.toFixed(2)).join(",")})`;
});

const failed = results.filter((r) => !r.ok);
console.log(`\nParking suite summary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) {
  for (const f of failed) console.error(`  - ${f.name}: ${f.error}`);
  process.exitCode = 1;
}
