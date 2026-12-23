// Live end-to-end verification of vehicle entry, exit, abort, boarding, and
// hitch continuity across 30 / 60 / 120 / 144 Hz using the real compiled WASM
// simulation, real Havok vehicle physics, real boarding/seat/ground evaluators,
// and the exact renderer.js pose-presentation sequence.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { SpartanAnimator } from "../web/src/anim.js";
import { BoardingPoseEvaluator, parseBoarding } from "../web/src/boarding.js";
import { PhysicsHost } from "../web/src/havok.js";
import { BTN } from "../web/src/input.js";
import { createMat4, fromPosYawPitchRoll, mul } from "../web/src/mat4.js";
import {
  FRAME_HEADER,
  FRAME_VERSION,
  UNIT_STRIDE,
  parseSpartanAnims,
  parseSpartanSkin,
} from "../web/src/packs.js";
import { SeatIkSolver } from "../web/src/seat_ik.js";
import { SeatRootAdapter } from "../web/src/seat_root.js";
import { SeatPoseEvaluator, parseSeats } from "../web/src/seats.js";
import { VehicleRigs } from "../web/src/vehicle_rig.js";
import { approach } from "./vehicle_approach.mjs";
import { floor } from "./vehicle_fixture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

const wasmPath =
  process.env.H3_SIM_WASM ||
  path.join(root, "work", "seat_root_motion", "target", "wasm32-unknown-unknown", "release", "h3_sim.wasm");
assert.ok(fs.existsSync(wasmPath), `Missing isolated WASM build at ${wasmPath}`);

const readBytes = (name) => fs.readFileSync(path.join(assetsDir, name));
const readJson = (name) => JSON.parse(readBytes(name));
const readBuf = (name) => {
  const b = readBytes(name);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

const skin = parseSpartanSkin(readBuf("spartan_skin.bin"));
const defs = readJson("vehicles.json").classes;
const ragdoll = { ...readJson("ragdoll.json"), vehicles: defs };
const vehicleLibrary = readJson("vehicle_models.json");
const spartanMeta = readJson("spartan_anims.json");
const spartanAnims = await parseSpartanAnims(readBuf("spartan_anims.bin"), spartanMeta);
const seatsPack = await parseSeats(readBuf("seats.bin"), readJson("seats.json"));
const boardingPack = await parseBoarding(readBuf("boarding.bin"), readJson("boarding.json"));
const seatIkData = readJson("seat_ik.json");
const modelsManifest = readJson("models_manifest.json");
const meshIdxToName = new Map();
for (const [name, info] of Object.entries(modelsManifest.models)) {
  if (!meshIdxToName.has(info.mesh) || !name.endsWith("_equipment")) {
    meshIdxToName.set(info.mesh, name);
  }
}
const wasmBytes = fs.readFileSync(wasmPath);
const havokBytes = readBytes("havok/HavokPhysics.wasm");

function transfer(s, data) {
  const ptr = s.sim_alloc(data.length);
  assert.ok(ptr);
  new Uint8Array(s.memory.buffer, ptr, data.length).set(data);
  return [ptr, data.length];
}

function readFrame(s) {
  const ptr = s.sim_render_ptr();
  const buf = s.memory.buffer;
  const hdr = new Uint32Array(buf, ptr, FRAME_HEADER);
  assert.equal(hdr[0], 0x46523348);
  assert.equal(hdr[1], FRAME_VERSION);
  const f = new Float32Array(buf, ptr, hdr[13]);
  return { hdr, f };
}

function readHud(s) {
  s.sim_build_hud_json();
  return JSON.parse(
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_hud_json_ptr(), s.sim_hud_json_len()))
  );
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function matMaxDiff(a, b, len = 16) {
  let max = 0;
  for (let i = 0; i < len; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

function worldRootPos(pose, unitRow) {
  if (pose.seatMat) {
    const m = createMat4();
    mul(m, pose.seatMat, pose.nodeMatrices);
    return [m[12], m[13], m[14]];
  }
  const spartanMat = createMat4();
  fromPosYawPitchRoll(spartanMat, unitRow[0], unitRow[1], unitRow[2], unitRow[3], 0, 0, 1.0);
  const m = createMat4();
  mul(m, spartanMat, pose.nodeMatrices);
  return [m[12], m[13], m[14]];
}

// Mirrors web/src/renderer.js lines 1026-1091 verbatim!
async function createLiveSession({ vehicleId = "warthog", grade = 0, altitude = 0.35, bots = 0, spawnPos = null, vehicleRot = [0, 0, 0] } = {}) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const s = instance.exports;
  assert.equal(typeof s.sim_seat_root_slot_present_scratch, "function", "WASM must export slot_present_scratch");
  assert.equal(typeof s.sim_display_fraction, "function", "WASM must export sim_display_fraction");

  const meta = readJson("valhalla_meta.json");
  const d = defs.find((v) => v.id === vehicleId);
  assert.ok(d, `unknown vehicle ${vehicleId}`);
  const seat = d.seats.find((st) => st.driver) || d.seats[0];
  const position = [0, 0, altitude];
  const baseVehicle = meta.vehicles.find((v) => v.id === "warthog");
  meta.vehicles = [{ ...baseVehicle, id: vehicleId, path: d.path, position, rotation: vehicleRot }];
  const start = approach(d, d.seats.indexOf(seat), position);
  const p0Pos = spawnPos || start.position;
  meta.spawns = [
    { ...meta.spawns[0], position: p0Pos },
    ...(bots > 0 ? [{ ...meta.spawns[0], position: [p0Pos[0] + 0.5, p0Pos[1] + 0.5, p0Pos[2]] }] : []),
  ];
  meta.weapons = [];
  meta.equipment = [];
  meta.crates = [];
  meta.lifts = [];
  meta.kill_drop_top_z = -20;

  const packs = [
    floor(grade),
    new TextEncoder().encode(JSON.stringify(meta)),
    readBytes("sandbox_data.json"),
    readBytes("models_manifest.json"),
  ];
  const ptrs = packs.map((p) => transfer(s, p));
  const rc = s.sim_init(...ptrs.flat(), bots, 0, 117);
  for (const pair of ptrs) s.sim_free(...pair);
  assert.equal(rc, 0, "sim_init failed");

  const physics = await PhysicsHost.init(s, skin, ragdoll, { wasmBinary: havokBytes });
  const rigs = new VehicleRigs(vehicleLibrary, defs, 0);
  const animator = new SpartanAnimator(skin, spartanAnims, spartanMeta.weapon_markers);
  const seatPoses = new SeatPoseEvaluator(skin, seatsPack, spartanMeta.weapon_markers);
  const boardPoses = new BoardingPoseEvaluator(skin, boardingPack, spartanMeta.weapon_markers);
  const seatIk = new SeatIkSolver(skin, seatIkData, { wasm: s });
  const seatRoot = new SeatRootAdapter(skin, boardingPack.bindRoot, s);
  const unitPoses = [];
  let renderTime = 0;

  function stepAndRender({ dt = 1 / 60, buttons = 0, fwd = 0, right = 0, yaw = start.yaw, pitch = start.pitch, paused = false } = {}) {
    s.sim_set_player_input(fwd, right, yaw, pitch, buttons, 0, -1, -1);
    const due = paused ? (physics.update(0, unitPoses), 0) : physics.step(dt, unitPoses);
    if (!paused) renderTime += dt;
    const { hdr, f } = readFrame(s);
    const unitCount = hdr[3];
    const unitsOff = hdr[4];
    rigs.update(hdr, f, physics.vehicles);
    if (unitPoses.length < unitCount) unitPoses.length = unitCount;

    let seatRootMs = 0;
    let u0TransitRow = null;
    let u0Mode = "ground";

    for (let i = 0; i < unitCount; i++) {
      const o = unitsOff + i * UNIT_STRIDE;
      const wMesh = Math.round(f[o + 9]);
      const dMesh = Math.round(f[o + 10]);
      const previous = unitPoses[i];
      if (wMesh < 0 && f[o + 8] > 0) {
        const name = meshIdxToName.get(f[o + 28]);
        let rider = null;
        for (let j = 0; j < hdr[22]; j++) {
          const p = hdr[23] + 10 * j;
          if (f[p] === i) {
            rider = rigs.transit(boardPoses, previous, -wMesh, -1 - dMesh, f, o, name, p);
            if (rider) {
              const t0 = performance.now();
              seatRoot.applyTransitRow(f.subarray(p, p + 10), rider, { prevUnitPose: previous, simTick: hdr[14] });
              seatRootMs += performance.now() - t0;
              if (i === 0) {
                u0TransitRow = Array.from(f.subarray(p, p + 10));
                u0Mode = "transit";
              }
            }
            break;
          }
        }
        if (rider) {
          const state = rider.action;
          rider.ik = seatIk.applyToPose(rider, rigs.active.get(-wMesh), {
            state,
            entering: state.startsWith("enter"),
            stateClip: rider.clipName,
            weaponName: rider.passenger ? name : null,
            updateSeatMat: false,
          });
        } else {
          rider = rigs.occupant(seatPoses, previous, -wMesh, -1 - dMesh, renderTime, f, o, name);
          if (rider) {
            const t0 = performance.now();
            seatRoot.presentPose(i, rider, previous, hdr[14], true);
            seatRootMs += performance.now() - t0;
            if (i === 0) u0Mode = "occupant";
            rider.ik = seatIk.applyToPose(rider, rigs.active.get(-wMesh), {
              weaponName: rider.passenger ? name : null,
              updateSeatMat: false,
            });
          }
        }
        if (rider) {
          unitPoses[i] = rider;
          continue;
        }
      }
      unitPoses[i] = animator.evaluateUnit(
        i,
        {
          pos: [f[o], f[o + 1], f[o + 2]],
          yaw: f[o + 3],
          pitch: f[o + 4],
          crouchFrac: f[o + 5],
          alive: f[o + 8] > 0.5,
          weaponMeshIdx: wMesh,
          dualMeshIdx: dMesh,
          weaponName: meshIdxToName.get(wMesh) || "assault_rifle",
          dualName: dMesh >= 0 ? meshIdxToName.get(dMesh) || null : null,
          meleeLunge: f[o + 15],
          grounded: f[o + 20] > 0.5,
          velX: f[o + 21],
          velY: f[o + 22],
          velZ: f[o + 23],
          weaponClass: Math.round(f[o + 24]),
          fireSeq: Math.round(f[o + 25]),
          dualFireSeq: Math.round(f[o + 26]),
          reloadProgress: f[o + 27],
          leftReloadProgress: 0,
          actionKind: Math.round(f[o + 28]),
          actionProgress: f[o + 29],
        },
        dt
      );
      if (f[o + 8] > 0) {
        const t0 = performance.now();
        seatRoot.presentPose(i, unitPoses[i], previous, hdr[14], false);
        seatRootMs += performance.now() - t0;
      } else {
        seatRoot.resetUnit(i);
      }
    }

    const u0Pose = unitPoses[0];
    const u0Row = f.subarray(unitsOff, unitsOff + UNIT_STRIDE);
    for (let k = 0; k < u0Pose.nodeMatrices.length; k++) {
      assert.ok(Number.isFinite(u0Pose.nodeMatrices[k]), "non-finite node matrix");
      assert.ok(Number.isFinite(u0Pose.boneMatrices[k]), "non-finite bone matrix");
    }
    if (u0Pose.seatMat && u0Pose.rootWorldMat) {
      const recon = createMat4();
      mul(recon, u0Pose.seatMat, u0Pose.nodeMatrices);
      assert.ok(matMaxDiff(recon, u0Pose.rootWorldMat) < 1e-4, "seatMat * node[0] != rootWorldMat");
    }

    return {
      due,
      tick: hdr[14],
      alpha: s.sim_display_fraction(),
      mode: u0Mode,
      transitRow: u0TransitRow,
      pose: u0Pose,
      rootPos: worldRootPos(u0Pose, u0Row),
      blend: u0Pose.rootBlend || null,
      status: seatRoot.getStatus(0),
      seatRootMs,
    };
  }

  return { s, physics, start, stepAndRender, seatRoot, dispose: () => physics.dispose() };
}

// ============================================================================
// [1/5] Entry -> Seated -> Exit -> Ground across 30 / 60 / 120 / 144 Hz
// ============================================================================
const entryMaxByHz = {};
const exitMaxByHz = {};
const groundBlendMaxByHz = {};
let activeBlendMsSum = 0;
let activeBlendCount = 0;
let seatedIdleMsSum = 0;
let seatedIdleCount = 0;

for (const hz of [30, 60, 120, 144]) {
  const session = await createLiveSession({ vehicleId: "warthog", grade: 0 });
  const dt = 1 / hz;
  try {
    // Settle on ground for 4 frames
    for (let i = 0; i < 4; i++) session.stepAndRender({ dt });

    // Press INTERACT to enter Warthog driver seat
    let entered = false;
    let entryStartTick = -1;
    let prevPos = null;
    let prevEntryDr = -1;
    let entryMaxStep = 0;
    let entrySubTickMoved = 0;
    let entrySubTickTotal = 0;
    let prevTick = -1;

    // Step until entry completes and we sit in occupant for ~20 ticks
    let seatedFrames = 0;
    let enteredOccupant = false;
    for (let f = 0; f < hz * 3; f++) {
      const btn = !entered ? BTN.INTERACT_PICKUP : 0;
      const turn = enteredOccupant ? 0.6 : 0;
      const r = session.stepAndRender({ dt, buttons: btn, fwd: enteredOccupant ? 0.8 : 0, right: turn });
      if (r.mode === "transit" && r.transitRow?.[8] > 0.5) {
        if (!entered) {
          entered = true;
          entryStartTick = r.transitRow[9];
          prevPos = r.rootPos;
          prevEntryDr = r.blend.displayRatio;
          prevTick = r.tick;
          continue;
        }
        const elapsed = r.tick - entryStartTick;
        if (elapsed <= 8) {
          const dr = r.blend.displayRatio;
          assert.ok(dr >= prevEntryDr - 1e-6, `${hz}Hz entry non-monotonic dr: ${dr} < ${prevEntryDr}`);
          const step = dist3(prevPos, r.rootPos);
          if (step > entryMaxStep) entryMaxStep = step;
          if (r.tick === prevTick && elapsed < 8) {
            entrySubTickTotal++;
            if (dr > prevEntryDr + 1e-5) entrySubTickMoved++;
          }
          prevEntryDr = dr;
          activeBlendMsSum += r.seatRootMs;
          activeBlendCount++;
        }
      } else if (entered && r.mode === "occupant") {
        enteredOccupant = true;
        seatedFrames++;
        if (!r.status?.displayBlending) {
          seatedIdleMsSum += r.seatRootMs;
          seatedIdleCount++;
        }
        if (seatedFrames >= Math.ceil(hz * 0.6)) break;
      }
      prevPos = r.rootPos;
      prevTick = r.tick;
    }
    assert.ok(entered && enteredOccupant, `${hz}Hz failed to complete entry -> occupant`);
    if (hz > 30) {
      assert.ok(
        entrySubTickTotal > 0 && entrySubTickMoved === entrySubTickTotal,
        `${hz}Hz entry stalled on sub-tick frames: ${entrySubTickMoved}/${entrySubTickTotal}`
      );
    }
    entryMaxByHz[hz] = entryMaxStep;

    // Now press INTERACT to exit Warthog -> observe first 8 ticks of exit AND first 8 ticks of ground blend-out!
    let exitStarted = false;
    let exitStartTick = -1;
    let prevExitDr = -1;
    let exitMaxStep = 0;
    let exitSubTickMoved = 0;
    let exitSubTickTotal = 0;

    let groundStarted = false;
    let groundStartTick = -1;
    let prevGroundDr = -1;
    let groundMaxStep = 0;
    let groundSubTickMoved = 0;
    let groundSubTickTotal = 0;
    let groundFinished = false;

    for (let f = 0; f < hz * 3; f++) {
      const btn = !exitStarted ? BTN.INTERACT_PICKUP : 0;
      const r = session.stepAndRender({ dt, buttons: btn });
      if (r.mode === "transit" && r.transitRow?.[8] < 0.5) {
        if (!exitStarted) {
          exitStarted = true;
          exitStartTick = r.transitRow[9];
          prevExitDr = r.blend.displayRatio;
          prevPos = r.rootPos;
          prevTick = r.tick;
          continue;
        }
        const elapsed = r.tick - exitStartTick;
        if (elapsed <= 8) {
          const dr = r.blend.displayRatio;
          assert.ok(dr >= prevExitDr - 1e-6, `${hz}Hz exit non-monotonic dr: ${dr} < ${prevExitDr}`);
          const step = dist3(prevPos, r.rootPos);
          if (step > exitMaxStep) exitMaxStep = step;
          if (r.tick === prevTick && elapsed < 8) {
            exitSubTickTotal++;
            if (dr > prevExitDr + 1e-5) exitSubTickMoved++;
          }
          prevExitDr = dr;
        }
      } else if (exitStarted && r.mode === "ground") {
        if (!groundStarted) {
          groundStarted = true;
          groundStartTick = r.tick;
          assert.ok(r.blend, `${hz}Hz ground blend-out did not start`);
          prevGroundDr = r.blend.displayRatio;
          prevPos = r.rootPos;
          prevTick = r.tick;
          continue;
        }
        if (r.blend) {
          const elapsed = r.tick - groundStartTick;
          const dr = r.blend.displayRatio;
          assert.ok(dr >= prevGroundDr - 1e-6, `${hz}Hz ground blend-out non-monotonic dr: ${dr} < ${prevGroundDr}`);
          const step = dist3(prevPos, r.rootPos);
          if (step > groundMaxStep) groundMaxStep = step;
          if (r.tick === prevTick && elapsed < 8) {
            groundSubTickTotal++;
            if (dr > prevGroundDr + 1e-5) groundSubTickMoved++;
          }
          prevGroundDr = dr;
        } else if (!r.status) {
          groundFinished = true;
          break;
        }
      }
      prevPos = r.rootPos;
      prevTick = r.tick;
    }
    assert.ok(exitStarted && groundStarted && groundFinished, `${hz}Hz failed to complete exit -> ground blend-out`);
    if (hz > 30) {
      assert.ok(exitSubTickTotal > 0 && exitSubTickMoved === exitSubTickTotal, `${hz}Hz exit stalled sub-tick`);
      assert.ok(groundSubTickTotal > 0 && groundSubTickMoved === groundSubTickTotal, `${hz}Hz ground blend stalled sub-tick`);
    }
    exitMaxByHz[hz] = exitMaxStep;
    groundBlendMaxByHz[hz] = groundMaxStep;
  } finally {
    session.dispose();
  }
}

assert.ok(entryMaxByHz[144] < entryMaxByHz[60] && entryMaxByHz[60] < entryMaxByHz[30],
  `entry maxStep did not scale down with Hz: ${JSON.stringify(entryMaxByHz)}`);
assert.ok(exitMaxByHz[144] < exitMaxByHz[60] && exitMaxByHz[60] < exitMaxByHz[30],
  `exit maxStep did not scale down with Hz: ${JSON.stringify(exitMaxByHz)}`);
console.log(
  `[1/5] 30/60/120/144Hz Warthog entry/exit/ground: entry=${Object.entries(entryMaxByHz).map(([k, v]) => `${k}Hz:${(v * 100).toFixed(2)}cm`).join(" ")} | exit=${Object.entries(exitMaxByHz).map(([k, v]) => `${k}Hz:${(v * 100).toFixed(2)}cm`).join(" ")}`
);

// ============================================================================
// [2/5] Mid-blend Abort:
//   2a) Live WASM: press E during enter -> occupant 8-tick blend (immediate exit)
//   2b) Mid-8-tick entry abort/eviction (tick 3 of enter -> exit, with renderer aliasing)
// ============================================================================
for (const hz of [120, 144]) {
  // 2a: Live enter -> occupant -> immediate exit while enter->occupant blend is still active
  const session = await createLiveSession({ vehicleId: "warthog" });
  const dt = 1 / hz;
  try {
    for (let i = 0; i < 4; i++) session.stepAndRender({ dt });
    let entered = false;
    let occTick = -1;
    let sawExit = false;
    let sawGround = false;
    let prevPos = null;
    let abortJump = 0;
    let prevDr = -1;

    for (let f = 0; f < hz * 4; f++) {
      let btn = 0;
      if (!entered) btn = BTN.INTERACT_PICKUP;
      else if (occTick >= 0 && !sawExit) btn = BTN.INTERACT_PICKUP;
      const r = session.stepAndRender({ dt, buttons: btn });
      if (r.mode === "transit" && r.transitRow?.[8] > 0.5) {
        entered = true;
      } else if (entered && r.mode === "occupant" && occTick < 0) {
        occTick = r.tick;
      } else if (occTick >= 0 && !sawExit && r.mode === "transit" && r.transitRow?.[8] < 0.5) {
        sawExit = true;
        assert.ok(r.tick - occTick < 8, `${hz}Hz live exit should interrupt active occupant blend (elapsed ${r.tick - occTick})`);
        abortJump = prevPos ? dist3(prevPos, r.rootPos) : 0;
        prevDr = r.blend.displayRatio;
        assert.ok(abortJump < 0.12, `${hz}Hz live occupant-blend abort snapped ${abortJump}m`);
      } else if (sawExit && r.mode === "transit") {
        assert.ok(r.blend.displayRatio >= prevDr - 1e-6, `${hz}Hz post-abort exit non-monotonic`);
        prevDr = r.blend.displayRatio;
      } else if (sawExit && r.mode === "ground") {
        sawGround = true;
        if (!r.status) break;
      }
      prevPos = r.rootPos;
    }
    assert.ok(sawExit && sawGround, `${hz}Hz live immediate exit abort did not complete`);

    // 2b: Mid-8-tick entry abort/eviction (tick 3 of enter -> exit) with renderer.js pose aliasing
    const adapter = session.seatRoot;
    adapter.resetUnit(2);
    const vMat = createMat4();
    fromPosYawPitchRoll(vMat, 1.0, -2.0, 0.8, 0.35, 0, 0);
    const evalBoard = new BoardingPoseEvaluator(skin, boardingPack, spartanMeta.weapon_markers);
    let simTick = 2000;
    let accum = 0;
    let poseBuf = null;
    let prevMidPos = null;
    let prevMidStep = 0;
    let abortPrevStep = 0;
    let midAbortJump = 0;
    let prevMidDr = -1;
    let phase = "enter";
    let phaseStart = 2000;

    for (let f = 0; f < Math.ceil(hz * 0.6); f++) {
      if (f > 0) {
        accum += dt * 30;
        const due = Math.floor(accum);
        accum -= due;
        simTick += due;
      }
      if (phase === "enter" && simTick - phaseStart >= 3) {
        phase = "exit";
        phaseStart = simTick;
        prevMidDr = -1;
      }
      const elapsed = simTick - phaseStart;
      const frameFloat = Math.max(0, elapsed - 1 + accum);
      // Mirror vehicle_rig.js:419 in-place reuse when previous.rootWorldMat is truthy!
      const prev = poseBuf;
      const pose = evalBoard.evaluate(
        { vehicleId: "warthog", seatIndex: 0 },
        { action: phase, timeSec: frameFloat / 30, vehicleMat4: vMat },
        prev?.rootWorldMat ? prev : null
      );
      poseBuf = pose;
      const row = [2, -1, phase === "enter" ? 84 : 85, frameFloat, -0.8, -3.1, 0.8, 0.9, phase === "enter" ? 1 : 0, phaseStart];
      adapter.applyTransitRow(row, pose, { prevUnitPose: prev, simTick, displayAlpha: accum });
      const curPos = [pose.rootWorldMat[12], pose.rootWorldMat[13], pose.rootWorldMat[14]];
      const curStep = prevMidPos ? dist3(prevMidPos, curPos) : 0;
      if (phase === "exit" && prevMidDr < 0) {
        midAbortJump = curStep;
        abortPrevStep = prevMidStep;
        assert.ok(
          midAbortJump <= prevMidStep * 1.15 + 1e-3,
          `${hz}Hz mid-8-tick entry abort jumped ${midAbortJump}m vs normal step ${prevMidStep}m`
        );
      } else if (prevMidDr >= 0) {
        assert.ok(pose.rootBlend.displayRatio >= prevMidDr - 1e-6, `${hz}Hz mid-8-tick abort non-monotonic`);
      }
      prevMidDr = pose.rootBlend.displayRatio;
      prevMidStep = curStep;
      prevMidPos = curPos;
    }
    console.log(
      `[2/5] ${hz}Hz abort: liveOccExitJump=${(abortJump * 100).toFixed(2)}cm, mid8TickEntryAbort=${(midAbortJump * 100).toFixed(2)}cm (preAbortStep=${(abortPrevStep * 100).toFixed(2)}cm)`
    );
  } finally {
    session.dispose();
  }
}

// ============================================================================
// [3/5] Live Moving-Vehicle Entry (Ghost sliding down 8% grade) at 120Hz & 144Hz
// ============================================================================
for (const hz of [120, 144]) {
  const session = await createLiveSession({ vehicleId: "ghost", grade: 0.08 });
  const dt = 1 / hz;
  try {
    // Let Ghost accelerate slightly down slope before pressing interact
    for (let i = 0; i < Math.ceil(hz * 0.1); i++) session.stepAndRender({ dt });
    let started = false;
    let startTick = -1;
    let prevDr = -1;
    let maxStep = 0;
    let prevPos = null;
    for (let f = 0; f < hz * 2; f++) {
      const r = session.stepAndRender({ dt, buttons: !started ? BTN.INTERACT_PICKUP : 0 });
      if (r.mode === "transit" && r.transitRow?.[8] > 0.5) {
        if (!started) {
          started = true;
          startTick = r.transitRow[9];
          prevDr = r.blend.displayRatio;
          prevPos = r.rootPos;
          continue;
        }
        if (r.tick - startTick <= 8) {
          assert.ok(r.blend.displayRatio >= prevDr - 1e-6, `${hz}Hz moving Ghost non-monotonic`);
          const step = dist3(prevPos, r.rootPos);
          if (step > maxStep) maxStep = step;
          prevDr = r.blend.displayRatio;
        }
      } else if (started && r.mode === "occupant") {
        break;
      }
      prevPos = r.rootPos;
    }
    assert.ok(started, `${hz}Hz failed moving Ghost entry`);
    assert.ok(maxStep < 0.25, `${hz}Hz moving Ghost maxStep too large: ${maxStep}`);
    console.log(`[3/5] ${hz}Hz moving Ghost entry (grade 8%): maxStep=${(maxStep * 100).toFixed(2)}cm`);
  } finally {
    session.dispose();
  }
}

// ============================================================================
// [4/5] Multi-tick Hitches (2-3 tick stalls) during Entry & Exit at 120Hz
// ============================================================================
{
  const session = await createLiveSession({ vehicleId: "warthog" });
  const dt = 1 / 120;
  try {
    for (let i = 0; i < 4; i++) session.stepAndRender({ dt });

    // Hitch RIGHT ON entry tick (dt = 0.085s = 2-3 ticks!)
    const rHitch0 = session.stepAndRender({ dt: 0.085, buttons: BTN.INTERACT_PICKUP });
    assert.equal(rHitch0.mode, "transit", "hitch on entry tick must enter transit");
    assert.ok(rHitch0.due >= 2, `expected multi-tick hitch due>=2, got ${rHitch0.due}`);
    const tickAfterHitch = rHitch0.tick;
    const drAfterHitch = rHitch0.blend.displayRatio;

    // Next sub-tick render frame of the SAME tick must NOT jump multi-tick!
    const rSub = session.stepAndRender({ dt });
    if (rSub.tick === tickAfterHitch) {
      const subDelta = rSub.blend.displayRatio - drAfterHitch;
      assert.ok(subDelta >= -1e-6 && subDelta < 0.08, `post-hitch sub-tick jumped: delta=${subDelta}`);
    }

    // Inject another 3-tick hitch mid-blend, then finish entry smoothly
    const rHitchMid = session.stepAndRender({ dt: 0.095 });
    assert.ok(rHitchMid.due >= 2);
    assert.ok(rHitchMid.blend.displayRatio >= drAfterHitch - 1e-6);

    let prevDr = rHitchMid.blend.displayRatio;
    for (let f = 0; f < 180; f++) {
      const r = session.stepAndRender({ dt });
      if (r.mode === "transit" && r.blend) {
        assert.ok(r.blend.displayRatio >= prevDr - 1e-6, "post-hitch non-monotonic");
        prevDr = r.blend.displayRatio;
      } else if (r.mode === "occupant") {
        break;
      }
    }

    // Pause freeze check mid-exit blend
    let exitStarted = false;
    let frozenSnap = null;
    for (let f = 0; f < 240; f++) {
      const r = session.stepAndRender({ dt, buttons: !exitStarted ? BTN.INTERACT_PICKUP : 0 });
      if (r.mode === "transit" && r.transitRow?.[8] < 0.5) {
        exitStarted = true;
        if (r.blend.displayRatio > 0.1 && r.blend.displayRatio < 0.7) {
          frozenSnap = new Float32Array(r.pose.nodeMatrices);
          for (let p = 0; p < 5; p++) {
            const rp = session.stepAndRender({ dt, paused: true });
            assert.ok(matMaxDiff(frozenSnap, rp.pose.nodeMatrices, skin.boneCount * 16) < 1e-6, "paused frame drifted");
          }
          break;
        }
      }
    }
    assert.ok(exitStarted && frozenSnap, "pause freeze check did not trigger mid-exit");
    console.log("[4/5] Multi-tick hitches (entry + mid-blend) & pause freeze verified with zero drift/snaps");
  } finally {
    session.dispose();
  }
}

// ============================================================================
// [5/5] Boarding Transfer / Release Continuity & CPU Overhead Check
// ============================================================================
{
  // Verify boarding enter -> board -> release/transfer via live BoardingPoseEvaluator
  // + SeatRootAdapter driven by H3RF row 10 at 120Hz (including boarding transfer snap reset).
  const session = await createLiveSession({ vehicleId: "banshee" });
  try {
    const adapter = session.seatRoot;
    const vMat = createMat4();
    fromPosYawPitchRoll(vMat, 0, 0, 2.0, 0.4, 0.05, -0.05);
    const boardKey = { vehicleId: "banshee", boardingSeatIndex: 0, boarding: true };
    const driverKey = { vehicleId: "banshee", seatIndex: 0 };

    // 120Hz boarding enter (10 ticks) -> board (10 ticks) -> TRANSFER to driver occupant
    let simTick = 1000;
    let accum = 0;
    let prevDr = -1;
    let prevPose = null;
    for (let f = 0; f < 40; f++) {
      if (f > 0) {
        accum += (1 / 120) * 30;
        const due = Math.floor(accum);
        accum -= due;
        simTick += due;
      }
      const elapsed = simTick - 1000;
      const frameFloat = Math.max(0, elapsed - 1 + accum);
      const pose = new BoardingPoseEvaluator(skin, boardingPack, spartanMeta.weapon_markers).evaluate(boardKey, {
        action: "enter",
        timeSec: frameFloat / 30,
        vehicleMat4: vMat,
      });
      assert.ok(pose, "banshee boarding enter pose");
      adapter.applyTransitRow([0, 0, 84, frameFloat, -1.6, 0.5, 2.0, 0.2, 1, 1000], pose, {
        prevUnitPose: prevPose,
        simTick,
        displayAlpha: accum,
      });
      assert.ok(pose.rootBlend.displayRatio >= prevDr - 1e-6, "boarding enter non-monotonic");
      prevDr = pose.rootBlend.displayRatio;
      prevPose = pose;
    }

    // State transition: enter -> board (row[1] = 0 -> wasBoarding = true)
    const boardStart = simTick + 1;
    prevDr = -1;
    for (let f = 0; f < 40; f++) {
      accum += (1 / 120) * 30;
      const due = Math.floor(accum);
      accum -= due;
      simTick += due;
      if (simTick < boardStart) continue;
      const elapsed = simTick - boardStart;
      const frameFloat = Math.max(0, elapsed - 1 + accum);
      const pose = new BoardingPoseEvaluator(skin, boardingPack, spartanMeta.weapon_markers).evaluate(boardKey, {
        action: "board",
        timeSec: frameFloat / 30,
        vehicleMat4: vMat,
      });
      if (!pose) continue;
      adapter.applyTransitRow([0, 0, 184, frameFloat, -1.6, 0.5, 2.0, 0.2, 0, boardStart], pose, {
        prevUnitPose: prevPose,
        simTick,
        displayAlpha: accum,
      });
      assert.ok(pose.rootBlend.displayRatio >= prevDr - 1e-6, "boarding state non-monotonic");
      prevDr = pose.rootBlend.displayRatio;
      prevPose = pose;
    }

    // TRANSFER to driver seat (presentPose mounted=true while wasBoarding=true -> resets interpolator cleanly!)
    const seatEval = new SeatPoseEvaluator(skin, seatsPack, spartanMeta.weapon_markers);
    const driverPose = seatEval.evaluate(driverKey, { vehicleMat4: vMat, timeSec: 0 });
    const rawDriverNodes = new Float32Array(driverPose.nodeMatrices);
    adapter.presentPose(0, driverPose, prevPose, simTick + 1, true, 0.25);
    assert.equal(adapter.getStatus(0).displayBlending, false, "boarding transfer must disable old boarding blend");
    assert.ok(
      matMaxDiff(rawDriverNodes, driverPose.nodeMatrices, skin.boneCount * 16) < 1e-6,
      "boarding transfer must not ghost-blend from old boarding seat"
    );
  } finally {
    session.dispose();
  }

  const avgActiveUs = activeBlendCount ? (activeBlendMsSum / activeBlendCount) * 1000 : 0;
  const avgIdleUs = seatedIdleCount ? (seatedIdleMsSum / seatedIdleCount) * 1000 : 0;
  assert.ok(avgActiveUs < 500, `active blend CPU overhead too high: ${avgActiveUs.toFixed(1)} us/frame`);
  assert.ok(avgIdleUs < 50, `seated idle CPU overhead too high: ${avgIdleUs.toFixed(1)} us/frame`);
  console.log(
    `[5/5] Boarding transfer reset & CPU overhead verified: activeBlend=${avgActiveUs.toFixed(1)}us/frame, seatedIdle=${avgIdleUs.toFixed(2)}us/frame`
  );
}

console.log("ALL LIVE SEAT MOTION VERIFICATION CHECKS PASSED");
