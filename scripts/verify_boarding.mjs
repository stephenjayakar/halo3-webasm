import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BoardingPoseEvaluator,
  ENTER_STATES,
  computePillPoseFromRootMat,
  evaluateBoardingPose,
  parseBoarding,
} from "../web/src/boarding.js";
import { parseSpartanAnims, parseSpartanSkin } from "../web/src/packs.js";
import { SeatPoseEvaluator, buildSeatModelMatrix, parseSeats } from "../web/src/seats.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function readArrayBuffer(filePath) {
  const buf = readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function assertAllFinite(arr, msg) {
  for (let i = 0; i < arr.length; i++) {
    assert.ok(Number.isFinite(arr[i]), `${msg}[${i}] not finite: ${arr[i]}`);
  }
}

function assertOrthonormalMat4(mats, offset, msg) {
  const c0x = mats[offset], c0y = mats[offset + 1], c0z = mats[offset + 2];
  const c1x = mats[offset + 4], c1y = mats[offset + 5], c1z = mats[offset + 6];
  const c2x = mats[offset + 8], c2y = mats[offset + 9], c2z = mats[offset + 10];
  const l0 = Math.hypot(c0x, c0y, c0z);
  const l1 = Math.hypot(c1x, c1y, c1z);
  const l2 = Math.hypot(c2x, c2y, c2z);
  assert.ok(
    Math.abs(l0 - 1) < 1e-3 && Math.abs(l1 - 1) < 1e-3 && Math.abs(l2 - 1) < 1e-3,
    `${msg} non-unit basis: ${l0}, ${l1}, ${l2}`
  );
  const det =
    c0x * (c1y * c2z - c1z * c2y) -
    c1x * (c0y * c2z - c0z * c2y) +
    c2x * (c0y * c1z - c0z * c1y);
  assert.ok(Math.abs(det - 1) < 2e-3, `${msg} bad det: ${det}`);
  assert.equal(mats[offset + 3], 0);
  assert.equal(mats[offset + 7], 0);
  assert.equal(mats[offset + 11], 0);
  assert.equal(mats[offset + 15], 1);
}

function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] +
        a[4 + r] * b[c * 4 + 1] +
        a[8 + r] * b[c * 4 + 2] +
        a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function matPosDist(mA, mB) {
  return Math.hypot(mA[12] - mB[12], mA[13] - mB[13], mA[14] - mB[14]);
}

function maxJointPosDiff(nodesA, nodesB, boneCount) {
  let maxD = 0;
  for (let b = 0; b < boneCount; b++) {
    const o = b * 16;
    const d = Math.hypot(
      nodesA[o + 12] - nodesB[o + 12],
      nodesA[o + 13] - nodesB[o + 13],
      nodesA[o + 14] - nodesB[o + 14]
    );
    if (d > maxD) maxD = d;
  }
  return maxD;
}

const skin = parseSpartanSkin(readArrayBuffer(path.join(assetsDir, "spartan_skin.bin")));
const vehicles = JSON.parse(readFileSync(path.join(assetsDir, "vehicles.json"), "utf8"));
const seatsMeta = JSON.parse(readFileSync(path.join(assetsDir, "seats.json"), "utf8"));
const seatsBin = readArrayBuffer(path.join(assetsDir, "seats.bin"));
const boardingMeta = JSON.parse(readFileSync(path.join(assetsDir, "boarding.json"), "utf8"));
const boardingBin = readArrayBuffer(path.join(assetsDir, "boarding.bin"));
const spartanMeta = JSON.parse(readFileSync(path.join(assetsDir, "spartan_anims.json"), "utf8"));

// 1. Existing H3A2 parser compatibility & skeleton alignment
const rawPack = await parseSpartanAnims(boardingBin, boardingMeta);
assert.equal(rawPack.magic, "H3A2");
assert.equal(rawPack.boneCount, 21);
assert.equal(rawPack.clipCount, Object.keys(boardingMeta.clips).length);

const seats = await parseSeats(seatsBin, seatsMeta);
const boarding = await parseBoarding(boardingBin, boardingMeta);
assert.deepEqual([...ENTER_STATES], ["enter", "enter_a", "enter_b", "enter_c", "enter_d"]);
assert.equal(boarding.boneCount, skin.boneCount);
assert.equal(boarding.bones.length, 21);
assert.equal(boarding.parents.length, 21);
for (let b = 0; b < 21; b++) {
  assert.equal(boarding.parents[b], skin.parents[b], `bone ${b} parent mismatch`);
  if (b === 0) assert.equal(boarding.parents[b], -1);
  else assert.ok(boarding.parents[b] >= 0 && boarding.parents[b] < b, `bone ${b} topological order`);
}

const bindLengths = new Float32Array(21);
for (let b = 1; b < 21; b++) {
  bindLengths[b] = Math.hypot(skin.bindPos[b * 3], skin.bindPos[b * 3 + 1], skin.bindPos[b * 3 + 2]);
}

const seatEval = new SeatPoseEvaluator(skin, seats, spartanMeta.weapon_markers);
const boardEval = new BoardingPoseEvaluator(skin, boarding, spartanMeta.weapon_markers);

function assertValidPose(pose, tag) {
  assert.ok(pose, `${tag}: null pose`);
  assertAllFinite(pose.nodeMatrices, `${tag} nodeMatrices`);
  assertAllFinite(pose.boneMatrices, `${tag} boneMatrices`);
  assertAllFinite(pose.seatMat, `${tag} seatMat`);
  assertAllFinite(pose.rootLocalMat, `${tag} rootLocalMat`);
  assertAllFinite(pose.rootWorldMat, `${tag} rootWorldMat`);
  assertAllFinite(pose.pelvisOffset, `${tag} pelvisOffset`);
  assertOrthonormalMat4(pose.seatMat, 0, `${tag} seatMat`);
  assertOrthonormalMat4(pose.rootLocalMat, 0, `${tag} rootLocalMat`);
  assertOrthonormalMat4(pose.rootWorldMat, 0, `${tag} rootWorldMat`);
  assert.ok(pose.pillPose, `${tag} missing pillPose`);
  assertAllFinite(pose.pillPose.pos, `${tag} pillPose.pos`);
  assertAllFinite(pose.pillPose.forward, `${tag} pillPose.forward`);
  assert.ok(Number.isFinite(pose.pillPose.yaw), `${tag} pillPose.yaw`);
  const fwdLen = Math.hypot(pose.pillPose.forward[0], pose.pillPose.forward[1], pose.pillPose.forward[2]);
  assert.ok(Math.abs(fwdLen - 1) < 1e-4 && Math.abs(pose.pillPose.forward[2]) < 1e-6, `${tag} pill forward unit XY`);

  for (let b = 0; b < 21; b++) {
    assertOrthonormalMat4(pose.nodeMatrices, b * 16, `${tag} bone ${b}`);
    const p = skin.parents[b];
    if (p >= 0 && b !== 19 && b !== 20) {
      const dx = pose.nodeMatrices[b * 16 + 12] - pose.nodeMatrices[p * 16 + 12];
      const dy = pose.nodeMatrices[b * 16 + 13] - pose.nodeMatrices[p * 16 + 13];
      const dz = pose.nodeMatrices[b * 16 + 14] - pose.nodeMatrices[p * 16 + 14];
      const dist = Math.hypot(dx, dy, dz);
      assert.ok(
        Math.abs(dist - bindLengths[b]) < 1e-3,
        `${tag} bone ${b} length drift ${dist} vs ${bindLengths[b]}`
      );
    }
  }
}

// 2. Verify all 23 vehicles, 59 ride seats, and 75 boarding seats
let rideTotal = 0;
let rideCovered = 0;
let rideUncovered = 0;
let boardingTotal = 0;
let boardingCovered = 0;
let boardingUncovered = 0;
let takeSeatCount = 0;
let evictCount = 0;
let plantOrMeleeCount = 0;
let keyframeClipsChecked = 0;
let nonIdleClipsChecked = 0;

for (const v of vehicles.classes) {
  const bv = boarding.vehicles[v.id];
  assert.ok(bv, `missing vehicle ${v.id} in boarding.json`);
  assert.equal(bv.ride_seats.length, v.seats.length, `${v.id} ride seat count`);

  // 2a. Ride seats: enter, enter_a, exit, exit_and_detach, ejection
  for (let idx = 0; idx < v.seats.length; idx++) {
    rideTotal++;
    const refSeat = v.seats[idx];
    const def = boardEval.getRideSeat(v.id, idx);
    assert.ok(def, `missing ride seat ${v.id}[${idx}]`);
    assert.equal(def.label, refSeat.label);
    assert.equal(def.flags, refSeat.flags);
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(def.pos[k] - refSeat.pos[k]) < 1e-4, `${v.id}[${idx}] pos[${k}]`);
    }

    const isPlayerValid = (refSeat.flags & (1 << 16)) === 0;
    assert.equal(def.player_valid, isPlayerValid);
    if (!isPlayerValid) {
      assert.equal(boardEval.hasAction({ vehicleId: v.id, seatIndex: idx }, "enter"), false);
      assert.equal(evaluateBoardingPose(boardEval, { vehicleId: v.id, seatIndex: idx }, { action: "enter" }), null);
      rideUncovered++;
      continue;
    }

    rideCovered++;
    const key = { vehicleId: v.id, seatIndex: idx };
    const wc = def.driver ? "unarmed" : "rifle";
    const idleSeat = seatEval.evaluate(key, { timeSec: 0, weaponClass: wc });
    assert.ok(idleSeat, `${v.id}[${idx}] missing seated idle`);
    const idleRootWorld = mulMat4(idleSeat.seatMat, idleSeat.nodeMatrices.subarray(0, 16));

    // Verify enter & optional enter_a endpoints land at seated idle
    for (const eAction of def.entrances) {
      const p0 = boardEval.evaluate(key, { action: eAction, weaponClass: wc, progress: 0 });
      const pMid = boardEval.evaluate(key, { action: eAction, weaponClass: wc, progress: 0.5 });
      const p1 = boardEval.evaluate(key, { action: eAction, weaponClass: wc, progress: 1 });
      assertValidPose(p0, `${v.id}[${idx}]:${eAction}@0`);
      assertValidPose(pMid, `${v.id}[${idx}]:${eAction}@0.5`);
      assertValidPose(p1, `${v.id}[${idx}]:${eAction}@1`);
      assert.equal(p0.finished, false);
      assert.equal(p1.finished, true);
      assert.ok(p1.durationSec >= 0.5, `${v.id}[${idx}]:${eAction} duration too short: ${p1.durationSec}`);
      assert.ok(p1.transition && p1.transition.kind === "enter", `${v.id}[${idx}]:${eAction} transition`);

      // Endpoint continuity: enter[last] matches seated idle[0]
      const endErr = matPosDist(p1.rootWorldMat, idleRootWorld);
      assert.ok(endErr < 0.12, `${v.id}[${idx}]:${eAction} end->idle drift ${endErr}m`);

      // Actual non-idle motion: start is outside seat and moves substantially toward seated idle
      const startDist = matPosDist(p0.rootWorldMat, idleRootWorld);
      assert.ok(startDist > 0.12, `${v.id}[${idx}]:${eAction} start too close to idle: ${startDist}m`);
      assert.ok(maxJointPosDiff(p0.nodeMatrices, p1.nodeMatrices, 21) > 0.25, `${v.id}[${idx}]:${eAction} static pose`);
      assert.ok(maxJointPosDiff(p0.nodeMatrices, pMid.nodeMatrices, 21) > 0.10, `${v.id}[${idx}]:${eAction} no mid motion`);
    }

    // Verify exit starts at seated idle and moves outward
    const ex0 = boardEval.evaluate(key, { action: "exit", weaponClass: wc, progress: 0 });
    const exMid = boardEval.evaluate(key, { action: "exit", weaponClass: wc, progress: 0.5 });
    const ex1 = boardEval.evaluate(key, { action: "exit", weaponClass: wc, progress: 1 });
    assertValidPose(ex0, `${v.id}[${idx}]:exit@0`);
    assertValidPose(exMid, `${v.id}[${idx}]:exit@0.5`);
    assertValidPose(ex1, `${v.id}[${idx}]:exit@1`);
    assert.ok(ex1.transition && ex1.transition.kind === "exit");
    const exStartErr = matPosDist(ex0.rootWorldMat, idleRootWorld);
    assert.ok(exStartErr < 0.03, `${v.id}[${idx}]:exit start->idle drift ${exStartErr}m`);
    const exEndDist = matPosDist(ex1.rootWorldMat, idleRootWorld);
    assert.ok(exEndDist > 0.12, `${v.id}[${idx}]:exit end too close to idle: ${exEndDist}m`);
    assert.ok(maxJointPosDiff(ex0.nodeMatrices, ex1.nodeMatrices, 21) > 0.25, `${v.id}[${idx}]:exit static pose`);

    // Verify ejection when authored
    if (def.supports_ejection) {
      const ej0 = boardEval.evaluate(key, { action: "ejection", weaponClass: wc, progress: 0 });
      const ej1 = boardEval.evaluate(key, { action: "ejection", weaponClass: wc, progress: 1 });
      assertValidPose(ej0, `${v.id}[${idx}]:ejection@0`);
      assertValidPose(ej1, `${v.id}[${idx}]:ejection@1`);
      assert.ok(ej1.transition && ej1.transition.kind === "ejection" && ej1.transition.victim_action);
      const ejStartErr = matPosDist(ej0.rootWorldMat, idleRootWorld);
      assert.ok(ejStartErr < 0.12, `${v.id}[${idx}]:ejection start->idle drift ${ejStartErr}m`);
      assert.ok(maxJointPosDiff(ej0.nodeMatrices, ej1.nodeMatrices, 21) > 0.20, `${v.id}[${idx}]:ejection static`);
    }

    // Verify algebraic equivalence of bakeSeatRotation on enter
    const pUnbaked = boardEval.evaluate(key, { action: "enter", progress: 0.4, bakeSeatRotation: false });
    const pBaked = boardEval.evaluate(key, { action: "enter", progress: 0.4, bakeSeatRotation: true });
    const tOnly = buildSeatModelMatrix(new Float32Array(16), null, def.pos, [0, 0, 0, 1]);
    for (const b of [0, 15, 20]) {
      const mA = mulMat4(pUnbaked.seatMat, pUnbaked.nodeMatrices.subarray(b * 16, b * 16 + 16));
      const mB = mulMat4(tOnly, pBaked.nodeMatrices.subarray(b * 16, b * 16 + 16));
      for (let k = 0; k < 16; k++) {
        assert.ok(Math.abs(mA[k] - mB[k]) < 1e-4, `${v.id}[${idx}] baked rotation mismatch [${k}]`);
      }
    }
  }

  // 2b. Boarding seats: hijack_take_seat, hijack_evict, plant_or_melee, and unsupported gaps
  for (let bIdx = 0; bIdx < bv.boarding_seats.length; bIdx++) {
    boardingTotal++;
    const bDef = bv.boarding_seats[bIdx];
    const bKey = { vehicleId: v.id, boardingSeatIndex: bIdx };
    if (!bDef.mode) {
      assert.equal(boardEval.evaluate(bKey, { action: "enter" }), null);
      boardingUncovered++;
      continue;
    }
    boardingCovered++;

    const e0 = boardEval.evaluate(bKey, { action: "enter", progress: 0 });
    const e1 = boardEval.evaluate(bKey, { action: "enter", progress: 1 });
    assertValidPose(e0, `${v.id}:board[${bIdx}](${bDef.label}):enter@0`);
    assertValidPose(e1, `${v.id}:board[${bIdx}](${bDef.label}):enter@1`);
    assert.ok(maxJointPosDiff(e0.nodeMatrices, e1.nodeMatrices, 21) > 0.25, `${bDef.label}:enter static`);

    if (bDef.boarding_kind === "hijack_take_seat" || bDef.boarding_kind === "hijack_evict") {
      const b0 = boardEval.evaluate(bKey, { action: "board", progress: 0 });
      const b1 = boardEval.evaluate(bKey, { action: "board", progress: 1 });
      assertValidPose(b0, `${v.id}:${bDef.label}:board@0`);
      assertValidPose(b1, `${v.id}:${bDef.label}:board@1`);
      assert.ok(b0.primaryKeyframe, `${bDef.label}:board missing primaryKeyframe`);
      assert.ok(
        b0.primaryKeyframe.frame > 0 && b0.primaryKeyframe.frame < b0.frames - 1,
        `${bDef.label}:board keyframe out of range`
      );

      // Marker continuity: boarding enter[last] -> board[0]
      const enterToBoardErr = matPosDist(e1.rootWorldMat, b0.rootWorldMat);
      assert.ok(
        enterToBoardErr < 0.11,
        `${v.id}:${bDef.label} enter[last]->board[0] drift ${enterToBoardErr}m`
      );

      // Keyframe timing check
      const kfTime = b0.primaryKeyframe.time_s;
      const beforeKf = boardEval.evaluate(bKey, { action: "board", timeSec: Math.max(0, kfTime - 0.05) });
      const atKf = boardEval.evaluate(bKey, { action: "board", timeSec: kfTime });
      assert.equal(beforeKf.primaryKeyframeReached, false, `${bDef.label}:board before kf`);
      assert.equal(beforeKf.engineKeyframeStatus, "after");
      assert.equal(atKf.primaryKeyframeReached, true, `${bDef.label}:board at kf`);
      assert.equal(atKf.engineKeyframeStatus, "before");
      assertValidPose(atKf, `${v.id}:${bDef.label}:board@kf`);

      // Target seat continuity check
      assert.ok(bDef.target_ride_seat_index != null, `${v.id}:${bDef.label} missing target ride seat`);
      const tgtIdle = seatEval.evaluate(
        { vehicleId: v.id, seatIndex: bDef.target_ride_seat_index },
        { timeSec: 0, weaponClass: "unarmed" }
      );
      assert.ok(tgtIdle, `${v.id}:${bDef.label} target idle missing`);
      const tgtRootWorld = mulMat4(tgtIdle.seatMat, tgtIdle.nodeMatrices.subarray(0, 16));
      const boardEndToTgt = matPosDist(b1.rootWorldMat, tgtRootWorld);

      if (bDef.boarding_kind === "hijack_take_seat") {
        takeSeatCount++;
        assert.equal(b1.transition.kind, "hijack_take_seat");
        assert.equal(b1.transition.skip_target_enter, true);
        assert.equal(b1.transition.evict_on_primary_keyframe, true);
        assert.ok(b1.transition.victim_transition_id, `${bDef.label} missing victim ejection link`);
        // Seamless hijack into driver seat!
        assert.ok(
          boardEndToTgt < 0.05,
          `${v.id}:${bDef.label} take-seat board[last]->target idle drift ${boardEndToTgt}m`
        );
      } else {
        evictCount++;
        assert.equal(b1.transition.kind, "hijack_evict");
        assert.equal(b1.transition.skip_target_enter, false);
        assert.equal(b1.transition.evict_on_primary_keyframe, true);
        assert.ok(b1.transition.victim_transition_id, `${bDef.label} missing victim ejection link`);
        // Evict-and-drop-off ends clear of target seat
        assert.ok(
          boardEndToTgt > 0.55,
          `${v.id}:${bDef.label} evict board[last] unexpectedly inside target seat: ${boardEndToTgt}m`
        );
      }
    } else if (bDef.boarding_kind === "plant_or_melee") {
      plantOrMeleeCount++;
      const bi0 = boardEval.evaluate(bKey, { action: "idle", timeSec: 0 });
      const biAcc = boardEval.evaluate(bKey, { action: "idle", timeSec: 0.25, accel: [-1, 0.5, 0], lookYaw: 0.4, lookPitch: 0.2 });
      const bx0 = boardEval.evaluate(bKey, { action: "exit", progress: 0 });
      const bx1 = boardEval.evaluate(bKey, { action: "exit", progress: 1 });
      const bm0 = boardEval.evaluate(bKey, { action: "melee", progress: 0 });
      const bm1 = boardEval.evaluate(bKey, { action: "melee", progress: 1 });
      const bg0 = boardEval.evaluate(bKey, { action: "throw_grenade", progress: 0 });
      const bg1 = boardEval.evaluate(bKey, { action: "throw_grenade", progress: 1 });

      for (const [tag, p] of [["idle", bi0], ["idleAcc", biAcc], ["exit0", bx0], ["exit1", bx1], ["melee0", bm0], ["melee1", bm1], ["gren0", bg0], ["gren1", bg1]]) {
        assertValidPose(p, `${v.id}:${bDef.label}:${tag}`);
      }
      // Seamless continuity enter[last] -> boarding idle[0] -> exit[0]
      assert.ok(matPosDist(e1.rootWorldMat, bi0.rootWorldMat) < 0.015, `${bDef.label} enter->idle drift`);
      assert.ok(matPosDist(bx0.rootWorldMat, bi0.rootWorldMat) < 0.015, `${bDef.label} exit0->idle drift`);
      assert.ok(matPosDist(bx1.rootWorldMat, bi0.rootWorldMat) > 0.30, `${bDef.label} exit did not move off hull`);
      // Keyframes & grenade marker present
      assert.ok(bm0.primaryKeyframe && bm0.primaryKeyframe.frame > 0, `${bDef.label}:melee keyframe`);
      assert.ok(bg0.primaryKeyframe && bg0.primaryKeyframe.frame > 0, `${bDef.label}:throw_grenade keyframe`);
      assert.ok(bDef.boarding_grenade_marker && bDef.boarding_grenade_marker.present, `${v.id}:${bDef.label} grenade marker`);
      assert.ok(bm1.activeEffects.length >= 1, `${bDef.label}:melee effect event`);
      assert.ok(bg1.activeEffects.length >= 1, `${bDef.label}:throw_grenade effect event`);
    }
  }
}

assert.equal(rideTotal, 59);
assert.equal(rideCovered, 48);
assert.equal(rideUncovered, 11);
assert.equal(boardingTotal, 75);
assert.equal(boardingCovered, 49);
assert.equal(boardingUncovered, 26);
assert.ok(takeSeatCount > 0 && evictCount > 0 && plantOrMeleeCount > 0);

// 3. Verify EVERY non-idle action clip across ALL 181 clips has real non-idle motion & valid keyframes
for (const [name, clip] of Object.entries(boarding.clips)) {
  assert.ok(clip.frames >= 1, `${name} frames`);
  assertAllFinite(clip.pelvis, `${name} pelvis`);
  assertAllFinite(clip.rotations, `${name} rotations`);
  const isOverlayOrIdle =
    clip.loop ||
    name.includes(":idle") ||
    name.includes(":look") ||
    name.includes(":acc_") ||
    name.includes(":aim_");
  if (!isOverlayOrIdle) {
    nonIdleClipsChecked++;
    assert.ok(clip.frames >= 7, `${name} too few frames: ${clip.frames}`);
    assert.ok(clip.durationSec >= 0.2, `${name} duration too short: ${clip.durationSec}`);
    assert.ok(
      clip.rootPathLength >= 0.10 || clip.maxBoneAngleRad >= 0.4,
      `${name} lacks non-idle motion: path=${clip.rootPathLength}, angle=${clip.maxBoneAngleRad}`
    );
  }
  if (clip.primaryKeyframe) {
    keyframeClipsChecked++;
    assert.ok(
      clip.primaryKeyframe.frame >= 0 && clip.primaryKeyframe.frame < clip.frames,
      `${name} invalid primaryKeyframe`
    );
  }
}
assert.ok(nonIdleClipsChecked >= 140, `expected >= 140 non-idle clips, got ${nonIdleClipsChecked}`);
assert.equal(keyframeClipsChecked, 29, "17 hijack board + 12 tank/wraith melee/grenade keyframe clips");

// 4. Verify bidirectional entrance selection (units.cpp::unit_get_best_seat_entrance_animation)
const bidirectionalModes = [
  ["ghost", 0],
  ["hornet", 0],
  ["mauler", 0],
  ["mauler", 3],
  ["mongoose", 0],
  ["scorpion", 0],
  ["wraith", 0],
  ["wraith", 1],
];
for (const [vid, seatIndex] of bidirectionalModes) {
  const key = { vehicleId: vid, seatIndex };
  const def = boardEval.getRideSeat(vid, seatIndex);
  assert.ok(def.entrances.includes("enter") && def.entrances.includes("enter_a"), `${vid}[${seatIndex}] bidirectional`);
  const leftActor = [def.pos[0], def.pos[1] + 2.0, def.pos[2]];
  const rightActor = [def.pos[0], def.pos[1] - 2.0, def.pos[2]];
  const bestLeft = boardEval.selectBestEntrance(key, leftActor);
  const bestRight = boardEval.selectBestEntrance(key, rightActor);
  assert.ok(bestLeft && bestRight);
  assert.notEqual(
    bestLeft.action,
    bestRight.action,
    `${vid}[${seatIndex}] left/right approaches must pick opposite enter/enter_a`
  );
  // Also verify enter_best via evaluate()
  const pAuto = boardEval.evaluate(key, { action: "enter_best", actorPosWorld: leftActor, progress: 0 });
  assert.equal(pAuto.action, bestLeft.action);
}

// 5. Verify entry marker cone / radius / relative velocity gating (units.cpp::unit_can_use_seat_entry_marker)
{
  const key = { vehicleId: "warthog", seatIndex: 0 };
  const def = boardEval.getRideSeat("warthog", 0);
  const m = def.entry_markers[0];
  // Standing just outside the marker along its forward vector, looking directly at the marker
  const camPos = [
    m.pos[0] + m.forward[0] * (def.entry_radius * 0.5),
    m.pos[1] + m.forward[1] * (def.entry_radius * 0.5),
    m.pos[2] + m.forward[2] * (def.entry_radius * 0.5),
  ];
  const aimAtMarker = [-m.forward[0], -m.forward[1], -m.forward[2]];
  const okRes = boardEval.testEntryMarkers(key, camPos, aimAtMarker, [0, 0, 0]);
  assert.equal(okRes.matched, true, "warthog driver entry marker should match inside cone & radius");

  const tooFar = boardEval.testEntryMarkers(
    key,
    [m.pos[0] + m.forward[0] * 10, m.pos[1] + m.forward[1] * 10, m.pos[2]],
    aimAtMarker,
    [0, 0, 0]
  );
  assert.equal(tooFar.matched, false, "out-of-radius actor must not match entry marker");

  const wrongAim = boardEval.testEntryMarkers(key, camPos, m.forward, [0, 0, 0]);
  assert.equal(wrongAim.matched, false, "looking away must not match entry marker");

  const tooFast = boardEval.testEntryMarkers(key, camPos, aimAtMarker, [def.max_relative_velocity + 5, 0, 0]);
  assert.equal(tooFast.matched, false, "exceeding max_relative_velocity must not match entry marker");
}

// 6. Verify turret exit_and_detach weapon-type resolution & mongoose_d:ejection movement data
for (const [vid, expectedClip] of [
  ["machinegun_turret", "turret_g:any:exit_and_detach"],
  ["plasma_cannon", "turret_g:any:pgt:exit_and_detach"],
]) {
  const p = boardEval.evaluate({ vehicleId: vid, seatIndex: 0 }, { action: "exit_and_detach", progress: 1 });
  assertValidPose(p, `${vid}:exit_and_detach`);
  assert.equal(p.clipName, expectedClip);
  assert.equal(p.transition.detaches_turret, true);
}
const mpDetach = boardEval.resolveAction({ vehicleId: "machinegun_turret", seatIndex: 0 }, { action: "exit_and_detach", weaponType: "mp" });
assert.equal(mpDetach.clipName, "turret_g:any:mp:exit_and_detach");

const mgEjectClip = boarding.clips["mongoose_d:ejection"];
assert.ok(mgEjectClip.movement && mgEjectClip.movement.deltas.length === mgEjectClip.frames);
assert.ok(Math.hypot(mgEjectClip.movement.total[0], mgEjectClip.movement.total[1]) > 0.4);

// 7. Verify passenger weapon-class-specific enter/exit clips (hornet_p_l, mongoose_p)
for (const [mode, wc, action, expected] of [
  ["hornet_p_l", "rifle", "enter", "hornet_p_l:rifle:enter"],
  ["hornet_p_l", "pistol", "enter", "hornet_p_l:pistol:enter"],
  ["hornet_p_l", "hammer", "enter", "hornet_p_l:hammer:enter"],
  ["hornet_p_l", "missile", "enter", "hornet_p_l:missile:enter"],
  ["hornet_p_l", "sword", "exit", "hornet_p_l:sword:exit"],
  ["mongoose_p", "flag", "enter", "mongoose_p:flag:enter"],
  ["mongoose_p", "missile", "ejection", "mongoose_p:missile:ejection"],
  ["mongoose_p", "sword", "enter", "mongoose_p:sword:enter"],
]) {
  const p = boardEval.evaluate(mode, { action, weaponClass: wc, progress: 0.5 });
  assertValidPose(p, `${mode}:${wc}:${action}`);
  assert.equal(p.clipName, expected);
}

// 8. Verify pill pose helper consistency against extracted clip root_pill_end
const whExitEnd = boardEval.evaluate({ vehicleId: "warthog", seatIndex: 0 }, { action: "exit", progress: 1 });
const localPill = computePillPoseFromRootMat(whExitEnd.rootLocalMat, boarding.bindRoot);
const refPill = boarding.clips["warthog_d:exit"].rootPillEnd;
for (let k = 0; k < 3; k++) {
  assert.ok(Math.abs(localPill.pos[k] - refPill.pos[k]) < 1e-4, `pill pos[${k}] mismatch`);
  assert.ok(Math.abs(localPill.forward[k] - refPill.forward[k]) < 1e-4, `pill fwd[${k}] mismatch`);
}
assert.ok(Math.abs(localPill.yaw - refPill.yaw) < 1e-4, "pill yaw mismatch");

console.log(
  `OK verify_boarding: ${rideCovered}/${rideTotal} ride seats + ${boardingCovered}/${boardingTotal} boarding seats ` +
  `(${takeSeatCount} hijack_take_seat, ${evictCount} hijack_evict, ${plantOrMeleeCount} plant_or_melee), ` +
  `${Object.keys(boarding.clips).length} H3A2 clips (${nonIdleClipsChecked} non-idle, ${keyframeClipsChecked} keyframe), ` +
  `${Object.keys(boarding.modes).length} modes verified`
);
