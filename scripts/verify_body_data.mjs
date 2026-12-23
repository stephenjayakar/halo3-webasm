import assert from "node:assert/strict";
import fs from "node:fs";
import HavokPhysics from "../web/assets/havok/HavokPhysics_es.js";
import { loadSim, frame, json, bytes, buffer } from "./wasm_test.mjs";
import { parseSpartanSkin, parseSpartanAnims } from "../web/src/packs.js";
import { SpartanAnimator } from "../web/src/anim.js";
import { PhysicsHost } from "../web/src/havok.js";

const METERS = 1 / 0.328;
const metric = (a) => [a[0] * METERS, a[1] * METERS, a[2] * METERS];
const ok = (r) => {
  const c = Array.isArray(r) ? r[0] : r;
  if (c.value !== 0) throw new Error("Havok error " + c.value);
  return r[1];
};
const quatToMat3 = ([x, y, z, w]) => [
  [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
  [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
  [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
];
const mat3Mul = (A, B) =>
  [0, 1, 2].map((r) => [0, 1, 2].map((c) => A[r][0] * B[0][c] + A[r][1] * B[1][c] + A[r][2] * B[2][c]));
const mat3MulVec = (A, v) => [0, 1, 2].map((r) => A[r][0] * v[0] + A[r][1] * v[1] + A[r][2] * v[2]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a) => {
  const n = norm(a);
  return [a[0] / n, a[1] / n, a[2] / n];
};

const defs = json("ragdoll.json");
const manifest = json("models_manifest.json").models;
const wasmBinary = fs.readFileSync(new URL("../web/assets/havok/HavokPhysics.wasm", import.meta.url));
const hp = await HavokPhysics({ wasmBinary });

const bodyByNode = new Map(defs.bodies.map((b) => [b.node, b]));

// 1. Verify every ragdoll joint's actual Havok 6-DOF angular limit stops & anatomical direction
const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
const bindWorldR = [];
for (let i = 0; i < skin.parents.length; i++) {
  const q = skin.bindQuat.subarray(4 * i, 4 * i + 4);
  const local = quatToMat3([q[0], q[1], q[2], q[3]]);
  const p = skin.parents[i];
  bindWorldR[i] = p < 0 ? local : mat3Mul(bindWorldR[p], local);
}

function measureJointLimit(joint, axisIndex, sign) {
  const world = ok(hp.HP_World_Create());
  ok(hp.HP_World_SetGravity(world, [0, 0, 0]));
  const s = ok(hp.HP_Shape_CreateSphere([0, 0, 0], 0.05));
  const a = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(a, s));
  ok(hp.HP_Body_SetMotionType(a, hp.MotionType.STATIC));
  ok(hp.HP_Body_SetQTransform(a, [[0, 0, 0], [0, 0, 0, 1]]));
  ok(hp.HP_World_AddBody(world, a, true));

  const b = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(b, s));
  ok(hp.HP_Body_SetMotionType(b, hp.MotionType.DYNAMIC));
  ok(hp.HP_Body_SetMassProperties(b, [[0, 0, 0], 1, [0.05, 0.05, 0.05], [0, 0, 0, 1]]));
  // Start body B so its constraint frame aligns with body A's constraint frame (bind pose).
  const [fa, fb] = joint.frames;
  const xa = normalize(fa[1]), ya = normalize(fa[2]), za = normalize(cross(xa, ya));
  const xb = normalize(fb[1]), yb = normalize(fb[2]), zb = normalize(cross(xb, yb));
  const Ra = [
    [xa[0], ya[0], za[0]],
    [xa[1], ya[1], za[1]],
    [xa[2], ya[2], za[2]],
  ];
  const RbT = [xb, yb, zb];
  const R0 = mat3Mul(Ra, RbT);
  const trace = R0[0][0] + R0[1][1] + R0[2][2];
  let q0;
  if (trace > 0) {
    const k = Math.sqrt(1 + trace) * 2;
    q0 = [(R0[2][1] - R0[1][2]) / k, (R0[0][2] - R0[2][0]) / k, (R0[1][0] - R0[0][1]) / k, k / 4];
  } else {
    const i = R0[0][0] > R0[1][1] ? (R0[0][0] > R0[2][2] ? 0 : 2) : R0[1][1] > R0[2][2] ? 1 : 2;
    const j = (i + 1) % 3, k = (i + 2) % 3;
    const sc = 2 * Math.sqrt(1 + R0[i][i] - R0[j][j] - R0[k][k]);
    q0 = [0, 0, 0, 0];
    q0[i] = sc / 4;
    q0[j] = (R0[i][j] + R0[j][i]) / sc;
    q0[k] = (R0[i][k] + R0[k][i]) / sc;
    q0[3] = (R0[k][j] - R0[j][k]) / sc;
  }
  const qn = Math.hypot(...q0);
  q0 = q0.map((v) => v / qn);
  ok(hp.HP_Body_SetQTransform(b, [metric(fa[0]), q0]));
  ok(hp.HP_World_AddBody(world, b, false));

  const c = ok(hp.HP_Constraint_Create());
  ok(hp.HP_Constraint_SetParentBody(c, a));
  ok(hp.HP_Constraint_SetChildBody(c, b));
  ok(hp.HP_Constraint_SetAnchorInParent(c, metric(fa[0]), fa[1], fa[2]));
  ok(hp.HP_Constraint_SetAnchorInChild(c, metric(fb[0]), fb[1], fb[2]));
  ok(hp.HP_Constraint_SetCollisionsEnabled(c, 0));
  const M = hp.ConstraintAxisLimitMode, A = hp.ConstraintAxis;
  for (const ax of [A.LINEAR_X, A.LINEAR_Y, A.LINEAR_Z]) {
    ok(hp.HP_Constraint_SetAxisMode(c, ax, M.LOCKED));
  }
  [A.ANGULAR_X, A.ANGULAR_Y, A.ANGULAR_Z].forEach((ax, i) => {
    const [lo, hi] = joint.limits[i];
    const active = i === axisIndex && lo !== hi;
    ok(hp.HP_Constraint_SetAxisMode(c, ax, active ? M.LIMITED : M.LOCKED));
    if (active) {
      ok(hp.HP_Constraint_SetAxisMinLimit(c, ax, lo));
      ok(hp.HP_Constraint_SetAxisMaxLimit(c, ax, hi));
    }
  });
  ok(hp.HP_Constraint_SetEnabled(c, 1));

  const driveAxis = [xa, ya, za][axisIndex];
  const omega = driveAxis.map((v) => v * sign * 4.0);
  for (let step = 0; step < 120; step++) {
    ok(hp.HP_Body_SetAngularVelocity(b, omega));
    ok(hp.HP_World_Step(world, 1 / 60));
  }
  const [, qFinal] = ok(hp.HP_Body_GetQTransform(b));
  const Rf = quatToMat3(qFinal);
  // Frame B in Frame A = Ra^T * Rf * Rb
  const Rb = [
    [xb[0], yb[0], zb[0]],
    [xb[1], yb[1], zb[1]],
    [xb[2], yb[2], zb[2]],
  ];
  const RaT = [xa, ya, za];
  const Rrel = mat3Mul(RaT, mat3Mul(Rf, Rb));
  let angle;
  if (axisIndex === 0) angle = Math.atan2(Rrel[2][1], Rrel[1][1]);
  else if (axisIndex === 1) angle = Math.atan2(Rrel[0][2], Rrel[0][0]);
  else angle = Math.atan2(Rrel[1][0], Rrel[0][0]);
  ok(hp.HP_World_Release(world));
  return angle;
}

for (const j of defs.joints) {
  for (let axisIndex = 0; axisIndex < 3; axisIndex++) {
    const [lo, hi] = j.limits[axisIndex];
    if (lo === hi) continue;
    const reachedPos = measureJointLimit(j, axisIndex, +1);
    const reachedNeg = measureJointLimit(j, axisIndex, -1);
    assert(
      Math.abs(reachedPos - hi) < 0.03,
      `joint ${j.nodes} axis ${axisIndex} +stop ${reachedPos.toFixed(3)} != ${hi.toFixed(3)}`,
    );
    assert(
      Math.abs(reachedNeg - lo) < 0.03,
      `joint ${j.nodes} axis ${axisIndex} -stop ${reachedNeg.toFixed(3)} != ${lo.toFixed(3)}`,
    );
  }
  // Anatomical sanity checks in Spartan world bind frame (X=forward, Y=left, Z=up):
  // - Knees (2->5, 1->4): negative flexion bends calf backward (-X), not forward (+X)
  // - Elbows (16->18, 14->17): negative flexion bends forearm upward (+Z)
  // - Right thigh/arm (0->2, 0->16): Z limit [-60,0] abducts outward (-Y)
  // - Left thigh/arm (0->1, 0->14): Z limit [0,+60] abducts outward (+Y)
  const [na, nb] = j.nodes;
  const fa = j.frames[0];
  const xa = normalize(fa[1]), ya = normalize(fa[2]), za = normalize(cross(xa, ya));
  const Ra = [
    [xa[0], ya[0], za[0]],
    [xa[1], ya[1], za[1]],
    [xa[2], ya[2], za[2]],
  ];
  const Wa = mat3Mul(bindWorldR[na], Ra);
  const worldZ = [Wa[0][2], Wa[1][2], Wa[2][2]];
  const boneZero = mat3MulVec(bindWorldR[nb], [1, 0, 0]);
  const rotAround = (u, ang) => {
    const c = Math.cos(ang), s = Math.sin(ang);
    const d = u[0] * boneZero[0] + u[1] * boneZero[1] + u[2] * boneZero[2];
    const cr = cross(u, boneZero);
    return [0, 1, 2].map((k) => boneZero[k] * c + cr[k] * s + u[k] * d * (1 - c));
  };
  if (nb === 4 || nb === 5) {
    const flexed = rotAround(worldZ, j.limits[2][0]);
    assert(flexed[0] < -0.7, `knee ${nb} flexed forward instead of backward: ${flexed}`);
  } else if (nb === 17 || nb === 18) {
    const flexed = rotAround(worldZ, j.limits[2][0]);
    assert(flexed[2] > 0.2, `elbow ${nb} failed to flex upward: ${flexed}`);
  } else if (nb === 2 || nb === 16) {
    const abducted = rotAround(worldZ, j.limits[2][0]);
    assert(abducted[1] < -0.6, `right limb ${nb} failed to abduct outward (-Y): ${abducted}`);
  } else if (nb === 1 || nb === 14) {
    const abducted = rotAround(worldZ, j.limits[2][1]);
    assert(abducted[1] > 0.6, `left limb ${nb} failed to abduct outward (+Y): ${abducted}`);
  }
}

// 2. Verify PhysicsHost loads processed masses, damping, and pickup contact materials accurately
const sim = await loadSim();
const anim = new SpartanAnimator(skin, await parseSpartanAnims(buffer("spartan_anims.bin"), json("spartan_anims.json")));
const poses = [anim.evaluateUnit(0, { alive: true }, 0)];
const host = await PhysicsHost.init(sim, skin, defs, { wasmBinary });

const { u, f } = frame(sim);
f[u + 8] = 0;
host.update(1, poses);
const chain = host.chains.get(0);
assert(chain && chain.parts.length === 10);
let hostTotalMass = 0;
for (const d of defs.bodies) {
  const part = chain.bones[d.node];
  const [com, mass, moments] = ok(host.hp.HP_Body_GetMassProperties(part.body));
  const [dynamicFriction,staticFriction,restitution,frictionMix,bounceMix]=ok(host.hp.HP_Shape_GetMaterial(host.shapes[d.node]));
  for (const mu of [dynamicFriction,staticFriction]) assert(Math.abs(mu-d.friction)<1e-4, "bone friction "+d.node);
  assert(Math.abs(restitution-d.restitution)<1e-4,"bone restitution "+d.node);
  for(const mix of [frictionMix,bounceMix]) assert.equal(mix.value,host.hp.MaterialCombine.GEOMETRIC_MEAN.value);
  hostTotalMass += mass;
  assert(Math.abs(mass - d.inertia[1]) < 1e-3, `node ${d.node} mass ${mass} != ${d.inertia[1]}`);
  assert(Math.abs(com[0] / METERS - d.inertia[0][0]) < 1e-4);
  for (let k = 0; k < 3; k++) {
    assert(Math.abs(moments[k] / (METERS * METERS) - d.inertia[2][k]) < 1e-4);
  }
}
assert(Math.abs(hostTotalMass - 200.0) < 1e-2, `ragdoll total mass ${hostTotalMass}`);
assert(Math.abs(bodyByNode.get(18).inertia[1] - 3.7989) < 0.01, "forearm mass");
assert(Math.abs(bodyByNode.get(5).inertia[1] - 16.5047) < 0.01, "calf mass");
assert(Math.abs(bodyByNode.get(0).inertia[1] - 49.9829) < 0.01, "pelvis mass");
assert(Math.abs(bodyByNode.get(0).radius - 0.0164) < 1e-5, "pelvis convex radius");

// Verify key loose-item processed properties in ragdoll.json
const getItem = (name) => defs.pickups[manifest[name].mesh];
assert(Math.abs(getItem("energy_blade").inertia[1] - 0.1) < 1e-4, "energy_blade min mass 0.1");
assert(Math.abs(getItem("energy_blade").shapes[0].restitution - 0.7) < 1e-4, "energy_blade restitution 0.7");
assert(Math.abs(getItem("powerdrain_equipment").shapes[0].friction - 0.95) < 1e-4);
assert(Math.abs(getItem("powerdrain_equipment").shapes[0].restitution - 0.8) < 1e-4);
assert(Math.abs(getItem("assault_rifle").angular - 0.05) < 1e-4, "assault_rifle default angular damping 0.05");
assert(Math.abs(getItem("sniper_rifle").inertia[0][0] - (0.06586 + 0.0557)) < 0.002, "sniper_rifle COM offset + node bind");
assert(Math.abs(getItem("plasma_grenade").inertia[0][0] - 0.01) < 1e-4, "plasma_grenade COM offset");
assert(Math.abs(getItem("powerdrain_equipment").shapes[0].sphere[0][2] - 0.09) < 0.005, "powerdrain model-space sphere Z");

// Report the values read back from the Havok instance.
const ragShapeMat = ok(host.hp.HP_Shape_GetMaterial(host.shapes[0]));
function contactCheck(h,s,level) {
  const hp=h.hp;
  const coverage=new Set();
  let faces=0;
  for(const {part,body} of h.surfaces) {
    const shape=ok(hp.HP_Body_GetShape(body));
    const n=s.sim_surface_vertices(part);
    const count=s.sim_surface_group_count();
    if (count>1) assert.equal(ok(hp.HP_Shape_GetNumChildren(shape)),count);
    const rows=new Float32Array(s.memory.buffer,s.sim_surface_groups(),4*count);
    let total=0;
    for(let i=0;i<count;i++) {
      const leaf=count===1?shape:ok(hp.HP_Shape_GetChildShape(shape,i));
      const [dynamic,stat,bounce,m1,m2]=ok(hp.HP_Shape_GetMaterial(leaf));
      const [start,size,friction,restitution]=rows.subarray(4*i,4*i+4);
      assert.equal(start,total);
      total+=size;
      assert.equal(dynamic,friction);
      assert.equal(stat,friction);
      assert.equal(bounce,restitution);
      assert.equal(m1.value,hp.MaterialCombine.GEOMETRIC_MEAN.value);
      assert.equal(m2.value,hp.MaterialCombine.GEOMETRIC_MEAN.value);
      coverage.add(friction.toFixed(2)+"/"+bounce.toFixed(2));
    }
    assert.equal(total,n);
    faces+=total/3;
  }
  s.sim_surface_vertices(-2);
  const table=json("contacts.json").maps[level];
  assert.deepEqual([...coverage].sort(),table.pairs.map(([f,r])=>f.toFixed(2)+"/"+r.toFixed(2)).sort());
  // H3C1 main mesh plus every placed instance including static scenery.
  assert.equal(faces,level==="guardian"?112643:71982);
  console.log(level,faces,"Havok triangles",coverage.size,"contact pairs");
  return [...coverage];
}
const surfMat=contactCheck(host,sim,"guardian");
const valley=await loadSim("valhalla",0);
const other=await PhysicsHost.init(valley,skin,{...defs,vehicles:json("vehicles.json").classes},{wasmBinary});
try{contactCheck(other,valley,"valhalla");}finally{other.dispose();}
console.log("verify_body_data.mjs PASSED:", {
  ragdollBodies: defs.bodies.length,
  ragdollTotalMass: Number(hostTotalMass.toFixed(3)),
  ragdollJointsVerified: defs.joints.length,
  pickupsVerified: Object.keys(defs.pickups).length,
  runtimeMaterials: {
    ragdollBoneMaterialInHost: ragShapeMat.slice(0, 3),
    ragdollBoneMaterialExported: [defs.bodies[0].friction, defs.bodies[0].restitution],
    staticSurfaceMaterialsInHost: surfMat,
  },
});

host.reset();
host.dispose();
