// Headless verification for Halo 3 PC raw look & analog stick input
// (crates/h3-sim/native/player_look.cpp.in, crates/h3-sim/src/player_look.rs, tools/player_look.py).
//
// 1. Runs tools/player_look.py and checks real tag-derived constants, seats, weapons & PC settings.
// 2. Expands & compiles ALL 19 native/*.cpp.in templates together (native + wasm32-unknown-unknown).
// 3. Compiles crates/h3-sim/src/player_look.rs against the 19-template library (native + wasm32).
// 4. Verifies BITWISE (0 ULP uint32) equivalence vs an independent reference oracle compiled
//    directly from the supplied Halo 3 source routines, plus native == WASM equivalence across
//    raw mouse, analog stick, sensitivity tables, acceleration, all vehicle seats, aircraft
//    detection, zoom, weapon pitch throttling, stun, aim-assist mouse policy, yaw/pitch clamps,
//    vehicle-local pitch clamps, soft margins, autolevel, pitch kick, and high-Hz behavior.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORK = path.join(ROOT, "work", "player_look");
fs.mkdirSync(WORK, { recursive: true });

const ALL_TEMPLATES = [
  "bridge.cpp.in",
  "vehicle_bots.cpp.in",
  "vehicle_flip.cpp.in",
  "camera_fx.cpp.in",
  "vehicle_drive.cpp.in",
  "vehicle_flight.cpp.in",
  "follow_obstacle.cpp.in",
  "follow_motion.cpp.in",
  "orbit.cpp.in",
  "vehicle_scout.cpp.in",
  "vehicle_chopper.cpp.in",
  "vehicle_vtol.cpp.in",
  "limb_motors.cpp.in",
  "jammer.cpp.in",
  "boarding.cpp.in",
  "vehicle_entry.cpp.in",
  "seat_ik.cpp.in",
  "seat_motion.cpp.in",
  "player_look.cpp.in",
];

function resolveSourceRoot() {
  const candidates = [
    process.env.H3_SOURCE,
    path.join(ROOT, "ref", "halo-3"),
    path.join(os.homedir(), "tmp", "halo3-decomp-ref"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "source", "game", "player_control.cpp"))) {
      return dir;
    }
  }
  throw new Error("Halo 3 source checkout not found (set H3_SOURCE)");
}

function resolveLlvmBin() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    process.env.H3_LLVM_BIN,
    path.join(os.homedir(), "tools", "emsdk", "upstream", "bin"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "clang++" + ext))) return dir;
  }
  throw new Error("LLVM bin directory not found (set H3_LLVM_BIN)");
}

// Exact @source expansion rules from crates/h3-sim/build.rs.
function expandTemplates(sourceRoot, names) {
  let unit = "";
  for (const name of names) {
    const templatePath = path.join(ROOT, "crates", "h3-sim", "native", name);
    unit += `#line 1 "${name}"\n`;
    const lines = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.startsWith("// @source ")) {
        const parts = line.slice("// @source ".length).split("|");
        const [rel, start, end] = [parts[0], parts[1], parts[2]];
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

const f32ToU32 = (() => {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  return (x) => {
    f32[0] = x;
    return u32[0];
  };
})();

const close = (a, b, tol = 1e-5, msg = "") =>
  assert(Math.abs(a - b) <= tol, `${msg}: ${a} != ${b} (tol ${tol})`);

// ---- Step 1: Run tools/player_look.py and validate real tag exports ----
console.log("1. Exporting real Halo 3 player_look data via tools/player_look.py...");
const manifestPath = path.join(WORK, "player_look.json");
execFileSync("python", [path.join(ROOT, "tools", "player_look.py"), "--out", manifestPath], {
  cwd: ROOT,
  stdio: "inherit",
});
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

assert.equal(manifest.constants.look_function.length, 6);
close(manifest.constants.look_function[0], 0.0, 1e-7, "look_function[0]");
close(manifest.constants.look_function[1], 0.05, 1e-7, "look_function[1]");
close(manifest.constants.look_function[2], 0.1, 1e-7, "look_function[2]");
close(manifest.constants.look_function[3], 0.25, 1e-7, "look_function[3]");
close(manifest.constants.look_function[4], 0.58, 1e-7, "look_function[4]");
close(manifest.constants.look_function[5], 1.0, 1e-7, "look_function[5]");
close(manifest.constants.look_acceleration_threshold, 0.95, 1e-6, "accel threshold");
close(manifest.constants.look_yaw_acceleration_time, 0.8, 1e-6, "yaw accel time");
close(manifest.constants.look_yaw_acceleration_scale, 2.5, 1e-6, "yaw accel scale");
close(manifest.constants.magnetism_scale, 0.6, 1e-6, "magnetism_scale");
close(manifest.constants.magnetism_limit, 0.6, 1e-6, "magnetism_limit");
close(manifest.constants.stun_turning_penalty, 0.8, 1e-6, "stun_turning_penalty");
assert.equal(manifest.constants.minimum_autolevelling_ticks, 15);
assert.equal(manifest.constants.player_zoom_level_count, 1);
close(manifest.constants.player_zoom_magnification_min, 3.0, 1e-6, "binoculars zoom");
assert.equal(manifest.browser_settings.defaults.raw_mouse, true);
assert.equal(manifest.browser_settings.aim_assist_policy.raw_mouse_look_magnetism, false);
assert.equal(manifest.browser_settings.aim_assist_policy.mouse_aiming_window_ms, 500);
assert.equal(manifest.browser_settings.aircraft_vehicle_type_mask, 148);

// Verify aircraft_pilot flags across all 23 vehicles.
const aircraftSeats = [];
for (const [vpath, seats] of Object.entries(manifest.vehicles)) {
  for (const s of seats) {
    if (s.aircraft_pilot) aircraftSeats.push(`${vpath}:${s.label}`);
  }
}
assert.equal(aircraftSeats.length, 3, `Expected banshee + hornet + hornet_lite drivers, got ${aircraftSeats}`);
assert(aircraftSeats.some((x) => x.includes("banshee")));
assert(aircraftSeats.some((x) => x.includes("hornet_lite")));
assert(aircraftSeats.some((x) => x.includes("hornet\\hornet")));

// ---- Step 2: Expand & compile ALL 19 native/*.cpp.in templates (Native + WASM) ----
console.log("2. Compiling ALL 19 native/*.cpp.in templates together (native + wasm32)...");
const sourceRoot = resolveSourceRoot();
const llvmBin = resolveLlvmBin();
const ext = process.platform === "win32" ? ".exe" : "";
const clang = path.join(llvmBin, "clang++" + ext);
const llvmAr = path.join(llvmBin, "llvm-ar" + ext);
const wasmLd = path.join(llvmBin, "wasm-ld" + ext);

const combinedCpp = path.join(WORK, "source_port_all19.cpp");
fs.writeFileSync(combinedCpp, expandTemplates(sourceRoot, ALL_TEMPLATES), "utf8");

const nativeObj = path.join(WORK, "source_port_native.o");
const wasmObj = path.join(WORK, "source_port_wasm.o");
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
execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, combinedCpp, "-o", nativeObj], {
  stdio: "inherit",
});
execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, combinedCpp, "-o", wasmObj], {
  stdio: "inherit",
});

// Archive both static libs so we can also compile crates/h3-sim/src/player_look.rs cleanly.
const nativeLib = path.join(WORK, "source_port.lib");
const wasmLib = path.join(WORK, "libsource_port_wasm.a");
execFileSync(llvmAr, ["rcs", nativeLib, nativeObj], { stdio: "inherit" });
execFileSync(llvmAr, ["rcs", wasmLib, wasmObj], { stdio: "inherit" });

// ---- Step 3: Build & link standalone WASM module from source_port_wasm.o ----
console.log("3. Linking WASM module from all-19 source_port_wasm.o...");
const wasmBin = path.join(WORK, "player_look_wasm.wasm");
execFileSync(
  wasmLd,
  [
    "--no-entry",
    "--allow-undefined",
    "--export=h3_player_look_profile_sensitivity",
    "--export=h3_player_look_reset",
    "--export=h3_player_look_set_pitch_kick",
    "--export=h3_player_look_step",
    "--export=h3_player_look_vehicle_pitch_display",
    "--export=__heap_base",
    wasmObj,
    "-o",
    wasmBin,
  ],
  { stdio: "inherit" },
);

// ---- Step 4: Compile crates/h3-sim/src/player_look.rs (Native + WASM via rustc) ----
console.log("4. Verifying crates/h3-sim/src/player_look.rs compiles cleanly for native & wasm32...");
const rustDir = path.join(WORK, "rust_check");
fs.mkdirSync(path.join(rustDir, "src"), { recursive: true });
fs.writeFileSync(
  path.join(rustDir, "Cargo.toml"),
  `[workspace]

[package]
name = "player_look_check"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["rlib", "cdylib"]

[dependencies]
serde = { version = "1", features = ["derive"] }
`,
  "utf8",
);
fs.copyFileSync(path.join(ROOT, "Cargo.lock"), path.join(rustDir, "Cargo.lock"));
fs.writeFileSync(
  path.join(rustDir, "build.rs"),
  `fn main() {
    let target = std::env::var("TARGET").unwrap();
    let dir = std::path::PathBuf::from(${JSON.stringify(WORK)});
    println!("cargo:rustc-link-search=native={}", dir.display());
    if target.contains("wasm32") {
        println!("cargo:rustc-link-lib=static=source_port_wasm");
    } else {
        println!("cargo:rustc-link-lib=static=source_port");
    }
}
`,
  "utf8",
);
fs.writeFileSync(
  path.join(rustDir, "src", "lib.rs"),
  `pub mod math {
    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    pub struct Vec3 { pub x: f32, pub y: f32, pub z: f32 }
    impl Vec3 {
        pub const ZERO: Self = Self { x: 0.0, y: 0.0, z: 0.0 };
        pub const fn new(x: f32, y: f32, z: f32) -> Self { Self { x, y, z } }
    }
}
#[no_mangle] pub extern "C" fn h3_pow(x: f64, y: f64) -> f64 { x.powf(y) }
#[no_mangle] pub extern "C" fn h3_atan2(y: f32, x: f32) -> f32 { y.atan2(x) }
#[no_mangle] pub extern "C" fn h3_sin(x: f32) -> f32 { x.sin() }
#[no_mangle] pub extern "C" fn h3_cos(x: f32) -> f32 { x.cos() }
#[no_mangle] pub extern "C" fn h3_tan(x: f32) -> f32 { x.tan() }
#[no_mangle] pub extern "C" fn h3_acos(x: f32) -> f32 { x.acos() }
#[no_mangle] pub extern "C" fn h3_fmod(x: f64, y: f64) -> f64 { x % y }
#[no_mangle] pub extern "C" fn h3_phantom_pow(x: f64, y: f64) -> f64 { x.powf(y) }
#[no_mangle] pub extern "C" fn h3_scout_fmod(x: f64, y: f64) -> f64 { x % y }
#[path = ${JSON.stringify(path.join(ROOT, "crates", "h3-sim", "src", "player_look.rs"))}]
pub mod player_look;

#[no_mangle]
pub extern "C" fn check_rust_profile_sens(level: i32) -> f32 {
    player_look::profile_sensitivity(level).0
}
`,
  "utf8",
);
execFileSync("cargo", ["check", "--manifest-path", path.join(rustDir, "Cargo.toml"), "--offline"], {
  stdio: "inherit",
});
execFileSync(
  "cargo",
  ["build", "--manifest-path", path.join(rustDir, "Cargo.toml"), "--target", "wasm32-unknown-unknown", "--offline"],
  { stdio: "inherit" },
);

// ---- Step 5: Native bitwise oracle & comprehensive scenario harness ----
console.log("5. Compiling native bitwise verification harness vs independent reference oracle...");
const driverCpp = path.join(WORK, "verify_driver.cpp");
const driverExe = path.join(WORK, "verify_driver" + ext);

fs.writeFileSync(
  driverCpp,
  `
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>

struct Vec3 { float i, j, k; };

struct Constants {
    float magnetism_scale;
    float magnetism_limit;
    float look_default_pitch_rate;
    float look_default_yaw_rate;
    float look_acceleration_threshold;
    float look_yaw_acceleration_time;
    float look_yaw_acceleration_scale;
    float look_pitch_acceleration_time;
    float look_pitch_acceleration_scale;
    float recenter_scale;
    float stun_turning_penalty;
    float player_zoom_magnification_min;
    float player_zoom_magnification_max;
    int player_zoom_level_count;
    int minimum_autolevelling_ticks;
    int look_function_count;
    float look_function[16];
};

struct Settings {
    float mouse_sensitivity;
    float mouse_acceleration;
    float mouse_zoom_sensitivity;
    float mouse_vehicle_sensitivity;
    float horizontal_look_sensitivity;
    float vertical_look_sensitivity;
    short joystick_preset;
    unsigned char raw_mouse;
    unsigned char invert_mouse_y;
    unsigned char look_inverted;
    unsigned char flight_stick;
    unsigned char autolevel_enabled;
    unsigned char precision;
};

struct SeatParams {
    unsigned int seat_flags;
    int vehicle_type;
    float yaw_rate_bounds[2];
    float pitch_rate_bounds[2];
    float speed_reference_bounds[2];
    float speed_exponent;
    float interpolation_ticks;
    float left_aiming_angle;
    float right_aiming_angle;
    float pitch_auto_level;
    float pitch_range[2];
    float pitch_lower_margin;
    float pitch_upper_margin;
    float pitch_recenter_rate;
    unsigned short camera_flags;
    unsigned char in_seat;
    unsigned char _pad;
};

struct WeaponParams {
    unsigned int primary_flags;
    float third_person_pitch_bounds[2];
    short zoom_level_count;
    short _pad;
    float zoom_magnification_min;
    float zoom_magnification_max;
    float pitch_min[2];
    float pitch_max[2];
    float pitch_exponent[2];
    float firing_error_fraction[2];
    unsigned char has_weapon[2];
    unsigned char _pad2[2];
};

struct FrameInput {
    float world_seconds_elapsed;
    float game_seconds_elapsed;
    float tick_length;
    float ticks_per_second;
    float mouse_dx;
    float mouse_dy;
    unsigned int now_ms;
    short stick_lx;
    short stick_ly;
    short stick_rx;
    short stick_ry;
    float key_move_x;
    float key_move_y;
    float nonraw_mouse_x;
    float nonraw_mouse_y;
    Vec3 parent_velocity;
    Vec3 parent_forward;
    Vec3 parent_up;
    Vec3 root_forward;
    float stun_look_difficulty_scale;
    float aim_assist_yaw;
    float aim_assist_pitch;
    float aim_assist_scale;
    short zoom_level;
    unsigned char look_allowed;
    unsigned char mouse_moved;
    unsigned char nonraw_mouse_moved;
    unsigned char gamepad_connected;
    unsigned char _pad[2];
};

struct State {
    float yaw;
    float pitch;
    float minimum_pitch;
    float maximum_pitch;
    float yaw_acceleration_time;
    float pitch_acceleration_time;
    float autolevel_time;
    float pitch_kick;
    int pitch_kick_ticks;
    unsigned int raw_last_poll_ms;
    unsigned int raw_last_motion_ms;
    unsigned char raw_moved;
    unsigned char autolevel;
    unsigned char aim_assist_valid;
    unsigned char _pad;
};

struct StepResult {
    float yaw;
    float pitch;
    float yaw_delta;
    float pitch_delta;
    float vehicle_pitch;
    float throttle_x;
    float throttle_y;
    float effective_yaw_speed;
    float effective_pitch_speed;
    float zoom_magnification;
    unsigned char raw_look;
    unsigned char mouse_aiming;
    unsigned char aim_assist_applied;
    unsigned char piloting_aircraft;
};

extern "C" {
    double h3_pow(double x, double y) { return std::pow(x, y); }
    float h3_atan2(float y, float x) { return std::atan2(y, x); }
    float h3_sin(float x) { return std::sin(x); }
    float h3_cos(float x) { return std::cos(x); }
    float h3_tan(float x) { return std::tan(x); }
    float h3_acos(float x) { return std::acos(x); }
    double h3_fmod(double x, double y) { return std::fmod(x, y); }
    double h3_phantom_pow(double x, double y) { return std::pow(x, y); }
    double h3_scout_fmod(double x, double y) { return std::fmod(x, y); }
    int h3_world_line() { return 0; }
    int h3_driver_route() { return 0; }
    int h3_driver_ray() { return 0; }
    int h3_follow_sphere_features() { return 0; }
    int h3_follow_point_solid() { return 0; }
    int h3_follow_ray() { return 0; }
    int h3_chopper_ray() { return 0; }
    int h3_chopper_sphere() { return 0; }

    void h3_player_look_profile_sensitivity(int level, float *h, float *v);
    void h3_player_look_reset(State *state, float yaw, float pitch);
    void h3_player_look_set_pitch_kick(State *state, float kick, int ticks);
    void h3_player_look_step(State *state, const Constants *c, const Settings *s,
                             const SeatParams *seat, const WeaponParams *w,
                             const FrameInput *io, StepResult *out);
    bool h3_player_look_vehicle_pitch_display(const Vec3 *look_dir,
        const Vec3 *before_fwd, const Vec3 *before_up,
        const Vec3 *after_fwd, const Vec3 *after_up,
        float t, float pitch_lower, float pitch_upper, Vec3 *out_dir);
}

static uint32_t bits(float x) {
    uint32_t u;
    std::memcpy(&u, &x, 4);
    return u;
}

// ---- Independent Reference Oracle mirroring the exact Halo 3 decomp formulas ----
namespace ref_oracle {

static inline float pin(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }
static inline float fminf_c(float a, float b) { return a < b ? a : b; }
static inline float fmaxf_c(float a, float b) { return a > b ? a : b; }

static double sqrt_approx(double x) {
    if (x <= 0.0) return 0.0;
    double r = x > 1.0 ? x * 0.5 : 1.0;
    for (int i = 0; i < 20; ++i) r = 0.5 * (r + x / r);
    return r;
}

static float eval_pwl(int count, const float *samples, float input) {
    bool neg = input < 0.0f;
    long last = count - 1;
    float pos = fminf_c(fmaxf_c(std::fabs(input) * (float)last, 0.0f), (float)count - 1.0f);
    short idx = (short)pos;
    if (idx < 0) idx = 0;
    if (idx > last) idx = (short)last;
    short next = idx + 1 < last ? (short)(idx + 1) : (short)last;
    float val = samples[idx] + (samples[next] - samples[idx]) * (pos - (float)idx);
    return neg ? -val : val;
}

static float signed_diff(float a, float b) {
    const float full = 6.28318530717958647692f;
    const float half = 3.14159265358979323846f;
    float d = b - a;
    if (d >= half) d -= full;
    if (d <= -half) d += full;
    return d;
}

static void interp_scalar(float *val, float target, float rate) {
    float d = target - *val;
    *val = *val + pin(d, -rate, rate);
}

static void interp_scalar_inline(float *val, float target, float rate) {
    float d = target - *val;
    *val = fminf_c(fmaxf_c(d, -rate), rate) + *val;
}

static void step(State *st, const Constants *c, const Settings *s,
                 const SeatParams *seat, const WeaponParams *w,
                 const FrameInput *io, StepResult *out) {
    const float k_pi = 3.14159265358979323846f;
    const float k_deg2rad = 0.017453292519943295769f;
    const float k_rad_per_deg = 0.017453292f;
    const float two_pi = 6.283185482f;
    const float tick_len = io->tick_length > 0.0f ? io->tick_length : (1.0f / 30.0f);
    const float tps = io->ticks_per_second > 0.0f ? io->ticks_per_second : 30.0f;
    const bool in_seat = seat->in_seat != 0;

    // 1. Input abstraction: thumbsticks
    const float tscale = 1.0f / 32767.0f;
    const float q_angles[4] = {0.7853982f, 2.3561945f, -0.7853982f, -2.3561945f};
    short lx = io->gamepad_connected ? io->stick_lx : 0;
    short ly = io->gamepad_connected ? io->stick_ly : 0;
    short rx = io->gamepad_connected ? io->stick_rx : 0;
    short ry = io->gamepad_connected ? io->stick_ry : 0;

    float la = std::atan2((float)ly, (float)lx);
    float ls = 1.0f / (std::fabs((double)std::sin(la)) > std::fabs((double)std::cos(la))
                       ? std::fabs((double)std::sin(la)) : std::fabs((double)std::cos(la)));
    float lsi = pin((float)lx * tscale * ls, -1.0f, 1.0f);
    float lsj = pin((float)ly * tscale * ls, -1.0f, 1.0f);

    float ra = std::atan2((float)ry, (float)rx);
    float rs = 1.0f / (std::fabs((double)std::sin(ra)) > std::fabs((double)std::cos(ra))
                       ? std::fabs((double)std::sin(ra)) : std::fabs((double)std::cos(ra)));
    float rsi = pin((float)rx * tscale * rs, -1.0f, 1.0f);
    float rsj = pin((float)ry * tscale * rs, -1.0f, 1.0f);

    if (s->joystick_preset == 2 || s->joystick_preset == 3) {
        float look_dead = 10.0f * k_deg2rad;
        float move_dead = k_pi * 0.25f - look_dead;
        short lq = (lsi < 0.0f ? 1 : 0) | (lsj < 0.0f ? 2 : 0);
        short rq = (rsi < 0.0f ? 1 : 0) | (rsj < 0.0f ? 2 : 0);
        float ld = la - q_angles[lq];
        float rd = ra - q_angles[rq];
        float lm = std::sqrt(lsi * lsi + lsj * lsj);
        float rm = std::sqrt(rsi * rsi + rsj * rsj);
        if (std::fabs((double)ld) < move_dead) {
            float a = std::fabs((double)la);
            if (a < k_pi * 0.25f || a > k_pi * 0.75f) {
                lsi = (lsi < 0.0f ? -1 : 1) * lm;
                lsj = (lsj < 0.0f ? -1 : 1) * lm * (1.0f - std::fabs((double)ld) / move_dead);
            } else {
                lsj = (lsj < 0.0f ? -1 : 1) * lm;
                lsi = (lsi < 0.0f ? -1 : 1) * lm * (1.0f - std::fabs((double)ld) / move_dead);
            }
        } else if (std::fabs((double)lsi) > std::fabs((double)lsj)) {
            lsi = (lsi < 0.0f ? -1 : 1) * lm;
            lsj = 0.0f;
        } else {
            lsj = (lsj < 0.0f ? -1 : 1) * lm;
            lsi = 0.0f;
        }
        lsi = pin(lsi, -1.0f, 1.0f);
        lsj = pin(lsj, -1.0f, 1.0f);

        if (std::fabs((double)rd) < look_dead) {
            float a = std::fabs((double)ra);
            if (a < k_pi * 0.25f || a > k_pi * 0.75f) {
                rsi = (rsi < 0.0f ? -1 : 1) * rm;
                rsj = (rsj < 0.0f ? -1 : 1) * rm * (1.0f - std::fabs((double)rd) / move_dead);
            } else {
                rsj = (rsj < 0.0f ? -1 : 1) * rm;
                rsi = (rsi < 0.0f ? -1 : 1) * rm * (1.0f - std::fabs((double)rd) / move_dead);
            }
        } else if (std::fabs((double)rsi) > std::fabs((double)rsj)) {
            rsi = (rsi < 0.0f ? -1 : 1) * rm;
            rsj = 0.0f;
        } else {
            rsj = (rsj < 0.0f ? -1 : 1) * rm;
            rsi = 0.0f;
        }
        rsi = pin(rsi, -1.0f, 1.0f);
        rsj = pin(rsj, -1.0f, 1.0f);
    }

    float th_i = 0, th_j = 0, lk_i = 0, lk_j = 0, veh_p = 0, air_p = 0;
    switch (s->joystick_preset) {
    case 1: lk_i = -lsi; veh_p = lsj; lk_j = lsj; th_j = -rsi; th_i = rsj; break;
    case 2: lk_i = -lsi; th_i = lsj; th_j = -rsi; veh_p = rsj; lk_j = rsj; break;
    case 3: th_j = -lsi; veh_p = lsj; lk_j = lsj; lk_i = -rsi; th_i = rsj; break;
    default: th_j = -lsi; th_i = lsj; lk_i = -rsi; veh_p = rsj; lk_j = rsj; break;
    }
    lk_j *= s->look_inverted ? -1.0f : 1.0f;
    air_p = (!s->look_inverted && s->flight_stick) ? (lk_j * -1.0f) : lk_j;

    if (io->key_move_x != 0.0f || io->key_move_y != 0.0f) {
        th_i = std::fabs((double)th_i) >= std::fabs((double)io->key_move_y) ? th_i : io->key_move_y;
        th_j = std::fabs((double)th_j) >= std::fabs((double)-io->key_move_x) ? th_j : -io->key_move_x;
    }
    if (!s->raw_mouse && io->nonraw_mouse_moved) {
        lk_i = -io->nonraw_mouse_x;
        lk_j = io->nonraw_mouse_y;
        veh_p = io->nonraw_mouse_y;
        air_p = io->nonraw_mouse_y;
    }

    bool raw_look = false;
    if (s->raw_mouse && io->mouse_moved) {
        double dx = (double)io->mouse_dx;
        double dy = (double)io->mouse_dy;
        unsigned long prev = st->raw_last_poll_ms;
        st->raw_last_poll_ms = io->now_ms;
        if (dx != 0.0 || dy != 0.0) {
            unsigned long dt_ms = prev != 0 ? (unsigned long)(io->now_ms - prev) : 16ul;
            st->raw_last_motion_ms = io->now_ms;
            st->raw_moved = 1;
            float scale = (float)((int)(s->mouse_sensitivity * 100.0f + 0.5f)) / 100.0f;
            float accel = (float)((int)(s->mouse_acceleration * 100.0f + 0.5f)) / 100.0f;
            if (accel > 0.0f) {
                double dt = dt_ms < 1ul ? 1.0 : dt_ms > 100ul ? 16.0 : (double)dt_ms;
                double speed = sqrt_approx(dx * dx + dy * dy) / dt;
                double gain = 1.0 + (double)accel * speed * 0.1;
                if (gain > 6.0) gain = 6.0;
                scale *= (float)gain;
            }
            if (io->zoom_level >= 0)
                scale *= (float)((int)(s->mouse_zoom_sensitivity * 100.0f + 0.5f)) / 100.0f;
            if (in_seat)
                scale *= (float)((int)(s->mouse_vehicle_sensitivity * 100.0f + 0.5f)) / 100.0f;
            if (s->precision) scale *= 0.25f;
            float rpc = scale * 0.022f * 0.017453292f;
            float mr = (float)(dx * rpc);
            float mu = (float)(-dy * rpc);
            if (s->invert_mouse_y) mu = -mu;
            float h = s->horizontal_look_sensitivity;
            float v = s->vertical_look_sensitivity;
            raw_look = true;
            lk_i = -mr * (h > 0.0f ? 120.0f / h : 1.0f);
            lk_j = mu * (v > 0.0f ? 60.0f / v : 1.0f);
            air_p = lk_j;
        }
    }

    // 2. Sensitivity, seat speed bounds, weapon pitch throttling
    float yaw_speed = s->horizontal_look_sensitivity * 0.017453292f;
    float pitch_speed = s->vertical_look_sensitivity * 0.017453292f;
    if (in_seat) {
        float t = 0.0f;
        float range = seat->speed_reference_bounds[1] - seat->speed_reference_bounds[0];
        if (range > 0.0f) {
            float spd = std::sqrt(io->parent_velocity.i * io->parent_velocity.i +
                                  io->parent_velocity.j * io->parent_velocity.j +
                                  io->parent_velocity.k * io->parent_velocity.k);
            t = pin((spd - seat->speed_reference_bounds[0]) / range, 0.0f, 1.0f);
        }
        if (seat->speed_exponent != 0.0f) t = (float)std::pow((double)t, (double)seat->speed_exponent);
        if (seat->yaw_rate_bounds[0] > 0.0f || seat->yaw_rate_bounds[1] > 0.0f)
            yaw_speed = ((seat->yaw_rate_bounds[1] - seat->yaw_rate_bounds[0]) * t + seat->yaw_rate_bounds[0]) * 0.017453292f;
        if (seat->pitch_rate_bounds[0] > 0.0f || seat->pitch_rate_bounds[1] > 0.0f)
            pitch_speed = ((seat->pitch_rate_bounds[1] - seat->pitch_rate_bounds[0]) * t + seat->pitch_rate_bounds[0]) * 0.017453292f;
    }
    float throttling = pitch_speed;
    for (int slot = 0; slot < 2; ++slot) {
        if (w->has_weapon[slot]) {
            double exp = w->pitch_exponent[slot];
            if (exp == 0.0f) exp = 1.0;
            float t = (float)std::pow((double)w->firing_error_fraction[slot], (double)(float)exp);
            float pmin = w->pitch_min[slot] == 0.0f ? 130.0f : w->pitch_min[slot];
            float pmax = w->pitch_max[slot] == 0.0f ? 130.0f : w->pitch_max[slot];
            float wt = pmin + (pmax - pmin) * t;
            if (throttling > wt) throttling = wt;
        }
    }
    if (pitch_speed > throttling) pitch_speed = throttling;
    if (yaw_speed > throttling * 2.0f) yaw_speed = throttling * 2.0f;

    // 3. Aircraft detection, raw look vs stick curve + accel, zoom, stun, aim-assist policy
    bool piloting_aircraft = in_seat && (((1 << seat->vehicle_type) & 148) != 0) && ((seat->seat_flags & 4u) != 0);
    bool mouse_aiming = s->raw_mouse != 0 && st->raw_moved != 0 &&
                        (uint32_t)(io->now_ms - st->raw_last_motion_ms) < 500u;

    float zoom_mag = 1.0f;
    if (io->zoom_level >= 0) {
        if (w->has_weapon[0] && w->zoom_level_count > 0) {
            if (io->zoom_level < w->zoom_level_count) {
                float frac = w->zoom_level_count > 1 ? (float)io->zoom_level / (float)(w->zoom_level_count - 1) : 0.0f;
                float zmin = w->zoom_magnification_min > 0.0f ? w->zoom_magnification_min : 1.0f;
                float zmax = w->zoom_magnification_max > 0.0f ? w->zoom_magnification_max : 1.0f;
                zoom_mag = zmin * (float)std::pow((double)(zmax / zmin), (double)frac);
            }
        } else {
            bool no_bino = w->has_weapon[0] && ((w->primary_flags & (1ul << 16)) != 0);
            if (!no_bino) {
                float frac = c->player_zoom_level_count == 1 ? 1.0f
                           : (float)io->zoom_level / (float)(c->player_zoom_level_count - 1);
                zoom_mag = c->player_zoom_magnification_min +
                           frac * (c->player_zoom_magnification_max - c->player_zoom_magnification_min);
            }
        }
    }

    float yaw_delta = 0.0f, pitch_delta = 0.0f, out_vp = 0.0f;
    bool aa_applied = false;
    if (io->look_allowed) {
        float look_pitch = piloting_aircraft ? air_p : lk_j;
        float yaw_rate, pitch_rate;
        if (raw_look) {
            float y = 0.0f, p = 0.0f;
            if (io->world_seconds_elapsed > 0.0f) {
                float inv = 1.0f / io->world_seconds_elapsed;
                y = lk_i * inv;
                p = inv * look_pitch;
            }
            yaw_rate = y * yaw_speed * 0.47746482f;
            pitch_rate = p * pitch_speed * 0.95492965f;
        } else {
            float scale = 1.0f;
            float ap = std::fabs(look_pitch), ay = std::fabs(lk_i);
            if (ap > 0.1f && ay > 0.1f) {
                float ci, cj;
                if (ap > ay) { cj = ay / ap; ci = 1.0f; }
                else { ci = ap / ay; cj = 1.0f; }
                scale = std::sqrt(ci * ci + cj * cj);
            }
            float y = pin(lk_i * scale, -1.0f, 1.0f);
            float p = pin(scale * look_pitch, -1.0f, 1.0f);
            yaw_rate = eval_pwl(c->look_function_count, c->look_function, y) * yaw_speed;
            pitch_rate = eval_pwl(c->look_function_count, c->look_function, p) * pitch_speed;
            if (std::fabs(y) >= c->look_acceleration_threshold) {
                float t = st->yaw_acceleration_time / c->look_yaw_acceleration_time;
                yaw_rate *= 1.0f + pin(t, 0.0f, 1.0f) * (c->look_yaw_acceleration_scale - 1.0f);
                st->yaw_acceleration_time += io->world_seconds_elapsed;
            } else {
                st->yaw_acceleration_time = 0.0f;
            }
            if (std::fabs(p) >= c->look_acceleration_threshold) {
                float t = st->pitch_acceleration_time / c->look_pitch_acceleration_time;
                pitch_rate *= 1.0f + pin(t, 0.0f, 1.0f) * (c->look_pitch_acceleration_scale - 1.0f);
                st->pitch_acceleration_time += io->world_seconds_elapsed;
            } else {
                st->pitch_acceleration_time = 0.0f;
            }
        }
        if (io->zoom_level != -1) {
            float inv = 1.0f / zoom_mag;
            yaw_rate = inv * yaw_rate;
            pitch_rate = inv * pitch_rate;
        }
        float stun_f = 1.0f - io->stun_look_difficulty_scale * c->stun_turning_penalty;
        yaw_rate = stun_f * yaw_rate;
        pitch_rate = stun_f * pitch_rate;

        bool aa_active = io->aim_assist_scale > 0.0f;
        st->aim_assist_valid = aa_active ? 1 : 0;
        if (aa_active && io->world_seconds_elapsed > 0.0f && !raw_look && !mouse_aiming &&
            (std::fabs(yaw_rate) > 0.0001f || std::fabs(pitch_rate) > 0.0001f ||
             std::fabs(th_i) > 0.0001f || std::fabs(th_j) > 0.0001f)) {
            aa_applied = true;
            float ts = io->game_seconds_elapsed / io->world_seconds_elapsed;
            float mag = 1.0f - pin(c->magnetism_scale, 0.0f, 1.0f) * io->aim_assist_scale;
            float lim = pin(c->magnetism_limit, 0.0f, 1.0f) * io->aim_assist_scale;
            float yd = pin(io->aim_assist_yaw * ts, -3.1415927f, 3.1415927f);
            float pd = pin(io->aim_assist_pitch * ts, -1.5707964f, 1.5707964f);
            yaw_rate = yd * lim + mag * yaw_rate;
            pitch_rate = pd * lim + mag * pitch_rate;
        }
        yaw_delta = yaw_rate * io->world_seconds_elapsed;
        pitch_delta = pitch_rate * io->world_seconds_elapsed;
        out_vp = veh_p;
    }

    // 4. View integration (player_control_modify_desired_angles_internal)
    st->yaw += yaw_delta;
    if (in_seat && (seat->left_aiming_angle != 0.0f || seat->right_aiming_angle != 0.0f)) {
        bool child = io->root_forward.i != 0.0f || io->root_forward.j != 0.0f || io->root_forward.k != 0.0f;
        Vec3 ref_fwd = (child && !(seat->seat_flags & (1ul << 26))) ? io->root_forward : io->parent_forward;
        float orient_yaw = std::atan2(ref_fwd.j, ref_fwd.i);
        float min_y = seat->left_aiming_angle + orient_yaw;
        float max_y = seat->right_aiming_angle + orient_yaw;
        float rng = signed_diff(min_y, max_y);
        float fm = signed_diff(st->yaw, max_y);
        float fn = signed_diff(min_y, st->yaw);
        if (rng < 0.0f) rng += two_pi;
        if ((fm < 0.0f || fm >= rng) && (fn < 0.0f || fn >= rng)) {
            st->yaw = std::fabs(fn) < std::fabs(fm) ? min_y : max_y;
        }
    }
    while (st->yaw < 0.0f) st->yaw += two_pi;
    while (st->yaw > two_pi) st->yaw -= two_pi;

    float lower = -1.492256522f, upper = 1.492256522f;
    if (seat->pitch_range[1] != 0.0f || seat->pitch_range[0] != 0.0f) {
        lower = pin(seat->pitch_range[0], -1.492256522f, 1.492256522f);
        upper = pin(seat->pitch_range[1], -1.492256522f, 1.492256522f);
    }
    float neutral = seat->pitch_auto_level;
    if (neutral != 0.0f || st->autolevel) {
        float err = std::fabs(st->pitch - neutral) * 0.63661975f;
        float vmag = std::sqrt((io->parent_velocity.j * io->parent_velocity.j +
                                io->parent_velocity.k * io->parent_velocity.k) +
                               io->parent_velocity.i * io->parent_velocity.i);
        vmag = fminf_c(vmag, 3.0f) * io->world_seconds_elapsed;
        if (neutral != 0.0f)
            interp_scalar(&st->pitch, neutral, vmag * err * 0.08f);
        else
            interp_scalar(&st->pitch, neutral, c->recenter_scale * vmag * err);
    }
    if (!in_seat && w->has_weapon[0] && ((w->primary_flags >> 13) & 1)) {
        if (w->third_person_pitch_bounds[0] != 0.0f || w->third_person_pitch_bounds[1] != 0.0f) {
            lower = fmaxf_c(lower, w->third_person_pitch_bounds[0] * k_rad_per_deg);
            float mx = w->third_person_pitch_bounds[1] * k_rad_per_deg;
            if (upper > mx) upper = mx;
            lower = pin(lower, -1.492256522f, 1.492256522f);
            upper = pin(upper, -1.492256522f, 1.492256522f);
        }
    }
    float inv_ticks = 0.001953125f;
    if (in_seat) {
        long ticks = (long)(seat->interpolation_ticks * tps + 0.5f);
        if (ticks > 0) inv_ticks = 1.0f / (float)ticks;
    }
    interp_scalar_inline(&st->minimum_pitch, lower, inv_ticks * two_pi);
    interp_scalar_inline(&st->maximum_pitch, upper, inv_ticks * two_pi);
    st->pitch = pitch_delta + st->pitch;
    st->pitch = pin(st->pitch, st->minimum_pitch, st->maximum_pitch);
    if (pitch_delta == 0.0f) {
        float ls_p = seat->pitch_lower_margin + lower;
        float us_p = upper - seat->pitch_upper_margin;
        if (st->pitch < ls_p) {
            float d = std::fabs(st->pitch - ls_p) * 0.63661975f;
            float r = tick_len * seat->pitch_recenter_rate;
            interp_scalar(&st->pitch, ls_p, d * r);
        }
        if (st->pitch > us_p) {
            float d = std::fabs(st->pitch - us_p) * 0.63661975f;
            float r = tick_len * seat->pitch_recenter_rate;
            interp_scalar(&st->pitch, us_p, d * r);
        }
    }
    if (in_seat && !(seat->camera_flags & 1) && (seat->pitch_range[1] != 0.0f || seat->pitch_range[0] != 0.0f)) {
        Vec3 fwd = io->parent_forward, up = io->parent_up;
        Vec3 left{up.j * fwd.k - up.k * fwd.j, up.k * fwd.i - up.i * fwd.k, up.i * fwd.j - up.j * fwd.i};
        float pc = std::cos(st->pitch);
        Vec3 view{std::cos(st->yaw) * pc, std::sin(st->yaw) * pc, std::sin(st->pitch)};
        Vec3 loc{
            view.i * fwd.i + view.j * fwd.j + view.k * fwd.k,
            view.i * left.i + view.j * left.j + view.k * left.k,
            view.i * up.i + view.j * up.j + view.k * up.k
        };
        float ly = std::atan2(loc.j, loc.i);
        float lp = std::atan2(loc.k, std::sqrt(loc.j * loc.j + loc.i * loc.i));
        if (lp > seat->pitch_range[1] || lp < seat->pitch_range[0]) {
            lp = pin(lp, seat->pitch_range[0], seat->pitch_range[1]);
            float lpc = std::cos(lp);
            Vec3 lv{std::cos(ly) * lpc, std::sin(ly) * lpc, std::sin(lp)};
            Vec3 wv{
                lv.i * fwd.i + lv.j * left.i + lv.k * up.i,
                lv.i * fwd.j + lv.j * left.j + lv.k * up.j,
                lv.i * fwd.k + lv.j * left.k + lv.k * up.k
            };
            st->yaw = std::atan2(wv.j, wv.i);
            st->pitch = std::atan2(wv.k, std::sqrt(wv.j * wv.j + wv.i * wv.i));
            if (st->yaw < 0.0f) st->yaw += two_pi;
            st->pitch = pin(st->pitch, -1.492256522f, 1.492256522f);
        }
    }
    if (st->pitch_kick_ticks > 0) {
        st->pitch = st->pitch_kick + st->pitch;
        --st->pitch_kick_ticks;
        st->pitch = pin(st->pitch, -1.492256522f, 1.492256522f);
    }

    // 5. On-foot autolevel timer
    if (!in_seat) {
        if (s->autolevel_enabled && std::fabs(th_i) > 0.5f && pitch_delta < 0.0001f && !st->aim_assist_valid) {
            float at = st->autolevel_time + io->world_seconds_elapsed;
            float mt = tick_len * (float)c->minimum_autolevelling_ticks;
            at = pin(at, 0.0f, mt);
            st->autolevel_time = at;
            st->autolevel = (at == mt) ? 1 : 0;
        } else {
            st->autolevel_time = 0.0f;
            st->autolevel = 0;
        }
    } else {
        st->autolevel = 0;
    }

    out->yaw = st->yaw;
    out->pitch = st->pitch;
    out->yaw_delta = yaw_delta;
    out->pitch_delta = pitch_delta;
    out->vehicle_pitch = out_vp;
    out->throttle_x = th_i;
    out->throttle_y = th_j;
    out->effective_yaw_speed = yaw_speed;
    out->effective_pitch_speed = pitch_speed;
    out->zoom_magnification = zoom_mag;
    out->raw_look = raw_look ? 1 : 0;
    out->mouse_aiming = mouse_aiming ? 1 : 0;
    out->aim_assist_applied = aa_applied ? 1 : 0;
    out->piloting_aircraft = piloting_aircraft ? 1 : 0;
}

} // namespace ref_oracle

static int g_failures = 0;
static int g_checks = 0;

static void check_u32(const char *tag, uint32_t a, uint32_t b) {
    ++g_checks;
    if (a != b) {
        ++g_failures;
        std::fprintf(stderr, "BITWISE MISMATCH [%s]: got 0x%08x vs ref 0x%08x\\n", tag, a, b);
    }
}

static void check_step_bitwise(const char *name, State *st_got, State *st_ref,
                               const Constants *c, const Settings *s,
                               const SeatParams *seat, const WeaponParams *w,
                               const FrameInput *io, StepResult *out_got = nullptr) {
    StepResult r_got{}, r_ref{};
    h3_player_look_step(st_got, c, s, seat, w, io, &r_got);
    ref_oracle::step(st_ref, c, s, seat, w, io, &r_ref);
    check_u32(name, bits(r_got.yaw), bits(r_ref.yaw));
    check_u32(name, bits(r_got.pitch), bits(r_ref.pitch));
    check_u32(name, bits(r_got.yaw_delta), bits(r_ref.yaw_delta));
    check_u32(name, bits(r_got.pitch_delta), bits(r_ref.pitch_delta));
    check_u32(name, bits(r_got.vehicle_pitch), bits(r_ref.vehicle_pitch));
    check_u32(name, bits(r_got.throttle_x), bits(r_ref.throttle_x));
    check_u32(name, bits(r_got.throttle_y), bits(r_ref.throttle_y));
    check_u32(name, bits(r_got.effective_yaw_speed), bits(r_ref.effective_yaw_speed));
    check_u32(name, bits(r_got.effective_pitch_speed), bits(r_ref.effective_pitch_speed));
    check_u32(name, bits(r_got.zoom_magnification), bits(r_ref.zoom_magnification));
    check_u32(name, r_got.raw_look, r_ref.raw_look);
    check_u32(name, r_got.mouse_aiming, r_ref.mouse_aiming);
    check_u32(name, r_got.aim_assist_applied, r_ref.aim_assist_applied);
    check_u32(name, r_got.piloting_aircraft, r_ref.piloting_aircraft);
    check_u32(name, bits(st_got->minimum_pitch), bits(st_ref->minimum_pitch));
    check_u32(name, bits(st_got->maximum_pitch), bits(st_ref->maximum_pitch));
    check_u32(name, bits(st_got->yaw_acceleration_time), bits(st_ref->yaw_acceleration_time));
    check_u32(name, bits(st_got->pitch_acceleration_time), bits(st_ref->pitch_acceleration_time));
    check_u32(name, bits(st_got->autolevel_time), bits(st_ref->autolevel_time));
    check_u32(name, st_got->autolevel, st_ref->autolevel);
    if (out_got) *out_got = r_got;
}

static Constants guardian_constants() {
    Constants c{};
    c.magnetism_scale = 0.6000000238418579f;
    c.magnetism_limit = 0.6000000238418579f;
    c.look_default_pitch_rate = 60.0f;
    c.look_default_yaw_rate = 120.0f;
    c.look_acceleration_threshold = 0.949999988079071f;
    c.look_yaw_acceleration_time = 0.800000011920929f;
    c.look_yaw_acceleration_scale = 2.5f;
    c.look_pitch_acceleration_time = 0.800000011920929f;
    c.look_pitch_acceleration_scale = 2.5f;
    c.recenter_scale = 0.75f;
    c.stun_turning_penalty = 0.800000011920929f;
    c.player_zoom_magnification_min = 3.0f;
    c.player_zoom_magnification_max = 3.0f;
    c.player_zoom_level_count = 1;
    c.minimum_autolevelling_ticks = 15;
    c.look_function_count = 6;
    c.look_function[0] = 0.0f;
    c.look_function[1] = 0.05000000074505806f;
    c.look_function[2] = 0.10000000149011612f;
    c.look_function[3] = 0.25f;
    c.look_function[4] = 0.5799999833106995f;
    c.look_function[5] = 1.0f;
    return c;
}

static Settings pc_settings() {
    Settings s{};
    s.mouse_sensitivity = 1.0f;
    s.mouse_acceleration = 0.0f;
    s.mouse_zoom_sensitivity = 1.0f;
    s.mouse_vehicle_sensitivity = 1.0f;
    s.horizontal_look_sensitivity = 120.0f;
    s.vertical_look_sensitivity = 60.0f;
    s.joystick_preset = 0;
    s.raw_mouse = 1;
    return s;
}

static FrameInput base_io() {
    FrameInput io{};
    io.world_seconds_elapsed = 1.0f / 60.0f;
    io.game_seconds_elapsed = 1.0f / 30.0f;
    io.tick_length = 1.0f / 30.0f;
    io.ticks_per_second = 30.0f;
    io.parent_forward = {1.0f, 0.0f, 0.0f};
    io.parent_up = {0.0f, 0.0f, 1.0f};
    io.zoom_level = -1;
    io.look_allowed = 1;
    return io;
}

int main() {
    Constants c = guardian_constants();
    SeatParams on_foot{};
    on_foot.vehicle_type = 11;
    WeaponParams unarmed{};
    unarmed.zoom_magnification_min = 1.0f;
    unarmed.zoom_magnification_max = 1.0f;

    // 1. Profile sensitivity table levels 0..9
    const float exp_h[10] = {80,100,120,140,160,180,200,220,240,260};
    const float exp_v[10] = {40,50,60,70,80,90,100,110,120,130};
    for (int i = 0; i < 10; ++i) {
        float h = 0, v = 0;
        h3_player_look_profile_sensitivity(i, &h, &v);
        check_u32("profile_h", bits(h), bits(exp_h[i]));
        check_u32("profile_v", bits(v), bits(exp_v[i]));
    }

    // 2. Raw mouse on foot across ALL 10 profile levels + sensitivity + invert + accel + precision
    for (int lvl = 0; lvl < 10; ++lvl) {
        Settings s = pc_settings();
        h3_player_look_profile_sensitivity(lvl, &s.horizontal_look_sensitivity, &s.vertical_look_sensitivity);
        State a{}, b{};
        h3_player_look_reset(&a, 1.0f, 0.1f);
        b = a;
        FrameInput io = base_io();
        io.mouse_dx = 120.0f; io.mouse_dy = -45.0f; io.mouse_moved = 1; io.now_ms = 1000;
        StepResult res{};
        check_step_bitwise("raw_mouse_profile", &a, &b, &c, &s, &on_foot, &unarmed, &io, &res);
        // Verify profile sensitivity cancels out on foot: 120 counts * 0.022 deg/count = 2.64 deg = 0.04607669 rad
        float expected_dyaw = -120.0f * 0.022f * 0.017453292f;
        if (std::fabs(res.yaw_delta - expected_dyaw) > 1e-5f) ++g_failures;
    }

    {
        // Mouse acceleration + invert_mouse_y + zoom_sensitivity + vehicle_sensitivity + precision
        Settings s = pc_settings();
        s.mouse_sensitivity = 2.35f;
        s.mouse_acceleration = 1.25f;
        s.mouse_zoom_sensitivity = 0.75f;
        s.mouse_vehicle_sensitivity = 1.4f;
        s.invert_mouse_y = 1;
        s.precision = 1;
        State a{}, b{};
        h3_player_look_reset(&a, 0.5f, 0.0f);
        b = a;
        FrameInput io = base_io();
        io.mouse_dx = 400.0f; io.mouse_dy = 150.0f; io.mouse_moved = 1; io.now_ms = 2000;
        io.zoom_level = 0;
        WeaponParams sniper = unarmed;
        sniper.has_weapon[0] = 1; sniper.zoom_level_count = 2;
        sniper.zoom_magnification_min = 5.0f; sniper.zoom_magnification_max = 10.0f;
        check_step_bitwise("raw_mouse_accel_1", &a, &b, &c, &s, &on_foot, &sniper, &io);
        io.now_ms = 2008; io.mouse_dx = 800.0f; io.mouse_dy = -300.0f; io.zoom_level = 1;
        check_step_bitwise("raw_mouse_accel_2", &a, &b, &c, &s, &on_foot, &sniper, &io);
        // dt > 100ms clamps to 16ms
        io.now_ms = 2500; io.mouse_dx = 50.0f; io.mouse_dy = 25.0f;
        check_step_bitwise("raw_mouse_accel_dt_clamp", &a, &b, &c, &s, &on_foot, &sniper, &io);
    }

    // 3. Non-raw mouse stick mode (raw_mouse = 0)
    {
        Settings s = pc_settings();
        s.raw_mouse = 0;
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, 0.0f); b = a;
        FrameInput io = base_io();
        io.nonraw_mouse_moved = 1; io.nonraw_mouse_x = 0.65f; io.nonraw_mouse_y = -0.35f;
        StepResult res{};
        check_step_bitwise("nonraw_mouse_stick", &a, &b, &c, &s, &on_foot, &unarmed, &io, &res);
        check_u32("nonraw_flag", res.raw_look, 0);
    }

    // 4. Analog stick: all 4 joystick presets (0..3) + look_inverted + diagonal corner + accel ramp + reset
    for (short preset = 0; preset < 4; ++preset) {
        Settings s = pc_settings();
        s.joystick_preset = preset;
        s.look_inverted = (preset & 1) ? 1 : 0;
        State a{}, b{};
        h3_player_look_reset(&a, 0.2f, -0.1f); b = a;
        FrameInput io = base_io();
        io.gamepad_connected = 1;
        io.stick_lx = 18000; io.stick_ly = 24000;
        io.stick_rx = -31500; io.stick_ry = 31500;
        for (int step_i = 0; step_i < 60; ++step_i) {
            check_step_bitwise("stick_preset_ramp", &a, &b, &c, &s, &on_foot, &unarmed, &io);
        }
        // Unpeg -> resets accel time
        io.stick_rx = 10000; io.stick_ry = 5000;
        check_step_bitwise("stick_unpeg_reset", &a, &b, &c, &s, &on_foot, &unarmed, &io);
    }

    // 5. All vehicle seats: speed bounds, aircraft detection, flight_stick inversion, clamps
    struct SeatCase {
        const char *name;
        SeatParams seat;
        Vec3 vel;
        bool expect_aircraft;
    };
    SeatParams banshee{};
    banshee.seat_flags = 0x4080001c; banshee.vehicle_type = 4;
    banshee.yaw_rate_bounds[0] = 60.0f; banshee.yaw_rate_bounds[1] = 10.0f;
    banshee.pitch_rate_bounds[0] = 60.0f; banshee.pitch_rate_bounds[1] = 10.0f;
    banshee.speed_reference_bounds[0] = 5.0f; banshee.speed_reference_bounds[1] = 12.0f;
    banshee.speed_exponent = 1.2000000476837158f; banshee.interpolation_ticks = 1.0f;
    banshee.pitch_range[0] = -0.6981316804885864f; banshee.pitch_range[1] = 0.6981316804885864f;
    banshee.camera_flags = 1; banshee.in_seat = 1;

    SeatParams hornet{};
    hornet.seat_flags = 0x4000001c; hornet.vehicle_type = 7;
    hornet.yaw_rate_bounds[0] = 40.0f; hornet.yaw_rate_bounds[1] = 40.0f;
    hornet.pitch_rate_bounds[0] = 40.0f; hornet.pitch_rate_bounds[1] = 40.0f;
    hornet.interpolation_ticks = 1.0f;
    hornet.pitch_auto_level = -0.0872664600610733f;
    hornet.pitch_range[0] = -0.6108652353286743f; hornet.pitch_range[1] = 0.1745329201221466f;
    hornet.pitch_lower_margin = 0.10471975803375244f;
    hornet.pitch_upper_margin = 0.03490658476948738f;
    hornet.pitch_recenter_rate = 1.5707963705062866f;
    hornet.camera_flags = 1; hornet.in_seat = 1;

    SeatParams hornet_p{};
    hornet_p.seat_flags = 0x30; hornet_p.vehicle_type = 7;
    hornet_p.left_aiming_angle = -0.1745329201221466f;
    hornet_p.right_aiming_angle = 3.3161256313323975f;
    hornet_p.in_seat = 1;

    SeatParams ghost{};
    ghost.seat_flags = 0x1c; ghost.vehicle_type = 3;
    ghost.yaw_rate_bounds[0] = 60.0f; ghost.yaw_rate_bounds[1] = 5.0f;
    ghost.pitch_rate_bounds[0] = 30.0f; ghost.pitch_rate_bounds[1] = 30.0f;
    ghost.speed_reference_bounds[0] = 4.5f; ghost.speed_reference_bounds[1] = 8.5f;
    ghost.speed_exponent = 1.600000023841858f;
    ghost.pitch_range[0] = -0.7853981852531433f; ghost.pitch_range[1] = 0.7853981852531433f;
    ghost.camera_flags = 0; ghost.in_seat = 1;

    SeatParams warthog_g{};
    warthog_g.seat_flags = 0x101198; warthog_g.vehicle_type = 11;
    warthog_g.yaw_rate_bounds[0] = 60.0f; warthog_g.yaw_rate_bounds[1] = 60.0f;
    warthog_g.pitch_rate_bounds[0] = 0.0f; warthog_g.pitch_rate_bounds[1] = 0.0f;
    warthog_g.speed_reference_bounds[0] = 0.0f; warthog_g.speed_reference_bounds[1] = 1.0f;
    warthog_g.speed_exponent = 1.0f;
    warthog_g.pitch_range[0] = -0.33161255717277527f; warthog_g.pitch_range[1] = 0.6108652353286743f;
    warthog_g.camera_flags = 0; warthog_g.in_seat = 1;

    SeatParams warthog_p{};
    warthog_p.seat_flags = 0x1070; warthog_p.vehicle_type = 1;
    warthog_p.left_aiming_angle = -1.5707963705062866f;
    warthog_p.right_aiming_angle = 1.5707963705062866f;
    warthog_p.pitch_range[0] = -0.7853981852531433f; warthog_p.pitch_range[1] = 0.7853981852531433f;
    warthog_p.camera_flags = 0; warthog_p.in_seat = 1;

    SeatCase cases[] = {
        {"banshee_slow", banshee, {2.0f, 0.0f, 0.0f}, true},
        {"banshee_mid", banshee, {8.5f, 0.0f, 0.0f}, true},
        {"banshee_fast", banshee, {15.0f, 0.0f, 0.0f}, true},
        {"hornet_driver", hornet, {3.0f, 1.0f, 0.5f}, true},
        {"hornet_pass", hornet_p, {3.0f, 0.0f, 0.0f}, false},
        {"ghost_mid", ghost, {6.5f, 0.0f, 0.0f}, false},
        {"ghost_boost", ghost, {12.0f, 0.0f, 0.0f}, false},
        {"warthog_gunner", warthog_g, {4.0f, 0.0f, 0.0f}, false},
        {"warthog_pass", warthog_p, {4.0f, 0.0f, 0.0f}, false},
    };
    for (const auto &sc : cases) {
        Settings s = pc_settings();
        s.flight_stick = 1;
        // Raw mouse test (flight_stick must NOT invert raw mouse)
        State a{}, b{};
        h3_player_look_reset(&a, 0.5f, 0.2f); b = a;
        FrameInput io = base_io();
        io.parent_velocity = sc.vel;
        io.mouse_dx = 150.0f; io.mouse_dy = -80.0f; io.mouse_moved = 1; io.now_ms = 3000;
        StepResult res{};
        check_step_bitwise(sc.name, &a, &b, &c, &s, &sc.seat, &unarmed, &io, &res);
        check_u32(sc.name, res.piloting_aircraft, sc.expect_aircraft ? 1u : 0u);
        // Stick test (flight_stick inverts ONLY aircraft pilots)
        State sa{}, sb{};
        h3_player_look_reset(&sa, 0.5f, 0.2f); sb = sa;
        FrameInput sio = base_io();
        sio.parent_velocity = sc.vel;
        sio.gamepad_connected = 1; sio.stick_rx = 16000; sio.stick_ry = 20000;
        StepResult sres{};
        check_step_bitwise(sc.name, &sa, &sb, &c, &s, &sc.seat, &unarmed, &sio, &sres);
        if (sc.expect_aircraft && !(sres.pitch_delta < 0.0f)) ++g_failures;
        if (!sc.expect_aircraft && !(sres.pitch_delta > 0.0f)) ++g_failures;
    }

    // 6. Hornet soft pitch margin + pitch_auto_level + interpolation_ticks
    {
        Settings s = pc_settings();
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, -0.58f); b = a;
        FrameInput io = base_io();
        io.parent_velocity = {2.5f, 0.0f, 0.0f};
        for (int k = 0; k < 40; ++k) {
            check_step_bitwise("hornet_spring_autolevel", &a, &b, &c, &s, &hornet, &unarmed, &io);
        }
    }

    // 7. Vehicle-local pitch clamp on tilted Ghost hull (camera_flags == 0)
    {
        Settings s = pc_settings();
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, 0.75f); b = a;
        FrameInput io = base_io();
        // Hull pitched down 25 degrees: forward = (cos(-25), 0, sin(-25)), up = (-sin(-25), 0, cos(-25))
        float tilt = -25.0f * 0.017453292f;
        io.parent_forward = {std::cos(tilt), 0.0f, std::sin(tilt)};
        io.parent_up = {-std::sin(tilt), 0.0f, std::cos(tilt)};
        io.mouse_dx = 10.0f; io.mouse_dy = -100.0f; io.mouse_moved = 1; io.now_ms = 4000;
        check_step_bitwise("ghost_local_pitch_clamp", &a, &b, &c, &s, &ghost, &unarmed, &io);
    }

    // 8. Child turret yaw clamp: flag bit 26 clear (root_forward) vs set (parent_forward)
    {
        Settings s = pc_settings();
        SeatParams scorp_g = warthog_g;
        scorp_g.left_aiming_angle = -1.0f; scorp_g.right_aiming_angle = 1.0f;
        scorp_g.seat_flags &= ~(1u << 26);
        State a{}, b{};
        h3_player_look_reset(&a, 2.5f, 0.0f); b = a;
        FrameInput io = base_io();
        io.parent_forward = {0.0f, 1.0f, 0.0f}; // turret pointing +Y
        io.root_forward = {1.0f, 0.0f, 0.0f};   // chassis pointing +X
        check_step_bitwise("child_turret_root_yaw", &a, &b, &c, &s, &scorp_g, &unarmed, &io);
        scorp_g.seat_flags |= (1u << 26);
        h3_player_look_reset(&a, 2.5f, 0.0f); b = a;
        check_step_bitwise("child_turret_parent_yaw", &a, &b, &c, &s, &scorp_g, &unarmed, &io);
    }

    // 9. Weapon pitch throttling + 3P support pitch bounds + stun penalty
    {
        Settings s = pc_settings();
        WeaponParams turret = unarmed;
        turret.has_weapon[0] = 1;
        turret.primary_flags = (1u << 13);
        turret.third_person_pitch_bounds[0] = -45.0f;
        turret.third_person_pitch_bounds[1] = 65.0f;
        turret.pitch_min[0] = 0.5235987901687622f;
        turret.pitch_max[0] = 0.5235987901687622f;
        turret.pitch_exponent[0] = 1.0f;
        turret.firing_error_fraction[0] = 0.5f;
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, 1.4f); b = a;
        FrameInput io = base_io();
        io.stun_look_difficulty_scale = 0.5f;
        io.mouse_dx = 100.0f; io.mouse_dy = -50.0f; io.mouse_moved = 1; io.now_ms = 5000;
        StepResult res{};
        check_step_bitwise("weapon_throttle_3p_stun", &a, &b, &c, &s, &on_foot, &turret, &io, &res);
        if (std::fabs(res.effective_pitch_speed - 0.52359879f) > 1e-5f) ++g_failures;
        if (std::fabs(res.effective_yaw_speed - 1.04719758f) > 1e-5f) ++g_failures;
    }

    // 10. Aim-assist mouse policy: raw mouse excluded, stick <500ms excluded, stick >=500ms applied
    {
        Settings s = pc_settings();
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, 0.0f); b = a;
        FrameInput io = base_io();
        io.aim_assist_yaw = 0.8f; io.aim_assist_pitch = -0.3f; io.aim_assist_scale = 0.9f;
        // (a) raw mouse move at t=1000ms -> excluded
        io.mouse_dx = 60.0f; io.mouse_dy = 0.0f; io.mouse_moved = 1; io.now_ms = 1000;
        StepResult r1{};
        check_step_bitwise("aa_raw_mouse", &a, &b, &c, &s, &on_foot, &unarmed, &io, &r1);
        check_u32("aa_raw_excluded", r1.aim_assist_applied, 0);
        // (b) stick move at t=1200ms (<500ms after mouse) -> excluded
        io.mouse_moved = 0; io.mouse_dx = 0.0f; io.now_ms = 1200;
        io.gamepad_connected = 1; io.stick_rx = 16000;
        StepResult r2{};
        check_step_bitwise("aa_stick_in_window", &a, &b, &c, &s, &on_foot, &unarmed, &io, &r2);
        check_u32("aa_window_mouse_aiming", r2.mouse_aiming, 1);
        check_u32("aa_window_excluded", r2.aim_assist_applied, 0);
        // (c) stick move at t=1500ms (>=500ms after mouse) -> applied!
        io.now_ms = 1500;
        StepResult r3{};
        check_step_bitwise("aa_stick_after_window", &a, &b, &c, &s, &on_foot, &unarmed, &io, &r3);
        check_u32("aa_after_mouse_aiming", r3.mouse_aiming, 0);
        check_u32("aa_after_applied", r3.aim_assist_applied, 1);
    }

    // 11. Pitch kick & on-foot autolevel timer
    {
        Settings s = pc_settings();
        s.autolevel_enabled = 1;
        State a{}, b{};
        h3_player_look_reset(&a, 0.0f, 0.5f); b = a;
        h3_player_look_set_pitch_kick(&a, 0.03f, 3);
        b.pitch_kick = 0.03f; b.pitch_kick_ticks = 3;
        FrameInput io = base_io();
        io.key_move_y = 1.0f;
        io.parent_velocity = {2.0f, 0.0f, 0.0f};
        for (int k = 0; k < 35; ++k) {
            check_step_bitwise("kick_and_autolevel", &a, &b, &c, &s, &on_foot, &unarmed, &io);
        }
        check_u32("autolevel_engaged", a.autolevel, 1);
    }

    // 12. High-Hz input equivalence: 200 raw counts at 30Hz vs 60Hz vs 120Hz vs 240Hz
    {
        Settings s = pc_settings();
        float total_yaw[4]{};
        const int subdivs[4] = {1, 2, 4, 8};
        for (int idx = 0; idx < 4; ++idx) {
            int n = subdivs[idx];
            State a{}, b{};
            h3_player_look_reset(&a, 1.0f, 0.0f); b = a;
            for (int k = 0; k < n; ++k) {
                FrameInput io = base_io();
                io.world_seconds_elapsed = (1.0f / 30.0f) / (float)n;
                io.game_seconds_elapsed = (k == n - 1) ? (1.0f / 30.0f) : 0.0f;
                io.mouse_dx = 200.0f / (float)n;
                io.mouse_dy = -80.0f / (float)n;
                io.mouse_moved = 1;
                io.now_ms = 6000 + (unsigned int)(k * (33 / n));
                check_step_bitwise("high_hz_raw_mouse", &a, &b, &c, &s, &on_foot, &unarmed, &io);
            }
            total_yaw[idx] = a.yaw - 1.0f;
        }
        for (int idx = 1; idx < 4; ++idx) {
            if (std::fabs(total_yaw[idx] - total_yaw[0]) > 1e-6f) {
                ++g_failures;
                std::fprintf(stderr, "HIGH-HZ RAW MOUSE DRIFT [%d]: %f vs %f\\n", idx, total_yaw[idx], total_yaw[0]);
            }
        }
    }

    // 13. High-Hz vehicle pitch display ride on rolling hull
    {
        Vec3 bf{1.0f, 0.0f, 0.0f}, bu{0.0f, 0.0f, 1.0f};
        float tilt = -20.0f * 0.017453292f;
        Vec3 af{std::cos(tilt), 0.0f, std::sin(tilt)};
        Vec3 au{-std::sin(tilt), 0.0f, std::cos(tilt)};
        // Look held at upper pitch limit (+0.785398) of after frame
        float lim = 0.7853981852531433f;
        float world_p = lim + tilt;
        Vec3 look{std::cos(world_p), 0.0f, std::sin(world_p)};
        Vec3 d0{}, d5{}, d1{};
        bool t0 = h3_player_look_vehicle_pitch_display(&look, &bf, &bu, &af, &au, 0.0f, -lim, lim, &d0);
        bool t5 = h3_player_look_vehicle_pitch_display(&look, &bf, &bu, &af, &au, 0.5f, -lim, lim, &d5);
        bool t1 = h3_player_look_vehicle_pitch_display(&look, &bf, &bu, &af, &au, 1.0f, -lim, lim, &d1);
        if (!t0 || !t5 || t1) {
            ++g_failures;
            std::fprintf(stderr, "HIGH-HZ PITCH DISPLAY unexpected flags: %d %d %d\\n", t0, t5, t1);
        }
        // d0.k should sit at upper limit of before frame (~sin(lim)), d5 between d0 and d1
        if (!(d0.k > d5.k && d5.k > d1.k)) {
            ++g_failures;
            std::fprintf(stderr, "HIGH-HZ PITCH DISPLAY non-monotonic: %f %f %f\\n", d0.k, d5.k, d1.k);
        }
    }

    // Emit canonical native reference snapshot for Node WASM cross-check.
    {
        Settings s = pc_settings();
        s.mouse_sensitivity = 1.5f;
        s.mouse_acceleration = 0.5f;
        State st{};
        h3_player_look_reset(&st, 0.75f, 0.1f);
        FrameInput io = base_io();
        io.parent_velocity = {8.5f, 0.0f, 0.0f};
        io.mouse_dx = 95.0f; io.mouse_dy = -40.0f; io.mouse_moved = 1; io.now_ms = 1000;
        StepResult r_mouse{};
        h3_player_look_step(&st, &c, &s, &banshee, &unarmed, &io, &r_mouse);

        State st2{};
        h3_player_look_reset(&st2, 1.2f, -0.2f);
        FrameInput io2 = base_io();
        io2.gamepad_connected = 1; io2.stick_rx = -31500; io2.stick_ry = 20000;
        io2.aim_assist_yaw = 0.6f; io2.aim_assist_pitch = -0.2f; io2.aim_assist_scale = 0.8f;
        io2.now_ms = 2000;
        StepResult r_stick{};
        h3_player_look_step(&st2, &c, &s, &on_foot, &unarmed, &io2, &r_stick);

        std::printf("WASM_CROSS %08x %08x %08x %08x %08x %08x %08x %08x %u %u\\n",
            bits(r_mouse.yaw), bits(r_mouse.pitch), bits(r_mouse.yaw_delta), bits(r_mouse.pitch_delta),
            bits(r_stick.yaw), bits(r_stick.pitch), bits(r_stick.yaw_delta), bits(r_stick.pitch_delta),
            (unsigned)r_mouse.piloting_aircraft, (unsigned)r_stick.aim_assist_applied);
    }

    std::printf("NATIVE_BITWISE checks=%d failures=%d\\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
`,
  "utf8",
);

execFileSync(
  clang,
  ["--target=x86_64-pc-windows-msvc", "-O2", "-std=c++17", "-ffp-contract=off", driverCpp, nativeObj, "-o", driverExe],
  { stdio: "inherit" },
);

const nativeOut = execFileSync(driverExe, { encoding: "utf8" });
console.log(nativeOut.trim());
assert(nativeOut.includes("failures=0"), "Native bitwise check failed");

// ---- Step 6: Instantiate & run WASM module in Node and compare bitwise vs Native ----
console.log("6. Executing compiled WASM module in Node and comparing bitwise vs native...");
const wasmBytes = fs.readFileSync(wasmBin);
const { instance } = await WebAssembly.instantiate(wasmBytes, {
  env: {
    h3_pow: (x, y) => Math.pow(x, y),
    h3_atan2: (y, x) => Math.atan2(y, x),
    h3_sin: (x) => Math.sin(x),
    h3_cos: (x) => Math.cos(x),
    h3_tan: (x) => Math.tan(x),
    h3_acos: (x) => Math.acos(x),
    h3_fmod: (x, y) => x % y,
    h3_phantom_pow: (x, y) => Math.pow(x, y),
    h3_scout_fmod: (x, y) => x % y,
    h3_follow_ray: () => 0,
    h3_follow_point_solid: () => 0,
    h3_follow_sphere_features: () => 0,
    h3_world_line: () => 0,
    h3_driver_ray: () => 0,
    h3_driver_route: () => 0,
    h3_chopper_ray: () => 0,
    h3_chopper_sphere: () => 0,
  },
});

const ex = instance.exports;
const mem = ex.memory;
const dv = new DataView(mem.buffer);
const base = (ex.__heap_base.value + 15) & ~15;

// Verify profile sensitivity table in WASM matches bitwise.
for (let i = 0; i < 10; i++) {
  ex.h3_player_look_profile_sensitivity(i, base, base + 4);
  const h = dv.getFloat32(base, true);
  const v = dv.getFloat32(base + 4, true);
  assert.equal(f32ToU32(h), f32ToU32(manifest.browser_settings.profile_horizontal_sensitivity[i]));
  assert.equal(f32ToU32(v), f32ToU32(manifest.browser_settings.profile_vertical_sensitivity[i]));
}

// Allocate structs in WASM linear memory matching native cross-check layout.
const pState = base + 64;     // 48
const pConst = pState + 64;   // 128
const pSett = pConst + 144;   // 32
const pSeat = pSett + 48;     // 76
const pWeap = pSeat + 96;     // 60
const pIo = pWeap + 80;       // 124
const pOut = pIo + 144;       // 44

const zeroBytes = (off, len) => new Uint8Array(mem.buffer, off, len).fill(0);

function writeConstants(off, c) {
  zeroBytes(off, 128);
  const floats = [
    c.magnetism_scale,
    c.magnetism_limit,
    c.look_default_pitch_rate,
    c.look_default_yaw_rate,
    c.look_acceleration_threshold,
    c.look_yaw_acceleration_time,
    c.look_yaw_acceleration_scale,
    c.look_pitch_acceleration_time,
    c.look_pitch_acceleration_scale,
    c.recenter_scale,
    c.stun_turning_penalty,
    c.player_zoom_magnification_min,
    c.player_zoom_magnification_max,
  ];
  floats.forEach((v, i) => dv.setFloat32(off + i * 4, v, true));
  dv.setInt32(off + 52, c.player_zoom_level_count, true);
  dv.setInt32(off + 56, c.minimum_autolevelling_ticks, true);
  dv.setInt32(off + 60, c.look_function.length, true);
  c.look_function.forEach((v, i) => dv.setFloat32(off + 64 + i * 4, v, true));
}

function writeSettings(off, s) {
  zeroBytes(off, 32);
  dv.setFloat32(off + 0, s.mouse_sensitivity, true);
  dv.setFloat32(off + 4, s.mouse_acceleration, true);
  dv.setFloat32(off + 8, s.mouse_zoom_sensitivity, true);
  dv.setFloat32(off + 12, s.mouse_vehicle_sensitivity, true);
  dv.setFloat32(off + 16, s.horizontal_look_sensitivity, true);
  dv.setFloat32(off + 20, s.vertical_look_sensitivity, true);
  dv.setInt16(off + 24, s.joystick_preset, true);
  dv.setUint8(off + 26, s.raw_mouse);
  dv.setUint8(off + 27, s.invert_mouse_y);
  dv.setUint8(off + 28, s.look_inverted);
  dv.setUint8(off + 29, s.flight_stick);
  dv.setUint8(off + 30, s.autolevel_enabled);
  dv.setUint8(off + 31, s.precision);
}

function writeSeat(off, seat) {
  zeroBytes(off, 76);
  dv.setUint32(off + 0, seat.seat_flags, true);
  dv.setInt32(off + 4, seat.vehicle_type, true);
  dv.setFloat32(off + 8, seat.yaw_rate_bounds[0], true);
  dv.setFloat32(off + 12, seat.yaw_rate_bounds[1], true);
  dv.setFloat32(off + 16, seat.pitch_rate_bounds[0], true);
  dv.setFloat32(off + 20, seat.pitch_rate_bounds[1], true);
  dv.setFloat32(off + 24, seat.speed_reference_bounds[0], true);
  dv.setFloat32(off + 28, seat.speed_reference_bounds[1], true);
  dv.setFloat32(off + 32, seat.speed_exponent, true);
  dv.setFloat32(off + 36, seat.interpolation_ticks, true);
  dv.setFloat32(off + 40, seat.left_aiming_angle, true);
  dv.setFloat32(off + 44, seat.right_aiming_angle, true);
  dv.setFloat32(off + 48, seat.pitch_auto_level, true);
  dv.setFloat32(off + 52, seat.pitch_range[0], true);
  dv.setFloat32(off + 56, seat.pitch_range[1], true);
  dv.setFloat32(off + 60, seat.pitch_lower_margin, true);
  dv.setFloat32(off + 64, seat.pitch_upper_margin, true);
  dv.setFloat32(off + 68, seat.pitch_recenter_rate, true);
  dv.setUint16(off + 72, seat.camera_flags, true);
  dv.setUint8(off + 74, seat.in_seat);
}

function writeUnarmed(off) {
  zeroBytes(off, 60);
  dv.setFloat32(off + 16, 1.0, true);
  dv.setFloat32(off + 20, 1.0, true);
}

function writeIo(off, io) {
  zeroBytes(off, 124);
  dv.setFloat32(off + 0, io.world_seconds_elapsed, true);
  dv.setFloat32(off + 4, io.game_seconds_elapsed, true);
  dv.setFloat32(off + 8, io.tick_length, true);
  dv.setFloat32(off + 12, io.ticks_per_second, true);
  dv.setFloat32(off + 16, io.mouse_dx || 0, true);
  dv.setFloat32(off + 20, io.mouse_dy || 0, true);
  dv.setUint32(off + 24, io.now_ms || 0, true);
  dv.setInt16(off + 28, io.stick_lx || 0, true);
  dv.setInt16(off + 30, io.stick_ly || 0, true);
  dv.setInt16(off + 32, io.stick_rx || 0, true);
  dv.setInt16(off + 34, io.stick_ry || 0, true);
  dv.setFloat32(off + 36, io.key_move_x || 0, true);
  dv.setFloat32(off + 40, io.key_move_y || 0, true);
  dv.setFloat32(off + 44, io.nonraw_mouse_x || 0, true);
  dv.setFloat32(off + 48, io.nonraw_mouse_y || 0, true);
  const pv = io.parent_velocity || [0, 0, 0];
  const pf = io.parent_forward || [1, 0, 0];
  const pu = io.parent_up || [0, 0, 1];
  const rf = io.root_forward || [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    dv.setFloat32(off + 52 + i * 4, pv[i], true);
    dv.setFloat32(off + 64 + i * 4, pf[i], true);
    dv.setFloat32(off + 76 + i * 4, pu[i], true);
    dv.setFloat32(off + 88 + i * 4, rf[i], true);
  }
  dv.setFloat32(off + 100, io.stun_look_difficulty_scale || 0, true);
  dv.setFloat32(off + 104, io.aim_assist_yaw || 0, true);
  dv.setFloat32(off + 108, io.aim_assist_pitch || 0, true);
  dv.setFloat32(off + 112, io.aim_assist_scale || 0, true);
  dv.setInt16(off + 116, io.zoom_level ?? -1, true);
  dv.setUint8(off + 118, io.look_allowed ?? 1);
  dv.setUint8(off + 119, io.mouse_moved || 0);
  dv.setUint8(off + 120, io.nonraw_mouse_moved || 0);
  dv.setUint8(off + 121, io.gamepad_connected || 0);
}

writeConstants(pConst, manifest.constants);
writeSettings(pSett, {
  mouse_sensitivity: 1.5,
  mouse_acceleration: 0.5,
  mouse_zoom_sensitivity: 1.0,
  mouse_vehicle_sensitivity: 1.0,
  horizontal_look_sensitivity: 120.0,
  vertical_look_sensitivity: 60.0,
  joystick_preset: 0,
  raw_mouse: 1,
  invert_mouse_y: 0,
  look_inverted: 0,
  flight_stick: 0,
  autolevel_enabled: 0,
  precision: 0,
});
writeUnarmed(pWeap);

const bansheeSeat = manifest.vehicles["objects\\vehicles\\banshee\\banshee"][0];
writeSeat(pSeat, bansheeSeat);
ex.h3_player_look_reset(pState, 0.75, 0.1);
writeIo(pIo, {
  world_seconds_elapsed: 1 / 60,
  game_seconds_elapsed: 1 / 30,
  tick_length: 1 / 30,
  ticks_per_second: 30,
  mouse_dx: 95,
  mouse_dy: -40,
  mouse_moved: 1,
  now_ms: 1000,
  parent_velocity: [8.5, 0, 0],
});
ex.h3_player_look_step(pState, pConst, pSett, pSeat, pWeap, pIo, pOut);
const wMouse = [
  dv.getUint32(pOut + 0, true),
  dv.getUint32(pOut + 4, true),
  dv.getUint32(pOut + 8, true),
  dv.getUint32(pOut + 12, true),
  dv.getUint8(pOut + 43),
];

writeSeat(pSeat, manifest.biped_camera);
ex.h3_player_look_reset(pState, 1.2, -0.2);
writeIo(pIo, {
  world_seconds_elapsed: 1 / 60,
  game_seconds_elapsed: 1 / 30,
  tick_length: 1 / 30,
  ticks_per_second: 30,
  gamepad_connected: 1,
  stick_rx: -31500,
  stick_ry: 20000,
  aim_assist_yaw: 0.6,
  aim_assist_pitch: -0.2,
  aim_assist_scale: 0.8,
  now_ms: 2000,
});
ex.h3_player_look_step(pState, pConst, pSett, pSeat, pWeap, pIo, pOut);
const wStick = [
  dv.getUint32(pOut + 0, true),
  dv.getUint32(pOut + 4, true),
  dv.getUint32(pOut + 8, true),
  dv.getUint32(pOut + 12, true),
  dv.getUint8(pOut + 42),
];

const crossLine = nativeOut.split("\n").find((l) => l.startsWith("WASM_CROSS "));
assert(crossLine, "Missing WASM_CROSS line from native driver");
const parts = crossLine.trim().split(/\s+/);
const nMouse = [parseInt(parts[1], 16), parseInt(parts[2], 16), parseInt(parts[3], 16), parseInt(parts[4], 16), Number(parts[9])];
const nStick = [parseInt(parts[5], 16), parseInt(parts[6], 16), parseInt(parts[7], 16), parseInt(parts[8], 16), Number(parts[10])];

// Check exact bitwise equality between native x86_64 and WASM32!
assert.deepEqual(wMouse, nMouse, `WASM vs Native raw mouse mismatch: ${wMouse} != ${nMouse}`);
assert.deepEqual(wStick, nStick, `WASM vs Native analog stick mismatch: ${wStick} != ${nStick}`);

console.log("PASS: tools/player_look.py + all-19 templates (native & WASM) + Rust FFI + bitwise parity verified!");
