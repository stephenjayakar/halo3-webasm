import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSim, frame, json, hud } from "./wasm_test.mjs";
import { floor } from "./vehicle_fixture.mjs";
import { AudioEngine } from "../web/src/audio.js";
import { mixManifests } from "../web/src/match_audio.js";
import { BTN } from "../web/src/input.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "web");

const audioManifest = json("audio/manifest.json");
const matchAudioManifest = json("match_audio/manifest.json");
const vehiclesData = json("vehicles.json");
const guardianMeta = json("guardian_meta.json");
const mixedManifest = mixManifests(audioManifest, matchAudioManifest);

const clipMetaByUrl = new Map();
for (const [key, clip] of Object.entries(mixedManifest.clips)) {
  const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
  if (!clipMetaByUrl.has(url)) clipMetaByUrl.set(url, { key, clip });
}

class MockParam {
  constructor(initial = 0) {
    this.value = initial;
    this.events = [];
  }
  setValueAtTime(value, time) {
    this.value = value;
    this.events.push({ op: "setValueAtTime", value, time });
  }
  setTargetAtTime(target, time, timeConstant) {
    this.value = target;
    this.events.push({ op: "setTargetAtTime", target, time, timeConstant });
  }
  cancelScheduledValues(time) {
    this.events.push({ op: "cancelScheduledValues", time });
  }
}

class MockGain {
  constructor(ctx) {
    this.ctx = ctx;
    this.gain = new MockParam(1);
    this.outputs = [];
  }
  connect(dest) {
    this.outputs.push(dest);
    return dest;
  }
  disconnect() {
    this.outputs.length = 0;
  }
}

class MockPanner {
  constructor(ctx) {
    this.ctx = ctx;
    this.pan = new MockParam(0);
    this.outputs = [];
  }
  connect(dest) {
    this.outputs.push(dest);
    return dest;
  }
  disconnect() {
    this.outputs.length = 0;
  }
}

class MockSource {
  constructor(ctx, id) {
    this.ctx = ctx;
    this.id = id;
    this.buffer = null;
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.playbackRate = new MockParam(1);
    this.onended = null;
    this.outputs = [];
    this.started = false;
    this.stopped = false;
    this.ended = false;
    this.disconnected = false;
    this.startTime = null;
    this.stopTime = null;
  }
  connect(dest) {
    this.outputs.push(dest);
    return dest;
  }
  disconnect() {
    this.disconnected = true;
    this.outputs.length = 0;
  }
  start(when = 0) {
    this.started = true;
    this.startTime = when;
    let gainNode = null;
    let pannerNode = null;
    const queue = [...this.outputs];
    const seen = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      if (node instanceof MockGain && node !== this.ctx.masterNode && !gainNode) gainNode = node;
      if (node instanceof MockPanner && !pannerNode) pannerNode = node;
      if (node.outputs) queue.push(...node.outputs);
    }
    this.ctx.starts.push({
      id: this.id,
      source: this,
      url: this.buffer?.url ?? null,
      file: this.buffer?.file ?? null,
      duration: this.buffer?.duration ?? 0,
      channels: this.buffer?.numberOfChannels ?? 0,
      startTime: when,
      gainNode,
      pannerNode,
      initialPan: pannerNode ? pannerNode.pan.value : null,
      loop: this.loop,
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
    });
  }
  stop(when = 0) {
    if (this.stopped) return;
    this.stopped = true;
    this.stopTime = when;
    if (when <= this.ctx.currentTime) {
      this.fireEnded();
    } else {
      this.ctx.scheduledStops.push({ src: this, when });
    }
  }
  fireEnded() {
    if (this.ended) return;
    this.ended = true;
    if (typeof this.onended === "function") this.onended();
  }
}

class MockCtx {
  constructor() {
    this.currentTime = 0;
    this.state = "running";
    this.destination = { kind: "destination" };
    this.masterNode = null;
    this.sources = [];
    this.starts = [];
    this.scheduledStops = [];
    this._nextId = 1;
  }
  async resume() {
    this.state = "running";
  }
  createGain() {
    const g = new MockGain(this);
    if (!this.masterNode) this.masterNode = g;
    return g;
  }
  createStereoPanner() {
    return new MockPanner(this);
  }
  createBufferSource() {
    const src = new MockSource(this, this._nextId++);
    this.sources.push(src);
    return src;
  }
  async decodeAudioData(ab) {
    const meta = ab.__h3Meta ?? {};
    return {
      url: meta.url ?? null,
      file: meta.file ?? null,
      duration: meta.duration ?? 0.5,
      sampleRate: meta.rate ?? 48000,
      numberOfChannels: meta.channels ?? 1,
    };
  }
  advance(dtSec) {
    this.currentTime += dtSec;
    for (let i = this.scheduledStops.length - 1; i >= 0; i--) {
      if (this.scheduledStops[i].when <= this.currentTime + 1e-6) {
        const { src } = this.scheduledStops.splice(i, 1)[0];
        src.fireEnded();
      }
    }
  }
}

async function createHarness(metaOverride = null) {
  let ctx = null;
  let perfMs = 0;
  const realPerf = performance.now.bind(performance);
  globalThis.performance.now = () => perfMs;
  globalThis.window = {
    AudioContext: class extends MockCtx {
      constructor() {
        super();
        ctx = this;
      }
    },
  };
  globalThis.fetch = async (url) => {
    const fp = path.join(WEB_DIR, url.slice(1));
    const raw = fs.readFileSync(fp);
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const entry = clipMetaByUrl.get(url);
    ab.__h3Meta = {
      url,
      file: path.basename(url),
      duration: entry?.clip?.duration ?? 0.5,
      channels: entry?.clip?.channels ?? 1,
      rate: entry?.clip?.rate ?? 48000,
    };
    return { ok: true, status: 200, async arrayBuffer() { return ab; } };
  };

  const engine = new AudioEngine();
  const meta = metaOverride || { crates: [], lifts: [] };
  await engine.init(audioManifest, matchAudioManifest, vehiclesData.classes, meta);
  engine.unlock();
  await engine.preloading;
  // Preload all deployed equipment clips so synchronous assertions see deterministic start ticks.
  for (const clip of Object.values(matchAudioManifest.clips)) {
    const url = matchAudioManifest.base_url + clip.file;
    await engine._loadFile(url);
  }
  return {
    engine,
    get ctx() { return ctx; },
    stepTime(dtSec) {
      perfMs += dtSec * 1000;
      ctx.advance(dtSec);
    },
    restore() {
      globalThis.performance.now = realPerf;
    },
  };
}

function buildEquipFrame(rows) {
  const hdr = new Uint32Array(20);
  hdr[9] = rows.length;
  hdr[10] = 0;
  hdr[16] = 0;
  hdr[17] = 0;
  const f = new Float32Array(rows.length * 10);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = i * 10;
    f[o + 0] = r.pos[0];
    f[o + 1] = r.pos[1];
    f[o + 2] = r.pos[2];
    f[o + 3] = r.yaw ?? 0;
    f[o + 4] = r.kind;
    f[o + 5] = r.radius ?? 2.0;
    f[o + 6] = r.rem ?? 15.0;
    f[o + 7] = 0;
    f[o + 8] = r.active ? 1.0 : 0.0;
    f[o + 9] = r.handle ?? (i + 1);
  }
  return { hdr, f };
}

const IDLE_HUD = { player: { weapon_id: "assault_rifle", zoom_level: -1, camo_active: false }, vehicle: null };

async function runCheck(name, fn) {
  const summary = await fn();
  console.log(`PASS  ${name}${summary ? ` — ${summary}` : ""}`);
}

// 1. Live WASM Radar Jammer: throw -> immediate sim-presence loop (active=0) -> 18s windup -> 20s expiry stop
await runCheck("wasm_jammer_throw_presence_windup_and_expiry", async () => {
  const meta = structuredClone(guardianMeta);
  meta.spawns = [{ ...meta.spawns[0], position: [0, 0, 0], facing: 0 }];
  meta.weapons = [];
  meta.equipment = [];
  meta.crates = [];
  meta.lifts = [];
  meta.vehicles = [];
  meta.kill_drop_top_z = -20;

  const sim = await loadSim("guardian", 0, 0, 117, meta, floor());
  const jammerSlot = hud(sim).equipment_catalog.findIndex((e) => e.id === "jammer");
  assert(jammerSlot >= 0, "Missing jammer in equipment_catalog");

  const h = await createHarness(meta);
  const dt = 1 / 30;
  try {
    const stepSim = (btn = 0, give = -1, yaw = 0, pitch = 0.1) => {
      sim.sim_set_player_input(0, 0, yaw, pitch, btn, 0, -1, give);
      sim.sim_step(dt);
      const hd = hud(sim);
      const fr = frame(sim);
      h.stepTime(dt);
      h.engine.match.update(hd, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
      h.engine.playEvents(hd.audio_events, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3]);
      return { hd, fr };
    };

    for (let i = 0; i < 26; i++) stepSim();
    stepSim(0, jammerSlot);
    h.ctx.starts.length = 0;

    let res = stepSim(BTN.USE_EQUIPMENT);
    let spawnTick = -1;
    let firstRow = null;
    for (let i = 0; i < 30; i++) {
      if (res.fr.h[9] > 0) {
        spawnTick = i;
        firstRow = Array.from(res.fr.f.subarray(res.fr.h[10], res.fr.h[10] + 10));
        break;
      }
      res = stepSim();
    }
    assert(firstRow, "Jammer did not spawn into H3RF");
    assert.equal(firstRow[4], 7, "H3RF kind must be 7 (jammer)");
    assert(firstRow[9] > 0 && Number.isInteger(firstRow[9]), `H3RF handle id row[9] must be positive integer, got ${firstRow[9]}`);
    assert.equal(firstRow[8], 0, "Jammer must initially be airborne (legacy active=0)");

    // Throw cue: stereo jammer_arm.sound (FSB 4343)
    const armStarts = h.ctx.starts.filter((s) => s.file === "jammer.ogg");
    assert.equal(armStarts.length, 1, "Expected exactly 1 jammer_arm throw start");
    assert.equal(armStarts[0].channels, 2, "jammer_arm must be stereo");

    // Attached loop MUST start immediately on sim presence while legacy active=0
    const loopStarts = h.ctx.starts.filter((s) => s.file === "jammer_loop.ogg");
    assert.equal(loopStarts.length, 1, "jammer_loop must start immediately on sim presence even when active=0");
    assert.equal(loopStarts[0].loop, true);
    assert(h.engine.getStats().loops.includes("jammer_loop"), "getStats().loops must include jammer_loop");

    // Step across the full 20s lifetime (600 ticks): verify 18s windup fires ONCE and expiry stops loop
    let windupTick = -1;
    let expiryTick = -1;
    for (let t = 1; t <= 615; t++) {
      res = stepSim();
      const windups = h.ctx.starts.filter((s) => s.file === "jammer_windup.ogg");
      if (windups.length > 0 && windupTick === -1) windupTick = t;
      if (res.fr.h[9] === 0 && expiryTick === -1) {
        expiryTick = t;
        break;
      }
    }
    assert(windupTick >= 530 && windupTick <= 550, `Expected jammer_windup around 18s (tick ~540), got tick ${windupTick}`);
    const windups = h.ctx.starts.filter((s) => s.file === "jammer_windup.ogg");
    assert.equal(windups.length, 1, "jammer_windup must play exactly once");
    assert.equal(windups[0].channels, 2, "jammer_windup must be stereo");
    assert(expiryTick >= 595 && expiryTick <= 605, `Expected expiry around 20s (tick ~600), got ${expiryTick}`);
    assert.equal(h.engine.match.loops.size, 0, "jammer_loop must stop on expiry");
    assert.equal(loopStarts[0].source.stopped, true, "jammer_loop BufferSource must be stopped on expiry");

    return `spawn@${spawnTick} (active=0, handle=${firstRow[9]}), windup@${windupTick}, stop@${expiryTick}`;
  } finally {
    h.restore();
  }
});

// 2. Live WASM Radar Jammer: early destruction by gunfire stops loop immediately & suppresses 18s windup
await runCheck("wasm_jammer_destroy_and_reset_cleanup", async () => {
  const meta = structuredClone(guardianMeta);
  meta.spawns = [{ ...meta.spawns[0], position: [0, 0, 0], facing: 0 }];
  meta.weapons = [];
  meta.equipment = [];
  meta.crates = [];
  meta.lifts = [];
  meta.vehicles = [];
  meta.kill_drop_top_z = -20;

  const sim = await loadSim("guardian", 0, 0, 117, meta, floor());
  const jammerSlot = hud(sim).equipment_catalog.findIndex((e) => e.id === "jammer");
  const h = await createHarness(meta);
  const dt = 1 / 30;
  try {
    const stepSim = (btn = 0, give = -1, yaw = 0, pitch = 0.1) => {
      sim.sim_set_player_input(0, 0, yaw, pitch, btn, 0, -1, give);
      sim.sim_step(dt);
      const hd = hud(sim);
      const fr = frame(sim);
      h.stepTime(dt);
      h.engine.match.update(hd, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
      h.engine.playEvents(hd.audio_events, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3]);
      return { hd, fr };
    };

    for (let i = 0; i < 26; i++) stepSim();
    stepSim(0, jammerSlot);
    stepSim(BTN.USE_EQUIPMENT);
    let fr = frame(sim);
    for (let i = 0; i < 40; i++) fr = stepSim().fr;
    assert.equal(fr.h[9], 1, "Jammer should be active on floor");
    assert.equal(h.engine.match.loops.size, 1, "Jammer loop must be running");
    const activeSrc = Array.from(h.engine.match.loops.values())[0].src;

    const p = Array.from(fr.f.subarray(fr.h[10], fr.h[10] + 10));
    const [a, b] = json("sandbox_data.json").equipment.jammer.damage_pill;
    const center = p.slice(0, 3).map((v, i) => v + (a[i] + b[i]) / 2);
    const pitch = Math.atan2(center[2] - fr.cam[2], center[0] - fr.cam[0]);
    for (let i = 0; i < 36 && fr.h[9] > 0; i++) fr = stepSim(BTN.FIRE_PRIMARY, -1, 0, pitch).fr;

    assert.equal(fr.h[9], 0, "Jammer must be destroyed by gunfire");
    assert.equal(h.engine.match.loops.size, 0, "Jammer loop must stop on destroy");
    assert.equal(activeSrc.stopped, true, "Jammer loop source must be stopped on destroy");
    assert.equal(
      h.ctx.starts.filter((s) => s.file === "jammer_windup.ogg").length,
      0,
      "Destroyed jammer must never play 18s windup"
    );

    // Redeploy and test beginMatch() / sim_reset_match() hard cleanup
    stepSim(0, jammerSlot);
    stepSim(BTN.USE_EQUIPMENT);
    for (let i = 0; i < 24 && frame(sim).h[9] === 0; i++) stepSim();
    assert.equal(h.engine.match.loops.size, 1, "Redeployed jammer loop must be active before reset");
    const preResetSrc = Array.from(h.engine.match.loops.values())[0].src;

    h.engine.beginMatch();
    assert.equal(sim.sim_reset_match(0, 0, 117), 0);
    assert.equal(h.engine.match.loops.size, 0, "beginMatch() must clear all loops");
    assert.equal(h.engine.match.equipState.size, 0, "beginMatch() must clear equipState");
    assert.equal(preResetSrc.stopped, true, "beginMatch() must stop active loop source");

    return "gunfire destroy stopped loop w/o windup + beginMatch/sim_reset_match clean";
  } finally {
    h.restore();
  }
});

// 3. Spatial panning, H3 distance attenuation & culling, and mute/unmute
await runCheck("spatial_pan_distance_and_mute", async () => {
  const h = await createHarness();
  try {
    const eye = [0, 0, 0];
    const yaw = 0; // looking +X, right is -Y

    // Right of listener (y = -4 -> pan = +1), dist = 4 WU (within [3, 12] WU)
    const fRight = buildEquipFrame([{ kind: 7, pos: [0, -4, 0], active: false, handle: 10, rem: 19.5 }]);
    h.engine.match.update(IDLE_HUD, eye, yaw, fRight.hdr, fRight.f);
    assert.equal(h.engine.match.loops.size, 1);
    const loopItem = h.engine.match.loops.get("eq:10:loop");
    assert(loopItem, "Expected eq:10:loop");
    assert(loopItem.panner.pan.value > 0.9, `Right emitter must pan right (+1), got ${loopItem.panner.pan.value}`);
    const nearGain = loopItem.volumeTarget;
    assert(nearGain > 0 && nearGain < 0.001, `jammer_loop -64 dB gain expected (~0.000631*att), got ${nearGain}`);

    // Left of listener (y = +8 -> pan = -1), dist = 8 WU -> quieter than 4 WU
    const fLeft = buildEquipFrame([{ kind: 7, pos: [0, 8, 0], active: false, handle: 10, rem: 19.4 }]);
    h.engine.match.update(IDLE_HUD, eye, yaw, fLeft.hdr, fLeft.f);
    assert(loopItem.panner.pan.value < -0.9, `Left emitter must pan left (-1), got ${loopItem.panner.pan.value}`);
    assert(loopItem.volumeTarget < nearGain, "Further emitter (8 WU) must be quieter than nearer (4 WU)");

    // Beyond max_distance (13 > 12 WU) -> culled & retired
    const fFar = buildEquipFrame([{ kind: 7, pos: [13, 0, 0], active: false, handle: 10, rem: 19.3 }]);
    h.engine.match.update(IDLE_HUD, eye, yaw, fFar.hdr, fFar.f);
    assert.equal(h.engine.match.loops.size, 0, "Jammer beyond 12 WU must be culled");

    // Back in range -> restarts cleanly, then mute stops & blocks new starts
    const fBack = buildEquipFrame([{ kind: 7, pos: [2, 0, 0], active: false, handle: 10, rem: 19.2 }]);
    h.engine.match.update(IDLE_HUD, eye, yaw, fBack.hdr, fBack.f);
    assert.equal(h.engine.match.loops.size, 1);
    const preMuteSrc = h.engine.match.loops.get("eq:10:loop").src;

    h.engine.setMuted(true);
    assert.equal(h.engine.match.loops.size, 0, "setMuted(true) must stop all loops");
    assert.equal(preMuteSrc.stopped, true);
    const startsWhileMutedBefore = h.ctx.starts.length;
    h.engine.match.update(IDLE_HUD, eye, yaw, fBack.hdr, fBack.f);
    assert.equal(h.ctx.starts.length, startsWhileMutedBefore, "Muted update must not start any source");

    h.engine.setMuted(false);
    h.engine.match.update(IDLE_HUD, eye, yaw, fBack.hdr, fBack.f);
    assert.equal(h.engine.match.loops.size, 1, "Unmuting must resume active equipment loop");

    return "pan +1/-1, H3 distance attenuation & 12 WU cull, mute/unmute clean";
  } finally {
    h.restore();
  }
});

// 4. Co-located equipment instances (identical position & kind, distinct handle IDs)
await runCheck("colocated_equipment_handle_isolation", async () => {
  const h = await createHarness();
  try {
    const eye = [0, 0, 0];
    const pos = [4, 0, 0];

    // Two Radar Jammers at identical coordinates
    const bothJammers = buildEquipFrame([
      { kind: 7, pos, active: false, handle: 101, rem: 19.5 },
      { kind: 7, pos, active: false, handle: 102, rem: 19.5 },
    ]);
    h.engine.match.update(IDLE_HUD, eye, 0, bothJammers.hdr, bothJammers.f);
    assert.equal(h.engine.match.loops.size, 2, "Co-located jammers must own 2 independent loop tracks");
    const src101 = h.engine.match.loops.get("eq:101:loop").src;
    const src102 = h.engine.match.loops.get("eq:102:loop").src;
    assert.notEqual(src101.id, src102.id);

    // Destroy handle 101 while handle 102 remains at the exact same position (and shifts to array index 0!)
    const only102 = buildEquipFrame([{ kind: 7, pos, active: false, handle: 102, rem: 19.4 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, only102.hdr, only102.f);
    assert.equal(src101.stopped, true, "Destroyed co-located handle 101 must stop");
    assert.equal(src102.stopped, false, "Surviving co-located handle 102 must NOT stop");
    assert.equal(h.engine.match.loops.get("eq:102:loop").src.id, src102.id, "Handle 102 must keep exact same source without restart");

    // Destroy handle 102
    const empty = buildEquipFrame([]);
    h.engine.match.update(IDLE_HUD, eye, 0, empty.hdr, empty.f);
    assert.equal(src102.stopped, true);
    assert.equal(h.engine.match.loops.size, 0);

    // Two co-located Power Drains: destroying one plays track1_out ONCE while the second continues uninterrupted
    h.ctx.starts.length = 0;
    const bothPd = buildEquipFrame([
      { kind: 2, pos: [3, 0, 0], active: false, handle: 201, rem: 10.0 },
      { kind: 2, pos: [3, 0, 0], active: false, handle: 202, rem: 10.0 },
    ]);
    h.engine.match.update(IDLE_HUD, eye, 0, bothPd.hdr, bothPd.f);
    assert.equal(h.engine.match.loops.size, 4, "2 co-located powerdrains = 4 tracks (track1+track2 each)");
    const pd202T1 = h.engine.match.loops.get("eq:202:track1").src;
    const pd202T2 = h.engine.match.loops.get("eq:202:track2").src;

    const only202 = buildEquipFrame([{ kind: 2, pos: [3, 0, 0], active: false, handle: 202, rem: 9.9 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, only202.hdr, only202.f);
    assert.equal(h.engine.match.loops.size, 2);
    assert.equal(pd202T1.stopped, false);
    assert.equal(pd202T2.stopped, false);
    assert.equal(
      h.ctx.starts.filter((s) => s.file === "powerdrain_loop_track1_out.ogg").length,
      1,
      "Destroyed co-located powerdrain 201 must trigger track1 out impulse once"
    );

    // Walking out of range of 202 (still alive in H3RF) must retire loops WITHOUT triggering track1_out
    const far202 = buildEquipFrame([{ kind: 2, pos: [15, 0, 0], active: false, handle: 202, rem: 9.8 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, far202.hdr, far202.f);
    assert.equal(h.engine.match.loops.size, 0, "Powerdrain beyond 10 WU must retire loops");
    assert.equal(
      h.ctx.starts.filter((s) => s.file === "powerdrain_loop_track1_out.ogg").length,
      1,
      "Walking out of range of alive powerdrain must NOT fire track1 out impulse"
    );

    return "2x jammer & 2x powerdrain co-located isolation, out-on-destroy vs no-out-on-range-cull";
  } finally {
    h.restore();
  }
});

// 5. All 9 equipment kinds (0..8) + absent/unknown kind zero-fake-sound check
await runCheck("all_9_equipment_kinds_and_no_fake_sounds", async () => {
  const h = await createHarness();
  try {
    const eye = [0, 0, 0];

    // Kind 0: Bubble Shield — interior (0.5 WU) vs exterior (5.0 WU) dual-track crossfade + 0.5s delayed bubbleshield_in
    h.ctx.starts.length = 0;
    const bsIn = buildEquipFrame([{ kind: 0, pos: [0.5, 0, 0], active: false, handle: 300, rem: 20.0 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, bsIn.hdr, bsIn.f);
    assert(h.engine.match.loops.has("eq:300:inner"), "Inside bubble (0.5 WU) must start inner track2");
    assert(!h.engine.match.loops.has("eq:300:outer"), "Inside bubble (0.5 WU <= silence_distance 1.0) must cull outer track1");

    const bsOut = buildEquipFrame([{ kind: 0, pos: [5.0, 0, 0], active: false, handle: 300, rem: 19.4 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, bsOut.hdr, bsOut.f);
    assert(h.engine.match.loops.has("eq:300:outer"), "Outside bubble (5.0 WU) must start outer track1");
    assert(!h.engine.match.loops.has("eq:300:inner"), "Outside bubble (5.0 WU > 1.75) must retire inner track2");
    assert.equal(
      h.ctx.starts.filter((s) => s.file === "bubbleshield_in.ogg").length,
      1,
      "Bubble shield active.effect 0.5s delayed track1/in cue must fire once"
    );
    h.engine.match.stop();

    // Kind 1: Regenerator — in -> seamless loop scheduled at now + in.duration on active=0
    h.ctx.starts.length = 0;
    const reg = buildEquipFrame([{ kind: 1, pos: [3, 0, 0], active: false, handle: 301, rem: 15.0 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, reg.hdr, reg.f);
    const regIn = h.ctx.starts.find((s) => s.file === "regenerator_loop_in.ogg");
    const regLp = h.ctx.starts.find((s) => s.file === "regenerator_loop.ogg");
    assert(regIn && regLp, "Regenerator must start in + scheduled loop on sim presence");
    assert(Math.abs(regLp.startTime - (regIn.startTime + regIn.duration)) < 1e-4, "Regenerator loop must chain sample-accurately after in");
    h.engine.match.stop();

    // Kind 3: Grav Lift — deploy shared with in (no double play on throw tick) + gravlift_up_in once on active=1
    h.ctx.starts.length = 0;
    const gl0 = buildEquipFrame([{ kind: 3, pos: [2, 0, 0], active: false, handle: 303, rem: 15.0 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, gl0.hdr, gl0.f);
    h.engine.playEvents([{ key: "gravlift", pos: null, gain: 0.85 }], eye, 0);
    assert.equal(
      h.ctx.starts.filter((s) => s.file === "gravlift.ogg").length,
      1,
      "gravlift_deploy must play ONCE (not doubled between gravlift_loop in and throw event)"
    );
    assert(h.engine.match.loops.has("eq:303:loop"), "gravlift_loop must start on sim presence");
    assert.equal(h.ctx.starts.filter((s) => s.file === "gravlift_up_in.ogg").length, 0, "gravlift_up_in must wait for active=1");

    const gl1 = buildEquipFrame([{ kind: 3, pos: [2, 0, 0], active: true, handle: 303, rem: 14.4 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, gl1.hdr, gl1.f);
    assert.equal(h.ctx.starts.filter((s) => s.file === "gravlift_up_in.ogg").length, 1, "gravlift_up_in must play once on active rising edge");
    h.engine.match.update(IDLE_HUD, eye, 0, gl1.hdr, gl1.f);
    assert.equal(h.ctx.starts.filter((s) => s.file === "gravlift_up_in.ogg").length, 1, "gravlift_up_in must not re-fire");
    h.engine.match.stop();

    // Kind 4: Trip Mine — 1.0s delayed beep + immediate loop, early destroy cancels unstarted beep
    h.ctx.starts.length = 0;
    const tm = buildEquipFrame([{ kind: 4, pos: [3, 0, 0], active: false, handle: 304, rem: 60.0 }]);
    h.engine.match.update(IDLE_HUD, eye, 0, tm.hdr, tm.f);
    const tmBeep = h.ctx.starts.find((s) => s.file === "tripmine_beep_loop.ogg");
    const tmLoop = h.ctx.starts.find((s) => s.file === "tripmine_loop.ogg");
    assert(tmBeep && tmLoop, "Trip Mine must start beep (delayed 1s) + loop on sim presence");
    assert(Math.abs(tmBeep.startTime - (h.ctx.currentTime + 1.0)) < 1e-4, "tripmine_beep must be delayed by 1.0s");
    h.stepTime(0.3);
    const empty = buildEquipFrame([]);
    h.engine.match.update(IDLE_HUD, eye, 0, empty.hdr, empty.f);
    assert.equal(tmBeep.source.stopped, true, "Early destroyed tripmine must cancel scheduled beep");
    assert.equal(tmBeep.source.disconnected, true, "Unstarted scheduled beep must be disconnected on early destroy");

    // Kind 5: Deployable Cover & Kind 6: Superflare
    h.ctx.starts.length = 0;
    const icSf = buildEquipFrame([
      { kind: 5, pos: [3, 0, 0], active: false, handle: 305, rem: 20.0 },
      { kind: 6, pos: [5, 0, 0], active: false, handle: 306, rem: 10.0 },
    ]);
    h.engine.match.update(IDLE_HUD, eye, 0, icSf.hdr, icSf.f);
    assert(h.engine.match.loops.has("eq:305:loop"), "instantcover_loop must start on sim presence");
    assert(h.engine.match.loops.has("eq:306:loop"), "superflare_loop must start on sim presence");
    h.engine.match.stop();

    // Kind 8: Auto-Turret & unknown kind 99 — ZERO fake loops when absent in tags
    h.ctx.starts.length = 0;
    const noLoop = buildEquipFrame([
      { kind: 8, pos: [3, 0, 0], active: true, handle: 308, rem: 30.0 },
      { kind: 99, pos: [3, 0, 0], active: true, handle: 399, rem: 10.0 },
    ]);
    h.engine.match.update(IDLE_HUD, eye, 0, noLoop.hdr, noLoop.f);
    assert.equal(h.engine.match.loops.size, 0, "Auto-turret and unknown kinds must NOT start fake loops");
    assert.equal(h.ctx.starts.length, 0, "Auto-turret and unknown kinds must NOT emit fake sounds");

    // Auto-turret throw cue plays authentic stereo autoturret_deploy.sound
    h.engine.playEvents([{ key: "autoturret", pos: [3, 0, 0], gain: 0.85 }], eye, 0);
    const atStarts = h.ctx.starts.filter((s) => s.file === "autoturret.ogg");
    assert.equal(atStarts.length, 1);
    assert.equal(atStarts[0].channels, 2, "autoturret_deploy must be stereo");

    return "kinds 0..8 verified (bubble in/out, regen in->loop, gravlift dedup+up, tripmine 1s cancel, cover, flare, autoturret=0 fake loops)";
  } finally {
    h.restore();
  }
});

console.log("\nAll deployed equipment audio verification checks PASSED.");
