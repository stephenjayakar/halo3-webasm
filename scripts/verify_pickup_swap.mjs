import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const workDir = path.join(root, "work", "pickup_swap");
const nativeDir = path.join(root, "crates", "h3-sim", "native");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

const ACTION_NONE = -1;
const ACTION_DEATH_PING = 0;
const ACTION_HARD_PING = 6;
const ACTION_VEHICLE_EXIT = 13;
const ACTION_VEHICLE_BOARD = 16;
const ACTION_VEHICLE_ENTER = 17;
const ACTION_VEHICLE_FLIP = 21;
const ACTION_WEAPON_PICKUP = 44;
const ACTION_PRIMARY_WEAPON_DROP = 46;
const ACTION_SECONDARY_WEAPON_DROP = 47;
const ACTION_STOW = 50;
const ACTION_PRIMARY_WEAPON_SWITCH = 54;
const ACTION_SECONDARY_WEAPON_SWITCH = 55;
const ACTION_GRENADE = 56;
const ACTION_EQUIPMENT = 57;
const ACTION_MELEE_PLAYER = 60;
const ACTION_PRIMARY_RELOAD = 61;
const ACTION_SECONDARY_RELOAD = 63;

const METHOD_TWO_WEAPON = 3;
const METHOD_SWAP_PRIMARY = 4;
const METHOD_DUAL_WIELD = 5;
const METHOD_SWAP_DUAL = 6;

const INTERACTION_WEAPON = 1;
const INTERACTION_MP_WEAPON = 9;

const FP_MSG_READY_PRIMARY = 18;
const FP_MSG_READY_SECONDARY = 19;
const FP_MSG_PUT_AWAY_PRIMARY = 20;
const FP_MSG_PUT_AWAY_SECONDARY = 21;
const FP_MSG_PUT_AWAY_END_PRIMARY = 24;
const FP_MSG_PUT_AWAY_END_SECONDARY = 25;

const ANIM_READY_PRIMARY = 38;
const ANIM_PUT_AWAY_PRIMARY = 39;
const ANIM_READY_SECONDARY = 465;
const ANIM_PUT_AWAY_SECONDARY = 467;

const SLOT_SIZE = 108;
const TASK_SIZE = 28;
const STATE_SIZE = 696;
const RESULT_SIZE = 228;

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
        const parts = line.slice("// @source ".length).split("|");
        const [rel, start, end] = parts;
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

function makeSlot(overrides = {}) {
  return {
    valid: 0,
    definition_id: -1,
    weapon_flags: 0,
    ammo_definition_id: -1,
    has_magazine: 1,
    mag_total_max: 120,
    rounds_loaded: 32,
    rounds_inventory: 96,
    age: 0.0,
    ready_ticks: 0,
    turn_on_timer: 0,
    ready_for_use_timer: 0,
    runtime_flags: 0,
    weapon_state: 0,
    ready_duration_s: 0.0,
    ready_duration_b_s: 0.0,
    fp_ready_frames: 20,
    fp_ready_kf4: -1,
    fp_dual_ready_frames: 0,
    fp_dual_ready_kf4: -1,
    fp_put_away_frames: 5,
    fp_put_away_kf4: -1,
    fp_dual_put_away_frames: 0,
    fp_dual_put_away_kf4: -1,
    tp_put_away_frames: 6,
    tp_dual_put_away_frames: 0,
    tp_ready_frames: 19,
    tp_dual_ready_frames: 0,
    owner_relation: 0,
    parent_unit: -1,
    weapon_age_tick: 0,
    can_use_in_seat: 1,
    ...overrides,
  };
}

function slotFromAudit(audit, wid, defId, overrides = {}) {
  const w = audit.weapons[wid];
  assert.ok(w, `missing weapon ${wid} in audit`);
  return makeSlot({
    valid: 1,
    definition_id: defId,
    weapon_flags: w.flags >>> 0,
    ready_duration_s: w.turn_on_time_s,
    ready_duration_b_s: w.ready_for_use_time_s,
    fp_ready_frames: w.fp.ready ? w.fp.ready.frames : 0,
    fp_ready_kf4: w.fp.ready ? w.fp.ready.kf4 : -1,
    fp_dual_ready_frames: w.fp.ready_right ? w.fp.ready_right.frames : 0,
    fp_dual_ready_kf4: w.fp.ready_right ? w.fp.ready_right.kf4 : -1,
    fp_put_away_frames: w.fp.put_away ? w.fp.put_away.frames : 0,
    fp_put_away_kf4: w.fp.put_away ? w.fp.put_away.kf4 : -1,
    fp_dual_put_away_frames: w.fp.put_away_right ? w.fp.put_away_right.frames : 0,
    fp_dual_put_away_kf4: w.fp.put_away_right ? w.fp.put_away_right.kf4 : -1,
    tp_put_away_frames: w.tp.put_away ? w.tp.put_away.frames : 0,
    tp_dual_put_away_frames: w.tp.dual_put_away ? w.tp.dual_put_away.frames : 0,
    tp_ready_frames: w.tp.ready ? w.tp.ready.frames : 0,
    tp_dual_ready_frames: w.tp.dual_ready ? w.tp.dual_ready.frames : 0,
    ...overrides,
  });
}

function makeTask(overrides = {}) {
  return {
    valid: 0,
    task_type: -1,
    action: ACTION_NONE,
    resources: 0,
    interrupted: 0,
    anim_id: -1,
    frame: 0,
    frame_count: 0,
    past_event_flags: 0,
    ...overrides,
  };
}

function makeState(overrides = {}) {
  return {
    game_time: 100,
    is_multiplayer: 1,
    is_predicted: 0,
    infinite_ammo: 0,
    weapon_pickup_allowed: 1,
    in_vehicle: 0,
    unit_accel_prevents_action: 0,
    switch_weapon_held: 0,
    switch_weapon_consumed: 0,
    player_flags: 0,
    current_weapon: [-1, -1],
    desired_weapon: [-1, -1],
    slots: [makeSlot(), makeSlot(), makeSlot(), makeSlot(), makeSlot()],
    tasks: [makeTask(), makeTask(), makeTask(), makeTask()],
    ...overrides,
  };
}

function writeSlot(dv, base, s) {
  for (let i = 0; i < SLOT_SIZE; i++) dv.setUint8(base + i, 0);
  dv.setInt32(base + 0, s.valid, true);
  dv.setInt32(base + 4, s.definition_id, true);
  dv.setUint32(base + 8, s.weapon_flags >>> 0, true);
  dv.setInt32(base + 12, s.ammo_definition_id, true);
  dv.setInt32(base + 16, s.has_magazine, true);
  dv.setInt32(base + 20, s.mag_total_max, true);
  dv.setInt32(base + 24, s.rounds_loaded, true);
  dv.setInt32(base + 28, s.rounds_inventory, true);
  dv.setFloat32(base + 32, s.age, true);
  dv.setInt16(base + 36, s.ready_ticks, true);
  dv.setUint8(base + 38, s.turn_on_timer);
  dv.setUint8(base + 39, s.ready_for_use_timer);
  dv.setUint16(base + 40, s.runtime_flags, true);
  dv.setInt16(base + 42, s.weapon_state, true);
  dv.setFloat32(base + 44, s.ready_duration_s, true);
  dv.setFloat32(base + 48, s.ready_duration_b_s, true);
  dv.setInt16(base + 52, s.fp_ready_frames, true);
  dv.setInt16(base + 54, s.fp_ready_kf4, true);
  dv.setInt16(base + 56, s.fp_dual_ready_frames, true);
  dv.setInt16(base + 58, s.fp_dual_ready_kf4, true);
  dv.setInt16(base + 60, s.fp_put_away_frames, true);
  dv.setInt16(base + 62, s.fp_put_away_kf4, true);
  dv.setInt16(base + 64, s.fp_dual_put_away_frames, true);
  dv.setInt16(base + 66, s.fp_dual_put_away_kf4, true);
  dv.setInt16(base + 68, s.tp_put_away_frames, true);
  dv.setInt16(base + 70, s.tp_dual_put_away_frames, true);
  dv.setInt16(base + 72, s.tp_ready_frames, true);
  dv.setInt16(base + 74, s.tp_dual_ready_frames, true);
  dv.setInt32(base + 76, s.owner_relation, true);
  dv.setInt32(base + 80, s.parent_unit, true);
  dv.setInt32(base + 84, s.weapon_age_tick, true);
  dv.setInt32(base + 88, s.can_use_in_seat, true);
  dv.setInt32(base + 92, s.mag_inventory_max ?? 0, true);
  dv.setFloat32(base + 96, s.barrel_age ?? 0, true);
}

function readSlot(dv, base) {
  return {
    valid: dv.getInt32(base + 0, true),
    definition_id: dv.getInt32(base + 4, true),
    weapon_flags: dv.getUint32(base + 8, true),
    ammo_definition_id: dv.getInt32(base + 12, true),
    has_magazine: dv.getInt32(base + 16, true),
    mag_total_max: dv.getInt32(base + 20, true),
    rounds_loaded: dv.getInt32(base + 24, true),
    rounds_inventory: dv.getInt32(base + 28, true),
    age: dv.getFloat32(base + 32, true),
    ready_ticks: dv.getInt16(base + 36, true),
    turn_on_timer: dv.getUint8(base + 38),
    ready_for_use_timer: dv.getUint8(base + 39),
    runtime_flags: dv.getUint16(base + 40, true),
    weapon_state: dv.getInt16(base + 42, true),
    ready_duration_s: dv.getFloat32(base + 44, true),
    ready_duration_b_s: dv.getFloat32(base + 48, true),
    fp_ready_frames: dv.getInt16(base + 52, true),
    fp_ready_kf4: dv.getInt16(base + 54, true),
    fp_dual_ready_frames: dv.getInt16(base + 56, true),
    fp_dual_ready_kf4: dv.getInt16(base + 58, true),
    fp_put_away_frames: dv.getInt16(base + 60, true),
    fp_put_away_kf4: dv.getInt16(base + 62, true),
    fp_dual_put_away_frames: dv.getInt16(base + 64, true),
    fp_dual_put_away_kf4: dv.getInt16(base + 66, true),
    tp_put_away_frames: dv.getInt16(base + 68, true),
    tp_dual_put_away_frames: dv.getInt16(base + 70, true),
    tp_ready_frames: dv.getInt16(base + 72, true),
    tp_dual_ready_frames: dv.getInt16(base + 74, true),
    owner_relation: dv.getInt32(base + 76, true),
    parent_unit: dv.getInt32(base + 80, true),
    weapon_age_tick: dv.getInt32(base + 84, true),
    can_use_in_seat: dv.getInt32(base + 88, true),
    mag_inventory_max: dv.getInt32(base + 92, true),
    barrel_age: dv.getFloat32(base + 96, true),
  };
}

function writeTask(dv, base, t) {
  for (let i = 0; i < TASK_SIZE; i++) dv.setUint8(base + i, 0);
  dv.setInt32(base + 0, t.valid, true);
  dv.setInt32(base + 4, t.task_type, true);
  dv.setInt32(base + 8, t.action, true);
  dv.setInt16(base + 12, t.resources, true);
  dv.setUint8(base + 14, t.interrupted);
  dv.setInt32(base + 16, t.anim_id, true);
  dv.setInt16(base + 20, t.frame, true);
  dv.setInt16(base + 22, t.frame_count, true);
  dv.setUint16(base + 24, t.past_event_flags, true);
}

function readTask(dv, base) {
  return {
    valid: dv.getInt32(base + 0, true),
    task_type: dv.getInt32(base + 4, true),
    action: dv.getInt32(base + 8, true),
    resources: dv.getInt16(base + 12, true),
    interrupted: dv.getUint8(base + 14),
    anim_id: dv.getInt32(base + 16, true),
    frame: dv.getInt16(base + 20, true),
    frame_count: dv.getInt16(base + 22, true),
    past_event_flags: dv.getUint16(base + 24, true),
  };
}

function writeState(dv, base, st) {
  for (let i = 0; i < STATE_SIZE; i++) dv.setUint8(base + i, 0);
  dv.setInt32(base + 0, st.game_time, true);
  dv.setInt32(base + 4, st.is_multiplayer, true);
  dv.setInt32(base + 8, st.is_predicted, true);
  dv.setInt32(base + 12, st.infinite_ammo, true);
  dv.setInt32(base + 16, st.weapon_pickup_allowed, true);
  dv.setInt32(base + 20, st.in_vehicle, true);
  dv.setInt32(base + 24, st.unit_accel_prevents_action, true);
  dv.setInt32(base + 28, st.switch_weapon_held, true);
  dv.setInt32(base + 32, st.switch_weapon_consumed, true);
  dv.setUint32(base + 36, st.player_flags >>> 0, true);
  dv.setInt8(base + 40, st.current_weapon[0]);
  dv.setInt8(base + 41, st.current_weapon[1]);
  dv.setInt8(base + 42, st.desired_weapon[0]);
  dv.setInt8(base + 43, st.desired_weapon[1]);
  for (let i = 0; i < 5; i++) writeSlot(dv, base + 44 + i * SLOT_SIZE, st.slots[i]);
  for (let i = 0; i < 4; i++) writeTask(dv, base + 44 + 5 * SLOT_SIZE + i * TASK_SIZE, st.tasks[i]);
}

function readState(dv, base) {
  const slots = [];
  for (let i = 0; i < 5; i++) slots.push(readSlot(dv, base + 44 + i * SLOT_SIZE));
  const tasks = [];
  for (let i = 0; i < 4; i++) tasks.push(readTask(dv, base + 44 + 5 * SLOT_SIZE + i * TASK_SIZE));
  return {
    game_time: dv.getInt32(base + 0, true),
    is_multiplayer: dv.getInt32(base + 4, true),
    is_predicted: dv.getInt32(base + 8, true),
    infinite_ammo: dv.getInt32(base + 12, true),
    weapon_pickup_allowed: dv.getInt32(base + 16, true),
    in_vehicle: dv.getInt32(base + 20, true),
    unit_accel_prevents_action: dv.getInt32(base + 24, true),
    switch_weapon_held: dv.getInt32(base + 28, true),
    switch_weapon_consumed: dv.getInt32(base + 32, true),
    player_flags: dv.getUint32(base + 36, true),
    current_weapon: [dv.getInt8(base + 40), dv.getInt8(base + 41)],
    desired_weapon: [dv.getInt8(base + 42), dv.getInt8(base + 43)],
    slots,
    tasks,
  };
}

function readResult(dv, base) {
  return {
    succeeded: dv.getInt32(base + 0, true),
    pickup_method: dv.getInt32(base + 4, true),
    pickup_resource_mask: dv.getInt32(base + 8, true),
    blocked_by_motor: dv.getInt32(base + 12, true),
    suppressed_action_mask: dv.getInt32(base + 16, true),
    unzoomed: dv.getInt32(base + 20, true),
    chud_picked_up: dv.getInt32(base + 24, true),
    dropped_count: dv.getInt32(base + 28, true),
    dropped_def_ids: [dv.getInt32(base + 32, true), dv.getInt32(base + 36, true), dv.getInt32(base + 40, true)],
    dropped_drop_types: [dv.getInt32(base + 44, true), dv.getInt32(base + 48, true), dv.getInt32(base + 52, true)],
    dropped_thrown: [dv.getInt32(base + 56, true), dv.getInt32(base + 60, true), dv.getInt32(base + 64, true)],
    dropped_rounds_loaded: [dv.getInt32(base + 68, true), dv.getInt32(base + 72, true), dv.getInt32(base + 76, true)],
    dropped_rounds_inventory: [dv.getInt32(base + 80, true), dv.getInt32(base + 84, true), dv.getInt32(base + 88, true)],
    dropped_age: [dv.getFloat32(base + 92, true), dv.getFloat32(base + 96, true), dv.getFloat32(base + 100, true)],
    stole_goodies: dv.getInt32(base + 104, true),
    fp_message_count: dv.getInt32(base + 108, true),
    fp_messages: Array.from({ length: 8 }, (_, i) => dv.getInt32(base + 112 + i * 4, true)),
    fp_message_hands: Array.from({ length: 8 }, (_, i) => dv.getInt32(base + 144 + i * 4, true)),
    interrupted_actions_mask: dv.getInt32(base + 176, true),
    switch_finished_count: dv.getInt32(base + 180, true),
    tp_anim_submitted_hand: [dv.getInt32(base + 184, true), dv.getInt32(base + 188, true)],
    tp_anim_action_hand: [dv.getInt32(base + 192, true), dv.getInt32(base + 196, true)],
  };
}

mkdirSync(workDir, { recursive: true });
const h3Source = resolveH3Source();
const llvmBin = resolveLlvmBin();
const clang = llvmBin ? path.join(llvmBin, "clang++") : "clang++";
const wasmLd = llvmBin ? path.join(llvmBin, "wasm-ld") : "wasm-ld";
const llvmAr = llvmBin ? path.join(llvmBin, "llvm-ar") : "llvm-ar";

// 1. Run authored MCC + H3EK audit.
execFileSync("python", [path.join(root, "tools", "pickup_swap.py")], { stdio: "inherit" });
const audit = JSON.parse(readFileSync(path.join(workDir, "authored_audit.json"), "utf8"));
assert.ok(Math.abs(audit.mcc_maps.guardian.minimum_hold_time_s - 0.1) < 1e-6);
assert.ok(Math.abs(audit.mcc_maps.riverworld.minimum_hold_time_s - 0.1) < 1e-6);
assert.ok(Math.abs(audit.sandbox_minimum_hold_time_s - 0.1) < 1e-6);
assert.equal(audit.weapons.energy_blade.fp.ready.frames, 54);
assert.equal(audit.weapons.energy_blade.fp.ready.kf4, 15);
assert.equal(audit.weapons.energy_blade.fp.ready.mode1_ticks, 15);
assert.equal(audit.weapons.plasma_rifle.fp.ready.frames, 20);
assert.equal(audit.weapons.plasma_rifle.fp.ready.kf4, 15);
assert.equal(audit.weapons.plasma_rifle.fp.ready.mode1_ticks, 15);
assert.equal(audit.weapons.plasma_rifle.fp.ready_right.mode1_ticks, 20);
assert.equal(audit.weapons.machinegun_turret.tp.put_away, null);

// 2. Compile standalone pickup_swap.cpp.in to WASM and native, plus full build.rs concatenation check.
const standaloneCpp = path.join(workDir, "pickup_swap_standalone.cpp");
const standaloneWasmObj = path.join(workDir, "pickup_swap_standalone.o");
const standaloneWasm = path.join(workDir, "pickup_swap_standalone.wasm");
const standaloneWinObj = path.join(workDir, "pickup_swap_standalone_win.o");
const standaloneWinLib = path.join(workDir, "pickup_swap_standalone.lib");

writeFileSync(standaloneCpp, expandTemplates(h3Source, ["pickup_swap.cpp.in"]));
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
execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
  stdio: "inherit",
});
execFileSync(
  wasmLd,
  [
    "--no-entry",
    "--export=h3_pickup_try_swap",
    "--export=h3_pickup_cycle",
    "--export=h3_pickup_prepare",
    "--export=h3_pickup_switch_weapon",
    "--export=h3_pickup_drop_weapon",
    "--export=h3_pickup_step_tick",
    "--export=h3_pickup_motor_allow",
    "--export=h3_pickup_motor_interrupt",
    "--export=h3_pickup_ready_ticks_mode1",
    "--export=__heap_base",
    "--initial-memory=262144",
    standaloneWasmObj,
    "-o",
    standaloneWasm,
  ],
  { stdio: "inherit" }
);

// Verify zero collision when concatenated with ALL existing build.rs templates (WASM + MSVC).
const buildRs = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
const existingTemplates = [...buildRs.matchAll(/"([a-z0-9_]+\.cpp\.in)"/g)].map((m) => m[1]);
assert.ok(existingTemplates.length >= 30, "expected existing build.rs templates");
const concatCpp = path.join(workDir, "pickup_swap_full_concat.cpp");
writeFileSync(concatCpp, expandTemplates(h3Source, existingTemplates));
execFileSync(
  clang,
  ["--target=wasm32-unknown-unknown", ...commonFlags, concatCpp, "-o", path.join(workDir, "full_concat_wasm.o")],
  { stdio: "inherit" }
);
execFileSync(
  clang,
  ["--target=x86_64-pc-windows-msvc", ...commonFlags, concatCpp, "-o", path.join(workDir, "full_concat_win.o")],
  { stdio: "inherit" }
);

// 3. Compile and run crates/h3-sim/src/pickup_swap.rs natively against the compiled C++ object.
execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneWinObj], {
  stdio: "inherit",
});
execFileSync(llvmAr, ["rcs", standaloneWinLib, standaloneWinObj], { stdio: "inherit" });
const rustProbeRs = path.join(workDir, "rust_probe.rs");
const rustProbeExe = path.join(workDir, "rust_probe.exe");
writeFileSync(
  rustProbeRs,
  `#![allow(dead_code)]
#[path = "../../crates/h3-sim/src/pickup_swap.rs"]
mod pickup_swap;
use pickup_swap::*;

fn main() {
    assert_eq!(ready_ticks_mode1(54, 15), 15);
    assert_eq!(ready_ticks_mode1(20, 15), 15);
    assert_eq!(ready_ticks_mode1(19, -1), 19);
    assert_eq!(ready_ticks_mode1(0, -1), 0);

    let mut st = PickupSwapState::default();
    st.slots[0] = PickupWeaponSlot {
        valid: 1, definition_id: 1, has_magazine: 1, mag_total_max: 120,
        rounds_loaded: 32, rounds_inventory: 96, fp_ready_frames: 20, fp_put_away_frames: 5,
        tp_put_away_frames: 6, tp_ready_frames: 19, owner_relation: 1, parent_unit: 0,
        can_use_in_seat: 1, ..Default::default()
    };
    st.slots[1] = PickupWeaponSlot {
        valid: 1, definition_id: 2, has_magazine: 1, mag_total_max: 40,
        rounds_loaded: 8, rounds_inventory: 32, fp_ready_frames: 22, fp_put_away_frames: 4,
        tp_put_away_frames: 5, tp_ready_frames: 19, owner_relation: 3, parent_unit: 0,
        can_use_in_seat: 1, ..Default::default()
    };
    st.slots[4] = PickupWeaponSlot {
        valid: 1, definition_id: 3, has_magazine: 1, mag_total_max: 144,
        rounds_loaded: 36, rounds_inventory: 108, fp_ready_frames: 19, fp_put_away_frames: 4,
        tp_put_away_frames: 6, tp_ready_frames: 19, owner_relation: 0, parent_unit: -1,
        can_use_in_seat: 1, ..Default::default()
    };
    st.current_weapon = [0, -1];
    st.desired_weapon = [0, -1];
    let res = try_swap_weapon(&mut st, true, INTERACTION_WEAPON, 4);
    assert_eq!(res.succeeded, 1);
    assert_eq!(res.pickup_method, ADDITION_METHOD_SWAP_PRIMARY);
    assert_eq!(res.suppressed_action_mask, 1);
    assert_eq!(res.dropped_count, 1);
    assert_eq!(res.dropped_def_ids[0], 1);
    assert_eq!(st.slots[0].definition_id, 3);
    assert_eq!(st.slots[0].ready_ticks, 19);
    assert_eq!(st.player_flags & (1 << 4), 1 << 4);
}
`
);
execFileSync(
  "rustc",
  ["--edition=2021", rustProbeRs, "-L", `native=${workDir}`, "-l", "static=pickup_swap_standalone", "-o", rustProbeExe],
  { stdio: "inherit" }
);
execFileSync(rustProbeExe, [], { stdio: "inherit" });

// 4. Instantiate WASM oracle and run comprehensive behavioral parity tests.
const { instance } = await WebAssembly.instantiate(readFileSync(standaloneWasm), {});
const exp = instance.exports;
const mem = exp.memory;
const dv = new DataView(mem.buffer);
const heap = exp.__heap_base.value;
const statePtr = (heap + 15) & ~15;
const resultPtr = statePtr + STATE_SIZE + 16;

function callTrySwap(st, primary, interactionType, groundSlot) {
  writeState(dv, statePtr, st);
  const rc = exp.h3_pickup_try_swap(statePtr, primary ? 1 : 0, interactionType, groundSlot, resultPtr);
  return { rc, state: readState(dv, statePtr), res: readResult(dv, resultPtr) };
}
function callSwitch(st, hand, desiredSlot, immediate = false, force = false) {
  writeState(dv, statePtr, st);
  const rc = exp.h3_pickup_switch_weapon(statePtr, hand, desiredSlot, immediate ? 1 : 0, force ? 1 : 0, resultPtr);
  return { rc, state: readState(dv, statePtr), res: readResult(dv, resultPtr) };
}
function callDrop(st, primary, immediate = false) {
  writeState(dv, statePtr, st);
  const rc = exp.h3_pickup_drop_weapon(statePtr, primary ? 1 : 0, immediate ? 1 : 0, resultPtr);
  return { rc, state: readState(dv, statePtr), res: readResult(dv, resultPtr) };
}
function callStep(st) {
  writeState(dv, statePtr, st);
  const rc = exp.h3_pickup_step_tick(statePtr, resultPtr);
  return { rc, state: readState(dv, statePtr), res: readResult(dv, resultPtr) };
}
function callMotorAllow(st, action, mask) {
  writeState(dv, statePtr, st);
  return exp.h3_pickup_motor_allow(statePtr, action, mask);
}
function callMotorInterrupt(st, mask, allowed) {
  writeState(dv, statePtr, st);
  const rc = exp.h3_pickup_motor_interrupt(statePtr, mask, allowed, resultPtr);
  return { rc, state: readState(dv, statePtr), res: readResult(dv, resultPtr) };
}

// Test 1: Mode-1 FP ready duration matches authored audit across ALL 28 weapons.
for (const [wid, w] of Object.entries(audit.weapons)) {
  if (w.fp.ready) {
    const got = exp.h3_pickup_ready_ticks_mode1(w.fp.ready.frames, w.fp.ready.kf4);
    assert.equal(got, w.fp.ready.mode1_ticks, `mode1 ready mismatch for ${wid}`);
  }
}
assert.equal(exp.h3_pickup_ready_ticks_mode1(54, 15), 15, "Energy Sword ready_ticks must be 15, not 54");
assert.equal(exp.h3_pickup_ready_ticks_mode1(20, 15), 15, "Plasma Rifle single ready_ticks must be 15, not 20");
assert.equal(exp.h3_pickup_ready_ticks_mode1(20, -1), 20, "Plasma Rifle dual ready_ticks must be 20");

// Test 2: Mode 4 (2 weapons held -> primary swap): atomic in 1 tick, immediate evict (no put_away),
// ready_ticks set from mode 1, unzoom, CHUD, player_suppress_action(0) set.
{
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0, weapon_age_tick: 90 });
  st.slots[1] = slotFromAudit(audit, "magnum", 11, { owner_relation: 3, parent_unit: 0, weapon_age_tick: 80 });
  st.slots[4] = slotFromAudit(audit, "energy_blade", 12, { owner_relation: 0, parent_unit: -1, has_magazine: 0, mag_total_max: 0, rounds_loaded: 0, rounds_inventory: 0 });

  const t = callTrySwap(st, true, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.res.pickup_method, METHOD_SWAP_PRIMARY);
  assert.equal(t.res.pickup_resource_mask, 4);
  assert.equal(t.res.suppressed_action_mask, 1, "must suppress action 0 so continued hold does not re-swap");
  assert.equal(t.state.player_flags & (1 << 4), 1 << 4);
  assert.equal(t.res.unzoomed, 1);
  assert.equal(t.res.chud_picked_up, 1);
  assert.equal(t.res.dropped_count, 1);
  assert.equal(t.res.dropped_def_ids[0], 10);
  assert.equal(t.res.dropped_thrown[0], 0, "evict.flag=true sets thrown=false");
  assert.equal(t.state.current_weapon[0], 0);
  assert.equal(t.state.slots[0].definition_id, 12);
  assert.equal(t.state.slots[0].ready_ticks, 15, "Energy Sword ready_ticks=15 (keyframe 4)");
  assert.equal(t.state.slots[0].turn_on_timer, 21, "Energy Sword turn_on_time=0.7s -> 21 ticks");
  assert.equal(t.state.slots[0].ready_for_use_timer, 30, "Energy Sword ready_for_use=1.0s -> 30 ticks");
  assert.equal(t.state.tasks[2].action, ACTION_NONE, "ready animation runs under _action_none");
  assert.equal(t.res.tp_anim_submitted_hand[0], ANIM_READY_PRIMARY);
  assert.equal(t.res.fp_messages[0], FP_MSG_PUT_AWAY_END_PRIMARY);
  assert.equal(t.res.fp_messages[1], FP_MSG_READY_PRIMARY);

  // Ready ticks count down to 0 over 15 ticks.
  let cur = t.state;
  for (let tick = 1; tick <= 15; tick++) {
    cur = callStep(cur).state;
    assert.equal(cur.slots[0].ready_ticks, 15 - tick);
  }
}

// Test 3: Mode 3 (only 1 weapon held -> empty backpack pickup): NO drop, plays 3P put_away (6 ticks for AR),
// then unit_action_weapon_switch_finished stows AR and readies BR (19 ticks)!
{
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0, weapon_age_tick: 90 });
  st.slots[4] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 0, parent_unit: -1 });

  const t = callTrySwap(st, true, INTERACTION_MP_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.res.pickup_method, METHOD_TWO_WEAPON);
  assert.equal(t.res.dropped_count, 0, "mode 3 must NOT drop existing weapon");
  assert.equal(t.state.current_weapon[0], 0, "still holding AR during put_away");
  assert.equal(t.state.desired_weapon[0], 1, "BR assigned to slot 1");
  assert.equal(t.state.slots[0].ready_ticks, 5, "AR FP put_away duration");
  assert.equal(t.state.tasks[2].action, ACTION_PRIMARY_WEAPON_SWITCH);
  assert.equal(t.state.tasks[2].anim_id, ANIM_PUT_AWAY_PRIMARY);
  assert.equal(t.state.tasks[2].frame_count, 6, "3P combat:rifle:put_away is 6 frames");
  assert.equal(t.res.fp_messages[0], FP_MSG_PUT_AWAY_PRIMARY);

  // During put_away (priority 5, flags 0x8): melee(3), reload(3), grenade(4), switch(5) are BLOCKED;
  // pickup(6) and vehicle enter(8) are ALLOWED!
  assert.equal(callMotorAllow(t.state, ACTION_MELEE_PLAYER, 4), 0, "melee blocked during put_away");
  assert.equal(callMotorAllow(t.state, ACTION_PRIMARY_RELOAD, 4), 0, "reload blocked during put_away");
  assert.equal(callMotorAllow(t.state, ACTION_GRENADE, 4), 0, "grenade blocked during put_away");
  assert.equal(callMotorAllow(t.state, ACTION_PRIMARY_WEAPON_SWITCH, 12), 0, "re-switch blocked during put_away");
  assert.equal(callMotorAllow(t.state, ACTION_WEAPON_PICKUP, 4), 1, "pickup (prio 6) can interrupt put_away (prio 5)");
  assert.equal(callMotorAllow(t.state, ACTION_VEHICLE_ENTER, 15), 1, "vehicle enter (prio 8) can interrupt put_away");

  // Step 5 ticks: still putting away; tick 6 finishes put_away -> stows AR & readies BR!
  let cur = t.state;
  for (let tick = 1; tick <= 5; tick++) {
    const s = callStep(cur);
    assert.equal(s.res.switch_finished_count, 0);
    assert.equal(s.state.current_weapon[0], 0);
    cur = s.state;
  }
  const finish = callStep(cur);
  assert.equal(finish.res.switch_finished_count, 1, "6th tick finishes put_away");
  assert.equal(finish.state.current_weapon[0], 1, "BR now equipped in hand 0");
  assert.equal(finish.state.slots[0].owner_relation, 3, "AR stowed in backpack");
  assert.equal(finish.state.slots[1].ready_ticks, 19, "BR ready_ticks=19");
  assert.equal(finish.res.fp_messages[0], FP_MSG_PUT_AWAY_PRIMARY);
  assert.equal(finish.res.fp_messages[1], FP_MSG_PUT_AWAY_END_PRIMARY);
  assert.equal(finish.res.fp_messages[2], FP_MSG_READY_PRIMARY);
  assert.equal(finish.state.tasks[2].action, ACTION_NONE, "ready runs under _action_none");

  // During ready (_action_none), melee / grenade / switch are ALLOWED (while firing is gated by ready_ticks > 0).
  assert.equal(callMotorAllow(finish.state, ACTION_MELEE_PLAYER, 4), 1, "melee allowed during ready");
  assert.equal(callMotorAllow(finish.state, ACTION_GRENADE, 4), 1, "grenade allowed during ready");
  assert.equal(callMotorAllow(finish.state, ACTION_PRIMARY_WEAPON_SWITCH, 12), 1, "switch allowed during ready");
}

// Test 4: Interrupting put_away via motor_task_interrupt invokes unit_action_weapon_switch_interrupt
// which completes put_away_end and readies with immediate=true (ready_ticks == 0)!
{
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0 });
  st.slots[1] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 3, parent_unit: 0 });
  const sw = callSwitch(st, 0, 1, false, false);
  assert.equal(sw.rc, 1);
  assert.equal(sw.state.tasks[2].action, ACTION_PRIMARY_WEAPON_SWITCH);
  assert.equal(sw.state.current_weapon[0], 0);

  const intr = callMotorInterrupt(sw.state, 4, 0);
  assert.equal(intr.res.interrupted_actions_mask & 1, 1, "weapon switch interrupted");
  assert.equal(intr.state.current_weapon[0], 1, "BR immediately equipped on switch interrupt");
  assert.equal(intr.state.slots[1].ready_ticks, 0, "switch_interrupt readies with immediate=true -> 0 ready_ticks");
}

// Test 5: Dual-wield pickup (Mode 5, empty left hand) uses resource mask 8, does NOT interrupt
// primary reload on resource 2, and readies left hand with dual FP timing!
{
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "smg", 20, { owner_relation: 1, parent_unit: 0, ready_ticks: 10 });
  st.slots[1] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 3, parent_unit: 0 });
  st.slots[4] = slotFromAudit(audit, "magnum", 21, { owner_relation: 0, parent_unit: -1 });
  // Simulate active primary reload on resource 2 (mask 4).
  st.tasks[2] = makeTask({ valid: 1, task_type: 27, action: ACTION_PRIMARY_RELOAD, resources: 4, anim_id: 2, frame: 5, frame_count: 45 });

  const t = callTrySwap(st, false, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.res.pickup_method, METHOD_DUAL_WIELD);
  assert.equal(t.res.pickup_resource_mask, 8, "dual pickup uses resource mask 8 (left hand)");
  assert.equal(t.res.suppressed_action_mask, 2, "suppresses secondary action 1");
  assert.equal(t.state.player_flags & (1 << 5), 1 << 5);
  assert.equal(t.res.interrupted_actions_mask, 0, "must NOT interrupt primary-hand reload on resource 2");
  assert.equal(t.state.tasks[2].action, ACTION_PRIMARY_RELOAD, "primary reload stays active");
  assert.equal(t.state.current_weapon[1], 2, "Magnum equipped in left hand slot 2");
  assert.equal(t.state.slots[2].ready_ticks, 22, "dual Magnum ready_ticks=22");
  assert.equal(t.res.fp_messages[0], FP_MSG_READY_SECONDARY);
  assert.equal(t.res.fp_message_hands[0], 1);
  assert.equal(t.res.tp_anim_submitted_hand[1], ANIM_READY_SECONDARY);
}

// Replacing a matching left-hand item should conserve rounds and charge
// even when the old off-hand reserve is less than the free capacity.
{
function dualWeapon(which,actives,other){
 const st=makeState({current_weapon:[0,2],desired_weapon:[0,2]});
 for(const i of [0,2])st.slots[i]=slotFromAudit(audit,which,20,{owner_relation:1,parent_unit:0,...(i===0?actives:other)});
 st.slots[1]=slotFromAudit(audit,"battle_rifle",13,{owner_relation:3,parent_unit:0});
 st.slots[4]=slotFromAudit(audit,"magnum",22,{owner_relation:0,parent_unit:-1});
 return callTrySwap(st,false,INTERACTION_WEAPON,4);
}
const s=dualWeapon("smg",{rounds_inventory:120,rounds_loaded:60,mag_inventory_max:180,mag_total_max:240},{rounds_inventory:10,rounds_loaded:60,mag_inventory_max:180,mag_total_max:240});
const p=dualWeapon("plasma_rifle",{age:.9,has_magazine:0},{age:.23,has_magazine:0});

  assert.equal(s.res.stole_goodies, 1);
  assert.equal(s.state.slots[0].rounds_inventory, 180);
  assert.equal(s.res.dropped_rounds_inventory[0], 0);
  assert.equal(s.res.dropped_rounds_loaded[0], 10);
  assert.equal(p.res.stole_goodies, 1);
  assert.equal(p.state.slots[0].age, Math.fround(.23));
  assert.equal(p.res.dropped_age[0], Math.fround(.9));
}

// Test 6: Dual-wield swap (Mode 6, occupied left hand) drops left weapon (drop_type=2, thrown=0)
// and calls weapon_steal_goodies when left weapon matches right weapon definition!
{
  let st = makeState({ current_weapon: [0, 2], desired_weapon: [0, 2] });
  st.slots[0] = slotFromAudit(audit, "smg", 20, { owner_relation: 1, parent_unit: 0, rounds_loaded: 60, rounds_inventory: 60, mag_total_max: 240, mag_inventory_max: 180 });
  st.slots[1] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 3, parent_unit: 0 });
  st.slots[2] = slotFromAudit(audit, "smg", 20, { owner_relation: 1, parent_unit: 0, rounds_loaded: 60, rounds_inventory: 120, mag_total_max: 240, mag_inventory_max: 180 });
  st.slots[4] = slotFromAudit(audit, "plasma_rifle", 22, { owner_relation: 0, parent_unit: -1, has_magazine: 0, mag_total_max: 0, rounds_loaded: 0, rounds_inventory: 0 });

  const t = callTrySwap(st, false, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.res.pickup_method, METHOD_SWAP_DUAL);
  assert.equal(t.res.dropped_count, 1);
  assert.equal(t.res.dropped_def_ids[0], 20);
  assert.equal(t.res.dropped_drop_types[0], 3, "_unit_drop_type_drop_dual");
  assert.equal(t.res.dropped_thrown[0], 0);
  assert.equal(t.res.stole_goodies, 1, "right SMG stole reserve ammo from dropped matching left SMG");
  assert.equal(t.state.slots[0].rounds_inventory, 180, "60 + 120 reserve");
  assert.equal(t.res.dropped_rounds_inventory[0], 0);
  assert.equal(t.state.slots[2].definition_id, 22, "Plasma Rifle now in left hand");
  assert.equal(t.state.slots[2].ready_ticks, 20, "Plasma Rifle dual ready_ticks=20 (no kf4 on ready_right/left)");
}

// Test 7: Primary swap WHILE dual-wielding:
// (7a) Picking up ANOTHER dual-wieldable weapon KEEPS the left-hand weapon!
{
  let st = makeState({ current_weapon: [0, 2], desired_weapon: [0, 2] });
  st.slots[0] = slotFromAudit(audit, "smg", 20, { owner_relation: 1, parent_unit: 0 });
  st.slots[1] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 3, parent_unit: 0 });
  st.slots[2] = slotFromAudit(audit, "magnum", 21, { owner_relation: 1, parent_unit: 0 });
  st.slots[4] = slotFromAudit(audit, "spike_rifle", 23, { owner_relation: 0, parent_unit: -1 });

  const t = callTrySwap(st, true, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.res.pickup_method, METHOD_SWAP_PRIMARY);
  assert.equal(t.res.dropped_count, 1, "only right SMG dropped");
  assert.equal(t.res.dropped_def_ids[0], 20);
  assert.equal(t.res.dropped_drop_types[0], 2, "_unit_drop_type_drop_secondary when dropping primary while dual-wielding");
  assert.equal(t.state.current_weapon[0], 0);
  assert.equal(t.state.slots[0].definition_id, 23, "Spiker in right hand");
  assert.equal(t.state.current_weapon[1], 2, "Magnum KEPT in left hand!");
  assert.equal(t.state.slots[2].definition_id, 21);
}

// (7b) Picking up a NON-dual-wieldable weapon while dual-wielding drops left hand AND swaps right hand!
{
  let st = makeState({ current_weapon: [0, 2], desired_weapon: [0, 2] });
  st.slots[0] = slotFromAudit(audit, "smg", 20, { owner_relation: 1, parent_unit: 0 });
  st.slots[1] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 3, parent_unit: 0 });
  st.slots[2] = slotFromAudit(audit, "magnum", 21, { owner_relation: 1, parent_unit: 0 });
  st.slots[4] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 0, parent_unit: -1 });

  const t = callTrySwap(st, true, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1);
  assert.equal(t.state.current_weapon[1], -1, "left hand cleared when picking up non-dual weapon");
  assert.equal(t.res.dropped_count, 2, "left Magnum + right SMG both dropped");
  assert.equal(t.state.slots[t.state.current_weapon[0]].definition_id, 13, "BR equipped in right hand");
}

// Test 8: Motor priority blocking — pickup(6) BLOCKED by vehicle enter(8)/board(10)/exit(10)/flip(6)/stow(6)/hard_ping(18)/death(25)
// without suppressing action; ALLOWED (and interrupts!) reload(3), melee(3), grenade(4), weapon switch(5)!
for (const blockingAction of [
  ACTION_DEATH_PING,
  ACTION_HARD_PING,
  ACTION_VEHICLE_EXIT,
  ACTION_VEHICLE_BOARD,
  ACTION_VEHICLE_ENTER,
  ACTION_VEHICLE_FLIP,
  ACTION_STOW,
]) {
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0 });
  st.slots[1] = slotFromAudit(audit, "magnum", 11, { owner_relation: 3, parent_unit: 0 });
  st.slots[4] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 0, parent_unit: -1 });
  st.tasks[0] = makeTask({ valid: 1, task_type: 1, action: blockingAction, resources: 15, frame_count: 20 });

  const t = callTrySwap(st, true, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 0, `action ${blockingAction} must block weapon pickup`);
  assert.equal(t.res.blocked_by_motor, 1);
  assert.equal(t.res.suppressed_action_mask, 0, "blocked pickup must NOT suppress hold so it retries");
  assert.equal(t.state.player_flags & (1 << 4), 0);
  assert.equal(t.state.slots[0].definition_id, 10, "inventory unchanged");
}

for (const interruptibleAction of [
  ACTION_PRIMARY_RELOAD,
  ACTION_MELEE_PLAYER,
  ACTION_GRENADE,
  ACTION_EQUIPMENT,
  ACTION_PRIMARY_WEAPON_SWITCH,
]) {
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0, ready_ticks: 10 });
  st.slots[1] = slotFromAudit(audit, "magnum", 11, { owner_relation: 3, parent_unit: 0 });
  st.slots[4] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 0, parent_unit: -1 });
  st.tasks[2] = makeTask({ valid: 1, task_type: 27, action: interruptibleAction, resources: 4, frame_count: 20 });

  const t = callTrySwap(st, true, INTERACTION_WEAPON, 4);
  assert.equal(t.rc, 1, `pickup (prio 6) must interrupt action ${interruptibleAction}`);
  assert.notEqual(t.res.interrupted_actions_mask, 0);
  assert.equal(t.state.slots[t.state.current_weapon[0]].definition_id, 13);
}

// Test 9: Support weapon (turret): no 3P put_away anim -> immediate switch, and ready_ticks == 0 (no FP graph).
{
  let st = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st.slots[0] = slotFromAudit(audit, "machinegun_turret", 30, { owner_relation: 1, parent_unit: 0 });
  st.slots[1] = slotFromAudit(audit, "battle_rifle", 13, { owner_relation: 3, parent_unit: 0 });
  // Dropping turret via drop_weapon immediately readies BR with 19 ticks.
  const d = callDrop(st, true, false);
  assert.equal(d.rc, 1);
  assert.equal(d.res.dropped_def_ids[0], 30);
  assert.equal(d.state.current_weapon[0], 1);
  assert.equal(d.state.slots[1].ready_ticks, 19);

  // The extra slot preserves both carried items. No FP graph, 3P ready=20f.
  let st2 = makeState({ current_weapon: [0, -1], desired_weapon: [0, -1] });
  st2.slots[0] = slotFromAudit(audit, "assault_rifle", 10, { owner_relation: 1, parent_unit: 0 });
  st2.slots[1] = slotFromAudit(audit, "magnum", 11, { owner_relation: 3, parent_unit: 0 });
  st2.slots[4] = slotFromAudit(audit, "machinegun_turret", 30, { owner_relation: 0, parent_unit: -1 });
  let p = callTrySwap(st2, true, INTERACTION_WEAPON, 4);
  assert.equal(p.rc, 1);
  assert.equal(p.res.pickup_method,METHOD_TWO_WEAPON,"support weapons don't count toward inventory");
  assert.equal(p.res.dropped_count,0);
  for (let t=0; t<audit.weapons.assault_rifle.tp.put_away.frames; ++t) {
    assert.equal(p.state.slots[p.state.current_weapon[0]].definition_id,10);
    p=callStep(p.state);
  }
  assert.deepEqual(p.state.slots.slice(0,4).filter(w=>w.valid).map(w=>w.definition_id).sort(), [10,11,30]);
  assert.equal(p.state.slots[p.state.current_weapon[0]].definition_id, 30);
  assert.equal(p.state.slots[p.state.current_weapon[0]].ready_ticks, 0, "support weapon has no FP graph -> 0 FP ready_ticks");
  assert.equal(p.state.tasks[2].frame_count, 20, "3P turret ready is 20 frames");
}

// Test 10: player_prepare_action clears the latch independently on each
// physical release. A held key is retried until suppressed on success.
assert.ok(existingTemplates.includes("pickup_swap.cpp.in"));
dv.setUint32(statePtr, 0, true);
const prepared = (mask, suppress = -1) => exp.h3_pickup_prepare(statePtr, mask, suppress);
assert.deepEqual([prepared(3),prepared(3),prepared(3,0),prepared(3),prepared(2,1),
  prepared(2),prepared(3),prepared(0),prepared(3)], [3,3,3,2,2,0,1,0,3]);

console.log("PASS verify_pickup_swap: all MCC/H3EK audits, WASM+MSVC builds, Rust FFI probe, and 10 behavioral suites passed.");
