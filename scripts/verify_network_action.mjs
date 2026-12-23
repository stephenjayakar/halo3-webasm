import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const workDir = path.join(root, "work", "network_action");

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

function readBitsMsb(bytes, bitOffset, bitCount) {
  let acc = 0n;
  for (let i = 0; i < bitCount; i++) {
    const pos = bitOffset + i;
    const byteVal = bytes[pos >> 3] ?? 0;
    const bit = (byteVal >> (7 - (pos & 7))) & 1;
    acc = (acc << 1n) | BigInt(bit);
  }
  return Number(acc);
}

function verifyConstantsMatchCrateSource() {
  const physicsSrc = readFileSync(path.join(root, "crates", "h3-sim", "src", "physics.rs"), "utf8");
  const gameSrc = readFileSync(path.join(root, "crates", "h3-sim", "src", "game.rs"), "utf8");
  const expected = [
    ["BTN_FIRE_PRIMARY", "1 << 0", physicsSrc],
    ["BTN_JUMP", "1 << 1", physicsSrc],
    ["BTN_CROUCH", "1 << 2", physicsSrc],
    ["BTN_ZOOM", "1 << 3", physicsSrc],
    ["BTN_MELEE", "1 << 4", physicsSrc],
    ["BTN_RELOAD", "1 << 5", physicsSrc],
    ["BTN_GRENADE", "1 << 6", physicsSrc],
    ["BTN_SWITCH_WEAPON", "1 << 7", physicsSrc],
    ["BTN_FIRE_LEFT", "1 << 8", physicsSrc],
    ["BTN_EQUIP", "1 << 9", physicsSrc],
    ["BTN_RELOAD_LEFT", "1 << 10", physicsSrc],
    ["BTN_DUAL_WIELD", "1 << 11", physicsSrc],
    ["BTN_BOOST", "1 << 15", physicsSrc],
    ["BTN_PICKUP", "1 << 12", gameSrc],
  ];
  for (const [name, expr, src] of expected) {
    assert.ok(src.includes(`pub const ${name}: u32 = ${expr};`), `constant mismatch for ${name}`);
  }
}

function buildAll() {
  mkdirSync(workDir, { recursive: true });
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;
  const llvmAr = llvmBin ? path.join(llvmBin, `llvm-ar${exe}`) : `llvm-ar${exe}`;
  const rustc = `rustc${exe}`;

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

  // 1. Standalone network_action.cpp.in -> wasm32 + native x86_64
  const standaloneCpp = path.join(workDir, "network_action_standalone.cpp");
  const standaloneWasmObj = path.join(workDir, "network_action_standalone_wasm.o");
  const standaloneNativeObj = path.join(workDir, "network_action_standalone_native.o");
  const standaloneNativeLib = path.join(workDir, "network_action_port.lib");
  const standaloneWasmLib = path.join(workDir, "libnetwork_action_port.a");
  const wasmOut = path.join(workDir, "network_action_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "network_action.cpp.in"));

  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
    stdio: "inherit",
  });
  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneNativeObj], {
    stdio: "inherit",
  });
  execFileSync(llvmAr, ["rcs", standaloneNativeLib, standaloneNativeObj], { stdio: "inherit" });
  execFileSync(llvmAr, ["rcs", standaloneWasmLib, standaloneWasmObj], { stdio: "inherit" });

  const exportsList = [
    "h3_player_action_clear",
    "h3_player_action_is_source_valid",
    "h3_player_action_is_valid",
    "h3_player_action_encode",
    "h3_player_action_decode",
    "h3_player_action_compare",
    "h3_player_action_scratch_ptr",
    "h3_player_action_clear_scratch",
    "h3_player_action_valid_scratch",
    "h3_player_action_source_valid_scratch",
    "h3_player_action_encode_scratch",
    "h3_player_action_decode_scratch",
    "h3_player_action_compare_scratch",
  ];
  execFileSync(
    wasmLd,
    ["--no-entry", "--export-memory", ...exportsList.map((e) => `--export=${e}`), standaloneWasmObj, "-o", wasmOut],
    { stdio: "inherit" }
  );

  // 2. Combined build.rs template set + network_action.cpp.in -> native x86_64 & wasm32
  const buildRsSrc = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRsSrc.match(/for\s+name\s+in\s+\[([\s\S]*?)\]/);
  assert.ok(listMatch, "could not parse template list from crates/h3-sim/build.rs");
  const allTemplates = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  if (!allTemplates.includes("network_action.cpp.in")) allTemplates.push("network_action.cpp.in");
  const combinedCpp = path.join(workDir, "combined_source_port.cpp");
  const combinedNativeObj = path.join(workDir, "combined_source_port_native.o");
  const combinedWasmObj = path.join(workDir, "combined_source_port_wasm.o");
  const combinedNativeLib = path.join(workDir, "source_port.lib");
  const combinedWasmLib = path.join(workDir, "libsource_port.a");
  writeFileSync(combinedCpp, allTemplates.map((t) => expandTemplate(h3Source, t)).join(""));

  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, combinedCpp, "-o", combinedNativeObj], {
    stdio: "inherit",
  });
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, combinedCpp, "-o", combinedWasmObj], {
    stdio: "inherit",
  });
  execFileSync(llvmAr, ["rcs", combinedNativeLib, combinedNativeObj], { stdio: "inherit" });
  execFileSync(llvmAr, ["rcs", combinedWasmLib, combinedWasmObj], { stdio: "inherit" });

  // 3. Compile crates/h3-sim/src/network_action.rs for BOTH native x86_64 AND wasm32-unknown-unknown
  const networkActionRsPath = path.join(root, "crates", "h3-sim", "src", "network_action.rs").replace(/\\/g, "/");
  const shimHeader = `
#[allow(dead_code)]
pub mod physics {
    pub const BTN_FIRE_PRIMARY: u32 = 1 << 0;
    pub const BTN_JUMP: u32 = 1 << 1;
    pub const BTN_CROUCH: u32 = 1 << 2;
    pub const BTN_ZOOM: u32 = 1 << 3;
    pub const BTN_MELEE: u32 = 1 << 4;
    pub const BTN_RELOAD: u32 = 1 << 5;
    pub const BTN_GRENADE: u32 = 1 << 6;
    pub const BTN_SWITCH_WEAPON: u32 = 1 << 7;
    pub const BTN_FIRE_LEFT: u32 = 1 << 8;
    pub const BTN_EQUIP: u32 = 1 << 9;
    pub const BTN_RELOAD_LEFT: u32 = 1 << 10;
    pub const BTN_DUAL_WIELD: u32 = 1 << 11;
    pub const BTN_BOOST: u32 = 1 << 15;

    #[derive(Clone, Copy, Debug, Default)]
    pub struct PlayerInput {
        pub move_fwd: f32,
        pub move_right: f32,
        pub yaw: f32,
        pub pitch: f32,
        pub buttons: u32,
        pub prev_buttons: u32,
        pub switch_grenade: i32,
        pub give_weapon_idx: i32,
        pub give_equip_idx: i32,
    }

    impl PlayerInput {
        #[inline]
        pub fn held(&self, bit: u32) -> bool { (self.buttons & bit) != 0 }
        #[inline]
        pub fn pressed(&self, bit: u32) -> bool { (self.buttons & bit) != 0 && (self.prev_buttons & bit) == 0 }
        #[inline]
        pub fn released(&self, bit: u32) -> bool { (self.buttons & bit) == 0 && (self.prev_buttons & bit) != 0 }
    }
}

#[allow(dead_code)]
pub mod game {
    pub const BTN_PICKUP: u32 = 1 << 12;
}

#[path = "${networkActionRsPath}"]
pub mod network_action;
`;

  // 3a. wasm32 cdylib compilation check of network_action.rs linked to libnetwork_action_port.a
  const wasmRustLib = path.join(workDir, "wasm_rust_check.rs");
  const wasmRustOut = path.join(workDir, "network_action_rust.wasm");
  writeFileSync(
    wasmRustLib,
    `${shimHeader}
#[no_mangle]
pub extern "C" fn test_roundtrip_smoke() -> i32 {
    let inp = physics::PlayerInput {
        move_fwd: 1.0,
        move_right: -0.5,
        yaw: 1.25,
        pitch: -0.3,
        buttons: physics::BTN_FIRE_PRIMARY | physics::BTN_JUMP | game::BTN_PICKUP,
        prev_buttons: 0,
        switch_grenade: 1,
        give_weapon_idx: 4,
        give_equip_idx: 2,
    };
    let enc = match network_action::encode_player_input(&inp) {
        Ok(e) => e,
        Err(_) => return -1,
    };
    let dec = match network_action::decode_player_input(enc.as_slice(), 0) {
        Ok(d) => d,
        Err(_) => return -2,
    };
    if dec.give_weapon_idx != -1 || dec.give_equip_idx != -1 { return -3; }
    if dec.buttons != inp.buttons { return -4; }
    enc.bit_len() as i32
}
`
  );
  execFileSync(
    rustc,
    [
      "--edition=2021",
      "--crate-type=cdylib",
      "--target=wasm32-unknown-unknown",
      "-O",
      wasmRustLib,
      "-L",
      `native=${workDir}`,
      "-l",
      "static=network_action_port",
      "-o",
      wasmRustOut,
    ],
    { stdio: "inherit" }
  );

  // 3b. Native Rust comprehensive test harness + vector exporter for WASM bitwise parity
  const rustMain = path.join(workDir, "rust_harness.rs");
  const rustExe = path.join(workDir, `rust_harness${exe}`);
  writeFileSync(
    rustMain,
    `${shimHeader}
use game::BTN_PICKUP;
use network_action::*;
use physics::*;

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn emit_vector(name: &str, raw: &RawPlayerAction) {
    let enc = encode_action(raw).expect("vector encode must succeed");
    let dec = decode_action(enc.as_slice()).expect("vector decode must succeed");
    assert_eq!(dec.bytes_read, enc.byte_len());
    assert_eq!(dec.bits_read, enc.bit_len());
    // Re-encoding decoded action must be 100% idempotent
    let enc2 = encode_action(&dec.raw).expect("re-encode must succeed");
    assert_eq!(enc2.as_slice(), enc.as_slice(), "non-idempotent wire bytes for {name}");
    assert_eq!(enc2.bit_len(), enc.bit_len());
    let mut cmp_copy = dec.raw;
    assert!(compare_actions(raw, &mut cmp_copy), "player_action_compare failed for {name}");
    println!("VEC|{}|{}|{}|{}|{}", name, enc.bit_len(), hex(raw), hex(enc.as_slice()), hex(&dec.raw));
}

fn main() {
    // 1. Cleared action exact 116-byte POD layout & minimal 119-bit (15-byte) encoding
    let cleared = clear_action();
    assert_eq!(cleared.len(), 0x74);
    assert!(is_action_valid(&cleared));
    assert!(is_source_action_valid(&cleared));
    assert_eq!(action_unit_input_flags(&cleared), None);
    assert_eq!(cleared[OFFSET_UNIT_FLAGS], 255);
    assert_eq!(action_weapons(&cleared), (-1, [-1, -1]));
    assert_eq!(action_grenade(&cleared), -1);
    assert_eq!(action_zoom(&cleared), -1);
    assert_eq!(action_interaction(&cleared), (0, 0, -1, -1));
    let enc_clear = encode_action(&cleared).unwrap();
    assert_eq!(enc_clear.bit_len(), MIN_ENCODED_BITS);
    assert_eq!(enc_clear.byte_len(), MIN_ENCODED_BYTES);
    emit_vector("cleared", &cleared);

    // 2. Neutral PlayerInput roundtrip & zero error on cardinal movement
    let neutral = PlayerInput {
        give_weapon_idx: 9,
        give_equip_idx: 3,
        ..PlayerInput::default()
    };
    let raw_neutral = player_input_to_action(&neutral);
    let enc_neutral = encode_action(&raw_neutral).unwrap();
    let dec_neutral = decode_action(enc_neutral.as_slice()).unwrap();
    let out_neutral = action_to_player_input(&dec_neutral.raw, 0).unwrap();
    assert_eq!(out_neutral.move_fwd, 0.0);
    assert_eq!(out_neutral.move_right, 0.0);
    assert_eq!(out_neutral.yaw, 0.0);
    // Halo 3 pitch uses 12-bit exact_midpoint=false (4095 steps), so 0.0 quantizes to 2048 -> +pi/4095.
    assert!((out_neutral.pitch - WIRE_PI / 4095.0).abs() < 1e-6);
    assert_eq!(out_neutral.buttons, 0);
    assert_eq!(out_neutral.switch_grenade, 0);
    assert_eq!(out_neutral.give_weapon_idx, -1, "arsenal weapon grant must never survive");
    assert_eq!(out_neutral.give_equip_idx, -1, "arsenal equip grant must never survive");
    emit_vector("neutral", &raw_neutral);

    // 3. Cardinal movement sign check (+move_right => -move.y) and NaN/Inf clamping
    for &(fwd, right) in &[(1.0f32, 0.0f32), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0), (1.0, -1.0), (-1.0, 1.0)] {
        let inp = PlayerInput { move_fwd: fwd, move_right: right, ..PlayerInput::default() };
        let raw = player_input_to_action(&inp);
        assert_eq!(action_move(&raw), (fwd, if right == 0.0 { 0.0 } else { -right }));
        let rt = quantize_player_input(&inp).unwrap();
        assert_eq!(rt.move_fwd, fwd);
        assert_eq!(rt.move_right, right);
    }
    let bad_floats = PlayerInput {
        move_fwd: f32::NAN,
        move_right: f32::INFINITY,
        yaw: f32::NEG_INFINITY,
        pitch: f32::NAN,
        ..PlayerInput::default()
    };
    let rt_bad = quantize_player_input(&bad_floats).unwrap();
    assert_eq!((rt_bad.move_fwd, rt_bad.move_right, rt_bad.yaw), (0.0, 0.0, 0.0));
    assert!((rt_bad.pitch - WIRE_PI / 4095.0).abs() < 1e-6);

    // 4. Aim yaw wrap (negative, >2pi, signed) & pitch clamp
    for &(yaw, pitch) in &[(-1.5f32, 0.75f32), (0.0, -1.49), (3.1, 1.49), (-3.0, 0.0), (7.5, -2.5)] {
        let inp = PlayerInput { yaw, pitch, ..PlayerInput::default() };
        let rt = quantize_player_input(&inp).unwrap();
        let mut dy = (rt.yaw - yaw) % WIRE_TWO_PI;
        if dy > WIRE_PI { dy -= WIRE_TWO_PI; }
        if dy < -WIRE_PI { dy += WIRE_TWO_PI; }
        assert!(dy.abs() < 0.002, "yaw error too large: {yaw} -> {} (dy={dy})", rt.yaw);
        assert!((rt.pitch - pitch).abs() < 0.002, "pitch error too large: {pitch} -> {}", rt.pitch);
    }

    // 5. Every single one of the 14 PlayerInput buttons individually & combined
    let all_btns = [
        BTN_FIRE_PRIMARY, BTN_JUMP, BTN_CROUCH, BTN_ZOOM, BTN_MELEE, BTN_RELOAD,
        BTN_GRENADE, BTN_SWITCH_WEAPON, BTN_FIRE_LEFT, BTN_EQUIP, BTN_RELOAD_LEFT,
        BTN_DUAL_WIELD, BTN_PICKUP, BTN_BOOST,
    ];
    for &b in &all_btns {
        let inp = PlayerInput { buttons: b, ..PlayerInput::default() };
        let rt = quantize_player_input(&inp).unwrap();
        assert_eq!(rt.buttons, b, "single button {b:#x} failed lossless roundtrip (got {:#x})", rt.buttons);
    }
    let combined_mask: u32 = all_btns.iter().copied().fold(0, |a, b| a | b);
    let inp_all = PlayerInput {
        move_fwd: 0.5,
        move_right: -0.75,
        yaw: -0.85,
        pitch: 0.42,
        buttons: combined_mask,
        prev_buttons: BTN_PICKUP,
        switch_grenade: -1,
        give_weapon_idx: 12,
        give_equip_idx: 5,
    };
    let raw_all = player_input_to_action(&inp_all);
    // Pickup was held on prev tick too => pressed bit (bit 2) NOT set, down|held (bits 0,1) set
    assert_eq!(action_button_flags(&raw_all) & (ACTION_PRIMARY_DOWN | ACTION_PRIMARY_HELD | ACTION_PRIMARY_PRESSED),
               ACTION_PRIMARY_DOWN | ACTION_PRIMARY_HELD);
    // Dual wield was newly pressed => down|held|pressed (bits 4,5,6) set
    assert_eq!(action_button_flags(&raw_all) & (ACTION_SECONDARY_DOWN | ACTION_SECONDARY_HELD | ACTION_SECONDARY_PRESSED),
               ACTION_SECONDARY_DOWN | ACTION_SECONDARY_HELD | ACTION_SECONDARY_PRESSED);
    let rt_all = quantize_player_input(&inp_all).unwrap();
    assert_eq!(rt_all.buttons, combined_mask);
    assert_eq!(rt_all.prev_buttons, BTN_PICKUP);
    assert_eq!(rt_all.switch_grenade, 0, "stateless decode must not fabricate grenade delta");
    assert_eq!(rt_all.give_weapon_idx, -1);
    assert_eq!(rt_all.give_equip_idx, -1);
    emit_vector("all_buttons", &raw_all);

    // 6. All 15 web/src/input.js browser ABI bits
    for bit in 0..15u32 {
        let sim_btn = web_buttons_to_sim_buttons(1u32 << bit);
        let inp = PlayerInput { buttons: sim_btn, ..PlayerInput::default() };
        let rt = quantize_player_input(&inp).unwrap();
        assert_eq!(rt.buttons, sim_btn, "browser ABI bit {bit} failed roundtrip");
        if bit != 6 {
            assert_eq!(sim_buttons_to_web_buttons(rt.buttons), 1u32 << bit);
        } else {
            // Combined BTN.RELOAD (1<<6) expands to RELOAD_RIGHT (1<<13) | RELOAD_LEFT (1<<14)
            assert_eq!(sim_buttons_to_web_buttons(rt.buttons), (1 << 13) | (1 << 14));
        }
    }

    // 7. Context-aware seat, dual-wield, grenade cycle, zoom level, pickup interaction
    let seat_ctx = ActionStateContext {
        unit_input_flags: Some(9),
        in_seat: true,
        dual_wielding: false,
        weapon_set_id: 3,
        primary_weapon_slot: 0,
        secondary_weapon_slot: -1,
        active_grenade: Some(0),
        grenade_counts: [2, 0, 1, 3],
        desired_zoom: Some(2),
        interaction_type: INTERACTION_VEHICLE_ENTER,
        interaction_object: 0x0001_0042,
        interaction_seat_or_flags: 17,
        melee_target_unit: 0x0002_0007,
        velocity_exceeds_motion_tracker: true,
    };
    let seat_inp = PlayerInput {
        move_fwd: 1.0,
        move_right: 0.25,
        yaw: 2.345,
        pitch: -0.61,
        buttons: BTN_BOOST | BTN_MELEE | BTN_FIRE_PRIMARY | BTN_PICKUP,
        prev_buttons: 0,
        switch_grenade: 1,
        give_weapon_idx: 2,
        give_equip_idx: 1,
    };
    let (raw_seat, ext_seat) = player_input_to_action_with_context(&seat_inp, &seat_ctx);
    assert_eq!(action_unit_input_flags(&raw_seat), Some(9));
    assert_ne!(action_flags_field(&raw_seat) & FLAG_SEAT_LEFT_TRIGGER, 0);
    assert_ne!(action_flags_field(&raw_seat) & FLAG_SEAT_MELEE_TRIGGER, 0);
    assert_eq!(action_grenade(&raw_seat), 2, "grenade +1 from 0 skipping empty slot 1 must select 2");
    assert_eq!(action_zoom(&raw_seat), 2);
    assert_eq!(action_interaction(&raw_seat), (INTERACTION_VEHICLE_ENTER, 17, 0x0001_0042, 0x0002_0007));
    assert_eq!(ext_seat.switch_grenade_delta, 1);
    assert!(!ext_seat.raw_zoom_button);
    let dec_seat = decode_action(encode_action(&raw_seat).unwrap().as_slice()).unwrap();
    assert_eq!(action_unit_input_flags(&dec_seat.raw), Some(9));
    assert_eq!(action_grenade(&dec_seat.raw), 2);
    assert_eq!(action_zoom(&dec_seat.raw), 2);
    assert_eq!(action_interaction(&dec_seat.raw), (INTERACTION_VEHICLE_ENTER, 17, 0x0001_0042, 0x0002_0007));
    assert_eq!(dec_seat.raw[OFFSET_VELOCITY_EXCEEDS_MOTION_TRACKER], 1);
    // With platform extension, raw_zoom_button=false overrides zoom=2, switch_grenade=+1 preserved
    let seat_rt = action_to_player_input_with_extension(&dec_seat.raw, 0, Some(ext_seat)).unwrap();
    assert_eq!(seat_rt.buttons, seat_inp.buttons);
    assert_eq!(seat_rt.switch_grenade, 1);
    emit_vector("seat_context", &raw_seat);

    // 8. Dual-wield + weapon pickup interaction
    let dual_ctx = ActionStateContext {
        unit_input_flags: Some(4),
        in_seat: false,
        dual_wielding: true,
        weapon_set_id: 7,
        primary_weapon_slot: 1,
        secondary_weapon_slot: 3,
        active_grenade: Some(0),
        grenade_counts: [2, 0, 1, 3],
        desired_zoom: Some(-1),
        interaction_type: INTERACTION_MP_WEAPON_PICKUP,
        interaction_object: 0x0005_0011,
        interaction_seat_or_flags: 0xB,
        melee_target_unit: -1,
        velocity_exceeds_motion_tracker: false,
    };
    let dual_inp = PlayerInput {
        move_fwd: -0.5,
        move_right: 1.0,
        yaw: -2.1,
        pitch: 0.2,
        buttons: BTN_FIRE_PRIMARY | BTN_FIRE_LEFT | BTN_RELOAD_LEFT | BTN_DUAL_WIELD,
        prev_buttons: 0,
        switch_grenade: -1,
        give_weapon_idx: -1,
        give_equip_idx: -1,
    };
    let (raw_dual, _) = player_input_to_action_with_context(&dual_inp, &dual_ctx);
    assert_eq!(action_weapons(&raw_dual), (7, [1, 3]));
    assert_eq!(action_grenade(&raw_dual), 3, "grenade -1 from 0 must wrap to slot 3");
    assert_eq!(action_interaction(&raw_dual), (INTERACTION_MP_WEAPON_PICKUP, 0xB, 0x0005_0011, -1));
    emit_vector("dual_pickup", &raw_dual);

    // 9. Maximal 284-bit / 36-byte action (including map_editor_rotation + aim_assist + lead_vector)
    let mut raw_max = raw_seat;
    raw_max[OFFSET_MAP_EDITOR_ROTATION_VALID] = 1;
    raw_max[OFFSET_EXTRA_X..OFFSET_EXTRA_X + 4].copy_from_slice(&0.5f32.to_le_bytes());
    raw_max[OFFSET_EXTRA_Y..OFFSET_EXTRA_Y + 4].copy_from_slice(&(-0.5f32).to_le_bytes());
    raw_max[OFFSET_EXTRA_SHORT..OFFSET_EXTRA_SHORT + 2].copy_from_slice(&3u16.to_le_bytes());
    // s_aim_assist_targeting_result @ 0x4C:
    //   0x4C target_player_index = 11 (4 bits)
    //   0x50 target_object_index = 0x11223344
    //   0x54 model_target = 19 (5 bits)
    //   0x58 primary_autoaim_level = 0.75
    //   0x5C secondary_autoaim_level = 0.25
    //   0x60..0x6C lead_vector = (2.5, -1.25, 0.75) (mag ~2.89 in [0.01, 15.0])
    //   0x6C flags = 6 (bit 1 autoaim + bit 2 lead_vector; bit 0 = 0 so primary/secondary > 0 valid)
    raw_max[0x4C..0x50].copy_from_slice(&11i32.to_le_bytes());
    raw_max[0x50..0x54].copy_from_slice(&0x1122_3344i32.to_le_bytes());
    raw_max[0x54..0x58].copy_from_slice(&19i32.to_le_bytes());
    raw_max[0x58..0x5C].copy_from_slice(&0.75f32.to_le_bytes());
    raw_max[0x5C..0x60].copy_from_slice(&0.25f32.to_le_bytes());
    raw_max[0x60..0x64].copy_from_slice(&2.5f32.to_le_bytes());
    raw_max[0x64..0x68].copy_from_slice(&(-1.25f32).to_le_bytes());
    raw_max[0x68..0x6C].copy_from_slice(&0.75f32.to_le_bytes());
    raw_max[0x6C..0x70].copy_from_slice(&6u32.to_le_bytes());
    assert!(is_action_valid(&raw_max));
    let enc_max = encode_action(&raw_max).unwrap();
    assert_eq!(enc_max.bit_len(), MAX_ENCODED_BITS);
    assert_eq!(enc_max.byte_len(), MAX_ENCODED_BYTES);
    emit_vector("maximal_284b", &raw_max);

    // 10. Corrupt / adversarial encoder & decoder protection
    assert_eq!(decode_action(&[]), Err(ActionCodecError::TruncatedInput));
    assert_eq!(decode_action_prefix(&[]), Err(ActionCodecError::TruncatedInput));

    // Every truncated prefix of maximal_286b & cleared must fail with TruncatedInput
    for n in 1..enc_clear.byte_len() {
        assert_eq!(decode_action(&enc_clear.as_slice()[..n]), Err(ActionCodecError::TruncatedInput),
                   "cleared prefix len {n} should fail");
    }
    for n in 1..enc_max.byte_len() {
        let res = decode_action(&enc_max.as_slice()[..n]);
        assert!(res.is_err(), "maximal prefix len {n} must not succeed");
    }

    // Trailing bytes rejected by decode_action, accepted by decode_action_prefix
    let mut with_tail = enc_clear.as_slice().to_vec();
    with_tail.extend_from_slice(&[0xAA, 0xBB, 0xCC]);
    assert_eq!(decode_action(&with_tail), Err(ActionCodecError::TrailingBytes));
    let pref = decode_action_prefix(&with_tail).unwrap();
    assert_eq!(pref.bytes_read, enc_clear.byte_len());
    assert_eq!(pref.bits_read, enc_clear.bit_len());

    // Huge 64 KiB buffer: bounded read, never OOB
    let mut huge = vec![0u8; 65536];
    huge[..enc_max.byte_len()].copy_from_slice(enc_max.as_slice());
    let huge_dec = decode_action_prefix(&huge).unwrap();
    assert_eq!(huge_dec.bytes_read, MAX_ENCODED_BYTES);

    // All 0xFF (36 bytes): invalid weapon index 6 >= 4
    let all_ff = [0xFFu8; 36];
    assert_eq!(decode_action(&all_ff), Err(ActionCodecError::InvalidAction));

    // Leading 'debg' magic header: original c_bitstream::reset sets m_error_occurred
    let mut debg = [0u8; 36];
    debg[0..4].copy_from_slice(b"debg");
    assert_eq!(decode_action(&debg), Err(ActionCodecError::CorruptBitstream));

    // BufferTooSmall on encode_action_into
    let mut tiny = [0u8; 10];
    assert_eq!(encode_action_into(&cleared, &mut tiny), Err(ActionCodecError::BufferTooSmall));

    // Invalid raw actions rejected before encoding
    let mut bad_zoom = cleared;
    bad_zoom[OFFSET_ZOOM..OFFSET_ZOOM + 2].copy_from_slice(&3i16.to_le_bytes());
    assert!(is_source_action_valid(&bad_zoom), "source validator allows zoom=3");
    assert!(!is_action_valid(&bad_zoom), "wire validator must reject zoom=3 (overflows 2-bit zoom+1)");
    assert_eq!(encode_action(&bad_zoom), Err(ActionCodecError::InvalidAction));

    let mut dup_weap = cleared;
    dup_weap[OFFSET_WEAPONS_PRIMARY] = 1;
    dup_weap[OFFSET_WEAPONS_SECONDARY] = 1;
    assert!(!is_source_action_valid(&dup_weap));
    assert_eq!(encode_action(&dup_weap), Err(ActionCodecError::InvalidAction));

    let mut bad_inter = cleared;
    bad_inter[OFFSET_INTERACTION_TYPE..OFFSET_INTERACTION_TYPE + 2].copy_from_slice(&4u16.to_le_bytes());
    assert!(!is_source_action_valid(&bad_inter), "interaction type!=0 with object=-1 must fail");

    let mut bad_aa = cleared;
    bad_aa[0x58..0x5C].copy_from_slice(&0.5f32.to_le_bytes()); // primary_autoaim=0.5, target_object=-1
    assert!(!is_source_action_valid(&bad_aa));

    let mut bad_nan = cleared;
    bad_nan[OFFSET_FACING_YAW..OFFSET_FACING_YAW + 4].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(!is_action_valid(&bad_nan));
    assert_eq!(encode_action(&bad_nan), Err(ActionCodecError::InvalidAction));

    // Overflowing lead_vector squared norm must be rejected cleanly (no 0/0 NaN trap in WASM)
    let mut bad_lv = raw_max;
    bad_lv[0x60..0x64].copy_from_slice(&1e30f32.to_le_bytes());
    bad_lv[0x64..0x68].copy_from_slice(&1e30f32.to_le_bytes());
    bad_lv[0x68..0x6C].copy_from_slice(&1e30f32.to_le_bytes());
    assert!(!is_action_valid(&bad_lv));
    assert_eq!(encode_action(&bad_lv), Err(ActionCodecError::InvalidAction));

    // Deterministic PRNG fuzz: 2,000 arbitrary buffers of length 0..=64
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next_u64 = || {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        state.wrapping_mul(0x2545_F491_4F6C_DD1D)
    };
    let mut fuzz_ok = 0usize;
    let mut fuzz_err = 0usize;
    for i in 0..2000usize {
        let len = i % 65;
        let mut buf = [0u8; 64];
        for b in &mut buf[..len] {
            *b = (next_u64() >> 56) as u8;
        }
        match decode_action_prefix(&buf[..len]) {
            Ok(d) => {
                fuzz_ok += 1;
                assert!(is_action_valid(&d.raw));
                assert!(d.bits_read >= MIN_ENCODED_BITS && d.bits_read <= MAX_ENCODED_BITS);
                assert!(d.bytes_read <= len);
                let re = encode_action(&d.raw).expect("any decoded action must re-encode cleanly");
                assert_eq!(re.bit_len(), d.bits_read);
                let pi = action_to_player_input(&d.raw, 0).unwrap();
                assert_eq!(pi.give_weapon_idx, -1);
                assert_eq!(pi.give_equip_idx, -1);
                assert!(pi.move_fwd.is_finite() && pi.move_right.is_finite());
                assert!(pi.yaw.is_finite() && pi.pitch.is_finite());
            }
            Err(_) => {
                fuzz_err += 1;
            }
        }
    }
    assert!(fuzz_err > 1500, "most random buffers should fail validation/truncation (err={fuzz_err}, ok={fuzz_ok})");
    println!("FUZZ|ok={fuzz_ok}|err={fuzz_err}");
}
`
  );

  execFileSync(
    rustc,
    [
      "--edition=2021",
      "-O",
      rustMain,
      "-L",
      `native=${workDir}`,
      "-l",
      "static=network_action_port",
      "-o",
      rustExe,
    ],
    { stdio: "inherit" }
  );

  return { wasmOut, wasmRustOut, rustExe, templateCount: allTemplates.length };
}

function hexToBytes(hexStr) {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(arr) {
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function verifyWireBitOracle(name, wireBytes, rawBytes) {
  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  let bit = 0;
  const take = (n) => {
    const v = readBitsMsb(wireBytes, bit, n);
    bit += n;
    return v;
  };
  const unitValid = take(1);
  assert.equal(unitValid, dv.getInt32(0x00, true), `${name}: unit_valid`);
  if (unitValid === 1) {
    assert.equal(take(4), rawBytes[0x04], `${name}: unit_flags`);
  }
  assert.equal(take(32) >>> 0, dv.getUint32(0x08, true), `${name}: flags`);
  assert.equal(take(14), dv.getUint16(0x34, true), `${name}: action_flags`);
  take(13); // yaw
  take(12); // pitch
  take(5); // move.x
  take(5); // move.y
  const mapRot = take(1);
  assert.equal(mapRot, rawBytes[0x1c], `${name}: map_editor_rotation_valid`);
  if (mapRot) {
    take(5);
    take(5);
  }
  assert.equal(take(2), dv.getUint16(0x28, true), `${name}: extra_short`);
  take(5); // primary
  take(5); // secondary
  assert.equal(take(5) - 1, dv.getInt16(0x36, true), `${name}: weapons.set_identifier`);
  assert.equal(take(3) - 1, dv.getInt8(0x38), `${name}: weapons[0]`);
  assert.equal(take(3) - 1, dv.getInt8(0x39), `${name}: weapons[1]`);
  assert.equal(take(3) - 1, dv.getInt16(0x3a, true), `${name}: grenade`);
  assert.equal(take(2) - 1, dv.getInt16(0x3c, true), `${name}: zoom`);
  const interType = take(4);
  assert.equal(interType, dv.getUint16(0x40, true), `${name}: interaction.type`);
  if (interType !== 0) {
    assert.equal(take(32) | 0, dv.getInt32(0x44, true), `${name}: interaction.object`);
    if (interType === 4 || interType === 5 || interType === 8) {
      assert.equal(take(6), dv.getInt16(0x42, true), `${name}: interaction.seat_index`);
    } else if (interType === 1 || interType === 9) {
      assert.equal(take(4), rawBytes[0x42], `${name}: interaction.weapon_flags`);
    }
  }
  const hasMelee = take(1);
  const meleeUnit = dv.getInt32(0x48, true);
  assert.equal(hasMelee, meleeUnit !== -1 ? 1 : 0, `${name}: melee_exists`);
  if (hasMelee) {
    assert.equal(take(32) | 0, meleeUnit, `${name}: melee_unit`);
  }
  const hasAa = take(1);
  if (hasAa) {
    take(4); // primary_autoaim
    take(4); // secondary_autoaim
    const aaFlags = take(3);
    assert.equal(aaFlags, dv.getUint32(0x6c, true), `${name}: aim_assist.flags`);
    if (aaFlags & 4) {
      const isZero = take(1);
      if (!isZero) {
        take(19);
        take(8);
      }
    }
    const targetObj = take(32) | 0;
    assert.equal(targetObj, dv.getInt32(0x50, true), `${name}: aim_assist.target_object`);
    if (targetObj !== -1) {
      const hasModel = take(1);
      if (hasModel) {
        assert.equal(take(5), dv.getInt32(0x54, true), `${name}: aim_assist.model_target`);
      }
    }
  }
  const hasTp = take(1);
  if (hasTp) {
    assert.equal(take(4), dv.getInt32(0x4c, true) & 0xffff, `${name}: target_player`);
  }
  assert.equal(take(1), rawBytes[0x70], `${name}: velocity_exceeds_motion_tracker`);
  return bit;
}

async function run() {
  verifyConstantsMatchCrateSource();
  const { wasmOut, wasmRustOut, rustExe, templateCount } = buildAll();

  // Execute native Rust harness and capture golden vectors
  const nativeOut = execFileSync(rustExe, [], { encoding: "utf8" });
  const vectors = [];
  let fuzzSummary = "";
  for (const line of nativeOut.trim().split(/\r?\n/)) {
    if (line.startsWith("VEC|")) {
      const [, name, bitsStr, rawHex, wireHex, decHex] = line.split("|");
      vectors.push({ name, bits: Number(bitsStr), rawHex, wireHex, decHex });
    } else if (line.startsWith("FUZZ|")) {
      fuzzSummary = line;
    }
  }
  assert.equal(vectors.length, 6, "expected 6 golden vectors from native harness");

  // Execute standalone C++ WASM module and verify BITWISE parity with native
  const { instance: cppInst } = await WebAssembly.instantiate(readFileSync(wasmOut), {});
  const exp = cppInst.exports;
  const mem = new Uint8Array(exp.memory.buffer);
  const scratchPtr = exp.h3_player_action_scratch_ptr();
  // Layout of Scratch:
  //   action_a: 0..116 (padded to 8 -> 120)
  //   action_b: 120..236 (padded to 8 -> 240)
  //   wire:     240..304
  //   bits:     304..308
  const OFF_A = 0;
  const OFF_B = 120;
  const OFF_WIRE = 240;
  const OFF_BITS = 304;
  const dvMem = new DataView(exp.memory.buffer);

  for (const vec of vectors) {
    const rawIn = hexToBytes(vec.rawHex);
    const wireNative = hexToBytes(vec.wireHex);
    const decNative = hexToBytes(vec.decHex);

    // 1. Verify wire bitstream bit-by-bit against simulation_encoding.cpp layout
    const oracleBits = verifyWireBitOracle(vec.name, wireNative, rawIn);
    assert.equal(oracleBits, vec.bits, `${vec.name}: oracle bit count mismatch`);

    // 2. Run WASM encode & decode via scratch
    mem.set(rawIn, scratchPtr + OFF_A);
    assert.equal(exp.h3_player_action_valid_scratch(), 1, `WASM valid failed for ${vec.name}`);
    const wasmBytes = exp.h3_player_action_encode_scratch(64);
    assert.equal(wasmBytes, wireNative.length, `WASM byte count mismatch for ${vec.name}`);
    const wasmBits = dvMem.getInt32(scratchPtr + OFF_BITS, true);
    assert.equal(wasmBits, vec.bits, `WASM bit count mismatch for ${vec.name}`);
    const wasmWire = mem.slice(scratchPtr + OFF_WIRE, scratchPtr + OFF_WIRE + wasmBytes);
    assert.equal(bytesToHex(wasmWire), vec.wireHex, `WASM!=Native wire bytes for ${vec.name}`);

    const wasmDecBytes = exp.h3_player_action_decode_scratch(wasmBytes);
    assert.equal(wasmDecBytes, wasmBytes, `WASM decode byte count mismatch for ${vec.name}`);
    const wasmDecBits = dvMem.getInt32(scratchPtr + OFF_BITS, true);
    assert.equal(wasmDecBits, vec.bits, `WASM decode bit count mismatch for ${vec.name}`);
    const wasmDecRaw = mem.slice(scratchPtr + OFF_B, scratchPtr + OFF_B + 116);
    assert.equal(bytesToHex(wasmDecRaw), vec.decHex, `WASM!=Native decoded 116B POD for ${vec.name}`);

    // 3. Compare in WASM
    assert.equal(exp.h3_player_action_compare_scratch(), 1, `WASM compare failed for ${vec.name}`);
  }

  // Verify corrupt/truncated cases in WASM match native error codes without trapping
  assert.equal(exp.h3_player_action_decode_scratch(0), -1, "WASM empty decode must return -1");
  mem.fill(0, scratchPtr + OFF_WIRE, scratchPtr + OFF_WIRE + 14);
  assert.equal(exp.h3_player_action_decode_scratch(14), -3, "WASM 14-byte zero decode must return -3 (truncated)");
  mem.fill(0xff, scratchPtr + OFF_WIRE, scratchPtr + OFF_WIRE + 36);
  assert.equal(exp.h3_player_action_decode_scratch(36), -2, "WASM 36x0xFF decode must return -2 (invalid)");
  mem.set(Buffer.from("debg"), scratchPtr + OFF_WIRE);
  assert.equal(exp.h3_player_action_decode_scratch(36), -4, "WASM 'debg' header must return -4");

  // Execute Rust-compiled wasm32 module smoke test
  const { instance: rustWasmInst } = await WebAssembly.instantiate(readFileSync(wasmRustOut), {});
  const rustWasmBits = rustWasmInst.exports.test_roundtrip_smoke();
  assert.equal(rustWasmBits, 119, "Rust wasm32 roundtrip smoke failed");

  console.log(
    `PASS: network_action verified (native + wasm32 standalone + ${templateCount} combined build.rs templates, ` +
      `${vectors.length} bitwise-matched vectors, wire bit oracle, Rust wasm32 cdylib, ${fuzzSummary})`
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
