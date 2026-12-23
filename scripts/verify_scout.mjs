// End-to-end verification of the compiled Halo 3 alien_scout controller
// (Ghost, Mauler/Prowler, Wraith) and Havok anti-gravity suspension against
// the real WebAssembly simulation and HavokPhysics rigid-body solver.
import assert from "node:assert/strict";
import {approach,finishSeat} from "./vehicle_approach.mjs";
import fs from "node:fs";
import {floor} from "./vehicle_fixture.mjs";
import {bytes,buffer,frame,hud,json,transfer} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {PhysicsHost} from "../web/src/havok.js";
import {parseSpartanSkin,VEHICLE_STRIDE,FRAME_VERSION} from "../web/src/packs.js";
import {VehicleRigs} from "../web/src/vehicle_rig.js";

const wasmPath = process.env.H3_SCOUT_WASM
  ? process.env.H3_SCOUT_WASM
  : new URL("../web/pkg/h3_sim.wasm", import.meta.url);
const vehiclesData = process.env.H3_SCOUT_VEHICLES
  ? JSON.parse(fs.readFileSync(process.env.H3_SCOUT_VEHICLES, "utf8"))
  : json("vehicles.json");
const sandboxBytes = process.env.H3_SCOUT_SANDBOX
  ? fs.readFileSync(process.env.H3_SCOUT_SANDBOX)
  : bytes("sandbox_data.json");

const defs = vehiclesData.classes;
const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
const ragdoll = {...json("ragdoll.json"), vehicles: defs};
const library = json("vehicle_models.json");
const wasmBytes = fs.readFileSync(wasmPath);

const close = (a, b, e = 1e-4) => assert(Math.abs(a - b) < e, `${a} != ${b} (tol ${e})`);
const speedXY = row => Math.hypot(row[6], row[7]);

async function loadScoutSim(meta, collision) {
  const {instance} = await WebAssembly.instantiate(wasmBytes);
  const s = instance.exports;
  const packs = [
    collision,
    new TextEncoder().encode(JSON.stringify(meta)),
    sandboxBytes,
    bytes("models_manifest.json"),
  ];
  const ptrs = packs.map(data => transfer(s, data));
  const result = s.sim_init(...ptrs.flat(), 0, 0, 117);
  for (const pair of ptrs) s.sim_free(...pair);
  assert.equal(
    result,
    0,
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len())),
  );
  return s;
}

async function spawn(id, {grade = 0, altitude = 0.55, enter = true} = {}) {
  const meta = json("valhalla_meta.json");
  const d = defs.find(v => v.id === id);
  assert(d, `missing vehicle definition ${id}`);
  const seat = d.seats.find(s => s.driver);
  const position = [0, 0, altitude];
  const template = meta.vehicles.find(v => v.id === "warthog");
  meta.vehicles = [{...template, id, path: d.path, position, rotation: [0, 0, 0]}];
  const start=approach(d,d.seats.indexOf(seat),position);
  meta.spawns = [{
    ...meta.spawns[0],
    position: enter ? start.position : [0, 30, 0],
  }];
  meta.weapons = [];
  meta.equipment = [];
  meta.crates = [];
  meta.lifts = [];
  meta.kill_drop_top_z = -40;
  const s = await loadScoutSim(meta, floor(grade));
  const h = await PhysicsHost.init(s, skin, ragdoll, {wasmBinary: bytes("havok/HavokPhysics.wasm")});
  const rigs = new VehicleRigs(library, defs, 0);

  function step(button = 0, fwd = 0, angle = 0, pitch = 0, right = 0, dt = 1 / 30) {
    s.sim_set_player_input(fwd, right, angle, pitch, button, 0, -1, -1);
    h.step(dt, []);
    const {h: header, f} = frame(s);
    assert.equal(header[1], FRAME_VERSION);
    assert.equal(header[18], 1, `${id} left the test terrain`);
    const row = Array.from(f.subarray(header[19], header[19] + VEHICLE_STRIDE));
    assert(row.every(Number.isFinite), `${id} nonfinite state`);
    return row;
  }

  function run(ticks, ...args) {
    let r;
    for (let i = 0; i < ticks; i++) r = step(...args);
    return r;
  }

  function pose() {
    const {h: header, f} = frame(s);
    rigs.update(header, f, h.vehicles);
    const rig = rigs.active.values().next().value;
    assert(rig.bones.every(Number.isFinite));
    return rig;
  }

  try {
    if (enter) {
      step(BTN.INTERACT_PICKUP,0,start.yaw,start.pitch);
      assert.equal(hud(s).vehicle?.label, seat.label, `${id} failed driver entry`);
    }
    return {s, h, d, step, run, pose};
  } catch (err) {
    h.dispose();
    throw err;
  }
}

async function check(id, opts, fn) {
  const ctx = await spawn(id, opts);
  try {
    return await fn(ctx);
  } finally {
    ctx.h.dispose();
  }
}

// 1. Extracted definition invariants across all 5 alien_scout variants.
const expectedDefs = {
  ghost: {type: 1, cusp: 2.5 * Math.PI / 180, turn: 1.5, ag: 3, boost: true, regions: [5, 2, 4]},
  ghost_snow: {type: 1, cusp: 2.5 * Math.PI / 180, turn: 1.5, ag: 3, boost: true, regions: [5, 2, 4]},
  mauler: {type: 4, cusp: 2.5 * Math.PI / 180, turn: 1.7, ag: 4, boost: false, regions: [-1, -1, -1, -1]},
  wraith: {type: 3, cusp: 10.0 * Math.PI / 180, turn: 1.0, ag: 6, boost: true, regions: [-1, -1, -1, -1, -1, -1]},
  wraith_anti_air: {type: 3, cusp: 10.0 * Math.PI / 180, turn: 1.0, ag: 6, boost: true, regions: [-1, -1, -1, -1, -1, -1]},
};
for (const [id, exp] of Object.entries(expectedDefs)) {
  const d = defs.find(v => v.id === id);
  assert(d?.scout, `${id} missing d.scout`);
  const sc = d.scout;
  assert.equal(sc.control_type, exp.type, `${id} control_type`);
  close(sc.overdampen_cusp_angle, exp.cusp, 1e-5);
  close(sc.turning_scale, exp.turn, 1e-5);
  close(sc.gravity_scale, 1.0, 1e-5);
  assert.equal(Boolean(sc.unit_flags & (1 << 28)), exp.boost, `${id} boost flag`);
  assert.equal(sc.anti_gravity_points.length, exp.ag, `${id} anti_gravity_points count`);
  assert.deepEqual(sc.anti_gravity_points.map(p => p.damage_region), exp.regions, `${id} damage_region`);
  assert(sc.anti_gravity_points.every(p => p.root_node === true), `${id} root_node`);
}

// 2. Resting pose (unoccupied) vs powered hover lift-off vs power-down exit.
for (const id of ["ghost", "mauler", "wraith"]) {
  const parkedZ = await check(id, {altitude: 0.45, enter: false}, ({run}) => {
    const rest = run(90);
    assert.equal(rest[15], 0, `${id} empty vehicle should not be commanded`);
    assert(speedXY(rest) < 0.08, `${id} empty vehicle drifted: ${speedXY(rest)}`);
    assert(Math.abs(rest[8]) < 0.08, `${id} empty vehicle did not settle: vz=${rest[8]}`);
    return rest[2];
  });

  await check(id, {altitude: 0.45, enter: true}, ({s, run, step}) => {
    // Allow full powerup ramp (0.25s Ghost, 2.0s Mauler/Wraith) + hover settle.
    const hovered = run(110);
    const mask = (1 << defs.find(v => v.id === id).scout.anti_gravity_points.length) - 1;
    assert.equal(hovered[42], mask, `${id} not all anti-gravity points active (${hovered[42]} != ${mask})`);
    assert(hovered[46] > 0.9, `${id} hover fraction m_a too low: ${hovered[46]}`);
    assert(hovered[2] > parkedZ + 0.08, `${id} did not lift above parked height (${hovered[2]} vs ${parkedZ})`);
    assert(Math.abs(hovered[5]) < 0.12, `${id} excessive idle roll: ${hovered[5]}`);

    // Exit seat: vehicle powers down and settles back near parked height.
    step(BTN.INTERACT_PICKUP);
    finishSeat(s,step,[85]);
    assert(!hud(s).vehicle, `${id} failed exit`);
    const settled = run(140);
    assert(settled[2] < hovered[2] - 0.06, `${id} did not lower after driver exit (${settled[2]} vs ${hovered[2]})`);
    assert.equal(settled[15], 0, `${id} still commanded after full powerdown`);
    console.log(
      `${id} hover: parkedZ=${parkedZ.toFixed(3)} hoverZ=${hovered[2].toFixed(3)} exitZ=${settled[2].toFixed(3)} m_a=${hovered[46].toFixed(2)}`,
    );
  });
}

// 3. Ghost: forward, reverse, strafe, relative throttle, steering + banking, boost, trick/wheelie, slope scaling.
await check("ghost", {altitude: 0.55}, ({run, step, pose}) => {
  run(45);
  const fwd = run(90, 0, 1);
  assert(fwd[6] > 4.2 && fwd[6] < 5.3, `ghost forward speed ${fwd[6]}`);
  const rev = run(120, 0, -1);
  assert(rev[6] < -2.0 && rev[6] > -2.8, `ghost reverse speed ${rev[6]}`);

  // Strafe left induces +Y velocity and banking roll via anti_gravity_bank_lift.
  // Banking left tilts left.k < 0, which control_type==1 treats as downhill (+up to 33% side_limit).
  run(60);
  const strafe = run(45, 0, 0, 0, 0, -1);
  assert(strafe[7] > 2.3 && strafe[7] < 3.4, `ghost strafe speed ${strafe[7]}`);
  assert(Math.abs(strafe[5]) > 0.03, `ghost strafe did not bank: roll=${strafe[5]}`);

  // Turning while moving generates yaw angular velocity, heading change, and roll banking.
  run(50);
  const turnStart = run(15, 0, 1, 0);
  const turning = run(20, 0, 1, 0.9);
  assert(turning[3] > turnStart[3] + 0.35, `ghost failed to turn left: yaw ${turnStart[3]} -> ${turning[3]}`);
  assert(Math.abs(turning[5]) > 0.03, `ghost turn did not bank: roll=${turning[5]}`);

  // Relative throttle: look 90 deg left while holding W moves along +Y immediately.
  run(60, 0, 0, 0);
  const beforeYaw = run(20, 0, 0, 0)[3];
  const rel = run(8, 0, 1, beforeYaw + Math.PI / 2);
  assert(rel[7] > 0.5, `ghost relative throttle did not push toward facing: vy=${rel[7]}`);

  // Boost: BTN.BOOST forces forward thrust even with fwd=0 and exceeds base 5.0 WU/s.
  run(45, 0, 0, 0);
  const boosted = run(75, BTN.BOOST, 0, 0);
  assert(boosted[6] > 6.5, `ghost boost speed too low: ${boosted[6]}`);
  assert(boosted[47] > 0.9, `ghost boost fraction not active: ${boosted[47]}`);
  // Release boost: decays cleanly back down.
  const decayed = run(60, 0, 0, 0);
  assert(decayed[47] < 0.01, `ghost boost did not decay: ${decayed[47]}`);

  // Ghost trick/wheelie (BTN.JUMP while moving forward): pitches nose up and trims speed to ~0.8x.
  const normal = run(75, 0, 1, 0);
  const trick = run(45, BTN.JUMP, 1, 0);
  assert(trick[4] < normal[4] - 0.04 || trick[4] > normal[4] + 0.04, `ghost trick did not pitch: ${normal[4]} -> ${trick[4]}`);
  assert(trick[6] < normal[6] - 0.4, `ghost trick did not apply 0.8x speed trim: ${normal[6]} -> ${trick[6]}`);

  // 120 Hz presentation stays smooth & finite.
  for (let i = 0; i < 12; i++) step(0, 1, 0.4, 0, 0, 1 / 120);
  pose();
  console.log(
    `ghost: fwd=${fwd[6].toFixed(2)} rev=${rev[6].toFixed(2)} strafe=${strafe[7].toFixed(2)} boost=${boosted[6].toFixed(2)} trick=${trick[6].toFixed(2)}`,
  );
});

// Ghost slope scaling (control_type == 1): uphill speed is lower than flat speed.
const ghostFlat = await check("ghost", {grade: 0, altitude: 0.55}, ({run}) => {
  run(45);
  return run(90, 0, 1)[6];
});
const ghostUphill = await check("ghost", {grade: 0.35, altitude: 0.75}, ({run}) => {
  run(45);
  const r = run(90, 0, 1);
  return Math.hypot(r[6], r[8]);
});
assert(ghostUphill < ghostFlat - 0.5, `ghost slope scaling missing: flat=${ghostFlat} uphill=${ghostUphill}`);
console.log(`ghost slope: flat=${ghostFlat.toFixed(2)} uphill(0.35)=${ghostUphill.toFixed(2)}`);

// 4. Mauler / Brute Prowler (control_type == 4): drag + constant decel terminal velocity, no strafe, no boost.
await check("mauler", {altitude: 0.55}, ({run}) => {
  run(90);
  // Strafe non-interaction (control_type == 4 zeroes throttle.j).
  const strafe = run(45, 0, 0, 0, 0, -1);
  assert(Math.abs(strafe[7]) < 0.15, `mauler should not strafe: vy=${strafe[7]}`);

  // Forward terminal speed: MAX((0.45*v)^2, 2.5) = 10.0 => v = sqrt(10)/0.45 ~= 7.027 WU/s.
  const fwd = run(120, 0, 1);
  assert(fwd[6] > 6.6 && fwd[6] < 7.3, `mauler forward terminal speed out of range: ${fwd[6]}`);

  // Boost non-interaction (unit_flags bit 28 == 0, boost_peak_power == 0).
  const boostTry = run(45, BTN.BOOST, 1);
  assert(boostTry[47] === 0, `mauler should not boost: frac=${boostTry[47]}`);
  assert(Math.abs(boostTry[6] - fwd[6]) < 0.35, `mauler speed changed on boost: ${fwd[6]} -> ${boostTry[6]}`);

  // Reverse terminal speed: MAX((0.45*v)^2, 2.5) = 5.0 => v = -sqrt(5)/0.45 ~= -4.969 WU/s.
  const rev = run(140, 0, -1);
  assert(rev[6] < -4.5 && rev[6] > -5.3, `mauler reverse terminal speed out of range: ${rev[6]}`);

  // Coasting stops cleanly via minimum_deceleration = 2.5.
  const stopped = run(90, 0, 0);
  assert(Math.abs(stopped[6]) < 0.05, `mauler did not coast to rest: vx=${stopped[6]}`);

  // Steering turn with processed turning_scale == 1.7.
  run(50);
  const turned = run(35, 0, 1, 0.9);
  assert(turned[3] > 0.35, `mauler failed to turn: yaw=${turned[3]}`);
  console.log(`mauler: fwd=${fwd[6].toFixed(2)} rev=${rev[6].toFixed(2)} strafeVy=${strafe[7].toFixed(3)} yaw=${turned[3].toFixed(2)}`);
});

// 5. Wraith (control_type == 3): forward, reverse, strafe, turning_scale=1.0, finite boost + cooldown.
await check("wraith", {altitude: 0.55}, ({run}) => {
  run(90);
  const fwd = run(110, 0, 1);
  assert(fwd[6] > 3.4 && fwd[6] < 4.3, `wraith forward speed ${fwd[6]}`);
  const rev = run(130, 0, -1);
  assert(rev[6] < -1.2 && rev[6] > -1.8, `wraith reverse speed ${rev[6]}`);
  run(60);
  const strafe = run(75, 0, 0, 0, 0, -1);
  assert(strafe[7] > 1.3 && strafe[7] < 2.0, `wraith strafe speed ${strafe[7]}`);

  // Processed turning_scale == 1.0 (editing tag has 0.0); steering animation peaks mid-turn.
  run(50);
  const midTurn = run(8, 0, 0, 0.9);
  assert(Math.abs(midTurn[19]) > 0.2, `wraith steering animation channel inactive mid-turn: ${midTurn[19]}`);
  const turned = run(27, 0, 0, 0.9);
  assert(turned[3] > 0.35, `wraith failed to turn (turning_scale default 1.0): yaw=${turned[3]}`);

  // Finite boost (0.5s peak at 3.0x power, 0.533s decay, 3.0s dead time cooldown).
  const cruise = run(90, 0, 1, 0);
  const peak = run(16, BTN.BOOST, 1, 0);
  assert(peak[6] > cruise[6] + 2.5, `wraith boost did not surge above cruise: ${cruise[6]} -> ${peak[6]}`);
  assert(peak[47] > 0.5, `wraith boost fraction inactive at peak: ${peak[47]}`);
  // Continue holding boost past peak + decay: must enter dead_time cooldown where boost_fraction == 0.
  const cooling = run(35, BTN.BOOST, 1, 0);
  assert(cooling[47] < 0.01, `wraith boost did not enter cooldown: ${cooling[47]}`);
  console.log(
    `wraith: fwd=${fwd[6].toFixed(2)} rev=${rev[6].toFixed(2)} strafe=${strafe[7].toFixed(2)} yaw=${turned[3].toFixed(2)} boostPeak=${peak[6].toFixed(2)}`,
  );
});

// 6. Airborne tilt control & landing recovery on Ghost.
await check("ghost", {altitude: 4.5}, ({run}) => {
  const inAir = run(12, 0, 1, 0);
  assert.equal(inAir[42], 0, `ghost at z=4.5 should have 0 active anti-gravity points: ${inAir[42]}`);
  assert(inAir[46] < 0.05, `ghost airborne hover fraction should be ~0: ${inAir[46]}`);
  assert(Math.abs(inAir[4]) > 0.05, `ghost airborne throttle should pitch chassis: pitch=${inAir[4]}`);
  const landed = run(120, 0, 0, 0);
  assert.equal(landed[42], 7, `ghost did not recover anti-gravity contact after landing: ${landed[42]}`);
  assert(landed[46] > 0.85, `ghost hover fraction did not recover: ${landed[46]}`);
  assert(Math.abs(landed[8]) < 0.35, `ghost did not damp vertical bounce: vz=${landed[8]}`);
  console.log(`ghost airborne/recovery: airPitch=${inAir[4].toFixed(3)} landZ=${landed[2].toFixed(3)} landHover=${landed[46].toFixed(2)}`);
});

console.log("Alien scout passed: Ghost, Mauler, Wraith hover, powerup/down, drive, strafe, banking, boost, trick, slope, airborne recovery");
