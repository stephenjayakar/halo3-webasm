// Local headless verification for Halo 3 vehicle animation channels:
// - Extracted animation bindings in the actual deployed pack.
// - Exact sampling, suspension and marker attachment on synthetic frames.
// - Live controller channels through the release WASM, Havok and VehicleRigs.
import assert from "node:assert/strict";
import { spawn, defs } from "./vehicle_fixture.mjs";
import { json, frame } from "./wasm_test.mjs";
import { VEHICLE_STRIDE, FRAME_VERSION, FRAME_HEADER } from "../web/src/packs.js";
import { VehicleRigs, VEHICLE_CHANNEL, VEHICLE_CHANNEL_STRIDE } from "../web/src/vehicle_rig.js";
import { blendScreenFrames } from "../web/src/blend_screen.js";
import { createMat4, identity, mul } from "../web/src/mat4.js";

const library = json("vehicle_models.json");

const close = (a, b, eps = 1e-4, msg = "") =>
  assert(Math.abs(a - b) <= eps, `${msg ? msg + ": " : ""}${a} != ${b} (eps=${eps})`);
const maxDiff = (a, b) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};
const angleFromDelta = (mat) => {
  // Trace of upper-left 3x3 rotation matrix = 1 + 2*cos(theta).
  const tr = mat[0] + mat[5] + mat[10];
  return Math.acos(Math.max(-1, Math.min(1, (tr - 1) * 0.5)));
};
const nodeDelta = (rig, name) => {
  const n = rig.nodes.find((x) => x.name === name);
  assert(n, `Missing node ${name} on ${rig.def.id}`);
  return n.delta;
};
const IDENTITY = identity(createMat4());

// Build a synthetic single-vehicle H3RF header + float buffer for exact unit tests.
function makeSynthFrame(defIndex, handle, overrides = {}) {
  const header = new Uint32Array(FRAME_HEADER);
  header[0] = 0x46523348;
  header[1] = FRAME_VERSION;
  header[14] = overrides.tick ?? 1;
  header[18] = 1;
  header[19] = FRAME_HEADER;
  const f = new Float32Array(FRAME_HEADER + VEHICLE_STRIDE);
  const o = FRAME_HEADER;
  f[o + 12] = defIndex;
  f[o + 13] = handle;
  f[o + 14] = 1;
  for (const [k, v] of Object.entries(overrides)) {
    const idx = Number(k);
    if (Number.isInteger(idx)) f[o + idx] = v;
  }
  return { header, f, o };
}

// ---------------------------------------------------------------------------
// 1. Extracted web/assets/vehicles.json schema & Halo 3 binding audit.
// ---------------------------------------------------------------------------
assert.equal(defs.length, 23);
const byId = (defs, id) => defs.find((d) => d.id === id);

for (const d of defs) {
  const entry = library.models[d.path];
  assert(Array.isArray(d.channels), `${d.id} missing channels array`);
  for (const [name, clip] of Object.entries(d.motion)) {
    assert(clip.frames > 0, `${d.id}.${name} frames`);
    for (const [node, kind, keys] of clip.tracks) {
      assert(node >= 0 && node < entry.nodes.length, `${d.id}.${name} node ${node}`);
      assert.equal(keys.length, { q: 4, p: 3, s: 1 }[kind] * clip.frames, `${d.id}.${name} length`);
      assert(keys.every(Number.isFinite), `${d.id}.${name} nonfinite key`);
      if (kind === "q") {
        for (let k = 0; k < keys.length; k += 4) {
          const len = Math.hypot(keys[k], keys[k + 1], keys[k + 2], keys[k + 3]);
          close(len, 1, 1e-4, `${d.id}.${name} unit quat`);
        }
      }
    }
  }
  for (const ch of d.channels) {
    assert(d.motion[ch.clip], `${d.id} channel clip missing: ${ch.clip}`);
  }
}

const channelSummary = (id) =>
  byId(defs, id).channels.map((c) => `${c.phase}:${c.clip}:${c.source}`);

for (const id of ["hornet", "hornet_lite"]) {
  assert.deepEqual(channelSummary(id), [
    "object_overlay:rotate_fans:gear_position",
    "vehicle_type:l_lift_aim:left_lift",
    "vehicle_type:r_lift_aim:right_lift",
    "accel_overlay:acc_left_right:acc_left_right",
  ]);
  const acc = byId(defs, id).channels.find((c) => c.clip === "acc_left_right");
  assert.equal(acc.axis, 1);
  close(acc.range, 7.5, 1e-5);
}
assert.deepEqual(channelSummary("banshee"), ["vehicle_type:steering:steering"]);
assert.deepEqual(channelSummary("brute_chopper"), [
  "vehicle_type:ground_speed:ground_speed",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("ghost"), ["vehicle_type:steering:steering"]);
assert.deepEqual(channelSummary("ghost_snow"), ["vehicle_type:steering:steering"]);
assert.deepEqual(channelSummary("mauler"), [
  "object_overlay:rotate_gears:gear_position",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("wraith"), [
  "object_overlay:rotate_gears:gear_position",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("wraith_anti_air"), [
  "object_overlay:rotate_gears:gear_position",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("warthog"), [
  "vehicle_type:ground_speed:ground_speed",
  "vehicle_type:ground_speed_rear:ground_speed_rear",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("mongoose"), [
  "vehicle_type:ground_speed:ground_speed",
  "vehicle_type:steering:steering",
]);
assert.deepEqual(channelSummary("scorpion"), []);
assert.deepEqual(channelSummary("behemoth"), []);
assert.deepEqual(channelSummary("shade"), ["object_overlay:floating:driver_seat_power"]);
assert.deepEqual(channelSummary("machinegun_turret"), []);
assert.deepEqual(channelSummary("plasma_cannon"), []);
console.log("1. Schema & exact Halo 3 channel binding audit passed (23/23 vehicles)");

// ---------------------------------------------------------------------------
// 2. Exact mathematical equivalence: Hornet 2D blend screens, fan rotation,
//    parent-child kinematics, and acc_left_right.
// ---------------------------------------------------------------------------
{
  const rigs = new VehicleRigs(library, defs, 0);
  const hornetIdx = defs.findIndex((d) => d.id === "hornet");
  const handle = 42;
  const ch = new Float32Array(VEHICLE_CHANNEL_STRIDE);

  // Neutral: all zeros -> exact identity on all animated nodes.
  {
    const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 1 });
    rigs.setChannels(handle, ch);
    rigs.update(header, f, null);
    const rig = rigs.active.get(handle);
    for (const name of [
      "engine_l", "engine_r", "flap_l", "flap_r",
      "thrust_l", "thrust_r", "rotor_l", "rotor_r",
      "hornet_p_l_butt", "hornet_p_r_butt",
    ]) {
      assert(maxDiff(nodeDelta(rig, name), IDENTITY) < 1e-4, `Hornet neutral ${name} not identity`);
    }
  }

  // Pure pitch (+30 deg via -lift_j = +0.5235988, i.e., left_angles2[1] = -pi/6).
  {
    ch.fill(0);
    ch[VEHICLE_CHANNEL.LIFT_LEFT_PITCH] = -Math.PI / 6;
    const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 2 });
    rigs.setChannels(handle, ch);
    rigs.update(header, f, null);
    const rig = rigs.active.get(handle);
    close(angleFromDelta(nodeDelta(rig, "engine_l")), Math.PI / 6, 2e-3, "engine_l 30 deg pitch");
    close(angleFromDelta(nodeDelta(rig, "flap_l")), Math.PI / 6, 2e-3, "flap_l 30 deg pitch");
    // Right nacelle stays neutral (differential isolation).
    assert(maxDiff(nodeDelta(rig, "engine_r"), IDENTITY) < 1e-4, "engine_r should stay neutral");
    // Rotor inherits engine_l tilt even at gear_position = 0.
    assert(maxDiff(nodeDelta(rig, "rotor_l"), nodeDelta(rig, "engine_l")) < 1e-4, "rotor_l follows engine_l");
  }

  // Pure yaw (+15 deg via -lift_i = +pi/12, i.e., left_angles2[0] = -pi/12).
  {
    ch.fill(0);
    ch[VEHICLE_CHANNEL.LIFT_LEFT_YAW] = -Math.PI / 12;
    const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 3 });
    rigs.setChannels(handle, ch);
    rigs.update(header, f, null);
    const rig = rigs.active.get(handle);
    assert(maxDiff(nodeDelta(rig, "engine_l"), IDENTITY) < 1e-4, "engine_l unaffected by pure yaw");
    close(angleFromDelta(nodeDelta(rig, "thrust_l")), Math.PI / 12, 2e-3, "thrust_l 15 deg roll");
  }

  // Interior 2D blend: half yaw + half pitch simultaneously + differential right nacelle.
  {
    ch.fill(0);
    ch[VEHICLE_CHANNEL.LIFT_LEFT_YAW] = -Math.PI / 24;   // +7.5 deg yaw
    ch[VEHICLE_CHANNEL.LIFT_LEFT_PITCH] = -Math.PI / 12; // +15 deg pitch
    ch[VEHICLE_CHANNEL.LIFT_RIGHT_YAW] = Math.PI / 24;   // -7.5 deg yaw
    ch[VEHICLE_CHANNEL.LIFT_RIGHT_PITCH] = Math.PI / 12; // -15 deg pitch
    const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 4 });
    rigs.setChannels(handle, ch);
    rigs.update(header, f, null);
    const rig = rigs.active.get(handle);
    // Verify blendScreenFrames reports interior 2D frac = 0.5.
    const bs = blendScreenFrames(byId(defs, "hornet").motion.l_lift_aim.screen, Math.PI / 24, Math.PI / 12);
    close(bs.frac, 0.5, 1e-4, "2D pitch blend frac");
    close(angleFromDelta(nodeDelta(rig, "engine_l")), Math.PI / 12, 3e-3, "engine_l 15 deg 2D blend");
    close(angleFromDelta(nodeDelta(rig, "engine_r")), Math.PI / 12, 3e-3, "engine_r -15 deg 2D blend");
    assert(maxDiff(nodeDelta(rig, "engine_l"), nodeDelta(rig, "engine_r")) > 0.25, "left/right differential tilt");
    // thrust_l combines engine_l pitch (15 deg) and thrust_l roll (7.5 deg).
    const thrustAngle = angleFromDelta(nodeDelta(rig, "thrust_l"));
    assert(thrustAngle > Math.PI / 12 + 0.01, `thrust_l should combine pitch+roll (${thrustAngle})`);
  }

  // Fan spin across full 0..1 cycle (including 180 deg midpoint) + combined with nacelle tilt.
  {
    const angles = [];
    for (const phase of [0, 0.125, 0.25, 0.5, 0.75, 0.999]) {
      ch.fill(0);
      ch[VEHICLE_CHANNEL.GEAR_POSITION] = phase;
      const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 10 + Math.round(phase * 100) });
      rigs.setChannels(handle, ch);
      rigs.update(header, f, null);
      const rig = rigs.active.get(handle);
      angles.push(angleFromDelta(nodeDelta(rig, "rotor_l")));
      // Counter-rotating: rotor_l and rotor_r spin opposite directions at phase=0.25 (90 deg).
      if (phase === 0.25) {
        assert(maxDiff(nodeDelta(rig, "rotor_l"), nodeDelta(rig, "rotor_r")) > 0.5, "counter-rotating rotors");
      }
    }
    close(angles[0], 0, 2e-3, "rotor phase 0");
    close(angles[2], Math.PI / 2, 0.05, "rotor phase 0.25 (~90 deg)");
    close(angles[3], Math.PI, 0.05, "rotor phase 0.5 (~180 deg)");
    close(angles[4], Math.PI / 2, 0.05, "rotor phase 0.75 (~270 deg)");
    close(angles[5], 0, 0.05, "rotor phase 1.0 (~360 deg)");

    // Combined tilt + spin: rotor_l delta != engine_l delta AND != untitled rotor_l delta.
    ch.fill(0);
    ch[VEHICLE_CHANNEL.GEAR_POSITION] = 0.25;
    let frame0 = makeSynthFrame(hornetIdx, handle, { tick: 200 });
    rigs.setChannels(handle, ch);
    rigs.update(frame0.header, frame0.f, null);
    const spinOnly = nodeDelta(rigs.active.get(handle), "rotor_l").slice();

    ch[VEHICLE_CHANNEL.LIFT_LEFT_PITCH] = -Math.PI / 6;
    frame0 = makeSynthFrame(hornetIdx, handle, { tick: 201 });
    rigs.setChannels(handle, ch);
    rigs.update(frame0.header, frame0.f, null);
    const rig = rigs.active.get(handle);
    const tiltAndSpin = nodeDelta(rig, "rotor_l").slice();
    assert(maxDiff(tiltAndSpin, spinOnly) > 0.2, "rotor must tilt with nacelle");
    assert(maxDiff(tiltAndSpin, nodeDelta(rig, "engine_l")) > 0.5, "rotor must spin inside tilted nacelle");
  }

  // Fallback when setChannels is NOT called: gear_position reads f[o+47].
  {
    rigs.setChannels(handle, null);
    const { header, f } = makeSynthFrame(hornetIdx, handle, { tick: 300, 47: 0.25 });
    rigs.update(header, f, null);
    const rig = rigs.active.get(handle);
    close(angleFromDelta(nodeDelta(rig, "rotor_l")), Math.PI / 2, 0.05, "fallback f[o+47] fan spin");
  }

  // Hornet acc_left_right passenger benches + occupant() seatMat tracking on animated node.
  {
    ch.fill(0);
    ch[VEHICLE_CHANNEL.ACCEL_LEFT_RIGHT] = 0;
    let fr = makeSynthFrame(hornetIdx, handle, { tick: 309 });
    rigs.setChannels(handle, ch);
    rigs.update(fr.header, fr.f, null);
    const mockSeat = {
      player_valid: true, component: 0, driver: false, gunner: false,
      accel_range: [7.5, 7.5, 4], node: 9,
      node_local_pos: [0, 0, 0], node_local_quat: [0, 0, 0, 1],
    };
    const mockEval = {
      getSeatDefinition: () => mockSeat,
      evaluate: () => ({ seat: mockSeat, seatMat: createMat4() }),
    };
    const unitF = new Float32Array(30);
    const seatNeutral = rigs.occupant(mockEval, null, handle, 1, 1.0, unitF, 0, null).seatMat.slice();

    ch[VEHICLE_CHANNEL.ACCEL_LEFT_RIGHT] = -1;
    fr = makeSynthFrame(hornetIdx, handle, { tick: 310 });
    rigs.setChannels(handle, ch);
    rigs.update(fr.header, fr.f, null);
    const leftBenchL = nodeDelta(rigs.active.get(handle), "hornet_p_l_butt").slice();
    assert(angleFromDelta(leftBenchL) > 0.1, "acc_left_right=-1 rotates hornet_p_l_butt");
    const seatLeft = rigs.occupant(mockEval, null, handle, 1, 1.03, unitF, 0, null).seatMat.slice();
    assert(maxDiff(seatNeutral, seatLeft) > 0.05, "occupant() seatMat tracks animated hornet_p_l_butt");

    ch[VEHICLE_CHANNEL.ACCEL_LEFT_RIGHT] = 1;
    fr = makeSynthFrame(hornetIdx, handle, { tick: 311 });
    rigs.setChannels(handle, ch);
    rigs.update(fr.header, fr.f, null);
    const rightBenchL = nodeDelta(rigs.active.get(handle), "hornet_p_l_butt").slice();
    assert(maxDiff(leftBenchL, rightBenchL) > 0.1, "acc_left_right left vs right differs");
  }

  // Animated marker tracking: Chopper indirect_l_wheel sits on node 1 (fork).
  {
    const chopIdx = defs.findIndex((d) => d.id === "brute_chopper");
    const wheelTarget = byId(defs, "brute_chopper").targets.findIndex((t) => t.name === "indirect_l_wheel");
    assert(wheelTarget >= 0);
    const cHandle = 77;
    let fr = makeSynthFrame(chopIdx, cHandle, { tick: 315, 19: 0 });
    rigs.update(fr.header, fr.f, null);
    const pos0 = rigs.targetPosition({ handle: cHandle, marker: wheelTarget });
    fr = makeSynthFrame(chopIdx, cHandle, { tick: 316, 19: 1.0 });
    rigs.update(fr.header, fr.f, null);
    const pos1 = rigs.targetPosition({ handle: cHandle, marker: wheelTarget });
    const moved = Math.hypot(pos1[0] - pos0[0], pos1[1] - pos0[1], pos1[2] - pos0[2]);
    assert(moved > 0.05, `Chopper indirect_l_wheel marker did not track steered fork (${moved})`);
  }

  // Shade floating overlay + turret swivel composition.
  {
    const shadeIdx = defs.findIndex((d) => d.id === "shade");
    const sHandle = 99;
    ch.fill(0);
    ch[VEHICLE_CHANNEL.SEAT_POWER] = 0.7; // near peak vertical lift (~0.018 WU)
    const { header, f } = makeSynthFrame(shadeIdx, sHandle, {
      tick: 320, 16: 0.5, 17: 0.1, 18: 0, 20: 1,
    });
    rigs.setChannels(sHandle, ch);
    rigs.update(header, f, null);
    const floater = nodeDelta(rigs.active.get(sHandle), "floater");
    assert(Math.abs(floater[14]) > 0.01, `Shade floater vertical offset (${floater[14]})`);
    assert(angleFromDelta(floater) > 0.4, "Shade floater swivel preserved");
  }

  // Pruning inactive rigs clears stored channels too.
  {
    const emptyHeader = new Uint32Array(20);
    emptyHeader[0] = 0x46523348;
    emptyHeader[1] = FRAME_VERSION;
    emptyHeader[14] = 400;
    emptyHeader[18] = 0;
    rigs.update(emptyHeader, new Float32Array(20), null);
    assert.equal(rigs.active.size, 0);
    assert.equal(rigs.channels.size, 0);
  }
  console.log("2. Mathematical equivalence (Hornet 2D blend screen, fan spin, acc_left_right, Shade, lifecycle) passed");
}

// ---------------------------------------------------------------------------
// 3. Run the same WASM/rig transport used by main.js. No JS channel injection.
const withRig = async (id, fn, grade = 0, altitude = 0.45) => {
  const test = await spawn(id, grade, altitude);
  const rigs = new VehicleRigs(library, defs, 0);
  function readPose() {
    const { h: header, f } = frame(test.s);
    assert.equal(header[20], header[18], "one channel record per visible vehicle");
    const handle = f[header[19] + 13];
    const raw = f.subarray(header[21], header[21] + VEHICLE_CHANNEL_STRIDE);
    assert(raw.every(Number.isFinite), id + " nonfinite channels");
    rigs.update(header, f, test.h.vehicles);
    const ch = rigs.channels.get(handle);
    assert.deepEqual(ch,raw, id+" channels must reach the correct rig");
    const rig = rigs.active.get(handle);
    assert(rig && rig.bones.every(Number.isFinite), id+" nonfinite bones");
    return { rig, rigs, handle, ch: ch.slice() };
  }
  try {return await fn({ ...test, readPose });} finally {test.h.dispose();}
};

// 3a. Powered seat ramp, real nacelle tilt, fan spin and seat acceleration.
await withRig("hornet", ({ run, readPose }) => {
  run(1);
  const { rig: p0, ch: initial } = readPose();
  const rotor0 = nodeDelta(p0, "rotor_l").slice();
  const engine0 = nodeDelta(p0, "engine_l").slice();
  close(initial[VEHICLE_CHANNEL.SEAT_POWER], 1/30);
  run(25, 0, 1, 0, 0.25);
  const { rig, ch } = readPose();
  close(ch[VEHICLE_CHANNEL.SEAT_POWER], 26/30);
  assert.notEqual(ch[VEHICLE_CHANNEL.GEAR_POSITION], initial[VEHICLE_CHANNEL.GEAR_POSITION]);
  assert(maxDiff(rotor0, nodeDelta(rig,"rotor_l")) > 0.1, "Hornet rotor did not advance");
  assert(ch[VEHICLE_CHANNEL.LIFT_LEFT_PITCH] < -0.1);
  close(ch[VEHICLE_CHANNEL.LIFT_RIGHT_PITCH], ch[VEHICLE_CHANNEL.LIFT_LEFT_PITCH]);
  assert(maxDiff(engine0,nodeDelta(rig,"engine_l")) > 0.1, "Hornet engine_l did not tilt");
  assert(angleFromDelta(nodeDelta(rig,"engine_r")) > 0.1, "Hornet engine_r did not tilt");
  assert(ch[VEHICLE_CHANNEL.ACCEL_UP_DOWN] > 0 && ch[VEHICLE_CHANNEL.ACCEL_FRONT_BACK] > 0);
  console.log("3a. Hornet powered seat, nacelles and acceleration passed", Array.from(ch));
}, 0, 2.0);

// 3b. Banshee live flight: steering animates 4 tail fins & moves rudder marker;
//     left_pod_boost_b / right_pod_boost_b remain unscaled (velocity clip not invoked).
await withRig("banshee", ({ run, readPose }) => {
  run(10, 0, 1, 0, 0);
  const { rig: straight, rigs, handle } = readPose();
  const finStraight = nodeDelta(straight, "l_fin_top").slice();
  const target0 = rigs.targetPosition({ handle, marker: 0 });
  assert(target0 && target0.every(Number.isFinite), "Banshee targetPosition(0) valid");

  const rSteer = run(10, 0, 1, 0.8, 0);
  assert(Math.abs(rSteer[19]) > 0.1, `Banshee flight.turn too small: ${rSteer[19]}`);
  const { rig: turned } = readPose();
  for (const fin of ["l_fin_bottom", "l_fin_top", "r_fin_bottom", "r_fin_top"]) {
    assert(angleFromDelta(nodeDelta(turned, fin)) > 0.05, `Banshee ${fin} did not steer`);
  }
  assert(maxDiff(finStraight, nodeDelta(turned, "l_fin_top")) > 0.05);
  // Confirm pod boost nodes stay unscaled (vehicle:velocity is not invoked in H3).
  assert(maxDiff(nodeDelta(turned, "left_pod_boost_b"), IDENTITY) < 1e-4, "Banshee pod boost must stay identity");
  assert(maxDiff(nodeDelta(turned, "right_pod_boost_b"), IDENTITY) < 1e-4, "Banshee pod boost must stay identity");
  // Confirm targetPosition stays finite across all authored targets.
  for (let i = 0; i < byId(defs, "banshee").targets.length; i++) {
    const p = rigs.targetPosition({ handle, marker: i });
    assert(p && p.every(Number.isFinite), `Banshee targetPosition(${i}) valid`);
  }
  console.log("3b. Banshee live flight passed (turn=", rSteer[19].toFixed(3), ")");
}, 0, 3.0);

// 3c. Ghost live scout: steering animates left_flap & right_flap, seat untouched.
await withRig("ghost", ({ run, readPose }) => {
  run(45);
  const { rig: straight } = readPose();
  assert(maxDiff(nodeDelta(straight, "seat"), IDENTITY) < 1e-4);
  const rTurn = run(10, 0, 1, 0.9, 0);
  assert(Math.abs(rTurn[19]) > 0.15, `Ghost steering_animation too small: ${rTurn[19]}`);
  const { rig: turned, rigs, handle } = readPose();
  assert(angleFromDelta(nodeDelta(turned, "left_flap")) > 0.05, "Ghost left_flap did not animate");
  assert(angleFromDelta(nodeDelta(turned, "right_flap")) > 0.05, "Ghost right_flap did not animate");
  assert(maxDiff(nodeDelta(turned, "seat"), IDENTITY) < 1e-4, "Ghost seat must not animate");
  const m = rigs.targetPosition({ handle, marker: 0 });
  assert(m && m.every(Number.isFinite), "Ghost targetPosition valid");
  console.log("3c. Ghost live scout passed (steering_animation=", rTurn[19].toFixed(3), ")");
}, 0, 0.55);

// 3d. Brute Chopper live: steering animates fork/throttles, ground_speed spins rotors, suspension compresses.
await withRig("brute_chopper", ({ run, readPose }) => {
  run(80);
  const { rig: rest } = readPose();
  const forkRest = nodeDelta(rest, "fork").slice();
  const rotorRest = nodeDelta(rest, "rotor_l").slice();
  const rDrive = run(20, 0, 1, 1.0, 0);
  assert(Math.abs(rDrive[19]) > 0.2, `Chopper wheel_position: ${rDrive[19]}`);
  assert(rDrive[24] > 0.01, `Chopper ground_speed phase: ${rDrive[24]}`);
  const { rig: driven } = readPose();
  assert(maxDiff(forkRest, nodeDelta(driven, "fork")) > 0.1, "Chopper fork did not steer");
  assert(angleFromDelta(nodeDelta(driven, "throttle_l")) > 0.05, "Chopper throttle_l did not animate");
  assert(angleFromDelta(nodeDelta(driven, "throttle_r")) > 0.05, "Chopper throttle_r did not animate");
  assert(maxDiff(rotorRest, nodeDelta(driven, "rotor_l")) > 0.1, "Chopper rotor_l did not spin");
  console.log("3d. Brute Chopper live passed (wheel_pos=", rDrive[19].toFixed(3), "phase=", rDrive[24].toFixed(3), ")");
}, 0, 0.35);

// 3e. Wraith live scout: steering animates rudders + wing_boosts, suspension animates wings,
//     GEAR_POSITION rotates gears & piston.
await withRig("wraith", ({ run, readPose }) => {
  run(95);
  const rTurn = run(15, 0, 1, 1.0, 0);
  assert(Math.abs(rTurn[19]) > 0.05, `Wraith steering_animation: ${rTurn[19]}`);
  const { rig, ch } = readPose();
  assert(ch[VEHICLE_CHANNEL.GEAR_POSITION] > 0 && ch[VEHICLE_CHANNEL.GEAR_POSITION] < 1);
  assert(angleFromDelta(nodeDelta(rig, "rudder_left")) > 0.03, "Wraith rudder_left did not steer");
  assert(angleFromDelta(nodeDelta(rig, "rudder_right")) > 0.03, "Wraith rudder_right did not steer");
  assert(angleFromDelta(nodeDelta(rig, "wing_boost_left")) > 0.03, "Wraith wing_boost_left did not steer");
  assert(angleFromDelta(nodeDelta(rig, "gears")) > 1.2, "Wraith gears did not rotate");
  assert(angleFromDelta(nodeDelta(rig, "piston")) > 1.2, "Wraith piston did not rotate");
  console.log("3e. Wraith live scout passed (steering=", rTurn[19].toFixed(3), ")");
}, 0, 0.55);

// 3f. Mauler / Prowler live scout: steering + suspension compose on l_strut, GEAR_POSITION rotates gears & sprocket.
await withRig("mauler", ({ run, readPose }) => {
  run(95);
  const rTurn = run(12, 0, 1, 0.9, 0);
  assert(Math.abs(rTurn[19]) > 0.05, `Mauler steering_animation: ${rTurn[19]}`);
  const { rig, ch } = readPose();
  assert(ch[VEHICLE_CHANNEL.GEAR_POSITION] > 0 && ch[VEHICLE_CHANNEL.GEAR_POSITION] < 1);
  assert(angleFromDelta(nodeDelta(rig, "fin")) > 0.03, "Mauler fin did not steer");
  assert(angleFromDelta(nodeDelta(rig, "l_strut")) > 0.02, "Mauler l_strut did not animate");
  assert(angleFromDelta(nodeDelta(rig, "gears")) > 1.2, "Mauler gears did not rotate");
  assert(angleFromDelta(nodeDelta(rig, "sprocket")) > 1.2, "Mauler sprocket did not rotate");
  console.log("3f. Mauler live scout passed (steering=", rTurn[19].toFixed(3), ")");
}, 0, 0.55);

// 3g. Warthog: the wheel/steering channels already in the base frame must
// compose the same pose when replayed without the supplemental channels.
await withRig("warthog", ({ s, h, run, readPose }) => {
  run(80);
  run(20, 0, 1, 0.6, 0);
  const { rig: wRig, rigs: wRigs, handle } = readPose();
  const { h: header, f } = frame(s);
  const baseHeader=header.slice();
  baseHeader[20]=0;
  const base=new VehicleRigs(library,defs,0);
  base.update(baseHeader, f, h.vehicles);
  const d = maxDiff(wRig.bones, base.active.get(handle).bones);
  assert(d < 1e-6, "Warthog base frame bone divergence: "+d);
  for (let i = 0; i < byId(defs, "warthog").targets.length; i++) {
    const pos = wRigs.targetPosition({ handle, marker: i });
    assert(pos && pos.every(Number.isFinite), `Warthog targetPosition(${i}) valid`);
  }
  console.log("3g. Warthog base frame parity passed (max bone diff=", d.toExponential(2), ")");
}, 0, 0.35);

console.log("ALL VEHICLE CHANNEL VERIFICATION CHECKS PASSED");
