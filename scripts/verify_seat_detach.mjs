import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "seat_detach");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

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

// Exact same // @source expander as crates/h3-sim/build.rs.
function expandTemplate(h3Source, templateName) {
  const templatePath = path.join(root, "crates", "h3-sim", "native", templateName);
  const lines = readFileSync(templatePath, "utf8").split(/\r?\n/);
  const out = [`#line 1 "${templateName}"`];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const [relPath, start, end] = line.slice("// @source ".length).split("|");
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
        const before = body.slice(0, offset);
        const indent = before.slice(before.lastIndexOf("\n") + 1);
        assert.equal(indent.trim(), "", `unaligned ${start} in ${relPath}`);
        const marker = `\n${indent}}`;
        const idxEnd = rest.indexOf(marker);
        assert.ok(idxEnd >= 0, `unclosed ${start} in ${relPath}`);
        n = idxEnd + marker.length;
      } else if (end === ";") {
        n = rest.indexOf(";") + 1;
      } else if (end === "") {
        n = rest.indexOf("\n");
      } else {
        n = rest.indexOf(end);
        assert.ok(n >= 0, `missing ${end} after ${start} in ${relPath}`);
      }
      const startLine = body.slice(0, offset).split("\n").length;
      out.push(`#line ${startLine} "${relPath}"`);
      out.push(rest.slice(0, n));
      out.push(`#line ${idx + 2} "${templateName}"`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n") + "\n";
}

function buildAllTargetsAndRustHarness() {
  mkdirSync(workDir, { recursive: true });
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;
  const llvmAr = llvmBin ? path.join(llvmBin, `llvm-ar${exe}`) : `llvm-ar${exe}`;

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

  // 1. Standalone seat_detach.cpp.in -> wasm32 + native x86_64
  const standaloneCpp = path.join(workDir, "seat_detach_standalone.cpp");
  const standaloneWasmObj = path.join(workDir, "seat_detach_standalone_wasm.o");
  const standaloneNativeObj = path.join(workDir, "seat_detach_standalone_native.o");
  const standaloneNativeLib = path.join(workDir, "seat_detach_port.lib");
  const wasmOut = path.join(workDir, "seat_detach_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "seat_detach.cpp.in"));

  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
    stdio: "pipe",
  });
  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneNativeObj], {
    stdio: "pipe",
  });
  execFileSync(llvmAr, ["rcs", standaloneNativeLib, standaloneNativeObj], { stdio: "pipe" });

  const exportsList = [
    "h3_seat_detach_submit",
    "h3_seat_detach_step",
    "h3_seat_detach_prompt",
    "h3_seat_detach_scratch_ptr",
    "h3_seat_detach_submit_scratch",
    "h3_seat_detach_step_scratch",
    "h3_seat_detach_prompt_scratch",
  ];
  execFileSync(
    wasmLd,
    ["--no-entry", "--export-memory", ...exportsList.map((e) => `--export=${e}`), standaloneWasmObj, "-o", wasmOut],
    { stdio: "pipe" }
  );

  // 2. Combined build.rs template set + seat_detach.cpp.in for native & wasm32
  const buildRsSrc = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRsSrc.match(/for\s+name\s+in\s+\[([\s\S]*?)\]/);
  assert.ok(listMatch, "could not parse template list from crates/h3-sim/build.rs");
  const allTemplates = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  if (!allTemplates.includes("seat_detach.cpp.in")) allTemplates.push("seat_detach.cpp.in");
  const combinedCpp = path.join(workDir, "combined_source_port.cpp");
  const combinedNativeObj = path.join(workDir, "combined_source_port_native.o");
  const combinedWasmObj = path.join(workDir, "combined_source_port_wasm.o");
  const combinedNativeLib = path.join(workDir, "source_port.lib");
  const combinedWasmLib = path.join(workDir, "libsource_port.a");
  writeFileSync(combinedCpp, allTemplates.map((t) => expandTemplate(h3Source, t)).join(""));

  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, combinedCpp, "-o", combinedNativeObj], {
    stdio: "pipe",
  });
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, combinedCpp, "-o", combinedWasmObj], {
    stdio: "pipe",
  });
  execFileSync(llvmAr, ["rcs", combinedNativeLib, combinedNativeObj], { stdio: "pipe" });
  execFileSync(llvmAr, ["rcs", combinedWasmLib, combinedWasmObj], { stdio: "pipe" });

  // 3. Native Rust FFI harness compiling crates/h3-sim/src/seat_detach.rs directly
  const rustMain = path.join(workDir, "rust_harness.rs");
  const rustExe = path.join(workDir, `rust_harness${exe}`);
  const seatDetachRsPath = path.join(root, "crates", "h3-sim", "src", "seat_detach.rs").replace(/\\/g, "/");
  writeFileSync(
    rustMain,
    `#[path = "${seatDetachRsPath}"]
mod seat_detach;

use seat_detach::*;

fn main() {
    const TURRET_FLAGS: u32 = 0x0550_0018; // machinegun_turret & plasma_cannon seat[0]
    const WARTHOG_TURRET_FLAGS: u32 = 0x0010_1198;
    const SHADE_FLAGS: u32 = 0x0000_001c;

    // 1. Mounted on machinegun_turret: melee/use (action->flags bit 5) selects action 14 -> state 1190
    let mut sub = SubmitInput {
        action_flags_u32: PLAYER_ACTION_FLAG_USE_MELEE,
        button_flags_u16: 0,
        _pad0: 0,
        seat_flags: TURRET_FLAGS,
        vehicle_unit_flags: 0,
        has_parent_seat: 1,
        active_task_action: ACTION_NONE,
        current_state_id: STATE_IDLE,
        channel_frame_position: 0.0,
        has_exit_clip: 1,
        has_boarding_occupant: 0,
        is_predicted: 0,
        force: 0,
    };
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 1);
    assert_eq!(out.action, ACTION_VEHICLE_EXIT_AND_DETACH);
    assert_eq!(out.animation_state, STATE_EXIT_AND_DETACH);
    assert_eq!(out.exit_to_default, 1);
    assert_eq!(out.detach, 1);
    assert_eq!(out.recorded_exit, 1);
    assert_eq!(out.unhid_unit, 1);

    // 2. Mounted on machinegun_turret: [E] (button_flags bit 2) selects action 13 -> state 85, detach=0, exit_to_default=1 (bit 24)
    sub.action_flags_u32 = 0;
    sub.button_flags_u16 = PLAYER_BUTTON_FLAG_ACTION_PRESSED;
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 1);
    assert_eq!(out.action, ACTION_VEHICLE_EXIT);
    assert_eq!(out.animation_state, STATE_EXIT);
    assert_eq!(out.exit_to_default, 1);
    assert_eq!(out.detach, 0);
    assert_eq!(out.suppressed_action, 1);

    // 3. [E] during enter (<1.0s = frame 5/30) is blocked by players.cpp entering gate
    sub.active_task_action = ACTION_VEHICLE_ENTER;
    sub.current_state_id = STATE_ENTER;
    sub.channel_frame_position = 5.0;
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 0);
    assert_eq!(out.blocked_by_entering_gate, 1);

    // 4. [E] during enter (>=1.0s = frame 30/30) succeeds (priority 10 > 8)
    sub.channel_frame_position = 30.0;
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 1);
    assert_eq!(out.action, ACTION_VEHICLE_EXIT);
    assert_eq!(out.animation_state, STATE_EXIT);

    // 5. [Q]/[F] during enter (frame 5) interrupts entry with action 14 -> state 1190 (priority 10 > 8, no entering gate in players.cpp:5163)
    sub.action_flags_u32 = PLAYER_ACTION_FLAG_USE_MELEE;
    sub.button_flags_u16 = 0;
    sub.channel_frame_position = 5.0;
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 1);
    assert_eq!(out.action, ACTION_VEHICLE_EXIT_AND_DETACH);
    assert_eq!(out.animation_state, STATE_EXIT_AND_DETACH);
    assert_eq!(out.detach, 1);

    // 6. Mid-detach (priority 10, flags 0x8): neither [E] nor [Q]/[F] can interrupt
    sub.active_task_action = ACTION_VEHICLE_EXIT_AND_DETACH;
    sub.current_state_id = STATE_EXIT_AND_DETACH;
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 0);
    assert_eq!(out.blocked_by_priority, 1);

    // 7. Non-detachable seats (warthog turret, shade): [Q]/[F] does NOT detach
    for non_detach in [WARTHOG_TURRET_FLAGS, SHADE_FLAGS] {
        let mut s2 = sub;
        s2.seat_flags = non_detach;
        s2.active_task_action = ACTION_NONE;
        s2.current_state_id = STATE_IDLE;
        s2.action_flags_u32 = PLAYER_ACTION_FLAG_USE_MELEE;
        s2.button_flags_u16 = 0;
        let out = evaluate_submit(&s2);
        assert_eq!(out.submitted, 0);
        assert_eq!(out.action, ACTION_NONE);

        // [E] still exits to airborne (bit 24 = 0)
        s2.action_flags_u32 = 0;
        s2.button_flags_u16 = PLAYER_BUTTON_FLAG_ACTION_PRESSED;
        let out = evaluate_submit(&s2);
        assert_eq!(out.submitted, 1);
        assert_eq!(out.action, ACTION_VEHICLE_EXIT);
        assert_eq!(out.animation_state, STATE_EXIT);
        assert_eq!(out.exit_to_default, 0);
        assert_eq!(out.detach, 0);
    }

    // 8. Boarder on linked boarding seat blocks normal exit
    let mut s3 = sub;
    s3.seat_flags = WARTHOG_TURRET_FLAGS;
    s3.active_task_action = ACTION_NONE;
    s3.current_state_id = STATE_IDLE;
    s3.action_flags_u32 = 0;
    s3.button_flags_u16 = PLAYER_BUTTON_FLAG_ACTION_PRESSED;
    s3.has_boarding_occupant = 1;
    let out = evaluate_submit(&s3);
    assert_eq!(out.submitted, 0);
    assert_eq!(out.blocked_by_boarder, 1);

    // 9. Frame timing & completion for 14-frame exit_and_detach clip
    for f in 0..13 {
        let st = evaluate_step(&StepInput {
            frame: f,
            frame_count: 14,
            exit_to_default: 1,
            detach: 1,
            _pad0: [0; 2],
            detached_weapon_def: 42,
            detachment_damage_def: 99,
            inventory_weapons: [10, 11, -1, -1],
            inventory_ages: [100, 50, 0, 0],
            inventory_support: [0, 0, 0, 0],
            current_weapon_slot: 0,
            desired_weapon_slot: -1,
        });
        assert_eq!(st.finished, 0);
        assert!((st.playback_ratio - (f as f32 / 13.0)).abs() < 1e-6);
        assert_eq!(st.detached_weapon_spawned, 0);
        assert_eq!(st.detachment_damage_applied, 0);
    }
    let fin = evaluate_step(&StepInput {
        frame: 13,
        frame_count: 14,
        exit_to_default: 1,
        detach: 1,
        _pad0: [0; 2],
        detached_weapon_def: 42,
        detachment_damage_def: 99,
        inventory_weapons: [10, 11, -1, -1],
        inventory_ages: [100, 50, 0, 0],
        inventory_support: [0, 0, 0, 0],
        current_weapon_slot: 0,
        desired_weapon_slot: -1,
    });
    assert_eq!(fin.finished, 1);
    assert_eq!(fin.playback_ratio, 1.0);
    assert_eq!(fin.exit_seat_called, 1);
    assert_eq!(fin.exit_fast, 1);
    assert_eq!(fin.exit_reset_velocity, 1);
    assert_eq!(fin.exit_immediate_weapon_ready, 1);
    assert_eq!(fin.motor_program, MOTOR_PROGRAM_GROUND);
    assert_eq!(fin.detached_weapon_spawned, 1);
    assert_eq!(fin.detached_weapon_def, 42);
    assert_eq!(fin.inventory_slot_added, 2);
    assert_eq!(fin.equipped_slot, 2);
    assert_eq!(fin.immediate_equip, 1);
    assert_eq!(fin.detachment_damage_applied, 1);
    assert_eq!(fin.detachment_damage_def, 99);
    assert_eq!(fin.damage_target_vehicle, 1);

    // 10. Normal 20-frame exit on turret: finishes at frame 19, no detach weapon or damage
    let ex18 = evaluate_step(&StepInput {
        frame: 18,
        frame_count: 20,
        exit_to_default: 1,
        detach: 0,
        ..StepInput::default()
    });
    assert_eq!(ex18.finished, 0);
    let ex19 = evaluate_step(&StepInput {
        frame: 19,
        frame_count: 20,
        exit_to_default: 1,
        detach: 0,
        detached_weapon_def: 42,
        detachment_damage_def: 99,
        ..StepInput::default()
    });
    assert_eq!(ex19.finished, 1);
    assert_eq!(ex19.motor_program, MOTOR_PROGRAM_GROUND);
    assert_eq!(ex19.detached_weapon_spawned, 0);
    assert_eq!(ex19.detachment_damage_applied, 0);

    // 11. Prompt selection via chud_post_action_response
    let p_turret = evaluate_prompt(&PromptInput {
        has_parent_seat: 1,
        seat_flags: TURRET_FLAGS,
        grenade_count: 2,
        has_grenade_marker: 0,
        boarding_grenade_marker: 0,
        boarding_grenade_string: 0,
        boarding_melee_string: 0,
        detach_weapon_string: 7001,
    });
    assert_eq!(p_turret.posted, 1);
    assert_eq!(p_turret.string_id, 7001);
    assert_eq!(p_turret.can_respond, 0); // gunner bit 3 set

    let p_board = evaluate_prompt(&PromptInput {
        has_parent_seat: 1,
        seat_flags: 1 << SEAT_FLAG_BOARDING_BIT,
        grenade_count: 1,
        has_grenade_marker: 1,
        boarding_grenade_marker: 500,
        boarding_grenade_string: 8001,
        boarding_melee_string: 8002,
        detach_weapon_string: 7001,
    });
    assert_eq!(p_board.posted, 1);
    assert_eq!(p_board.string_id, 8001); // grenade beats melee & detach

    let p_board_no_g = evaluate_prompt(&PromptInput {
        has_parent_seat: 1,
        seat_flags: 1 << SEAT_FLAG_BOARDING_BIT,
        grenade_count: 0,
        has_grenade_marker: 1,
        boarding_grenade_marker: 500,
        boarding_grenade_string: 8001,
        boarding_melee_string: 8002,
        detach_weapon_string: 7001,
    });
    assert_eq!(p_board_no_g.posted, 1);
    assert_eq!(p_board_no_g.string_id, 8002); // melee beats detach

    assert_eq!(active_action_from_state(STATE_ENTER), ACTION_VEHICLE_ENTER);
    assert_eq!(active_action_from_state(STATE_ENTER_A), ACTION_VEHICLE_ENTER);
    assert_eq!(active_action_from_state(STATE_EXIT), ACTION_VEHICLE_EXIT);
    assert_eq!(active_action_from_state(STATE_EXIT_AND_DETACH), ACTION_VEHICLE_EXIT_AND_DETACH);
    assert_eq!(active_action_from_state(STATE_BOARD), ACTION_VEHICLE_BOARD);
    assert_eq!(active_action_from_state(STATE_EJECTION), ACTION_VEHICLE_EJECTION);
    assert_eq!(active_action_from_state(STATE_IDLE), ACTION_NONE);

    println!("RUST_HARNESS_OK");
}
`
  );

  execFileSync(
    "rustc",
    [
      "--edition=2021",
      "-A",
      "dead_code",
      rustMain,
      "-L",
      `native=${workDir}`,
      "-l",
      "static=seat_detach_port",
      "-o",
      rustExe,
    ],
    { stdio: "pipe" }
  );
  const rustOut = execFileSync(rustExe, [], { encoding: "utf8" });
  assert.ok(rustOut.includes("RUST_HARNESS_OK"), `unexpected rust harness output: ${rustOut}`);

  return { wasmOut, combinedNativeLib, combinedWasmLib, templateCount: allTemplates.length };
}

// Compute exact byte offsets inside Scratch { SubmitInput, SubmitOutput, StepInput, StepOutput, PromptInput, PromptOutput }
// Verified against C++ wasm32 / x86_64 standard layout (all 4-byte aligned structs).
const OFF = {
  SUBMIT_IN: 0,     // 48 bytes
  SUBMIT_OUT: 48,   // 24 bytes
  STEP_IN: 72,      // 64 bytes
  STEP_OUT: 136,    // 44 bytes
  PROMPT_IN: 180,   // 32 bytes
  PROMPT_OUT: 212,  // 12 bytes
};

async function runWasmTests(wasmPath) {
  const bytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  const mem = ex.memory;
  const base = ex.h3_seat_detach_scratch_ptr();
  const dv = () => new DataView(mem.buffer);

  function callSubmit(p) {
    const v = dv();
    const o = base + OFF.SUBMIT_IN;
    v.setUint32(o + 0, p.action_flags_u32 >>> 0, true);
    v.setUint16(o + 4, p.button_flags_u16 & 0xffff, true);
    v.setUint16(o + 6, 0, true);
    v.setUint32(o + 8, p.seat_flags >>> 0, true);
    v.setUint32(o + 12, (p.vehicle_unit_flags || 0) >>> 0, true);
    v.setInt32(o + 16, p.has_parent_seat ?? 1, true);
    v.setInt32(o + 20, p.active_task_action ?? -1, true);
    v.setInt32(o + 24, p.current_state_id ?? 12, true);
    v.setFloat32(o + 28, p.channel_frame_position ?? 0, true);
    v.setInt32(o + 32, p.has_exit_clip ?? 1, true);
    v.setInt32(o + 36, p.has_boarding_occupant ?? 0, true);
    v.setInt32(o + 40, p.is_predicted ?? 0, true);
    v.setInt32(o + 44, p.force ?? 0, true);
    ex.h3_seat_detach_submit_scratch();
    const r = base + OFF.SUBMIT_OUT;
    return {
      submitted: v.getInt32(r + 0, true),
      action: v.getInt32(r + 4, true),
      animation_state: v.getInt32(r + 8, true),
      exit_to_default: v.getUint8(r + 12),
      detach: v.getUint8(r + 13),
      blocked_by_entering_gate: v.getUint8(r + 14),
      blocked_by_boarder: v.getUint8(r + 15),
      blocked_by_priority: v.getUint8(r + 16),
      recorded_exit: v.getUint8(r + 17),
      unhid_unit: v.getUint8(r + 18),
      suppressed_action: v.getUint8(r + 19),
      predicted_request: v.getUint8(r + 20),
      predicted_detach: v.getUint8(r + 21),
    };
  }

  function callStep(p) {
    const v = dv();
    const o = base + OFF.STEP_IN;
    v.setInt32(o + 0, p.frame, true);
    v.setInt32(o + 4, p.frame_count, true);
    v.setUint8(o + 8, p.exit_to_default ? 1 : 0);
    v.setUint8(o + 9, p.detach ? 1 : 0);
    v.setUint16(o + 10, 0, true);
    v.setInt32(o + 12, p.detached_weapon_def ?? -1, true);
    v.setInt32(o + 16, p.detachment_damage_def ?? -1, true);
    const inv = p.inventory_weapons || [-1, -1, -1, -1];
    const ages = p.inventory_ages || [0, 0, 0, 0];
    const sup = p.inventory_support || [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      v.setInt32(o + 20 + i * 4, inv[i], true);
      v.setInt32(o + 36 + i * 4, ages[i], true);
      v.setUint8(o + 52 + i, sup[i]);
    }
    v.setInt32(o + 56, p.current_weapon_slot ?? -1, true);
    v.setInt32(o + 60, p.desired_weapon_slot ?? -1, true);
    ex.h3_seat_detach_step_scratch();
    const r = base + OFF.STEP_OUT;
    return {
      playback_ratio: v.getFloat32(r + 0, true),
      finished: v.getUint8(r + 4),
      exit_seat_called: v.getUint8(r + 5),
      exit_reset_velocity: v.getUint8(r + 6),
      detached_weapon_spawned: v.getUint8(r + 7),
      immediate_equip: v.getUint8(r + 8),
      stowed_instead: v.getUint8(r + 9),
      detachment_damage_applied: v.getUint8(r + 10),
      exit_fast: v.getInt32(r + 12, true),
      exit_immediate_weapon_ready: v.getInt32(r + 16, true),
      motor_program: v.getInt32(r + 20, true),
      detached_weapon_def: v.getInt32(r + 24, true),
      inventory_slot_added: v.getInt32(r + 28, true),
      equipped_slot: v.getInt32(r + 32, true),
      detachment_damage_def: v.getInt32(r + 36, true),
      damage_target_vehicle: v.getInt32(r + 40, true),
    };
  }

  function callPrompt(p) {
    const v = dv();
    const o = base + OFF.PROMPT_IN;
    v.setInt32(o + 0, p.has_parent_seat ?? 1, true);
    v.setUint32(o + 4, p.seat_flags >>> 0, true);
    v.setInt32(o + 8, p.grenade_count ?? 0, true);
    v.setInt32(o + 12, p.has_grenade_marker ?? 0, true);
    v.setInt32(o + 16, p.boarding_grenade_marker ?? 0, true);
    v.setInt32(o + 20, p.boarding_grenade_string ?? 0, true);
    v.setInt32(o + 24, p.boarding_melee_string ?? 0, true);
    v.setInt32(o + 28, p.detach_weapon_string ?? 0, true);
    ex.h3_seat_detach_prompt_scratch();
    const r = base + OFF.PROMPT_OUT;
    return {
      posted: v.getInt32(r + 0, true),
      string_id: v.getInt32(r + 4, true),
      can_respond: v.getInt32(r + 8, true),
    };
  }

  // Load real game assets & extracted tags to verify against real packed data
  const boarding = JSON.parse(readFileSync(path.join(assetsDir, "boarding.json"), "utf8"));
  const sandboxData = JSON.parse(readFileSync(path.join(assetsDir, "sandbox_data.json"), "utf8"));
  const seatAudio = JSON.parse(readFileSync(path.join(assetsDir, "seat_audio", "manifest.json"), "utf8"));
  const valhallaMeta = JSON.parse(readFileSync(path.join(assetsDir, "valhalla_meta.json"), "utf8"));

  // Run tools/seat_detach.py to confirm live tag data matches
  const tagsDumpPath = path.join(workDir, "tags_dump.json");
  execFileSync("python", [path.join(root, "tools", "seat_detach.py"), "--dump", tagsDumpPath], { stdio: "pipe" });
  const tagsDump = JSON.parse(readFileSync(tagsDumpPath, "utf8"));

  // 1. Verify every vehicle in sandbox_data.json against WASM submit + prompt
  let detachableCount = 0;
  let nonDetachableCount = 0;
  for (const vd of sandboxData.vehicle_defs) {
    const rideSeats = vd.seating.ride;
    for (let si = 0; si < rideSeats.length; si++) {
      const seat = rideSeats[si];
      if (!seat) continue;
      const flags = seat.flags >>> 0;
      const bit22 = (flags & (1 << 22)) !== 0;
      const has1190 = seat.actions.some((a) => a[0] === 1190);
      assert.equal(bit22, has1190, `${vd.id} seat[${si}]: bit22 (${bit22}) must match packed 1190 clip (${has1190})`);

      const meleeOut = callSubmit({
        action_flags_u32: 1 << 5,
        button_flags_u16: 0,
        seat_flags: flags,
      });
      if (bit22) {
        detachableCount++;
        assert.equal(meleeOut.submitted, 1, `${vd.id}: melee must submit detach`);
        assert.equal(meleeOut.action, 14, `${vd.id}: action must be _action_vehicle_exit_and_detach (14)`);
        assert.equal(meleeOut.animation_state, 1190, `${vd.id}: state must be 1190 (exit_and_detach)`);
        assert.equal(meleeOut.detach, 1);
        assert.equal(meleeOut.exit_to_default, 1);

        // Verify exact packed clip & frame-13 audio cues
        const actionRow = seat.actions.find((a) => a[0] === 1190);
        const clipPath = sandboxData.seat_clips.paths[actionRow[2]];
        assert.equal(clipPath.roots.length, 14, `${vd.id}: exit_and_detach clip must be 14 frames`);
        assert.equal(clipPath.key, -1, `${vd.id}: exit_and_detach has no mid-clip primary keyframe`);
        const cues = seatAudio.clip_cues[clipPath.name];
        assert.ok(cues && cues.length === 2, `${vd.id}: expected 2 frame-13 sound cues`);
        assert.ok(cues.every(([frame]) => frame === 13), `${vd.id}: cues must trigger on frame 13`);
        assert.ok(cues.some(([, cue]) => cue === "turret_detach"), `${vd.id}: must include turret_detach cue`);

        // Step frames 0..13 in WASM and verify completion at exact frame 13
        for (let f = 0; f < 13; f++) {
          const st = callStep({
            frame: f,
            frame_count: clipPath.roots.length,
            exit_to_default: meleeOut.exit_to_default,
            detach: meleeOut.detach,
            detached_weapon_def: 100 + detachableCount,
            detachment_damage_def: 200 + detachableCount,
            inventory_weapons: [1, 2, -1, -1],
            inventory_ages: [10, 20, 0, 0],
            inventory_support: [0, 0, 0, 0],
            current_weapon_slot: 0,
            desired_weapon_slot: -1,
          });
          assert.equal(st.finished, 0);
          assert.equal(st.detached_weapon_spawned, 0);
          assert.equal(st.detachment_damage_applied, 0);
        }
        const fin = callStep({
          frame: 13,
          frame_count: clipPath.roots.length,
          exit_to_default: meleeOut.exit_to_default,
          detach: meleeOut.detach,
          detached_weapon_def: 100 + detachableCount,
          detachment_damage_def: 200 + detachableCount,
          inventory_weapons: [1, 2, -1, -1],
          inventory_ages: [10, 20, 0, 0],
          inventory_support: [0, 0, 0, 0],
          current_weapon_slot: 0,
          desired_weapon_slot: -1,
        });
        assert.equal(fin.finished, 1);
        assert.equal(fin.playback_ratio, 1.0);
        assert.equal(fin.motor_program, 0, "exit_and_detach finishes in _motor_program_ground");
        assert.equal(fin.detached_weapon_spawned, 1);
        assert.equal(fin.inventory_slot_added, 2, "preserves slots 0 & 1, adds turret to slot 2");
        assert.equal(fin.equipped_slot, 2, "unit_weapon_next_index equips support weapon over personal weapons");
        assert.equal(fin.immediate_equip, 1);
        assert.equal(fin.detachment_damage_applied, 1);
        assert.equal(fin.damage_target_vehicle, 1);

        // Verify tag metadata: 1000.0 damage > 175.0 vitality -> kills turret (resp[0] custom_response_behavior==1)
        const td = tagsDump.vehicles[vd.id];
        assert.ok(td, `missing tags dump for ${vd.id}`);
        assert.equal(td.weapon, vd.id);
        assert.equal(td.damage.lower, 1000.0);
        assert.equal(td.response.body_vitality, 175.0);
        assert.equal(td.response.kills_object, true);
        assert.equal(td.response.custom_response_behavior, 1);

        // Verify prompt via WASM chud_post_action_response
        const pOut = callPrompt({
          has_parent_seat: 1,
          seat_flags: flags,
          detach_weapon_string: 1,
        });
        assert.equal(pOut.posted, 1);
        assert.equal(pOut.string_id, 1);
      } else {
        nonDetachableCount++;
        assert.equal(meleeOut.submitted, 0, `${vd.id} seat[${si}]: non-detachable seat must ignore melee detach`);
        assert.equal(meleeOut.action, -1);
      }
    }
  }
  assert.equal(detachableCount, 2, "expected machinegun_turret + plasma_cannon detachable seats");
  assert.ok(nonDetachableCount >= 20, "expected >=20 non-detachable ride seats checked");

  // 2. Verify inventory edge cases in WASM (0 weapons, 1 weapon, 2 weapons)
  for (const [inv, expectedSlot] of [
    [[-1, -1, -1, -1], 0],
    [[7, -1, -1, -1], 1],
    [[7, 8, -1, -1], 2],
  ]) {
    const fin = callStep({
      frame: 13,
      frame_count: 14,
      exit_to_default: 1,
      detach: 1,
      detached_weapon_def: 55,
      detachment_damage_def: 66,
      inventory_weapons: inv,
      inventory_ages: [100, 200, 0, 0],
      inventory_support: [0, 0, 0, 0],
      current_weapon_slot: inv[0] >= 0 ? 0 : -1,
      desired_weapon_slot: -1,
    });
    assert.equal(fin.inventory_slot_added, expectedSlot);
    assert.equal(fin.equipped_slot, expectedSlot);
    assert.equal(fin.immediate_equip, 1);
  }

  // 3. Verify predicted simulation mode (game_simulation == 4) emits simulation_request_unit_exit_vehicle
  const predDetach = callSubmit({
    action_flags_u32: 1 << 5,
    button_flags_u16: 0,
    seat_flags: 0x05500018,
    is_predicted: 1,
  });
  assert.equal(predDetach.predicted_request, 1);
  assert.equal(predDetach.predicted_detach, 1);

  const predExit = callSubmit({
    action_flags_u32: 0,
    button_flags_u16: 1 << 2,
    seat_flags: 0x05500018,
    is_predicted: 1,
  });
  assert.equal(predExit.predicted_request, 1);
  assert.equal(predExit.predicted_detach, 0);

  // 4. Verify Valhalla static turret placement respawn timer
  const valTurret = valhallaMeta.vehicles.find((v) => v.id === "machinegun_turret");
  assert.ok(valTurret, "Valhalla must place static machinegun_turret");
  assert.equal(valTurret.respawn, 60, "Valhalla machinegun_turret respawns after 60s (1800 ticks)");

  // 5. Verify exact localized prompts from H3EK hud_messages.unic
  assert.equal(tagsDump.prompts.machinegun_turret.prompt_id, "remove_turret_melee");
  assert.equal(tagsDump.prompts.machinegun_turret.text, "Press [Q] to detach turret");
  assert.equal(tagsDump.prompts.plasma_cannon.prompt_id, "remove_cannon_melee");
  assert.equal(tagsDump.prompts.plasma_cannon.text, "Press [Q] to detach Plasma Cannon");

  // 6. Verify boarding.json clip parity
  assert.equal(boarding.clips["turret_g:any:exit_and_detach"].frames, 14);
  assert.equal(boarding.clips["turret_g:any:pgt:exit_and_detach"].frames, 14);
  assert.equal(boarding.clips["turret_g:any:exit"].frames, 20);

  return { detachableCount, nonDetachableCount };
}

async function main() {
  const build = buildAllTargetsAndRustHarness();
  const wasm = await runWasmTests(build.wasmOut);
  console.log(
    `verify_seat_detach PASS: ${build.templateCount} combined native+wasm32 templates, Rust FFI harness OK, WASM verified (${wasm.detachableCount} detachable turret seats, ${wasm.nonDetachableCount} non-detachable ride seats)`
  );
}

main().catch((err) => {
  console.error(err?.stderr ? err.stderr.toString() : err);
  process.exit(1);
});
