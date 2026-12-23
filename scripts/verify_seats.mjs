import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  assert.ok(Math.abs(l0 - 1) < 1e-3 && Math.abs(l1 - 1) < 1e-3 && Math.abs(l2 - 1) < 1e-3,
    `${msg} non-unit basis: ${l0}, ${l1}, ${l2}`);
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

function assertUnitQuat(q, msg) {
  assert.equal(q.length, 4, `${msg} len`);
  assertAllFinite(q, msg);
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  assert.ok(Math.abs(len - 1) < 1e-3, `${msg} unit norm: ${len}`);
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

const skin = parseSpartanSkin(readArrayBuffer(path.join(assetsDir, "spartan_skin.bin")));
const vehicles = JSON.parse(readFileSync(path.join(assetsDir, "vehicles.json"), "utf8"));
const seatsMeta = JSON.parse(readFileSync(path.join(assetsDir, "seats.json"), "utf8"));
const seatsBin = readArrayBuffer(path.join(assetsDir, "seats.bin"));
const spartanMeta = JSON.parse(readFileSync(path.join(assetsDir, "spartan_anims.json"), "utf8"));

// 1. Existing H3A2 parser compatibility
const rawPack = await parseSpartanAnims(seatsBin, seatsMeta);
assert.equal(rawPack.magic, "H3A2");
assert.equal(rawPack.boneCount, 21);
assert.equal(rawPack.clipCount, Object.keys(seatsMeta.clips).length);

const seats = await parseSeats(seatsBin, seatsMeta);
assert.equal(seats.boneCount, skin.boneCount);
assert.equal(seats.bones.length, 21);
assert.equal(seats.parents.length, 21);
for (let b = 0; b < 21; b++) {
  assert.equal(seats.parents[b], skin.parents[b], `bone ${b} parent mismatch`);
  if (b === 0) assert.equal(seats.parents[b], -1);
  else assert.ok(seats.parents[b] >= 0 && seats.parents[b] < b, `bone ${b} topological order`);
}

// 2. Verify bind bone lengths from skin
const bindLengths = new Float32Array(21);
for (let b = 1; b < 21; b++) {
  bindLengths[b] = Math.hypot(skin.bindPos[b * 3], skin.bindPos[b * 3 + 1], skin.bindPos[b * 3 + 2]);
}

// 3. Cross-check all 23 vehicles and 59 seats in vehicles.json
const evaluator = new SeatPoseEvaluator(skin, seats, spartanMeta.weapon_markers);
let totalSeats = 0;
let coveredSeats = 0;
let playerValidSeats = 0;
let uncoveredSeats = 0;
const coveredLabels = new Set();
const uncoveredLabels = new Set();

for (const v of vehicles.classes) {
  const sv = seats.vehicles[v.id];
  assert.ok(sv, `missing vehicle ${v.id} in seats.json`);
  assert.equal(sv.seats.length, v.seats.length, `${v.id} seat count`);

  for (let idx = 0; idx < v.seats.length; idx++) {
    totalSeats++;
    const refSeat = v.seats[idx];
    const def = evaluator.getSeatDefinition({ vehicleId: v.id, seatIndex: idx });
    assert.ok(def, `missing seat def ${v.id}[${idx}]`);
    assert.equal(def.label, refSeat.label, `${v.id}[${idx}] label`);
    if (def.driver && refSeat.component > 0) {
      assert.equal(def.component, 0, `${v.id}[${idx}] hull driver marker component`);
    } else {
      assert.equal(def.component, refSeat.component, `${v.id}[${idx}] component`);
    }
    assert.equal(def.driver, refSeat.driver, `${v.id}[${idx}] driver`);
    assert.equal(def.gunner, refSeat.gunner, `${v.id}[${idx}] gunner`);
    assert.equal(def.flags, refSeat.flags, `${v.id}[${idx}] flags`);
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(def.pos[k] - refSeat.pos[k]) < 1e-4, `${v.id}[${idx}] pos[${k}]`);
    }
    assertUnitQuat(def.quat, `${v.id}[${idx}] quat`);
    assertUnitQuat(def.local_quat, `${v.id}[${idx}] local_quat`);
    assertUnitQuat(def.node_local_quat, `${v.id}[${idx}] node_local_quat`);

    const isPlayerValid = (refSeat.flags & (1 << 16)) === 0;
    assert.equal(def.player_valid, isPlayerValid, `${v.id}[${idx}] player_valid`);
    if (isPlayerValid) playerValidSeats++;

    const hasPose = evaluator.hasSeatPose({ vehicleId: v.id, seatIndex: idx });
    if (!isPlayerValid) {
      assert.equal(hasPose, false, `AI-only seat ${v.id}[${idx}] (${def.label}) should not invent pose`);
      assert.equal(evaluator.evaluate({ vehicleId: v.id, seatIndex: idx }), null);
      uncoveredSeats++;
      uncoveredLabels.add(def.label);
      continue;
    }

    assert.equal(hasPose, true, `player-valid seat ${v.id}[${idx}] (${def.label}) missing pose`);
    coveredSeats++;
    coveredLabels.add(def.label);

    for (const t of [0, 0.45, 2.5]) {
      const pose = evaluator.evaluate(
        { vehicleId: v.id, seatIndex: idx },
        {
          timeSec: t,
          weaponClass: def.driver ? "unarmed" : "rifle",
          weaponName: "assault_rifle",
          aimYaw: 0.4,
          aimPitch: 0.25,
          lookYaw: -0.3,
          lookPitch: 0.15,
          accel: [0.5, -0.5, 0.25],
          fireTimeSec: 0.05,
        }
      );
      assert.ok(pose, `evaluate returned null for ${v.id}[${idx}]`);
      assertAllFinite(pose.nodeMatrices, `${v.id}[${idx}] nodeMatrices`);
      assertAllFinite(pose.boneMatrices, `${v.id}[${idx}] boneMatrices`);
      assertAllFinite(pose.seatMat, `${v.id}[${idx}] seatMat`);
      assertAllFinite(pose.rWeaponMat, `${v.id}[${idx}] rWeaponMat`);
      assertAllFinite(pose.lHandMat, `${v.id}[${idx}] lHandMat`);
      assertAllFinite(pose.pelvisOffset, `${v.id}[${idx}] pelvisOffset`);
      assertOrthonormalMat4(pose.seatMat, 0, `${v.id}[${idx}] seatMat`);
      for (let b = 0; b < 21; b++) {
        assertOrthonormalMat4(pose.nodeMatrices, b * 16, `${v.id}[${idx}] bone ${b}`);
        const p = skin.parents[b];
        if (p >= 0 && b !== 19 && b !== 20) {
          const dx = pose.nodeMatrices[b * 16 + 12] - pose.nodeMatrices[p * 16 + 12];
          const dy = pose.nodeMatrices[b * 16 + 13] - pose.nodeMatrices[p * 16 + 13];
          const dz = pose.nodeMatrices[b * 16 + 14] - pose.nodeMatrices[p * 16 + 14];
          const dist = Math.hypot(dx, dy, dz);
          assert.ok(Math.abs(dist - bindLengths[b]) < 1e-3,
            `${v.id}[${idx}] bone ${b} length drift ${dist} vs ${bindLengths[b]}`);
        }
      }
    }

    // 4. Verify algebraic equivalence: TR(pos, quat) * nodeMatrices === T(pos) * nodeMatrices(bakeSeatRotation=true)
    const poseSeat = evaluator.evaluate({ vehicleId: v.id, seatIndex: idx }, { timeSec: 0.2, bakeSeatRotation: false });
    const poseBaked = evaluator.evaluate({ vehicleId: v.id, seatIndex: idx }, { timeSec: 0.2, bakeSeatRotation: true });
    const tOnly = buildSeatModelMatrix(new Float32Array(16), null, def.pos, [0, 0, 0, 1]);
    for (const b of [0, 15, 20]) {
      const mA = mulMat4(poseSeat.seatMat, poseSeat.nodeMatrices.subarray(b * 16, b * 16 + 16));
      const mB = mulMat4(tOnly, poseBaked.nodeMatrices.subarray(b * 16, b * 16 + 16));
      for (let k = 0; k < 16; k++) {
        assert.ok(Math.abs(mA[k] - mB[k]) < 1e-4, `${v.id}[${idx}] bone ${b} baked rotation mismatch [${k}]`);
      }
    }
  }
}

assert.equal(totalSeats, 59);
assert.equal(playerValidSeats, 48);
assert.equal(coveredSeats, 48);
assert.equal(uncoveredSeats, 11);
assert.equal(coveredLabels.size, 23);
assert.equal(uncoveredLabels.size, 7);
assert.equal(seats.coverage.total_seats, 59);
assert.equal(seats.coverage.covered_seats, 48);

// 5. Verify label-only lookup & directional layer effects (aim, look, accel, passenger weapon classes)
const pAimCenter = evaluator.evaluate("warthog_p", { weaponClass: "rifle", aimYaw: 0, aimPitch: 0 });
const pAimLeft = evaluator.evaluate("warthog_p", { weaponClass: "rifle", aimYaw: 1.0, aimPitch: 0 });
assert.equal(pAimLeft.layers.aim, "warthog_p:rifle:aim_still_up");
assert.ok(pAimLeft.nodeMatrices[20 * 16 + 13] > pAimCenter.nodeMatrices[20 * 16 + 13] + 0.05,
  "warthog_p aimYaw > 0 moves r_hand left (+Y)");

const pSteerRight = evaluator.evaluate("warthog_d", { weaponClass: "unarmed", aimYaw: -0.78, aimPitch: 0 });
const pSteerLeft = evaluator.evaluate("warthog_d", { weaponClass: "unarmed", aimYaw: 0.78, aimPitch: 0 });
assert.equal(pSteerLeft.layers.aim, "warthog_d:unarmed:aim_still_up");
assert.ok(pSteerLeft.nodeMatrices[20 * 16 + 14] > pSteerRight.nodeMatrices[20 * 16 + 14] + 0.05,
  "warthog_d steering aim turns hands");

const pLookMid = evaluator.evaluate("scorpion_d", { lookYaw: 0, lookPitch: 0 });
const pLookUp = evaluator.evaluate("scorpion_d", { lookYaw: 0, lookPitch: 0.78 });
assert.equal(pLookUp.layers.look, "scorpion_d:any:look");
assert.notDeepEqual(
  Array.from(pLookMid.nodeMatrices.subarray(15 * 16, 15 * 16 + 12)),
  Array.from(pLookUp.nodeMatrices.subarray(15 * 16, 15 * 16 + 12)),
  "scorpion_d lookPitch rotates head"
);

const pAccNeutral = evaluator.evaluate("warthog_d", { accel: [0, 0, 0] });
const pAccBrake = evaluator.evaluate("warthog_d", { accel: [-1, 0, 0] });
assert.equal(pAccBrake.layers.acc[0], "warthog_d:acc_front_back");
assert.ok(pAccBrake.nodeMatrices[15 * 16 + 12] > pAccNeutral.nodeMatrices[15 * 16 + 12] + 0.05,
  "warthog_d accel[-1] leans head forward (+X)");

for (const wc of ["rifle", "pistol", "sword", "hammer", "missile", "support", "ball", "flag"]) {
  const pw = evaluator.evaluate("warthog_p", { weaponClass: wc });
  assert.ok(pw && pw.layers.idle, `warthog_p supports weaponClass=${wc}`);
}

console.log(
  `OK verify_seats: ${coveredSeats}/${totalSeats} seats covered (${coveredLabels.size}/30 labels, ` +
  `${uncoveredSeats} AI-only bit16 uncovered), ${Object.keys(seats.clips).length} H3A2 clips verified`
);
