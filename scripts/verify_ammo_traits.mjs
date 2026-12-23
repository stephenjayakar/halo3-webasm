import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const workDir = path.join(root, "work", "ammo_traits");
const nativeDir = path.join(root, "crates", "h3-sim", "native");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

const FLT_MAX = Math.fround(3.402823466e38);
const CHUD_FLASH_LOADED_LOW = 1 << 0;
const CHUD_FLASH_LOADED_EMPTY = 1 << 1;
const CHUD_FLASH_RESERVE_LOW = 1 << 2;
const CHUD_FLASH_RESERVE_EMPTY = 1 << 3;
const CHUD_FLASH_AGE_LOW = 1 << 4;
const CHUD_FLASH_AGE_EMPTY = 1 << 5;
const CHUD_FLASH_OVERHEATED = 1 << 6;

const DROP_TYPE_DROP = 0;
const DROP_TYPE_DROP_DUAL = 3;
const DROP_TYPE_DELETE = 1;

function resolveH3Source() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const local = path.resolve(root, "ref", "halo-3");
  if (existsSync(path.join(local, "source"))) return local;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const fallback = path.join(home, "tmp", "halo3-decomp-ref");
  if (existsSync(path.join(fallback, "source"))) return fallback;
  throw new Error("Set H3_SOURCE to the supplied C++ checkout (see README.md)");
}

function resolveLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const local = path.join(home, "tools", "emsdk", "upstream", "bin");
  if (existsSync(local)) return local;
  return "";
}

function extractSourceSlice(h3Source, relPath, start, end) {
  const filePath = path.join(h3Source, relPath);
  const body = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  let matches = 0;
  let pos = 0;
  while ((pos = body.indexOf(start, pos)) !== -1) {
    matches++;
    pos += start.length;
  }
  assert.equal(matches, 1, `expected one "${start}" in ${relPath}, found ${matches}`);
  const offset = body.indexOf(start);
  const rest = body.slice(offset);
  let n;
  if (end === "}") {
    n = rest.indexOf("\n}") + 2;
  } else if (end === "block") {
    const indent = body.slice(0, offset).split("\n").pop();
    assert.equal(indent.trim(), "", `unaligned ${start} in ${relPath}`);
    const marker = `\n${indent}}`;
    const idx = rest.indexOf(marker);
    assert.ok(idx >= 0, `unclosed ${start} in ${relPath}`);
    n = idx + marker.length;
  } else if (end === ";") {
    n = rest.indexOf(";") + 1;
  } else if (end === "") {
    n = rest.indexOf("\n");
  } else {
    n = rest.indexOf(end);
    assert.ok(n >= 0, `missing "${end}" after "${start}" in ${relPath}`);
  }
  return rest.slice(0, n);
}

function expandTemplates(h3Source, names) {
  let unit = "";
  for (const name of names) {
    const templatePath = path.join(nativeDir, name);
    unit += `#line 1 "${name}"\n`;
    const lines = readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.startsWith("// @source ")) {
        const [rel, start, end] = line.slice("// @source ".length).split("|");
        const fragment = extractSourceSlice(h3Source, rel, start, end);
        const fileBody = readFileSync(path.join(h3Source, rel), "utf8").replace(/\r\n/g, "\n");
        const startLine = fileBody.slice(0, fileBody.indexOf(start)).split("\n").length;
        unit += `#line ${startLine} "${rel}"\n${fragment}\n#line ${idx + 2} "${name}"\n`;
      } else {
        unit += `${line}\n`;
      }
    }
  }
  return unit;
}

// Build AmmoWeaponSpecC from exact sandbox_data.json weapon tag row.
function specFromTag(id, w, defId) {
  const mags = w.magazines || [];
  const hasMag = mags.length > 0 ? 1 : 0;
  const m0 = mags[0] || null;
  const loadedMax = m0 ? m0["rounds loaded maximum"] || 0 : 0;
  const totalMax = m0 ? m0["rounds total maximum"] || 0 : 0;
  const totalInit = m0 ? m0["rounds total initial"] || 0 : 0;
  const invMax = Math.max(0, totalMax - loadedMax);
  const brls = w.barrels || [];
  const trigs = w["new triggers"] || [];
  const t0 = trigs[0] || null;
  return {
    weapon_flags: w.flags >>> 0,
    reload_interrupt_mode: w["weapon type"] || 0,
    tracking_type: w.tracking?.["tracking type"] || 0,
    definition_id: defId,
    has_magazine: hasMag,
    mag_flags: m0 ? m0.flags >>> 0 : 0,
    rounds_recharged: m0 ? m0["rounds recharged"] || 0 : 0,
    rounds_total_initial: totalInit,
    rounds_total_maximum: totalMax,
    rounds_loaded_maximum: loadedMax,
    rounds_inventory_maximum: invMax,
    rounds_reload: m0 ? m0["rounds reloaded"] || 0 : 0,
    barrel_count: Math.min(2, brls.length),
    barrel_flags: [brls[0]?.flags >>> 0 || 0, brls[1]?.flags >>> 0 || 0],
    barrel_magazine_index: [
      brls[0] ? (brls[0].magazine ?? (hasMag ? 0 : -1)) : -1,
      brls[1] ? (brls[1].magazine ?? (hasMag ? 0 : -1)) : -1,
    ],
    barrel_minimum_rounds: [
      brls[0]?.["rounds per shot"] || 0,
      brls[1]?.["rounds per shot"] || 0,
    ],
    barrel_rounds_per_shot: [
      brls[0]?.["minimum rounds loaded"] || 0,
      brls[1]?.["minimum rounds loaded"] || 0,
    ],
    barrel_shots_minimum: [
      Math.max(1, brls[0]?.firing?.["shots per fire"]?.[0] || 1),
      Math.max(1, brls[1]?.firing?.["shots per fire"]?.[0] || 1),
    ],
    barrel_age_per_round: [
      brls[0]?.["age generated per round"] || 0,
      brls[1]?.["age generated per round"] || 0,
    ],
    barrel_campaign_age_per_round: [
      brls[0]?.["CAMPAIGN age generated per round"] || brls[0]?.["age generated per round"] || 0,
      brls[1]?.["CAMPAIGN age generated per round"] || brls[1]?.["age generated per round"] || 0,
    ],
    barrel_heat_per_round: [
      brls[0]?.["heat generated per round"] || 0,
      brls[1]?.["heat generated per round"] || 0,
    ],
    trigger_count: trigs.length > 0 ? 1 : 0,
    trigger_behavior: t0?.behavior || 0,
    charging_age_degeneration: t0?.charging?.["charged drain rate"] || 0,
    external_aging_amount: w["external aging amount"] || 0,
    campaign_external_aging_amount:
      w["campaign external aging amount"] || w["external aging amount"] || 0,
    heat_loss_age_scale: w["age heat recovery penalty"] || 0,
    overheated_threshold: w["overheated threshold"] || 0,
    chud_rounds_loaded_warning: loadedMax > 0 ? Math.max(1, Math.floor(loadedMax / 4)) : 0,
    chud_rounds_total_warning: loadedMax,
    chud_age_warning: 20,
  };
}

// Exact C ABI layout writers/readers matching AmmoWeaponSpecC / AmmoWeaponStateC / etc.
const SPEC_SIZE = 132;
function writeSpec(dv, base, s) {
  for (let i = 0; i < SPEC_SIZE; i++) dv.setUint8(base + i, 0);
  dv.setUint32(base + 0, s.weapon_flags >>> 0, true);
  dv.setInt16(base + 4, s.reload_interrupt_mode, true);
  dv.setInt16(base + 6, s.tracking_type, true);
  dv.setInt32(base + 8, s.definition_id, true);
  dv.setInt32(base + 12, s.has_magazine, true);
  dv.setUint32(base + 16, s.mag_flags >>> 0, true);
  dv.setInt16(base + 20, s.rounds_recharged, true);
  dv.setInt16(base + 22, s.rounds_total_initial, true);
  dv.setInt16(base + 24, s.rounds_total_maximum, true);
  dv.setInt16(base + 26, s.rounds_loaded_maximum, true);
  dv.setInt16(base + 28, s.rounds_inventory_maximum, true);
  dv.setInt16(base + 30, s.rounds_reload, true);
  dv.setInt32(base + 32, s.barrel_count, true);
  dv.setUint32(base + 36, s.barrel_flags[0] >>> 0, true);
  dv.setUint32(base + 40, s.barrel_flags[1] >>> 0, true);
  dv.setInt16(base + 44, s.barrel_magazine_index[0], true);
  dv.setInt16(base + 46, s.barrel_magazine_index[1], true);
  dv.setInt16(base + 48, s.barrel_minimum_rounds[0], true);
  dv.setInt16(base + 50, s.barrel_minimum_rounds[1], true);
  dv.setInt16(base + 52, s.barrel_rounds_per_shot[0], true);
  dv.setInt16(base + 54, s.barrel_rounds_per_shot[1], true);
  dv.setInt16(base + 56, s.barrel_shots_minimum[0], true);
  dv.setInt16(base + 58, s.barrel_shots_minimum[1], true);
  dv.setFloat32(base + 60, s.barrel_age_per_round[0], true);
  dv.setFloat32(base + 64, s.barrel_age_per_round[1], true);
  dv.setFloat32(base + 68, s.barrel_campaign_age_per_round[0], true);
  dv.setFloat32(base + 72, s.barrel_campaign_age_per_round[1], true);
  dv.setFloat32(base + 76, s.barrel_heat_per_round[0], true);
  dv.setFloat32(base + 80, s.barrel_heat_per_round[1], true);
  dv.setInt32(base + 84, s.trigger_count, true);
  dv.setInt16(base + 88, s.trigger_behavior, true);
  dv.setInt16(base + 90, 0, true);
  dv.setFloat32(base + 92, s.charging_age_degeneration, true);
  dv.setFloat32(base + 96, s.external_aging_amount, true);
  dv.setFloat32(base + 100, s.campaign_external_aging_amount, true);
  dv.setFloat32(base + 104, s.heat_loss_age_scale, true);
  dv.setFloat32(base + 108, s.overheated_threshold, true);
  dv.setInt32(base + 112, s.chud_rounds_loaded_warning, true);
  dv.setInt32(base + 116, s.chud_rounds_total_warning, true);
  dv.setInt32(base + 120, s.chud_age_warning, true);
}

const STATE_SIZE = 52;
function makeState(overrides = {}) {
  return {
    rounds_loaded: 0,
    rounds_inventory: 0,
    age: 0.0,
    heat: 0.0,
    overheated: 0,
    owner_held: 1,
    player_owned: 1,
    multiplayer: 1,
    infinite_ammo_setting: 1,
    weapon_pickup_allowed: 1,
    game_engine_active: 1,
    magazine_state: 0,
    magazine_ticks: 0,
    magazine_fire_id: -1,
    magazine_pending_reload: 0,
    trigger_state: 0,
    trigger_flags: 0,
    barrel_active_shots: [0, 0],
    control_flags: 0,
    weapon_state: 0,
    time_184: 0,
    linked_rounds_inventory: -1,
    ...overrides,
  };
}

function writeState(dv, base, st) {
  for (let i = 0; i < STATE_SIZE; i++) dv.setUint8(base + i, 0);
  dv.setInt32(base + 0, st.rounds_loaded, true);
  dv.setInt32(base + 4, st.rounds_inventory, true);
  dv.setFloat32(base + 8, st.age, true);
  dv.setFloat32(base + 12, st.heat, true);
  dv.setUint8(base + 16, st.overheated ? 1 : 0);
  dv.setUint8(base + 17, st.owner_held ? 1 : 0);
  dv.setUint8(base + 18, st.player_owned ? 1 : 0);
  dv.setUint8(base + 19, st.multiplayer ? 1 : 0);
  dv.setUint8(base + 20, st.infinite_ammo_setting);
  dv.setUint8(base + 21, st.weapon_pickup_allowed ? 1 : 0);
  dv.setUint8(base + 22, st.game_engine_active ? 1 : 0);
  dv.setUint8(base + 23, 0);
  dv.setInt16(base + 24, st.magazine_state, true);
  dv.setInt16(base + 26, st.magazine_ticks, true);
  dv.setInt16(base + 28, st.magazine_fire_id, true);
  dv.setInt16(base + 30, st.magazine_pending_reload, true);
  dv.setInt16(base + 32, st.trigger_state, true);
  dv.setUint8(base + 34, st.trigger_flags);
  dv.setUint8(base + 35, 0);
  dv.setInt16(base + 36, st.barrel_active_shots[0], true);
  dv.setInt16(base + 38, st.barrel_active_shots[1], true);
  dv.setUint16(base + 40, st.control_flags, true);
  dv.setInt16(base + 42, st.weapon_state, true);
  dv.setInt16(base + 44, st.time_184, true);
  dv.setInt32(base + 48, st.linked_rounds_inventory, true);
}

function readState(dv, base) {
  return {
    rounds_loaded: dv.getInt32(base + 0, true),
    rounds_inventory: dv.getInt32(base + 4, true),
    age: dv.getFloat32(base + 8, true),
    heat: dv.getFloat32(base + 12, true),
    overheated: dv.getUint8(base + 16),
    owner_held: dv.getUint8(base + 17),
    player_owned: dv.getUint8(base + 18),
    multiplayer: dv.getUint8(base + 19),
    infinite_ammo_setting: dv.getUint8(base + 20),
    weapon_pickup_allowed: dv.getUint8(base + 21),
    game_engine_active: dv.getUint8(base + 22),
    magazine_state: dv.getInt16(base + 24, true),
    magazine_ticks: dv.getInt16(base + 26, true),
    magazine_fire_id: dv.getInt16(base + 28, true),
    magazine_pending_reload: dv.getInt16(base + 30, true),
    trigger_state: dv.getInt16(base + 32, true),
    trigger_flags: dv.getUint8(base + 34),
    barrel_active_shots: [dv.getInt16(base + 36, true), dv.getInt16(base + 38, true)],
    control_flags: dv.getUint16(base + 40, true),
    weapon_state: dv.getInt16(base + 42, true),
    time_184: dv.getInt16(base + 44, true),
    linked_rounds_inventory: dv.getInt32(base + 48, true),
  };
}

function readHud(dv, base) {
  return {
    rounds_loaded: dv.getInt16(base + 0, true),
    rounds_loaded_max: dv.getInt16(base + 2, true),
    rounds_inventory_raw: dv.getInt16(base + 4, true),
    rounds_inventory_max: dv.getInt16(base + 6, true),
    rounds_total_chud: dv.getFloat32(base + 8, true),
    age_chud: dv.getFloat32(base + 12, true),
    heat: dv.getFloat32(base + 16, true),
    overheated: dv.getFloat32(base + 20, true),
    flashing_flags: dv.getUint32(base + 24, true),
    infinite_reserve: dv.getUint8(base + 28),
    infinite_age: dv.getUint8(base + 29),
    magazine_active: dv.getUint8(base + 30),
  };
}

function readMagStep(dv, base) {
  return {
    updated: dv.getInt32(base + 0, true),
    reload_submitted: dv.getInt32(base + 4, true),
    reload_finished: dv.getInt32(base + 8, true),
    reload_interrupted: dv.getInt32(base + 12, true),
  };
}

function readPickupResult(dv, base) {
  return {
    can_pickup: dv.getInt32(base + 0, true),
    primary: [dv.getUint8(base + 4), dv.getUint8(base + 5)],
    backpack: [dv.getUint8(base + 6), dv.getUint8(base + 7)],
  };
}

function writeSwatTraitsPod(dv, base, t) {
  dv.setUint8(base + 0, t.shield_vitality.damage_resistance);
  dv.setUint8(base + 1, t.shield_vitality.shield_recharge_rate);
  dv.setUint8(base + 2, t.shield_vitality.vampirism);
  dv.setUint8(base + 3, t.shield_vitality.headshot_immunity);
  dv.setUint8(base + 4, t.shield_vitality.shield_multiplier);
  dv.setUint8(base + 5, t.weapons.damage_modifier);
  dv.setInt8(base + 6, t.weapons.initial_primary_weapon);
  dv.setInt8(base + 7, t.weapons.initial_secondary_weapon);
  dv.setInt16(base + 8, t.weapons.grenade_count, true);
  dv.setUint8(base + 10, t.weapons.recharging_grenades);
  dv.setUint8(base + 11, t.weapons.infinite_ammo);
  dv.setUint8(base + 12, t.weapons.weapon_pickup);
  dv.setUint8(base + 13, t.movement.speed);
  dv.setUint8(base + 14, t.movement.gravity);
  dv.setUint8(base + 15, t.movement.vehicle_usage);
  dv.setUint8(base + 16, t.appearance.active_camo);
  dv.setUint8(base + 17, t.appearance.waypoint);
  dv.setUint8(base + 18, t.appearance.aura);
  dv.setUint8(base + 19, t.appearance.forced_change_color);
  dv.setUint16(base + 20, t.sensors.motion_tracker, true);
  dv.setUint16(base + 22, t.sensors.motion_tracker_range, true);
}

mkdirSync(workDir, { recursive: true });
const h3Source = resolveH3Source();
const llvmBin = resolveLlvmBin();
const clang = llvmBin ? path.join(llvmBin, "clang++") : "clang++";
const wasmLd = llvmBin ? path.join(llvmBin, "wasm-ld") : "wasm-ld";

// 1. Compile swat.cpp.in + ammo_traits.cpp.in into a standalone WASM source oracle.
const rtCpp = path.join(workDir, "ammo_runtime.cpp");
const rtObj = path.join(workDir, "ammo_runtime.o");
const rtWasm = path.join(workDir, "ammo_runtime.wasm");
writeFileSync(rtCpp, expandTemplates(h3Source, ["swat.cpp.in", "ammo_traits.cpp.in"]));
execFileSync(
  clang,
  [
    "--target=wasm32-unknown-unknown",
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
    rtCpp,
    "-o",
    rtObj,
  ],
  { stdio: "inherit" }
);
execFileSync(
  wasmLd,
  [
    "--no-entry",
    "--export-all",
    "--allow-undefined",
    "--initial-memory=2097152",
    "--max-memory=2097152",
    rtObj,
    "-o",
    rtWasm,
  ],
  { stdio: "inherit" }
);

const { instance } = await WebAssembly.instantiate(readFileSync(rtWasm), {});
const rt = instance.exports;
const dv = new DataView(rt.memory.buffer);

// Scratch arena in high WASM memory well above .bss/.data.
const BASE = 524288;
const P_SPEC0 = BASE + 0;
const P_SPEC1 = BASE + 256;
const P_SPEC2 = BASE + 512;
const P_ST0 = BASE + 1024;
const P_ST1 = BASE + 1280;
const P_ST2 = BASE + 1536;
const P_HUD = BASE + 2048;
const P_MAG_OUT = BASE + 2304;
const P_PICKUP_OUT = BASE + 2560;
const P_DEL_OUT = BASE + 2816;
const P_SWAT_BASE = BASE + 3072;
const P_SWAT_LEADER = BASE + 3136;
const P_SWAT_PU = BASE + 3200;
const P_SWAT_RESP = BASE + 3264;
const P_SWAT_OUT = BASE + 3328;
const P_SWAT_RES = BASE + 3392;

// Load exact supplied sandbox_data.json.
const sandboxData = JSON.parse(
  readFileSync(path.join(root, "web", "assets", "sandbox_data.json"), "utf8")
);
const weaponIds = Object.keys(sandboxData.weapons);
const specs = {};
weaponIds.forEach((id, idx) => {
  specs[id] = specFromTag(id, sandboxData.weapons[id], idx);
});

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
}

// =========================================================================
// SECTION A: SWAT Variant & Trait Resolution Oracle (Team SWAT, FFA SWAT, Non-SWAT)
// =========================================================================
check("SWAT Team & FFA variant traits grant infinite ammo (m_infinite_ammo == 2)", () => {
  for (const key of ["team", "ffa"]) {
    const v = sandboxData.swat[key];
    assert.equal(v.map_override.base_player_traits.weapons.infinite_ammo, 2, `${key} raw trait == 2`);
    assert.equal(v.resolved.infinite_ammo, true, `${key} resolved infinite_ammo == true`);

    writeSwatTraitsPod(dv, P_SWAT_BASE, v.map_override.base_player_traits);
    writeSwatTraitsPod(dv, P_SWAT_LEADER, v.slayer.leader_traits);
    writeSwatTraitsPod(dv, P_SWAT_PU, v.map_override.red_powerup_traits);
    writeSwatTraitsPod(dv, P_SWAT_RESP, v.respawn.respawn_player_traits);
    rt.h3_swat_assemble_traits(P_SWAT_BASE, P_SWAT_LEADER, 1, P_SWAT_PU, 1, P_SWAT_RESP, 1, P_SWAT_OUT);
    rt.h3_swat_evaluate_traits(P_SWAT_OUT, P_SWAT_RES);
    const resolvedInf = dv.getUint8(P_SWAT_RES + 34); // offset of infinite_ammo in SwatResolvedTraitsC
    assert.equal(resolvedInf, 1, `${key} assembled traits keep infinite_ammo enabled`);

    // Verify game_engine_player_has_infinite_ammo ownership + multiplayer gates.
    writeState(dv, P_ST0, makeState({ infinite_ammo_setting: 2, owner_held: 1, player_owned: 1, multiplayer: 1 }));
    assert.equal(rt.h3_ammo_player_has_infinite_ammo(P_ST0), 1, `${key} held MP player -> infinite`);
    writeState(dv, P_ST0, makeState({ infinite_ammo_setting: 2, owner_held: 0, player_owned: 0, multiplayer: 1 }));
    assert.equal(rt.h3_ammo_player_has_infinite_ammo(P_ST0), 0, `${key} ground weapon -> NOT infinite`);
    writeState(dv, P_ST0, makeState({ infinite_ammo_setting: 2, owner_held: 1, player_owned: 1, multiplayer: 0 }));
    assert.equal(rt.h3_ammo_player_has_infinite_ammo(P_ST0), 0, `${key} non-MP -> NOT infinite`);
    writeState(dv, P_ST0, makeState({ infinite_ammo_setting: 1, owner_held: 1, player_owned: 1, multiplayer: 1 }));
    assert.equal(rt.h3_ammo_player_has_infinite_ammo(P_ST0), 0, "non-SWAT disabled(1) -> NOT infinite");
    writeState(dv, P_ST0, makeState({ infinite_ammo_setting: 0, owner_held: 1, player_owned: 1, multiplayer: 1 }));
    assert.equal(rt.h3_ammo_player_has_infinite_ammo(P_ST0), 0, "non-SWAT unchanged(0) -> NOT infinite");
  }
});

// =========================================================================
// SECTION B: Ordinary Ballistic Weapons (BR, Magnum, AR, Sniper, Rockets, Dual-Wield, Discard-Loaded)
// =========================================================================
check("SWAT Battle Rifle & Magnum: firing still consumes loaded mag; reload is infinite without draining reserve", () => {
  for (const id of ["battle_rifle", "magnum", "assault_rifle", "sniper_rifle", "rocket_launcher", "needler"]) {
    const sp = specs[id];
    writeSpec(dv, P_SPEC0, sp);
    assert.equal(rt.h3_ammo_is_age_based(P_SPEC0), 0, `${id} is magazine-based`);

    // Ordinary mode (non-SWAT): fire 1 shot, reload consumes 1 reserve.
    const initLoaded = sp.rounds_loaded_maximum;
    const initReserve = sp.rounds_total_initial - initLoaded;
    writeState(dv, P_ST0, makeState({ rounds_loaded: initLoaded, rounds_inventory: initReserve, infinite_ammo_setting: 1 }));
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 1, `${id} normal fires`);
    let st = readState(dv, P_ST0);
    assert.equal(st.rounds_loaded, initLoaded - 1, `${id} normal decrements loaded`);
    assert.equal(st.rounds_inventory, initReserve, `${id} firing does not touch reserve`);
    rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
    st = readState(dv, P_ST0);
    assert.equal(st.rounds_loaded, initLoaded, `${id} normal reload refills`);
    assert.equal(st.rounds_inventory, initReserve - 1, `${id} normal reload consumes reserve`);

    // Ordinary mode with 0 loaded & 0 reserve -> cannot fire, cannot start reload.
    writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, infinite_ammo_setting: 1 }));
    assert.equal(rt.h3_ammo_can_be_fired(P_SPEC0, P_ST0), 0, `${id} normal empty cannot fire`);
    assert.equal(rt.h3_ammo_barrel_check_for_reload(P_SPEC0, P_ST0, 0), 0, `${id} normal empty no auto-reload`);
    assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 30, 15, 20), 0, `${id} normal empty cannot reload`);

    // SWAT infinite ammo: firing STILL decrements loaded (NOT bottomless clip!).
    writeState(dv, P_ST0, makeState({ rounds_loaded: initLoaded, rounds_inventory: initReserve, infinite_ammo_setting: 2 }));
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 1, `${id} SWAT fires`);
    st = readState(dv, P_ST0);
    assert.equal(st.rounds_loaded, initLoaded - 1, `${id} SWAT still decrements rounds_loaded`);
    assert.equal(st.rounds_inventory, initReserve, `${id} SWAT reserve unchanged`);

    // SWAT infinite ammo reload with reserve == 0 STILL reloads to full and leaves reserve == 0!
    writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, infinite_ammo_setting: 2 }));
    assert.equal(rt.h3_ammo_can_be_fired(P_SPEC0, P_ST0), 1, `${id} SWAT empty mag still weapon_can_be_fired`);
    assert.equal(rt.h3_ammo_barrel_check_for_reload(P_SPEC0, P_ST0, 0), 1, `${id} SWAT empty triggers auto-reload`);
    assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 30, 15, 20), 1, `${id} SWAT reload allowed at 0 reserve`);
    rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
    st = readState(dv, P_ST0);
    assert.equal(st.rounds_loaded, initLoaded, `${id} SWAT reload refills to loaded_max`);
    assert.equal(st.rounds_inventory, 0, `${id} SWAT reload does not mutate reserve`);
  }
});

check("Dual-wield linked inventory rounds: normal drains twin reserve; infinite ammo leaves both untouched", () => {
  const sp = specs.magnum;
  writeSpec(dv, P_SPEC0, sp);
  // Normal mode: primary has 0 loaded, 3 reserve; linked twin has 10 reserve -> reload needs 8 -> takes 3 + 5.
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 0,
    rounds_inventory: 3,
    linked_rounds_inventory: 10,
    infinite_ammo_setting: 1,
  }));
  rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
  let st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 8, "normal dual reload pulls across both hands");
  assert.equal(st.rounds_inventory, 0, "primary reserve drained");
  assert.equal(st.linked_rounds_inventory, 5, "linked twin reserve drained by 5");

  // SWAT infinite ammo: neither primary nor linked twin reserve is touched.
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 0,
    rounds_inventory: 3,
    linked_rounds_inventory: 10,
    infinite_ammo_setting: 2,
  }));
  rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
  st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 8, "SWAT dual reload fills magazine");
  assert.equal(st.rounds_inventory, 3, "SWAT dual primary reserve preserved");
  assert.equal(st.linked_rounds_inventory, 10, "SWAT dual twin reserve preserved");
});

check("discard_loaded magazine flag (bit 0) still zeroes rounds_loaded before adding rounds_reload under infinite ammo", () => {
  const sp = { ...specs.battle_rifle, mag_flags: 1, rounds_reload: 10 };
  writeSpec(dv, P_SPEC0, sp);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 20, rounds_inventory: 0, infinite_ammo_setting: 2 }));
  rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
  const st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 10, "discard_loaded zeroes 20 -> 0 then adds rounds_reload=10");
  assert.equal(st.rounds_inventory, 0);
});

// =========================================================================
// SECTION C: Shell-by-Shell Reload (Shotgun)
// =========================================================================
check("Shotgun shell-by-shell reload loop continues with 0 reserve under infinite ammo and respects fire interrupt", () => {
  const sp = specs.shotgun;
  writeSpec(dv, P_SPEC0, sp);
  assert.equal(sp.reload_interrupt_mode, 1);
  assert.equal(sp.rounds_reload, 1);
  assert.equal(sp.rounds_loaded_maximum, 6);

  // Normal mode: loaded=4, reserve=1 -> enters stage 2, loads 1 shell to 5, reserve=0 -> finishes!
  writeState(dv, P_ST0, makeState({ rounds_loaded: 4, rounds_inventory: 1, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 1, 1, 1), 1);
  assert.equal(readState(dv, P_ST0).magazine_state, 2, "shotgun enters stage 2");
  // Tick stage 2 end -> submits continue (stage 3)
  rt.h3_ammo_step_magazine_update(P_SPEC0, P_ST0, 0, 0, 30, P_MAG_OUT);
  assert.equal(readMagStep(dv, P_MAG_OUT).reload_submitted, 1, "normal shotgun submits continue when reserve > 0");
  // Enter stage 3 with 1 tick & fire_id=1 -> loads 1 shell, reserve -> 0 -> finishes!
  assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 1, 1, 1), 1);
  assert.equal(readState(dv, P_ST0).magazine_state, 3);
  rt.h3_ammo_step_magazine_update(P_SPEC0, P_ST0, 0, 0, 30, P_MAG_OUT);
  let st = readState(dv, P_ST0);
  let mo = readMagStep(dv, P_MAG_OUT);
  assert.equal(st.rounds_loaded, 5);
  assert.equal(st.rounds_inventory, 0);
  assert.equal(mo.reload_submitted, 0, "normal shotgun stops at reserve == 0");
  assert.equal(mo.reload_finished, 1);

  // SWAT infinite ammo: loaded=4, reserve=0 -> loads 4->5 and CONTINUES to 6!
  writeState(dv, P_ST0, makeState({ rounds_loaded: 4, rounds_inventory: 0, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 1, 1, 1), 1, "SWAT shotgun starts at 0 reserve");
  rt.h3_ammo_step_magazine_update(P_SPEC0, P_ST0, 0, 0, 30, P_MAG_OUT);
  assert.equal(readMagStep(dv, P_MAG_OUT).reload_submitted, 1, "SWAT shotgun continues from enter at 0 reserve");
  assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 1, 1, 1), 1);
  rt.h3_ammo_step_magazine_update(P_SPEC0, P_ST0, 0, 0, 30, P_MAG_OUT);
  st = readState(dv, P_ST0);
  mo = readMagStep(dv, P_MAG_OUT);
  assert.equal(st.rounds_loaded, 5);
  assert.equal(st.rounds_inventory, 0);
  assert.equal(mo.reload_submitted, 1, "SWAT shotgun submits next shell while loaded < 6 even with reserve == 0");

  // Fire interrupt stops continuation even under infinite ammo!
  assert.equal(rt.h3_ammo_can_start_or_continue_reload(P_SPEC0, P_ST0, 1, 1, 1), 1);
  rt.h3_ammo_step_magazine_update(P_SPEC0, P_ST0, 1, 0, 30, P_MAG_OUT);
  mo = readMagStep(dv, P_MAG_OUT);
  assert.equal(readState(dv, P_ST0).rounds_loaded, 6);
  assert.equal(mo.reload_submitted, 0);
  assert.equal(mo.reload_finished, 1);
  assert.equal(mo.reload_interrupted, 1);
});

// =========================================================================
// SECTION D: Original Weapon-Specific Exceptions (Turrets, Age Weapons, Heat, Sword, Hammer, Laser)
// =========================================================================
check("Detached turret magazines (machinegun_turret, plasma_cannon, missile_pod): rounds_reload == 0 still depletes under infinite ammo!", () => {
  for (const id of ["machinegun_turret", "plasma_cannon", "missile_pod"]) {
    const sp = specs[id];
    assert.equal(sp.rounds_reload, 0, `${id} tag has rounds_reload == 0`);
    writeSpec(dv, P_SPEC0, sp);
    assert.equal(rt.h3_ammo_is_age_based(P_SPEC0), 0, `${id} is magazine-based`);

    // Under SWAT infinite ammo, firing decrements rounds_loaded down to 0 and reload adds 0!
    writeState(dv, P_ST0, makeState({ rounds_loaded: 1, rounds_inventory: 0, infinite_ammo_setting: 2 }));
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 1, `${id} fires final round`);
    assert.equal(readState(dv, P_ST0).rounds_loaded, 0, `${id} reaches 0 loaded`);
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 0, `${id} cannot fire at 0 loaded`);
    rt.h3_ammo_apply_reload_transfer(P_SPEC0, P_ST0);
    assert.equal(readState(dv, P_ST0).rounds_loaded, 0, `${id} reload adds rounds_reload==0 so turret stays empty!`);
  }
});

check("Flamethrower, Plasma Rifle, Brute Plasma Rifle, Beam Rifle, Sentinel Beam: infinite battery, heat STILL accumulates", () => {
  for (const id of ["flamethrower", "plasma_rifle", "plasma_rifle_red", "beam_rifle", "sentinel_gun"]) {
    const sp = specs[id];
    writeSpec(dv, P_SPEC0, sp);
    assert.equal(rt.h3_ammo_is_age_based(P_SPEC0), 1, `${id} is age-based`);

    // Normal mode: age increases, heat increases.
    writeState(dv, P_ST0, makeState({ age: 0.0, heat: 0.0, infinite_ammo_setting: 1 }));
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 1);
    let st = readState(dv, P_ST0);
    assert.ok(Math.abs(st.age - sp.barrel_age_per_round[0]) < 1e-5, `${id} normal ages by ${sp.barrel_age_per_round[0]}`);
    assert.ok(Math.abs(st.heat - sp.barrel_heat_per_round[0]) < 1e-5, `${id} normal heats by ${sp.barrel_heat_per_round[0]}`);

    // SWAT infinite ammo: age stays 0.0, heat STILL increases!
    writeState(dv, P_ST0, makeState({ age: 0.0, heat: 0.0, infinite_ammo_setting: 2 }));
    assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 0, 1, 0, 30), 1);
    st = readState(dv, P_ST0);
    assert.equal(st.age, 0.0, `${id} SWAT age stays 0.0`);
    assert.ok(Math.abs(st.heat - sp.barrel_heat_per_round[0]) < 1e-5, `${id} SWAT heat STILL increases!`);
  }
});

check("Plasma Pistol: charged-hold degeneration skipped under infinite ammo; overcharge still generates heat=1.0", () => {
  const sp = specs.plasma_pistol;
  writeSpec(dv, P_SPEC0, sp);
  assert.equal(rt.h3_ammo_is_age_based(P_SPEC0), 1);

  // Normal mode: holding charge drains 0.03 / 30 = 0.001 per tick, and releases at age >= 1.0.
  writeState(dv, P_ST0, makeState({ age: 0.5, trigger_state: 2, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_step_charged_hold_age(P_SPEC0, P_ST0, 30), 1);
  assert.ok(Math.abs(readState(dv, P_ST0).age - 0.501) < 1e-5, "normal PP hold drains 0.001/tick");

  writeState(dv, P_ST0, makeState({ age: 0.9995, trigger_state: 2, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_step_charged_hold_age(P_SPEC0, P_ST0, 30), 2, "normal PP hold depletes & releases at 1.0");
  assert.equal(readState(dv, P_ST0).age, 1.0);

  // SWAT infinite ammo: holding charge does NOT drain and never releases from depletion.
  writeState(dv, P_ST0, makeState({ age: 0.9995, trigger_state: 2, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_step_charged_hold_age(P_SPEC0, P_ST0, 30), 0, "SWAT PP hold does not drain");
  assert.ok(Math.abs(readState(dv, P_ST0).age - 0.9995) < 1e-5);

  // Overcharge shot (barrel 1): normal ages +0.15 & heat=1.0; SWAT ages +0.0 & heat=1.0!
  writeState(dv, P_ST0, makeState({ age: 0.0, heat: 0.0, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 1, 1, 0, 30), 1);
  let st = readState(dv, P_ST0);
  assert.ok(Math.abs(st.age - 0.15) < 1e-5);
  assert.equal(st.heat, 1.0);

  writeState(dv, P_ST0, makeState({ age: 0.0, heat: 0.0, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 1, 1, 0, 30), 1);
  st = readState(dv, P_ST0);
  assert.equal(st.age, 0.0, "SWAT PP overcharge does not drain battery");
  assert.equal(st.heat, 1.0, "SWAT PP overcharge still overheats (heat == 1.0)");
});

check("Spartan Laser: barrel flag bit 15 first-shot 5x age + type-7 active-barrel depletion exception + SWAT infinite battery", () => {
  const sp = specs.spartan_laser;
  writeSpec(dv, P_SPEC0, sp);
  assert.equal(sp.reload_interrupt_mode, 7);
  assert.ok((sp.barrel_flags[1] & (1 << 15)) !== 0, "spartan_laser barrel 1 has bit 15");

  // Normal mode: first_shot drains 5 * 0.04 = 0.20, second tick drains 0.0.
  writeState(dv, P_ST0, makeState({ age: 0.8, heat: 0.0, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 1, 1, 0, 30), 1);
  let st = readState(dv, P_ST0);
  assert.equal(st.age, 1.0, "5th laser shot clamps age to 1.0 via 0.0001f threshold");
  assert.equal(st.heat, 1.0);

  // Type-7 exception in weapon_has_infinite_ammo (depletion check): while barrel 1 is active, NOT depleted yet!
  writeState(dv, P_ST0, makeState({ age: 1.0, barrel_active_shots: [0, 3], infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_is_depleted(P_SPEC0, P_ST0), 0, "type-7 active heating barrel not yet depleted");
  writeState(dv, P_ST0, makeState({ age: 1.0, barrel_active_shots: [0, 0], infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_is_depleted(P_SPEC0, P_ST0), 1, "type-7 idle at age==1.0 is depleted");

  // SWAT infinite ammo: age stays 0.0, heat still hits 1.0; even picked up at age==1.0 is NOT depleted!
  writeState(dv, P_ST0, makeState({ age: 1.0, heat: 0.0, barrel_active_shots: [0, 0], infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_get_age(P_SPEC0, P_ST0), 0.0);
  assert.equal(rt.h3_ammo_is_depleted(P_SPEC0, P_ST0), 0);
  assert.equal(rt.h3_ammo_fire_barrel(P_SPEC0, P_ST0, 1, 1, 0, 30), 1);
  st = readState(dv, P_ST0);
  assert.equal(st.age, 1.0, "stored age untouched under infinite ammo");
  assert.equal(st.heat, 1.0, "SWAT laser still heats to 1.0");
});

check("Energy Sword (weapon_report_kill) & Gravity Hammer/Golf Club (effects_weapon_age_external): infinite battery + depleted pickup override", () => {
  // Energy Sword
  writeSpec(dv, P_SPEC0, specs.energy_blade);
  assert.equal(rt.h3_ammo_is_age_based(P_SPEC0), 1);
  writeState(dv, P_ST0, makeState({ age: 0.9, infinite_ammo_setting: 1 }));
  const depletedEffect = rt.h3_ammo_apply_kill_age(P_SPEC0, P_ST0, 0);
  assert.equal(depletedEffect, 1, "normal sword 10th kill triggers depleted effect");
  assert.equal(readState(dv, P_ST0).age, 1.0);
  assert.equal(rt.h3_ammo_is_depleted(P_SPEC0, P_ST0), 1);

  // Same depleted sword held by SWAT infinite-ammo player: weapon_get_age == 0.0, NOT depleted, kill does not age!
  writeState(dv, P_ST0, makeState({ age: 1.0, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_get_age(P_SPEC0, P_ST0), 0.0);
  assert.equal(rt.h3_ammo_is_depleted(P_SPEC0, P_ST0), 0);
  assert.equal(rt.h3_ammo_can_be_fired(P_SPEC0, P_ST0), 1);

  writeState(dv, P_ST0, makeState({ age: 0.2, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_apply_kill_age(P_SPEC0, P_ST0, 0), 0);
  assert.ok(Math.abs(readState(dv, P_ST0).age - 0.2) < 1e-6, "SWAT sword kill preserves stored age");

  // Gravity Hammer & Golf Club
  for (const id of ["gravity_hammer", "golf_club"]) {
    writeSpec(dv, P_SPEC0, specs[id]);
    writeState(dv, P_ST0, makeState({ age: 0.0, infinite_ammo_setting: 1 }));
    assert.equal(rt.h3_ammo_apply_external_age(P_SPEC0, P_ST0), 0);
    assert.ok(Math.abs(readState(dv, P_ST0).age - 0.0835) < 1e-4, `${id} normal swing ages 0.0835`);

    writeState(dv, P_ST0, makeState({ age: 0.0, infinite_ammo_setting: 2 }));
    assert.equal(rt.h3_ammo_apply_external_age(P_SPEC0, P_ST0), 0);
    assert.equal(readState(dv, P_ST0).age, 0.0, `${id} SWAT swing does not age`);
  }
});

// =========================================================================
// SECTION E: Remaining Ammo, Pickups, Drops & Swap Cases
// =========================================================================
check("Empty weapon pickup (unit_can_pickup_weapon): blocked in normal mode, allowed in SWAT infinite ammo; respects weapon_pickup_allowed", () => {
  writeSpec(dv, P_SPEC0, specs.sniper_rifle);
  writeSpec(dv, P_SPEC1, specs.battle_rifle);
  // Empty ground sniper (0 loaded, 0 reserve), player holds BR.
  writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, owner_held: 0, player_owned: 0 }));
  writeState(dv, P_ST1, makeState({ rounds_loaded: 36, rounds_inventory: 72, infinite_ammo_setting: 1 }));

  // Normal mode -> CANNOT pick up empty sniper!
  assert.equal(
    rt.h3_ammo_can_pickup_weapon(P_SPEC0, P_ST0, P_SPEC1, P_ST1, 0, 0, 1, 0, 1, 1, 1, 0, P_PICKUP_OUT),
    0,
    "normal mode rejects empty ground weapon"
  );
  // SWAT infinite ammo -> CAN pick up empty sniper!
  assert.equal(
    rt.h3_ammo_can_pickup_weapon(P_SPEC0, P_ST0, P_SPEC1, P_ST1, 0, 0, 1, 0, 1, 2, 1, 0, P_PICKUP_OUT),
    1,
    "SWAT infinite ammo allows picking up empty ground weapon"
  );
  assert.equal(readPickupResult(dv, P_PICKUP_OUT).can_pickup, 1);

  // Disabling weapon_pickup trait blocks pickup even under infinite ammo!
  assert.equal(
    rt.h3_ammo_can_pickup_weapon(P_SPEC0, P_ST0, P_SPEC1, P_ST1, 0, 0, 1, 0, 1, 2, 0, 0, P_PICKUP_OUT),
    0,
    "weapon_pickup_allowed == false blocks pickup"
  );
});

check("Walk-over ammo pickup (weapon_handle_potential_inventory_item): exact finite reserve transfer & dual-wieldable ground exception", () => {
  // Battle Rifle (non-dual): held has 72/108 reserve; ground has 36 loaded + 72 reserve -> takes 36, ground keeps 72 (not deleted).
  writeSpec(dv, P_SPEC0, specs.battle_rifle);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 36, rounds_inventory: 72, infinite_ammo_setting: 2 }));
  writeState(dv, P_ST1, makeState({ rounds_loaded: 36, rounds_inventory: 72, owner_held: 0, player_owned: 0 }));
  const pickedBr = rt.h3_ammo_pickup_ammo(P_SPEC0, P_ST0, P_ST1, 1, P_DEL_OUT);
  assert.equal(pickedBr, 36);
  assert.equal(readState(dv, P_ST0).rounds_inventory, 108, "held BR topped up to inv_max=108");
  assert.equal(readState(dv, P_ST1).rounds_inventory, 36, "ground BR reserve reduced by 36");
  assert.equal(dv.getInt32(P_DEL_OUT, true), 0, "ground BR not deleted while rounds remain");

  // Dual-wieldable Magnum: walk-over only takes ground reserve (never ground loaded), and never deletes dual-wieldable weapon.
  writeSpec(dv, P_SPEC0, specs.magnum);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 8, rounds_inventory: 0, infinite_ammo_setting: 1 }));
  writeState(dv, P_ST1, makeState({ rounds_loaded: 8, rounds_inventory: 16, owner_held: 0, player_owned: 0 }));
  const pickedMag = rt.h3_ammo_pickup_ammo(P_SPEC0, P_ST0, P_ST1, 1, P_DEL_OUT);
  assert.equal(pickedMag, 16, "dual-wieldable ground pickup only takes reserve (16), keeping loaded (8)");
  assert.equal(readState(dv, P_ST1).rounds_loaded, 8);
  assert.equal(readState(dv, P_ST1).rounds_inventory, 0);
  assert.equal(dv.getInt32(P_DEL_OUT, true), 0, "dual-wieldable ground weapon is not deleted on ammo scavenge");
});

check("Drop weapon action (unit_inventory_drop_weapon): empty/depleted deleted in normal mode, dropped intact in SWAT infinite ammo", () => {
  // Non-dual BR empty (0 loaded, 0 reserve)
  writeSpec(dv, P_SPEC0, specs.battle_rifle);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_drop_weapon_action(P_SPEC0, P_ST0, DROP_TYPE_DROP), DROP_TYPE_DELETE, "normal empty BR deleted on drop");

  writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_drop_weapon_action(P_SPEC0, P_ST0, DROP_TYPE_DROP), DROP_TYPE_DROP, "SWAT empty BR dropped (not deleted)");

  // Dual-wieldable Magnum empty: preserved in BOTH normal & SWAT!
  writeSpec(dv, P_SPEC0, specs.magnum);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 0, rounds_inventory: 0, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_drop_weapon_action(P_SPEC0, P_ST0, DROP_TYPE_DROP_DUAL), DROP_TYPE_DROP_DUAL, "empty dual Magnum dropped");

  // Depleted Sword (age=1.0): deleted in normal mode, dropped in SWAT infinite ammo!
  writeSpec(dv, P_SPEC0, specs.energy_blade);
  writeState(dv, P_ST0, makeState({ age: 1.0, infinite_ammo_setting: 1 }));
  assert.equal(rt.h3_ammo_drop_weapon_action(P_SPEC0, P_ST0, DROP_TYPE_DROP), DROP_TYPE_DELETE, "normal depleted sword deleted");
  writeState(dv, P_ST0, makeState({ age: 1.0, infinite_ammo_setting: 2 }));
  assert.equal(rt.h3_ammo_drop_weapon_action(P_SPEC0, P_ST0, DROP_TYPE_DROP), DROP_TYPE_DROP, "SWAT sword dropped");
});

check("Swap & reload interrupt cases: put-away cancel vs 0.1s (3-tick) grace window & dual steal_goodies", () => {
  writeSpec(dv, P_SPEC0, specs.battle_rifle);

  // Swap put-away cancel (use_grace_window=0): cancels reload without refilling even if fire_id==1.
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 12,
    rounds_inventory: 0,
    magazine_state: 1,
    magazine_ticks: 10,
    magazine_fire_id: 1,
    infinite_ammo_setting: 2,
  }));
  assert.equal(rt.h3_ammo_interrupt_reload(P_SPEC0, P_ST0, 0, 0, 30), 0, "swap put-away does not transfer");
  let st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 12);
  assert.equal(st.magazine_state, 0);

  // Grace window interrupt at fire_id=4 (> 3 ticks at 30 Hz): cancels without transfer.
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 12,
    rounds_inventory: 0,
    magazine_state: 1,
    magazine_ticks: 10,
    magazine_fire_id: 4,
    infinite_ammo_setting: 2,
  }));
  assert.equal(rt.h3_ammo_interrupt_reload(P_SPEC0, P_ST0, 1, 1, 30), 0, "outside 3-tick grace window does not transfer");
  assert.equal(readState(dv, P_ST0).rounds_loaded, 12);

  // Grace window interrupt at fire_id=3 (<= 3 ticks at 30 Hz) under SWAT infinite ammo with reserve==0: COMPLETES reload!
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 12,
    rounds_inventory: 0,
    magazine_state: 1,
    magazine_ticks: 10,
    magazine_fire_id: 3,
    infinite_ammo_setting: 2,
  }));
  assert.equal(rt.h3_ammo_interrupt_reload(P_SPEC0, P_ST0, 1, 1, 30), 1, "inside 3-tick grace window completes reload");
  st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 36, "SWAT grace-window reload refills to 36 even with 0 reserve");
  assert.equal(st.rounds_inventory, 0);

  // Same grace window in normal mode consumes reserve!
  writeState(dv, P_ST0, makeState({
    rounds_loaded: 12,
    rounds_inventory: 36,
    magazine_state: 1,
    magazine_ticks: 10,
    magazine_fire_id: 2,
    infinite_ammo_setting: 1,
  }));
  assert.equal(rt.h3_ammo_interrupt_reload(P_SPEC0, P_ST0, 1, 1, 30), 1);
  st = readState(dv, P_ST0);
  assert.equal(st.rounds_loaded, 36);
  assert.equal(st.rounds_inventory, 12, "normal grace-window reload consumes 24 reserve");

  // Drop/swap dual weapon: weapon_steal_goodies transfers reserve & better age to surviving hand.
  writeSpec(dv, P_SPEC0, specs.plasma_pistol);
  writeState(dv, P_ST0, makeState({ age: 0.7, infinite_ammo_setting: 1 }));
  writeState(dv, P_ST1, makeState({ age: 0.2, infinite_ammo_setting: 1 }));
  rt.h3_ammo_steal_goodies(P_SPEC0, P_ST0, P_ST1);
  assert.ok(Math.abs(readState(dv, P_ST0).age - 0.2) < 1e-6, "keeper steals fresher battery on dual drop");
  assert.ok(Math.abs(readState(dv, P_ST1).age - 0.7) < 1e-6);
});

// =========================================================================
// SECTION F: HUD Oracle (weapon_build_weapon_interface_state + CHUD compute_weapon_update)
// =========================================================================
check("HUD oracle: SWAT shows real loaded mag + low-mag flash, -1/FLT_MAX infinite reserve & age, overheat flash preserved", () => {
  // 1. Battle Rifle normal vs SWAT
  writeSpec(dv, P_SPEC0, specs.battle_rifle);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 6, rounds_inventory: 0, infinite_ammo_setting: 1 }));
  rt.h3_ammo_build_hud_state(P_SPEC0, P_ST0, 0.0, P_HUD);
  let hud = readHud(dv, P_HUD);
  assert.equal(hud.rounds_loaded, 6);
  assert.equal(hud.rounds_inventory_raw, 0);
  assert.equal(hud.rounds_total_chud, 0.0);
  assert.equal(hud.infinite_reserve, 0);
  assert.ok((hud.flashing_flags & CHUD_FLASH_LOADED_LOW) !== 0, "normal low mag flashes");
  assert.ok((hud.flashing_flags & CHUD_FLASH_RESERVE_LOW) !== 0, "normal 0 reserve flashes");

  writeState(dv, P_ST0, makeState({ rounds_loaded: 6, rounds_inventory: 0, infinite_ammo_setting: 2 }));
  rt.h3_ammo_build_hud_state(P_SPEC0, P_ST0, 0.0, P_HUD);
  hud = readHud(dv, P_HUD);
  assert.equal(hud.rounds_loaded, 6, "SWAT HUD still displays exact loaded rounds");
  assert.equal(hud.rounds_inventory_raw, -1, "SWAT interface_state sets rounds_inventory = -1");
  assert.equal(hud.rounds_total_chud, FLT_MAX, "SWAT CHUD maps -1 -> FLT_MAX (infinity glyph)");
  assert.equal(hud.infinite_reserve, 1);
  assert.ok((hud.flashing_flags & CHUD_FLASH_LOADED_LOW) !== 0, "SWAT low loaded mag STILL flashes");
  assert.equal(hud.flashing_flags & (CHUD_FLASH_RESERVE_LOW | CHUD_FLASH_RESERVE_EMPTY), 0, "SWAT reserve never flashes");

  // 2. Plasma Pistol normal vs SWAT (low stored age + overheated)
  writeSpec(dv, P_SPEC0, specs.plasma_pistol);
  writeState(dv, P_ST0, makeState({ age: 0.85, heat: 1.0, overheated: 1, infinite_ammo_setting: 1 }));
  rt.h3_ammo_build_hud_state(P_SPEC0, P_ST0, 0.0, P_HUD);
  hud = readHud(dv, P_HUD);
  assert.ok(Math.abs(hud.age_chud - 15.0) < 1e-3, "normal PP age_chud == 15%");
  assert.equal(hud.infinite_age, 0);
  assert.ok((hud.flashing_flags & CHUD_FLASH_AGE_LOW) !== 0, "normal low battery flashes");
  assert.ok((hud.flashing_flags & CHUD_FLASH_OVERHEATED) !== 0, "normal overheat flashes");

  writeState(dv, P_ST0, makeState({ age: 0.85, heat: 1.0, overheated: 1, infinite_ammo_setting: 2 }));
  rt.h3_ammo_build_hud_state(P_SPEC0, P_ST0, 0.0, P_HUD);
  hud = readHud(dv, P_HUD);
  assert.equal(hud.age_chud, FLT_MAX, "SWAT age_chud == FLT_MAX (infinity glyph)");
  assert.equal(hud.infinite_age, 1);
  assert.equal(hud.flashing_flags & (CHUD_FLASH_AGE_LOW | CHUD_FLASH_AGE_EMPTY), 0, "SWAT battery never flashes");
  assert.ok((hud.flashing_flags & CHUD_FLASH_OVERHEATED) !== 0, "SWAT overheat STILL flashes");

  // 3. Machine Gun Turret under SWAT: rounds_loaded is exact finite count and flashes low.
  writeSpec(dv, P_SPEC0, specs.machinegun_turret);
  writeState(dv, P_ST0, makeState({ rounds_loaded: 12, rounds_inventory: 0, infinite_ammo_setting: 2 }));
  rt.h3_ammo_build_hud_state(P_SPEC0, P_ST0, 0.0, P_HUD);
  hud = readHud(dv, P_HUD);
  assert.equal(hud.rounds_loaded, 12);
  assert.equal(hud.rounds_loaded_max, 400);
  assert.ok((hud.flashing_flags & CHUD_FLASH_LOADED_LOW) !== 0);
});

// =========================================================================
// SECTION G: Full All-28-Weapons Classification Audit + Full TU Compilation + integration.diff Check
// =========================================================================
check("All 28 sandbox_data.json weapons classify & behave consistently with original Halo 3 rules", () => {
  assert.equal(weaponIds.length, 28, "expected 28 weapons in sandbox_data.json");
  const expectedAgeBased = new Set([
    "beam_rifle",
    "plasma_pistol",
    "plasma_rifle",
    "plasma_rifle_red",
    "spartan_laser",
    "sentinel_gun",
    "energy_blade",
    "gravity_hammer",
    "flamethrower",
    "golf_club",
  ]);
  const expectedNonReloadableMags = new Set(["machinegun_turret", "plasma_cannon", "missile_pod"]);

  for (const id of weaponIds) {
    const sp = specs[id];
    writeSpec(dv, P_SPEC0, sp);
    const isAge = rt.h3_ammo_is_age_based(P_SPEC0) === 1;
    assert.equal(isAge, expectedAgeBased.has(id), `${id} age-based classification`);
    if (!isAge) {
      assert.ok(sp.rounds_loaded_maximum > 0, `${id} magazine weapon has loaded_max > 0`);
      if (expectedNonReloadableMags.has(id)) {
        assert.equal(sp.rounds_reload, 0, `${id} turret has rounds_reload == 0`);
      } else {
        assert.ok(sp.rounds_reload > 0, `${id} reloadable weapon has rounds_reload > 0`);
      }
    }
  }
});

check("Core + SWAT + ammo_traits translation unit compiles cleanly for both x86_64-pc-windows-msvc and wasm32-unknown-unknown", () => {
  const build = readFileSync(path.join(root, "crates/h3-sim/build.rs"), "utf8");
  const coreTemplates = Array.from(build.match(/for name in \[([^\]]+)/)[1]
    .matchAll(/"([^"]+\.cpp\.in)"/g), m => m[1]);
  assert.ok(coreTemplates.includes("ammo_traits.cpp.in"));
  const fullCpp = path.join(workDir, "full_source_port_verify.cpp");
  writeFileSync(fullCpp, expandTemplates(h3Source, coreTemplates));
  for (const target of ["x86_64-pc-windows-msvc", "wasm32-unknown-unknown"]) {
    const obj = path.join(workDir, `full_source_port_verify_${target}.o`);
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
        fullCpp,
        "-o",
        obj,
      ],
      { stdio: "pipe" }
    );
  }
});

check("Rust ammo_traits.rs compiles and passes native FFI layout + runtime parity check", () => {
  const rustDir = path.join(workDir, "rust_check");
  mkdirSync(rustDir, { recursive: true });
  const llvmAr = llvmBin ? path.join(llvmBin, "llvm-ar") : "llvm-ar";
  const nativeCpp = path.join(rustDir, "ammo_native.cpp");
  const nativeObj = path.join(rustDir, "ammo_native.o");
  const nativeLib = path.join(rustDir, "ammo_native.lib");
  writeFileSync(nativeCpp, expandTemplates(h3Source, ["ammo_traits.cpp.in"]));
  execFileSync(
    clang,
    [
      "--target=x86_64-pc-windows-msvc",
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
      nativeCpp,
      "-o",
      nativeObj,
    ],
    { stdio: "pipe" }
  );
  execFileSync(llvmAr, ["rcs", nativeLib, nativeObj], { stdio: "pipe" });

  const rsPath = path.join(root, "crates", "h3-sim", "src", "ammo_traits.rs").replace(/\\/g, "/");
  const harnessRs = path.join(rustDir, "harness.rs");
  const harnessExe = path.join(rustDir, "harness.exe");
  writeFileSync(
    harnessRs,
    `
#![allow(dead_code)]
mod clock { pub const TICK_HZ: f32 = 30.0; }
mod sandbox {
    #[derive(Clone, Debug, Default)]
    pub struct MagazineDef {
        pub rounds_initial: i32,
        pub rounds_max: i32,
        pub loaded_max: i32,
        pub discard_loaded: bool,
        pub rounds_reloaded: i32,
        pub shell_by_shell: bool,
    }
    #[derive(Clone, Debug, Default)]
    pub struct TriggerDef {
        pub behavior: u8,
        pub charged_drain_rate: f32,
    }
    #[derive(Clone, Debug, Default)]
    pub struct BarrelDef {
        pub flags: u32,
        pub shots_per_fire: [u8; 2],
        pub rounds_per_shot: i32,
        pub age_per_round: f32,
        pub heat_per_round: f32,
    }
    #[derive(Clone, Debug, Default)]
    pub struct MeleeDef { pub energy_per_strike: f32 }
    #[derive(Clone, Debug, Default)]
    pub struct WeaponDef {
        pub idx: usize,
        pub flags: u32,
        pub weapon_type: u8,
        pub tracking_type: u8,
        pub is_melee_only: bool,
        pub is_sword: bool,
        pub overheated_threshold: f32,
        pub magazines: Vec<MagazineDef>,
        pub triggers: Vec<TriggerDef>,
        pub barrels: Vec<BarrelDef>,
        pub melee: MeleeDef,
    }
}
mod swat {
    #[derive(Clone, Copy)]
    pub enum PowerupFlavor { Red, Blue, Yellow }
    #[derive(Clone, Copy)]
    pub struct ResolvedPlayerTraits { pub inf: bool }
    impl ResolvedPlayerTraits { pub fn infinite_ammo(&self) -> bool { self.inf } }
    pub struct SwatPlayerTraits { pub inf: bool }
    impl SwatPlayerTraits { pub fn evaluate(&self) -> ResolvedPlayerTraits { ResolvedPlayerTraits { inf: self.inf } } }
    pub struct SwatVariant { pub inf: bool }
    impl SwatVariant {
        pub fn assemble_traits(&self, _: bool, _: Option<PowerupFlavor>, _: bool) -> SwatPlayerTraits {
            SwatPlayerTraits { inf: self.inf }
        }
    }
    pub struct SwatPack { pub team: SwatVariant, pub ffa: SwatVariant }
    impl SwatPack {
        pub fn for_mode(&self, mode: u32) -> Option<&SwatVariant> {
            match mode { 6 => Some(&self.team), 7 => Some(&self.ffa), _ => None }
        }
    }
}
mod weapons {
    #[derive(Clone, Debug, Default)]
    pub struct WeaponInstance {
        pub mag_loaded: i32,
        pub reserve: i32,
        pub age: f32,
        pub heat: f32,
        pub overheated: bool,
        pub reload_ticks: u16,
        pub reload_stage: u8,
        pub charging: bool,
        pub laser_beam_ticks: u8,
    }
}
#[path = "${rsPath}"]
mod ammo_traits;

fn main() {
    use ammo_traits::*;
    use sandbox::*;
    use weapons::*;
    assert_eq!(std::mem::size_of::<WeaponAmmoSpec>(), 124);
    assert_eq!(std::mem::size_of::<WeaponAmmoState>(), 52);
    assert_eq!(std::mem::size_of::<WeaponHudAmmo>(), 32);

    let pack = swat::SwatPack { team: swat::SwatVariant { inf: true }, ffa: swat::SwatVariant { inf: true } };
    assert!(!unit_has_infinite_ammo(0, &pack, false, None, false));
    assert!(!unit_has_infinite_ammo(1, &pack, false, None, false));
    assert!(!unit_has_infinite_ammo(2, &pack, false, None, false));
    assert!(unit_has_infinite_ammo(6, &pack, false, None, false));
    assert!(unit_has_infinite_ammo(7, &pack, false, None, false));

    let br = WeaponDef {
        idx: 1,
        magazines: vec![MagazineDef {
            rounds_initial: 108, rounds_max: 144, loaded_max: 36,
            discard_loaded: false, rounds_reloaded: 36, shell_by_shell: false,
        }],
        triggers: vec![TriggerDef { behavior: 4, charged_drain_rate: 0.0 }],
        barrels: vec![BarrelDef { flags: 3584, shots_per_fire: [3, 3], rounds_per_shot: 1, age_per_round: 0.0, heat_per_round: 0.0 }],
        ..Default::default()
    };
    let spec = WeaponAmmoSpec::from_weapon_def(&br);
    let mut inst = WeaponInstance { mag_loaded: 0, reserve: 0, ..Default::default() };
    let mut st = WeaponAmmoState::from_instance(&inst, &br, true);
    apply_reload_transfer(&spec, &mut st);
    st.write_back(&mut inst);
    assert_eq!(inst.mag_loaded, 36);
    assert_eq!(inst.reserve, 0);
    let hud = build_hud_state(&spec, &st, 0.0);
    assert_eq!(hud.rounds_loaded, 36);
    assert_eq!(hud.rounds_inventory_raw, INFINITE_RESERVE_RAW);
    assert!(hud.has_infinite_reserve());
    assert_eq!(hud.rounds_total_chud, INFINITE_AMMO_CHUD_SENTINEL);
}
`
  );
  execFileSync(
    "rustc",
    [
      "--edition=2021",
      harnessRs,
      "-L",
      `native=${rustDir}`,
      "-l",
      "static=ammo_native",
      "-o",
      harnessExe,
    ],
    { stdio: "pipe" }
  );
  execFileSync(harnessExe, [], { stdio: "pipe" });
});

// Verify the same rule through the playable binary and through the CHUD slot.
const { loadSim, hud, json } = await import("./wasm_test.mjs");
const { HudWidgets } = await import("../web/src/widgets.js");
const playable = await loadSim();
const labels = [];
const widgets = new HudWidgets();
widgets.meta = json("widgets.json");
widgets._drawSprite = widgets._drawBallisticMeter = () => {};
widgets._drawText = (_ctx, _frame, _parent, _def, value) => labels.push(value);
for (const mode of [6, 7, 0]) {
  check("Release WASM reload cycle and CHUD for mode " + mode, () => {
    playable.sim_reset_match(0, mode, 82);
    let empty = false, filled = false, start = null;
    for (let i=0; i<400 && !filled; i++) {
      playable.sim_set_player_input(0,0,0,-1, i%12 < 6 ? 1 : 0,0,-1,-1);
      playable.sim_step(1/30);
      const w = hud(playable).weapon;
      assert.equal(w.infinite_reserve, mode !== 0);
      if (!start) {
        start = w;
        labels.length = 0;
        widgets._drawWeaponSlot({save(){},restore(){}}, widgets.computeFrame(1280,720),
          widgets.meta.weapons[w.id].right,w,0);
        assert.ok(labels.includes(mode ? "\ue065" : String(w.reserve)), labels.join(","));
      }
      if (!w.mag) empty = true;
      if (empty && w.mag === w.mag_max) {
        assert.equal(w.reserve, mode ? -1 : start.reserve - w.mag_max);
        filled = true;
      }
    }
    assert.ok(empty && filled, "an empty magazine must reload");
  });
}

console.log(
  `ammo_traits @source oracle verification passed (${passed}/${passed} suites, 28/28 weapons audited, full TU compiled for native + wasm32, release magazine cycles verified).`
);
