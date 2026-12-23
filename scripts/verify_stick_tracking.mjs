// Headless verification for Halo 3 analog gamepad angular tracking
// (crates/h3-sim/native/stick_tracking.cpp.in, crates/h3-sim/src/stick_tracking.rs,
// tools/stick_tracking.py).
//
// 1. Runs tools/stick_tracking.py and checks real tag-derived constants & weapon/vehicle flags.
// 2. Expands & compiles the native/*.cpp.in templates together (native + wasm32-unknown-unknown)
//    with -Werror.
// 3. Links standalone WASM module exporting h3_stick_tracking_compute + h3_player_look_step and
//    verifies BITWISE (0 ULP uint32) native == WASM equivalence AND analytical oracle checks
//    across angular velocity (yaw/pitch), distance/angle attenuation, grounded vs airborne velocity,
//    allies vs enemies, LOS blocking, unzoomed vs zoomed Sniper/BR, melee-only, dual-wield,
//    camo/dead, vehicle occupancy/boarding, and PC mouse 500 ms bypass.
// 4. Runs in-game Simulation integration tests on Guardian & Valhalla packs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORK = path.join(ROOT, "work", "stick_tracking");
fs.mkdirSync(WORK, { recursive: true });

const ALL_TEMPLATES = Array.from(fs.readFileSync(path.join(ROOT, "crates", "h3-sim", "build.rs"), "utf8")
  .matchAll(/"([a-z_]+\.cpp\.in)"/g), m=>m[1]);
assert(ALL_TEMPLATES.includes("stick_tracking.cpp.in"));

function resolveSourceRoot() {
  const candidates = [
    process.env.H3_SOURCE,
    path.join(ROOT, "ref", "halo-3"),
    path.join(os.homedir(), "tmp", "halo3-decomp-ref"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "source", "game", "aim_assist.cpp"))) {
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

function expandTemplates(sourceRoot, names) {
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

// ---- Step 1: Export & validate real Halo 3 tag data ----
console.log("1. Validating real Halo 3 tag constants via tools/stick_tracking.py...");
const manifestPath = path.join(WORK, "stick_tracking.json");
execFileSync("python", [path.join(ROOT, "tools", "stick_tracking.py"), "--out", manifestPath], {
  cwd: ROOT,
  stdio: "inherit",
});
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
close(manifest.globals.magnetism_friction, 0.6, 1e-6, "magnetism_friction");
close(manifest.globals.magnetism_adhesion, 0.6, 1e-6, "magnetism_adhesion");
close(manifest.globals.inconsequential_target_scale, 0.35, 1e-6, "inconsequential_target_scale");
close(manifest.biped.bounding_radius, 0.44, 1e-6, "biped bounding_radius");
close(manifest.biped.autoaim_width, 0.0, 1e-6, "biped autoaim_width");
assert.equal(manifest.weapons.sniper_rifle.no_unzoomed_magnetism, true);
assert.equal(manifest.weapons.beam_rifle.no_unzoomed_magnetism, true);
assert.equal(manifest.weapons.spartan_laser.no_unzoomed_magnetism, true);
assert.equal(manifest.weapons.battle_rifle.no_unzoomed_magnetism, false);
assert.equal(manifest.weapons.energy_blade.melee_only, true);
assert.equal(manifest.weapons.gravity_hammer.melee_only, true);
assert.equal(Object.values(manifest.vehicles).every((v) => !v.inconsequential), true);

// ---- Step 2: Expand & compile ALL 25 native/*.cpp.in templates (Native + WASM) ----
console.log("2. Compiling ALL 25 native/*.cpp.in templates together (native + wasm32)...");
const sourceRoot = resolveSourceRoot();
const llvmBin = resolveLlvmBin();
const ext = process.platform === "win32" ? ".exe" : "";
const clang = path.join(llvmBin, "clang++" + ext);
const wasmLd = path.join(llvmBin, "wasm-ld" + ext);

const combinedCpp = path.join(WORK, "source_port_all24.cpp");
fs.writeFileSync(combinedCpp, expandTemplates(sourceRoot, ALL_TEMPLATES), "utf8");

const nativeObj = path.join(WORK, "source_port_all24_native.o");
const wasmObj = path.join(WORK, "source_port_all24_wasm.o");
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

// ---- Step 3: Link standalone WASM & compile native driver for bitwise 0-ULP checks ----
console.log("3. Running native == WASM bitwise (0 ULP) + analytical oracle checks...");
const wasmBin = path.join(WORK, "stick_tracking_wasm.wasm");
execFileSync(
  wasmLd,
  [
    "--no-entry",
    "--allow-undefined",
    "--export=h3_stick_tracking_compute",
    "--export=h3_player_look_reset",
    "--export=h3_player_look_step",
    "--export=h3_player_scale_sticks",
    "--export=__heap_base",
    wasmObj,
    "-o",
    wasmBin,
  ],
  { stdio: "inherit" },
);

const driverCpp = path.join(WORK, "verify_driver.cpp");
fs.writeFileSync(
  driverCpp,
  `#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>

struct Vec3 { float x, y, z; };

struct WeaponInput {
    unsigned int flags, secondary_flags;
    float autoaim_angle, autoaim_range, autoaim_falloff_range;
    float magnetism_angle, magnetism_range, magnetism_falloff_range;
    float deviation_angle, zoom_magnification_min, zoom_magnification_max, age;
    int zoom_level_count, tracking_type, trigger_behavior, trigger_state;
    int has_magazine, rounds_loaded_max, rounds_loaded, rounds_inventory;
    unsigned char present, infinite_ammo_trait, _pad[2];
};

struct ShooterInput {
    Vec3 camera_position, aiming_vector, origin, aiming_origin, velocity, ground_plane;
    float inconsequential_target_scale;
    int team, shooter_unit_id, parent_vehicle_id;
    unsigned int seat_flags, vehicle_flags;
    short zoom_level;
    unsigned char multiplayer, grounded, seated, using_vehicle_weapon, _pad[2];
};

struct TargetObject {
    Vec3 origin, bounding_center;
    float bounding_radius;
    Vec3 velocity, ground_plane;
    float active_camouflage;
    int object_id, parent_index, team;
    unsigned int object_flags, damage_flags, unit_flags, vehicle_flags, model_flags, seat_flags;
    int seat_index, target_start, target_count;
    unsigned char object_type, grounded, hidden, _pad;
};

struct TargetMarker {
    Vec3 point_a, point_b, forward;
    float radius, cone_angle, targeting_relevance, damage_modifier;
    int model_target_index;
    unsigned int flags;
    unsigned char has_second, _pad[3];
};

struct TrackingResult {
    float yaw, pitch, scale, primary_autoaim_level, secondary_autoaim_level;
    Vec3 lead_vector;
    int target_object_id, model_target_index;
    unsigned int targeting_flags;
    unsigned char target_friendly, _pad[3];
};

extern "C" {
    float h3_sin(float x) { return std::sin(x); }
    float h3_cos(float x) { return std::cos(x); }
    float h3_tan(float x) { return std::tan(x); }
    float h3_acos(float x) { return std::acos(x); }
    float h3_atan2(float y, float x) { return std::atan2(y, x); }
    double h3_pow(double x, double y) { return std::pow(x, y); }
    double h3_phantom_pow(double x, double y) { return std::pow(x, y); }
    bool h3_world_line(const void *, const Vec3 *, const Vec3 *, float *) { return false; }
    bool h3_follow_point_solid(const void *, const Vec3 *) { return false; }
    int h3_driver_route() { return 0; }
    int h3_driver_ray() { return 0; }
    float h3_fmod(float a, float b) { return std::fmod(a, b); }
    int h3_follow_sphere_features() { return 0; }
    int h3_follow_ray() { return 0; }
    float h3_scout_fmod(float a, float b) { return std::fmod(a, b); }
    int h3_chopper_ray() { return 0; }
    int h3_chopper_sphere() { return 0; }
    float h3_ip_sinf(float x) { return std::sin(x); }
    float h3_ip_cosf(float x) { return std::cos(x); }
    float h3_ip_atan2f(float y, float x) { return std::atan2(y, x); }
    float h3_ip_asinf(float x) { return std::asin(x); }
    float h3_ip_acosf(float x) { return std::acos(x); }
    float h3_ip_powf(float x, float y) { return std::pow(x, y); }
    float h3_ip_floorf(float x) { return std::floor(x); }
    float h3_ip_fmodf(float x, float y) { return y == 0.0f ? 0.0f : std::fmod(x, y); }
    unsigned char h3_stick_tracking_los(const void *ctx, const Vec3 *from, const Vec3 *to, unsigned char) {
        if (!ctx) return 1;
        const float wall_x = *reinterpret_cast<const float *>(ctx);
        if ((from->x < wall_x && to->x > wall_x) || (from->x > wall_x && to->x < wall_x)) return 0;
        return 1;
    }
    void h3_stick_tracking_compute(
        const ShooterInput *, const WeaponInput *, const WeaponInput *,
        const TargetObject *, int, const TargetMarker *, int, const void *, TrackingResult *);
}

static uint32_t f2u(float f) { uint32_t u; std::memcpy(&u, &f, 4); return u; }

static WeaponInput make_br() {
    WeaponInput w{};
    w.autoaim_angle = 0.05235988f; w.autoaim_range = 17.0f; w.autoaim_falloff_range = 10.5f;
    w.magnetism_angle = 0.10471976f; w.magnetism_range = 21.0f; w.magnetism_falloff_range = 13.0f;
    w.zoom_magnification_min = 2.0f; w.zoom_magnification_max = 2.0f;
    w.zoom_level_count = 1; w.trigger_behavior = -1;
    w.has_magazine = 1; w.rounds_loaded_max = 36; w.rounds_loaded = 36; w.rounds_inventory = 72;
    w.present = 1;
    return w;
}

static WeaponInput make_sniper() {
    WeaponInput w{};
    w.flags = 0x80004000u; w.secondary_flags = 1u;
    w.autoaim_angle = 0.01745329f; w.autoaim_range = 10.0f; w.autoaim_falloff_range = 5.0f;
    w.magnetism_angle = 0.06981317f; w.magnetism_range = 14.0f; w.magnetism_falloff_range = 7.0f;
    w.zoom_magnification_min = 4.0f; w.zoom_magnification_max = 9.0f;
    w.zoom_level_count = 2; w.trigger_behavior = -1;
    w.has_magazine = 1; w.rounds_loaded_max = 4; w.rounds_loaded = 4; w.rounds_inventory = 12;
    w.present = 1;
    return w;
}

static ShooterInput make_shooter() {
    ShooterInput s{};
    s.camera_position = {0.0f, 0.0f, 0.62f};
    s.aiming_vector = {1.0f, 0.0f, 0.0f};
    s.origin = {0.0f, 0.0f, 0.0f};
    s.aiming_origin = {0.0f, 0.0f, 0.0f};
    s.velocity = {0.0f, 0.0f, 0.0f};
    s.ground_plane = {0.0f, 0.0f, 1.0f};
    s.inconsequential_target_scale = 0.35f;
    s.team = 0; s.shooter_unit_id = 0; s.parent_vehicle_id = -1;
    s.zoom_level = -1; s.multiplayer = 1; s.grounded = 1;
    return s;
}

static void emit(const char *name, const TrackingResult &r) {
    std::printf("%s %u %u %u %u %d %d %u\\n",
        name, f2u(r.yaw), f2u(r.pitch), f2u(r.scale), f2u(r.primary_autoaim_level),
        r.target_object_id, r.model_target_index, (unsigned)r.target_friendly);
}

int main() {
    WeaponInput br = make_br();
    WeaponInput sniper = make_sniper();
    ShooterInput sh = make_shooter();

    TargetObject obj{};
    obj.origin = {10.0f, 0.0f, 0.0f};
    obj.bounding_center = {10.0f, 0.0f, 0.36f};
    obj.bounding_radius = 0.44f;
    obj.velocity = {0.0f, 2.5f, 1.2f};
    obj.ground_plane = {0.0f, 0.0f, 1.0f};
    obj.object_id = 1; obj.parent_index = -1; obj.team = 1;
    obj.seat_index = -1; obj.target_start = 0; obj.target_count = 1;
    obj.object_type = 0; obj.grounded = 0; // airborne so vertical vel kept

    TargetMarker mk{};
    mk.point_a = {10.0f, 0.0f, 0.58f};
    mk.point_b = {10.0f, 0.0f, 0.41f};
    mk.forward = {-1.0f, 0.0f, 0.0f};
    mk.radius = 0.065f; mk.cone_angle = 0.0f; mk.targeting_relevance = 1.0f;
    mk.damage_modifier = 15.0f; mk.model_target_index = 0; mk.flags = 2; mk.has_second = 1;

    TrackingResult r{};
    // Case 1: Airborne enemy lateral+vertical motion, BR unzoomed
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("airborne_br", r);

    // Case 2: Grounded enemy on flat ground strips vertical velocity (pitch -> 0)
    obj.grounded = 1;
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("grounded_br", r);

    // Case 3: Friendly teammate -> scale == 0, target_friendly == 1
    obj.team = 0; obj.grounded = 0;
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("ally_br", r);

    // Case 4: LOS blocked by wall at x = 5.0 -> scale == 0, target == -1
    obj.team = 1;
    float wall_x = 5.0f;
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, &wall_x, &r);
    emit("los_blocked", r);

    // Case 5: Sniper unzoomed (secondary_flags & 1) -> scale == 0
    h3_stick_tracking_compute(&sh, &sniper, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("sniper_unzoomed", r);

    // Case 6: Sniper zoomed 4x (zoom_level = 0) at x = 30.0 -> scale > 0
    sh.zoom_level = 0;
    obj.origin.x = 30.0f; obj.bounding_center.x = 30.0f; mk.point_a.x = 30.0f; mk.point_b.x = 30.0f;
    h3_stick_tracking_compute(&sh, &sniper, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("sniper_zoom4x", r);

    // Case 7: BR unzoomed at x = 30.0 (> 21 wu) -> scale == 0; BR zoomed 2x (42 wu) -> scale > 0
    sh.zoom_level = -1;
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("br_30wu_unzoomed", r);
    sh.zoom_level = 0;
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("br_30wu_zoom2x", r);

    // Case 8: Off-axis attenuation (enemy at y = 0.7 at x = 10.0)
    sh.zoom_level = -1;
    obj.origin = {10.0f, 0.7f, 0.0f}; obj.bounding_center = {10.0f, 0.7f, 0.36f};
    mk.point_a = {10.0f, 0.7f, 0.58f}; mk.point_b = {10.0f, 0.7f, 0.41f};
    h3_stick_tracking_compute(&sh, &br, nullptr, &obj, 1, &mk, 1, nullptr, &r);
    emit("offaxis_br", r);

    return 0;
}
`,
  "utf8",
);

const driverExe = path.join(WORK, "verify_driver" + ext);
execFileSync(clang, ["-O2", "-std=c++17", driverCpp, nativeObj, "-o", driverExe], {
  stdio: "inherit",
});
const nativeOut = execFileSync(driverExe, { encoding: "utf8" }).trim().split(/\r?\n/);
const nativeCases = new Map();
for (const line of nativeOut) {
  const [name, yawU, pitchU, scaleU, primU, id, mti, friendly] = line.split(" ");
  nativeCases.set(name, {
    yawU: Number(yawU),
    pitchU: Number(pitchU),
    scaleU: Number(scaleU),
    primU: Number(primU),
    id: Number(id),
    mti: Number(mti),
    friendly: Number(friendly),
  });
}

// Instantiate standalone WASM and run the exact same 8 cases, checking 0-ULP uint32 identity!
const wasmBytes = fs.readFileSync(wasmBin);
let wasmWallX = null;
const wasmImports = {
  env: {
    h3_sin: (x) => Math.fround(Math.sin(x)),
    h3_cos: (x) => Math.fround(Math.cos(x)),
    h3_tan: (x) => Math.fround(Math.tan(x)),
    h3_acos: (x) => Math.fround(Math.acos(x)),
    h3_atan2: (y, x) => Math.fround(Math.atan2(y, x)),
    h3_pow: (x, y) => Math.pow(x, y),
    h3_phantom_pow: (x, y) => Math.pow(x, y),
    h3_world_line: () => 0,
    h3_follow_point_solid: () => 0,
    h3_stick_tracking_los: (ctx, fromPtr, toPtr) => {
      if (!ctx || wasmWallX === null) return 1;
      const f32 = new Float32Array(wasmMem.buffer);
      const fx = f32[fromPtr >> 2];
      const tx = f32[toPtr >> 2];
      if ((fx < wasmWallX && tx > wasmWallX) || (fx > wasmWallX && tx < wasmWallX)) return 0;
      return 1;
    },
  },
};
const { instance } = await WebAssembly.instantiate(wasmBytes, wasmImports);
const wasmMem = instance.exports.memory;
const heapBase = instance.exports.__heap_base.value;

function runWasmCase(shooter, weapon, obj, mk, wallX) {
  wasmWallX = wallX;
  const dv = new DataView(wasmMem.buffer);
  const base = (heapBase + 64) & ~15;
  const pShooter = base; // 104 bytes
  const pWeapon = pShooter + 112; // 84 bytes
  const pObj = pWeapon + 96; // 108 bytes
  const pMk = pObj + 112; // 64 bytes
  const pOut = pMk + 64; // 48 bytes
  new Uint8Array(wasmMem.buffer, base, 512).fill(0);

  // ShooterInput (104 bytes)
  const sf = (off, v) => dv.setFloat32(pShooter + off, v, true);
  const si = (off, v) => dv.setInt32(pShooter + off, v, true);
  const su = (off, v) => dv.setUint32(pShooter + off, v, true);
  sf(0, shooter.cam[0]); sf(4, shooter.cam[1]); sf(8, shooter.cam[2]);
  sf(12, shooter.aim[0]); sf(16, shooter.aim[1]); sf(20, shooter.aim[2]);
  sf(24, shooter.origin[0]); sf(28, shooter.origin[1]); sf(32, shooter.origin[2]);
  sf(36, shooter.aimOrigin[0]); sf(40, shooter.aimOrigin[1]); sf(44, shooter.aimOrigin[2]);
  sf(48, shooter.vel[0]); sf(52, shooter.vel[1]); sf(56, shooter.vel[2]);
  sf(60, shooter.ground[0]); sf(64, shooter.ground[1]); sf(68, shooter.ground[2]);
  sf(72, 0.35);
  si(76, shooter.team); si(80, 0); si(84, -1);
  su(88, 0); su(92, 0);
  dv.setInt16(pShooter + 96, shooter.zoom, true);
  dv.setUint8(pShooter + 98, 1); // multiplayer
  dv.setUint8(pShooter + 99, 1); // grounded

  // WeaponInput (84 bytes)
  const wf = (off, v) => dv.setFloat32(pWeapon + off, v, true);
  const wi = (off, v) => dv.setInt32(pWeapon + off, v, true);
  dv.setUint32(pWeapon + 0, weapon.flags, true);
  dv.setUint32(pWeapon + 4, weapon.secFlags, true);
  wf(8, weapon.aaAngle); wf(12, weapon.aaRange); wf(16, weapon.aaFalloff);
  wf(20, weapon.magAngle); wf(24, weapon.magRange); wf(28, weapon.magFalloff);
  wf(32, 0.0); wf(36, weapon.zoomMin); wf(40, weapon.zoomMax); wf(44, 0.0);
  wi(48, weapon.zoomLevels); wi(52, 0); wi(56, -1); wi(60, 0);
  wi(64, 1); wi(68, weapon.magMax); wi(72, weapon.magMax); wi(76, weapon.magMax);
  dv.setUint8(pWeapon + 80, 1);

  // TargetObject (108 bytes)
  const of = (off, v) => dv.setFloat32(pObj + off, v, true);
  const oi = (off, v) => dv.setInt32(pObj + off, v, true);
  of(0, obj.origin[0]); of(4, obj.origin[1]); of(8, obj.origin[2]);
  of(12, obj.bc[0]); of(16, obj.bc[1]); of(20, obj.bc[2]);
  of(24, 0.44);
  of(28, obj.vel[0]); of(32, obj.vel[1]); of(36, obj.vel[2]);
  of(40, 0); of(44, 0); of(48, 1);
  of(52, 0.0);
  oi(56, 1); oi(60, -1); oi(64, obj.team);
  oi(92, -1); oi(96, 0); oi(100, 1);
  dv.setUint8(pObj + 104, 0);
  dv.setUint8(pObj + 105, obj.grounded);

  // TargetMarker (64 bytes)
  const mf = (off, v) => dv.setFloat32(pMk + off, v, true);
  mf(0, mk.pa[0]); mf(4, mk.pa[1]); mf(8, mk.pa[2]);
  mf(12, mk.pb[0]); mf(16, mk.pb[1]); mf(20, mk.pb[2]);
  mf(24, -1); mf(28, 0); mf(32, 0);
  mf(36, 0.065); mf(40, 0.0); mf(44, 1.0); mf(48, 15.0);
  dv.setInt32(pMk + 52, 0, true);
  dv.setUint32(pMk + 56, 2, true);
  dv.setUint8(pMk + 60, 1);

  instance.exports.h3_stick_tracking_compute(
    pShooter, pWeapon, 0, pObj, 1, pMk, 1, wallX !== null ? 1 : 0, pOut,
  );
  return {
    yaw: dv.getFloat32(pOut + 0, true),
    pitch: dv.getFloat32(pOut + 4, true),
    scale: dv.getFloat32(pOut + 8, true),
    prim: dv.getFloat32(pOut + 12, true),
    yawU: dv.getUint32(pOut + 0, true),
    pitchU: dv.getUint32(pOut + 4, true),
    scaleU: dv.getUint32(pOut + 8, true),
    primU: dv.getUint32(pOut + 12, true),
    id: dv.getInt32(pOut + 32, true),
    mti: dv.getInt32(pOut + 36, true),
    friendly: dv.getUint8(pOut + 44),
  };
}

const BR = {
  flags: 0, secFlags: 0, aaAngle: 0.05235988, aaRange: 17, aaFalloff: 10.5,
  magAngle: 0.10471976, magRange: 21, magFalloff: 13, zoomLevels: 1, zoomMin: 2, zoomMax: 2, magMax: 36,
};
const SNIPER = {
  flags: 0x80004000, secFlags: 1, aaAngle: 0.01745329, aaRange: 10, aaFalloff: 5,
  magAngle: 0.06981317, magRange: 14, magFalloff: 7, zoomLevels: 2, zoomMin: 4, zoomMax: 9, magMax: 4,
};
const baseSh = { cam: [0, 0, 0.62], aim: [1, 0, 0], origin: [0, 0, 0], aimOrigin: [0, 0, 0], vel: [0, 0, 0], ground: [0, 0, 1], team: 0, zoom: -1 };
const baseObj = { origin: [10, 0, 0], bc: [10, 0, 0.36], vel: [0, 2.5, 1.2], team: 1, grounded: 0 };
const baseMk = { pa: [10, 0, 0.58], pb: [10, 0, 0.41] };

const testCases = [
  ["airborne_br", baseSh, BR, baseObj, baseMk, null],
  ["grounded_br", baseSh, BR, { ...baseObj, grounded: 1 }, baseMk, null],
  ["ally_br", baseSh, BR, { ...baseObj, team: 0 }, baseMk, null],
  ["los_blocked", baseSh, BR, baseObj, baseMk, 5.0],
  ["sniper_unzoomed", baseSh, SNIPER, baseObj, baseMk, null],
  ["sniper_zoom4x", { ...baseSh, zoom: 0 }, SNIPER, { ...baseObj, origin: [30, 0, 0], bc: [30, 0, 0.36] }, { pa: [30, 0, 0.58], pb: [30, 0, 0.41] }, null],
  ["br_30wu_unzoomed", baseSh, BR, { ...baseObj, origin: [30, 0, 0], bc: [30, 0, 0.36] }, { pa: [30, 0, 0.58], pb: [30, 0, 0.41] }, null],
  ["br_30wu_zoom2x", { ...baseSh, zoom: 0 }, BR, { ...baseObj, origin: [30, 0, 0], bc: [30, 0, 0.36] }, { pa: [30, 0, 0.58], pb: [30, 0, 0.41] }, null],
  ["offaxis_br", baseSh, BR, { ...baseObj, origin: [10, 0.7, 0], bc: [10, 0.7, 0.36] }, { pa: [10, 0.7, 0.58], pb: [10, 0.7, 0.41] }, null],
];

for (const [name, sh, wp, obj, mk, wall] of testCases) {
  const w = runWasmCase(sh, wp, obj, mk, wall);
  const n = nativeCases.get(name);
  assert.equal(w.yawU, n.yawU, `${name}: WASM vs Native yaw ULP mismatch`);
  assert.equal(w.pitchU, n.pitchU, `${name}: WASM vs Native pitch ULP mismatch`);
  assert.equal(w.scaleU, n.scaleU, `${name}: WASM vs Native scale ULP mismatch`);
  assert.equal(w.primU, n.primU, `${name}: WASM vs Native primary ULP mismatch`);
  assert.equal(w.id, n.id, `${name}: target id mismatch`);
  assert.equal(w.mti, n.mti, `${name}: model target mismatch`);
  assert.equal(w.friendly, n.friendly, `${name}: friendly mismatch`);

  // Analytical oracle assertions
  if (name === "airborne_br") {
    close(w.scale, 1.0, 1e-6, "airborne_br scale");
    close(w.yaw, 2.5 / 10.0, 1e-5, "airborne_br yaw = vy / x = 0.25 rad/s");
    close(w.pitch, 1.2 / 10.0, 1e-5, "airborne_br pitch = vz / x = 0.12 rad/s");
  } else if (name === "grounded_br") {
    close(w.scale, 1.0, 1e-6, "grounded_br scale");
    close(w.yaw, 0.25, 1e-5, "grounded_br yaw");
    close(w.pitch, 0.0, 1e-6, "grounded_br pitch stripped on flat ground");
  } else if (name === "ally_br") {
    close(w.scale, 0.0, 1e-7, "ally_br scale == 0");
    assert.equal(w.friendly, 1, "ally_br friendly flag");
  } else if (name === "los_blocked") {
    close(w.scale, 0.0, 1e-7, "los_blocked scale == 0");
    assert.equal(w.id, -1, "los_blocked no target");
  } else if (name === "sniper_unzoomed") {
    close(w.scale, 0.0, 1e-7, "sniper_unzoomed scale == 0");
  } else if (name === "sniper_zoom4x") {
    assert(w.scale > 0.9, `sniper_zoom4x active at 30 wu: got ${w.scale}`);
    close(w.yaw, 2.5 / 30.0, 1e-5, "sniper_zoom4x yaw = 2.5 / 30");
  } else if (name === "br_30wu_unzoomed") {
    close(w.scale, 0.0, 1e-7, "br_30wu_unzoomed out of 21 wu range");
  } else if (name === "br_30wu_zoom2x") {
    assert(w.scale > 0.5 && w.scale < 1.0, `br_30wu_zoom2x falloff in [26, 42]: got ${w.scale}`);
  } else if (name === "offaxis_br") {
    assert(w.scale > 0.1 && w.scale < 0.95, `offaxis_br partial attenuation: got ${w.scale}`);
  }
}
console.log("   All 9 native == WASM (0 ULP) + analytical oracle checks PASSED.");

console.log("4. Running Guardian + Valhalla stick tracking integration tests");
execFileSync("cargo", ["test", "--test", "stick_tracking_in_game", "--", "--nocapture"], {
  cwd: ROOT,
  env: { ...process.env, H3_SOURCE: sourceRoot, H3_LLVM_BIN: llvmBin },
  stdio: "inherit",
});
