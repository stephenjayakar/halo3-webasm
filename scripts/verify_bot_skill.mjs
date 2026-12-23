// Headless WASM verification of bot difficulty profiles:
// Check the default against explicit Normal, then test timing and difficulty
// on an unobstructed H3C1 floor and deterministic matches on the real BSPs.
import { floor } from "./vehicle_fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { frame, hud, json, bytes, transfer } from "./wasm_test.mjs";
import { UNIT_STRIDE, VEHICLE_STRIDE } from "../web/src/packs.js";

const wasmPath = process.env.H3_WASM_PATH
  ? new URL(process.env.H3_WASM_PATH, `file://${process.cwd()}/`)
  : new URL("../web/pkg/h3_sim.wasm", import.meta.url);

async function loadWasmSim(map = "guardian", bots = 0, mode = 0, seed = 117, meta = null, collision = null) {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath));
  const s = instance.exports;
  const packs = [map + "_collision.bin", map + "_meta.json", "sandbox_data.json", "models_manifest.json"];
  const ptrs = packs.map((name, i) =>
    transfer(s, i === 0 && collision ? collision : i === 1 && meta ? new TextEncoder().encode(JSON.stringify(meta)) : bytes(name)),
  );
  const result = s.sim_init(...ptrs.flat(), bots, mode, seed);
  for (const pair of ptrs) s.sim_free(...pair);
  assert.equal(
    result,
    0,
    new TextDecoder().decode(new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len())),
  );
  return s;
}

function hashFloatArray(arr) {
  const data = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

async function runCheckpointSeries(map, bots, mode, seed, ticks, difficulty = null, isolate = false) {
  const meta = isolate ? json(map + "_meta.json") : null;
  if (meta) { meta.weapons = []; meta.equipment = []; }
  const s = await loadWasmSim(map, bots, mode, seed, meta);
  if (difficulty !== null && typeof s.sim_set_bot_difficulty === "function") {
    const status = s.sim_set_bot_difficulty(difficulty);
    assert.equal(status, 0, `sim_set_bot_difficulty(${difficulty}) failed with ${status}`);
    s.sim_reset_match(bots, mode, seed);
  }
  const checkpoints = [];
  for (let t = 1; t <= ticks; t++) {
    s.sim_set_player_input(0, 0, 0, 0, 0, 0, -1, -1);
    s.sim_step(1 / 30);
    if (t === 30 || t === (isolate ? 60 : 150) || t === ticks) {
      const { h, f, u } = frame(s);
      const unitSlice = f.subarray(u, u + h[3] * UNIT_STRIDE);
      const vehSlice = h[18] > 0 ? f.subarray(h[19], h[19] + h[18] * VEHICLE_STRIDE) : new Float32Array(0);
      const H = hud(s);
      checkpoints.push({
        tick: t,
        unitCount: h[3],
        vehCount: h[18],
        unitHash: hashFloatArray(unitSlice),
        vehHash: hashFloatArray(vehSlice),
        scores: H.scoreboard.map(r => [r.kills, r.deaths, r.score]),
        killFeedLen: H.kill_feed.length,
        u1: Array.from(unitSlice.subarray(UNIT_STRIDE, UNIT_STRIDE + 5)),
      });
    }
  }
  return checkpoints;
}

for (const [label, map, bots, mode, seed] of [
  ["guardian_ffa", "guardian", 7, 0, 117],
  ["guardian_team", "guardian", 7, 1, 42],
  ["valhalla_team", "valhalla", 7, 1, 42],
]) {
  const runA = await runCheckpointSeries(map, bots, mode, seed, 300);
  const runB = await runCheckpointSeries(map, bots, mode, seed, 300);
  assert.deepEqual(runA, runB, `Default Normal determinism failed for ${label}`);
  const explicit = await runCheckpointSeries(map, bots, mode, seed, 300, 1);
  assert.deepEqual(runA, explicit, 'Default must use Normal in ' + label);
  console.log(`Normal parity OK: ${label} tick=300 unitHash=${runA.at(-1).unitHash} vehHash=${runA.at(-1).vehHash}`);
}

// 2. When ffi.rs exports sim_set_bot_difficulty, verify full WASM difficulty selection & performance ordering.
const probe = await loadWasmSim("guardian", 1, 2, 117);
assert.equal(typeof probe.sim_set_bot_difficulty, "function");

// Validation check matching ffi.rs::sim_set_bot_difficulty(level: i32) -> i32
// (0 on success for 0..=4, -1 on invalid level).
assert.equal(probe.sim_set_bot_difficulty(-1), -1);
assert.equal(probe.sim_set_bot_difficulty(-99), -1);
assert.equal(probe.sim_set_bot_difficulty(99), -1);
for (let d = 0; d <= 4; d++) {
  assert.equal(probe.sim_set_bot_difficulty(d), 0);
  assert.equal(hud(probe).bot_difficulty, d);
}
assert.equal(probe.sim_set_bot_difficulty(1), 0);

const probeEasy = await runCheckpointSeries("guardian", 5, 0, 117, 150, 0);
const probeMythic = await runCheckpointSeries("guardian", 5, 0, 117, 150, 4);
assert.notEqual(probeEasy.at(-1).unitHash, probeMythic.at(-1).unitHash, "Easy and Mythic should differ");

// Verify deterministic replay & distinct outcomes for Easy (0) .. Mythic (4).
const gMeta = json("guardian_meta.json");
// Distance alone does not establish visibility through Guardian's center.
// Isolate the bot's trigger and tracking from routing and lift timing.
const yawAB = 0;
const duelMeta = {
  ...gMeta,
  weapons: [], equipment: [], lifts: [], vehicles: [], crates: [],
  kill_drop_top_z: -30,
  spawns: [
    { ...gMeta.spawns[0], kind: "slayer_initial_spawn_point", position:[-5,0,.02], yaw: yawAB },
    { ...gMeta.spawns[1], kind: "slayer_initial_spawn_point", position:[5,0,.02], yaw: Math.PI + .9 },
  ],
};

async function measureWasmDuel(diff) {
  let dmgAt45 = 0;
  let firstDmgSum = 0;
  for (const seed of [11, 42, 117, 303]) {
    const s = await loadWasmSim("guardian", 1, 2, seed, duelMeta, floor());
    assert.equal(s.sim_set_bot_difficulty(diff), 0);
    s.sim_reset_match(1, 2, seed);
    const {f,u}=frame(s);
    assert.equal(f[u],-5,"human side of the lane");
    assert.equal(f[u+UNIT_STRIDE],5,"bot side of the lane");
    assert.equal(hud(s).player.weapon_id,"battle_rifle");
    let prev = 2.0;
    let firstTick = 150;
    for (let t = 1; t <= 120; t++) {
      const strafe = Math.floor(t / 15) % 2 === 0 ? 1 : -1;
      s.sim_set_player_input(0, strafe, yawAB, 0, 0, 0, -1, -1);
      s.sim_step(1 / 30);
      const H = hud(s);
      const cur = H.alive ? H.player.shield + H.player.body : 0;
      assert(Number.isFinite(cur), "missing player vitality");
      if (cur < prev - 1e-4) {
        if (t <= 45) dmgAt45 += prev - cur;
        if (firstTick === 150) firstTick = t;
      }
      prev = cur;
    }
    firstDmgSum += firstTick;
  }
  return { dmgAt45, firstDmgSum };
}

const wasmDuel = {};
for (const diff of [0, 1, 2, 3, 4]) {
  const a = await runCheckpointSeries("guardian", 5, 0, 117, 150, diff);
  const b = await runCheckpointSeries("guardian", 5, 0, 117, 150, diff);
  assert.deepEqual(a, b, `WASM determinism failed for diff=${diff}`);
  wasmDuel[diff] = await measureWasmDuel(diff);
}
console.log("WASM unobstructed 4-seed BR duel:", wasmDuel);
assert(wasmDuel[4].dmgAt45 > 0, "unobstructed duel must produce early damage");
assert(wasmDuel[0].firstDmgSum > wasmDuel[4].firstDmgSum, "Easy should hit later than Mythic in WASM");
assert(wasmDuel[0].dmgAt45 <= wasmDuel[4].dmgAt45, "Easy 1.5s damage should not exceed Mythic in WASM");

// Also verify Valhalla vehicle bots respond to sim_set_bot_difficulty deterministically.
const valEasyA = await runCheckpointSeries("valhalla", 7, 1, 42, 300, 0);
const valEasyB = await runCheckpointSeries("valhalla", 7, 1, 42, 300, 0);
const valMythic = await runCheckpointSeries("valhalla", 7, 1, 42, 300, 4);
assert.deepEqual(valEasyA, valEasyB, "Valhalla Easy WASM determinism failed");
assert.notEqual(valEasyA.at(-1).unitHash, valMythic.at(-1).unitHash, "Valhalla Easy and Mythic diverged");
console.log("verify_bot_skill OK");
