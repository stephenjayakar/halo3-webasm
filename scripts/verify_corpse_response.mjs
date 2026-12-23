// End-to-end verification of Halo 3 postmortem corpse interactions against
// compiled @source WASM routines, actual @babylonjs/havok 1.3.14, actual
// Spartan ragdoll.json (10 bodies, 9 joints), and actual sandbox_data.json tags.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import HavokPhysics from "../node_modules/@babylonjs/havok/lib/esm/HavokPhysics_es.js";
import {
  METERS,
  CORPSE_CMD_WHOLE_BODY,
  CORPSE_CMD_CROUCH_POINT,
  CORPSE_FLAG_WAKE_BODIES,
  CORPSE_FLAG_RESET_AIRBORNE,
  CORPSE_FLAG_APPLY_LINEAR,
  CORPSE_FLAG_APPLY_ANGULAR,
  CORPSE_FLAG_WOKE_RELAXATION,
  AIRBORNE_RESET_TICKS,
  corpseHasActiveBody,
  applyCorpseCommands,
  sampleCorpseSnapshot,
} from "../web/src/corpse_response.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STEP = 1 / 30;
const SUBSTEPS = 4;
const GRAVITY = 4.1712594; // crates/h3-sim/src/sandbox.rs

const ok = (r) => {
  const c = Array.isArray(r) ? r[0] : r;
  if (c.value !== 0) throw new Error("Havok call failed: " + c.value);
  return r[1];
};
const metric = (a) => [a[0] * METERS, a[1] * METERS, a[2] * METERS];
const worldUnits = (a) => [a[0] / METERS, a[1] / METERS, a[2] / METERS];
const metricMass = ([p, m, s, q]) => [metric(p), m, s.map((i) => i * METERS * METERS), q];

function roundedHull(vertices, radius) {
  if (!radius) return vertices;
  const pts = [];
  for (let x = -1; x <= 1; x++) {
    for (let y = -1; y <= 1; y++) {
      for (let z = -1; z <= 1; z++) {
        if (!x && !y && !z) continue;
        const s = radius / Math.hypot(x, y, z);
        for (let j = 0; j < vertices.length; j += 3) {
          pts.push(vertices[j] + x * s, vertices[j + 1] + y * s, vertices[j + 2] + z * s);
        }
      }
    }
  }
  return pts;
}

function boneShape(hp, b) {
  if (b.sphere) return ok(hp.HP_Shape_CreateSphere(metric(b.sphere[0]), b.sphere[1] * METERS));
  if (b.pill) return ok(hp.HP_Shape_CreateCapsule(metric(b.pill[0]), metric(b.pill[1]), b.pill[2] * METERS));
  const v = roundedHull(b.vertices, b.radius);
  const ptr = hp._malloc(v.length * 4);
  try {
    hp.HEAPF32.set(v.map((x) => x * METERS), ptr >> 2);
    return ok(hp.HP_Shape_CreateConvexHull(ptr, v.length / 3));
  } finally {
    hp._free(ptr);
  }
}

async function loadSimWasm() {
  const candidates = [
    path.join(ROOT, "web/pkg/h3_sim.wasm"),
    path.join(ROOT, "work/corpse_response/corpse_response.wasm"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(file));
    if (typeof instance.exports.sim_corpse_damage_impulse === "function") {
      return { wasm: instance.exports, source: path.relative(ROOT, file) };
    }
  }
  throw new Error("No WASM binary exporting sim_corpse_damage_impulse found.");
}

// Exact layer masks from source/physics/havok_collision_filter.cpp::havok_initialize_collision_filter:
// Layer 1 (environment): collides with dynamic + layer 11 + layer 14
// Layer 11 (living biped): collides with layer 1, NOT layer 13 or 14
// Layer 14 (dead biped): collides ONLY with layers 1, 10, 16
const FILTER_ENV = [1 << 1, (~0) >>> 0];
const FILTER_LIVING_BIPED = [1 << 11, ((1 << 1) | (1 << 5) | (1 << 10) | (1 << 11) | (1 << 16)) >>> 0];
const FILTER_DEAD_BIPED = [1 << 14, ((1 << 1) | (1 << 10) | (1 << 16)) >>> 0];

function createRagdoll(hp, world, rag, xOff, yOff = 0, team = 1) {
  const bones = [];
  const parts = [];
  const mix = hp.MaterialCombine.GEOMETRIC_MEAN;
  for (const d of rag.bodies) {
    const shape = boneShape(hp, d);
    ok(hp.HP_Shape_SetFilterInfo(shape, FILTER_DEAD_BIPED));
    ok(hp.HP_Shape_SetMaterial(shape, [d.friction, d.friction, d.restitution, mix, mix]));
    const body = ok(hp.HP_Body_Create());
    ok(hp.HP_Body_SetShape(body, shape));
    ok(hp.HP_Body_SetMotionType(body, hp.MotionType.DYNAMIC));
    ok(hp.HP_Body_SetMassProperties(body, metricMass(d.inertia)));
    ok(hp.HP_Body_SetAngularDamping(body, d.angular));
    ok(hp.HP_Body_SetLinearDamping(body, d.linear));
    const current = [[xOff, yOff, 0.45], [0, 0, 0, 1]];
    ok(hp.HP_Body_SetQTransform(body, [metric(current[0]), current[1]]));
    ok(hp.HP_World_AddBody(world, body, false));
    const part = {
      node: d.node,
      body,
      inertia: d.inertia,
      capsule: d.pill,
      radius: d.pill?.[2] ?? Math.cbrt((3 * d.volume) / (4 * Math.PI)),
      current,
      previous: current,
    };
    bones[d.node] = part;
    parts.push(part);
  }
  const joints = rag.joints.map((j) => {
    const c = ok(hp.HP_Constraint_Create());
    const [a, b] = j.nodes.map((n) => bones[n].body);
    ok(hp.HP_Constraint_SetParentBody(c, a));
    ok(hp.HP_Constraint_SetChildBody(c, b));
    ok(hp.HP_Constraint_SetAnchorInParent(c, metric(j.frames[0][0]), ...j.frames[0].slice(1)));
    ok(hp.HP_Constraint_SetAnchorInChild(c, metric(j.frames[1][0]), ...j.frames[1].slice(1)));
    ok(hp.HP_Constraint_SetCollisionsEnabled(c, 0));
    const mode = hp.ConstraintAxisLimitMode;
    const ax = hp.ConstraintAxis;
    for (const l of [ax.LINEAR_X, ax.LINEAR_Y, ax.LINEAR_Z]) {
      ok(hp.HP_Constraint_SetAxisMode(c, l, mode.LOCKED));
    }
    [ax.ANGULAR_X, ax.ANGULAR_Y, ax.ANGULAR_Z].forEach((an, i) => {
      const [lo, hi] = j.limits[i];
      ok(hp.HP_Constraint_SetAxisMode(c, an, lo === hi ? mode.LOCKED : mode.LIMITED));
      if (lo !== hi) {
        ok(hp.HP_Constraint_SetAxisMinLimit(c, an, lo));
        ok(hp.HP_Constraint_SetAxisMaxLimit(c, an, hi));
        ok(hp.HP_Constraint_SetAxisFriction(c, an, j.friction * METERS * METERS));
      }
    });
    ok(hp.HP_Constraint_SetEnabled(c, 1));
    return c;
  });
  return {
    bones,
    parts,
    joints,
    team,
    contacts: [1],
    contactState: new Float32Array([0, 0, 1, 9, 9, 9, 0, 1]),
    limbMotors: { groundTicks: 127, airborneTicks: 0, relaxationState: 2, lastMotionTime: -1 },
  };
}

function advanceChain(hp, chain) {
  for (const p of chain.parts) {
    p.previous = p.current;
    const [pos, q] = ok(hp.HP_Body_GetQTransform(p.body));
    p.current = [worldUnits(pos), q];
  }
}

function stepWorld(hp, world, chains, ticks) {
  for (let t = 0; t < ticks; t++) {
    for (let s = 0; s < SUBSTEPS; s++) {
      ok(hp.HP_World_Step(world, STEP / SUBSTEPS));
    }
    for (const ch of chains) advanceChain(hp, ch);
  }
}

function activeBodies(hp, chain) {
  const activeVal = hp.ActivationState.ACTIVE.value;
  return chain.parts.filter((p) => ok(hp.HP_Body_GetActivationState(p.body)).value === activeVal).length;
}

function pelvisPos(hp, chain) {
  return worldUnits(ok(hp.HP_Body_GetQTransform(chain.bones[0].body))[0]);
}

function packDamageCmd(wasm, corpseId, snap, accel, bipedScale, flags, dir, tick, seed) {
  const ptr = wasm.sim_corpse_damage_impulse(
    accel,
    bipedScale,
    flags,
    dir[0], dir[1], dir[2],
    snap.pelvisVel[0], snap.pelvisVel[1], snap.pelvisVel[2],
    snap.relaxationState,
    snap.anyActive ? 1 : 0,
    snap.rigidBodyCount,
    tick,
    seed >>> 0,
  );
  const o = new Float32Array(wasm.memory.buffer, ptr, 16);
  const applied = o[0] !== 0;
  let cmdFlags = 0;
  if (o[1] !== 0) cmdFlags |= CORPSE_FLAG_WAKE_BODIES;
  if (o[2] !== 0) cmdFlags |= CORPSE_FLAG_RESET_AIRBORNE;
  if (o[6] !== 0) cmdFlags |= CORPSE_FLAG_APPLY_LINEAR;
  if (o[7] !== 0) cmdFlags |= CORPSE_FLAG_APPLY_ANGULAR;
  if ((o[3] | 0) === 1) cmdFlags |= CORPSE_FLAG_WOKE_RELAXATION;
  return {
    applied,
    woke: o[1] !== 0,
    forceAirborne: o[2] !== 0,
    newRelaxationState: o[3] | 0,
    resetAirborneTicks: o[4] | 0,
    applyAllBodies: o[5] !== 0,
    linear: [o[8], o[9], o[10]],
    angular: [o[11], o[12], o[13]],
    activatedCount: o[14] | 0,
    cmd: applied
      ? new Float32Array([
          corpseId, CORPSE_CMD_WHOLE_BODY,
          o[8], o[9], o[10],
          o[11], o[12], o[13],
          0, 0, 0,
          cmdFlags,
        ])
      : new Float32Array(0),
  };
}

async function main() {
  const { wasm, source } = await loadSimWasm();
  const sandbox = JSON.parse(fs.readFileSync(path.join(ROOT, "web/assets/sandbox_data.json"), "utf8"));
  const rag = JSON.parse(fs.readFileSync(path.join(ROOT, "web/assets/ragdoll.json"), "utf8"));
  const wasmBinary = fs.readFileSync(path.join(ROOT, "node_modules/@babylonjs/havok/lib/esm/HavokPhysics.wasm"));
  const hp = await HavokPhysics({ wasmBinary });

  const bipedScale = sandbox.biped["acceleration scale"];
  const standingH = sandbox.biped.physics["height standing"];
  const crouchingH = sandbox.biped.physics["height crouching"];
  const bipedRadius = sandbox.biped.physics.radius;
  const tagAccel = (tagPath) => sandbox.tags[tagPath]["instantaneous acceleration"];
  const tagFlags = (tagPath) => sandbox.tags[tagPath].flags ?? 0;
  const tagRadius = (tagPath) => sandbox.tags[tagPath].radius;

  console.log(`Loaded WASM (${source}) + @babylonjs/havok 1.3.14 + ragdoll (${rag.bodies.length} bodies, ${rag.joints.length} joints)`);
  console.log(`Tag biped acceleration_scale=${bipedScale.toFixed(4)}, standing=${standingH}, crouching=${crouchingH}`);

  const world = ok(hp.HP_World_Create());
  ok(hp.HP_World_SetGravity(world, [0, 0, -METERS * GRAVITY]));
  ok(hp.HP_World_SetIdealStepTime(world, STEP / SUBSTEPS));
  const floorShape = ok(hp.HP_Shape_CreateBox([0, 0, -0.5], [0, 0, 0, 1], [400, 400, 1]));
  ok(hp.HP_Shape_SetFilterInfo(floorShape, FILTER_ENV));
  const floor = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetShape(floor, floorShape));
  ok(hp.HP_Body_SetMotionType(floor, hp.MotionType.STATIC));
  ok(hp.HP_World_AddBody(world, floor, true));

  // Spawn 6 independent corpses well separated on the floor and let all 6 sleep completely.
  const cWalk = createRagdoll(hp, world, rag, 0, 0);
  const cLegacySniper = createRagdoll(hp, world, rag, 10, 0);
  const cSniper = createRagdoll(hp, world, rag, 20, 0);
  const cMelee = createRagdoll(hp, world, rag, 30, 0);
  const cBlast = createRagdoll(hp, world, rag, 40, 0);
  const cCrouch = createRagdoll(hp, world, rag, 50, 0);
  const allChains = [cWalk, cLegacySniper, cSniper, cMelee, cBlast, cCrouch];

  stepWorld(hp, world, allChains, 300); // 10 seconds to settle completely
  for (const ch of allChains) {
    assert.equal(activeBodies(hp, ch), 0, "expected settled corpse to be INACTIVE before test");
  }
  console.log("All 6 Spartan ragdolls settled to INACTIVE (0/10 active bodies).");

  // ---------------------------------------------------------------------------
  // Test 1: Non-interaction — walking through a sleeping corpse (layer 11 vs 14)
  // ---------------------------------------------------------------------------
  const pWalk0 = pelvisPos(hp, cWalk);
  const walkerShape = ok(
    hp.HP_Shape_CreateCapsule(metric([0, 0, bipedRadius]), metric([0, 0, standingH - bipedRadius]), bipedRadius * METERS),
  );
  ok(hp.HP_Shape_SetFilterInfo(walkerShape, FILTER_LIVING_BIPED));
  const walker = ok(hp.HP_Body_Create());
  ok(hp.HP_Body_SetMotionType(walker, hp.MotionType.KINEMATIC));
  ok(hp.HP_Body_SetShape(walker, walkerShape));
  ok(hp.HP_Body_SetQTransform(walker, [metric([pWalk0[0] - 1.0, pWalk0[1], 0]), [0, 0, 0, 1]]));
  ok(hp.HP_World_AddBody(world, walker, false));
  for (let t = 0; t < 30; t++) {
    for (let s = 1; s <= SUBSTEPS; s++) {
      const x = pWalk0[0] - 1.0 + ((t + s / SUBSTEPS) / 30) * 2.0;
      ok(hp.HP_Body_SetTargetQTransform(walker, [metric([x, pWalk0[1], 0]), [0, 0, 0, 1]]));
      ok(hp.HP_World_Step(world, STEP / SUBSTEPS));
    }
    advanceChain(hp, cWalk);
  }
  const pWalk1 = pelvisPos(hp, cWalk);
  const walkDisp = Math.hypot(pWalk1[0] - pWalk0[0], pWalk1[1] - pWalk0[1], pWalk1[2] - pWalk0[2]);
  assert.equal(activeBodies(hp, cWalk), 0, "walking through corpse must NOT wake it");
  assert(walkDisp < 1e-5, `walking shoved corpse by ${walkDisp}`);
  console.log(`PASS [1] Walk-through non-interaction: disp=${walkDisp.toFixed(6)} wu, active=0/10`);

  // ---------------------------------------------------------------------------
  // Test 2: Non-interaction — sub-threshold bullets (<= 0.3 biped threshold)
  // ---------------------------------------------------------------------------
  const subThresholdTags = [
    "objects\\weapons\\rifle\\assault_rifle\\damage_effects\\assault_rifle_bullet.damage_effect",
    "objects\\weapons\\rifle\\battle_rifle\\damage_effects\\battle_rifle_bullet.damage_effect",
    "objects\\weapons\\rifle\\shotgun\\damage_effects\\shotgun_bullet.damage_effect",
    "objects\\weapons\\rifle\\smg\\damage_effects\\smg_bullet.damage_effect",
    "objects\\weapons\\pistol\\needler\\damage_effects\\needler_shard_impact.damage_effect",
    "objects\\weapons\\support_high\\spartan_laser\\damage_effects\\spartan_laser_beam.damage_effect",
  ];
  const snapWalk = sampleCorpseSnapshot(hp, cWalk, 1);
  for (const tag of subThresholdTags) {
    const r = packDamageCmd(wasm, 1, snapWalk, tagAccel(tag), bipedScale, tagFlags(tag), [1, 0, 0], 400, 11);
    assert.equal(r.applied, false, `${tag} must stay below 0.3 biped threshold`);
    assert.equal(r.woke, false, `${tag} must not wake corpse`);
  }
  assert.equal(activeBodies(hp, cWalk), 0);
  console.log(`PASS [2] Sub-threshold bullets (${subThresholdTags.length} tags <= 0.3): applied=false, active=0/10`);

  // ---------------------------------------------------------------------------
  // Test 3: Postmortem direct sniper hit on sleeping forearm (legacy vs Halo 3)
  // ---------------------------------------------------------------------------
  const sniperTag = "objects\\weapons\\rifle\\sniper_rifle\\damage_effects\\sniper_rifle_bullet.damage_effect";
  const sniperAccel = tagAccel(sniperTag); // 0.5 -> 0.6 wu/s
  // Legacy single-bone forearm impulse (reproduces bug in current havok.js):
  const pLeg0 = pelvisPos(hp, cLegacySniper);
  const arm = cLegacySniper.bones[18];
  const armPos = worldUnits(ok(hp.HP_Body_GetQTransform(arm.body))[0]);
  const armM = arm.inertia[1] * METERS;
  ok(hp.HP_Body_ApplyImpulse(arm.body, metric(armPos), [sniperAccel * bipedScale * armM, 0, 0]));

  // Halo 3 compiled path (damage_handle_acceleration -> biped_accelerate -> activate all 10 bodies):
  const pSnip0 = pelvisPos(hp, cSniper);
  const snapSnip = sampleCorpseSnapshot(hp, cSniper, 3);
  const snipRes = packDamageCmd(wasm, 3, snapSnip, sniperAccel, bipedScale, tagFlags(sniperTag), [1, 0, 0], 410, 42);
  assert.equal(snipRes.applied, true);
  assert.equal(snipRes.woke, true);
  assert.equal(snipRes.activatedCount, 10);
  assert.equal(snipRes.resetAirborneTicks, AIRBORNE_RESET_TICKS);
  assert.equal(snipRes.newRelaxationState, 1);
  applyCorpseCommands(hp, new Map([[3, cSniper]]), snipRes.cmd, 410);
  assert.equal(activeBodies(hp, cSniper), 10, "all 10 bodies must wake on sniper hit");
  assert.equal(cSniper.limbMotors.airborneTicks, AIRBORNE_RESET_TICKS);
  assert.equal(cSniper.limbMotors.relaxationState, 1);
  assert.equal(cSniper.contactState[4], 0);

  stepWorld(hp, world, [cLegacySniper, cSniper], 30);
  const pLeg1 = pelvisPos(hp, cLegacySniper);
  const pSnip1 = pelvisPos(hp, cSniper);
  const legDisp = Math.hypot(pLeg1[0] - pLeg0[0], pLeg1[1] - pLeg0[1], pLeg1[2] - pLeg0[2]);
  const snipDisp = Math.hypot(pSnip1[0] - pSnip0[0], pSnip1[1] - pSnip0[1], pSnip1[2] - pSnip0[2]);
  assert(snipDisp > 0.05, `expected sniper hit to move corpse > 0.05 wu, got ${snipDisp}`);
  assert(snipDisp > legDisp * 5, `expected whole-body biped_accelerate (${snipDisp}) >> single-bone (${legDisp})`);
  console.log(
    `PASS [3] Direct Sniper (0.5*1.2=0.6): legacy forearm disp=${legDisp.toFixed(4)} wu (active=${activeBodies(hp, cLegacySniper)}/10) vs Halo3 disp=${snipDisp.toFixed(4)} wu (woke 10/10)`,
  );

  // ---------------------------------------------------------------------------
  // Test 4: Postmortem melee via 5x5 ray fan (AR strike_melee & Sword dash_melee)
  // ---------------------------------------------------------------------------
  const pMelee0 = pelvisPos(hp, cMelee);
  const snapMelee = sampleCorpseSnapshot(hp, cMelee, 4);
  const arParams = sandbox.weapons.assault_rifle["melee damage parameters"];
  const [arAngH, arAngV] = arParams["damage pyramid angles"];
  const arDepth = arParams["damage pyramid depth"];
  const strikeTag = arParams["1st hit melee damage"];
  // Standing player looking down at sleeping corpse 0.25 wu in front:
  const cam = [pMelee0[0] - 0.25, pMelee0[1], standingH - 0.105];
  const rawAim = [pMelee0[0] - cam[0], 0, pMelee0[2] - cam[2]];
  const aimLen = Math.hypot(...rawAim);
  const aim = rawAim.map((x) => x / aimLen);
  const meleePtr = wasm.sim_corpse_melee_fan_sphere(
    cam[0], cam[1], cam[2],
    aim[0], aim[1], aim[2],
    arAngH, arAngV, arDepth,
    0, 4, 1,
    pMelee0[0], pMelee0[1], pMelee0[2], 0.15,
  );
  const mf = new Float32Array(wasm.memory.buffer, meleePtr, 12);
  assert.equal(mf[0], 1, "5x5 melee fan must hit corpse within AR pyramid");
  assert.equal(mf[5], 25, "5x5 melee fan must test all 25 rays");
  assert.equal(mf[3] | 0, 4);
  // Out-of-range melee (2.0 wu away > 0.6 wu depth) must miss:
  const missPtr = wasm.sim_corpse_melee_fan_sphere(
    pMelee0[0] - 2.0, pMelee0[1], cam[2],
    1, 0, 0,
    arAngH, arAngV, arDepth,
    0, 4, 1,
    pMelee0[0], pMelee0[1], pMelee0[2], 0.15,
  );
  assert.equal(new Float32Array(wasm.memory.buffer, missPtr, 12)[0], 0, "out-of-range melee must miss");

  // Apply melee strike_melee (0.75 * 1.2 = 0.90) along steep downward aim vector:
  const meleeRes = packDamageCmd(wasm, 4, snapMelee, tagAccel(strikeTag), bipedScale, tagFlags(strikeTag), aim, 450, 77);
  assert.equal(meleeRes.applied, true);
  assert.equal(meleeRes.woke, true);
  applyCorpseCommands(hp, new Map([[4, cMelee]]), meleeRes.cmd, 450);
  assert.equal(activeBodies(hp, cMelee), 10, "melee must wake all 10 bodies");
  stepWorld(hp, world, [cMelee], 30);
  const pMelee1 = pelvisPos(hp, cMelee);
  const meleeDisp = Math.hypot(pMelee1[0] - pMelee0[0], pMelee1[1] - pMelee0[1], pMelee1[2] - pMelee0[2]);
  assert(meleeDisp > 0.03, `expected downward AR melee to displace corpse > 0.03 wu, got ${meleeDisp}`);

  // Also test Energy Sword dash_melee (1.5 * 1.2 = 1.80) along horizontal crouched strike:
  const swordParams = sandbox.weapons.energy_blade["melee damage parameters"];
  const swordTag = swordParams["1st hit melee damage"];
  const pSword0 = pelvisPos(hp, cMelee);
  const snapSword = sampleCorpseSnapshot(hp, cMelee, 4);
  const swordAim = [1, 0, 0];
  const swordRes = packDamageCmd(wasm, 4, snapSword, tagAccel(swordTag), bipedScale, tagFlags(swordTag), swordAim, 480, 78);
  assert.equal(swordRes.applied, true);
  applyCorpseCommands(hp, new Map([[4, cMelee]]), swordRes.cmd, 480);
  stepWorld(hp, world, [cMelee], 30);
  const pSword1 = pelvisPos(hp, cMelee);
  const swordDisp = Math.hypot(pSword1[0] - pSword0[0], pSword1[1] - pSword0[1], pSword1[2] - pSword0[2]);
  assert(swordDisp > 0.30, `expected Energy Sword melee to launch corpse > 0.30 wu, got ${swordDisp}`);
  console.log(
    `PASS [4] Melee 5x5 fan: rays=25, hit=true, downward AR strike disp=${meleeDisp.toFixed(4)} wu, Sword dash_melee disp=${swordDisp.toFixed(4)} wu`,
  );

  // ---------------------------------------------------------------------------
  // Test 5: Postmortem blast / AoE (Frag Grenade with vertical center lift + cutoff)
  // ---------------------------------------------------------------------------
  const pBlast0 = pelvisPos(hp, cBlast);
  const snapBlast = sampleCorpseSnapshot(hp, cBlast, 5);
  const fragTag = "objects\\weapons\\grenade\\frag_grenade\\damage_effects\\frag_grenade_explosion.damage_effect";
  const [fragLo, fragHi] = tagRadius(fragTag);
  // Blast at SAME Z as pelvis COM, 1.0 wu behind corpse:
  const blastOrigin = [snapBlast.pelvisCom[0] - 1.0, snapBlast.pelvisCom[1], snapBlast.pelvisCom[2]];
  const closestPt = [snapBlast.boundsMin[0], snapBlast.pelvisCom[1], snapBlast.pelvisCom[2]];
  const aoePtr = wasm.sim_corpse_area_effect(
    blastOrigin[0], blastOrigin[1], blastOrigin[2],
    fragLo, fragHi,
    snapBlast.pelvisCom[0], snapBlast.pelvisCom[1], snapBlast.pelvisCom[2],
    closestPt[0], closestPt[1], closestPt[2],
    snapBlast.boundsMin[2], snapBlast.boundsMax[2],
    snapBlast.atRest ? 1 : 0,
    snapBlast.hasContacts ? 1 : 0,
  );
  const aoe = new Float32Array(wasm.memory.buffer, aoePtr, 12);
  assert.equal(aoe[9], 0, "in-range frag must not be discarded");
  assert.equal(aoe[11], 1, "settled corpse must have overlapping=1");
  assert(aoe[2] > 0.05, `expected upward blast direction from 0.75*half_z lift, got dir.z=${aoe[2]}`);

  // Out-of-range frag (3.0 wu away > 1.75 radius.upper) must discard:
  const aoeFarPtr = wasm.sim_corpse_area_effect(
    snapBlast.pelvisCom[0] - 3.5, snapBlast.pelvisCom[1], snapBlast.pelvisCom[2],
    fragLo, fragHi,
    snapBlast.pelvisCom[0], snapBlast.pelvisCom[1], snapBlast.pelvisCom[2],
    closestPt[0], closestPt[1], closestPt[2],
    snapBlast.boundsMin[2], snapBlast.boundsMax[2],
    1, 1,
  );
  assert.equal(new Float32Array(wasm.memory.buffer, aoeFarPtr, 12)[9], 1, "out-of-range frag must be discarded");

  const fragRes = packDamageCmd(
    wasm, 5, snapBlast, tagAccel(fragTag), bipedScale, tagFlags(fragTag), [aoe[0], aoe[1], aoe[2]], 500, 99,
  );
  assert.equal(fragRes.applied, true);
  assert.equal(fragRes.woke, true);
  applyCorpseCommands(hp, new Map([[5, cBlast]]), fragRes.cmd, 500);
  let maxZ = pBlast0[2];
  for (let t = 0; t < 30; t++) {
    stepWorld(hp, world, [cBlast], 1);
    const z = pelvisPos(hp, cBlast)[2];
    if (z > maxZ) maxZ = z;
  }
  const pBlast1 = pelvisPos(hp, cBlast);
  const blastDisp = Math.hypot(pBlast1[0] - pBlast0[0], pBlast1[1] - pBlast0[1]);
  assert(maxZ - pBlast0[2] > 0.08, `expected frag blast to lift corpse vertically, dz=${maxZ - pBlast0[2]}`);
  assert(blastDisp > 0.8, `expected frag blast to launch corpse > 0.8 wu, got ${blastDisp}`);
  console.log(
    `PASS [5] Frag Blast (2.25*1.2=2.70, dir.z=${aoe[2].toFixed(3)}): lift dz=${(maxZ - pBlast0[2]).toFixed(3)} wu, horiz=${blastDisp.toFixed(3)} wu`,
  );

  // ---------------------------------------------------------------------------
  // Test 6: object_clamp_acceleration biped 8.0 wu/s cap
  // ---------------------------------------------------------------------------
  const fastSnap = { ...snapBlast, pelvisVel: [7.5, 0, 0], anyActive: true, relaxationState: 1 };
  const clamped = packDamageCmd(wasm, 5, fastSnap, tagAccel(strikeTag), bipedScale, tagFlags(strikeTag), [1, 0, 0], 510, 5);
  assert(Math.abs(clamped.linear[0] - 0.5) < 1e-4, `expected clamp to 0.5 wu/s, got ${clamped.linear[0]}`);
  console.log(`PASS [6] Velocity clamp (7.5 + 0.9 -> +${clamped.linear[0].toFixed(3)} wu/s, cap=8.0)`);

  // ---------------------------------------------------------------------------
  // Test 7: Postmortem crouch contact (biped_physics_update_crouch)
  // ---------------------------------------------------------------------------
  const pCrouch0 = pelvisPos(hp, cCrouch);
  const snapCrouch = sampleCorpseSnapshot(hp, cCrouch, 6);
  assert.equal(activeBodies(hp, cCrouch), 0);
  // Far crouch (0.6 wu > 0.4 search_radius) must NOT wake:
  const farCrouchPtr = wasm.sim_corpse_crouch_impulse(
    snapCrouch.bodyMarkerPos[0] + 0.6, snapCrouch.bodyMarkerPos[1], snapCrouch.bodyMarkerPos[2],
    standingH, crouchingH, 1 / 6,
    1, 0, 0, 1,
    6,
    snapCrouch.bodyMarkerPos[0], snapCrouch.bodyMarkerPos[1], snapCrouch.bodyMarkerPos[2],
    snapCrouch.bodyMarkerUp[0], snapCrouch.bodyMarkerUp[1], snapCrouch.bodyMarkerUp[2],
    snapCrouch.pelvisCom[0], snapCrouch.pelvisCom[1], snapCrouch.pelvisCom[2],
    snapCrouch.relaxationState,
  );
  assert.equal(new Float32Array(wasm.memory.buffer, farCrouchPtr, 10)[0], 0, "crouch > 0.4 wu must not apply");

  // Near 6-tick stand-up transition (crouch_transition_time = 0.2s = 6 ticks at 30 Hz,
  // crouch_delta = -1/6 per tick -> velocity = -1.125 -> accel.z = +0.3375 wu/s per tick)
  // within 0.10 wu of the sleeping corpse's "body" marker:
  let peakBobZ = 0;
  let peakAngSpeed = 0;
  let lastAccelZ = 0;
  for (let tick = 0; tick < 6; tick++) {
    const snap = sampleCorpseSnapshot(hp, cCrouch, 6);
    const nearCrouchPtr = wasm.sim_corpse_crouch_impulse(
      snap.bodyMarkerPos[0] + 0.10, snap.bodyMarkerPos[1], snap.bodyMarkerPos[2],
      standingH, crouchingH, -1 / 6,
      1, 0, 0, 1,
      6,
      snap.bodyMarkerPos[0], snap.bodyMarkerPos[1], snap.bodyMarkerPos[2],
      snap.bodyMarkerUp[0], snap.bodyMarkerUp[1], snap.bodyMarkerUp[2],
      snap.pelvisCom[0], snap.pelvisCom[1], snap.pelvisCom[2],
      snap.relaxationState,
    );
    const cr = new Float32Array(wasm.memory.buffer, nearCrouchPtr, 10);
    assert.equal(cr[0], 1, "near crouch must apply on every transition tick");
    if (tick === 0) assert.equal(cr[1], 1, "first crouch tick must wake settled relaxation state 2 -> 1");
    assert(Math.abs(cr[8] - 0.3375) < 1e-3, `expected +0.3375 wu/s, got ${cr[8]}`);
    lastAccelZ = cr[8];
    const crouchCmd = new Float32Array([
      6, CORPSE_CMD_CROUCH_POINT,
      cr[6], cr[7], cr[8],
      0, 0, 0,
      cr[3], cr[4], cr[5],
      CORPSE_FLAG_WAKE_BODIES | (cr[1] !== 0 ? CORPSE_FLAG_WOKE_RELAXATION : 0),
    ]);
    applyCorpseCommands(hp, new Map([[6, cCrouch]]), crouchCmd, 550 + tick);
    if (tick === 0) {
      assert.equal(activeBodies(hp, cCrouch), 10, "crouch contact must wake all 10 bodies");
      assert.equal(cCrouch.limbMotors.relaxationState, 1);
    }
    stepWorld(hp, world, [cCrouch], 1);
    const pNow = pelvisPos(hp, cCrouch);
    const wNow = ok(hp.HP_Body_GetAngularVelocity(cCrouch.bones[0].body));
    peakBobZ = Math.max(peakBobZ, Math.abs(pNow[2] - pCrouch0[2]));
    peakAngSpeed = Math.max(peakAngSpeed, Math.hypot(...wNow));
  }
  assert(peakBobZ > 0.003 || peakAngSpeed > 0.25, `expected 6-tick crouch to bob/rock corpse, bobZ=${peakBobZ}, w=${peakAngSpeed}`);
  console.log(
    `PASS [7] Crouch contact (<0.4 wu, 6-tick transition): woke=10/10, accel.z=+${lastAccelZ.toFixed(4)}/tick, peakBobZ=${peakBobZ.toFixed(4)} wu, peakAngVel=${peakAngSpeed.toFixed(3)} rad/s`,
  );

  console.log("ALL 7 CORPSE RESPONSE VERIFICATION CHECKS PASSED.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
