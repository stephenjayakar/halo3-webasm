import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { mat4FromPosQuat } from "../web/src/anim.js";
import { BoardingPoseEvaluator, parseBoarding } from "../web/src/boarding.js";
import { createMat4, fromPosYawPitchRoll, mul } from "../web/src/mat4.js";
import { parseSpartanSkin } from "../web/src/packs.js";
import {
  SEAT_ROOT_IDS,
  SeatRootAdapter,
  buildPreEntryRootWorldMat,
  extractLocalOrientationsFromNodeMatrices,
} from "../web/src/seat_root.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "seat_root");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

function readArrayBuffer(filePath) {
  const buf = readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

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

  // 1. Standalone seat_root.cpp.in -> wasm32 binary
  const standaloneCpp = path.join(workDir, "seat_root_standalone.cpp");
  const standaloneWasmObj = path.join(workDir, "seat_root_standalone_wasm.o");
  const standaloneNativeObj = path.join(workDir, "seat_root_standalone_native.o");
  const standaloneNativeLib = path.join(workDir, "seat_root_port.lib");
  const wasmOut = path.join(workDir, "seat_root_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "seat_root.cpp.in"));

  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
    stdio: "pipe",
  });
  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneNativeObj], {
    stdio: "pipe",
  });
  execFileSync(llvmAr, ["rcs", standaloneNativeLib, standaloneNativeObj], { stdio: "pipe" });

  const exportsList = [
    "h3_seat_root_state_size",
    "h3_seat_root_standard_interpolation_time",
    "h3_seat_root_compute_interpolation_time",
    "h3_seat_root_init",
    "h3_seat_root_enter_seat",
    "h3_seat_root_start_state",
    "h3_seat_root_exit_seat",
    "h3_seat_root_tick",
    "h3_seat_root_present",
    "h3_seat_root_seed_pose",
    "h3_seat_root_reset_interpolation",
    "h3_seat_root_get_status",
    "h3_seat_root_scratch_ptr",
    "h3_seat_root_slot_init_scratch",
    "h3_seat_root_slot_enter_scratch",
    "h3_seat_root_slot_state_scratch",
    "h3_seat_root_slot_exit_scratch",
    "h3_seat_root_slot_tick_scratch",
    "h3_seat_root_slot_present_scratch",
    "h3_seat_root_slot_seed_pose_scratch",
    "h3_seat_root_slot_reset_interp_scratch",
    "h3_seat_root_slot_status_scratch",
  ];
  execFileSync(
    wasmLd,
    ["--no-entry", "--export-memory", ...exportsList.map((e) => `--export=${e}`), standaloneWasmObj, "-o", wasmOut],
    { stdio: "pipe" }
  );

  // 2. Combined build.rs template set (parsed live from build.rs) + seat_root.cpp.in for native & wasm32
  const buildRsSrc = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRsSrc.match(/for\s+name\s+in\s+\[([\s\S]*?)\]/);
  assert.ok(listMatch, "could not parse template list from crates/h3-sim/build.rs");
  const allTemplates = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  if (!allTemplates.includes("seat_root.cpp.in")) allTemplates.push("seat_root.cpp.in");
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

  // 3. Rust FFI native + wasm32 scratch harness compiling crates/h3-sim/src/seat_root.rs directly
  const rustMain = path.join(workDir, "rust_harness.rs");
  const seatRootRsPath = path.join(root, "crates", "h3-sim", "src", "seat_root.rs").replace(/\\/g, "/");
  writeFileSync(
    rustMain,
    `#[path = "${seatRootRsPath}"]
mod seat_root;

fn main() {
    let parents = [-1i16, 0, 1];
    let bind_pos = [0.0f32, 0.0, 0.394385];
    let bind_quat = [0.5f32, 0.5, 0.5, -0.5];
    let mut b = seat_root::SeatRootBlender::new(&parents, bind_pos, bind_quat, None);

    let std_t = unsafe { seat_root::h3_seat_root_standard_interpolation_time() };
    assert!((std_t - 0.26666668f32).abs() < 1e-7);

    let seat_mat: [f32; 16] = [
        1.,0.,0.,0., 0.,1.,0.,0., 0.,0.,1.,0., 10.,5.,2.,1.
    ];
    let pre_root: [f32; 16] = [
        0.,1.,0.,0., -1.,0.,0.,0., 0.,0.,1.,0., 8.5,4.2,2.394385,1.
    ];
    let clip_pos = [0.0f32, 0.0, 0.4, 0.1, 0.0, 0.2, 0.1, 0.0, 0.2];
    let clip_quat = [0.0f32,0.,0.,1., 0.,0.,0.,1., 0.,0.,0.,1.];
    let mut out_p = [0.0f32; 9];
    let mut out_q = [0.0f32; 12];
    let mut out_w = [0.0f32; 48];

    assert!(b.enter_seat(&seat_mat, &pre_root, None, &clip_pos, &clip_quat, 1001, seat_root::STATE_ENTER, false, &mut out_p, &mut out_q, &mut out_w));
    let st0 = b.status();
    assert!(st0.enabled && !st0.finished && st0.attached);
    assert!((st0.ratio - 0.04296875).abs() < 1e-6);
    assert!((st0.orig_root_pos[0] - (-1.5)).abs() < 1e-5);
    assert!((st0.orig_root_pos[1] - (-0.8)).abs() < 1e-5);

    for _ in 0..7 {
        b.tick(true, Some(&seat_mat), &clip_pos, &clip_quat, &mut out_p, &mut out_q, &mut out_w);
    }
    let st_end = b.status();
    assert!(!st_end.enabled);
    assert!((out_w[12] - 10.0).abs() < 1e-5);
    assert!((out_w[13] - 5.0).abs() < 1e-5);
    assert!((out_w[14] - 2.4).abs() < 1e-5);

    // Back-out via motor_animation_fix_pill
    assert!(b.exit_seat(Some(&seat_mat), Some((&clip_pos, &clip_quat)), &clip_pos, &clip_quat, seat_root::MODE_COMBAT, seat_root::STATE_IDLE, &mut out_p, &mut out_q, &mut out_w));
    let st_ex = b.status();
    assert!(!st_ex.attached && st_ex.enabled);
    assert!((st_ex.orig_root_pos[2] - 0.394385).abs() < 1e-5);
    assert!((st_ex.pill_pos[2] - (2.4 - 0.394385)).abs() < 1e-5);
    println!("RUST_NATIVE_HARNESS_OK");
}
`
  );

  const rustNativeExe = path.join(workDir, `rust_harness${exe}`);
  execFileSync(
    "rustc",
    [
      "--edition=2021",
      rustMain,
      "-L",
      `native=${workDir}`,
      "-l",
      "static=seat_root_port",
      "-o",
      rustNativeExe,
    ],
    { stdio: "pipe" }
  );
  const rustOut = execFileSync(rustNativeExe, [], { encoding: "utf8" }).trim();
  assert.equal(rustOut, "RUST_NATIVE_HARNESS_OK");

  // Also compile seat_root.rs for wasm32-unknown-unknown linking against combined libsource_port.a
  const rustWasmLib = path.join(workDir, "rust_wasm_harness.rs");
  writeFileSync(
    rustWasmLib,
    `#![crate_type = "cdylib"]
#[path = "${seatRootRsPath}"]
pub mod seat_root;
`
  );
  const rustWasmOut = path.join(workDir, "seat_root_rust_wasm.wasm");
  execFileSync(
    "rustc",
    [
      "--edition=2021",
      "--target=wasm32-unknown-unknown",
      "-O",
      rustWasmLib,
      "-L",
      `native=${workDir}`,
      "-l",
      "static=source_port",
      "-o",
      rustWasmOut,
    ],
    { stdio: "pipe" }
  );

  return { wasmOut, rustWasmOut };
}

// Independent reference oracle directly translating the supplied Halo 3 C++ math
// (used ONLY inside this verification script to cross-check compiled WASM).
function oracleEaseInEaseOut(r) {
  const v = 3 * r * r - 2 * r * r * r;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function oracleInvertMat4(m) {
  const out = new Float32Array(16);
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[4], m11 = m[5], m12 = m[6];
  const m20 = m[8], m21 = m[9], m22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  out[0] = m00; out[1] = m10; out[2] = m20; out[3] = 0;
  out[4] = m01; out[5] = m11; out[6] = m21; out[7] = 0;
  out[8] = m02; out[9] = m12; out[10] = m22; out[11] = 0;
  out[12] = -(m00 * tx + m01 * ty + m02 * tz);
  out[13] = -(m10 * tx + m11 * ty + m12 * tz);
  out[14] = -(m20 * tx + m21 * ty + m22 * tz);
  out[15] = 1;
  return out;
}

function oracleMatToQuat(m) {
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[4], m11 = m[5], m12 = m[6];
  const m20 = m[8], m21 = m[9], m22 = m[10];
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 0.5;
    const t = 0.25 / s;
    w = s; x = (m12 - m21) * t; y = (m20 - m02) * t; z = (m01 - m10) * t;
  } else {
    const cols = [[m00, m01, m02], [m10, m11, m12], [m20, m21, m22]];
    let i = 0;
    if (cols[1][1] > cols[0][0]) i = 1;
    if (cols[2][2] > cols[i][i]) i = 2;
    const j = (i + 1) % 3, k = (i + 2) % 3;
    const s = Math.sqrt(cols[i][i] - cols[j][j] - cols[k][k] + 1) * 0.5;
    const t = 0.25 / s;
    const q = [0, 0, 0];
    q[i] = s;
    w = (cols[j][k] - cols[k][j]) * t;
    q[j] = (cols[i][j] + cols[j][i]) * t;
    q[k] = (cols[i][k] + cols[k][i]) * t;
    [x, y, z] = q;
  }
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  const inv = 1 / (Math.hypot(x, y, z, w) || 1);
  return [x * inv, y * inv, z * inv, w * inv];
}

function oracleOrientationInterpolate(posA, quatA, posB, quatB, t) {
  const s = 1 - t;
  const dot = quatA[0] * quatB[0] + quatA[1] * quatB[1] + quatA[2] * quatB[2] + quatA[3] * quatB[3];
  const tb = dot < 0 ? -t : t;
  let qx = s * quatA[0] + tb * quatB[0];
  let qy = s * quatA[1] + tb * quatB[1];
  let qz = s * quatA[2] + tb * quatB[2];
  let qw = s * quatA[3] + tb * quatB[3];
  const inv = 1 / (Math.hypot(qx, qy, qz, qw) || 1);
  return {
    pos: [
      posA[0] + (posB[0] - posA[0]) * t,
      posA[1] + (posB[1] - posA[1]) * t,
      posA[2] + (posB[2] - posA[2]) * t,
    ],
    quat: [qx * inv, qy * inv, qz * inv, qw * inv],
  };
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function quatAngleRad(a, b) {
  const na = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  const nb = Math.hypot(b[0], b[1], b[2], b[3]) || 1;
  const ax = a[0] / na, ay = a[1] / na, az = a[2] / na, aw = a[3] / na;
  const bx = b[0] / nb, by = b[1] / nb, bz = b[2] / nb, bw = b[3] / nb;
  const s = ax * bx + ay * by + az * bz + aw * bw < 0 ? -1 : 1;
  const d = Math.hypot(ax - s * bx, ay - s * by, az - s * bz, aw - s * bw);
  return 2 * Math.asin(Math.min(1, d * 0.5));
}

function matMaxDiff(a, b, len = 16) {
  let max = 0;
  for (let i = 0; i < len; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

async function main() {
  const { wasmOut, rustWasmOut } = buildAllTargetsAndRustHarness();
  console.log("[1/7] Compiled standalone + combined (all 19 templates) for native & wasm32 + Rust FFI harness");

  // Instantiate BOTH standalone C++ wasm and Rust+combined wasm!
  const standaloneInst = (await WebAssembly.instantiate(readFileSync(wasmOut))).instance.exports;
  const rustWasmInst = (await WebAssembly.instantiate(readFileSync(rustWasmOut))).instance.exports;

  // Load real extracted Halo 3 Spartan skin + boarding pack
  const skin = parseSpartanSkin(readArrayBuffer(path.join(assetsDir, "spartan_skin.bin")));
  const boardingMeta = JSON.parse(readFileSync(path.join(assetsDir, "boarding.json"), "utf8"));
  const boardingPack = await parseBoarding(readArrayBuffer(path.join(assetsDir, "boarding.bin")), boardingMeta);
  const evaluator = new BoardingPoseEvaluator(skin, boardingPack);

  const adapter = new SeatRootAdapter(skin, boardingPack.bindRoot, rustWasmInst);
  const adapterStandalone = new SeatRootAdapter(skin, boardingPack.bindRoot, standaloneInst);

  // [2/7] unit_animation_compute_interpolation_time exact branch parity
  assert.ok(Math.abs(adapter.standardInterpolationTime() - 0.26666668) < 1e-7);
  assert.ok(Math.abs(adapter.computeInterpolationTime(false, false, 12, 33, 0.0) - 0.13333334) < 1e-7);
  assert.ok(Math.abs(adapter.computeInterpolationTime(false, true, 12, 33, 0.0) - 0.26666668) < 1e-7);
  assert.ok(Math.abs(adapter.computeInterpolationTime(true, false, 12, 712, 0.0) - 0.26666668) < 1e-7);
  assert.ok(Math.abs(adapter.computeInterpolationTime(false, true, 12, 84, 0.5) - 0.5) < 1e-7);
  assert.ok(Math.abs(adapterStandalone.standardInterpolationTime() - 0.26666668) < 1e-7);
  console.log("[2/7] Verified unit_animation_compute_interpolation_time & Rust-WASM == Standalone-WASM ABI");

  // [3/7] Different approach angles & elevations on real Halo 3 vehicle seats
  const seatCases = [
    { key: { vehicleId: "warthog", seatIndex: 0 }, action: "enter_best", name: "warthog_d" },
    { key: { vehicleId: "ghost", seatIndex: 0 }, action: "enter_best", name: "ghost_d" },
    { key: { vehicleId: "mongoose", seatIndex: 0 }, action: "enter_best", name: "mongoose_d" },
    { key: { vehicleId: "banshee", boardingSeatIndex: 0, boarding: true }, action: "enter", name: "banshee_b_d" },
    { key: { vehicleId: "scorpion", boardingSeatIndex: 0, boarding: true }, action: "enter", name: "scorpion_b_d" },
  ];
  const approachAngles = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4, Math.PI, -Math.PI / 2, (-3 * Math.PI) / 4];
  let maxOraclePosErr = 0;
  let maxOracleRotErr = 0;
  let maxTick0Ratio = 0;

  const vehicleMat = createMat4();
  fromPosYawPitchRoll(vehicleMat, 12.0, -4.0, 1.5, 0.65, 0.12, -0.08);

  for (const sc of seatCases) {
    for (let ai = 0; ai < approachAngles.length; ai++) {
      const ang = approachAngles[ai];
      const radius = 1.65;
      const elev = (ai % 3 - 1) * 0.25;
      const fromPos = [12.0 + Math.cos(ang) * radius, -4.0 + Math.sin(ang) * radius, 1.5 + elev];
      const fromYaw = ang + Math.PI; // facing the vehicle

      const rawPose0 = evaluator.evaluate(sc.key, {
        action: sc.action,
        actorPosWorld: fromPos,
        timeSec: 0,
        vehicleMat4: vehicleMat,
      });
      if (!rawPose0) continue;

      const preRootWorld = buildPreEntryRootWorldMat(fromPos, fromYaw, boardingPack.bindRoot, null);
      const seatInv = oracleInvertMat4(rawPose0.seatMat);
      const expectedOrigLocal = createMat4();
      mul(expectedOrigLocal, seatInv, preRootWorld);
      const expectedOrigPos = [expectedOrigLocal[12], expectedOrigLocal[13], expectedOrigLocal[14]];
      const expectedOrigQuat = oracleMatToQuat(expectedOrigLocal);

      const unblendedSnapDist = dist3(
        [preRootWorld[12], preRootWorld[13], preRootWorld[14]],
        [rawPose0.rootWorldMat[12], rawPose0.rootWorldMat[13], rawPose0.rootWorldMat[14]]
      );

      const pose = evaluator.evaluate(sc.key, {
        action: sc.action,
        actorPosWorld: fromPos,
        timeSec: 0,
        vehicleMat4: vehicleMat,
      });
      const res0 = adapter.enterSeat(0, {
        seatMat4: pose.seatMat,
        preEntryRootWorldMat4: preRootWorld,
        pose,
        seatLabel: pose.label,
        entranceState: SEAT_ROOT_IDS.STATE_ENTER,
        skipEntranceAnimation: false,
        startTick: 100,
      });

      assert.ok(res0.status.enabled && !res0.status.finished && res0.status.attached);
      assert.ok(Math.abs(res0.status.ratio - oracleEaseInEaseOut(1 / 8)) < 1e-6);
      assert.ok(dist3(res0.status.origRootPos, expectedOrigPos) < 1e-5);
      assert.ok(quatAngleRad(res0.status.origRootQuat, expectedOrigQuat) < 1e-5);

      // Verify tick-0 snap is dramatically smaller than unblended jump (~4.3% vs 100%)
      const blendedStep0 = dist3(
        [preRootWorld[12], preRootWorld[13], preRootWorld[14]],
        [pose.rootWorldMat[12], pose.rootWorldMat[13], pose.rootWorldMat[14]]
      );
      if (unblendedSnapDist > 0.2) {
        assert.ok(blendedStep0 < unblendedSnapDist * 0.1, `expected smooth start: ${blendedStep0} vs ${unblendedSnapDist}`);
        maxTick0Ratio = Math.max(maxTick0Ratio, blendedStep0 / unblendedSnapDist);
      }

      // Step ticks 1..8 and verify exact parity with C++ oracle & seatMat * nodeMatrices[0] == rootWorldMat
      let prevRootPos = [pose.rootWorldMat[12], pose.rootWorldMat[13], pose.rootWorldMat[14]];
      for (let tick = 1; tick <= 8; tick++) {
        const rawClip = evaluator.evaluate(sc.key, {
          action: rawPose0.action,
          timeSec: tick / 30,
          vehicleMat4: vehicleMat,
        });
        const clipPos3 = new Float32Array(skin.boneCount * 3);
        const clipQuat4 = new Float32Array(skin.boneCount * 4);
        extractLocalOrientationsFromNodeMatrices(rawClip.nodeMatrices, skin.parents, skin.boneCount, clipPos3, clipQuat4);

        const res = adapter.tick(0, {
          stepInterpolator: true,
          seatMat4: rawClip.seatMat,
          clipPos3,
          clipQuat4,
          pose: rawClip,
          simTick: 100 + tick,
        });

        const k = tick + 1; // entry tick was k=1
        const expectedRatio = k < 8 ? oracleEaseInEaseOut(k / 8) : 0;
        const oracleLocal = k < 8
          ? oracleOrientationInterpolate(
              expectedOrigPos,
              expectedOrigQuat,
              [clipPos3[0], clipPos3[1], clipPos3[2]],
              [clipQuat4[0], clipQuat4[1], clipQuat4[2], clipQuat4[3]],
              expectedRatio
            )
          : { pos: [clipPos3[0], clipPos3[1], clipPos3[2]], quat: [clipQuat4[0], clipQuat4[1], clipQuat4[2], clipQuat4[3]] };

        const oracleLocalMat = createMat4();
        mat4FromPosQuat(oracleLocalMat, 0, oracleLocal.pos[0], oracleLocal.pos[1], oracleLocal.pos[2],
          oracleLocal.quat[0], oracleLocal.quat[1], oracleLocal.quat[2], oracleLocal.quat[3]);
        const oracleWorldMat = createMat4();
        mul(oracleWorldMat, rawClip.seatMat, oracleLocalMat);

        const posErr = dist3(
          [rawClip.rootWorldMat[12], rawClip.rootWorldMat[13], rawClip.rootWorldMat[14]],
          [oracleWorldMat[12], oracleWorldMat[13], oracleWorldMat[14]]
        );
        const rotErr = quatAngleRad(oracleMatToQuat(rawClip.rootWorldMat), oracleMatToQuat(oracleWorldMat));
        maxOraclePosErr = Math.max(maxOraclePosErr, posErr);
        maxOracleRotErr = Math.max(maxOracleRotErr, rotErr);
        assert.ok(posErr < 1e-4, `posErr ${posErr} on ${sc.name} angle ${ai} tick ${tick}`);
        assert.ok(rotErr < 1e-4, `rotErr ${rotErr} on ${sc.name} angle ${ai} tick ${tick}`);

        // Consistency check: seatMat * pose.nodeMatrices[0] == pose.rootWorldMat
        const reconWorld = createMat4();
        mul(reconWorld, rawClip.seatMat, rawClip.nodeMatrices);
        assert.ok(matMaxDiff(reconWorld, rawClip.rootWorldMat) < 1e-5);

        if (k >= 8) {
          assert.equal(res.status.enabled, false, "interpolator disables at tick 8");
        }
        prevRootPos = [rawClip.rootWorldMat[12], rawClip.rootWorldMat[13], rawClip.rootWorldMat[14]];
      }
      assert.ok(Number.isFinite(prevRootPos[0]));
    }
  }
  console.log(`[3/7] Approach angles (5 seats x 7 angles): maxOraclePosErr=${maxOraclePosErr.toExponential(2)} m, maxOracleRotErr=${maxOracleRotErr.toExponential(2)} rad, maxTick0Fraction=${(maxTick0Ratio * 100).toFixed(2)}%`);

  // [4/7] Moving, yawing, banking vehicle during the 8-tick interpolation window
  const moveStartMat = createMat4();
  fromPosYawPitchRoll(moveStartMat, 0, 0, 1.0, 0.2, 0.05, -0.04);
  const moveFromPos = [-1.4, -1.2, 1.0];
  const moveFromYaw = 0.7;
  const movePreRoot = buildPreEntryRootWorldMat(moveFromPos, moveFromYaw, boardingPack.bindRoot, null);
  const movePose0 = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
    action: "enter_best",
    actorPosWorld: moveFromPos,
    timeSec: 0,
    vehicleMat4: moveStartMat,
  });
  const moveOrigLocal = createMat4();
  mul(moveOrigLocal, oracleInvertMat4(movePose0.seatMat), movePreRoot);
  const moveOrigPos = [moveOrigLocal[12], moveOrigLocal[13], moveOrigLocal[14]];
  const moveOrigQuat = oracleMatToQuat(moveOrigLocal);

  adapter.enterSeat(1, {
    seatMat4: movePose0.seatMat,
    preEntryRootWorldMat4: movePreRoot,
    pose: movePose0,
    seatLabel: movePose0.label,
    entranceState: SEAT_ROOT_IDS.STATE_ENTER,
    skipEntranceAnimation: false,
    startTick: 200,
  });

  let maxMovingErr = 0;
  for (let tick = 1; tick <= 10; tick++) {
    const dt = tick / 30;
    const vMat = createMat4();
    // 15 m/s forward + 1.2 rad/s yaw + banking/pitching oscillation
    fromPosYawPitchRoll(vMat, 15.0 * dt, 3.5 * dt, 1.0 + 0.4 * Math.sin(dt * 4), 0.2 + 1.2 * dt, 0.05 + 0.2 * dt, -0.04 - 0.35 * dt);
    const rawClip = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
      action: movePose0.action,
      timeSec: dt,
      vehicleMat4: vMat,
    });
    const rawRootPos = [rawClip.rootWorldMat[12], rawClip.rootWorldMat[13], rawClip.rootWorldMat[14]];
    const clipPos3 = new Float32Array(skin.boneCount * 3);
    const clipQuat4 = new Float32Array(skin.boneCount * 4);
    extractLocalOrientationsFromNodeMatrices(rawClip.nodeMatrices, skin.parents, skin.boneCount, clipPos3, clipQuat4);

    adapter.tick(1, {
      stepInterpolator: true,
      seatMat4: rawClip.seatMat,
      clipPos3,
      clipQuat4,
      pose: rawClip,
      simTick: 200 + tick,
    });

    const k = tick + 1;
    if (k < 8) {
      const r = oracleEaseInEaseOut(k / 8);
      const o = oracleOrientationInterpolate(
        moveOrigPos, moveOrigQuat,
        [clipPos3[0], clipPos3[1], clipPos3[2]],
        [clipQuat4[0], clipQuat4[1], clipQuat4[2], clipQuat4[3]],
        r
      );
      const lm = createMat4();
      mat4FromPosQuat(lm, 0, o.pos[0], o.pos[1], o.pos[2], o.quat[0], o.quat[1], o.quat[2], o.quat[3]);
      const wm = createMat4();
      mul(wm, rawClip.seatMat, lm);
      const err = dist3([rawClip.rootWorldMat[12], rawClip.rootWorldMat[13], rawClip.rootWorldMat[14]], [wm[12], wm[13], wm[14]]);
      maxMovingErr = Math.max(maxMovingErr, err);
      assert.ok(err < 1e-4);
    } else {
      const endErr = dist3([rawClip.rootWorldMat[12], rawClip.rootWorldMat[13], rawClip.rootWorldMat[14]], rawRootPos);
      assert.ok(endErr < 1e-5, `moving vehicle post-blend endErr=${endErr}`);
    }
  }
  console.log(`[4/7] Moving/yawing/banking vehicle (15 m/s): maxMovingErr=${maxMovingErr.toExponential(2)} m, converged exact`);

  // [5/7] Short clips (7-frame ghost_d:ejection) & overlapping start_interpolation + skip_entrance_animation
  const shortClip = boardingPack.clips["ghost_d:ejection"];
  assert.ok(shortClip && shortClip.frames === 7, "expected 7-frame ghost_d:ejection clip");
  const ghostMat = createMat4();
  fromPosYawPitchRoll(ghostMat, 5, 2, 0.5, -0.4, 0, 0);
  const ghostSeated = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
    action: "enter",
    progress: 1.0,
    vehicleMat4: ghostMat,
  });
  assert.ok(ghostSeated, "ghost_d enter clip must exist");

  // 5a. skip_entrance_animation = true (boarding transfer to driver seat) -> immediate snap, no interpolation
  const skipRes = adapter.enterSeat(2, {
    seatMat4: ghostSeated.seatMat,
    fromPos3: [3, 0, 0.5],
    fromYaw: 0.9,
    pose: ghostSeated,
    seatLabel: "ghost_d",
    entranceState: SEAT_ROOT_IDS.STATE_IDLE,
    skipEntranceAnimation: true,
    startTick: 300,
  });
  assert.equal(skipRes.status.enabled, false, "skip_entrance_animation must disable interpolator");

  // 5b. Start 7-frame ejection clip -> interpolator duration = 8 ticks (0.2667s) > clip duration (6/30s)!
  const eject0 = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
    action: "ejection",
    timeSec: 0,
    vehicleMat4: ghostMat,
  });
  assert.ok(eject0, "ghost_d ejection clip must exist");
  const ejStart = adapter.startState(2, {
    seatMat4: eject0.seatMat,
    pose: eject0,
    mode: SEAT_ROOT_IDS.MODE_CURRENT,
    desiredState: SEAT_ROOT_IDS.STATE_EJECTION,
    startTick: 310,
  });
  assert.ok(ejStart.status.enabled && Math.abs(ejStart.status.duration - 0.26666668) < 1e-6);

  // Advance 5 ticks (m_time = 6/30 = 0.20s, time_remaining = 2/30 = 0.0667s; clip reaches final frame 6!)
  let lastEjectPose = eject0;
  for (let t = 1; t <= 5; t++) {
    lastEjectPose = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
      action: "ejection",
      timeSec: t / 30,
      vehicleMat4: ghostMat,
    });
    adapter.tick(2, { stepInterpolator: true, seatMat4: lastEjectPose.seatMat, pose: lastEjectPose, simTick: 310 + t });
  }
  const midStatus = adapter.getStatus(2);
  assert.ok(midStatus.enabled && !midStatus.finished, "interpolator still running when 7-frame clip finishes");
  const rootBeforeRetransition = [lastEjectPose.rootWorldMat[12], lastEjectPose.rootWorldMat[13], lastEjectPose.rootWorldMat[14]];

  // Retransition while interpolator is still active (time_remaining 0.0667 <= new duration 0.2667) ->
  // start_interpolation MUST snapshot the CURRENT blended pose into original_node_orientations (zero snap)!
  const nextPose = evaluator.evaluate({ vehicleId: "ghost", seatIndex: 0 }, {
    action: "exit",
    timeSec: 0,
    vehicleMat4: ghostMat,
  });
  assert.ok(nextPose, "ghost_d exit clip must exist");
  const reRes = adapter.startState(2, {
    seatMat4: nextPose.seatMat,
    pose: nextPose,
    mode: SEAT_ROOT_IDS.MODE_CURRENT,
    desiredState: SEAT_ROOT_IDS.STATE_EXIT,
    startTick: 316,
  });
  assert.ok(reRes.status.enabled && Math.abs(reRes.status.ratio - oracleEaseInEaseOut(1 / 8)) < 1e-6);
  const origWorldAtRetrans = createMat4();
  const origLocalAtRetrans = createMat4();
  mat4FromPosQuat(
    origLocalAtRetrans, 0,
    reRes.status.origRootPos[0], reRes.status.origRootPos[1], reRes.status.origRootPos[2],
    reRes.status.origRootQuat[0], reRes.status.origRootQuat[1], reRes.status.origRootQuat[2], reRes.status.origRootQuat[3]
  );
  mul(origWorldAtRetrans, nextPose.seatMat, origLocalAtRetrans);
  const retransContinuityErr = dist3(rootBeforeRetransition, [origWorldAtRetrans[12], origWorldAtRetrans[13], origWorldAtRetrans[14]]);
  assert.ok(retransContinuityErr < 1e-5, `short-clip overlapping retransition discontinuity: ${retransContinuityErr}`);

  // Verify negative branch of c_animation_manager::start_interpolation:
  // requesting duration (0.1333s, desired_state=33) < time_remaining (7/30=0.2333s) preserves active interpolator!
  const beforeShortReq = adapter.getStatus(2);
  adapter.startState(2, {
    seatMat4: nextPose.seatMat,
    pose: nextPose,
    mode: SEAT_ROOT_IDS.MODE_CURRENT,
    desiredState: 33, // 0.13333334s < 0.2333s remaining
    forceStandard: false,
    startTick: 316,
  });
  const afterShortReq = adapter.getStatus(2);
  assert.ok(Math.abs(afterShortReq.duration - beforeShortReq.duration) < 1e-6, "shorter duration must not override longer active interpolator");
  console.log(`[5/7] Short 7-frame clip overlapping blend & skip_entrance reset: retransContinuityErr=${retransContinuityErr.toExponential(2)} m`);

  // [6/7] End pose & Back-out (motor_animation_exit_seat -> motor_animation_fix_pill)
  const exitVehMat = createMat4();
  fromPosYawPitchRoll(exitVehMat, -6.0, 9.0, 2.2, 1.1, 0.18, -0.22); // banked & pitched vehicle!
  const exitClipEnd = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
    action: "exit",
    progress: 1.0,
    vehicleMat4: exitVehMat,
  });
  assert.ok(exitClipEnd, "warthog_d exit clip must exist");

  // Put unit 3 into warthog driver seat and advance to the end of exit clip
  adapter.enterSeat(3, {
    seatMat4: exitClipEnd.seatMat,
    fromPos3: [-8, 8, 2.2],
    fromYaw: 0.4,
    pose: exitClipEnd,
    seatLabel: "warthog_d",
    entranceState: SEAT_ROOT_IDS.STATE_ENTER,
    skipEntranceAnimation: true,
    startTick: 400,
  });
  const exitClipEndWorldPos = [exitClipEnd.rootWorldMat[12], exitClipEnd.rootWorldMat[13], exitClipEnd.rootWorldMat[14]];
  const expectedPill = exitClipEnd.pillPose; // BoardingPoseEvaluator's computePillPoseFromRootMat (motor_animation_fix_pill)

  // Construct a ground idle pose (bind pose with pelvis shifted slightly)
  const groundPos3 = new Float32Array(skin.boneCount * 3);
  const groundQuat4 = new Float32Array(skin.boneCount * 4);
  for (let b = 0; b < skin.boneCount; b++) {
    groundPos3[b * 3 + 0] = skin.bindPos[b * 3 + 0];
    groundPos3[b * 3 + 1] = skin.bindPos[b * 3 + 1];
    groundPos3[b * 3 + 2] = skin.bindPos[b * 3 + 2];
    groundQuat4[b * 4 + 3] = 1.0;
  }
  groundPos3[0] = boardingPack.bindRoot.pos[0];
  groundPos3[1] = boardingPack.bindRoot.pos[1];
  groundPos3[2] = boardingPack.bindRoot.pos[2] + 0.04;
  groundQuat4[0] = boardingPack.bindRoot.quat[0];
  groundQuat4[1] = boardingPack.bindRoot.quat[1];
  groundQuat4[2] = boardingPack.bindRoot.quat[2];
  groundQuat4[3] = boardingPack.bindRoot.quat[3];

  const exitOut = adapter.exitSeat(3, {
    finalSeatMat4: exitClipEnd.seatMat,
    exitPose: exitClipEnd,
    groundClipPos3: groundPos3,
    groundClipQuat4: groundQuat4,
    desiredGroundMode: SEAT_ROOT_IDS.MODE_COMBAT,
    desiredGroundState: SEAT_ROOT_IDS.STATE_IDLE,
    simTick: 430,
  });

  assert.equal(exitOut.status.attached, false, "detached after exitSeat");
  assert.equal(exitOut.status.enabled, true, "ground blend-out interpolator active");
  const pillPosErr = dist3(exitOut.status.pillPos, expectedPill.pos);
  const pillFwdErr = dist3(exitOut.status.pillForward, expectedPill.forward);
  assert.ok(pillPosErr < 1e-4, `motor_animation_fix_pill pos mismatch: ${pillPosErr}`);
  assert.ok(pillFwdErr < 1e-4, `motor_animation_fix_pill forward mismatch: ${pillFwdErr}`);
  assert.ok(dist3(exitOut.status.origRootPos, boardingPack.bindRoot.pos) < 1e-5, "original_node_orientations[0] reset to bind_root.pos");
  assert.ok(quatAngleRad(exitOut.status.origRootQuat, boardingPack.bindRoot.quat) < 1e-5, "original_node_orientations[0] reset to bind_root.quat");

  // Verify exact world-space pelvis continuity at ratio -> 0 (new origin * bind_root == final exit root position)
  const newOriginMat = createMat4();
  fromPosYawPitchRoll(newOriginMat, exitOut.status.pillPos[0], exitOut.status.pillPos[1], exitOut.status.pillPos[2], exitOut.status.pillYaw, 0, 0);
  const bindMat = createMat4();
  mat4FromPosQuat(bindMat, 0, boardingPack.bindRoot.pos[0], boardingPack.bindRoot.pos[1], boardingPack.bindRoot.pos[2],
    boardingPack.bindRoot.quat[0], boardingPack.bindRoot.quat[1], boardingPack.bindRoot.quat[2], boardingPack.bindRoot.quat[3]);
  const exitStartWorld = createMat4();
  mul(exitStartWorld, newOriginMat, bindMat);
  const backOutPosContinuity = dist3(exitClipEndWorldPos, [exitStartWorld[12], exitStartWorld[13], exitStartWorld[14]]);
  assert.ok(backOutPosContinuity < 1e-4, `back-out world pelvis discontinuity: ${backOutPosContinuity}`);

  // Step 7 more ticks to complete ground blend-out
  let finalGroundOut = exitOut;
  for (let t = 1; t <= 7; t++) {
    finalGroundOut = adapter.tick(3, {
      stepInterpolator: true,
      clipPos3: groundPos3,
      clipQuat4: groundQuat4,
      simTick: 430 + t,
    });
  }
  assert.equal(finalGroundOut.status.enabled, false, "ground blend-out finished at tick 8");
  assert.ok(Math.abs(finalGroundOut.localPos3[2] - groundPos3[2]) < 1e-5, "converged to ground clip root");
  console.log(`[6/7] End pose & back-out (banked Warthog -> motor_animation_fix_pill): pillPosErr=${pillPosErr.toExponential(2)} m, backOutContinuity=${backOutPosContinuity.toExponential(2)} m`);

  // [7/10] H3RF v8 row 10 adapter test (applyTransitRow across entry -> idle -> exit on moving vehicle)
  const transitStartTick = 500;
  for (let dtTick = 0; dtTick <= 12; dtTick++) {
    const vMat = createMat4();
    fromPosYawPitchRoll(vMat, 2.0 + dtTick * 0.25, -1.0, 0.8, 0.3 + dtTick * 0.03, 0, 0);
    const frame = Math.max(0, dtTick - 0.5); // sub-tick H3RF frame
    const pose = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "enter",
      timeSec: frame / 30,
      vehicleMat4: vMat,
    });
    // H3RF v8 row 10: [unit, boarding, action, frame, fromX, fromY, fromZ, fromYaw, isEntering, startTick]
    const row = [4, -1, SEAT_ROOT_IDS.STATE_ENTER, frame, 0.5, -2.1, 0.8, 0.9, 1, transitStartTick];
    const res = adapter.applyTransitRow(row, pose, { simTick: transitStartTick + dtTick });
    assert.ok(res && pose.rootBlend);
    if (dtTick < 7) assert.equal(pose.rootBlend.enabled, true);
    if (dtTick >= 7) assert.equal(pose.rootBlend.enabled, false);
    const recon = createMat4();
    mul(recon, pose.seatMat, pose.nodeMatrices);
    assert.ok(matMaxDiff(recon, pose.rootWorldMat) < 1e-5);
  }
  console.log("[7/10] H3RF v8 row 10 applyTransitRow verified across moving-vehicle sequence");

  // [8/10] High-Hz continuity (30 / 60 / 120 / 144 Hz) across ticks 0..9 including tick-7 tail blend
  const hzMaxStep = {};
  for (const hz of [30, 60, 120, 144]) {
    adapter.resetUnit(5);
    const startTick = 600;
    const dt = 1 / hz;
    let accum = 0;
    let simTick = startTick;
    let prevPos = null;
    let prevDisplayRatio = -1;
    let maxFrameStep = 0;
    let subTickFrames = 0;
    const fromPos = [0.2, -1.8, 0.8];
    const fromYaw = 0.7;
    const totalFrames = Math.ceil(hz * 0.45); // 13.5 ticks (> 8-tick window)
    let reusePose = null;

    for (let fIdx = 0; fIdx < totalFrames; fIdx++) {
      if (fIdx > 0) {
        accum += dt * 30;
        const due = Math.floor(accum);
        accum -= due;
        simTick += due;
        if (due === 0) subTickFrames++;
      }
      const alpha = accum;
      const elapsed = simTick - startTick;
      const frameFloat = Math.max(0, elapsed - 1 + alpha);
      const tSec = (elapsed - 1 + alpha) / 30;
      const vMat = createMat4();
      fromPosYawPitchRoll(vMat, 2.0 + Math.max(0, tSec) * 6.0, -1.0, 0.8, 0.3, 0, 0);
      const pose = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
        action: "enter",
        timeSec: frameFloat / 30,
        vehicleMat4: vMat,
      }, reusePose);
      reusePose = pose;
      const row = [5, -1, SEAT_ROOT_IDS.STATE_ENTER, frameFloat, fromPos[0], fromPos[1], fromPos[2], fromYaw, 1, startTick];
      const res = adapter.applyTransitRow(row, pose, { simTick, displayAlpha: alpha });
      assert.ok(res && pose.rootBlend);

      const dr = pose.rootBlend.displayRatio;
      assert.ok(dr >= prevDisplayRatio - 1e-6, `${hz}Hz non-monotonic displayRatio ${dr} < ${prevDisplayRatio}`);
      prevDisplayRatio = dr;

      // Exact oracle check: displayRatio == lerp(r_{elapsed-1}, r_{elapsed}, alpha)
      const rPrev = elapsed === 0 ? 0 : (elapsed < 8 ? oracleEaseInEaseOut(elapsed / 8) : 1);
      const rCurr = elapsed + 1 < 8 ? oracleEaseInEaseOut((elapsed + 1) / 8) : 1;
      const expectedDr = rPrev + (rCurr - rPrev) * alpha;
      assert.ok(Math.abs(dr - expectedDr) < 1e-5, `${hz}Hz tick ${elapsed} alpha ${alpha}: dr ${dr} vs ${expectedDr}`);

      const curPos = [pose.rootWorldMat[12], pose.rootWorldMat[13], pose.rootWorldMat[14]];
      if (prevPos) {
        const step = dist3(prevPos, curPos);
        if (step > maxFrameStep) maxFrameStep = step;
      }
      prevPos = curPos;
    }
    hzMaxStep[hz] = maxFrameStep;
    if (hz > 30) assert.ok(subTickFrames > 0);
  }
  assert.ok(hzMaxStep[144] < hzMaxStep[60], `expected 144Hz maxStep (${hzMaxStep[144]}) < 60Hz (${hzMaxStep[60]})`);
  assert.ok(hzMaxStep[120] < hzMaxStep[60], `expected 120Hz maxStep (${hzMaxStep[120]}) < 60Hz (${hzMaxStep[60]})`);
  assert.ok(hzMaxStep[60] < hzMaxStep[30], `expected 60Hz maxStep (${hzMaxStep[60]}) < 30Hz (${hzMaxStep[30]})`);
  console.log(`[8/10] High-Hz continuity (30/60/120/144Hz): maxStep=${Object.entries(hzMaxStep).map(([k, v]) => `${k}Hz:${(v * 100).toFixed(2)}cm`).join(" ")}`);

  // [9/10] Multi-tick hitch catch-up (no blended pose feedback corruption + no mid-tick jump)
  {
    adapter.resetUnit(6);
    const vMat = createMat4();
    fromPosYawPitchRoll(vMat, 4, -2, 1.0, 0.2, 0, 0);
    // Entry starts at tick 700, first rendered on tick 702 (2-tick hitch) at alpha=0.25
    const poseA = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "enter",
      timeSec: 1.25 / 30,
      vehicleMat4: vMat,
    });
    const rowA = [6, -1, SEAT_ROOT_IDS.STATE_ENTER, 1.25, 2.5, -3.2, 1.0, 0.6, 1, 700];
    adapter.applyTransitRow(rowA, poseA, { simTick: 702, displayAlpha: 0.25 });
    const drA = poseA.rootBlend.displayRatio;
    const expectedDrA = oracleEaseInEaseOut(2 / 8) + (oracleEaseInEaseOut(3 / 8) - oracleEaseInEaseOut(2 / 8)) * 0.25;
    assert.ok(Math.abs(drA - expectedDrA) < 1e-5, `entry hitch dr ${drA} vs ${expectedDrA}`);

    // Second render frame on SAME tick 702 (alpha=0.50) must NOT jump multiple ticks
    const poseB = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "enter",
      timeSec: 1.5 / 30,
      vehicleMat4: vMat,
    });
    const rowB = [6, -1, SEAT_ROOT_IDS.STATE_ENTER, 1.5, 2.5, -3.2, 1.0, 0.6, 1, 700];
    adapter.applyTransitRow(rowB, poseB, { simTick: 702, displayAlpha: 0.50 });
    const expectedDrB = oracleEaseInEaseOut(2 / 8) + (oracleEaseInEaseOut(3 / 8) - oracleEaseInEaseOut(2 / 8)) * 0.50;
    assert.ok(Math.abs(poseB.rootBlend.displayRatio - expectedDrB) < 1e-5);

    // Mid-blend 3-tick hitch (702 -> 705) must match raw clip at tick 705 with zero feedback corruption
    const preGround = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 0, vehicleMat4: vMat });
    const preGroundNoSeat = { nodeMatrices: new Float32Array(preGround.nodeMatrices) };
    adapter.resetUnit(6);
    adapter.applyTransitRow([6, -1, SEAT_ROOT_IDS.STATE_ENTER, 0, 2.5, -3.2, 1.0, 0.6, 1, 700], evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 0, vehicleMat4: vMat }), { prevUnitPose: preGroundNoSeat, simTick: 700, displayAlpha: 1.0 });
    adapter.applyTransitRow([6, -1, SEAT_ROOT_IDS.STATE_ENTER, 1, 2.5, -3.2, 1.0, 0.6, 1, 700], evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 1 / 30, vehicleMat4: vMat }), { simTick: 701, displayAlpha: 1.0 });
    adapter.applyTransitRow([6, -1, SEAT_ROOT_IDS.STATE_ENTER, 2, 2.5, -3.2, 1.0, 0.6, 1, 700], evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 2 / 30, vehicleMat4: vMat }), { simTick: 702, displayAlpha: 1.0 });

    const hitchPose = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "enter",
      timeSec: 4.5 / 30,
      vehicleMat4: vMat,
    });
    // Reference: step single ticks 701..705 on slot 7 with identical entry & clip
    adapter.resetUnit(7);
    const refInit = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 0, vehicleMat4: vMat });
    adapter.applyTransitRow([7, -1, SEAT_ROOT_IDS.STATE_ENTER, 0, 2.5, -3.2, 1.0, 0.6, 1, 700], refInit, { prevUnitPose: preGroundNoSeat, simTick: 700, displayAlpha: 1.0 });
    for (let tk = 701; tk <= 705; tk++) {
      const rp = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "enter", timeSec: 4.5 / 30, vehicleMat4: vMat });
      adapter.applyTransitRow([7, -1, SEAT_ROOT_IDS.STATE_ENTER, 4.5, 2.5, -3.2, 1.0, 0.6, 1, 700], rp, { simTick: tk, displayAlpha: tk === 705 ? 0.5 : 1.0 });
      if (tk === 705) {
        adapter.applyTransitRow([6, -1, SEAT_ROOT_IDS.STATE_ENTER, 4.5, 2.5, -3.2, 1.0, 0.6, 1, 700], hitchPose, { simTick: 705, displayAlpha: 0.5 });
        const diff = matMaxDiff(hitchPose.nodeMatrices, rp.nodeMatrices, skin.boneCount * 16);
        assert.ok(diff < 1e-5, `multi-tick hitch corrupted pose: maxDiff=${diff}`);
      }
    }
  }
  console.log("[9/10] Multi-tick hitch catch-up (entry + mid-blend) verified with zero pose corruption");

  // [10/10] Seated idle -> exit pose seeding & right-hand weapon matrix continuity
  {
    adapter.resetUnit(8);
    const vMat = createMat4();
    fromPosYawPitchRoll(vMat, 0, 0, 1.0, 0, 0, 0);
    // Enter & finish 8-tick blend
    for (let tk = 0; tk <= 9; tk++) {
      const p = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
        action: "enter",
        timeSec: tk / 30,
        vehicleMat4: vMat,
      });
      adapter.applyTransitRow([8, -1, SEAT_ROOT_IDS.STATE_ENTER, tk, -1.5, -1.0, 1.0, 0, 1, 800], p, { simTick: 800 + tk, displayAlpha: 1.0 });
    }
    // Transition to occupant and sit idle until blend ends, then supply a distinct occupant pose (e.g. rotated torso/arms)
    const occPose = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "exit",
      progress: 0.5,
      vehicleMat4: vMat,
    });
    for (let tk = 10; tk <= 25; tk++) {
      const p = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "exit", progress: 0.5, vehicleMat4: vMat });
      adapter.presentPose(8, p, occPose, 800 + tk, true, 1.0);
    }
    // Now press exit at tick 826 with prevUnitPose = occPose (distinct from enter end pose!)
    const exitPose0 = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, {
      action: "exit",
      timeSec: 0,
      vehicleMat4: vMat,
    });
    adapter.applyTransitRow([8, -1, SEAT_ROOT_IDS.STATE_EXIT, 0, -1.5, -1.0, 1.0, 0, 0, 826], exitPose0, {
      prevUnitPose: occPose,
      simTick: 826,
      displayAlpha: 0.0,
    });
    // At displayAlpha=0.0 of exit start, pose MUST match occPose (not stale tick-809 enter pose)!
    const seedDiff = dist3(
      [exitPose0.rootWorldMat[12], exitPose0.rootWorldMat[13], exitPose0.rootWorldMat[14]],
      [occPose.rootWorldMat[12], occPose.rootWorldMat[13], occPose.rootWorldMat[14]]
    );
    assert.ok(seedDiff < 1e-4, `seated->exit used stale enter pose instead of occPose: diff=${seedDiff}`);

    // Verify weapon hand matrix stays attached to blended r_hand bone during entry blend
    adapter.resetUnit(9);
    const wepPose = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 1 }, {
      action: "enter",
      timeSec: 0,
      vehicleMat4: vMat,
      weaponName: "assault_rifle",
    });
    if (wepPose) {
      const rHandOff = 20 * 16;
      const beforeHandToWep = dist3(
        [wepPose.nodeMatrices[rHandOff + 12], wepPose.nodeMatrices[rHandOff + 13], wepPose.nodeMatrices[rHandOff + 14]],
        [wepPose.rWeaponMat[12], wepPose.rWeaponMat[13], wepPose.rWeaponMat[14]]
      );
      adapter.applyTransitRow([9, -1, SEAT_ROOT_IDS.STATE_ENTER, 0, 2.0, -2.0, 1.0, 1.2, 1, 900], wepPose, {
        simTick: 900,
        displayAlpha: 0.0,
      });
      const afterHandToWep = dist3(
        [wepPose.nodeMatrices[rHandOff + 12], wepPose.nodeMatrices[rHandOff + 13], wepPose.nodeMatrices[rHandOff + 14]],
        [wepPose.rWeaponMat[12], wepPose.rWeaponMat[13], wepPose.rWeaponMat[14]]
      );
      assert.ok(Math.abs(beforeHandToWep - afterHandToWep) < 1e-4, `weapon detached from hand: ${beforeHandToWep} vs ${afterHandToWep}`);
    }
  }
  console.log("[10/10] Seated->exit pose seeding & weapon-hand attachment continuity verified");
  console.log("ALL SEAT ROOT VERIFICATION CHECKS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
