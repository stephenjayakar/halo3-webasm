import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { mat4FromPosQuat } from "../web/src/anim.js";
import { createMat4, fromPosYawPitchRoll, mul } from "../web/src/mat4.js";
import { parseSpartanSkin, VEHICLE_STRIDE } from "../web/src/packs.js";
import { SeatPoseEvaluator, parseSeats } from "../web/src/seats.js";
import {
  PLAYBACK_FLAG,
  SEAT_IK_STRING_ID,
  SeatIkSolver,
  resolveSeatPart,
  resolveVehicleMarkerWorld,
} from "../web/src/seat_ik.js";
import { VEHICLE_CHANNEL, VEHICLE_CHANNEL_STRIDE, VehicleRigs } from "../web/src/vehicle_rig.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "seat_ik");

assert.equal(typeof globalThis.window, "undefined", "must run renderer-independently without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run renderer-independently without DOM");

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
      assert.equal(matches, 1, `expected one ${start} in ${relPath}, found ${matches}`);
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

function buildSourcePortWasm() {
  mkdirSync(workDir, { recursive: true });
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;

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

  // 1a. Standalone seat_ik.cpp.in -> wasm32 binary.
  const standaloneCpp = path.join(workDir, "seat_ik_standalone.cpp");
  const standaloneObj = path.join(workDir, "seat_ik_standalone.o");
  const wasmOut = path.join(workDir, "seat_ik_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "seat_ik.cpp.in"));
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneObj], {
    stdio: "pipe",
  });
  const exports = [
    "h3_seat_ik_allows_vehicle_ik",
    "h3_seat_ik_allows_weapon_ik",
    "h3_seat_ik_apply_single",
    "h3_seat_ik_run_pass",
    "h3_seat_ik_scratch_ptr",
    "h3_seat_ik_run_pass_scratch",
  ];
  execFileSync(
    wasmLd,
    ["--no-entry", "--export-memory", ...exports.map((e) => `--export=${e}`), standaloneObj, "-o", wasmOut],
    { stdio: "pipe" }
  );

  // 1b. Combined build.rs template set + seat_ik.cpp.in for native & wasm32.
  const allTemplates = [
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
    "seat_ik.cpp.in",
  ];
  const combinedCpp = path.join(workDir, "source_port_combined.cpp");
  writeFileSync(combinedCpp, allTemplates.map((t) => expandTemplate(h3Source, t)).join(""));
  for (const [target, objName] of [
    ["x86_64-pc-windows-msvc", "source_port_native.o"],
    ["wasm32-unknown-unknown", "source_port_wasm.o"],
  ]) {
    execFileSync(clang, [`--target=${target}`, ...commonFlags, combinedCpp, "-o", path.join(workDir, objName)], {
      stdio: "pipe",
    });
  }

  return wasmOut;
}

function assertFinite(arr, label) {
  for (let i = 0; i < arr.length; i++) {
    assert.ok(Number.isFinite(arr[i]), `${label}[${i}] not finite: ${arr[i]}`);
  }
}

function assertOrthonormalMat4(mats, offset, label) {
  const c0x = mats[offset], c0y = mats[offset + 1], c0z = mats[offset + 2];
  const c1x = mats[offset + 4], c1y = mats[offset + 5], c1z = mats[offset + 6];
  const c2x = mats[offset + 8], c2y = mats[offset + 9], c2z = mats[offset + 10];
  const l0 = Math.hypot(c0x, c0y, c0z);
  const l1 = Math.hypot(c1x, c1y, c1z);
  const l2 = Math.hypot(c2x, c2y, c2z);
  assert.ok(
    Math.abs(l0 - 1) < 1e-3 && Math.abs(l1 - 1) < 1e-3 && Math.abs(l2 - 1) < 1e-3,
    `${label} non-unit basis: ${l0}, ${l1}, ${l2}`
  );
  const det =
    c0x * (c1y * c2z - c1z * c2y) -
    c1x * (c0y * c2z - c0z * c2y) +
    c2x * (c0y * c1z - c0z * c1y);
  assert.ok(Math.abs(det - 1) < 2e-3, `${label} bad det: ${det}`);
  assert.equal(mats[offset + 3], 0);
  assert.equal(mats[offset + 7], 0);
  assert.equal(mats[offset + 11], 0);
  assert.equal(mats[offset + 15], 1);
}

function boneLengths(nodeMatrices, parents) {
  const out = new Float32Array(parents.length);
  for (let b = 1; b < parents.length; b++) {
    const p = parents[b];
    if (p < 0) continue;
    out[b] = Math.hypot(
      nodeMatrices[b * 16 + 12] - nodeMatrices[p * 16 + 12],
      nodeMatrices[b * 16 + 13] - nodeMatrices[p * 16 + 13],
      nodeMatrices[b * 16 + 14] - nodeMatrices[p * 16 + 14]
    );
  }
  return out;
}

function maxAbsDiff(a, b) {
  assert.equal(a.length, b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > max) max = d;
  }
  return max;
}

function spartanMarkerWorldPos(pose, marker) {
  const local = createMat4();
  const q = marker.quat;
  const ql = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(local, 0, marker.pos[0], marker.pos[1], marker.pos[2], q[0] / ql, q[1] / ql, q[2] / ql, q[3] / ql);
  const wNode = createMat4();
  const wMark = createMat4();
  mul(wNode, pose.seatMat, pose.nodeMatrices.subarray(marker.node * 16, marker.node * 16 + 16));
  mul(wMark, wNode, local);
  return [wMark[12], wMark[13], wMark[14]];
}

function nodeWorldPos(pose, nodeIdx) {
  const w = createMat4();
  mul(w, pose.seatMat, pose.nodeMatrices.subarray(nodeIdx * 16, nodeIdx * 16 + 16));
  return [w[12], w[13], w[14]];
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function buildVehicleRow(classIdx, handle, opts = {}) {
  const f = new Float32Array(VEHICLE_STRIDE);
  f[0] = opts.x ?? 12.5;
  f[1] = opts.y ?? -4.2;
  f[2] = opts.z ?? 3.1;
  f[3] = opts.yaw ?? 0.65;
  f[4] = opts.pitch ?? 0.12;
  f[5] = opts.roll ?? -0.08;
  f[12] = classIdx;
  f[13] = handle;
  f[16] = opts.aimWorldYaw ?? f[3];
  f[17] = opts.aimWorldPitch ?? 0;
  f[18] = opts.aimComponent ?? 0;
  f[19] = opts.steering ?? 0;
  f[20] = opts.occupiedMask ?? 1;
  f[24] = opts.groundSpeed ?? 0;
  f[25] = opts.groundSpeedRear ?? 0;
  const susp = opts.suspension ?? 0.5;
  for (let i = 0; i < 16; i++) f[26 + i] = susp;
  f[47] = opts.gear ?? 0;
  return f;
}

function buildUnitRow(opts = {}) {
  const u = new Float32Array(30);
  u[3] = opts.yaw ?? 0.65;
  u[4] = opts.pitch ?? 0;
  u[24] = opts.weaponClassIndex ?? 0;
  u[25] = opts.fireCounter ?? 0;
  return u;
}

// --- 1. Compile verbatim @source C++ to WASM & native ---
const wasmPath = buildSourcePortWasm();
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath));
const wasm = instance.exports;

// --- 2. Load local assets ---
const skin = parseSpartanSkin(readArrayBuffer(path.join(assetsDir, "spartan_skin.bin")));
const vehiclesData = JSON.parse(readFileSync(path.join(assetsDir, "vehicles.json"), "utf8"));
const vehicleModels = JSON.parse(readFileSync(path.join(assetsDir, "vehicle_models.json"), "utf8"));
const seatsMeta = JSON.parse(readFileSync(path.join(assetsDir, "seats.json"), "utf8"));
const seats = await parseSeats(readArrayBuffer(path.join(assetsDir, "seats.bin")), seatsMeta);
const spartanMeta = JSON.parse(readFileSync(path.join(assetsDir, "spartan_anims.json"), "utf8"));
const seatIkData = JSON.parse(readFileSync(path.join(assetsDir, "seat_ik.json"), "utf8"));

assert.equal(seatIkData.schema_version, 1);
assert.equal(seatIkData.bone_count, 21);
assert.equal(seatIkData.summary.player_valid_seats, 48);
assert.equal(seatIkData.summary.seats_with_mode_ik, 42);
assert.equal(seatIkData.summary.seats_without_mode_ik, 6);
assert.equal(seatIkData.summary.resolved_mode_ik_points, 106);
assert.equal(seatIkData.summary.missing_mode_ik_points, 2);
assert.equal(seatIkData.nodes[7].first_child, 12, "l_foot must parent l_toe");
assert.equal(seatIkData.nodes[8].first_child, 13, "r_foot must parent r_toe");

const evaluator = new SeatPoseEvaluator(skin, seats, spartanMeta.weapon_markers);
const rigs = new VehicleRigs(vehicleModels, vehiclesData.classes, 0);
const solverWasm = new SeatIkSolver(skin, seatIkData, { wasm });
// Compare the module actually served to the browser with the isolated source build.
const release = await WebAssembly.instantiate(readFileSync(path.join(root, "web", "pkg", "h3_sim.wasm")));
const solverRelease = new SeatIkSolver(skin, seatIkData, {wasm:release.instance.exports});
assert.throws(()=>new SeatIkSolver(skin,seatIkData,{wasm:null}), /compiled seat IK/);
assert.equal(solverWasm.backend, "wasm");
assert.equal(solverRelease.backend, "wasm");

const bindLengths = new Float32Array(21);
for (let b = 1; b < 21; b++) {
  bindLengths[b] = Math.hypot(skin.bindPos[b * 3], skin.bindPos[b * 3 + 1], skin.bindPos[b * 3 + 2]);
}

// --- 3. Audit all 48 valid player seats across idle AND aim ---
let checkedValidSeats = 0;
let checkedAiOnlySeats = 0;
let totalIkPointsAligned = 0;
let clampedReachPoints = 0;
let maxBeforeErr = 0;
let maxAfterInReachErr = 0;
let maxReleaseDiff = 0;

const header = new Int32Array(20);
header[18] = 1;
header[19] = 0;

for (let vi = 0; vi < vehiclesData.classes.length; vi++) {
  const v = vehiclesData.classes[vi];
  const handle = 1000 + vi;

  for (let si = 0; si < v.seats.length; si++) {
    const def = evaluator.getSeatDefinition({ vehicleId: v.id, seatIndex: si });
    assert.ok(def, `missing seat def ${v.id}[${si}]`);

    if (!def.player_valid) {
      checkedAiOnlySeats++;
      header[14] = 1;
      const row = buildVehicleRow(vi, handle);
      rigs.update(header, row, null);
      const u = buildUnitRow();
      assert.equal(solverWasm.evaluateOccupant(evaluator, rigs, null, handle, si, 0, u, 0, null), null);
      assert.equal(solverWasm.applyToPose(null, rigs.active.get(handle)), null);
      continue;
    }

    checkedValidSeats++;

    const scenarios = [
      {
        name: "idle",
        timeSec: 0,
        steering: 0,
        suspension: 0.5,
        seatPower: 0.0,
        aimYaw: 0,
        aimPitch: 0,
        lookYaw: 0,
        lookPitch: 0,
        accel: [0, 0, 0],
        turretYawOffset: 0,
        turretPitch: 0,
      },
      {
        name: "aim_active",
        timeSec: 0.45,
        steering: 0.45,
        suspension: 0.85,
        seatPower: 0.75,
        aimYaw: 0.42,
        aimPitch: 0.24,
        lookYaw: -0.25,
        lookPitch: 0.18,
        accel: [0.4, -0.35, 0.2],
        turretYawOffset: 0.65,
        turretPitch: 0.28,
      },
    ];

    for (const sc of scenarios) {
      header[14] = sc.name === "idle" ? 1 : 2;
      const ch = new Float32Array(VEHICLE_CHANNEL_STRIDE);
      ch[VEHICLE_CHANNEL.SEAT_POWER] = sc.seatPower;
      rigs.setChannels(handle, ch);

      const row = buildVehicleRow(vi, handle, {
        steering: sc.steering,
        suspension: sc.suspension,
        aimComponent: def.component,
        aimWorldYaw: 0.65 + sc.turretYawOffset,
        aimWorldPitch: sc.turretPitch,
        occupiedMask: 1 << si,
      });
      rigs.update(header, row, null);
      const rig = rigs.active.get(handle);
      const part = resolveSeatPart(rig, def);
      assert.ok(part, `missing RigPart for ${v.id}[${si}]`);

      const evalOpts = {
        vehicleMat4: rig.mat,
        timeSec: sc.timeSec,
        weaponClass: def.driver || def.gunner ? "unarmed" : "rifle",
        weaponName: def.driver || def.gunner ? null : "assault_rifle",
        aimYaw: sc.aimYaw,
        aimPitch: sc.aimPitch,
        lookYaw: sc.lookYaw,
        lookPitch: sc.lookPitch,
        accel: sc.accel,
      };

      const poseWasm = evaluator.evaluate({ vehicleId: v.id, seatIndex: si }, evalOpts);
      const poseRelease = evaluator.evaluate({ vehicleId: v.id, seatIndex: si }, evalOpts);
      assert.ok(poseWasm && poseRelease);

      const preNodeSnapshot = new Float32Array(poseWasm.nodeMatrices);
      const preBoneSnapshot = new Float32Array(poseWasm.boneMatrices);
      const preLens = boneLengths(poseWasm.nodeMatrices, skin.parents);

      // Update seatMat before measuring pre-IK world errors against animated vehicle nodes.
      const prePoseCopy = {
        seatMat: new Float32Array(poseWasm.seatMat),
        nodeMatrices: preNodeSnapshot,
      };
      const seatNode = part.nodes[def.node];
      if (seatNode) {
        const tmp = createMat4();
        mul(tmp, part.mat, seatNode.delta);
        mul(tmp, tmp, seatNode.bind);
        const loc = createMat4();
        mat4FromPosQuat(loc, 0, ...def.node_local_pos, ...def.node_local_quat);
        mul(prePoseCopy.seatMat, tmp, loc);
      }

      const modePts = solverWasm.collectModeIkPoints(def.label);
      const beforeErrors = new Map();
      for (const pt of modePts) {
        const tMat = new Float32Array(16);
        if (!resolveVehicleMarkerWorld(tMat, part, pt.attach_to_marker)) continue;
        const sm = seatIkData.markers[pt.marker];
        const err = dist3(spartanMarkerWorldPos(prePoseCopy, sm), [tMat[12], tMat[13], tMat[14]]);
        beforeErrors.set(pt.marker, err);
        if (err > maxBeforeErr) maxBeforeErr = err;
      }

      const resWasm = solverWasm.applyToPose(poseWasm, rig, { applyWeaponIk: false });
      const resRelease = solverRelease.applyToPose(poseRelease, rig, { applyWeaponIk: false });
      assert.equal(resWasm.vehicleIkAllowed, true);
      assert.equal(resWasm.appliedVehicle.length, resRelease.appliedVehicle.length);

      const nodeDiff = maxAbsDiff(poseWasm.nodeMatrices, poseRelease.nodeMatrices);
      const boneDiff = maxAbsDiff(poseWasm.boneMatrices, poseRelease.boneMatrices);
      if (nodeDiff > maxReleaseDiff) maxReleaseDiff = nodeDiff;
      if (boneDiff > maxReleaseDiff) maxReleaseDiff = boneDiff;
      assert.ok(nodeDiff < 1e-5, `${v.id}[${si}] ${sc.name} isolated/release node diff ${nodeDiff}`);
      assert.ok(boneDiff < 1e-5, `${v.id}[${si}] ${sc.name} isolated/release bone diff ${boneDiff}`);

      assertFinite(poseWasm.nodeMatrices, `${v.id}[${si}] ${sc.name} nodeMatrices`);
      assertFinite(poseWasm.boneMatrices, `${v.id}[${si}] ${sc.name} boneMatrices`);
      for (let b = 0; b < 21; b++) {
        assertOrthonormalMat4(poseWasm.nodeMatrices, b * 16, `${v.id}[${si}] ${sc.name} bone ${b}`);
      }

      // Preserve every bone length (including l_toe=12 and r_toe=13!).
      const postLens = boneLengths(poseWasm.nodeMatrices, skin.parents);
      for (let b = 1; b < 21; b++) {
        assert.ok(
          Math.abs(postLens[b] - preLens[b]) < 5e-4,
          `${v.id}[${si}] ${sc.name} bone ${b} length drift: ${postLens[b]} vs ${preLens[b]}`
        );
        if (b !== 19 && b !== 20) {
          assert.ok(
            Math.abs(postLens[b] - bindLengths[b]) < 1e-3,
            `${v.id}[${si}] ${sc.name} bone ${b} vs bind length: ${postLens[b]} vs ${bindLengths[b]}`
          );
        }
      }

      // Enclosed seats (no mode_ik) must be byte-for-byte unchanged.
      if (modePts.length === 0) {
        assert.equal(resWasm.changed, false);
        assert.equal(maxAbsDiff(poseWasm.nodeMatrices, preNodeSnapshot), 0);
        assert.equal(maxAbsDiff(poseWasm.boneMatrices, preBoneSnapshot), 0);
        continue;
      }

      // Verify every applied hand/foot aligns to its animated vehicle marker.
      for (const item of resWasm.appliedVehicle) {
        totalIkPointsAligned++;
        const sm = seatIkData.markers[item.marker];
        const tMat = new Float32Array(16);
        assert.ok(resolveVehicleMarkerWorld(tMat, part, item.attach_to_marker));

        // Compute relative_target = target * inv(basis) to check Halo 3's exact reach envelope.
        const basis = createMat4();
        const bq = sm.quat;
        const bql = Math.hypot(bq[0], bq[1], bq[2], bq[3]) || 1;
        mat4FromPosQuat(basis, 0, sm.pos[0], sm.pos[1], sm.pos[2], bq[0] / bql, bq[1] / bql, bq[2] / bql, bq[3] / bql);
        const invBasis = createMat4();
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) invBasis[c * 4 + r] = basis[r * 4 + c];
          invBasis[12 + r] = -(
            basis[r * 4] * basis[12] +
            basis[r * 4 + 1] * basis[13] +
            basis[r * 4 + 2] * basis[14]
          );
        }
        const relTarget = createMat4();
        mul(relTarget, tMat, invBasis);

        const parentNode = skin.parents[sm.node];
        const rootNode = skin.parents[parentNode];
        const rootPos = nodeWorldPos(poseWasm, rootNode);
        const endPos = nodeWorldPos(poseWasm, sm.node);
        const upperLen = preLens[parentNode];
        const lowerLen = preLens[sm.node];
        const maxReach = (upperLen + lowerLen) * 0.98;
        const minReach = Math.min(maxReach, Math.abs(upperLen - lowerLen) * 1.02);
        const desiredDist = dist3(rootPos, [relTarget[12], relTarget[13], relTarget[14]]);
        const achievedDist = dist3(rootPos, endPos);

        const afterMarkerErr = dist3(spartanMarkerWorldPos(poseWasm, sm), [tMat[12], tMat[13], tMat[14]]);
        if (desiredDist >= minReach && desiredDist <= maxReach) {
          if (afterMarkerErr > maxAfterInReachErr) maxAfterInReachErr = afterMarkerErr;
          assert.ok(
            afterMarkerErr < 1e-3,
            `${v.id}[${si}] ${sc.name} ${item.marker}->${item.attach_to_marker} in-reach err ${afterMarkerErr} (before ${beforeErrors.get(item.marker)})`
          );
        } else {
          clampedReachPoints++;
          const clampedTarget = Math.min(maxReach, Math.max(minReach, desiredDist));
          assert.ok(
            Math.abs(achievedDist - clampedTarget) < 1e-3,
            `${v.id}[${si}] ${sc.name} ${item.marker} clamped reach mismatch ${achievedDist} vs ${clampedTarget}`
          );
        }
      }
    }
  }
}

assert.equal(checkedValidSeats, 48);
assert.equal(checkedAiOnlySeats, 11);

// --- 4. Animated vehicle node & moving turret seat tracking ---
function classIndex(id) {
  const idx = vehiclesData.classes.findIndex((c) => c.id === id);
  assert.ok(idx >= 0, `missing vehicle ${id}`);
  return idx;
}

// 4a. Warthog driver steering_wheel rotation moves both hands with wheel grips.
{
  const vi = classIndex("warthog");
  const handle = 2001;
  const poses = [];
  for (const steering of [-0.6, 0.6]) {
    header[14] = steering < 0 ? 10 : 11;
    rigs.update(header, buildVehicleRow(vi, handle, { steering, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
    const u = buildUnitRow({ yaw: 0, pitch: 0 });
    const pose = solverWasm.evaluateOccupant(evaluator, rigs, null, handle, 0, 0, u, 0, null);
    const rig = rigs.active.get(handle);
    const lTarget = resolveVehicleMarkerWorld(new Float32Array(16), rig, "left_hand_wheel_grip_mc");
    const rTarget = resolveVehicleMarkerWorld(new Float32Array(16), rig, "right_hand_wheel_grip_mc");
    const lHand = spartanMarkerWorldPos(pose, seatIkData.markers.left_hand);
    const rHand = spartanMarkerWorldPos(pose, seatIkData.markers.right_hand);
    assert.ok(dist3(lHand, [lTarget[12], lTarget[13], lTarget[14]]) < 1e-3, "warthog_d left hand wheel lock");
    assert.ok(dist3(rHand, [rTarget[12], rTarget[13], rTarget[14]]) < 1e-3, "warthog_d right hand wheel lock");
    poses.push({ lHand, rHand });
  }
  assert.ok(dist3(poses[0].lHand, poses[1].lHand) > 0.05, "warthog_d left hand tracks animated steering_wheel");
  assert.ok(dist3(poses[0].rHand, poses[1].rHand) > 0.05, "warthog_d right hand tracks animated steering_wheel");
}

// 4b. Mongoose driver steering handlebars & Brute Chopper throttle_l/throttle_r.
for (const [vid, lMk, rMk, minMove] of [
  ["mongoose", "left_hand_marine", "right_hand_marine", 0.04],
  ["brute_chopper", "left_hand_chief", "right_hand_chief", 0.02],
]) {
  const vi = classIndex(vid);
  const handle = 2010 + vi;
  const hands = [];
  for (const steering of [-0.6, 0.6]) {
    header[14] = steering < 0 ? 20 : 21;
    rigs.update(header, buildVehicleRow(vi, handle, { steering, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
    const pose = solverWasm.evaluateOccupant(evaluator, rigs, null, handle, 0, 0, buildUnitRow({ yaw: 0 }), 0, null);
    const rig = rigs.active.get(handle);
    const lt = resolveVehicleMarkerWorld(new Float32Array(16), rig, lMk);
    const rt = resolveVehicleMarkerWorld(new Float32Array(16), rig, rMk);
    const lh = spartanMarkerWorldPos(pose, seatIkData.markers.left_hand);
    const rh = spartanMarkerWorldPos(pose, seatIkData.markers.right_hand);
    assert.ok(dist3(lh, [lt[12], lt[13], lt[14]]) < 1e-3, `${vid} left hand lock`);
    assert.ok(dist3(rh, [rt[12], rt[13], rt[14]]) < 1e-3, `${vid} right hand lock`);
    hands.push([lh, rh]);
  }
  assert.ok(
    Math.max(dist3(hands[0][0], hands[1][0]), dist3(hands[0][1], hands[1][1])) > minMove,
    `${vid} hands track animated steering node`
  );
}

// 4c. Mauler passenger animated l_skid/r_skid under suspension compression + reach clamp at full droop.
{
  const vi = classIndex("mauler");
  const handle = 2050;
  const feet = [];
  for (const suspension of [0.5, 0.95]) {
    header[14] = suspension < 0.7 ? 30 : 31;
    rigs.update(header, buildVehicleRow(vi, handle, { suspension, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
    const pose = solverWasm.evaluateOccupant(evaluator, rigs, null, handle, 1, 0, buildUnitRow({ yaw: 0 }), 0, "assault_rifle");
    const rig = rigs.active.get(handle);
    const lf = spartanMarkerWorldPos(pose, seatIkData.markers.left_foot);
    const lt = resolveVehicleMarkerWorld(new Float32Array(16), rig, "mauler_p_l_left_foot_chief");
    assert.ok(dist3(lf, [lt[12], lt[13], lt[14]]) < 1e-3, "mauler_p_l left foot skid lock");
    feet.push(lf);
  }
  assert.ok(dist3(feet[0], feet[1]) > 0.1, "mauler_p_l foot tracks animated l_skid suspension node");

  // Full skid droop (0.05) exceeds leg max reach; Halo 3 clamps cleanly to 0.98 * (upper + lower).
  header[14] = 32;
  rigs.update(header, buildVehicleRow(vi, handle, { suspension: 0.05, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const poseDroop = solverWasm.evaluateOccupant(evaluator, rigs, null, handle, 1, 0, buildUnitRow({ yaw: 0 }), 0, "assault_rifle");
  const droopDist = dist3(nodeWorldPos(poseDroop, 1), nodeWorldPos(poseDroop, 7));
  const expectedMaxLeg = (bindLengths[4] + bindLengths[7]) * 0.98;
  assert.ok(Math.abs(droopDist - expectedMaxLeg) < 1e-3, `mauler_p_l droop reach clamp ${droopDist} vs ${expectedMaxLeg}`);
}

// 4d. Moving turret seats: swivel yaw + elevate pitch track gun/handle/barrel & gun_mount_base.
const turretTests = [
  { id: "warthog", seatIndex: 2, comp: 1, hands: ["gunner_left_hand", "gunner_right_hand"], feet: ["gunner_left_foot", "gunner_right_foot"] },
  { id: "warthog_gauss", seatIndex: 2, comp: 1, hands: ["gunner_left_hand", "gunner_right_hand"], feet: ["gunner_left_foot", "gunner_right_foot"] },
  { id: "behemoth", seatIndex: 1, comp: 1, hands: ["gunner_left_hand", "gunner_right_hand"], feet: ["gunner_left_foot", "gunner_right_foot"] },
  { id: "mauler", seatIndex: 3, comp: 1, hands: ["gunner_left_hand", "gunner_right_hand"], feet: [] },
  { id: "wraith", seatIndex: 1, comp: 2, hands: ["gunner_left_hand", "gunner_right_hand"], feet: [] },
  { id: "scorpion", seatIndex: 5, comp: 2, hands: ["gunner_left_hand", "gunner_right_hand"], feet: [] },
  { id: "shade", seatIndex: 0, comp: 0, hands: ["left_hand", "right_hand"], feet: ["left_foot", "right_foot"] },
  { id: "machinegun_turret", seatIndex: 0, comp: 0, hands: ["gunner_left_hand_chief", "gunner_right_hand_chief"], feet: [] },
  { id: "plasma_cannon", seatIndex: 0, comp: 0, hands: ["gunner_left_hand_chief", "gunner_right_hand_chief"], feet: [] },
];

function assertIkAlignedMat(pose, markerName, tMat, label) {
  const sm = seatIkData.markers[markerName];
  const basis = createMat4();
  const bq = sm.quat;
  const bql = Math.hypot(bq[0], bq[1], bq[2], bq[3]) || 1;
  mat4FromPosQuat(basis, 0, sm.pos[0], sm.pos[1], sm.pos[2], bq[0] / bql, bq[1] / bql, bq[2] / bql, bq[3] / bql);
  const invBasis = createMat4();
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) invBasis[c * 4 + r] = basis[r * 4 + c];
    invBasis[12 + r] = -(
      basis[r * 4] * basis[12] +
      basis[r * 4 + 1] * basis[13] +
      basis[r * 4 + 2] * basis[14]
    );
  }
  const relTarget = createMat4();
  mul(relTarget, tMat, invBasis);

  const parentNode = skin.parents[sm.node];
  const rootNode = skin.parents[parentNode];
  const rootPos = nodeWorldPos(pose, rootNode);
  const jointPos = nodeWorldPos(pose, parentNode);
  const endPos = nodeWorldPos(pose, sm.node);
  const upperLen = dist3(rootPos, jointPos);
  const lowerLen = dist3(jointPos, endPos);
  const maxReach = (upperLen + lowerLen) * 0.98;
  const minReach = Math.min(maxReach, Math.abs(upperLen - lowerLen) * 1.02);
  const desiredDist = dist3(rootPos, [relTarget[12], relTarget[13], relTarget[14]]);
  const achievedDist = dist3(rootPos, endPos);
  const markerErr = dist3(spartanMarkerWorldPos(pose, sm), [tMat[12], tMat[13], tMat[14]]);

  if (desiredDist >= minReach && desiredDist <= maxReach) {
    assert.ok(markerErr < 1e-3, `${label}: in-reach err ${markerErr}`);
  } else {
    const clampedTarget = Math.min(maxReach, Math.max(minReach, desiredDist));
    assert.ok(
      Math.abs(achievedDist - clampedTarget) < 1e-3,
      `${label}: clamped reach mismatch ${achievedDist} vs ${clampedTarget}`
    );
  }
  return spartanMarkerWorldPos(pose, sm);
}

function assertIkAligned(pose, part, markerName, attachName, label) {
  const tMat = resolveVehicleMarkerWorld(new Float32Array(16), part, attachName);
  assert.ok(tMat, `${label}: missing vehicle marker ${attachName}`);
  return assertIkAlignedMat(pose, markerName, tMat, label);
}

for (let ti = 0; ti < turretTests.length; ti++) {
  const tc = turretTests[ti];
  const vi = classIndex(tc.id);
  const handle = 3000 + ti;
  const snapshots = [];
  for (const [aimYaw, aimPitch] of [[-0.65, -0.2], [0.75, 0.3]]) {
    header[14] = aimYaw < 0 ? 40 : 41;
    const ch = new Float32Array(VEHICLE_CHANNEL_STRIDE);
    ch[VEHICLE_CHANNEL.SEAT_POWER] = tc.id === "shade" ? (aimYaw < 0 ? 0.1 : 0.9) : 0;
    rigs.setChannels(handle, ch);
    rigs.update(
      header,
      buildVehicleRow(vi, handle, {
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        pitch: 0,
        roll: 0,
        aimComponent: tc.comp,
        aimWorldYaw: aimYaw,
        aimWorldPitch: aimPitch,
        occupiedMask: 1 << tc.seatIndex,
      }),
      null
    );
    const pose = solverWasm.evaluateOccupant(
      evaluator,
      rigs,
      null,
      handle,
      tc.seatIndex,
      0.2,
      buildUnitRow({ yaw: aimYaw, pitch: aimPitch }),
      0,
      null
    );
    assert.ok(pose && pose.ik);
    const rig = rigs.active.get(handle);
    const part = resolveSeatPart(rig, pose.seat);
    const lhPos = assertIkAligned(pose, part, "left_hand", tc.hands[0], `${tc.id} turret left hand`);
    const rhPos = assertIkAligned(pose, part, "right_hand", tc.hands[1], `${tc.id} turret right hand`);
    for (let fi = 0; fi < tc.feet.length; fi++) {
      const fName = fi === 0 ? "left_foot" : "right_foot";
      assertIkAligned(pose, part, fName, tc.feet[fi], `${tc.id} turret ${fName}`);
    }
    snapshots.push({ lhPos, rhPos });
  }
  assert.ok(
    dist3(snapshots[0].lhPos, snapshots[1].lhPos) > 0.05 && dist3(snapshots[0].rhPos, snapshots[1].rhPos) > 0.05,
    `${tc.id} moving turret seat hands track swiveled/elevated turret markers`
  );
}

// --- 5. Passenger weapon IK & playback-flag gating ---
{
  // 5a. warthog_p + assault_rifle: feet on vehicle + left_hand on rifle foregrip.
  const vi = classIndex("warthog");
  const handle = 4001;
  header[14] = 50;
  rigs.update(header, buildVehicleRow(vi, handle, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const poseAr = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handle,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 0 }),
    0,
    "assault_rifle"
  );
  assert.equal(poseAr.ik.vehicleIkAllowed, true);
  assert.equal(poseAr.ik.weaponIkAllowed, true);
  assert.equal(poseAr.ik.appliedVehicle.length, 2, "warthog_p vehicle IK applies both feet");
  assert.equal(poseAr.ik.appliedWeapon.length, 1, "warthog_p rifle weapon IK applies left_hand");
  assert.equal(poseAr.ik.appliedWeapon[0].marker, "left_hand");

  const arWorld = createMat4();
  mul(arWorld, poseAr.seatMat, poseAr.rWeaponMat);
  const arMarkLocal = createMat4();
  const wmAr = seatIkData.weapon_markers.assault_rifle.left_hand;
  mat4FromPosQuat(arMarkLocal, 0, ...wmAr.pos, ...wmAr.quat);
  const arMarkWorld = createMat4();
  mul(arMarkWorld, arWorld, arMarkLocal);
  assertIkAlignedMat(poseAr, "left_hand", arMarkWorld, "warthog_p rifle left_hand");

  // 5b. warthog_p + pistol: plasma_pistol resolves left_hand_cyborg; magnum falls through to (any, any) left_hand.
  const posePp = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handle,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 1 }),
    0,
    "plasma_pistol"
  );
  assert.equal(posePp.ik.appliedWeapon[0].attach_to_marker, "left_hand_cyborg");

  const poseMag = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handle,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 1 }),
    0,
    "magnum"
  );
  assert.equal(poseMag.ik.appliedWeapon[0].attach_to_marker, "left_hand");

  // 5c. mongoose_p + assault_rifle: playback_flags=0x08 disables weapon IK so left hand stays on grab bar!
  const viMon = classIndex("mongoose");
  const handleMon = 4002;
  header[14] = 51;
  rigs.update(header, buildVehicleRow(viMon, handleMon, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const poseMon = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handleMon,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 0 }),
    0,
    "assault_rifle"
  );
  assert.equal(poseMon.ik.vehicleIkAllowed, true);
  assert.equal(poseMon.ik.weaponIkAllowed, false, "mongoose_p:rifle:idle bit3 disables weapon IK");
  assert.equal(poseMon.ik.appliedVehicle.length, 3, "mongoose_p locks left_hand + both feet to vehicle");
  const grabTarget = resolveVehicleMarkerWorld(new Float32Array(16), rigs.active.get(handleMon), "mongoose_p_left_hand");
  assert.ok(
    dist3(spartanMarkerWorldPos(poseMon, seatIkData.markers.left_hand), [grabTarget[12], grabTarget[13], grabTarget[14]]) < 1e-3,
    "mongoose_p left hand stays locked to mongoose grab bar"
  );

  // 5d. mauler_p_l: rifle (bit3=1) keeps left hand on hull; gravity_hammer (bit3=0) applies weapon IK left_hand_elite.
  const viMau = classIndex("mauler");
  const handleMau = 4003;
  header[14] = 52;
  rigs.update(header, buildVehicleRow(viMau, handleMau, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const poseMauRifle = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handleMau,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 0 }),
    0,
    "assault_rifle"
  );
  assert.equal(poseMauRifle.ik.weaponIkAllowed, false);
  const poseMauHammer = solverWasm.evaluateOccupant(
    evaluator,
    rigs,
    null,
    handleMau,
    1,
    0,
    buildUnitRow({ yaw: 0, weaponClassIndex: 4 }),
    0,
    "gravity_hammer"
  );
  assert.equal(poseMauHammer.ik.weaponIkAllowed, true);
  assert.equal(poseMauHammer.ik.appliedWeapon[0].attach_to_marker, "left_hand_elite");
}

// --- 6. Explicit non-effects: unsupported clips, states, missing markers, weights ---
{
  const vi = classIndex("warthog");
  const handle = 5001;
  header[14] = 60;
  rigs.update(header, buildVehicleRow(vi, handle, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const rig = rigs.active.get(handle);

  // 6a. Disallowed states & real graph clips with bit 2 (DISABLE_VEHICLE_IK).
  const blockedStates = ["exit", "board", "ejection", "brace", "h_ping", "cheer", "taunt", "airborne_dead"];
  for (const st of blockedStates) {
    assert.equal(solverWasm.allowsVehicleIk({ state: st }), false, `WASM must block vehicle IK in state ${st}`);
    assert.equal(solverRelease.allowsVehicleIk({ state: st }), false, `release must block vehicle IK in state ${st}`);
    const p = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { vehicleMat4: rig.mat });
    const before = new Float32Array(p.nodeMatrices);
    const r = solverWasm.applyToPose(p, rig, { state: st, applyWeaponIk: false });
    assert.equal(r.vehicleIkAllowed, false);
    assert.equal(r.changed, false);
    assert.equal(maxAbsDiff(p.nodeMatrices, before), 0, `state ${st} must leave pose untouched`);
  }

  const bit2Clips = [
    "warthog_p:any:any:throw_grenade",
    "scorpion_g:any:enter",
    "scorpion_g:any:exit",
    "wraith_g:exit",
    "mongoose_p:missile:ejection",
    "mauler_p_l:any:throw_grenade",
  ];
  for (const clipName of bit2Clips) {
    assert.ok(
      (solverWasm.getClipFlags(clipName) & PLAYBACK_FLAG.DISABLE_VEHICLE_IK) !== 0,
      `${clipName} must have bit2 set in seat_ik.json`
    );
    assert.equal(solverWasm.allowsVehicleIk({ stateClip: clipName }), false);
    assert.equal(solverRelease.allowsVehicleIk({ stateClip: clipName }), false);
    const p = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 2 }, { vehicleMat4: rig.mat });
    const before = new Float32Array(p.nodeMatrices);
    const r = solverWasm.applyToPose(p, rig, { actionClip: clipName, applyWeaponIk: false });
    assert.equal(r.vehicleIkAllowed, false);
    assert.equal(r.changed, false);
    assert.equal(maxAbsDiff(p.nodeMatrices, before), 0, `bit2 clip ${clipName} must leave turret pose untouched`);
  }

  // 6b. entering=true, hasParentSeat=false, vehicleIkWeight=0, dualWielding=true, reload action.
  assert.equal(solverWasm.allowsVehicleIk({ entering: true }), false);
  assert.equal(solverWasm.allowsVehicleIk({ hasParentSeat: false }), false);
  assert.equal(solverWasm.allowsWeaponIk({ dualWielding: true }), false);
  assert.equal(solverWasm.allowsWeaponIk({ action: "reload_1" }), false);
  assert.equal(solverWasm.allowsWeaponIk({ action: "ready" }), false);
  assert.equal(solverWasm.allowsWeaponIk({ action: "throw_grenade" }), false);
  assert.equal(solverWasm.allowsWeaponIk({ action: "fire_1" }), true);
  assert.equal(
    solverWasm.allowsWeaponIk({ action: "reload_1", stateFlags: PLAYBACK_FLAG.FORCE_WEAPON_IK_ON }),
    true,
    "bit7 force_weapon_ik_on overrides action block (unit_animation.cpp:308)"
  );

  const pZero = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { vehicleMat4: rig.mat });
  const beforeZero = new Float32Array(pZero.nodeMatrices);
  const rZero = solverWasm.applyToPose(pZero, rig, { vehicleIkWeight: 0, applyWeaponIk: false });
  assert.equal(rZero.changed, false);
  assert.equal(maxAbsDiff(pZero.nodeMatrices, beforeZero), 0);

  // 6c. Partial weight (0.5) blends end position halfway between pre-IK and target.
  const pFull = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { vehicleMat4: rig.mat });
  const pHalf = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { vehicleMat4: rig.mat });
  const pBase = evaluator.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { vehicleMat4: rig.mat });
  solverWasm.applyToPose(pFull, rig, { vehicleIkWeight: 1.0, applyWeaponIk: false });
  solverWasm.applyToPose(pHalf, rig, { vehicleIkWeight: 0.5, applyWeaponIk: false });
  const eBase = nodeWorldPos(pBase, 20);
  const eFull = nodeWorldPos(pFull, 20);
  const eHalf = nodeWorldPos(pHalf, 20);
  const mid = [(eBase[0] + eFull[0]) * 0.5, (eBase[1] + eFull[1]) * 0.5, (eBase[2] + eFull[2]) * 0.5];
  assert.ok(dist3(eHalf, mid) < 1e-3, `weight=0.5 end position must match midpoint: err=${dist3(eHalf, mid)}`);

  // 6d. mauler_d missing hand markers: feet aligned, hands skipped & untouched.
  const viMau = classIndex("mauler");
  const handleMau = 5002;
  header[14] = 61;
  rigs.update(header, buildVehicleRow(viMau, handleMau, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }), null);
  const rigMau = rigs.active.get(handleMau);
  const pMau = evaluator.evaluate({ vehicleId: "mauler", seatIndex: 0 }, { vehicleMat4: rigMau.mat });
  const preLHand = new Float32Array(pMau.nodeMatrices.subarray(19 * 16, 19 * 16 + 16));
  const preRHand = new Float32Array(pMau.nodeMatrices.subarray(20 * 16, 20 * 16 + 16));
  const rMau = solverWasm.applyToPose(pMau, rigMau, { applyWeaponIk: false });
  assert.equal(rMau.appliedVehicle.length, 2, "mauler_d applies both feet");
  assert.equal(rMau.skippedVehicle.length, 2, "mauler_d skips 2 missing hand markers");
  assert.ok(rMau.skippedVehicle.every((s) => s.reason === "missing_target_marker"));
  assert.ok(maxAbsDiff(pMau.nodeMatrices.subarray(19 * 16, 19 * 16 + 16), preLHand) < 1e-6, "mauler_d l_hand untouched");
  assert.ok(maxAbsDiff(pMau.nodeMatrices.subarray(20 * 16, 20 * 16 + 16), preRHand) < 1e-6, "mauler_d r_hand untouched");

  // 6e. Confirm SEAT_IK_STRING_ID enum sanity against WASM.
  assert.equal(wasm.h3_seat_ik_allows_vehicle_ik(1, 0, SEAT_IK_STRING_ID.idle, 0, 0), 1);
  assert.equal(wasm.h3_seat_ik_allows_vehicle_ik(1, 0, SEAT_IK_STRING_ID.exit, 0, 0), 0);
}

console.log(
  `OK verify_seat_ik: ${checkedValidSeats} valid seats (${checkedAiOnlySeats} AI-only skipped), ` +
    `${totalIkPointsAligned} IK solves across idle+aim (${clampedReachPoints} reach-clamped), ` +
    `max pre-IK err=${maxBeforeErr.toFixed(4)} WU -> post-IK in-reach err=${maxAfterInReachErr.toFixed(6)} WU, ` +
    `max isolated/release diff=${maxReleaseDiff.toExponential(2)}, native+wasm32 -Werror @source build verified`
);
