import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import HavokPhysics from "../web/assets/havok/HavokPhysics_es.js";
import { parseSpartanSkin, parseSpartanAnims } from "../web/src/packs.js";
import { SpartanAnimator, mat4FromPosQuat } from "../web/src/anim.js";
import { createMat4, fromPosYawPitchRoll, mul } from "../web/src/mat4.js";
import {
  LIMB_MOTOR_CAPABILITIES,
  LimbMotorController,
  precomputeRelaxationTargets,
} from "../web/src/limb_motors.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");
const METERS = 1 / 0.328;
const TORQUE_SCALE = METERS * METERS;
const STEP = 1 / 30;
const SUBSTEPS = 4;

const ok = (r) => {
  const c = Array.isArray(r) ? r[0] : r;
  if (c.value !== 0) throw new Error("Havok error " + c.value);
  return r[1];
};
const metric = (a) => [a[0] * METERS, a[1] * METERS, a[2] * METERS];
const worldUnits = (a) => [a[0] / METERS, a[1] / METERS, a[2] / METERS];
const metricMass = ([p, m, s, q]) => [metric(p), m, s.map((i) => i * METERS * METERS), q];
const matrix = (array, i) => array.subarray(i * 16, i * 16 + 16);

function readBuffer(filePath) {
  const b = fs.readFileSync(filePath);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function orientation(m) {
  const trace = m[0] + m[5] + m[10];
  const q = [0, 0, 0, 0];
  if (trace > 0) {
    const k = Math.sqrt(1 + trace) * 2;
    q[3] = k / 4;
    q[0] = (m[6] - m[9]) / k;
    q[1] = (m[8] - m[2]) / k;
    q[2] = (m[1] - m[4]) / k;
  } else {
    const i = m[0] > m[5] ? (m[0] > m[10] ? 0 : 2) : m[5] > m[10] ? 1 : 2;
    const j = (i + 1) % 3, k = (i + 2) % 3;
    const s = 2 * Math.sqrt(1 + m[5 * i] - m[5 * j] - m[5 * k]);
    q[i] = s / 4;
    q[j] = (m[4 * i + j] + m[4 * j + i]) / s;
    q[k] = (m[4 * i + k] + m[4 * k + i]) / s;
    q[3] = (m[4 * j + k] - m[4 * k + j]) / s;
  }
  const n = Math.hypot(...q);
  return q.map((v) => v / n);
}

function roundedHull(vertices, radius) {
  if (!radius) return vertices;
  const points = [];
  for (let x = -1; x <= 1; x++)
    for (let y = -1; y <= 1; y++)
      for (let z = -1; z <= 1; z++) {
        if (!x && !y && !z) continue;
        const scale = radius / Math.hypot(x, y, z);
        for (let j = 0; j < vertices.length; j += 3)
          points.push(vertices[j] + x * scale, vertices[j + 1] + y * scale, vertices[j + 2] + z * scale);
      }
  return points;
}

function transformPoint([p, [a, b, c, w]], [i, j, k]) {
  const u = 2 * (b * k - c * j), v = 2 * (c * i - a * k), t = 2 * (a * j - b * i);
  return [p[0] + i + w * u + b * t - c * v, p[1] + j + w * v + c * u - a * t, p[2] + k + w * t + a * v - b * u];
}

// Verify the same code the browser loads. A scratch build must not mask
// an omitted import or a stale binary.
async function loadLimbWasm() {
  const file=path.join(ROOT,"web","pkg","h3_sim.wasm");
  const {instance}=await WebAssembly.instantiate(fs.readFileSync(file));
  assert.equal(typeof instance.exports.sim_limb_motor_step,"function");
  return {wasm:instance.exports,path:path.relative(ROOT,file)};
}

const hp = await HavokPhysics({ wasmBinary: fs.readFileSync(path.join(ASSETS, "havok", "HavokPhysics.wasm")) });
const defs = JSON.parse(fs.readFileSync(path.join(ASSETS, "ragdoll.json"), "utf8"));
const skin = parseSpartanSkin(readBuffer(path.join(ASSETS, "spartan_skin.bin")));
const anim = new SpartanAnimator(
  skin,
  await parseSpartanAnims(
    readBuffer(path.join(ASSETS, "spartan_anims.bin")),
    JSON.parse(fs.readFileSync(path.join(ASSETS, "spartan_anims.json"), "utf8")),
  ),
);
const { wasm, path: wasmPath } = await loadLimbWasm();

// 1. Audit exact @babylonjs/havok 1.3.14 motor API capabilities & documented blockers.
{
  const world = ok(hp.HP_World_Create());
  const box = ok(hp.HP_Shape_CreateBox([0, 0, 0], [0, 0, 0, 1], [0.2, 0.2, 0.2]));
  const a = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(a, box));
  ok(hp.HP_Body_SetMotionType(a, hp.MotionType.STATIC));
  ok(hp.HP_World_AddBody(world, a, true));
  const b = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(b, box));
  ok(hp.HP_Body_SetMotionType(b, hp.MotionType.DYNAMIC));
  ok(hp.HP_Body_SetMassProperties(b, [[0, 0, 0], 1, [1, 1, 1], [0, 0, 0, 1]]));
  ok(hp.HP_World_AddBody(world, b, false));
  const c = ok(hp.HP_Constraint_Create());
  ok(hp.HP_Constraint_SetParentBody(c, a));
  ok(hp.HP_Constraint_SetChildBody(c, b));
  ok(hp.HP_Constraint_SetAnchorInParent(c, [0, 0, 0], [1, 0, 0], [0, 1, 0]));
  ok(hp.HP_Constraint_SetAnchorInChild(c, [0, 0, 0], [1, 0, 0], [0, 1, 0]));
  const ax = hp.ConstraintAxis, lm = hp.ConstraintAxisLimitMode;
  ok(hp.HP_Constraint_SetAxisMode(c, ax.ANGULAR_Z, lm.LIMITED));
  ok(hp.HP_Constraint_SetAxisMinLimit(c, ax.ANGULAR_Z, -1));
  ok(hp.HP_Constraint_SetAxisMaxLimit(c, ax.ANGULAR_Z, 1));
  assert.equal(hp.HP_Constraint_SetAxisMotorType(c, ax.ANGULAR_Z, hp.ConstraintMotorType.POSITION).value, 0);
  assert.equal(hp.HP_Constraint_SetAxisMotorStiffness(c, ax.ANGULAR_Z, 1.0).value, 0);
  assert.equal(hp.HP_Constraint_SetAxisMotorMaxForce(c, ax.ANGULAR_Z, 10).value, 0);
  assert.equal(hp.HP_Constraint_SetAxisMotorTarget(c, ax.ANGULAR_Z, 0.25).value, 0);
  // Documented missing capability 1a: POSITION motor damping returns E_INVALIDARG.
  assert.notEqual(hp.HP_Constraint_SetAxisMotorDamping(c, ax.ANGULAR_Z, 0.5).value, 0);
  // Documented missing capability 1b: SPRING_FORCE position target returns E_INVALIDARG.
  assert.equal(hp.HP_Constraint_SetAxisMotorType(c, ax.ANGULAR_Z, hp.ConstraintMotorType.SPRING_FORCE).value, 0);
  assert.notEqual(hp.HP_Constraint_SetAxisMotorPositionTarget(c, ax.ANGULAR_Z, 0.25).value, 0);
  ok(hp.HP_World_Release(world));
  assert.equal(LIMB_MOTOR_CAPABILITIES.missing.length, 3);
}

// 2. Verify compiled C++ WASM routines (force scaling, transition fraction, pose selection, relaxation ramp).
if (wasm) {
  assert(Math.abs(wasm.sim_limb_motor_force(5.0, 1.0, 1.0) - 5.0) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_force(5.0, 1.0, 0.5) - 3.0) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_force(5.0, 1.0, 0.0) - 1.0) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_force(1.5, 0.25, 0.0) - 0.25) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_transition_fraction(-1, 50) - 1.0) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_transition_fraction(100, 100) - 0.0) < 1e-6);
  assert(Math.abs(wasm.sim_limb_motor_transition_fraction(100, 138) - 1.0) < 1e-6);
  assert.equal(wasm.sim_limb_motor_best_pose(1, 0, 0, 0, 1, 0, 0, 0, 1, 0), 1);
  assert.equal(wasm.sim_limb_motor_best_pose(1, 0, 0, 0, 1, 0, 0, 0, 1, 1), 7);
  assert.equal(wasm.sim_limb_motor_best_pose(0, 0, -1, 0, 1, 0, 1, 0, 0, 0), 2);
  assert.equal(wasm.sim_limb_motor_best_pose(0, 0, 1, 0, 1, 0, -1, 0, 0, 0), 3);
}

// 3. Check the extracted target frames against the independent evaluator.
// Independent quaternion algebra comparison. Only the compiled code drives live poses.
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function qmul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatToBasis(q) {
  const [x, y, z, w] = q;
  const n = x * x + y * y + z * z + w * w;
  const s = n > 1e-4 ? 2 / n : 0;
  const ii = x * x * s, ij = x * y * s, ik = x * z * s;
  const jj = y * y * s, jk = y * z * s, kk = z * z * s;
  const wi = w * x * s, wj = w * y * s, wk = w * z * s;
  return [
    [1 - (jj + kk), ij + wk, ik - wj],
    [ij - wk, 1 - (ii + kk), jk + wi],
    [ik + wj, jk - wi, 1 - (ii + jj)],
  ];
}

function mat3Mul(A, B) {
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => A[r][0] * B[0][c] + A[r][1] * B[1][c] + A[r][2] * B[2][c]));
}

function frameCols(fwd, lft) {
  const fn = Math.hypot(fwd[0], fwd[1], fwd[2]) || 1;
  const f = [fwd[0] / fn, fwd[1] / fn, fwd[2] / fn];
  const u0 = [f[1] * lft[2] - f[2] * lft[1], f[2] * lft[0] - f[0] * lft[2], f[0] * lft[1] - f[1] * lft[0]];
  const un = Math.hypot(u0[0], u0[1], u0[2]) || 1;
  const u = [u0[0] / un, u0[1] / un, u0[2] / un];
  const l = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]];
  return [
    [f[0], l[0], u[0]],
    [f[1], l[1], u[1]],
    [f[2], l[2], u[2]],
  ];
}

function eulerXYZFromRowMajor(r) {
  const ay = Math.asin(clamp(r[2], -1, 1));
  const ax = Math.atan2(-r[5], r[8]);
  const az = Math.atan2(-r[1], r[0]);
  return [ax, ay, az];
}
function analyticTargets(jointDefs, relaxationData) {
  if (!relaxationData?.frames?.length || !relaxationData?.default_rotations?.length) return null;
  const result = [];
  for (let f = 0; f < relaxationData.frames.length; f++) {
    const perJoint = [];
    for (const j of jointDefs) {
      const nb = j.nodes[1];
      const defRot = relaxationData.default_rotations[nb];
      const nodeRot = relaxationData.frames[f][nb];
      if (j.kind === "hinge") {
        let ang;
        {
          const outQ = qmul([defRot[0], defRot[1], defRot[2], -defRot[3]], nodeRot);
          const [, leftCol] = quatToBasis(outQ);
          ang = -Math.atan2(leftCol[0], leftCol[1]);
        }
        perJoint.push([0, 0, ang]);
      } else {
        let euler;
        {
          const outQ = qmul([defRot[0], defRot[1], defRot[2], -defRot[3]], nodeRot);
          const [c0, c1, c2] = quatToBasis(outQ);
          const basis = [
            [c0[0], c1[0], c2[0]],
            [c0[1], c1[1], c2[1]],
            [c0[2], c1[2], c2[2]],
          ];
          const Tb = frameCols(j.frames[1][1], j.frames[1][2]);
          const TbT = [0, 1, 2].map((r) => [0, 1, 2].map((c) => Tb[c][r]));
          const R = mat3Mul(TbT, mat3Mul(basis, Tb));
          euler = eulerXYZFromRowMajor([R[0][0], R[0][1], R[0][2], R[1][0], R[1][1], R[1][2], R[2][0], R[2][1], R[2][2]]);
        }
        perJoint.push(euler);
      }
    }
    result.push(perJoint);
  }
  return result;
}

const relaxData=defs.relaxation_poses;
assert.equal(relaxData.frame_count,11);
if (relaxData && wasm) {
  const fromWasm = precomputeRelaxationTargets(defs.joints, relaxData, wasm);
  const fromJs = analyticTargets(defs.joints, relaxData);
  let maxDiff = 0;
  for (let f = 0; f < fromWasm.length; f++) {
    for (let j = 0; j < fromWasm[f].length; j++) {
      for (let a = 0; a < 3; a++) {
        maxDiff = Math.max(maxDiff, Math.abs(fromWasm[f][j][a] - fromJs[f][j][a]));
      }
    }
  }
  assert(maxDiff < 1e-5, `WASM vs JS keyframe mismatch: ${maxDiff}`);
}

function makeBoneShape(b) {
  let s;
  if (b.sphere) s = ok(hp.HP_Shape_CreateSphere(metric(b.sphere[0]), b.sphere[1] * METERS));
  else if (b.pill) s = ok(hp.HP_Shape_CreateCapsule(metric(b.pill[0]), metric(b.pill[1]), b.pill[2] * METERS));
  else {
    const v = roundedHull(b.vertices, b.radius);
    const p = hp._malloc(v.length * 4);
    try {
      hp.HEAPF32.set(v.map((x) => x * METERS), p >> 2);
      s = ok(hp.HP_Shape_CreateConvexHull(p, v.length / 3));
    } finally {
      hp._free(p);
    }
  }
  const mix = hp.MaterialCombine.GEOMETRIC_MEAN;
  ok(hp.HP_Shape_SetMaterial(s, [b.friction, b.friction, b.restitution, mix, mix]));
  return s;
}

function simulateDeath(name, { mode, initialVel, angularVel = [0, 0, 0], dropZ = 0.05, crouch = false, useWasm = wasm, relaxationPoses = null }) {
  const world = ok(hp.HP_World_Create());
  ok(hp.HP_World_SetIdealStepTime(world, STEP / SUBSTEPS));
  ok(hp.HP_World_SetGravity(world, [0, 0, -METERS * 4.1712594]));

  const floorShape = ok(hp.HP_Shape_CreateBox([0, 0, -1], [0, 0, 0, 1], [100, 100, 2]));
  const mix = hp.MaterialCombine.GEOMETRIC_MEAN;
  ok(hp.HP_Shape_SetMaterial(floorShape, [0.5, 0.5, 0.1, mix, mix]));
  const floor = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(floor, floorShape));
  ok(hp.HP_Body_SetMotionType(floor, hp.MotionType.STATIC));
  ok(hp.HP_World_AddBody(world, floor, true));

  const pose = anim.evaluateUnit(0, { alive: true, crouch: crouch ? 1 : 0 }, 0);
  const model = fromPosYawPitchRoll(createMat4(), 0, 0, dropZ, 0, 0, 0);
  const bones = [];
  const parts = [];
  const shapes = [];
  for (const d of defs.bodies) {
    const initial = mul(createMat4(), model, matrix(pose.nodeMatrices, d.node));
    const current = [[initial[12], initial[13], initial[14]], orientation(initial)];
    const sh = makeBoneShape(d);
    shapes.push(sh);
    const body = ok(hp.HP_Body_Create());
    ok(hp.HP_Body_SetShape(body, sh));
    ok(hp.HP_Body_SetMotionType(body, hp.MotionType.DYNAMIC));
    ok(hp.HP_Body_SetMassProperties(body, metricMass(d.inertia)));
    ok(hp.HP_Body_SetAngularDamping(body, d.angular));
    ok(hp.HP_Body_SetLinearDamping(body, d.linear));
    ok(hp.HP_Body_SetQTransform(body, [metric(current[0]), current[1]]));
    ok(hp.HP_Body_SetLinearVelocity(body, metric(initialVel)));
    ok(hp.HP_Body_SetAngularVelocity(body, angularVel));
    ok(hp.HP_World_AddBody(world, body, false));
    const part = { body, def: d, mat: createMat4() };
    bones[d.node] = part;
    parts.push(part);
  }

  const ax = hp.ConstraintAxis, lm = hp.ConstraintAxisLimitMode;
  const joints = defs.joints.map((j) => {
    const c = ok(hp.HP_Constraint_Create());
    ok(hp.HP_Constraint_SetParentBody(c, bones[j.nodes[0]].body));
    ok(hp.HP_Constraint_SetChildBody(c, bones[j.nodes[1]].body));
    ok(hp.HP_Constraint_SetAnchorInParent(c, metric(j.frames[0][0]), ...j.frames[0].slice(1)));
    ok(hp.HP_Constraint_SetAnchorInChild(c, metric(j.frames[1][0]), ...j.frames[1].slice(1)));
    ok(hp.HP_Constraint_SetCollisionsEnabled(c, 0));
    for (const l of [ax.LINEAR_X, ax.LINEAR_Y, ax.LINEAR_Z]) ok(hp.HP_Constraint_SetAxisMode(c, l, lm.LOCKED));
    [ax.ANGULAR_X, ax.ANGULAR_Y, ax.ANGULAR_Z].forEach((a, i) => {
      const [lo, hi] = j.limits[i];
      ok(hp.HP_Constraint_SetAxisMode(c, a, lo === hi ? lm.LOCKED : lm.LIMITED));
      if (lo !== hi) {
        ok(hp.HP_Constraint_SetAxisMinLimit(c, a, lo));
        ok(hp.HP_Constraint_SetAxisMaxLimit(c, a, hi));
        ok(hp.HP_Constraint_SetAxisFriction(c, a, j.friction * TORQUE_SCALE));
      }
    });
    ok(hp.HP_Constraint_SetEnabled(c, 1));
    return c;
  });

  const controller =
    mode === "none"
      ? null
      : new LimbMotorController({
          hp,
          wasm: useWasm,
          joints,
          definitions: defs.joints,
          pelvisBody: bones[0].body,
          relaxationPoses,
        });

  if (controller) {
    assert.equal(controller.entries.length, 19, "expected 19 motorized angular axes across 9 Spartan joints");
  }

  let maxStretch = 0, neckMax = 0, kneeMax = 0, peakSpeed = 0;
  let startScale = null, sawMidScale = false, reachedMinScale = false;
  let allSleepTick = -1, stayAsleepAfterSleep = true;
  const maxTicks = 300; // 10 seconds at 30 Hz

  for (let tick = 0; tick < maxTicks; tick++) {
    if (controller && mode !== "fixed_max") {
      const [pp] = ok(hp.HP_Body_GetQTransform(bones[0].body));
      const res = controller.step(tick, { airborneContact: worldUnits(pp)[2] > 0.55 });
      if (tick === 0) startScale = res.scale;
      if (res.scale > 0.05 && res.scale < 0.95) sawMidScale = true;
      if (res.scale === 0) reachedMinScale = true;
    }

    for (let s = 0; s < SUBSTEPS; s++) ok(hp.HP_World_Step(world, STEP / SUBSTEPS));

    for (const p of parts) {
      const [pos, quat] = ok(hp.HP_Body_GetQTransform(p.body));
      const lv = worldUnits(ok(hp.HP_Body_GetLinearVelocity(p.body)));
      const av = ok(hp.HP_Body_GetAngularVelocity(p.body));
      assert(pos.every(Number.isFinite) && quat.every(Number.isFinite), `${name}: non-finite pose`);
      assert(lv.every(Number.isFinite) && av.every(Number.isFinite), `${name}: non-finite velocity`);
      const sp = Math.hypot(...lv);
      if (sp > peakSpeed) peakSpeed = sp;
    }

    for (let ji = 0; ji < defs.joints.length; ji++) {
      const j = defs.joints[ji];
      const pa = ok(hp.HP_Body_GetQTransform(bones[j.nodes[0]].body));
      const pb = ok(hp.HP_Body_GetQTransform(bones[j.nodes[1]].body));
      const wa = transformPoint([worldUnits(pa[0]), pa[1]], j.frames[0][0]);
      const wb = transformPoint([worldUnits(pb[0]), pb[1]], j.frames[1][0]);
      const d = Math.hypot(wa[0] - wb[0], wa[1] - wb[1], wa[2] - wb[2]);
      if (d > maxStretch) maxStretch = d;
      if (ji === 0 && d > neckMax) neckMax = d;
      if ((ji === 7 || ji === 8) && d > kneeMax) kneeMax = d;
    }

    const sleeping = parts.filter(
      (p) => ok(hp.HP_Body_GetActivationState(p.body)).value === hp.ActivationState.INACTIVE.value,
    ).length;
    if (sleeping === parts.length && allSleepTick < 0) allSleepTick = tick;
    else if (allSleepTick >= 0 && sleeping !== parts.length) stayAsleepAfterSleep = false;
  }

  const finalSleep = parts.filter(
    (p) => ok(hp.HP_Body_GetActivationState(p.body)).value === hp.ActivationState.INACTIVE.value,
  ).length;
  const endLin = worldUnits(ok(hp.HP_Body_GetLinearVelocity(bones[0].body)));
  const endAng = ok(hp.HP_Body_GetAngularVelocity(bones[0].body));
  const endSpeed = Math.hypot(...endLin);
  const endAngVel = Math.hypot(...endAng);

  // Verify final Havok motor maxForce readback equals min_force * TORQUE_SCALE.
  let minForceVerified = true;
  if (controller && mode !== "fixed_max") {
    for (const e of controller.entries) {
      const got = ok(hp.HP_Constraint_GetAxisMotorMaxForce(e.constraint, e.axis));
      if (Math.abs(got - e.motor.min_force * TORQUE_SCALE) > 1e-3) minForceVerified = false;
    }
  }

  for (const c of joints) {
    ok(hp.HP_Constraint_SetEnabled(c, 0));
    ok(hp.HP_Constraint_Release(c));
  }
  for (const p of parts) {
    ok(hp.HP_World_RemoveBody(world, p.body));
    ok(hp.HP_Body_Release(p.body));
  }
  for (const sh of shapes) ok(hp.HP_Shape_Release(sh));
  ok(hp.HP_World_RemoveBody(world, floor));
  ok(hp.HP_Body_Release(floor));
  ok(hp.HP_Shape_Release(floorShape));
  ok(hp.HP_World_Release(world));

  return {
    name,
    mode,
    startScale,
    sawMidScale,
    reachedMinScale,
    minForceVerified,
    maxStretch: +maxStretch.toFixed(4),
    neckMax: +neckMax.toFixed(4),
    kneeMax: +kneeMax.toFixed(4),
    peakSpeed: +peakSpeed.toFixed(2),
    sleepSec: allSleepTick >= 0 ? +(allSleepTick / 30).toFixed(2) : -1,
    stayAsleepAfterSleep,
    finalSleep,
    endSpeed: +endSpeed.toFixed(4),
    endAngVel: +endAngVel.toFixed(4),
  };
}

// 4. Run full numerical suite across ordinary death, crouch death, knockback, and high drop.
const scenarios = [
  { name: "ordinary_standing", initialVel: [1.5, 0, 0.5], dropZ: 0.05 },
  { name: "crouch_death", initialVel: [0.8, 0.3, 0.2], dropZ: 0.05, crouch: true },
  { name: "melee_knockback", initialVel: [4.5, 1.0, 2.0], angularVel: [1.0, 4.0, 2.0], dropZ: 0.35 },
  { name: "airborne_drop", initialVel: [1.2, -0.5, 0.0], dropZ: 1.8 },
];

const report = [];
for (const sc of scenarios) {
  const base = simulateDeath(sc.name, { ...sc, mode: "none" });
  const scaled = simulateDeath(sc.name, { ...sc, mode: "scaled" });
  report.push(base, scaled);

  // Verify start phase, relaxation phase, stability, no neck/knee stretch, duration, and natural sleep.
  assert.equal(scaled.startScale, 1, `${sc.name}: start phase must activate at scale=1.0`);
  assert(scaled.sawMidScale, `${sc.name}: relaxation phase must ramp linearly through (0,1)`);
  assert(scaled.reachedMinScale, `${sc.name}: relaxation must reach scale=0.0 (min_force)`);
  assert(scaled.minForceVerified, `${sc.name}: settled Havok motor maxForce must equal min_force*METERS^2`);
  assert(scaled.maxStretch < 0.015, `${sc.name}: excessive joint stretch ${scaled.maxStretch}`);
  assert(scaled.neckMax < 0.008, `${sc.name}: neck stretch ${scaled.neckMax}`);
  assert(scaled.kneeMax < 0.012, `${sc.name}: knee stretch ${scaled.kneeMax}`);
  assert(scaled.sleepSec > 0 && scaled.sleepSec < 7.0, `${sc.name}: sleep duration ${scaled.sleepSec}s`);
  assert(scaled.stayAsleepAfterSleep, `${sc.name}: body woke after sleeping`);
  assert.equal(scaled.finalSleep, 10, `${sc.name}: all 10 bodies must sleep naturally`);
  assert(scaled.endSpeed < 0.01 && scaled.endAngVel < 0.02, `${sc.name}: residual motion ${scaled.endSpeed}/${scaled.endAngVel}`);

  if (relaxData) {
    const withPoses = simulateDeath(sc.name + "_poses", { ...sc, mode: "scaled", relaxationPoses: relaxData });
    report.push(withPoses);
    assert.equal(withPoses.startScale, 1);
    assert(withPoses.sawMidScale && withPoses.reachedMinScale && withPoses.minForceVerified);
    assert(withPoses.maxStretch < 0.015 && withPoses.neckMax < 0.008 && withPoses.kneeMax < 0.012);
    assert(withPoses.sleepSec > 0 && withPoses.sleepSec < 7.0 && withPoses.finalSleep === 10 && withPoses.stayAsleepAfterSleep);
  }
}

// 5. Verify relaxation scaling settles faster than unscaled fixed-max-force motors.
const fixedMax = simulateDeath("ordinary_fixed_max", { ...scenarios[0], mode: "fixed_max" });
const ordinaryScaled = report.find((r) => r.name === "ordinary_standing" && r.mode === "scaled");
assert(
  ordinaryScaled.sleepSec < fixedMax.sleepSec,
  `expected relaxation decay (${ordinaryScaled.sleepSec}s) to settle faster than fixed max_force (${fixedMax.sleepSec}s)`,
);

// No second controller is allowed if an outdated WASM module gets served.
assert.throws(() => new LimbMotorController({hp, wasm:null, joints:[], definitions:[]}), /sim_limb_motor_step/);
assert.throws(() => precomputeRelaxationTargets(defs.joints, relaxData, null), /sim_limb_motor_keyframe/);

console.log("verify_limb_motors.mjs PASSED", {
  wasmSource: wasmPath,
  relaxationPosesTested: Boolean(relaxData),
  fixedMaxSleepSec: fixedMax.sleepSec,
  scenarios: report,
});
