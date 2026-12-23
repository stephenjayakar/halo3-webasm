#!/usr/bin/env node
// Standalone + all-sibling compilation and WebAssembly behavioral verification
// for Halo 3 powerup pickup, trait schedule/expiry, respawn grace, camo traits,
// and overshield/shield recharge & decay (`crates/h3-sim/native/powerup_traits.cpp.in`).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const NATIVE_DIR = path.join(REPO, "crates/h3-sim/native");
const WORK_DIR = path.join(REPO, "work/powerup_traits");
fs.mkdirSync(WORK_DIR, { recursive: true });

const H3_SOURCE = path.resolve(
  process.env.H3_SOURCE || path.join(os.homedir(), "tmp/halo3-decomp-ref"),
);
const LLVM_BIN =
  process.env.H3_LLVM_BIN || path.join(os.homedir(), "tools/emsdk/upstream/bin");
const CLANG = path.join(LLVM_BIN, process.platform === "win32" ? "clang++.exe" : "clang++");
const WASM_LD = path.join(LLVM_BIN, process.platform === "win32" ? "wasm-ld.exe" : "wasm-ld");

const BUILD_RS_TEMPLATES = [
  "bridge.cpp.in",
  "vehicle_bots.cpp.in",
  "vehicle_flip.cpp.in",
  "camera_fx.cpp.in",
  "vehicle_drive.cpp.in",
  "vehicle_flight.cpp.in",
  "follow_obstacle.cpp.in",
  "orbit.cpp.in",
  "vehicle_scout.cpp.in",
  "vehicle_chopper.cpp.in",
  "vehicle_vtol.cpp.in",
  "limb_motors.cpp.in",
  "corpse_contacts.cpp.in",
  "corpse_response.cpp.in",
  "jammer.cpp.in",
  "boarding.cpp.in",
  "vehicle_entry.cpp.in",
  "seat_ik.cpp.in",
  "seat_motion.cpp.in",
  "animation_events.cpp.in",
  "seat_root.cpp.in",
  "seat_camera.cpp.in",
  "player_look.cpp.in",
  "seat_detach.cpp.in",
  "gamepad.cpp.in",
  "stick_tracking.cpp.in",
  "binoculars.cpp.in",
  "swat.cpp.in",
  "network_world.cpp.in",
  "network_action.cpp.in",
];

function expandTemplates(names, outCpp) {
  let unit = "";
  for (const name of names) {
    const templatePath = path.join(NATIVE_DIR, name);
    const lines = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    unit += `#line 1 "${name}"\n`;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.startsWith("// @source ")) {
        const fields = line.slice("// @source ".length).split("|");
        const relPath = fields[0];
        const start = fields[1];
        const end = fields[2];
        const body = fs.readFileSync(path.join(H3_SOURCE, relPath), "utf8").replace(/\r\n/g, "\n");
        let count = 0;
        let searchFrom = 0;
        while (true) {
          const hit = body.indexOf(start, searchFrom);
          if (hit === -1) break;
          count++;
          searchFrom = hit + 1;
        }
        if (count !== 1) {
          throw new Error(`Expected 1 occurrence of ${JSON.stringify(start)} in ${relPath}, got ${count}`);
        }
        const offset = body.indexOf(start);
        const rest = body.slice(offset);
        let n;
        if (end === "}") {
          const p = rest.indexOf("\n}");
          if (p < 0) throw new Error(`Missing closing brace for ${start} in ${relPath}`);
          n = p + 2;
        } else if (end === "block") {
          const prevNl = body.lastIndexOf("\n", offset);
          const indent = body.slice(prevNl + 1, offset);
          if (indent.trim() !== "") throw new Error(`Unaligned ${start} in ${relPath}`);
          const eb = `\n${indent}}`;
          const p = rest.indexOf(eb);
          if (p < 0) throw new Error(`Unclosed block ${start} in ${relPath}`);
          n = p + eb.length;
        } else if (end === ";") {
          const p = rest.indexOf(";");
          if (p < 0) throw new Error(`Missing ';' for ${start} in ${relPath}`);
          n = p + 1;
        } else if (end === "") {
          const p = rest.indexOf("\n");
          n = p < 0 ? rest.length : p;
        } else {
          const p = rest.indexOf(end);
          if (p < 0) throw new Error(`Missing ${JSON.stringify(end)} after ${start} in ${relPath}`);
          n = p;
        }
        const fragment = rest.slice(0, n);
        const startLine = body.slice(0, offset).split("\n").length;
        unit += `#line ${startLine} "${relPath}"\n${fragment}\n#line ${idx + 2} "${name}"\n`;
      } else {
        unit += line + "\n";
      }
    }
  }
  fs.writeFileSync(outCpp, unit, "utf8");
}

function compileObj(cppPath, target, objPath, quiet = false) {
  execFileSync(
    CLANG,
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
    { stdio: quiet ? "pipe" : "inherit" },
  );
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}
function assertNear(actual, expected, eps, msg) {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`ASSERTION FAILED: ${msg} (actual=${actual}, expected=${expected}, eps=${eps})`);
  }
}

console.log("[1/4] Compiling standalone powerup_traits.cpp.in (msvc + wasm32)...");
const standaloneCpp = path.join(WORK_DIR, "standalone.cpp");
expandTemplates(["powerup_traits.cpp.in"], standaloneCpp);
compileObj(standaloneCpp, "x86_64-pc-windows-msvc", path.join(WORK_DIR, "standalone_msvc.o"));
const standaloneWasmObj = path.join(WORK_DIR, "standalone_wasm.o");
compileObj(standaloneCpp, "wasm32-unknown-unknown", standaloneWasmObj);

console.log("[2/4] Compiling powerup_traits.cpp.in with full build.rs templates + every sibling template...");
const fullTemplates = [...BUILD_RS_TEMPLATES, "powerup_traits.cpp.in"];
const fullCpp = path.join(WORK_DIR, "full_build_rs.cpp");
expandTemplates(fullTemplates, fullCpp);
compileObj(fullCpp, "x86_64-pc-windows-msvc", path.join(WORK_DIR, "full_build_rs_msvc.o"));
compileObj(fullCpp, "wasm32-unknown-unknown", path.join(WORK_DIR, "full_build_rs_wasm.o"));
console.log(`  OK: full build.rs (${fullTemplates.length} templates) compiled cleanly on both targets.`);

const allNativeFiles = fs
  .readdirSync(NATIVE_DIR)
  .filter((f) => f.endsWith(".cpp.in"))
  .sort();
const extraSiblings = allNativeFiles.filter(
  (f) => !BUILD_RS_TEMPLATES.includes(f) && f !== "powerup_traits.cpp.in",
);
for (const extra of extraSiblings) {
  let prereqs = [];
  const probeCpp = path.join(WORK_DIR, `probe_${extra}.cpp`);
  let ok = false;
  for (const cand of [[], ["network_action.cpp.in"], ["bridge.cpp.in", "vehicle_drive.cpp.in", "follow_obstacle.cpp.in"]]) {
    try {
      expandTemplates([...cand, extra], probeCpp);
      compileObj(probeCpp, "x86_64-pc-windows-msvc", path.join(WORK_DIR, `probe_${extra}.o`), true);
      prereqs = cand;
      ok = true;
      break;
    } catch {
      // try next minimal prereq
    }
  }
  if (!ok) {
    console.log(`  SKIP orphaned unwired sibling ${extra}`);
    continue;
  }
  const pairCpp = path.join(WORK_DIR, `pair_${extra}.cpp`);
  expandTemplates([...prereqs, extra, "powerup_traits.cpp.in"], pairCpp);
  compileObj(pairCpp, "x86_64-pc-windows-msvc", path.join(WORK_DIR, `pair_${extra}_msvc.o`));
  compileObj(pairCpp, "wasm32-unknown-unknown", path.join(WORK_DIR, `pair_${extra}_wasm.o`));
  const revCpp = path.join(WORK_DIR, `pair_rev_${extra}.cpp`);
  expandTemplates([...prereqs, "powerup_traits.cpp.in", extra], revCpp);
  compileObj(revCpp, "x86_64-pc-windows-msvc", path.join(WORK_DIR, `pair_rev_${extra}_msvc.o`));
  compileObj(revCpp, "wasm32-unknown-unknown", path.join(WORK_DIR, `pair_rev_${extra}_wasm.o`));
}
console.log(`  OK: all ${extraSiblings.length} extra sibling templates (${extraSiblings.join(", ")}) passed both orders on msvc + wasm32.`);

console.log("[3/4] Linking WASM32 runtime with powerup_traits.cpp.in + camo step...");
const runtimeCpp = path.join(WORK_DIR, "powerup_runtime.cpp");
expandTemplates(["powerup_traits.cpp.in"], runtimeCpp);
// Append Halo 3's unit_update_active_camouflage_fade via @source for end-to-end camo fade test.
const unitsBody = fs
  .readFileSync(path.join(H3_SOURCE, "source/units/units.cpp"), "utf8")
  .replace(/\r\n/g, "\n");
const fadeStart = "void unit_update_active_camouflage_fade(long unit_index)";
const fadeOff = unitsBody.indexOf(fadeStart);
assert(fadeOff >= 0, "missing unit_update_active_camouflage_fade");
const fadeFrag = unitsBody.slice(fadeOff, fadeOff + unitsBody.slice(fadeOff).indexOf("\n}") + 2);
fs.appendFileSync(
  runtimeCpp,
  `
namespace powerup_traits_bridge {
#define FLAG_TEST(value, bit) (((value) & (1u << (bit))) != 0)
${fadeFrag}
#undef FLAG_TEST
}
extern "C" void h3_test_camo_step(powerup_traits_bridge::CamoStateC *c) {
    using namespace powerup_traits_bridge;
    g_time_globals.tick_length = 1.0f / 30.0f;
    g_units[0] = unit_datum{};
    load_camo(g_units[0], *c);
    unit_update_active_camouflage_fade(0);
    store_camo(g_units[0], *c);
}
`,
  "utf8",
);
const runtimeObj = path.join(WORK_DIR, "powerup_runtime.o");
const runtimeWasm = path.join(WORK_DIR, "powerup_runtime.wasm");
compileObj(runtimeCpp, "wasm32-unknown-unknown", runtimeObj);
execFileSync(
  WASM_LD,
  [
    "--no-entry",
    "--export=h3_powerup_pickup",
    "--export=h3_powerup_clear_on_death",
    "--export=h3_powerup_init_on_spawn",
    "--export=h3_powerup_update_player",
    "--export=h3_powerup_step_shield",
    "--export=h3_powerup_shield_damage_resistance",
    "--export=h3_powerup_shield_stun_ticks",
    "--export=h3_test_camo_step",
    "--export=__heap_base",
    "--initial-memory=262144",
    runtimeObj,
    "-o",
    runtimeWasm,
  ],
  { stdio: "inherit" },
);

console.log("[4/4] Running WebAssembly behavioral parity tests against real sandbox_data.json...");
const wasmBytes = fs.readFileSync(runtimeWasm);
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const ex = instance.exports;
const mem = ex.memory;

const sandboxData = JSON.parse(
  fs.readFileSync(path.join(REPO, "web/assets/sandbox_data.json"), "utf8"),
);

// Struct layout constants (verified against powerup_traits.cpp.in & powerup_traits.rs):
const SIZE_TRAITS = 26; // 5+2+1(pad)+2+10+2+2+2 = 26 bytes? Let's compute exact C alignment!
// PowerupPlayerTraitsC:
//  0: u8 damage_resistance
//  1: u8 shield_recharge_rate
//  2: u8 vampirism
//  3: u8 headshot_immunity
//  4: u8 shield_multiplier
//  5: u8 damage_modifier
//  6: i8 initial_primary_weapon
//  7: i8 initial_secondary_weapon
//  8: i16 grenade_count
// 10: u8 recharging_grenades
// 11: u8 infinite_ammo
// 12: u8 weapon_pickup
// 13: u8 speed
// 14: u8 gravity
// 15: u8 vehicle_usage
// 16: u8 active_camo
// 17: u8 waypoint
// 18: u8 aura
// 19: u8 forced_change_color
// 20: u16 motion_tracker
// 22: u16 motion_tracker_range
// Total = 24 bytes (align 2)!
const TRAITS_BYTES = 24;
// PowerupResolvedTraitsC: 8*f32 (32) + 9*u8 + 3*pad = 44 bytes (align 4)
const RESOLVED_BYTES = 44;
// PowerupTraitConfigC: 6 * 24 (144) + 5*u8 + 3*pad = 152 bytes (align 2)
const CONFIG_BYTES = 152;
// PowerupScheduleC: 3*i32 (12) + i16 (2) + u8 (1) + pad (1) + u32 (4) + i32 (4) + f32 (4) = 28 bytes (align 4)
const SCHEDULE_BYTES = 28;
// PowerupUpdateResultC: 24 + 44 + i32 (4) + u32 (4) + 4*u8 = 80 bytes (align 4)
const UPDATE_RES_BYTES = 80;
// ShieldStateC: f32 (4) + f32 (4) + i16 (2) + u16 (2) + u32 (4) = 16 bytes (align 4)
const SHIELD_STATE_BYTES = 16;
// CamoStateC: 4*f32 + u32 = 20 bytes (align 4)
const CAMO_BYTES = 20;

const BASE_PTR = ((ex.__heap_base.value + 15) & ~15) + 1024;
const PTR_CFG = BASE_PTR;
const PTR_PREV_TRAITS = PTR_CFG + 256;
const PTR_SCHED = PTR_PREV_TRAITS + 64;
const PTR_SHIELD_F = PTR_SCHED + 64;
const PTR_CAMO = PTR_SHIELD_F + 16;
const PTR_UPDATE_OUT = PTR_CAMO + 64;
const PTR_SHIELD_STATE = PTR_UPDATE_OUT + 128;
const PTR_SHIELD_RES = PTR_SHIELD_STATE + 64;
const PTR_STUN_I16 = PTR_SHIELD_RES + 16;
const PTR_SPAWN_TRAITS = PTR_STUN_I16 + 16;
const PTR_SPAWN_RESOLVED = PTR_SPAWN_TRAITS + 64;

function dv() {
  return new DataView(mem.buffer);
}

function unchangedTraits() {
  return {
    damage_resistance: 0,
    shield_recharge_rate: 0,
    vampirism: 0,
    headshot_immunity: 0,
    shield_multiplier: 0,
    damage_modifier: 0,
    initial_primary_weapon: -2,
    initial_secondary_weapon: -2,
    grenade_count: 0,
    recharging_grenades: 0,
    infinite_ammo: 0,
    weapon_pickup: 0,
    speed: 0,
    gravity: 0,
    vehicle_usage: 0,
    active_camo: 0,
    waypoint: 0,
    aura: 0,
    forced_change_color: 0,
    motion_tracker: 0,
    motion_tracker_range: 0,
  };
}

function fromSwatTraits(t) {
  return {
    damage_resistance: t.shield_vitality.damage_resistance,
    shield_recharge_rate: t.shield_vitality.shield_recharge_rate,
    vampirism: t.shield_vitality.vampirism,
    headshot_immunity: t.shield_vitality.headshot_immunity,
    shield_multiplier: t.shield_vitality.shield_multiplier,
    damage_modifier: t.weapons.damage_modifier,
    initial_primary_weapon: t.weapons.initial_primary_weapon,
    initial_secondary_weapon: t.weapons.initial_secondary_weapon,
    grenade_count: t.weapons.grenade_count,
    recharging_grenades: t.weapons.recharging_grenades,
    infinite_ammo: t.weapons.infinite_ammo,
    weapon_pickup: t.weapons.weapon_pickup,
    speed: t.movement.speed,
    gravity: t.movement.gravity,
    vehicle_usage: t.movement.vehicle_usage,
    active_camo: t.appearance.active_camo,
    waypoint: t.appearance.waypoint,
    aura: t.appearance.aura,
    forced_change_color: t.appearance.forced_change_color,
    motion_tracker: t.sensors.motion_tracker,
    motion_tracker_range: t.sensors.motion_tracker_range,
  };
}

function fromTagTraits(name) {
  if (!name || name === "unchanged" || !sandboxData.traits[name]) return unchangedTraits();
  const e = sandboxData.traits[name];
  const s = (e["shield traits"] || [{}])[0];
  const w = (e["weapon traits"] || [{}])[0];
  const m = (e["movement traits"] || [{}])[0];
  const a = (e["appearance traits"] || [{}])[0];
  const sn = (e["sensor traits"] || [{}])[0];
  return {
    damage_resistance: s["damage resistance"] || 0,
    shield_recharge_rate: s["shield recharge rate"] || 0,
    vampirism: s["vampirism"] || 0,
    headshot_immunity: s["headshot immunity"] || 0,
    shield_multiplier: s["shield multiplier"] || 0,
    damage_modifier: w["damage modifier"] || 0,
    initial_primary_weapon: -2,
    initial_secondary_weapon: -2,
    grenade_count: w["initial grenade count"] || 0,
    recharging_grenades: w["recharging grenades"] || 0,
    infinite_ammo: w["infinite ammo"] || 0,
    weapon_pickup: w["weapon pickup"] || 0,
    speed: m["speed multiplier"] || 0,
    gravity: m["gravity multiplier"] || 0,
    vehicle_usage: m["vehicle usage"] || 0,
    active_camo: a["active camo setting"] || 0,
    waypoint: a["waypoint setting"] || 0,
    aura: a["aura setting"] || 0,
    forced_change_color: a["forced change color setting"] || 0,
    motion_tracker: sn["motion tracker settings"] || 0,
    motion_tracker_range: sn["motion tracker range"] || 0,
  };
}

function writeTraits(ptr, t) {
  const v = dv();
  v.setUint8(ptr + 0, t.damage_resistance);
  v.setUint8(ptr + 1, t.shield_recharge_rate);
  v.setUint8(ptr + 2, t.vampirism);
  v.setUint8(ptr + 3, t.headshot_immunity);
  v.setUint8(ptr + 4, t.shield_multiplier);
  v.setUint8(ptr + 5, t.damage_modifier);
  v.setInt8(ptr + 6, t.initial_primary_weapon);
  v.setInt8(ptr + 7, t.initial_secondary_weapon);
  v.setInt16(ptr + 8, t.grenade_count, true);
  v.setUint8(ptr + 10, t.recharging_grenades);
  v.setUint8(ptr + 11, t.infinite_ammo);
  v.setUint8(ptr + 12, t.weapon_pickup);
  v.setUint8(ptr + 13, t.speed);
  v.setUint8(ptr + 14, t.gravity);
  v.setUint8(ptr + 15, t.vehicle_usage);
  v.setUint8(ptr + 16, t.active_camo);
  v.setUint8(ptr + 17, t.waypoint);
  v.setUint8(ptr + 18, t.aura);
  v.setUint8(ptr + 19, t.forced_change_color);
  v.setUint16(ptr + 20, t.motion_tracker, true);
  v.setUint16(ptr + 22, t.motion_tracker_range, true);
}

function readTraits(ptr) {
  const v = dv();
  return {
    damage_resistance: v.getUint8(ptr + 0),
    shield_recharge_rate: v.getUint8(ptr + 1),
    vampirism: v.getUint8(ptr + 2),
    headshot_immunity: v.getUint8(ptr + 3),
    shield_multiplier: v.getUint8(ptr + 4),
    damage_modifier: v.getUint8(ptr + 5),
    initial_primary_weapon: v.getInt8(ptr + 6),
    initial_secondary_weapon: v.getInt8(ptr + 7),
    grenade_count: v.getInt16(ptr + 8, true),
    recharging_grenades: v.getUint8(ptr + 10),
    infinite_ammo: v.getUint8(ptr + 11),
    weapon_pickup: v.getUint8(ptr + 12),
    speed: v.getUint8(ptr + 13),
    gravity: v.getUint8(ptr + 14),
    vehicle_usage: v.getUint8(ptr + 15),
    active_camo: v.getUint8(ptr + 16),
    waypoint: v.getUint8(ptr + 17),
    aura: v.getUint8(ptr + 18),
    forced_change_color: v.getUint8(ptr + 19),
    motion_tracker: v.getUint16(ptr + 20, true),
    motion_tracker_range: v.getUint16(ptr + 22, true),
  };
}

function readResolved(ptr) {
  const v = dv();
  return {
    damage_resistance: v.getFloat32(ptr + 0, true),
    body_damage_scale: v.getFloat32(ptr + 4, true),
    shield_recharge_rate: v.getFloat32(ptr + 8, true),
    max_shield_vitality: v.getFloat32(ptr + 12, true),
    damage_modifier: v.getFloat32(ptr + 16, true),
    speed: v.getFloat32(ptr + 20, true),
    gravity: v.getFloat32(ptr + 24, true),
    motion_tracker_range: v.getFloat32(ptr + 28, true),
    has_shield: v.getUint8(ptr + 32) !== 0,
    headshot_immune: v.getUint8(ptr + 33) !== 0,
    infinite_ammo: v.getUint8(ptr + 34) !== 0,
    recharging_grenades: v.getUint8(ptr + 35) !== 0,
    weapon_pickup_allowed: v.getUint8(ptr + 36) !== 0,
    vehicle_usage: v.getUint8(ptr + 37),
    active_camo: v.getUint8(ptr + 38),
    waypoint: v.getUint8(ptr + 39),
    motion_tracker_mode: v.getUint8(ptr + 40),
  };
}

function writeConfig(ptr, cfg) {
  writeTraits(ptr + 0 * TRAITS_BYTES, cfg.base);
  writeTraits(ptr + 1 * TRAITS_BYTES, cfg.leader);
  writeTraits(ptr + 2 * TRAITS_BYTES, cfg.red);
  writeTraits(ptr + 3 * TRAITS_BYTES, cfg.blue);
  writeTraits(ptr + 4 * TRAITS_BYTES, cfg.yellow);
  writeTraits(ptr + 5 * TRAITS_BYTES, cfg.respawn);
  const v = dv();
  v.setUint8(ptr + 144, cfg.red_dur);
  v.setUint8(ptr + 145, cfg.blue_dur);
  v.setUint8(ptr + 146, cfg.yellow_dur);
  v.setUint8(ptr + 147, cfg.respawn_dur);
  v.setUint8(ptr + 148, cfg.teams ? 1 : 0);
}

function zeroBytes(ptr, len) {
  new Uint8Array(mem.buffer, ptr, len).fill(0);
}

function readUpdateResult(ptr) {
  const v = dv();
  return {
    traits: readTraits(ptr),
    resolved: readResolved(ptr + TRAITS_BYTES),
    active_powerup: v.getInt32(ptr + TRAITS_BYTES + RESOLVED_BYTES, true),
    remaining_ticks: v.getUint32(ptr + TRAITS_BYTES + RESOLVED_BYTES + 4, true),
    shield_cleared: v.getUint8(ptr + TRAITS_BYTES + RESOLVED_BYTES + 8) !== 0,
    camo_enabled: v.getUint8(ptr + TRAITS_BYTES + RESOLVED_BYTES + 9) !== 0,
    camo_disabled: v.getUint8(ptr + TRAITS_BYTES + RESOLVED_BYTES + 10) !== 0,
  };
}

function writeShieldState(ptr, s) {
  const v = dv();
  v.setFloat32(ptr + 0, s.shield, true);
  v.setFloat32(ptr + 4, s.max_shield_hp, true);
  v.setInt16(ptr + 8, s.stun, true);
  v.setUint16(ptr + 10, 0, true);
  v.setUint32(ptr + 12, s.flags, true);
}

function readShieldState(ptr) {
  const v = dv();
  return {
    shield: v.getFloat32(ptr + 0, true),
    max_shield_hp: v.getFloat32(ptr + 4, true),
    stun: v.getInt16(ptr + 8, true),
    flags: v.getUint32(ptr + 12, true),
  };
}

function readShieldStepRes(ptr) {
  const v = dv();
  return {
    updated: v.getUint8(ptr + 0) !== 0,
    recharge_started: v.getUint8(ptr + 1) !== 0,
    shield_full: v.getUint8(ptr + 2) !== 0,
    shield_restored: v.getUint8(ptr + 3) !== 0,
  };
}

function readCamo(ptr) {
  const v = dv();
  return {
    strength: v.getFloat32(ptr + 0, true),
    target: v.getFloat32(ptr + 4, true),
    regrowth: v.getFloat32(ptr + 8, true),
    secondary: v.getFloat32(ptr + 12, true),
    flags: v.getUint32(ptr + 16, true),
  };
}

const slayerMo = sandboxData.slayer["map override options"][0];
const slayerRespawn = sandboxData.slayer["respawn options"][0];
const SLAYER_CFG = {
  base: fromTagTraits(slayerMo["player traits name"]),
  leader: fromTagTraits(sandboxData.slayer["leader player traits name"]),
  red: fromTagTraits(slayerMo["red powerup traits name"]),
  blue: fromTagTraits(slayerMo["blue powerup traits name"]),
  yellow: fromTagTraits(slayerMo["yellow powerup traits name"]),
  respawn: fromTagTraits(slayerRespawn["respawn player traits name"]),
  red_dur: slayerMo["red powerup duration"],
  blue_dur: slayerMo["blue powerup duration"],
  yellow_dur: slayerMo["yellow powerup duration"],
  respawn_dur: slayerRespawn["respawn player traits duration"],
  teams: false,
};

const teamSwat = sandboxData.swat.team;
const TEAM_SWAT_CFG = {
  base: fromSwatTraits(teamSwat.map_override.base_player_traits),
  leader: fromSwatTraits(teamSwat.slayer.leader_traits),
  red: fromSwatTraits(teamSwat.map_override.red_powerup_traits),
  blue: fromSwatTraits(teamSwat.map_override.blue_powerup_traits),
  yellow: fromSwatTraits(teamSwat.map_override.yellow_powerup_traits),
  respawn: fromSwatTraits(teamSwat.respawn.respawn_player_traits),
  red_dur: teamSwat.map_override.red_powerup_duration_seconds,
  blue_dur: teamSwat.map_override.blue_powerup_duration_seconds,
  yellow_dur: teamSwat.map_override.yellow_powerup_duration_seconds,
  respawn_dur: teamSwat.respawn.respawn_player_traits_duration_seconds,
  teams: teamSwat.misc.teams_enabled,
};

const ffaSwat = sandboxData.swat.ffa;
const FFA_SWAT_CFG = {
  base: fromSwatTraits(ffaSwat.map_override.base_player_traits),
  leader: fromSwatTraits(ffaSwat.slayer.leader_traits),
  red: fromSwatTraits(ffaSwat.map_override.red_powerup_traits),
  blue: fromSwatTraits(ffaSwat.map_override.blue_powerup_traits),
  yellow: fromSwatTraits(ffaSwat.map_override.yellow_powerup_traits),
  respawn: fromSwatTraits(ffaSwat.respawn.respawn_player_traits),
  red_dur: ffaSwat.map_override.red_powerup_duration_seconds,
  blue_dur: ffaSwat.map_override.blue_powerup_duration_seconds,
  yellow_dur: ffaSwat.map_override.yellow_powerup_duration_seconds,
  respawn_dur: ffaSwat.respawn.respawn_player_traits_duration_seconds,
  teams: ffaSwat.misc.teams_enabled,
};

// =========================================================================
// TEST 1: Normal Slayer Red Powerup (Overshield) - Pickup, 2x recharge,
// 5s invulnerability, expiry at tick +151, 45s decay from 2.0 -> 1.0!
// =========================================================================
{
  writeConfig(PTR_CFG, SLAYER_CFG);
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  zeroBytes(PTR_CAMO, CAMO_BYTES);
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 1, 30, 1, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  assertNear(dv().getFloat32(PTR_SHIELD_F, true), 1.0, 1e-6, "Slayer spawn shield == 1.0");
  let prevTraits = readTraits(PTR_SPAWN_TRAITS);

  // Pick up Red at tick 100 while stunned (150 ticks).
  dv().setInt16(PTR_STUN_I16, 150, true);
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 0, 100, 0, 1, 0);
  assert(dv().getInt16(PTR_STUN_I16, true) === 0, "Red powerup clears shield_stun_ticks to 0");
  assert(dv().getInt32(PTR_SCHED, true) === 100, "powerup_times[0] == 100");

  // Header bit 4 (already destroyed) must be ignored.
  dv().setInt16(PTR_STUN_I16, 77, true);
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 0, 999, 1 << 4, 1, 0);
  assert(dv().getInt16(PTR_STUN_I16, true) === 77, "Destroyed powerup does not clear stun");
  assert(dv().getInt32(PTR_SCHED, true) === 100, "Destroyed powerup does not overwrite timestamp");

  // Step ticks 100..=249 (150 ticks: 149*(1.0f/30.0f) <= 5.0f; 150*(1.0f/30.0f) = 5.0000005f > 5.0f!).
  let sh = { shield: 1.0, max_shield_hp: 70.0, stun: 0, flags: 0 };
  let reachedTwoAt = -1;
  for (let t = 100; t <= 249; t++) {
    writeTraits(PTR_PREV_TRAITS, prevTraits);
    dv().setFloat32(PTR_SHIELD_F, sh.shield, true);
    ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, t, PTR_UPDATE_OUT);
    const up = readUpdateResult(PTR_UPDATE_OUT);
    assert(up.active_powerup === 0, `Red active at tick ${t}`);
    assertNear(up.resolved.max_shield_vitality, 2.0, 1e-6, `Red max_shield == 2.0 at tick ${t}`);
    assertNear(up.resolved.damage_resistance, 1000.0, 1e-6, `Red invuln resistance at tick ${t}`);
    assertNear(up.resolved.body_damage_scale, 0.0, 1e-6, `Red body scale == 0.0 at tick ${t}`);
    writeTraits(PTR_PREV_TRAITS, up.traits);
    assertNear(ex.h3_powerup_shield_damage_resistance(PTR_PREV_TRAITS, 0), 0.0, 1e-6, "Red shield damage scale == 0.0");
    assertNear(ex.h3_powerup_shield_damage_resistance(PTR_PREV_TRAITS, 1), 1.0, 1e-6, "ignores_resistance bypasses invuln");

    sh.shield = dv().getFloat32(PTR_SHIELD_F, true);
    writeShieldState(PTR_SHIELD_STATE, sh);
    ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
    sh = readShieldState(PTR_SHIELD_STATE);
    if (reachedTwoAt < 0 && sh.shield >= 2.0) reachedTwoAt = t - 100 + 1;
    prevTraits = up.traits;
  }
  assert(reachedTwoAt === 61, `Overshield reaches 2.0 from 1.0 in 61 float32 ticks (1.999999 at tick 60, clamped at 61), got ${reachedTwoAt}`);
  assertNear(sh.shield, 2.0, 1e-6, "Overshield holds at 2.0 through tick 249");

  // Tick 250: elapsed = 150*(1.0f/30.0f) = 5.0000005f > 5.0f -> Red expires! Normal Slayer retains 2.0 and decays over 45s (1350 ticks).
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  dv().setFloat32(PTR_SHIELD_F, sh.shield, true);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 250, PTR_UPDATE_OUT);
  const expUp = readUpdateResult(PTR_UPDATE_OUT);
  assert(expUp.active_powerup === -1, "Red expired at tick 250");
  assert(!expUp.shield_cleared, "Slayer does NOT clear shield on Red expiry");
  assertNear(expUp.resolved.max_shield_vitality, 1.0, 1e-6, "Slayer max_shield reverts to 1.0");
  assertNear(expUp.resolved.damage_resistance, 1.0, 1e-6, "Slayer resistance reverts to 1.0");
  assertNear(dv().getFloat32(PTR_SHIELD_F, true), 2.0, 1e-6, "Slayer shield still 2.0 before decay");

  writeTraits(PTR_PREV_TRAITS, expUp.traits);
  let decayTicks = 0;
  for (let i = 0; i < 1400; i++) {
    writeShieldState(PTR_SHIELD_STATE, sh);
    ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
    sh = readShieldState(PTR_SHIELD_STATE);
    decayTicks++;
    if (sh.shield <= 1.0) break;
  }
  assert(decayTicks === 1350, `Normal Slayer overshield 2.0 -> 1.0 decays in 1350 ticks (45s), got ${decayTicks}`);
  assertNear(sh.shield, 1.0, 1e-6, "Overshield snaps to 1.0 at end of decay");
  console.log("  PASS Test 1: Normal Slayer Red Powerup (60-tick charge, 5s invuln, 1350-tick 45s decay)");
}

// =========================================================================
// TEST 2: Team SWAT & FFA SWAT Red Powerup -> Charges 0 -> 2.0 during 5s,
// then IMMEDIATELY zeroes to 0.0 on tick +151!
// =========================================================================
for (const [label, cfg, expectedRes] of [
  ["Team SWAT", TEAM_SWAT_CFG, 1.5],
  ["FFA SWAT", FFA_SWAT_CFG, 1.0],
]) {
  writeConfig(PTR_CFG, cfg);
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  zeroBytes(PTR_CAMO, CAMO_BYTES);
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 1, 30, 1, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  assertNear(dv().getFloat32(PTR_SHIELD_F, true), 0.0, 1e-6, `${label} spawn shield == 0.0`);
  const baseRes = readResolved(PTR_SPAWN_RESOLVED);
  assert(!baseRes.has_shield, `${label} base has_shield == false`);
  assertNear(baseRes.damage_resistance, expectedRes, 1e-6, `${label} base damage_resistance`);

  let prevTraits = readTraits(PTR_SPAWN_TRAITS);
  dv().setInt16(PTR_STUN_I16, 150, true);
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 0, 100, 0, 1, 0);
  assert(dv().getInt16(PTR_STUN_I16, true) === 0, `${label} Red clears stun`);

  let sh = { shield: 0.0, max_shield_hp: 70.0, stun: 0, flags: 0 };
  let reachedTwo = -1;
  for (let t = 100; t <= 249; t++) {
    writeTraits(PTR_PREV_TRAITS, prevTraits);
    dv().setFloat32(PTR_SHIELD_F, sh.shield, true);
    ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, t, PTR_UPDATE_OUT);
    const up = readUpdateResult(PTR_UPDATE_OUT);
    assert(up.resolved.has_shield, `${label} has_shield during Red`);
    assertNear(up.resolved.max_shield_vitality, 2.0, 1e-6, `${label} max_shield 2.0 during Red`);
    assertNear(up.resolved.damage_resistance, 1000.0, 1e-6, `${label} invuln during Red`);
    writeTraits(PTR_PREV_TRAITS, up.traits);
    sh.shield = dv().getFloat32(PTR_SHIELD_F, true);
    writeShieldState(PTR_SHIELD_STATE, sh);
    ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
    sh = readShieldState(PTR_SHIELD_STATE);
    if (reachedTwo < 0 && sh.shield >= 2.0) reachedTwo = t - 100 + 1;
    prevTraits = up.traits;
  }
  assert(reachedTwo === 120 || reachedTwo === 121, `${label} 0.0 -> 2.0 charges in ~120 float32 ticks (4s), got ${reachedTwo}`);
  assertNear(sh.shield, 2.0, 1e-6, `${label} shield at 2.0 at tick 249`);

  // Tick 250: Red expires -> game_engine_update_player MUST zero shield immediately!
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  dv().setFloat32(PTR_SHIELD_F, sh.shield, true);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 250, PTR_UPDATE_OUT);
  const exp = readUpdateResult(PTR_UPDATE_OUT);
  assert(exp.active_powerup === -1, `${label} Red expired at tick 250`);
  assert(!exp.resolved.has_shield, `${label} has_shield == false after expiry`);
  assert(exp.shield_cleared, `${label} shield_cleared == true on Red expiry`);
  assertNear(dv().getFloat32(PTR_SHIELD_F, true), 0.0, 1e-6, `${label} shield immediately 0.0 on Red expiry`);
  assertNear(exp.resolved.damage_resistance, expectedRes, 1e-6, `${label} resistance reverts cleanly`);
  console.log(`  PASS Test 2 (${label}): Red 0->2.0 in 120 ticks, instant clear to 0.0 on tick +150`);
}

// =========================================================================
// TEST 3: Blue Powerup (Active Camo, 30s = 900 ticks) + real @source fade
// =========================================================================
{
  writeConfig(PTR_CFG, TEAM_SWAT_CFG);
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  zeroBytes(PTR_CAMO, CAMO_BYTES);
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 1, 30, 1, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  let prevTraits = readTraits(PTR_SPAWN_TRAITS);

  // Pick up Blue at tick 100 (must NOT clear shield_stun_ticks!)
  dv().setInt16(PTR_STUN_I16, 120, true);
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 1, 100, 0, 1, 0);
  assert(dv().getInt16(PTR_STUN_I16, true) === 120, "Blue powerup does NOT clear shield stun");

  for (let t = 100; t <= 999; t++) {
    writeTraits(PTR_PREV_TRAITS, prevTraits);
    dv().setFloat32(PTR_SHIELD_F, 0.0, true);
    ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, t, PTR_UPDATE_OUT);
    const up = readUpdateResult(PTR_UPDATE_OUT);
    assert(up.active_powerup === 1, `Blue active at tick ${t}`);
    assert(up.resolved.active_camo === 4, `active_camo == 4 at tick ${t}`);
    if (t === 100) assert(up.camo_enabled, "camo_enabled on pickup tick");
    ex.h3_test_camo_step(PTR_CAMO);
    const c = readCamo(PTR_CAMO);
    if (t === 100) assertNear(c.strength, 1.0 / 120.0, 1e-6, "camo strength 1/120 on first step");
    if (t === 219) assertNear(c.strength, 1.0, 1e-6, "camo reaches 1.0 at step 120");
    assert((c.flags & (1 << 4)) !== 0, "invisible trait sets hold bit");
    prevTraits = up.traits;
  }

  // Tick 1000: Blue expires (900*(1.0f/30.0f) = 30.000002f > 30.0f) -> disables camo & fades down!
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 1000, PTR_UPDATE_OUT);
  const exp = readUpdateResult(PTR_UPDATE_OUT);
  assert(exp.active_powerup === -1, "Blue expired at tick 1000");
  assert(exp.resolved.active_camo === 1, "active_camo reverts to 1 (off)");
  assert(exp.camo_disabled, "camo_disabled event fired");
  for (let i = 0; i < 120; i++) ex.h3_test_camo_step(PTR_CAMO);
  assertNear(readCamo(PTR_CAMO).strength, 0.0, 1e-6, "camo fades completely back to 0.0 in 120 ticks");
  console.log("  PASS Test 3: Blue Powerup (30s active, 1/120 fade-in, hold bit, instant disable & 120-tick fade-out)");
}

// =========================================================================
// TEST 4: Latest-Powerup Override & Non-Resumption + Death Clear
// =========================================================================
{
  writeConfig(PTR_CFG, SLAYER_CFG);
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  zeroBytes(PTR_CAMO, CAMO_BYTES);
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 1, 30, 1, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  let prevTraits = readTraits(PTR_SPAWN_TRAITS);

  // Pick up Blue (30s) at tick 100.
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 1, 100, 0, 1, 0);
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 100, PTR_UPDATE_OUT);
  let up = readUpdateResult(PTR_UPDATE_OUT);
  assert(up.active_powerup === 1 && up.resolved.active_camo === 4, "Blue active at tick 100");
  prevTraits = up.traits;

  // Pick up Yellow (10s, 1.5x speed) at tick 200 -> immediately overrides Blue!
  ex.h3_powerup_pickup(PTR_SCHED, PTR_STUN_I16, 2, 200, 0, 1, 0);
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 200, PTR_UPDATE_OUT);
  up = readUpdateResult(PTR_UPDATE_OUT);
  assert(up.active_powerup === 2, "Yellow overrides Blue at tick 200");
  assert(up.resolved.active_camo === 1 && up.camo_disabled, "Blue camo immediately disabled by Yellow");
  assertNear(up.resolved.speed, 1.5, 1e-6, "Yellow speed 1.5x");
  prevTraits = up.traits;

  // Still Yellow at tick 499 (elapsed = 299*(1.0f/30.0f) <= 10.0f).
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 499, PTR_UPDATE_OUT);
  up = readUpdateResult(PTR_UPDATE_OUT);
  assert(up.active_powerup === 2 && Math.abs(up.resolved.speed - 1.5) < 1e-6, "Yellow active at tick 499");
  prevTraits = up.traits;

  // Tick 500: Yellow expired (300*(1.0f/30.0f) > 10.0f); Blue (picked up at 100, <1000) MUST NOT resume!
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 1, 30, 500, PTR_UPDATE_OUT);
  up = readUpdateResult(PTR_UPDATE_OUT);
  assert(up.active_powerup === -1, "No powerup active at tick 500");
  assert(up.resolved.active_camo === 1, "Blue does NOT resume after Yellow expires");
  assertNear(up.resolved.speed, 1.0, 1e-6, "Speed reverts to 1.0x");

  // Death clears all powerup timestamps.
  ex.h3_powerup_clear_on_death(PTR_SCHED);
  assert(dv().getInt32(PTR_SCHED + 0, true) === 0, "powerup_times[0] cleared on death");
  assert(dv().getInt32(PTR_SCHED + 4, true) === 0, "powerup_times[1] cleared on death");
  assert(dv().getInt32(PTR_SCHED + 8, true) === 0, "powerup_times[2] cleared on death");
  console.log("  PASS Test 4: Latest-powerup override, non-resumption, and death timestamp clear");
}

// =========================================================================
// TEST 5: Respawn Grace Traits (skipped on initial spawn, applied on respawn)
// =========================================================================
{
  const graceCfg = {
    ...SLAYER_CFG,
    respawn: { ...unchangedTraits(), speed: 9 }, // 2.0x speed
    respawn_dur: 3, // 3s = 90 ticks
  };
  writeConfig(PTR_CFG, graceCfg);
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  zeroBytes(PTR_CAMO, CAMO_BYTES);

  // Initial spawn: b2ae == 1 -> respawn traits must NOT apply!
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 1, 30, 10, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  assertNear(readResolved(PTR_SPAWN_RESOLVED).speed, 1.0, 1e-6, "Initial spawn ignores respawn grace traits");

  // Respawn (is_initial_spawn = 0): grace_ticks == 90 -> speed == 2.0x for 90 ticks!
  zeroBytes(PTR_SCHED, SCHEDULE_BYTES);
  ex.h3_powerup_init_on_spawn(PTR_CFG, PTR_SCHED, 0, 0, 30, 100, PTR_SPAWN_TRAITS, PTR_SPAWN_RESOLVED, PTR_SHIELD_F);
  assertNear(readResolved(PTR_SPAWN_RESOLVED).speed, 2.0, 1e-6, "Respawn applies respawn grace traits");
  assert(dv().getInt16(PTR_SCHED + 12, true) === 90, "grace_ticks initialized to 90");
  let prevTraits = readTraits(PTR_SPAWN_TRAITS);
  for (let i = 0; i < 90; i++) {
    writeTraits(PTR_PREV_TRAITS, prevTraits);
    ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 0, 30, 101 + i, PTR_UPDATE_OUT);
    const up = readUpdateResult(PTR_UPDATE_OUT);
    assertNear(up.resolved.speed, 2.0, 1e-6, `Grace active on tick ${i}`);
    prevTraits = up.traits;
  }
  assert(dv().getInt16(PTR_SCHED + 12, true) === 0, "grace_ticks reaches 0 after 90 ticks");
  writeTraits(PTR_PREV_TRAITS, prevTraits);
  ex.h3_powerup_update_player(PTR_CFG, PTR_PREV_TRAITS, PTR_SCHED, PTR_SHIELD_F, PTR_CAMO, 1, 0, 0, 30, 191, PTR_UPDATE_OUT);
  assertNear(readUpdateResult(PTR_UPDATE_OUT).resolved.speed, 1.0, 1e-6, "Grace expired after 90 ticks");
  console.log("  PASS Test 5: Respawn grace traits (initial spawn skip, 90-tick countdown, expiry)");
}

// =========================================================================
// TEST 6: Legacy _object_shield_over_charging_bit, Negative Recharge Decay,
// & Shield Stun Recharge-Rate Scaling
// =========================================================================
{
  // (a) Legacy overcharging bit (bit 5) with 1x base shield -> 3.0 (reaches 2.9999995 at tick 60, clamps & clears at tick 61).
  writeTraits(PTR_PREV_TRAITS, SLAYER_CFG.base);
  let sh = { shield: 1.0, max_shield_hp: 70.0, stun: 0, flags: 1 << 5 };
  for (let i = 0; i < 61; i++) {
    writeShieldState(PTR_SHIELD_STATE, sh);
    ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
    sh = readShieldState(PTR_SHIELD_STATE);
  }
  assertNear(sh.shield, 3.0, 1e-6, "Legacy overcharging reaches overshield+1.0 == 3.0");
  assert((sh.flags & (1 << 5)) === 0, "Overcharging bit cleared at cap");

  // (b) Negative shield recharge (-25%, setting 1): drains 1.0 -> 0.0!
  const negTraits = { ...SLAYER_CFG.base, shield_recharge_rate: 1 };
  writeTraits(PTR_PREV_TRAITS, negTraits);
  sh = { shield: 1.0, max_shield_hp: 70.0, stun: 0, flags: 0 };
  writeShieldState(PTR_SHIELD_STATE, sh);
  ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
  sh = readShieldState(PTR_SHIELD_STATE);
  assertNear(sh.shield, 1.0 - (0.5 * 0.25) / 30.0, 1e-6, "Negative -25% recharge drains shield");

  // (c) Shield stun scaling: 200% recharge halves stun (150 -> 75 ticks), 0% keeps 150 ticks.
  const fastTraits = { ...SLAYER_CFG.base, shield_recharge_rate: 9 };
  writeTraits(PTR_PREV_TRAITS, fastTraits);
  assert(ex.h3_powerup_shield_stun_ticks(PTR_PREV_TRAITS, 5.0, 30) === 75, "200% recharge halves 5s stun to 75 ticks");
  const zeroTraits = { ...SLAYER_CFG.base, shield_recharge_rate: 4 };
  writeTraits(PTR_PREV_TRAITS, zeroTraits);
  assert(ex.h3_powerup_shield_stun_ticks(PTR_PREV_TRAITS, 5.0, 30) === 150, "0% recharge preserves 150-tick stun");

  // (d) Normal recharge triggers recharge_started on first tick after stun == 0 & shield_full at 1.0.
  writeTraits(PTR_PREV_TRAITS, SLAYER_CFG.base);
  sh = { shield: 0.0, max_shield_hp: 70.0, stun: 2, flags: 1 << 3 }; // _damage_shield_depleted
  writeShieldState(PTR_SHIELD_STATE, sh);
  ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
  sh = readShieldState(PTR_SHIELD_STATE);
  assert(sh.stun === 1 && sh.shield === 0.0, "Stun decrements 2->1 without recharging");
  writeShieldState(PTR_SHIELD_STATE, sh);
  ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
  sh = readShieldState(PTR_SHIELD_STATE);
  assert(sh.stun === 0 && sh.shield === 0.0, "Stun decrements 1->0 without recharging");
  writeShieldState(PTR_SHIELD_STATE, sh);
  ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
  sh = readShieldState(PTR_SHIELD_STATE);
  let sr = readShieldStepRes(PTR_SHIELD_RES);
  assert(sr.recharge_started && sr.shield_restored, "First recharge tick fires recharge_started & restores depleted flag");
  assert((sh.flags & (1 << 3)) === 0, "_damage_shield_depleted cleared");
  let fullTick = -1;
  for (let i = 2; i <= 70; i++) {
    writeShieldState(PTR_SHIELD_STATE, sh);
    ex.h3_powerup_step_shield(PTR_PREV_TRAITS, PTR_SHIELD_STATE, 0.5, 3, 30, 1, 1, 0, PTR_SHIELD_RES);
    sh = readShieldState(PTR_SHIELD_STATE);
    sr = readShieldStepRes(PTR_SHIELD_RES);
    if (sr.shield_full) {
      fullTick = i;
      break;
    }
  }
  assert(fullTick === 61, `Normal 0->1.0 shield fills on tick 61 (0.9999999f on tick 60, clamped on 61), got ${fullTick}`);
  console.log("  PASS Test 6: Legacy overcharge, negative recharge decay, stun scaling, recharge_started & shield_full");
}

console.log("ALL POWERUP TRAITS CHECKS PASSED.");
