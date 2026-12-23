// Headless verification for the compiled Halo 3 VTOL controller
// (source/units/vehicle_type_vtol.cpp, vehicle_type_component.cpp, units.cpp,
// havok_vehicle_physics.cpp) running inside the real release WASM + Havok host.
import assert from "node:assert/strict";
import {finishSeat} from "./vehicle_approach.mjs";
import { spawn, defs, floor } from "./vehicle_fixture.mjs";
import { loadSim, frame, hud, json, bytes, buffer } from "./wasm_test.mjs";
import { parseSpartanSkin, VEHICLE_STRIDE, FRAME_VERSION } from "../web/src/packs.js";
import { PhysicsHost } from "../web/src/havok.js";
import { BTN } from "../web/src/input.js";

const DEG = Math.PI / 180;
const close = (a, b, e = 1e-4) => assert(Math.abs(a - b) < e, `${a} != ${b} (eps ${e})`);
const check = async (id, fn, altitude = 2.0) => {
  const test = await spawn(id, 0, altitude);
  try {
    await fn(test);
  } finally {
    test.h.dispose();
  }
};

// 1. Validate exported runtime VTOL definitions against authored tag & cache values.
const vtols = defs.filter((d) => d.kind === "vtol");
assert(vtols.length >= 2, `Expected hornet and hornet_lite, found ${vtols.length}`);
for (const id of ["hornet", "hornet_lite"]) {
  const d = defs.find((v) => v.id === id);
  assert(d, `Missing ${id}`);
  assert.equal(d.kind, "vtol");
  assert.equal(d.processed_inertia, true, id);
  assert.equal(d.wheels.length, 0, id);
  assert.equal(d.hover.length, 0, id);
  assert(d.vtol, `${id} missing vtol definition`);
  assert.equal(d.vtol.turning.length, 3);
  assert.equal(d.vtol.params.length, 23);
  close(d.vtol.turning[0], 3 * DEG, 1e-5);
  close(d.vtol.turning[1], -3 * DEG, 1e-5);
  close(d.vtol.turning[2], 60 * DEG, 1e-5);
  close(d.vtol.params[0], 10 * DEG, 1e-5);
  close(d.vtol.params[1], 8 * DEG, 1e-5);
  close(d.vtol.params[2], -35 * DEG, 1e-5);
  close(d.vtol.params[3], -32 * DEG, 1e-5);
  assert(d.vtol.left_marker[1] > 1.0 && d.vtol.right_marker[1] < -1.0);
  close(d.vtol.left_marker[1] + d.vtol.right_marker[1], 0, 1e-4);
  assert(d.vtol.left_marker[2] > d.inertia[0][2], "nacelles above center of mass");
  assert.equal(d.vtol.powered_seat.length, 2);
  close(d.vtol.powered_seat[0], 1.0, 1e-5);
  assert.equal(d.vtol.gear_speed.length, 4);
  assert.equal(d.vtol.gear_power.length, 1);
}

// 2. Unoccupied resting pose: settles level on the ground with zero rotor spin and sleeps.
{
  const id = "hornet";
  const d = defs.find((v) => v.id === id);
  const meta = json("valhalla_meta.json");
  const seat = d.seats.find((v) => v.driver);
  const vehicle = meta.vehicles.find((v) => v.id === "warthog");
  meta.vehicles = [{ ...vehicle, id, path: d.path, position: [0, 0, 0.35], rotation: [0, 0, 0] }];
  meta.spawns = [{ ...meta.spawns[0], position: [seat.entries[0][0] + 6, 0, 0.35] }];
  meta.weapons = []; meta.equipment = []; meta.crates = []; meta.lifts = []; meta.kill_drop_top_z = -20;
  const s = await loadSim("valhalla", 0, 0, 117, meta, floor(0));
  const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
  const h = await PhysicsHost.init(s, skin, { ...json("ragdoll.json"), vehicles: defs },
    { wasmBinary: bytes("havok/HavokPhysics.wasm") });
  try {
    let row;
    for (let i = 0; i < 90; i++) {
      s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
      h.step(1 / 30, []);
      const { h: header, f } = frame(s);
      assert.equal(header[1], FRAME_VERSION);
      row = Array.from(f.subarray(header[19], header[19] + VEHICLE_STRIDE));
      assert(row.every(Number.isFinite));
    }
    assert(row[2] > 0.01 && row[2] < 0.15, `unexpected resting height ${row[2]}`);
    assert(Math.abs(row[8]) < 0.01, `resting vz ${row[8]}`);
    assert(Math.abs(row[4]) < 0.02 && Math.abs(row[5]) < 0.02, `resting tilt ${row[4]}, ${row[5]}`);
    assert.equal(row[23], 0, "unoccupied rpm should be zero");
    assert.equal(row[47], 0, "unoccupied rotor lift phase should be zero");
    assert.equal(row[15], 0, "unoccupied resting hornet should not override Havok sleep");
  } finally {
    h.dispose();
  }
}

// 3. Full flight envelope verification on both hornet and hornet_lite.
for (const id of ["hornet", "hornet_lite"]) {
  // Powerup ramp, hover hold, non-interactions, pitch climb/deadzone/descend, and ground contact.
  await check(id, ({ run, step }) => {
    const early = run(10, 0, 0, 0, 0);
    assert(early[23] > 0.1, `${id} rotors did not spin up`);
    const hover = run(40, 0, 0, 0, 0);
    assert(hover[15] === 1, `${id} active controller`);
    assert(hover[23] > 0.3 && hover[23] <= 1.0, `${id} hover rpm ${hover[23]}`);
    assert(Math.abs(hover[4]) < 0.1 && Math.abs(hover[5]) < 0.02, `${id} hover level`);

    // Non-interaction: human player JUMP / CROUCH / BOOST at level pitch do not change altitude.
    const z0 = hover[2];
    const jumpHeld = run(30, BTN.JUMP, 0, 0, 0);
    const crouchHeld = run(30, BTN.CROUCH, 0, 0, 0);
    const boostHeld = run(30, BTN.BOOST || 0, 0, 0, 0);
    assert(Math.abs(jumpHeld[2] - z0) < 0.05, `${id} JUMP changed altitude ${jumpHeld[2] - z0}`);
    assert(Math.abs(crouchHeld[2] - jumpHeld[2]) < 0.05, `${id} CROUCH changed altitude`);
    assert(Math.abs(boostHeld[2] - crouchHeld[2]) < 0.05, `${id} BOOST changed altitude`);

    // Non-interaction: pitch inside deadzone (+5 deg < 8 deg lift_dead_angle) holds altitude.
    const zDead = boostHeld[2];
    const dead = run(30, 0, 0, 0, 5 * DEG);
    assert(Math.abs(dead[2] - zDead) < 0.05, `${id} deadzone drifted ${dead[2] - zDead}`);

    // Partial lift band (+9 deg = half between 8 and 10 deg) climbs slower than full lift (+10 deg).
    const zHalf0 = dead[2];
    const halfClimb = run(45, 0, 0, 0, 9 * DEG);
    const dzHalf = halfClimb[2] - zHalf0;
    assert(dzHalf > 0.5, `${id} partial lift climb ${dzHalf}`);
    run(45, 0, 0, 0, 0); // stabilize
    const zFull0 = step(0, 0, 0, 0, 0)[2];
    const fullClimb = run(45, 0, 0, 0, 10 * DEG);
    const dzFull = fullClimb[2] - zFull0;
    assert(dzFull > dzHalf + 0.5, `${id} full lift (${dzFull}) should exceed half lift (${dzHalf})`);

    // Level out: vertical speed settles and altitude holds.
    const settled = run(60, 0, 0, 0, 0);
    const held = run(30, 0, 0, 0, 0);
    assert(Math.abs(held[2] - settled[2]) < 0.05, `${id} post-climb altitude hold`);

    // Pitch below drop_dead_angle (-34 deg < -32 deg) descends strongly and lands cleanly on floor.
    const zDrop0 = held[2];
    const drop = run(45, 0, 0, 0, -34 * DEG);
    assert(drop[2] < zDrop0 - 1.5 && drop[8] < -1.0, `${id} descent failed`);
    const touched = run(180, 0, 0, 0, -34 * DEG);
    assert(touched[2] > 0.0 && touched[2] < 0.4, `${id} ground contact height ${touched[2]}`);
    assert(Math.abs(touched[4]) < 0.25 && Math.abs(touched[5]) < 0.25, `${id} stable ground contact`);
  }, 2.0);

  // Angular acceleration, turn rate at rest vs forward speed, banking, drag, and exit powerdown.
  await check(id, ({ run, step, s }) => {
    // The Hornet's driver entry clip lasts 60 ticks. Measure response from
    // a settled seat, after both the entry and the previously tested ramp.
    finishSeat(s, step, [84,660]);
    run(45, 0, 0, 0, 0); // full power hover

    // Turn left at rest (+0.6 rad): angular acceleration, turn position bound, damped convergence.
    const t15 = run(15, 0, 0, 0.6, 0);
    assert(t15[3] > 0.25 && t15[11] > 0.5, `${id} turn left acceleration`);
    assert(t15[19] > 0.02 && t15[19] <= 3 * DEG + 1e-4, `${id} turn position ${t15[19]}`);
    const t45 = run(30, 0, 0, 0.6, 0);
    close(t45[3], 0.6, 0.03);
    assert(Math.abs(t45[11]) < 0.05, `${id} damped turn settle ${t45[11]}`);

    // Symmetric right turn back to 0.0 rad.
    const r15 = run(15, 0, 0, 0, 0);
    assert(r15[11] < -0.5, `${id} turn right acceleration`);
    const r45 = run(30, 0, 0, 0, 0);
    close(r45[3], 0, 0.03);

    // Forward acceleration, nose-down pitch from nacelle lever arm, drag terminal speed (~9 wu/s).
    const fwd1s = run(30, 0, 1, 0, 0);
    assert(fwd1s[6] > 4.0 && fwd1s[4] < -0.04, `${id} forward accel & nose pitch`);
    const fwd4s = run(90, 0, 1, 0, 0);
    assert(fwd4s[6] > 8.0 && fwd4s[6] < 9.5, `${id} drag terminal speed ${fwd4s[6]}`);

    // Turn at forward speed (+0.6 rad): tracks heading while banking smoothly.
    const turnMove = run(30, 0, 1, 0.6, 0);
    assert(turnMove[3] > 0.45 && Math.abs(turnMove[5]) > 0.02, `${id} turn at speed & bank`);

    // Drag deceleration & upright restoring torque after releasing throttle.
    const coast = run(90, 0, 0, 0.6, 0);
    assert(Math.hypot(coast[6], coast[7]) < 1.0, `${id} drag deceleration`);
    assert(Math.abs(coast[4]) < 0.08 && Math.abs(coast[5]) < 0.04, `${id} upright restore`);

    // Lateral strafe right vs left: symmetric acceleration and opposite bank sign.
    const rightStrafe = run(45, 0, 0, 0.6, 0, 1);
    assert(Math.hypot(rightStrafe[6], rightStrafe[7]) > 3.5 && rightStrafe[5] > 0.03,
      `${id} right strafe bank ${rightStrafe[5]}`);
    run(60, 0, 0, 0.6, 0, 0);
    const leftStrafe = run(45, 0, 0, 0.6, 0, -1);
    assert(Math.hypot(leftStrafe[6], leftStrafe[7]) > 3.5 && leftStrafe[5] < -0.03,
      `${id} left strafe bank ${leftStrafe[5]}`);

    // Loss of control on driver exit: powers down over 1s, descends, rests on floor.
    step(BTN.INTERACT_PICKUP);
    finishSeat(s,step,[85]);
    assert.equal(hud(s).vehicle, null, `${id} driver exit`);
    // An animated exit puts the former pilot below the nose. Walk clear
    // so the landing test measures contact with the floor, not their helmet.
    const mid = run(15,0,1);
    assert(mid[15] === 1, `${id} powering down stays active briefly`);
    run(60,0,1);
    const landed = run(120);
    assert(landed[2] > 0.01 && landed[2] < 0.15, `${id} post-exit resting height ${landed[2]}`);
    assert(Math.abs(landed[8]) < 0.01 && landed[23] === 0 && landed[15] === 0,
      `${id} post-exit settled rest`);
    console.log(id, "verified: hover, pitch climb/drop, turn rest/speed, bank, drag, landing");
  }, 6.0);
}

console.log("VTOL passed: definitions, resting pose, powerup/down, pitch lift/drop, deadzones, turns, banking, drag, and ground contact");
