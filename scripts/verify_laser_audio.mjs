import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSim, frame, json, hud } from "./wasm_test.mjs";
import {
  AudioEngine,
  calculateFancyDistanceAttenuation,
  calculateSimpleDistanceAttenuation,
} from "../web/src/audio.js";
import { mixManifests } from "../web/src/match_audio.js";
import { BTN } from "../web/src/input.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "web");

const audioManifest = json("audio/manifest.json");
const matchAudioManifest = json("match_audio/manifest.json");
const sandboxData = json("sandbox_data.json");
const vehiclesData = json("vehicles.json");
const guardianMeta = json("guardian_meta.json");
const mixedManifest = mixManifests(audioManifest, matchAudioManifest);
const weaponIds = Object.keys(sandboxData.weapons);
const LASER_IDX = weaponIds.indexOf("spartan_laser");
const AR_IDX = weaponIds.indexOf("assault_rifle");
assert(LASER_IDX >= 0 && AR_IDX >= 0, "Missing spartan_laser or assault_rifle in sandbox_data.json");

const clipMetaByUrl = new Map();
for (const [key, clip] of Object.entries(mixedManifest.clips)) {
  const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
  if (!clipMetaByUrl.has(url)) clipMetaByUrl.set(url, { key, clip });
}
for (const [key, clip] of Object.entries(audioManifest.clips)) {
  const url = `/assets/audio/${clip.file}`;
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
    this.startTime = null;
    this.stopTime = null;
    this.disconnected = false;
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
      duration: this.buffer?.duration ?? 0,
      channels: this.buffer?.numberOfChannels ?? 0,
      startTime: when,
      playbackRate: this.playbackRate.value,
      gainNode,
      initialGain: gainNode ? gainNode.gain.value : null,
      pannerNode,
      panValue: pannerNode ? pannerNode.pan.value : null,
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
    for (const src of this.sources) {
      if (
        src.started &&
        !src.ended &&
        !src.loop &&
        src.startTime + (src.buffer?.duration ?? 0) / Math.max(0.01, src.playbackRate.value) <=
          this.currentTime + 1e-6
      ) {
        src.fireEnded();
      }
    }
  }
}

function setupEnv(withMatch = true) {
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
      file: entry?.clip?.file ?? path.basename(url),
      duration: entry?.clip?.duration ?? 0.5,
      channels: entry?.clip?.channels ?? 1,
      rate: entry?.clip?.rate ?? 48000,
    };
    return { ok: true, status: 200, async arrayBuffer() { return ab; } };
  };
  return {
    get ctx() { return ctx; },
    stepTime(dtSec) {
      perfMs += dtSec * 1000;
      ctx?.advance(dtSec);
    },
    restore() {
      globalThis.performance.now = realPerf;
    },
    async createEngine() {
      const engine = new AudioEngine();
      if (withMatch) {
        await engine.init(audioManifest, matchAudioManifest, vehiclesData.classes, guardianMeta);
      } else {
        await engine.init(audioManifest);
      }
      engine.unlock();
      await engine._preloadAll();
      return engine;
    },
  };
}

const sim = await loadSim("guardian", 0, 4, 117);
const yaw = frame(sim).cam[3];
const stepSim = (buttons = 0, give = -1) => {
  sim.sim_set_player_input(0, 0, yaw, 0, buttons, 0, give, -1);
  sim.sim_step(1 / 30);
  return hud(sim);
};

function equipLaserClean(engine, env) {
  sim.sim_reset_match(0, 4, 117);
  engine.beginMatch();
  const g = stepSim(0, LASER_IDX);
  let fr = frame(sim);
  let eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
  engine.match.update(g, eye, fr.cam[3], fr.h, fr.f);
  engine.playEvents(g.audio_events, eye, fr.cam[3]);
  for (let i = 0; i < 35; i++) {
    const h = stepSim();
    fr = frame(sim);
    eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
    engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
    engine.playEvents(h.audio_events, eye, fr.cam[3]);
    env.stepTime(1 / 30);
  }
  const readyCount = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_ready")).length;
  assert(readyCount >= 1, "Equipping Spartan Laser must trigger spartan_laser_ready");
  env.ctx.starts.length = 0;
}

function feedRealTick(engine, env, buttons = 0, give = -1) {
  const h = stepSim(buttons, give);
  const fr = frame(sim);
  const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
  engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
  engine.playEvents(h.audio_events, eye, fr.cam[3]);
  env.stepTime(1 / 30);
  return h;
}

// 1. Halo 3 Spartan Laser distance attenuation parity (fire, overheat, charge, lod_far)
assert.equal(calculateSimpleDistanceAttenuation(2, 30, 0), 1);
assert.equal(calculateSimpleDistanceAttenuation(2, 30, 30), 0);
assert.equal(calculateSimpleDistanceAttenuation(8, 65, 8), 1);
assert.equal(calculateSimpleDistanceAttenuation(8, 65, 65), 0);
assert.equal(calculateSimpleDistanceAttenuation(3, 25, 25), 0);
assert.equal(calculateFancyDistanceAttenuation(6, 45, 50, 100, 0), 0);
assert.equal(calculateFancyDistanceAttenuation(6, 45, 50, 100, 6), 0);
assert.equal(calculateFancyDistanceAttenuation(6, 45, 50, 100, 45), 1);
assert.equal(calculateFancyDistanceAttenuation(6, 45, 50, 100, 50), 1);
assert.equal(calculateFancyDistanceAttenuation(6, 45, 50, 100, 100), 0);

// 2. Real release WASM: early charge cancel, weapon-swap interrupt, arsenal give interrupt, zoom cues, pause/mute
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    equipLaserClean(engine, env);

    // 2a. Zoom in / zoom out on Spartan Laser
    feedRealTick(engine, env, BTN.ZOOM);
    feedRealTick(engine, env, 0);
    feedRealTick(engine, env, BTN.ZOOM);
    feedRealTick(engine, env, 0);
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("spartan_laser_zoom_in")).length, 1);
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("spartan_laser_zoom_out")).length, 1);
    env.ctx.starts.length = 0;

    // 2b. Charge for 25 ticks (~0.83s), then release trigger early -> charge_in stops, loop retired, charge_out plays ONCE, NO fire
    for (let t = 0; t < 40; t++) {
      feedRealTick(engine, env, t < 25 ? BTN.FIRE_PRIMARY : 0);
    }
    const inS = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_in.ogg"));
    const loopS = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_loop.ogg"));
    const outS = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg"));
    const fireS = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_fire_main") || s.url.includes("spartan_laser_overheat"));
    assert.equal(inS.length, 1, "Cancel cycle must start charge_in once");
    assert.equal(loopS.length, 1, "Cancel cycle must queue charge_loop once");
    assert.equal(outS.length, 1, "Cancel cycle must play charge_out once");
    assert.equal(fireS.length, 0, "Early cancel must NOT play firing burst");
    assert.equal(inS[0].channels, 2);
    assert(inS[0].duration > 4.7, "charge_in must be FSB 9226 (4.775s), not 9227");
    assert(Math.abs(loopS[0].startTime - (inS[0].startTime + inS[0].duration)) < 1e-6, "loop must queue after in.duration");
    assert(inS[0].source.stopped && inS[0].source.ended, "charge_in must be retired immediately on cancel (fade_out=0)");
    assert(loopS[0].source.disconnected && loopS[0].source.ended, "charge_loop must be retired before audible start on cancel");
    assert(Math.abs(inS[0].initialGain - 0.7 * 10 ** (-5 / 20)) < 1e-4, `charge_in gain mismatch: ${inS[0].initialGain}`);
    assert(Math.abs(outS[0].initialGain - 0.7 * 10 ** (-5 / 20)) < 1e-4, `charge_out gain mismatch: ${outS[0].initialGain}`);
    assert.equal(engine.laser.charges.size, 0);
    assert.equal(engine.activeVoices, 0);

    // 2c. Interrupt mid-charge via weapon swap (BTN.SWITCH_WEAPON)
    env.ctx.starts.length = 0;
    for (let t = 0; t < 20; t++) {
      const btn = t < 12 ? BTN.FIRE_PRIMARY : t === 12 ? BTN.SWITCH_WEAPON : 0;
      feedRealTick(engine, env, btn);
    }
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_in.ogg")).length, 1);
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 1, "Weapon swap mid-charge must play charge_out once");
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("spartan_laser_fire_main")).length, 0);
    assert.equal(engine.laser.charges.size, 0);

    // 2d. Interrupt mid-charge via Arsenal give (replaces weapon)
    equipLaserClean(engine, env);
    for (let t = 0; t < 20; t++) {
      feedRealTick(engine, env, t < 10 ? BTN.FIRE_PRIMARY : 0, t === 10 ? AR_IDX : -1);
    }
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 1, "Weapon replace mid-charge must play charge_out once");
    assert.equal(engine.laser.charges.size, 0);

    // 2e. Pause / mute / beginMatch hard-retires active charge with ZERO orphan voices and NO out
    equipLaserClean(engine, env);
    for (let t = 0; t < 10; t++) feedRealTick(engine, env, BTN.FIRE_PRIMARY);
    assert.equal(engine.laser.charges.size, 1);
    assert.equal(engine.getStats().loops.includes("spartan_laser_charge_loop"), true);
    engine.match.stop();
    assert.equal(engine.laser.charges.size, 0);
    assert.equal(engine.activeVoices, 0);
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 0, "Pause/stop must not emit charge_out");

    console.log("PASS  wasm_charge_cancel_and_interrupts — early release, weapon swap, give interrupt, zoom, and pause cleanup");
  } finally {
    env.restore();
  }
}

// 3. Real release WASM: full-charge discharge + successive cycles + overheat gating + permutation cycling
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    equipLaserClean(engine, env);

    // Cycle 1: hold 85 ticks (charges 75 ticks -> fires at tick 74, stays overheated)
    let chargeEvs = 0;
    let fireEvs = 0;
    let fireTick = -1;
    for (let t = 0; t < 95; t++) {
      const h = feedRealTick(engine, env, t < 85 ? BTN.FIRE_PRIMARY : 0);
      for (const ev of h.audio_events) {
        if (ev.key === "spartan_laser_charge") chargeEvs++;
        if (ev.key === "spartan_laser_fire") {
          fireEvs++;
          fireTick = t;
        }
      }
    }
    assert.equal(chargeEvs, 1);
    assert.equal(fireEvs, 1, "5-tick laser beam must emit exactly 1 spartan_laser_fire event");
    assert(fireTick >= 73 && fireTick <= 75, `Expected full charge discharge around tick 74, got ${fireTick}`);

    const cIn = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_in.ogg"));
    const cLoop = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_loop.ogg"));
    const cOut = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg"));
    const fMain = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_fire_main"));
    const fOvh = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_overheat"));
    const fLod = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_lod_far"));

    assert.equal(cIn.length, 1);
    assert.equal(cLoop.length, 1);
    assert.equal(cOut.length, 1, "Completed charge must play charge_out (9228) exactly once");
    assert.equal(fMain.length, 1, "Completed discharge must play fire_main exactly once");
    assert.equal(fOvh.length, 1, "Completed discharge must play overheat tail exactly once");
    assert.equal(fLod.length, 0, "Local shooter must NOT hear spartan_laser_lod_far (silence_distance=6 WU)");

    assert.equal(fMain[0].channels, 2);
    assert(fMain[0].duration > 3.1, "fire_main must be untruncated");
    assert.equal(fOvh[0].channels, 2);
    assert(fOvh[0].duration > 3.3, "overheat must be untruncated");
    assert(Math.abs(fMain[0].initialGain - 0.85) < 1e-4, `fire_main gain mismatch: ${fMain[0].initialGain}`);
    assert(Math.abs(fOvh[0].initialGain - 0.85 * 10 ** (-8 / 20)) < 1e-4, `overheat gain mismatch: ${fOvh[0].initialGain}`);
    assert(Math.abs(cOut[0].initialGain - 0.7 * 10 ** (-5 / 20)) < 1e-4, `completed charge_out gain mismatch: ${cOut[0].initialGain}`);
    assert(cIn[0].source.stopped && cLoop[0].source.disconnected, "Charge in/loop must retire on discharge");
    assert.equal(engine.laser.charges.size, 0);

    // Wait out overheat cooldown + hold trigger during overheat -> must not charge until overheat clears, then complete 2 more full cycles
    const seenFireUrls = new Set([fMain[0].url]);
    const seenOvhUrls = new Set([fOvh[0].url]);

    for (let cycle = 2; cycle <= 3; cycle++) {
      // Wait for overheat to finish (~70 ticks -> give 90 ticks idle so overheat clears cleanly)
      for (let t = 0; t < 90; t++) feedRealTick(engine, env, 0);
      // Wait for previous tails to finish so we also verify 0 leaked voices
      for (let t = 0; t < 90; t++) env.stepTime(1 / 30);
      assert.equal(engine.activeVoices, 0, `No leaked voices before cycle ${cycle}`);

      env.ctx.starts.length = 0;
      for (let t = 0; t < 85; t++) feedRealTick(engine, env, t < 80 ? BTN.FIRE_PRIMARY : 0);
      const fm = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_fire_main"));
      const fo = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_overheat"));
      const co = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg"));
      assert.equal(co.length, 1, `Cycle ${cycle} must play charge_out once`);
      assert.equal(fm.length, 1, `Cycle ${cycle} must play fire_main once`);
      assert.equal(fo.length, 1, `Cycle ${cycle} must play overheat once`);
      seenFireUrls.add(fm[0].url);
      seenOvhUrls.add(fo[0].url);
    }
    assert(seenFireUrls.size >= 2, "Successive discharges must cycle fire permutations without repeating");
    assert(seenOvhUrls.size >= 2, "Successive discharges must cycle overheat permutations without repeating");

    console.log(
      `PASS  wasm_full_discharge_and_cycles — 3 full cycles, fire@${fireTick}, 1x out+fire+overheat/cycle, 0 local lod_far, perm cycling verified`
    );
  } finally {
    env.restore();
  }
}

// 4. Sustained charge transition into FSB 9227 loop (> 4.775 s) then stop -> out (9228)
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    const eye = [0, 0, 0];
    env.ctx.starts.length = 0;

    engine.playEvents([{ key: "spartan_laser_charge", pos: null, gain: 0.7, source_id: 0 }], eye, 0);
    const inStart = env.ctx.starts.find((s) => s.url.endsWith("/spartan_laser_charge_in.ogg"));
    const loopStart = env.ctx.starts.find((s) => s.url.endsWith("/spartan_laser_charge_loop.ogg"));
    assert(inStart && loopStart);
    assert(Math.abs(loopStart.startTime - inStart.duration) < 1e-6);

    // Advance 6.0s (> 4.77475s): in finishes naturally, loop (9227) is actively sustaining!
    for (let t = 0; t < 180; t++) env.stepTime(1 / 30);
    assert.equal(inStart.source.ended, true, "charge_in (9226) must have finished after 4.775s");
    assert.equal(loopStart.source.ended, false, "charge_loop (9227) must sustain looping past 4.775s");
    assert.equal(engine.activeVoices, 1, "Only sustained charge_loop should remain active at 6.0s");

    // Stop via explicit spartan_laser_charge_out -> loop retires immediately and out (9228) fires once
    engine.playEvents([{ key: "spartan_laser_charge_out", pos: null, gain: 0.7, source_id: 0 }], eye, 0);
    assert.equal(loopStart.source.ended, true, "charge_loop must retire immediately on stop");
    const outStarts = env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg"));
    assert.equal(outStarts.length, 1);

    console.log("PASS  sustained_charge_loop_transition — 9226 (4.775s) -> seamless 9227 loop -> 9228 out");
  } finally {
    env.restore();
  }
}

// 5. Perspective, stereo pan, and Halo 3 distance gating (4, 15, 28, 45, 50, 80, 105 WU)
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    const eye = [0, 0, 0];

    const runAtDistance = (pos, yawRad = 0) => {
      engine.beginMatch();
      env.ctx.starts.length = 0;
      engine.playEvents([{ key: "spartan_laser_charge", pos, gain: 0.7, source_id: 2 }], eye, yawRad);
      env.stepTime(0.5);
      engine.playEvents([{ key: "spartan_laser_fire", pos, gain: 0.85, source_id: 2 }], eye, yawRad);
      return env.ctx.starts.map((s) => ({
        name: path.basename(s.url),
        gain: s.initialGain,
        pan: s.panValue,
        channels: s.channels,
      }));
    };

    // 4 WU to the right (yaw=0 -> right vector is [0, -1, 0])
    const at4 = runAtDistance([0, -4, 0]);
    assert(at4.some((s) => s.name === "spartan_laser_charge_in.ogg"), "4 WU must play charge_in");
    assert(at4.some((s) => s.name === "spartan_laser_charge_out.ogg"), "4 WU must play charge_out");
    assert(at4.some((s) => s.name.startsWith("spartan_laser_fire_main")), "4 WU must play fire_main");
    assert(at4.some((s) => s.name.startsWith("spartan_laser_overheat")), "4 WU must play overheat");
    assert(!at4.some((s) => s.name.startsWith("spartan_laser_lod_far")), "4 WU (<=6 WU silence) must CULL lod_far");
    const fire4 = at4.find((s) => s.name.startsWith("spartan_laser_fire_main"));
    assert(fire4.pan > 0.99, `4 WU right must pan +1, got ${fire4.pan}`);
    assert(Math.abs(fire4.gain - 0.85) < 1e-4, `4 WU (<=8 WU min_dist) fire_main gain should be unattenuated 0.85, got ${fire4.gain}`);

    // 15 WU to the left: ALL 4 layers audible with exact H3 distance attenuation
    const at15 = runAtDistance([0, 15, 0]);
    const chg15 = at15.find((s) => s.name === "spartan_laser_charge_in.ogg");
    const fire15 = at15.find((s) => s.name.startsWith("spartan_laser_fire_main"));
    const ovh15 = at15.find((s) => s.name.startsWith("spartan_laser_overheat"));
    const lod15 = at15.find((s) => s.name.startsWith("spartan_laser_lod_far"));
    assert(chg15 && fire15 && ovh15 && lod15, "15 WU must play all 4 layers (charge, fire, overheat, lod_far)");
    assert(fire15.pan < -0.99, `15 WU left must pan -1, got ${fire15.pan}`);
    assert.equal(lod15.channels, 1, "lod_far must be mono");
    assert(Math.abs(chg15.gain - 0.7 * 10 ** (-5 / 20) * calculateSimpleDistanceAttenuation(2, 30, 15)) < 1e-4);
    assert(Math.abs(fire15.gain - 0.85 * calculateSimpleDistanceAttenuation(8, 65, 15)) < 1e-4);
    assert(Math.abs(ovh15.gain - 0.85 * 10 ** (-8 / 20) * calculateSimpleDistanceAttenuation(3, 25, 15)) < 1e-4);
    assert(Math.abs(lod15.gain - 0.85 * 10 ** (-9 / 20) * calculateFancyDistanceAttenuation(6, 45, 50, 100, 15)) < 1e-4);

    // 28 WU: charge (<30), fire (<65), lod_far audible; overheat (>=25) CULLED
    const at28 = runAtDistance([28, 0, 0]);
    assert(at28.some((s) => s.name === "spartan_laser_charge_in.ogg"));
    assert(at28.some((s) => s.name.startsWith("spartan_laser_fire_main")));
    assert(at28.some((s) => s.name.startsWith("spartan_laser_lod_far")));
    assert(!at28.some((s) => s.name.startsWith("spartan_laser_overheat")), "28 WU (>=25 WU) must CULL overheat");

    // 48 WU: fire_main + peak lod_far (45..50 WU -> distGain = 1.0); charge (>=30) and overheat (>=25) CULLED
    const at48 = runAtDistance([48, 0, 0]);
    assert(!at48.some((s) => s.name.startsWith("spartan_laser_charge")), "48 WU (>=30 WU) must CULL charge");
    assert(!at48.some((s) => s.name.startsWith("spartan_laser_overheat")), "48 WU must CULL overheat");
    assert(at48.some((s) => s.name.startsWith("spartan_laser_fire_main")));
    const lod48 = at48.find((s) => s.name.startsWith("spartan_laser_lod_far"));
    assert(lod48 && Math.abs(lod48.gain - 0.85 * 10 ** (-9 / 20)) < 1e-4, `48 WU lod_far must be at peak gain (-9 dB), got ${lod48?.gain}`);

    // 80 WU: ONLY lod_far audible (65 < 80 < 100)
    const at80 = runAtDistance([80, 0, 0]);
    assert.equal(at80.length, 1, `80 WU must play ONLY lod_far, got ${JSON.stringify(at80)}`);
    assert(at80[0].name.startsWith("spartan_laser_lod_far"));
    assert(Math.abs(at80[0].gain - 0.85 * 10 ** (-9 / 20) * calculateSimpleDistanceAttenuation(50, 100, 80)) < 1e-4);

    // 105 WU: ALL layers culled
    const at105 = runAtDistance([105, 0, 0]);
    assert.equal(at105.length, 0, "105 WU (>=100 WU) must CULL all Spartan Laser layers");

    console.log("PASS  perspective_and_distance_gating — 4/15/28/48/80/105 WU H3 attenuation + pan + lod_far [6,45,50,100]");
  } finally {
    env.restore();
  }
}

// 6. Overlapping users isolation with event.source_id + dedup + remote death via H3RF frame
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    const eye = [0, 0, 0];
    env.ctx.starts.length = 0;

    // 3 overlapping users: Local (source_id=0), Bot 1 (source_id=2 @ [0,-10,0]), Bot 2 (source_id=4 @ [0,-10.3,0])
    engine.playEvents(
      [
        { key: "spartan_laser_charge", pos: null, gain: 0.7, source_id: 0 },
        { key: "spartan_laser_charge", pos: [0, -10, 0], gain: 0.7, source_id: 2 },
        { key: "spartan_laser_charge", pos: [0, -10.3, 0], gain: 0.7, source_id: 4 },
      ],
      eye,
      0
    );
    assert.equal(engine.laser.charges.size, 3, "3 overlapping users must have 3 isolated charge slots");
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_in.ogg")).length, 3);

    // Bot 1 cancels via spartan_laser_charge_out -> ONLY Bot 1 stops; Local & Bot 2 stay active
    engine.playEvents([{ key: "spartan_laser_charge_out", pos: [0, -10, 0], gain: 0.7, source_id: 2 }], eye, 0);
    assert.equal(engine.laser.charges.size, 2);
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 1);

    // Bot 2 fires AND (redundantly) sends spartan_laser_charge_out on the SAME tick -> out plays ONCE, Local stays active
    engine.playEvents(
      [
        { key: "spartan_laser_fire", pos: [0, -10.3, 0], gain: 0.85, source_id: 4 },
        { key: "spartan_laser_charge_out", pos: [0, -10.3, 0], gain: 0.7, source_id: 4 },
      ],
      eye,
      0
    );
    assert.equal(engine.laser.charges.size, 1, "Local charge must remain untouched when Bot 2 fires");
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 2, "Dedup must prevent double charge_out on same tick");

    // Two fresh co-located bots firing simultaneously 0.3 WU apart -> neither preempts the other's overheat (max_per_object=1)
    env.ctx.starts.length = 0;
    engine.playEvents(
      [
        { key: "spartan_laser_fire", pos: [0, -10, 0], gain: 0.85, source_id: 6 },
        { key: "spartan_laser_fire", pos: [0, -10.3, 0], gain: 0.85, source_id: 8 },
      ],
      eye,
      0
    );
    const bothOvh = env.ctx.starts.filter((s) => s.url.includes("spartan_laser_overheat"));
    assert.equal(bothOvh.length, 2, "Co-located bots with distinct source_id must both play overheat");
    assert(!bothOvh[0].source.stopped && !bothOvh[1].source.stopped, "Neither bot's overheat voice may preempt the other");

    // Remote unit death in H3RF frame stops that bot's active charge and plays out once
    engine.beginMatch();
    env.ctx.starts.length = 0;
    const hdr = new Uint32Array(20);
    hdr[3] = 3; // 3 units
    hdr[4] = 20; // units offset
    const f = new Float32Array(20 + 3 * 30);
    // Unit 1 (source_id=2) alive at [0, -12, 0]
    f[20 + 30 + 0] = 0;
    f[20 + 30 + 1] = -12;
    f[20 + 30 + 2] = 0;
    f[20 + 30 + 8] = 1;
    const dummyHud = { vehicle: null, player: { alive: true, weapon_id: "assault_rifle", zoom_level: -1, camo_active: false }, weapon: { id: "assault_rifle", charge: 0 } };
    engine.match.update(dummyHud, eye, 0, hdr, f);
    engine.playEvents([{ key: "spartan_laser_charge", pos: [0, -12, 0], gain: 0.7, source_id: 2 }], eye, 0);
    assert.equal(engine.laser.charges.size, 1);
    // Unit 1 dies (alive = 0)
    f[20 + 30 + 8] = 0;
    engine.match.update(dummyHud, eye, 0, hdr, f);
    engine.playEvents([], eye, 0);
    assert.equal(engine.laser.charges.size, 0, "Remote bot death must stop active charge");
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("/spartan_laser_charge_out.ogg")).length, 1, "Remote bot death must play charge_out once");

    console.log("PASS  overlapping_users_and_source_id_isolation — 3 concurrent users, 0.3 WU separation, dedup, remote death");
  } finally {
    env.restore();
  }
}

// 7. Standalone fallback (audio/manifest.json without match_audio)
{
  const env = setupEnv(false);
  try {
    const engine = await env.createEngine();
    assert.equal(audioManifest.clips.spartan_laser_charge.index, 9226, "Base fallback for spartan_laser_charge must be FSB 9226 (in.aif), not 9227");
    assert.equal(audioManifest.clips.spartan_laser_charge_out.index, 9228, "Base fallback for spartan_laser_charge_out must be FSB 9228");
    assert.equal(audioManifest.groups.spartan_laser_fire.variants.length, 3, "Base fallback for spartan_laser_fire must have all 3 permutations");
    engine.playKey("spartan_laser_charge", null, [0, 0, 0], 0, 0.7);
    engine.playKey("spartan_laser_charge_out", null, [0, 0, 0], 0, 0.7);
    engine.playKey("spartan_laser_fire", null, [0, 0, 0], 0, 0.85);
    assert.equal(env.ctx.starts.length, 3);
    console.log("PASS  standalone_fallback — base manifest uses FSB 9226 charge, 9228 out, and 3-perm fire (9229..9231)");
  } finally {
    env.restore();
  }
}

console.log("\nAll Spartan Laser verification checks PASSED.");
