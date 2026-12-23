// Native controller (crates/h3-sim/native/vehicle_flight.cpp.in + Halo 3 decomp
// source) vs release WASM + Havok Banshee flight and resting pose regression suite.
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
import { VehicleRigs } from "../web/src/vehicle_rig.js";
import { BTN } from "../web/src/input.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRATCH = path.join(ROOT, "work", "flight_data");
const DEG = Math.PI / 180;
const DT = 1 / 30;

const wasmPath = process.env.H3_FLIGHT_WASM
  ? path.resolve(process.env.H3_FLIGHT_WASM)
  : path.join(ROOT, "web", "pkg", "h3_sim.wasm");
const vehiclesData = process.env.H3_FLIGHT_VEHICLES
  ? JSON.parse(fs.readFileSync(path.resolve(process.env.H3_FLIGHT_VEHICLES), "utf8"))
  : json("vehicles.json");
const sandboxBytes = process.env.H3_FLIGHT_SANDBOX
  ? fs.readFileSync(path.resolve(process.env.H3_FLIGHT_SANDBOX))
  : bytes("sandbox_data.json");

const defs = vehiclesData.classes;
const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
const ragdoll = { ...json("ragdoll.json"), vehicles: defs };
const library = json("vehicle_models.json");
const wasmBytes = fs.readFileSync(wasmPath);

const close = (a, b, e = 1e-4, msg = "") =>
  assert(Math.abs(a - b) < e, `${msg ? msg + ": " : ""}${a} != ${b} (tol ${e})`);
const diff3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const wrap = (x) => Math.atan2(Math.sin(x), Math.cos(x));
const vecLen = (v) => Math.hypot(v[0], v[1], v[2]);

async function loadFlightSim(meta, collision) {
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const s = instance.exports;
  const packs = [
    collision,
    new TextEncoder().encode(JSON.stringify(meta)),
    sandboxBytes,
    bytes("models_manifest.json"),
  ];
  const ptrs = packs.map((data) => transfer(s, data));
  const result = s.sim_init(...ptrs.flat(), 0, 0, 117);
  for (const pair of ptrs) s.sim_free(...pair);
  assert.equal(
    result,
    0,
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len())),
  );
  return s;
}

function resolveSourceRoot() {
  const candidates = [
    process.env.H3_SOURCE,
    path.join(ROOT, "ref", "halo-3"),
    path.join(os.homedir(), "tmp", "halo3-decomp-ref"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "source", "units", "vehicle_type_alien_fighter.cpp"))) {
      return dir;
    }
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

// Expand crates/h3-sim/native/*.cpp.in using the exact @source delimiter rules
// from crates/h3-sim/build.rs so native tests run the identical supplied C++ code.
function expandNativeTemplates(sourceRoot, names) {
  let unit = "";
  for (const name of names) {
    const templatePath = path.join(ROOT, "crates", "h3-sim", "native", name);
    unit += `#line 1 "${name}"\n`;
    const lines = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.startsWith("// @source ")) {
        const [rel, start, end] = line.slice("// @source ".length).split("|");
        const srcFile = path.join(sourceRoot, rel);
        const body = fs.readFileSync(srcFile, "utf8").replace(/\r\n/g, "\n");
        const first = body.indexOf(start);
        assert(first >= 0 && body.indexOf(start, first + 1) < 0, `expected unique "${start}" in ${rel}`);
        const rest = body.slice(first);
        let n;
        if (end === "}") {
          const i = rest.indexOf("\n}");
          assert(i >= 0, `unclosed } after "${start}" in ${rel}`);
          n = i + 2;
        } else if (end === "block") {
          const lineStart = body.lastIndexOf("\n", first) + 1;
          const indent = body.slice(lineStart, first);
          assert(indent.trim() === "", `unaligned "${start}" in ${rel}`);
          const closeTok = `\n${indent}}`;
          const i = rest.indexOf(closeTok);
          assert(i >= 0, `unclosed block "${start}" in ${rel}`);
          n = i + closeTok.length;
        } else if (end === ";") {
          const i = rest.indexOf(";");
          assert(i >= 0, `missing ; after "${start}" in ${rel}`);
          n = i + 1;
        } else if (end === "") {
          const i = rest.indexOf("\n");
          n = i >= 0 ? i : rest.length;
        } else {
          const i = rest.indexOf(end);
          assert(i >= 0, `missing "${end}" after "${start}" in ${rel}`);
          n = i;
        }
        const fragment = rest.slice(0, n);
        const startLine = body.slice(0, first).split("\n").length;
        unit += `#line ${startLine} "${rel}"\n${fragment}\n#line ${idx + 2} "${name}"\n`;
      } else {
        unit += line + "\n";
      }
    }
  }
  return unit;
}

const DRIVER_CPP = `
#define _CRT_SECURE_NO_WARNINGS
#include <cmath>
#include <cstdio>
#include <cstring>

struct Vec3 { float x, y, z; };
struct FlightState {
  unsigned animation_id;
  float thrust, forward, turn, vertical, lift_scale;
  signed char trick;
  unsigned char counter;
  unsigned char pad[2];
  float seat_power[2];
  float boost_time, boost_decay_time;
  unsigned flags;
};
struct FlightControl {
  Vec3 basis[3];
  Vec3 inertia[3];
  Vec3 inverse_inertia[3];
  Vec3 facing, throttle, velocity, angular;
  float mass, gravity, fraction;
  float powered_seat[2];
  unsigned flags, driver, player, active;
};
static_assert(sizeof(FlightState) == 48 && sizeof(FlightControl) == 192, "ABI mismatch");

extern "C" {
  void h3_fighter_reset(FlightState *state);
  void h3_fighter(FlightState *state, FlightControl *io, const float *params, unsigned flags, const float *boost);
  double h3_fmod(double x, double y) { return std::fmod(x, y); }
  double h3_pow(double x, double y) { return std::pow(x, y); }
  double h3_phantom_pow(double x, double y) { return std::pow(x, y); }
  float h3_atan2(float y, float x) { return std::atan2(y, x); }
  float h3_acos(float x) { return std::acos(x); }
  float h3_sin(float x) { return std::sin(x); }
  float h3_cos(float x) { return std::cos(x); }
  float h3_tan(float x) { return std::tan(x); }
  bool h3_world_line(const void *, const void *, const void *, float *) { return false; }
}

static Vec3 vadd(Vec3 a, Vec3 b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
static Vec3 vscale(Vec3 a, float s) { return {a.x * s, a.y * s, a.z * s}; }
static Vec3 vcross(Vec3 a, Vec3 b) {
  return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}
static Vec3 orientation(const float q[4], Vec3 v) {
  float x = q[0], y = q[1], z = q[2], w = q[3];
  Vec3 qv{x, y, z};
  Vec3 t = vscale(vcross(qv, v), 2.0f);
  return vadd(vadd(v, vscale(t, w)), vcross(qv, t));
}
static void local_tensors(float mass, Vec3 moments, const float q[4], Vec3 tensor[3], Vec3 inverse[3]) {
  for (int i = 0; i < 3; i++) { tensor[i] = {0, 0, 0}; inverse[i] = {0, 0, 0}; }
  const Vec3 axes[3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
  const float ms[3] = {moments.x, moments.y, moments.z};
  for (int a = 0; a < 3; a++) {
    Vec3 ax = orientation(q, axes[a]);
    float m = ms[a] * mass;
    const float comps[3] = {ax.x, ax.y, ax.z};
    for (int i = 0; i < 3; i++) {
      tensor[i] = vadd(tensor[i], vscale(ax, comps[i] * m));
      inverse[i] = vadd(inverse[i], vscale(ax, comps[i] / m));
    }
  }
}
static void build_axes(Vec3 r, Vec3 out[3]) {
  float cy = std::cos(r.x), sy = std::sin(r.x), cp = std::cos(r.y), sp = std::sin(r.y);
  Vec3 fwd{cy * cp, sy * cp, sp};
  Vec3 left{-sy, cy, 0.0f};
  Vec3 up = vcross(fwd, left);
  float sr = std::sin(r.z), cr = std::cos(r.z);
  out[0] = fwd;
  out[1] = vadd(vscale(left, cr), vscale(up, sr));
  out[2] = vadd(vscale(up, cr), vscale(left, -sr));
}

int main() {
  float params[25], boost[5], powered[2], mass, q[4];
  Vec3 moments;
  unsigned unit_flags;
  int n_steps;
  for (int i = 0; i < 25; i++) if (std::scanf("%f", &params[i]) != 1) return 2;
  if (std::scanf("%u", &unit_flags) != 1) return 2;
  for (int i = 0; i < 5; i++) if (std::scanf("%f", &boost[i]) != 1) return 2;
  if (std::scanf("%f %f", &powered[0], &powered[1]) != 2) return 2;
  if (std::scanf("%f %f %f %f %f %f %f %f %d",
      &mass, &moments.x, &moments.y, &moments.z, &q[0], &q[1], &q[2], &q[3], &n_steps) != 9) return 2;
  Vec3 inertia[3], inverse_inertia[3];
  local_tensors(mass, moments, q, inertia, inverse_inertia);
  FlightState state{};
  h3_fighter_reset(&state);
  for (int s = 0; s < n_steps; s++) {
    Vec3 rot, vel, ang;
    float yaw, pitch, fwd, right, grav;
    unsigned cflags, occupied, player;
    if (std::scanf("%f %f %f %f %f %f %f %f %f %f %f %f %f %f %u %u %u",
        &rot.x, &rot.y, &rot.z, &vel.x, &vel.y, &vel.z, &ang.x, &ang.y, &ang.z,
        &yaw, &pitch, &fwd, &right, &grav, &cflags, &occupied, &player) != 17) return 3;
    float used_yaw = yaw, used_pitch = pitch;
    FlightControl io{};
    build_axes(rot, io.basis);
    std::memcpy(io.inertia, inertia, sizeof(inertia));
    std::memcpy(io.inverse_inertia, inverse_inertia, sizeof(inverse_inertia));
    if (occupied) {
      float cp = std::cos(used_pitch);
      io.facing = {std::cos(used_yaw) * cp, std::sin(used_yaw) * cp, std::sin(used_pitch)};
    } else {
      io.facing = io.basis[0];
    }
    Vec3 thr{fwd, -right, 0.0f};
    float len = std::sqrt(thr.x * thr.x + thr.y * thr.y);
    if (len > 1.0f) { thr.x /= len; thr.y /= len; }
    io.throttle = thr;
    io.velocity = vel;
    io.angular = ang;
    io.mass = mass;
    io.gravity = grav;
    io.fraction = 0.0f;
    io.powered_seat[0] = powered[0];
    io.powered_seat[1] = powered[1];
    io.flags = cflags;
    io.driver = occupied;
    io.player = player;
    h3_fighter(&state, &io, params, unit_flags, boost);
    std::printf("%.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %.9g %d %u %.9g %.9g %.9g %u\\n",
      io.velocity.x, io.velocity.y, io.velocity.z,
      io.angular.x, io.angular.y, io.angular.z,
      io.gravity, io.fraction, state.turn, state.thrust,
      state.forward, state.vertical, state.lift_scale,
      (int)state.trick, (unsigned)state.counter,
      state.seat_power[0], used_yaw, used_pitch, io.active);
  }
  return 0;
}
`;

function ensureNativeOracle() {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const sourceRoot = resolveSourceRoot();
  const clang = resolveClang();
  const templates = ["bridge.cpp.in", "vehicle_drive.cpp.in", "vehicle_flight.cpp.in"];
  const nativeCpp = path.join(SCRATCH, "flight_native.cpp");
  const nativeObj = path.join(SCRATCH, "flight_native.o");
  const driverCpp = path.join(SCRATCH, "flight_driver.cpp");
  const exe = path.join(SCRATCH, process.platform === "win32" ? "flight_oracle.exe" : "flight_oracle");

  const expanded = expandNativeTemplates(sourceRoot, templates);
  const needNative = !fs.existsSync(nativeCpp) || fs.readFileSync(nativeCpp, "utf8") !== expanded;
  const needDriver = !fs.existsSync(driverCpp) || fs.readFileSync(driverCpp, "utf8") !== DRIVER_CPP;
  if (needNative) fs.writeFileSync(nativeCpp, expanded, "utf8");
  if (needDriver) fs.writeFileSync(driverCpp, DRIVER_CPP, "utf8");

  if (needNative || !fs.existsSync(nativeObj)) {
    execFileSync(clang, [
      "-c", "-O2", "-std=c++17", "-ffreestanding", "-fno-exceptions", "-fno-rtti",
      "-ffp-contract=off", "-fno-stack-protector", "-fms-extensions", "-Werror",
      nativeCpp, "-o", nativeObj,
    ], { stdio: "inherit" });
  }
  if (needNative || needDriver || !fs.existsSync(exe)) {
    execFileSync(clang, [
      "-O2", "-std=c++17", "-ffp-contract=off", driverCpp, nativeObj, "-o", exe,
    ], { stdio: "inherit" });
  }
  return { exe, sourceRoot };
}

function runNativeOracle(exe, def, steps) {
  const [, mass, moments, q] = def.inertia;
  const fc = def.flight_controls;
  assert(fc, "missing flight_controls on banshee definition");
  const powered = fc.powered_seat;
  const lines = [
    def.fighter.join(" "),
    String(def.unit_flags >>> 0),
    def.boost_params.join(" "),
    powered.join(" "),
    [mass, ...moments, ...q, steps.length].join(" "),
  ];
  for (const st of steps) {
    const cflags = (st.button & BTN.JUMP ? 2 : 0) | (st.button & BTN.BOOST ? 0x800 : 0);
    lines.push([
      ...st.rot, ...st.vel, ...st.ang,
      st.yaw, st.pitch, st.fwd, st.right,
      st.gravity, cflags, st.occupied ? 1 : 0, st.player ? 1 : 0,
    ].join(" "));
  }
  const stdout = execFileSync(exe, [], { input: lines.join("\n") + "\n", encoding: "utf8" });
  return stdout.trim().split(/\r?\n/).map((line) => {
    const v = line.trim().split(/\s+/).map(Number);
    return {
      vel: [v[0], v[1], v[2]],
      ang: [v[3], v[4], v[5]],
      gravity: v[6],
      fraction: v[7],
      turn: v[8],
      thrust: v[9],
      forward: v[10],
      vertical: v[11],
      liftScale: v[12],
      trick: v[13],
      counter: v[14],
      seatPower: v[15],
      lookYaw: v[16],
      lookPitch: v[17],
      active: v[18],
    };
  });
}

// Read the exact Havok rigid-body pose & velocity that was just published into
// Rust via sim_update_vehicle at the end of the previous tick.
function readPreTickBody(h) {
  const part = h.vehicles.values().next().value;
  if (!part) return null;
  const [p, q] = part.current;
  const [x, y, z, w] = q;
  const m0 = 1 - 2 * (y * y + z * z);
  const m1 = 2 * (x * y + w * z);
  const m2 = 2 * (x * z - w * y);
  const m6 = 2 * (y * z + w * x);
  const m10 = 1 - 2 * (x * x + y * y);
  const yaw = Math.atan2(m1, m0);
  const pitch = Math.atan2(m2, Math.hypot(m0, m1));
  const roll = Math.atan2(m6, m10);
  const lin = h.hp.HP_Body_GetLinearVelocity(part.body)[1].map((v) => v * 0.328);
  const ang = Array.from(h.hp.HP_Body_GetAngularVelocity(part.body)[1]);
  return { pos: p, rot: [yaw, pitch, roll], vel: lin, ang };
}

async function spawnBanshee(grade = 0, altitude = 18, enter = true) {
  const meta = json("valhalla_meta.json");
  const d = defs.find((v) => v.id === "banshee");
  assert(d, "missing banshee definition");
  const seatIdx = d.seats.findIndex((s) => s.driver);
  const seat = d.seats[seatIdx];
  const position = [0, 0, altitude];
  const template = meta.vehicles.find((v) => v.id === "warthog");
  meta.vehicles = [{ ...template, id: "banshee", path: d.path, position, rotation: [0, 0, 0] }];
  const start = approach(d, seatIdx, position);
  meta.spawns = [{ ...meta.spawns[0], position: enter ? start.position : [0, 28, 0] }];
  meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -40;
  const s = await loadFlightSim(meta, floor(grade));
  const h = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: bytes("havok/HavokPhysics.wasm") });
  const rigs = new VehicleRigs(library, defs, 0);

  function step(button = 0, fwd = 0, angle = 0, pitch = 0, right = 0, dt = DT) {
    s.sim_set_player_input(fwd, right, angle, pitch, button, 0, -1, -1);
    h.step(dt, []);
    const { h: hdr, f } = frame(s);
    assert.equal(hdr[1], FRAME_VERSION);
    assert.equal(hdr[18], 1, "banshee left the test terrain");
    const row = Array.from(f.subarray(hdr[19], hdr[19] + VEHICLE_STRIDE));
    assert(row.every(Number.isFinite), "banshee nonfinite state");
    return row;
  }
  function run(ticks, ...args) {
    let r;
    for (let i = 0; i < ticks; i++) r = step(...args);
    return r;
  }
  function pose() {
    const { h: hdr, f } = frame(s);
    rigs.update(hdr, f, h.vehicles);
    const rig = rigs.active.values().next().value;
    assert(rig.bones.every(Number.isFinite));
    return rig;
  }
  try {
    if (enter) {
      step(BTN.INTERACT_PICKUP, 0, start.yaw, start.pitch);
      assert.equal(hud(s).vehicle?.label, seat.label, "banshee failed driver entry");
    }
    return { s, h, d, step, run, pose, start };
  } catch (err) {
    h.dispose();
    throw err;
  }
}

// Wait naturally through any active entry animation clip before starting maneuvers or exit.
function waitEnter(ctx, maxTicks = 120, fwd = 0) {
  let ticks = 0;
  let row = null;
  while (hud(ctx.s).vehicle?.motor_action != null && ticks < maxTicks) {
    row = ctx.step(0, fwd, 0, 0, 0);
    ticks++;
  }
  assert.equal(hud(ctx.s).vehicle?.motor_action ?? null, null,
    `driver enter clip did not finish within ${maxTicks} ticks`);
  return { row, ticks };
}

// Wait naturally through enter (if still in progress), request exit, and wait through exit clip.
function exitDriver(ctx, maxTicks = 180) {
  const { ticks: enterTicks } = waitEnter(ctx, maxTicks);
  // Ensure rising edge on BTN.INTERACT_PICKUP.
  ctx.step(0, 0, 0, 0, 0);
  let row = ctx.step(BTN.INTERACT_PICKUP, 0, 0, 0, 0);
  let exitTicks = 0;
  while (hud(ctx.s).vehicle && exitTicks < maxTicks) {
    row = ctx.step(0, 0, 0, 0, 0);
    exitTicks++;
  }
  assert.equal(hud(ctx.s).vehicle, null, `driver did not finish dismount within ${maxTicks} ticks`);
  return { row, enterTicks, clipTicks: exitTicks };
}

async function withBanshee(fn, grade = 0, altitude = 18) {
  const ctx = await spawnBanshee(grade, altitude, true);
  try {
    return await fn(ctx);
  } finally {
    ctx.h.dispose();
  }
}

async function spawnUnoccupied(grade = 0, altitude = 0.35) {
  return spawnBanshee(grade, altitude, false);
}

// Compute the exact Halo 3 seat look speed limit from source/game/player_control.cpp:1029-1051
// using banshee.vehicle seat 0 values (yaw/pitch rate bounds [60, 10] deg/s, speed [5, 12], exp 1.2).
function halo3SeatRateLimitRadPerSec(speed, seatBounds = [60, 10], speedRef = [5, 12], exp = 1.2) {
  const range = speedRef[1] - speedRef[0];
  let t = range > 0 ? Math.min(1, Math.max(0, (speed - speedRef[0]) / range)) : 0;
  if (exp !== 0) t = Math.pow(t, exp);
  return ((seatBounds[1] - seatBounds[0]) * t + seatBounds[0]) * DEG;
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

const { exe: oracleExe } = ensureNativeOracle();
import {fromPosYawPitchRoll as hullMatrix} from "../web/src/mat4.js";
const def = defs.find((d) => d.id === "banshee");
// A settled object can have an origin below the plane on the rear facet.
// Check the actual supporting hull against that plane, including the convex radius.
function supportHeight(row, grade) {
  const m=new Float32Array(16);
  hullMatrix(m,...row.slice(0,6));
  let min=Infinity;
  for(const {vertices, radius} of def.shapes) {
    for(let i=0;i<vertices.length;i+=3) {
      const x=m[12]+m[0]*vertices[i]+m[4]*vertices[i+1]+m[8]*vertices[i+2];
      const z=m[14]+m[2]*vertices[i]+m[6]*vertices[i+1]+m[10]*vertices[i+2];
      min=Math.min(min,(z-grade*x)/Math.hypot(grade,1)-radius);
    }
  }
  return min;
}

// 1. Definition, pack data & contact-override checks grounded in banshee.vehicle + riverworld.map.
await section("1. Pack & tag definition grounding", async () => {
  assert(def && def.kind === "alien_fighter", "missing banshee alien_fighter definition");
  assert.equal(def.processed_inertia, true);
  assert.equal(def.wheels.length, 0);
  assert.equal(def.hover.length, 0);
  assert.equal(def.suspension.length, 0);
  assert((def.unit_flags & (1 << 28)) !== 0, "banshee boost flag bit 28 unset");
  assert((def.vehicle_flags & 1) !== 0, "banshee occupied friction override flag bit 0 unset");
  assert.equal(def.fighter.length, 25);
  const expectedFighter = [
    0.5 * DEG, 1.2, 65 * DEG, -65 * DEG, 540 * DEG,
    5, -3.5, 15, 25, 3, 3, 17, 15,
    1.0, 0, 0.25, 2.2, 1.8, 1.8, 4, 3.7, 7.5, 0.1, 0.75, 0,
  ];
  for (let i = 0; i < 25; i++) close(def.fighter[i], expectedFighter[i], 1e-5, `fighter[${i}]`);
  const expectedBoost = [2.5, 0.1, 30000, 0.2, 0.1];
  for (let i = 0; i < 5; i++) close(def.boost_params[i], expectedBoost[i], 1e-5, `boost[${i}]`);
  close(def.params["gravity scale"], 0.75, 1e-5, "gravity scale");

  const fc = def.flight_controls;
  assert(fc, "missing flight_controls on banshee definition");
  close(fc.powered_seat[0], 1.0, 1e-5, "driver powerup time");
  close(fc.powered_seat[1], 0.1, 1e-5, "driver powerdown time");
  close(fc.yaw_rate_bounds[0], 60.0, 1e-5, "yaw rate min-speed bound");
  close(fc.yaw_rate_bounds[1], 10.0, 1e-5, "yaw rate max-speed bound");
  close(fc.pitch_rate_bounds[0], 60.0, 1e-5, "pitch rate min-speed bound");
  close(fc.pitch_rate_bounds[1], 10.0, 1e-5, "pitch rate max-speed bound");
  close(fc.speed_reference_bounds[0], 5.0, 1e-5, "min speed reference");
  close(fc.speed_reference_bounds[1], 12.0, 1e-5, "max speed reference");
  close(fc.speed_exponent, 1.2, 1e-5, "speed exponent");

  const seat = def.seats.find((s) => s.driver);
  assert(seat && seat.label === "banshee_d" && seat.gunner);
  close(seat.pitch[0], -40 * DEG, 1e-4, "seat pitch min");
  close(seat.pitch[1], 40 * DEG, 1e-4, "seat pitch max");
  assert(def.motion?.steering && def.motion?.velocity, "missing banshee motion clips");
  assert(library.models[def.path], "missing banshee render model");

  // Verify havok_component.cpp friction override matches driver state.
  await withBanshee(({ s }) => {
    const cls = defs.findIndex((d) => d.id === "banshee");
    assert.equal(s.sim_vehicle_contact_override(cls, true), 1, "driven banshee should override friction");
    assert.equal(s.sim_vehicle_contact_override(cls, false), 0, "empty banshee must keep hull friction");
  });
  return `25 fighter floats, 5 boost params, flight_controls (powered=[1.0,0.1], rates=[60,10]@5..12^1.2), friction override verified`;
});

// 2. Direct tick-by-tick native vehicle_flight.cpp.in (h3_fighter_reset + h3_fighter, after player_control)
//    vs release WASM + Havok parity across powerup, flight, rate-limited turns, boost, and trick.
await section("2. Native h3_fighter + units.cpp vs WASM + Havok tick-by-tick parity", async () => {
  const { trace, wasmRows } = await withBanshee((ctx) => {
    // Tick 0 ran inside spawnBanshee mount: initial pose (0,0,0), vel 0, ang 0, BTN.INTERACT_PICKUP.
    const trace = [{
      rot: [0, 0, 0], vel: [0, 0, 0], ang: [0, 0, 0],
      yaw: 0, pitch: 0, fwd: 0, right: 0, button: BTN.INTERACT_PICKUP,
      gravity: 0.75, occupied: true, player: true,
    }];
    const wasmRows = [null];
    const plan = [];
    for (let i = 0; i < 35; i++) plan.push({ button: 0, fwd: 0, yaw: 0, pitch: 0, right: 0 }); // powerup + cruise
    for (let i = 0; i < 35; i++) plan.push({ button: 0, fwd: 1, yaw: 0, pitch: 0, right: 0 }); // full fwd
    for (let i = 0; i < 20; i++) plan.push({ button: 0, fwd: 1, yaw: 0, pitch: 0.45, right: 0 }); // resolved climb input
    for (let i = 0; i < 20; i++) plan.push({ button: 0, fwd: 1, yaw: 0, pitch: -0.45, right: 0 }); // resolved dive input
    for (let i = 0; i < 20; i++) plan.push({ button: 0, fwd: 1, yaw: 0, pitch: 0, right: -1 }); // strafe left
    for (let i = 0; i < 20; i++) plan.push({ button: 0, fwd: 1, yaw: 0, pitch: 0, right: 1 }); // strafe right
    for (let i = 0; i < 20; i++) plan.push({ button: 0, fwd: 1, yaw: (i + 1) * 0.02, pitch: 0, right: 0 }); // smooth turn
    for (let i = 0; i < 15; i++) plan.push({ button: 0, fwd: 1, yaw: 1.5, pitch: 0, right: 0 }); // rate-limited step turn
    for (let i = 0; i < 15; i++) plan.push({ button: 0, fwd: -1, yaw: 0.4, pitch: 0, right: 0 }); // slow
    for (let i = 0; i < 15; i++) plan.push({ button: BTN.JUMP, fwd: 0, yaw: 0.4, pitch: 0, right: 0 }); // air-brake
    for (let i = 0; i < 15; i++) plan.push({ button: BTN.BOOST, fwd: 0, yaw: 1.5, pitch: 0, right: 0 }); // boost + resolved turn input
    for (let i = 0; i < 15; i++) plan.push({ button: 0, fwd: 0, yaw: 0.4, pitch: 0, right: 0 }); // boost decay
    plan.push({ button: BTN.JUMP, fwd: 0, yaw: 0.4, pitch: 0, right: -1 }); // roll-left trick trigger
    for (let i = 0; i < 30; i++) plan.push({ button: 0, fwd: 0, yaw: 0.4, pitch: 0, right: -1 }); // trick flight

    for (const cmd of plan) {
      const pre = readPreTickBody(ctx.h);
      trace.push({
        rot: pre.rot, vel: pre.vel, ang: pre.ang,
        yaw: cmd.yaw, pitch: cmd.pitch, fwd: cmd.fwd, right: cmd.right, button: cmd.button,
        gravity: 0.75, occupied: true, player: true,
      });
      wasmRows.push(ctx.step(cmd.button, cmd.fwd, cmd.yaw, cmd.pitch, cmd.right));
    }
    return { trace, wasmRows };
  }, 0, 18);

  const nativeOut = runNativeOracle(oracleExe, def, trace);
  let maxVelErr = 0, maxAngErr = 0, maxGravErr = 0, maxTurnErr = 0, maxBoostErr = 0, maxThrustErr = 0;
  for (let i = 1; i < trace.length; i++) {
    const r = wasmRows[i];
    const n = nativeOut[i];
    const prev = nativeOut[i - 1];
    maxVelErr = Math.max(maxVelErr, diff3(r.slice(6, 9), n.vel));
    maxAngErr = Math.max(maxAngErr, diff3(r.slice(9, 12), n.ang));
    maxGravErr = Math.max(maxGravErr, Math.abs(r[21] - n.gravity));
    maxTurnErr = Math.max(maxTurnErr, Math.abs(r[19] - prev.turn));
    maxThrustErr = Math.max(maxThrustErr, Math.abs(r[46] - prev.thrust));
    maxBoostErr = Math.max(maxBoostErr, Math.abs(r[47] - prev.fraction));
  }
  assert(maxVelErr < 5e-3, `vel parity error ${maxVelErr}`);
  assert(maxAngErr < 5e-3, `ang parity error ${maxAngErr}`);
  assert(maxGravErr < 1e-4, `gravity parity error ${maxGravErr}`);
  assert(maxTurnErr < 5e-3, `turn parity error ${maxTurnErr}`);
  assert(maxThrustErr < 5e-3, `thrust parity error ${maxThrustErr}`);
  assert(maxBoostErr < 5e-3, `boost fraction parity error ${maxBoostErr}`);
  return `${trace.length - 1} ticks matched native C++ (max err: vel=${maxVelErr.toExponential(2)}, ang=${maxAngErr.toExponential(2)}, grav=${maxGravErr.toExponential(2)}, turn=${maxTurnErr.toExponential(2)}, boost=${maxBoostErr.toExponential(2)})`;
});

// 3a. Chassis turn_bounds (±65°) & angle-error scaling (unclamped chassis) + WASM turn/bank/rig response.
await section("3a. Chassis turn_bounds (±65°, unclamped h3_fighter) & WASM turn/bank/rig response", async () => {
  // First verify h3_fighter chassis physics directly (without player look rate limit):
  // proves chassis physics were NOT clamped, peak angular rate scales monotonically with facing error,
  // and turn channel saturates at turn_bounds = 65 deg.
  const chassisTable = [];
  for (const ang of [0.15, 0.5, 1.0, 2.5]) {
    const steps = [];
    for (let i = 0; i < 30; i++) {
      steps.push({ rot: [0, 0, 0], vel: [5, 0, 0], ang: [0, 0, 0], yaw: 0, pitch: 0, fwd: 1, right: 0, button: 0, gravity: 0.75, occupied: true, player: true });
    }
    for (let i = 0; i < 10; i++) {
      steps.push({ rot: [0, 0, 0], vel: [5, 0, 0], ang: [0, 0, 0], yaw: ang, pitch: 0, fwd: 1, right: 0, button: 0, gravity: 0.75, occupied: true, player: true });
    }
    const out = runNativeOracle(oracleExe, def, steps);
    const turnSlice = out.slice(30);
    const maxWz = Math.max(...turnSlice.map((s) => s.ang[2]));
    const maxTurn = Math.max(...turnSlice.map((s) => Math.abs(s.turn)));
    assert(maxTurn <= 65 * DEG + 1e-3, `h3_fighter turn exceeded 65 deg: ${maxTurn}`);
    chassisTable.push({ ang, maxWz, maxTurn });
  }
  assert(
    chassisTable[3].maxWz > chassisTable[2].maxWz &&
    chassisTable[2].maxWz > chassisTable[1].maxWz &&
    chassisTable[1].maxWz > chassisTable[0].maxWz,
    `unclamped h3_fighter peak yaw rate must scale with angle error: ${JSON.stringify(chassisTable)}`,
  );
  close(chassisTable[3].maxTurn, 65 * DEG, 0.01, "large facing error must saturate turn_bounds at 65 deg");

  // Second verify WASM end-to-end turn response, banking roll, and steering rig deformation.
  const wasmTable = [];
  for (const ang of [0.15, 0.5, 1.0, 2.5]) {
    const res = await withBanshee((ctx) => {
      waitEnter(ctx, 120, 1);
      ctx.run(45, 0, 1, 0, 0);
      const straightBones = ctx.pose().bones.slice();
      let maxWz = 0, maxTurn = 0, minRoll = 0, maxBoneDiff = 0, yaw5 = 0, yaw15 = 0, yaw30 = 0;
      for (let i = 1; i <= 30; i++) {
        const r = ctx.step(0, 1, ang, 0, 0);
        maxWz = Math.max(maxWz, r[11]);
        maxTurn = Math.max(maxTurn, Math.abs(r[19]));
        minRoll = Math.min(minRoll, r[5]);
        if (i <= 15) {
          const bones = ctx.pose().bones;
          for (let k = 0; k < bones.length; k++) maxBoneDiff = Math.max(maxBoneDiff, Math.abs(bones[k] - straightBones[k]));
        }
        if (i === 5) yaw5 = r[3];
        if (i === 15) yaw15 = r[3];
        if (i === 30) yaw30 = r[3];
      }
      return { ang, yaw5, yaw15, yaw30, maxWz, maxTurn, minRoll, boneDiff: maxBoneDiff };
    });
    assert(res.maxTurn <= 65 * DEG + 1e-3, `turn channel exceeded 65 deg: ${res.maxTurn}`);
    assert(res.yaw30 > res.yaw15 && res.yaw15 > res.yaw5 && res.yaw5 > 0, `non-monotonic yaw at ang=${ang}`);
    assert(res.minRoll < -0.04, `expected left bank roll at ang=${ang}, got ${res.minRoll}`);
    assert(res.boneDiff > 0.01, `steering rig did not animate at ang=${ang}`);
    wasmTable.push(res);
  }
  assert(wasmTable[2].yaw30 > wasmTable[1].yaw30 && wasmTable[1].yaw30 > wasmTable[0].yaw30,
    "WASM heading progress must increase with target angle");
  console.log("  [WASM turns @ 5 WU/s]", wasmTable.map((t) =>
    `ang=${t.ang} yaw30=${t.yaw30.toFixed(2)} maxWz=${(t.maxWz / DEG).toFixed(1)}°/s turn=${(t.maxTurn / DEG).toFixed(1)}° bank=${(t.minRoll / DEG).toFixed(1)}°`
  ).join(" | "));
  return `chassis turn_bounds ±65° unclamped & WASM turn/bank/rig verified`;
});

// 3b. Speed-dependent turn rate limit (Halo 3 player_control.cpp: 60°/s -> 10°/s over 5..12 WU/s, exp 1.2).
await section("3b. Speed-dependent turn rate limit (Halo 3 player_control.cpp: 60°/s -> 10°/s)", async () => {
  const cases = [
    { name: "slow(fwd=-1)", btn: 0, fwd: -1 },
    { name: "cruise(fwd=0)", btn: 0, fwd: 0 },
    { name: "forward(fwd=1)", btn: 0, fwd: 1 },
    { name: "boost", btn: BTN.BOOST, fwd: 0 },
  ];
  const measured = [];
  const controls=JSON.parse(sandboxBytes).player_look.constants;
  const factor=i=>1+(controls.look_yaw_acceleration_scale-1)*Math.min(1,i*DT/controls.look_yaw_acceleration_time);
  for (const c of cases) {
    const m = await withBanshee((ctx) => {
      waitEnter(ctx, 120, c.fwd);
      const base = ctx.run(45, c.btn, c.fwd, 0, 0);
      const preSpeed = hud(ctx.s).vehicle.speed;
      const limitRad = halo3SeatRateLimitRadPerSec(preSpeed);
      let maxWz = 0;
      const startYaw = base[3];
      let endYaw = startYaw;
      let lookAfter15 = null;
      // A held stick and a raw mouse flick follow separate player_control
      // paths. Only the former approaches the steady rate bound.
      ctx.s.sim_set_look_angles(0,0);
      let expectedYaw=0;
      for (let i = 0; i < 15; i++) {
        // The GPU row can lag by a tick. Read the current parent velocity.
        const rate=halo3SeatRateLimitRadPerSec(hud(ctx.s).vehicle.speed);
        const ptr=ctx.s.sim_player_look_step(DT,0,0,0,0,-32768,0,true,0,c.fwd,2000+Math.round(i*1000*DT),false);
        const look=new Float32Array(ctx.s.memory.buffer,ptr,10);
        expectedYaw+=rate*DT*factor(i);
        close(look[7],rate,2e-6,"seat yaw speed");
        close(look[2],rate*DT*factor(i),2e-6,"stick acceleration");
        close(look[0],expectedYaw,5e-6,"integrated stick yaw");
        const r = ctx.step(c.btn, look[5], look[0], look[1], -look[6]);
        maxWz = Math.max(maxWz, Math.abs(r[11]));
        endYaw = r[3];
      }
      const after=hud(ctx.s).vehicle;
      lookAfter15 = after.look;
      close(lookAfter15[0],expectedYaw,5e-6,"command made it to the pilot");
      // Raw mouse: pc mouse_look_scale, 0.022 degrees/count at sensitivity 1,
      // then the original 0.47746482 radian normalization. No stick ramp.
      const rate=halo3SeatRateLimitRadPerSec(after.speed);
      for(const hz of [30,60,120,144]) {
        ctx.s.sim_set_look_angles(0,0);
        const ptr=ctx.s.sim_player_look_step(1/hz,-450,0,0,0,0,0,false,0,0,3000+hz,false);
        const mouse=new Float32Array(ctx.s.memory.buffer,ptr,10);
        close(mouse[0],450*.022*DEG*rate*.47746482,1e-6,"mouse flick "+hz+"Hz");
        assert(mouse[0]>rate/hz,"mouse went through a second stick clamp");
      }
      const avgYawRate = Math.abs(wrap(endYaw - startYaw)) / (15 * DT);
      return { name: c.name, preSpeed, limitRad, maxWz, avgYawRate, lookAfter15 };
    });
    measured.push(m);
  }
  for (const m of measured) {
    console.log(`  [turn speed] ${m.name.padEnd(14)} spd=${m.preSpeed.toFixed(2)} WU/s  Halo3_limit=${(m.limitRad / DEG).toFixed(1)}°/s (${m.limitRad.toFixed(3)} rad/s)  WASM_avg=${(m.avgYawRate / DEG).toFixed(1)}°/s  WASM_peak=${(m.maxWz / DEG).toFixed(1)}°/s  lookYaw=${m.lookAfter15?.[0]?.toFixed(3)}`);
  }
  const boostCase = measured.find((m) => m.name === "boost");
  const fwdCase = measured.find((m) => m.name === "forward(fwd=1)");
  assert(def.flight_controls?.yaw_rate_bounds !== undefined, "missing flight_controls.yaw_rate_bounds");
  assert(Array.isArray(boostCase.lookAfter15) && Array.isArray(fwdCase.lookAfter15),
    "missing resolved pilot look data");
  const acceleratedSeconds = Array.from({length:15},(_,i)=>DT*factor(i)).reduce((a,b)=>a+b);
  close(fwdCase.lookAfter15[0],acceleratedSeconds*fwdCase.limitRad,.0001,"forward stick yaw");
  close(boostCase.lookAfter15[0],acceleratedSeconds*boostCase.limitRad,.0001,"boost stick yaw");
  assert(
    boostCase.avgYawRate < fwdCase.avgYawRate * 0.5 &&
    boostCase.maxWz <= boostCase.limitRad * 1.5 &&
    fwdCase.maxWz <= fwdCase.limitRad * 1.5,
    `turn rate mismatch: boost avg=${(boostCase.avgYawRate / DEG).toFixed(1)}°/s peak=${(boostCase.maxWz / DEG).toFixed(1)}°/s vs limit ${(boostCase.limitRad / DEG).toFixed(1)}°/s, ` +
    `fwd peak=${(fwdCase.maxWz / DEG).toFixed(1)}°/s vs ${(fwdCase.limitRad / DEG).toFixed(1)}°/s`,
  );
  return `boost turn rate slows from ${(fwdCase.avgYawRate / DEG).toFixed(1)}°/s to ${(boostCase.avgYawRate / DEG).toFixed(1)}°/s (look sync verified)`;
});

// 4. Lateral strafe & lateral bank symmetry + off-stick damping.
await section("4. Lateral strafe, lateral bank & off-stick lateral damping", async () => {
  const left = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(30, 0, 1, 0, 0);
    return ctx.run(45, 0, 0, 0, 0, -1); // right=-1 => left (+Y)
  });
  const right = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(30, 0, 1, 0, 0);
    return ctx.run(45, 0, 0, 0, 0, 1); // right=+1 => right (-Y)
  });
  assert(left[7] > 1.5 && right[7] < -1.5, `lateral strafe vy left=${left[7]} right=${right[7]}`);
  close(left[7], -right[7], 0.05, "left/right strafe speed symmetry");
  assert(left[5] < -0.25 && right[5] > 0.25, `lateral bank roll left=${left[5]} right=${right[5]}`);
  close(left[5], -right[5], 0.03, "left/right lateral bank symmetry");

  // Releasing strafe stick damps lateral velocity cleanly toward 0 and levels bank roll.
  const damped = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 0);
    ctx.run(45, 0, 0, 0, 0, -1);
    return ctx.run(45, 0, 1, 0, 0, 0);
  });
  assert(Math.abs(damped[7]) < 0.08, `lateral velocity did not damp: vy=${damped[7]}`);
  assert(Math.abs(damped[5]) < 0.03, `bank roll did not level: roll=${damped[5]}`);
  return `vy=±${left[7].toFixed(2)} WU/s, bank=±${(Math.abs(left[5]) / DEG).toFixed(1)}°, damped vy=${damped[7].toFixed(3)}`;
});

// 5. Climb, descent, lift/gravity curve (3.7..4.0 WU/s), fixed_gun_pitch (0.25 rad), and drag.
await section("5. Climb, descent, lift/gravity curve & drag", async () => {
  const climb = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    const start = ctx.run(30, 0, 1, 0, 0);
    // 15 ticks (0.5s) to slew pitch 0 -> +0.5 rad at 60°/s + 60 ticks (2.0s) steady climb.
    const end = ctx.run(75, 0, 1, 0, 0.5);
    return { dz: end[2] - start[2], end };
  });
  const dive = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    const start = ctx.run(30, 0, 1, 0, 0);
    // 15 ticks (0.5s) to slew pitch 0 -> -0.5 rad at 60°/s (crossing fixed_gun_pitch=+0.25) + 60 ticks steady dive.
    const end = ctx.run(75, 0, 1, 0, -0.5);
    return { dz: end[2] - start[2], end };
  });
  assert(climb.dz > 5.0 && climb.end[8] > 3.0, `climb failed: dz=${climb.dz} vz=${climb.end[8]}`);
  close(climb.end[4], 0.5 + 0.25, 0.02, "climb body pitch should include fixed_gun_pitch=0.25");
  close(vecLen(climb.end.slice(6, 9)), 5.0, 0.05, "climb speed");
  close(climb.end[21], 0.0, 1e-4, "climb gravity at 5 WU/s");

  assert(dive.dz < -1.5 && dive.end[8] < -1.0, `descent failed: dz=${dive.dz} vz=${dive.end[8]}`);
  close(dive.end[4], -0.5 + 0.25, 0.02, "descent body pitch should include fixed_gun_pitch=0.25");
  close(vecLen(dive.end.slice(6, 9)), 5.0, 0.05, "dive speed (dive_speed_scale=0)");
  close(dive.end[21], 0.0, 1e-4, "descent gravity at 5 WU/s");

  // Gravity transition across full_gravity_speed=3.7 .. zero_gravity_speed=4.0:
  const slow = await withBanshee((ctx) => { waitEnter(ctx, 120, -1); return ctx.run(60, 0, -1, 0, 0); });
  const cruise = await withBanshee((ctx) => { waitEnter(ctx, 120, 0); return ctx.run(60, 0, 0, 0, 0); });
  const full = await withBanshee((ctx) => { waitEnter(ctx, 120, 1); return ctx.run(60, 0, 1, 0, 0); });
  close(slow[21], 0.75, 1e-3, "slow gravity (lift=0)");
  close(cruise[21], 0.625, 1e-3, "cruise gravity (lift=1/6)");
  close(full[21], 0.0, 1e-4, "full forward gravity (lift=1)");
  assert(slow[8] < -4.0, `slow/stalled banshee should sink under 0.75g: vz=${slow[8]}`);

  // Drag / deceleration from boost speed (12.5 WU/s) back down to cruise (~3.75) and slow (~3.5).
  const drag = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    const peak = ctx.run(45, BTN.BOOST, 0, 0, 0);
    const afterCruise = ctx.run(45, 0, 0, 0, 0);
    const afterSlow = ctx.run(45, 0, -1, 0, 0);
    return {
      peakVx: Math.hypot(peak[6], peak[7]),
      cruiseVx: Math.hypot(afterCruise[6], afterCruise[7]),
      slowVx: Math.hypot(afterSlow[6], afterSlow[7]),
    };
  });
  assert(drag.peakVx > 11.5, `boost peak speed ${drag.peakVx}`);
  assert(drag.cruiseVx > 3.4 && drag.cruiseVx < 3.9, `cruise decel ${drag.cruiseVx}`);
  assert(drag.slowVx > 3.2 && drag.slowVx < 3.6, `slow decel ${drag.slowVx}`);
  return `climb dz=+${climb.dz.toFixed(1)}, dive dz=${dive.dz.toFixed(1)}, grav=${slow[21].toFixed(3)}/${cruise[21].toFixed(3)}/${full[21].toFixed(3)}, drag=${drag.peakVx.toFixed(1)}->${drag.cruiseVx.toFixed(2)}->${drag.slowVx.toFixed(2)}`;
});

// 6. Boost lifecycle: forced forward thrust with zero stick, rise, peak, release decay, dead-time lockout, re-trigger.
await section("6. Boost lifecycle (rise, sustain, decay, dead-time, re-trigger)", async () => {
  return await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    const base = ctx.run(45, 0, 1, 0, 0);
    const baseSpd = vecLen(base.slice(6, 9));

    // Trigger with fwd=0: vehicle_update_boost forces forward thrust and ramps boost over 0.1s (3 ticks).
    ctx.step(BTN.BOOST, 0, 0, 0, 0);
    const b4 = ctx.run(3, BTN.BOOST, 0, 0, 0);
    assert(b4[47] > 0.9, `boost should reach peak within 0.1s, got ${b4[47]}`);
    assert.equal(hud(ctx.s).vehicle?.boosting, true, "HUD boosting should be true");
    const peak = ctx.run(20, BTN.BOOST, 0, 0, 0);
    const peakSpd = vecLen(peak.slice(6, 9));
    close(peakSpd, 12.5, 0.25, "boost peak speed (5 * 2.5 = 12.5 WU/s)");
    assert(peakSpd > baseSpd * 2.3, `boost surge too weak: ${baseSpd} -> ${peakSpd}`);

    // Release BTN.BOOST: decays over boost_fall_power = 0.2s (6 ticks), non-interruptible mid-decay.
    ctx.step(0, 0, 0, 0, 0);
    const dec2 = ctx.step(0, 0, 0, 0, 0);
    const dec3 = ctx.step(BTN.BOOST, 0, 0, 0, 0);
    const dec4 = ctx.step(0, 0, 0, 0, 0);
    assert(dec4[47] < dec3[47] && dec3[47] < dec2[47],
      `pressing BOOST mid-decay should not interrupt decay: ${dec2[47]} -> ${dec3[47]} -> ${dec4[47]}`);
    const decDone = ctx.run(4, 0, 0, 0, 0);
    close(decDone[47], 0.0, 1e-4, "boost should finish decaying after 0.2s");
    assert.equal(hud(ctx.s).vehicle?.boosting, false, "HUD boosting should clear once decay finishes");

    const reboost = ctx.run(4, BTN.BOOST, 0, 0, 0);
    assert(reboost[47] > 0.8 && hud(ctx.s).vehicle?.boosting === true, `boost failed to re-trigger after decay: ${reboost[47]}`);
    return `base=${baseSpd.toFixed(2)} -> peak=${peakSpd.toFixed(2)} WU/s, 0.2s non-interruptible decay & immediate reboost verified`;
  });
});

// 7. Tricks: roll left, roll right, backward loop, cooldown, non-interactions, and initial readiness.
await section("7a. Tricks (roll left, roll right, backflip, cooldown, non-interactions)", async () => {
  const rollL = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(45, 0, 1, 0, 0);
    ctx.step(BTN.JUMP, 0, 0, 0, -1);
    let maxAbsRoll = 0, maxVy = 0, maxBoost = 0;
    for (let i = 0; i < 60; i++) {
      const r = ctx.step(0, 0, 0, 0, -1);
      maxAbsRoll = Math.max(maxAbsRoll, Math.abs(r[5]));
      maxVy = Math.max(maxVy, r[7]);
      maxBoost = Math.max(maxBoost, r[47]);
    }
    return { maxAbsRoll, maxVy, maxBoost };
  });
  assert(rollL.maxAbsRoll > 2.5 && rollL.maxVy > 5.0 && rollL.maxBoost > 0.9,
    `roll-left trick failed: ${JSON.stringify(rollL)}`);

  const rollR = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(45, 0, 1, 0, 0);
    ctx.step(BTN.JUMP, 0, 0, 0, 1);
    let maxAbsRoll = 0, minVy = 0, maxBoost = 0;
    for (let i = 0; i < 60; i++) {
      const r = ctx.step(0, 0, 0, 0, 1);
      maxAbsRoll = Math.max(maxAbsRoll, Math.abs(r[5]));
      minVy = Math.min(minVy, r[7]);
      maxBoost = Math.max(maxBoost, r[47]);
    }
    return { maxAbsRoll, minVy, maxBoost };
  });
  assert(rollR.maxAbsRoll > 2.5 && rollR.minVy < -5.0 && rollR.maxBoost > 0.9,
    `roll-right trick failed: ${JSON.stringify(rollR)}`);

  const loop = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(45, 0, 1, 0, 0);
    ctx.step(BTN.JUMP, -1, 0, 0, 0);
    let minUpZ = 1, maxBoost = 0;
    for (let i = 0; i < 60; i++) {
      const r = ctx.step(0, -1, 0, 0, 0);
      minUpZ = Math.min(minUpZ, Math.cos(r[4]) * Math.cos(r[5]));
      maxBoost = Math.max(maxBoost, r[47]);
    }
    // Check cooldown lockout before 67 ticks (2.2s): 60 ticks elapsed since start => must reject new trick.
    ctx.step(BTN.JUMP, 0, 0, 0, -1);
    let lockedMaxRoll = 0;
    for (let i = 0; i < 6; i++) {
      const r = ctx.step(0, 0, 0, 0, 0);
      lockedMaxRoll = Math.max(lockedMaxRoll, Math.abs(r[5]));
    }
    // After > 67 ticks total since previous trick start, new roll trick must trigger.
    ctx.run(10, 0, 1, 0, 0);
    ctx.step(BTN.JUMP, 0, 0, 0, -1);
    let secondMaxRoll = 0;
    for (let i = 0; i < 30; i++) {
      const r = ctx.step(0, 0, 0, 0, -1);
      secondMaxRoll = Math.max(secondMaxRoll, Math.abs(r[5]));
    }
    return { minUpZ, maxBoost, lockedMaxRoll, secondMaxRoll };
  });
  assert(loop.minUpZ < -0.95 && loop.maxBoost > 0.9, `backflip failed: ${JSON.stringify(loop)}`);
  assert(loop.lockedMaxRoll < 0.8, `trick cooldown lockout failed: roll=${loop.lockedMaxRoll}`);
  assert(loop.secondMaxRoll > 2.5, `trick failed to re-trigger after 2.2s frequency cooldown: ${loop.secondMaxRoll}`);

  // Non-interaction 1: BTN.JUMP while holding BTN.BOOST must NOT start a trick.
  const noBoostTrick = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(45, 0, 1, 0, 0);
    ctx.step(BTN.BOOST | BTN.JUMP, 0, 0, 0, -1);
    let maxRoll = 0;
    for (let i = 0; i < 30; i++) maxRoll = Math.max(maxRoll, Math.abs(ctx.step(BTN.BOOST, 0, 0, 0, -1)[5]));
    return maxRoll;
  });
  assert(noBoostTrick < 0.6, `JUMP while boosting triggered a roll trick: maxRoll=${noBoostTrick}`);

  // Non-interaction 2: BTN.JUMP with centered stick must NOT start a trick.
  const noCenterTrick = await withBanshee((ctx) => {
    waitEnter(ctx, 120, 1);
    ctx.run(45, 0, 1, 0, 0);
    ctx.step(BTN.JUMP, 0, 0, 0, 0);
    let maxRoll = 0, maxBoost = 0;
    for (let i = 0; i < 20; i++) {
      const r = ctx.step(0, 0, 0, 0, 0);
      maxRoll = Math.max(maxRoll, Math.abs(r[5]));
      maxBoost = Math.max(maxBoost, r[47]);
    }
    return { maxRoll, maxBoost };
  });
  assert(noCenterTrick.maxRoll < 0.1 && noCenterTrick.maxBoost === 0,
    `centered JUMP triggered trick: ${JSON.stringify(noCenterTrick)}`);

  return `rollL vy=+${rollL.maxVy.toFixed(1)}, rollR vy=${rollR.minVy.toFixed(1)}, backflip minUpZ=${loop.minUpZ.toFixed(2)}, cooldown & non-interactions verified`;
});

await section("7b. Initial trick readiness on mount (vehicle_type_component.cpp::reset count=255)", async () => {
  // Trigger roll trick immediately on tick 2 (before 2.2s cooldown would ever expire from count=0).
  const wasmRoll = await withBanshee((ctx) => {
    ctx.step(BTN.JUMP, 0, 0, 0, -1);
    let maxRoll = 0, maxBoost = 0;
    for (let i = 0; i < 54; i++) {
      const r = ctx.step(0, 0, 0, 0, -1);
      maxRoll = Math.max(maxRoll, Math.abs(r[5]));
      maxBoost = Math.max(maxBoost, r[47]);
    }
    return { maxRoll, maxBoost };
  });
  const nativeCheck = runNativeOracle(oracleExe, def, [
    { rot: [0, 0, 0], vel: [0, 0, 0], ang: [0, 0, 0], yaw: 0, pitch: 0, fwd: 0, right: -1, button: BTN.JUMP, gravity: 0.75, occupied: true, player: true },
  ]);
  assert.equal(nativeCheck[0].trick, 1, "native oracle with h3_fighter_reset (count=255) must start roll_left trick immediately");
  assert(
    wasmRoll.maxRoll > 2.5 && wasmRoll.maxBoost > 0.9,
    `freshly spawned Banshee blocked immediate trick: maxRoll=${wasmRoll.maxRoll.toFixed(3)}, maxBoost=${wasmRoll.maxBoost.toFixed(2)}`,
  );
  return `immediate roll trick triggered on mount (maxRoll=${wasmRoll.maxRoll.toFixed(2)}, maxBoost=${wasmRoll.maxBoost.toFixed(2)})`;
});

// 8. Parked resting pose on flat ground, on slopes, after pilot exits (waiting through enter & exit clips),
//    and driver seat powerup/powerdown ramp (units.cpp::unit_update_seats).
await section("8a. Parked resting pose (unoccupied flat, ±10%/+15% slopes, post-exit flat/slope/air)", async () => {
  for (const alt of [0.05, 0.35]) {
    const u = await spawnUnoccupied(0, alt);
    try {
      const r = u.run(240);
      const idle = u.run(60);
      assert.equal(r[15], 0, "unoccupied flat mode must be 0");
      close(r[21], 1.0, 1e-4, "unoccupied flat gravity");
      assert(vecLen(idle.slice(6, 9)) < 0.06 && vecLen(idle.slice(9, 12)) < 0.10, `flat did not settle: spd=${vecLen(idle.slice(6, 9))}`);
      assert(Math.abs(idle[5]) < 0.02, `flat roll ${idle[5]}`);
      assert(idle[4] > 0.10 && idle[4] < 0.25, `flat pitch outside wing-belly facet (expected ~0.171 rad): ${idle[4]}`);
      assert(idle[2] > -0.05 && idle[2] < 0.05, `flat resting z ${idle[2]}`);
      assert(diff3(idle.slice(0, 3), r.slice(0, 3)) < 0.01, `flat parked banshee drifted: ${diff3(idle.slice(0, 3), r.slice(0, 3))}`);
    } finally {
      u.h.dispose();
    }
  }

  const slopeStats = [];
  for (const grade of [-0.1, 0.1, 0.15]) {
    const u = await spawnUnoccupied(grade, 0.35);
    try {
      const r = u.run(180);
      const idle = u.run(60);
      const slopePitch = Math.atan(grade);
      const pitchRel = r[4] - slopePitch;
      const groundZ = r[0] * grade;
      const zRel = r[2] - groundZ;
      assert.equal(r[15], 0, `unoccupied slope ${grade} mode`);
      close(r[21], 1.0, 1e-4, `unoccupied slope ${grade} gravity`);
      assert(vecLen(r.slice(6, 9)) < 0.05, `slope ${grade} still sliding: spd=${vecLen(r.slice(6, 9))}`);
      assert(diff3(idle.slice(0, 3), r.slice(0, 3)) < 0.02, `slope ${grade} drifted over 2s`);
      assert(Math.abs(r[5]) < 0.03, `slope ${grade} roll ${r[5]}`);
      const nearBelly = Math.abs(pitchRel - 0.171) < 0.06;
      const nearTail = Math.abs(pitchRel - 0.510) < 0.06;
      assert(nearBelly || nearTail, `slope ${grade} pitchRel=${pitchRel.toFixed(3)} not on hull resting facet`);
      assert(zRel > -0.06 && zRel < 0.18, `slope ${grade} zRel=${zRel.toFixed(3)}`);
      slopeStats.push(`${(grade * 100).toFixed(0)}%:pitchRel=${(pitchRel / DEG).toFixed(1)}°,zRel=${zRel.toFixed(3)}`);
    } finally {
      u.h.dispose();
    }
  }

  const exitStats = [];
  for (const [label, grade, alt] of [["flat", 0, 0.35], ["slope10%", 0.1, 0.5], ["air6WU", 0, 6.0]]) {
    const st = await withBanshee((ctx) => {
      const { enterTicks, clipTicks } = exitDriver(ctx);
      const settled = ctx.run(300, 0, 0, 0, 0);
      const held = ctx.run(60, 0, 0, 0, 0);
      const groundZ = settled[0] * grade;
      const zRel = settled[2] - groundZ;
      const upZ = Math.cos(settled[4]) * Math.cos(settled[5]);
      assert.equal(settled[15], 0, `${label} post-exit mode must be 0`);
      close(settled[21], 1.0, 1e-4, `${label} post-exit gravity`);
      assert(vecLen(held.slice(6, 9)) < 0.06 && vecLen(held.slice(9, 12)) < 0.10,
        `${label} post-exit banshee did not settle: spd=${vecLen(held.slice(6, 9))}`);
      assert(diff3(held.slice(0, 3), settled.slice(0, 3)) < 0.02, `${label} post-exit banshee drifted`);
      // After real 31t enter + 23t exit clips + 30t powerdown, the banshee bails out at
      // ~3.64 WU/s cruise speed; on flat ground catching 0.85 hull friction can rest cleanly
      // inverted on its canopy facet (upZ < -0.95, zRel ~ 1.10), while slope/air land upright.
      const gap=supportHeight(settled,grade);
      assert(Math.abs(gap)<0.01, label+" resting hull distance "+gap);
      const uprightRest = upZ > 0.65 && (label==="air6WU" ? settled[4]<-0.30 && settled[4]>-0.38 : zRel > -0.06 && zRel < 0.20);
      const canopyRest = label === "flat" && upZ < -0.95 && zRel > 0.95 && zRel < 1.25;
      assert(uprightRest || canopyRest, `${label} post-exit unstable rest: upZ=${upZ.toFixed(3)} zRel=${zRel.toFixed(3)}`);
      ctx.pose();
      return `${label}(enter=${enterTicks}t,exit=${clipTicks}t,zRel=${zRel.toFixed(3)},upZ=${upZ.toFixed(2)})`;
    }, grade, alt);
    exitStats.push(st);
  }
  return `slopes[${slopeStats.join(", ")}] exits[${exitStats.join(", ")}]`;
});

await section("8b. Driver seat powerup/powerdown ramp (units.cpp::unit_update_seats powered_seat=[1.0s, 0.1s])", async () => {
  // In Halo 3 (units.cpp:1583-1604), banshee driver powerup ramps throttle_scale by 1/(1.0*30)
  // per tick (tick 1 = 1/30, tick 2 = 2/30 -> full at 30 ticks) and powerdown decrements by
  // 1/(acceleration->seconds * 30) = 1/30 per tick until 0.0 (30 ticks).
  const res = await withBanshee((ctx) => {
    // Tick 1 ran during mount (scale=1/30); tick 2 has throttle_scale = 2/30.
    const t2 = ctx.step(0, 1, 0, 0, 0);
    const vxT2 = t2[6];
    const thrT2 = hud(ctx.s).vehicle?.throttle;
    // Wait through enter clip + ensure >= 30 ticks total for full powerup.
    waitEnter(ctx, 120, 1);
    const full = ctx.run(30, 0, 1, 0, 0);
    const thrFull = hud(ctx.s).vehicle?.throttle;
    const vxFull = vecLen(full.slice(6, 9));
    // Exit naturally through exit clip, then check powerdown ramp & final deactivation.
    const { clipTicks } = exitDriver(ctx);
    const afterExit1 = ctx.step(0, 0, 0, 0, 0);
    const midPowerdown = ctx.run(14, 0, 0, 0, 0);
    const afterPowerdown = ctx.run(20, 0, 0, 0, 0);
    return {
      vxT2, thrT2, vxFull, thrFull, clipTicks,
      postExit1Mode: afterExit1[15],
      midMode: midPowerdown[15],
      endMode: afterPowerdown[15],
      endGrav: afterPowerdown[21],
    };
  }, 0, 18);
  assert(res.vxT2 < 0.08, `tick-2 vx too large for 1.0s powerup ramp: ${res.vxT2}`);
  close(res.thrT2, 2 / 30, 1e-4, "tick-2 throttle_scale should be 2/30");
  close(res.thrFull, 1.0, 1e-4, "full powerup throttle_scale should reach 1.0");
  close(res.vxFull, 5.0, 0.1, "full powerup forward speed");
  assert.equal(res.postExit1Mode, 1, "post-exit tick 1 should still be powering down");
  assert.equal(res.midMode, 1, "post-exit mid-ramp (15 ticks) should still be powering down");
  assert.equal(res.endMode, 0, "post-exit after 1.0s powerdown must deactivate controller");
  close(res.endGrav, 1.0, 1e-4, "post-exit after powerdown must restore 1.0g");
  return `tick-2 vx=${res.vxT2.toFixed(4)} (scale=${res.thrT2.toFixed(4)}) -> full vx=${res.vxFull.toFixed(2)}, powerdown active->0 verified`;
});

// 9. 30 Hz vs 120 Hz vs 144 Hz presentation, rider/seat lock, steering/camera interpolation, and hitch determinism.
await section("9. 30 vs 120/144 Hz presentation & hitch determinism", async () => {
  function point(m, p) {
    return [0, 1, 2].map((i) => m[12 + i] + m[i] * p[0] + m[i + 4] * p[1] + m[i + 8] * p[2]);
  }
  const freqStats = {};
  for (const hz of [30, 120, 144]) {
    freqStats[hz] = await withBanshee((ctx) => {
      waitEnter(ctx, 120, 1);
      ctx.run(30, 0, 1, 0, 0);
      const driver = ctx.d.seats.find((s) => s.driver);
      let steps = 0, repeated = 0, maxSeat = 0, steerMoves = 0, camYawMoves = 0;
      let prevBody = null, prevSteer = null, prevCamYaw = null, lastRow = null;
      for (let i = 0; i < hz; i++) {
        const yaw = 0.6 * ((i + 1) / hz);
        ctx.s.sim_set_player_input(1, -0.3, yaw, 0.15, 0, 0, -1, -1);
        steps += ctx.h.step(1 / hz, []);
        const { h: hdr, f, u, cam } = frame(ctx.s);
        assert(cam.every(Number.isFinite), `nonfinite camera at ${hz} Hz`);
        lastRow = Array.from(f.subarray(hdr[19], hdr[19] + VEHICLE_STRIDE));
        const m = ctx.pose().mat;
        const body = Array.from(m.subarray(12, 15));
        const rider = Array.from(f.subarray(u, u + 3));
        maxSeat = Math.max(maxSeat, diff3(rider, point(m, driver.pos)));
        if (prevBody && diff3(body, prevBody) < 1e-6) repeated++;
        if (prevSteer !== null && Math.abs(lastRow[19] - prevSteer) > 1e-6) steerMoves++;
        if (prevCamYaw !== null && Math.abs(wrap(cam[3] - prevCamYaw)) > 1e-6) camYawMoves++;
        prevBody = body;
        prevSteer = lastRow[19];
        prevCamYaw = cam[3];
      }
      assert.equal(steps, 30, `authoritative ticks at ${hz} Hz`);
      assert.equal(repeated, 0, `frozen chassis frames at ${hz} Hz`);
      assert(maxSeat < 0.002, `rider separated from seat at ${hz} Hz: ${maxSeat}`);
      if (hz >= 120) {
        assert(steerMoves > hz * 0.85, `30 Hz steering leak at ${hz} Hz: ${steerMoves}/${hz}`);
        assert(camYawMoves > hz * 0.85, `30 Hz camera look leak at ${hz} Hz: ${camYawMoves}/${hz}`);
      }
      return { steps, repeated, maxSeat, steerMoves, camYawMoves };
    });
  }

  // Fixed-input 1.0s authoritative bit-equivalence across 30, 120, and 144 Hz.
  const fixed = {};
  for (const hz of [30, 120, 144]) {
    fixed[hz] = await withBanshee((ctx) => {
      waitEnter(ctx, 120, 1);
      ctx.run(30, 0, 1, 0, 0);
      let r;
      for (let i = 0; i < hz; i++) r = ctx.step(0, 1, 0.5, 0.12, -0.25, 1 / hz);
      return { tick: hud(ctx.s).tick, pos: r.slice(0, 3), rot: r.slice(3, 6), vel: r.slice(6, 9), ang: r.slice(9, 12) };
    });
  }
  for (const hz of [120, 144]) {
    assert.equal(fixed[hz].tick, fixed[30].tick, `tick mismatch 30 vs ${hz}`);
    assert.equal(diff3(fixed[hz].pos, fixed[30].pos), 0, `pos mismatch 30 vs ${hz}`);
    assert.equal(diff3(fixed[hz].rot, fixed[30].rot), 0, `rot mismatch 30 vs ${hz}`);
    assert.equal(diff3(fixed[hz].vel, fixed[30].vel), 0, `vel mismatch 30 vs ${hz}`);
    assert.equal(diff3(fixed[hz].ang, fixed[30].ang), 0, `ang mismatch 30 vs ${hz}`);
  }

  // Display hitch determinism (dt = 0.05s and 0.10s vs smooth substeps).
  for (const dt of [0.05, 0.1]) {
    const a = await spawnBanshee(0, 18, true);
    const b = await spawnBanshee(0, 18, true);
    try {
      for (const v of [a, b]) { waitEnter(v, 120, 1); v.run(35, 0, 1, 0, 0); v.step(0, 1, 0.4, 0.1, 0, 0.025); }
      const n = Math.round(dt * 40);
      a.step(BTN.BOOST, 0, 0.8, 0.1, 0, dt);
      b.run(n, BTN.BOOST, 0, 0.8, 0.1, 0, dt / n);
      assert.deepEqual([...a.pose().mat], [...b.pose().mat], `hitch ${dt}s pose diverged`);
      assert.equal(hud(a.s).tick, hud(b.s).tick, `hitch ${dt}s tick diverged`);
      assert.deepEqual(a.step(0, 1, 0.8, 0.1, 0), b.step(0, 1, 0.8, 0.1, 0), `hitch ${dt}s post-tick diverged`);
    } finally {
      a.h.dispose();
      b.h.dispose();
    }
  }
  return `30/120/144 Hz bit-identical (maxSeat=${freqStats[144].maxSeat.toExponential(2)}, steer=${freqStats[144].steerMoves}@144, camYaw=${freqStats[144].camYawMoves}@144, hitches exact)`;
});

const failed = results.filter((r) => !r.ok);
console.log(`\nFlight suite summary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) {
  for (const f of failed) console.error(`  - ${f.name}: ${f.error}`);
  process.exitCode = 1;
}
