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

// 1. Halo 3 distance attenuation math parity (sound_math.cpp & sound_manager.cpp)
assert.equal(calculateSimpleDistanceAttenuation(3, 55, 0), 1);
assert.equal(calculateSimpleDistanceAttenuation(3, 55, 3), 1);
assert(Math.abs(calculateSimpleDistanceAttenuation(3, 55, 10) - (3 / 10) * ((55 - 10) / 52)) < 1e-6);
assert.equal(calculateSimpleDistanceAttenuation(3, 55, 55), 0);
assert.equal(calculateFancyDistanceAttenuation(3, 20, 35, 70, 0), 0);
assert.equal(calculateFancyDistanceAttenuation(3, 20, 35, 70, 3), 0);
assert(Math.abs(calculateFancyDistanceAttenuation(3, 20, 35, 70, 10) - (50 / 60) * ((67 - 60) / 17)) < 1e-6);
assert.equal(calculateFancyDistanceAttenuation(3, 20, 35, 70, 20), 1);
assert.equal(calculateFancyDistanceAttenuation(3, 20, 35, 70, 35), 1);
assert(Math.abs(calculateFancyDistanceAttenuation(3, 20, 35, 70, 50) - (35 / 50) * ((70 - 50) / 35)) < 1e-6);
assert.equal(calculateFancyDistanceAttenuation(3, 20, 35, 70, 70), 0);

const sim = await loadSim("guardian", 0, 4, 117);
const yaw = frame(sim).cam[3];
const stepSim = (buttons = 0, give = -1) => {
  sim.sim_set_player_input(0, 0, yaw, 0, buttons, 0, give, -1);
  sim.sim_step(1 / 30);
  return hud(sim);
};

// 2. Ordinary SMG sustained hold (1.5s = 45 ticks = 23 shots at 15 rps) & single tap
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    sim.sim_reset_match(0, 4, 117);
    engine.beginMatch();
    stepSim(0, weaponIds.indexOf("smg"));
    for (let i = 0; i < 35; i++) {
      const hw = stepSim();
      const fw = frame(sim);
      engine.match.update(hw, [fw.cam[0], fw.cam[1], fw.cam[2]], fw.cam[3], fw.h, fw.f);
      env.stepTime(1 / 30);
    }
    env.ctx.starts.length = 0;

    let smgFireEvents = 0;
    let peakActiveVoices = 0;
    let stopTick = -1;
    for (let t = 0; t < 65; t++) {
      const h = stepSim(t < 45 ? BTN.FIRE_PRIMARY : 0);
      const fr = frame(sim);
      const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
      smgFireEvents += h.audio_events.filter((e) => e.key === "smg_fire").length;
      engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
      engine.playEvents(h.audio_events, eye, fr.cam[3]);
      peakActiveVoices = Math.max(peakActiveVoices, engine.activeVoices);
      if (t >= 45 && stopTick < 0 && engine.smgLoops.size === 0) stopTick = t;
      env.stepTime(1 / 30);
    }

    assert.equal(smgFireEvents, 23, `Expected 23 smg_fire events in 45 ticks, got ${smgFireEvents}`);
    assert.equal(stopTick, 46, `SMG loop must stop on tick 46 (2 ticks after last shot@44), got ${stopTick}`);
    const smgStarts = env.ctx.starts.filter((s) => s.url.includes("smg_loop"));
    assert.equal(smgStarts.length, 3, `Sustained SMG hold must start exactly 3 SMG voices (in+loop+out), got ${smgStarts.length}`);
    const [sIn, sLoop, sOut] = smgStarts;
    assert.equal(sIn.url, "/assets/match_audio/smg_loop_in.ogg");
    assert.equal(sIn.channels, 2);
    assert.equal(sIn.loop, false);
    assert.equal(sLoop.url, "/assets/match_audio/smg_loop.ogg");
    assert.equal(sLoop.channels, 2);
    assert.equal(sLoop.loop, true);
    assert(Math.abs(sLoop.startTime - (sIn.startTime + sIn.duration)) < 1e-6, "smg_loop must queue sample-accurately after smg_in");
    assert.equal(sOut.url, "/assets/match_audio/smg_loop_out.ogg");
    assert.equal(sOut.channels, 2);
    assert(Math.abs(sIn.initialGain - 0.85 * 10 ** (-2 / 20)) < 1e-4, `smg_loop gain mismatch: ${sIn.initialGain}`);
    assert(Math.abs(sOut.initialGain - 0.85 * 10 ** (-8 / 20)) < 1e-4, `smg_loop_out gain mismatch: ${sOut.initialGain}`);
    assert(Math.abs(sLoop.source.stopTime - (sOut.startTime + 0.1)) < 1e-4, "smg_loop must fade out over 0.1s at stop");
    assert(peakActiveVoices <= 2, `SMG sustained hold peak active voices should be <= 2, got ${peakActiveVoices}`);

    // Mag-empty auto-reload stops SMG loop immediately on reload tick
    sim.sim_reset_match(0, 4, 117);
    engine.beginMatch();
    stepSim(0, weaponIds.indexOf("smg"));
    for (let i = 0; i < 35; i++) stepSim();
    env.ctx.starts.length = 0;
    let reloadStopTick = -1;
    for (let t = 0; t < 130; t++) {
      const h = stepSim(BTN.FIRE_PRIMARY);
      const fr = frame(sim);
      const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
      engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
      engine.playEvents(h.audio_events, eye, fr.cam[3]);
      if (h.player.reload_stage > 0 && reloadStopTick < 0) {
        assert.equal(engine.smgLoops.size, 0, "SMG loop must stop immediately on empty-mag auto-reload");
        reloadStopTick = t;
      }
      env.stepTime(1 / 30);
    }
    assert.equal(reloadStopTick, 120);
    assert(env.ctx.starts.some((s) => s.url === "/assets/match_audio/smg_loop_out.ogg"), "Empty-mag stop must trigger smg_loop_out");

    // Pause / mute / beginMatch retire SMG loops without orphan voices
    engine.beginMatch();
    assert.equal(engine.activeVoices, 0);
    engine.playKey("smg_fire", null, [0, 0, 0], 0, 0.85);
    assert.equal(engine.smgLoops.size, 1);
    assert.equal(engine.activeVoices, 2);
    engine.match.stop();
    assert.equal(engine.smgLoops.size, 0);
    assert.equal(engine.activeVoices, 0);

    console.log(
      `PASS  ordinary_smg_loop_single — 23 shots/45 ticks -> 3 voices (in->loop->0.1s fade+out), peak=${peakActiveVoices}, stop@46, reloadStop@120`
    );
  } finally {
    env.restore();
  }
}

// 3. Dual-wield local SMG (right, left, and simultaneous both hands)
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    const eye = [0, 0, 0];
    const hdr = new Uint32Array(20);
    const floats = new Float32Array(0);
    let fireSeq = 0;
    let dualSeq = 0;

    const tickDual = (rightFires, leftFires) => {
      if (rightFires) fireSeq++;
      if (leftFires) dualSeq++;
      const fakeHud = {
        vehicle: null,
        dual_weapon: { id: "smg" },
        player: {
          alive: true,
          weapon_id: "smg",
          fire_seq: fireSeq,
          dual_fire_seq: dualSeq,
          reload_stage: 0,
          dual_reload_stage: 0,
          zoom_level: -1,
          camo_active: false,
        },
      };
      const events = [];
      if (rightFires) events.push({ key: "smg_fire", pos: null, gain: 0.85 });
      if (leftFires) events.push({ key: "smg_fire", pos: null, gain: 0.85 });
      engine.match.update(fakeHud, eye, 0, hdr, floats);
      engine.playEvents(events, eye, 0);
      env.stepTime(1 / 30);
    };

    // Baseline idle tick
    tickDual(false, false);
    env.ctx.starts.length = 0;

    // Fire BOTH hands together for 6 ticks (3 shots each), then release right while left keeps firing
    for (let t = 0; t < 16; t++) {
      const rFire = t < 6 && t % 2 === 0;
      const lFire = t < 10 && t % 2 === 0;
      tickDual(rFire, lFire);
    }

    const urls = env.ctx.starts.map((s) => path.basename(s.url));
    assert.equal(urls.filter((u) => u === "smg_loop_right_in.ogg").length, 1);
    assert.equal(urls.filter((u) => u === "smg_loop_right.ogg").length, 1);
    assert.equal(urls.filter((u) => u === "smg_loop_right_out.ogg").length, 1);
    assert.equal(urls.filter((u) => u === "smg_loop_left_in.ogg").length, 1);
    assert.equal(urls.filter((u) => u === "smg_loop_left.ogg").length, 1);
    assert.equal(urls.filter((u) => u === "smg_loop_left_out.ogg").length, 1);
    assert.equal(urls.filter((u) => u.includes("lod_far")).length, 0);

    const rightOut = env.ctx.starts.find((s) => s.url.endsWith("smg_loop_right_out.ogg"));
    const leftOut = env.ctx.starts.find((s) => s.url.endsWith("smg_loop_left_out.ogg"));
    assert(leftOut.startTime > rightOut.startTime + 0.1, "Left hand must keep looping independently after right hand stops");

    console.log("PASS  ordinary_smg_dual_wield — independent smg_loop_right + smg_loop_left in/loop/out lifecycles");
  } finally {
    env.restore();
  }
}

// 4. World / Bot SMG near + smg_lod_far crossfade across distances & simultaneous bots
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    const eye = [0, 0, 0];

    const runBotBurst = (pos) => {
      engine.beginMatch();
      env.ctx.starts.length = 0;
      for (let t = 0; t < 12; t++) {
        const ev = t < 6 && t % 2 === 0 ? [{ key: "smg_fire", pos, gain: 0.85 }] : [];
        engine.playEvents(ev, eye, 0);
        env.stepTime(1 / 30);
      }
      return env.ctx.starts.map((s) => ({
        name: path.basename(s.url),
        gain: s.initialGain,
        pan: s.panValue,
      }));
    };

    const at2 = runBotBurst([0, -2, 0]);
    assert(at2.some((s) => s.name === "smg_loop.ogg"), "2 WU bot must play smg_loop");
    assert(at2.some((s) => s.name === "smg_loop_out.ogg"), "2 WU bot must play smg_loop_out");
    assert(!at2.some((s) => s.name.startsWith("smg_lod_far")), "2 WU bot (<=3 WU silence_distance) must NOT play smg_lod_far");
    assert(at2[0].pan > 0.99, "Bot at [0,-2,0] with yaw=0 must pan right (+1)");

    const at25 = runBotBurst([25, 0, 0]);
    assert(at25.some((s) => s.name === "smg_loop.ogg"), "25 WU bot must play smg_loop");
    assert(at25.some((s) => s.name === "smg_lod_far_loop.ogg"), "25 WU bot must play smg_lod_far_loop");
    assert(at25.some((s) => s.name.startsWith("smg_lod_far_out")), "25 WU bot must play smg_lod_far_out");
    const lod25 = at25.find((s) => s.name === "smg_lod_far_loop.ogg");
    assert(Math.abs(lod25.gain - 0.85 * 10 ** (-12 / 20)) < 1e-4, `25 WU lod gain mismatch: ${lod25.gain}`);

    const at60 = runBotBurst([60, 0, 0]);
    assert(!at60.some((s) => s.name.startsWith("smg_loop")), "60 WU bot (>55 WU) must cull near smg_loop");
    assert(at60.some((s) => s.name === "smg_lod_far_loop.ogg"), "60 WU bot (<70 WU) must still play smg_lod_far_loop");
    assert(at60.some((s) => s.name.startsWith("smg_lod_far_out")), "60 WU bot must play smg_lod_far_out");

    const at75 = runBotBurst([75, 0, 0]);
    assert.equal(at75.length, 0, "75 WU bot (>70 WU) must cull both near and lod_far");

    // Two simultaneous bots firing SMGs at different positions
    engine.beginMatch();
    env.ctx.starts.length = 0;
    for (let t = 0; t < 10; t++) {
      const ev = [];
      if (t < 6 && t % 2 === 0) ev.push({ key: "smg_fire", pos: [0, -8, 0], gain: 0.85 });
      if (t < 6 && t % 2 === 0) ev.push({ key: "smg_fire", pos: [0, 8, 0], gain: 0.85 });
      engine.playEvents(ev, eye, 0);
      env.stepTime(1 / 30);
    }
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("smg_loop.ogg")).length, 2, "2 bots must run 2 independent smg_loop tracks");
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("smg_lod_far_loop.ogg")).length, 2, "2 bots at 8 WU must run 2 independent lod tracks");

    // Remote SMG prefers optional event.source_id (unit_idx * 2 + hand):
    // 2 bots standing 0.2 WU apart stay isolated, and a fast-moving bot keeps 1 continuous loop.
    engine.beginMatch();
    env.ctx.starts.length = 0;
    for (let t = 0; t < 10; t++) {
      const ev = [];
      if (t < 6 && t % 2 === 0) {
        ev.push({ key: "smg_fire", pos: [0, -8 - t * 2, 0], gain: 0.85, source_id: 2 });
        ev.push({ key: "smg_fire", pos: [0, -8.2, 0], gain: 0.85, source_id: 4 });
      }
      engine.playEvents(ev, eye, 0);
      env.stepTime(1 / 30);
    }
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("smg_loop.ogg")).length, 2, "source_id keeps fast-moving bot on 1 loop and isolates co-located bot");
    assert.equal(env.ctx.starts.filter((s) => s.url.endsWith("smg_loop_out.ogg")).length, 2, "each source_id bot must emit 1 out");

    console.log("PASS  ordinary_smg_world_and_lod_far — 2/25/60/75 WU H3 distance crossfade + 2 simultaneous bots + source_id tracking");
  } finally {
    env.restore();
  }
}

// 5. Silenced SMG: 4 firing.effect layers, 3 perms each, pitch/gain bounds, preemption cap, world culling
{
  const env = setupEnv(true);
  try {
    const engine = await env.createEngine();
    sim.sim_reset_match(0, 4, 117);
    engine.beginMatch();
    stepSim(0, weaponIds.indexOf("smg_silenced"));
    for (let i = 0; i < 35; i++) {
      const hw = stepSim();
      const fw = frame(sim);
      engine.match.update(hw, [fw.cam[0], fw.cam[1], fw.cam[2]], fw.cam[3], fw.h, fw.f);
      env.stepTime(1 / 30);
    }
    env.ctx.starts.length = 0;

    let shots = 0;
    let peakActive = 0;
    for (let t = 0; t < 45; t++) {
      const h = stepSim(BTN.FIRE_PRIMARY);
      const fr = frame(sim);
      const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
      shots += h.audio_events.filter((e) => e.key === "smg_silenced_fire").length;
      engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
      engine.playEvents(h.audio_events, eye, fr.cam[3]);
      peakActive = Math.max(peakActive, engine.activeVoices);
      env.stepTime(1 / 30);
    }

    assert.equal(shots, 23);
    const recon = env.ctx.starts.filter((s) => s.url.includes("smg_silenced_recon"));
    const mech = env.ctx.starts.filter((s) => s.url.includes("smg_silenced_mech"));
    const ext = env.ctx.starts.filter((s) => s.url.includes("smg_silenced_tails_ext"));
    const intT = env.ctx.starts.filter((s) => s.url.includes("smg_silenced_tails_int"));
    assert.equal(recon.length, 23);
    assert.equal(mech.length, 23);
    assert(ext.length >= 4 && ext.length <= 23, `tails_ext count=${ext.length}`);
    assert(intT.length >= 4 && intT.length <= 23, `tails_int count=${intT.length}`);
    assert(peakActive <= 12, `Silenced SMG per-object preemption must cap voices <= 12 (2+2+4+4), got ${peakActive}`);

    // Verify pitch bounds: recon [-200, 0] cents, mech [0, +200] cents
    for (const s of recon) {
      assert(s.playbackRate >= 2 ** (-200 / 1200) - 1e-6 && s.playbackRate <= 1.0 + 1e-6, `recon pitch out of bounds: ${s.playbackRate}`);
    }
    for (const s of mech) {
      assert(s.playbackRate >= 1.0 - 1e-6 && s.playbackRate <= 2 ** (200 / 1200) + 1e-6, `mech pitch out of bounds: ${s.playbackRate}`);
      assert(s.initialGain >= 0.85 * 10 ** (-8 / 20) - 1e-4 && s.initialGain <= 0.85 * 10 ** (-5 / 20) + 1e-4, `mech gain variance out of bounds: ${s.initialGain}`);
    }
    assert(new Set(recon.map((s) => s.url)).size >= 2, "recon must cycle across permutations");
    assert(new Set(mech.map((s) => s.url)).size >= 2, "mech must cycle across permutations");

    // World distance: at 25 WU (>15 WU tails max, <55 WU weapon_fire max), ONLY recon + mech play
    engine.beginMatch();
    env.ctx.starts.length = 0;
    engine.playEvents([{ key: "smg_silenced_fire", pos: [25, 0, 0], gain: 0.85 }], [0, 0, 0], 0);
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("smg_silenced_recon")).length, 1);
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("smg_silenced_mech")).length, 1);
    assert.equal(env.ctx.starts.filter((s) => s.url.includes("tails")).length, 0, "Tails must cull beyond 15 WU");

    // Beyond 55 WU, all silenced SMG layers cull
    engine.beginMatch();
    env.ctx.starts.length = 0;
    engine.playEvents([{ key: "smg_silenced_fire", pos: [60, 0, 0], gain: 0.85 }], [0, 0, 0], 0);
    assert.equal(env.ctx.starts.length, 0, "All silenced SMG layers must cull beyond 55 WU");

    console.log(
      `PASS  smg_silenced_layered — 23 shots -> recon(23)+mech(23)+ext(${ext.length})+int(${intT.length}), peak=${peakActive}<=12, pitch/gain bounds & 15/55 WU culling verified`
    );
  } finally {
    env.restore();
  }
}

// 6. Standalone fallback (audio/manifest.json without match_audio) uses smg_in and smg_recon
{
  const env = setupEnv(false);
  try {
    const engine = await env.createEngine();
    assert(audioManifest.clips.smg_fire.path.toLowerCase().includes("smg_in"), "Base fallback for smg_fire must be smg_in, not smg_loop");
    assert(audioManifest.clips.smg_silenced_fire.path.toLowerCase().includes("smg_recon"), "Base fallback for smg_silenced_fire must be smg_recon, not mac_10_1a");
    assert.equal(audioManifest.groups.smg_silenced_fire.variants.length, 3);
    engine.playKey("smg_fire", null, [0, 0, 0], 0, 0.85);
    engine.playKey("smg_silenced_fire", null, [0, 0, 0], 0, 0.85);
    assert(env.ctx.starts.some((s) => s.url.includes("smg_fire")), "Standalone smg_fire must start");
    assert(env.ctx.starts.some((s) => s.url.includes("smg_silenced_fire")), "Standalone smg_silenced_fire must start");
    console.log("PASS  standalone_fallback — base manifest uses smg_in (0.112s) and 3-perm smg_recon (-5 dB)");
  } finally {
    env.restore();
  }
}

console.log("\nAll SMG / Silenced SMG verification checks PASSED.");
