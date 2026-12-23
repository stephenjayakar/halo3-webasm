import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSim, frame, json, hud } from "./wasm_test.mjs";
import { AudioEngine } from "../web/src/audio.js";
import { mixManifests } from "../web/src/match_audio.js";
import { BTN } from "../web/src/input.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "web");
const REPORT_DIR = path.join(ROOT, "work", "audio-test");
fs.mkdirSync(REPORT_DIR, { recursive: true });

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

class MockAudioParam {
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

class MockGainNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.gain = new MockAudioParam(1);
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

class MockStereoPannerNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.pan = new MockAudioParam(0);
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

class MockBufferSourceNode {
  constructor(ctx, id) {
    this.ctx = ctx;
    this.id = id;
    this.buffer = null;
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.playbackRate = new MockAudioParam(1);
    this.onended = null;
    this.outputs = [];
    this.started = false;
    this.stopped = false;
    this.ended = false;
    this.startTime = null;
    this.stopTime = null;
  }
  connect(dest) {
    this.outputs.push(dest);
    return dest;
  }
  disconnect() {
    this.outputs.length = 0;
  }
  start(when = 0) {
    this.started = true;
    this.startTime = when;
    let gainNode = null;
    let pannerNode = null;
    let reachesDestination = false;
    const queue = [...this.outputs];
    const seen = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      if (node === this.ctx.destination) reachesDestination = true;
      if (node instanceof MockGainNode && node !== this.ctx.masterNode && !gainNode) gainNode = node;
      if (node instanceof MockStereoPannerNode && !pannerNode) pannerNode = node;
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
      gainValue: gainNode ? gainNode.gain.value : null,
      pannerNode,
      panValue: pannerNode ? pannerNode.pan.value : null,
      loop: this.loop,
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
      reachesDestination,
    });
  }
  stop(when = 0) {
    if (this.stopped) return;
    this.stopped = true;
    this.stopTime = when;
    if (this.ctx.asyncOnEnded) {
      this.ctx.pendingEnded.push(this);
    } else {
      this.fireEnded();
    }
  }
  fireEnded() {
    if (this.ended) return;
    this.ended = true;
    if (typeof this.onended === "function") this.onended();
  }
}

class MockAudioContext {
  constructor(options = {}) {
    this.currentTime = 0;
    this.state = options.initialState ?? "running";
    this.destination = { kind: "destination" };
    this.asyncOnEnded = options.asyncOnEnded ?? true;
    this.masterNode = null;
    this.sources = [];
    this.gains = [];
    this.panners = [];
    this.starts = [];
    this.decoded = [];
    this.pendingEnded = [];
    this._nextSourceId = 1;
  }
  async resume() {
    this.state = "running";
  }
  createGain() {
    const g = new MockGainNode(this);
    if (!this.masterNode) this.masterNode = g;
    this.gains.push(g);
    return g;
  }
  createStereoPanner() {
    const p = new MockStereoPannerNode(this);
    this.panners.push(p);
    return p;
  }
  createBufferSource() {
    const src = new MockBufferSourceNode(this, this._nextSourceId++);
    this.sources.push(src);
    return src;
  }
  async decodeAudioData(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    assert(bytes.byteLength >= 4, "decodeAudioData received empty buffer");
    assert.equal(
      String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]),
      "OggS",
      "decoded bytes must carry OggS container header"
    );
    const meta = arrayBuffer.__h3Meta ?? {};
    const buf = {
      url: meta.url ?? null,
      file: meta.file ?? null,
      duration: meta.duration ?? 0.5,
      sampleRate: meta.rate ?? 48000,
      numberOfChannels: meta.channels ?? 1,
      length: Math.max(1, Math.round((meta.duration ?? 0.5) * (meta.rate ?? 48000))),
      byteLength: bytes.byteLength,
    };
    this.decoded.push(buf);
    return buf;
  }
  flushEnded() {
    const list = this.pendingEnded.splice(0, this.pendingEnded.length);
    for (const src of list) src.fireEnded();
  }
  finishAllActive() {
    for (const src of this.sources) {
      if (src.started && !src.ended && !src.loop) src.fireEnded();
    }
    this.flushEnded();
  }
}

function createHarness(options = {}) {
  const fetchLog = [];
  const ctxList = [];
  const gate = options.fetchGate ?? null;
  let clockOffsetMs = 0;
  const realPerfNow = performance.now.bind(performance);
  globalThis.performance.now = () => realPerfNow() + clockOffsetMs;

  globalThis.window = {
    AudioContext: class extends MockAudioContext {
      constructor() {
        super(options);
        ctxList.push(this);
      }
    },
  };

  globalThis.fetch = async (url) => {
    fetchLog.push(url);
    assert(
      typeof url === "string" && (url.startsWith("/assets/audio/") || url.startsWith("/assets/match_audio/")),
      `Unexpected audio fetch URL: ${url}`
    );
    assert(!url.includes(".."), `Path traversal in audio URL: ${url}`);
    const diskPath = path.join(WEB_DIR, url.slice(1));
    if (!fs.existsSync(diskPath)) {
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    if (gate) await gate(url);
    const raw = fs.readFileSync(diskPath);
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const entry = clipMetaByUrl.get(url);
    ab.__h3Meta = {
      url,
      file: entry?.clip?.file ?? path.basename(url),
      duration: entry?.clip?.duration ?? 0.5,
      channels: entry?.clip?.channels ?? 1,
      rate: entry?.clip?.rate ?? 48000,
    };
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return ab;
      },
    };
  };

  return {
    fetchLog,
    get ctx() {
      return ctxList[ctxList.length - 1] ?? null;
    },
    advancePerfMs(ms) {
      clockOffsetMs += ms;
    },
    restore() {
      globalThis.performance.now = realPerfNow;
    },
  };
}

async function createEngine(options = {}) {
  const harness = createHarness(options);
  const engine = new AudioEngine();
  await engine.init(audioManifest, matchAudioManifest, vehiclesData.classes, guardianMeta);
  if (options.unlock !== false) {
    engine.unlock();
    if (options.waitPreload !== false) {
      await engine._preloadAll();
    }
  }
  return { engine, harness };
}

async function loadAllEngineClips(engine) {
  const files = new Set(Object.values(engine.manifest.clips).map((c) => c.file));
  await Promise.all([...files].map((f) => engine._loadFile(f)));
}

function resolveKeyTargets(key) {
  if (key.includes("/")) {
    const sem = AudioEngine.prototype._resolveSemantic.call(
      { core: audioManifest, match: { pack: matchAudioManifest } },
      key
    );
    if (sem) {
      if (sem.keys.length === 0 && key.startsWith("overheat/")) {
        return [{ variantKey: key, clip: { duration: 0.1 }, url: null, weight: 1, gain: 0, optional: true }];
      }
      return sem.keys.flatMap((k) => resolveKeyTargets(k));
    }
  }
  const group = mixedManifest.groups?.[key];
  if (group) {
    return group.variants.map((v) => {
      const clip = mixedManifest.clips[v.key];
      const url = clip ? (clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`) : null;
      return { variantKey: v.key, clip, url, weight: v.weight, gain: (group.gain ?? 1) * (v.gain ?? 1) };
    });
  }
  const clip = mixedManifest.clips?.[key];
  if (!clip) return [];
  const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
  return [{ variantKey: key, clip, url, weight: 1, gain: 1 }];
}

function assertKeyResolvable(key, context) {
  const targets = resolveKeyTargets(key);
  assert(targets.length > 0, `${context}: sound key '${key}' has no clip or group in merged manifest`);
  for (const t of targets) {
    if (t.optional) continue;
    assert(t.clip, `${context}: key '${key}' variant '${t.variantKey}' missing clip entry`);
    assert(Number.isFinite(t.clip.duration) && t.clip.duration > 0, `${context}: key '${key}' invalid duration ${t.clip.duration}`);
    assert(t.url && (t.url.startsWith("/assets/audio/") || t.url.startsWith("/assets/match_audio/")), `${context}: key '${key}' bad URL ${t.url}`);
    const fp = path.join(WEB_DIR, t.url.slice(1));
    assert(fs.existsSync(fp) && fs.statSync(fp).size > 0, `${context}: key '${key}' missing or empty asset ${fp}`);
  }
  return targets;
}

const results = [];
const weaponReport = [];

async function runCheck(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    results.push({ name, status: "PASS", ms: Math.round(performance.now() - t0), detail: detail ?? null });
    console.log(`PASS  ${name}${detail?.summary ? ` — ${detail.summary}` : ""}`);
  } catch (err) {
    const message = err?.message || String(err);
    results.push({ name, status: "FAIL", ms: Math.round(performance.now() - t0), error: message });
    console.error(`FAIL  ${name}\n      ${message}`);
  }
}

await runCheck("manifest_and_url_integrity", async () => {
  assert.equal(weaponIds.length, 28, `Expected 28 weapons, found ${weaponIds.length}`);
  const checkedUrls = new Set();
  for (const [key, clip] of Object.entries(mixedManifest.clips)) {
    const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
    assert(!url.includes(".."), `Unsafe clip path for ${key}: ${url}`);
    const fp = path.join(WEB_DIR, url.slice(1));
    assert(fs.existsSync(fp), `Missing .ogg on disk for clip '${key}': ${fp}`);
    const stat = fs.statSync(fp);
    assert(stat.size > 0, `Empty .ogg on disk for clip '${key}': ${fp}`);
    const hdr = fs.readFileSync(fp).subarray(0, 4).toString("ascii");
    assert.equal(hdr, "OggS", `Clip '${key}' (${url}) is not an Ogg Opus container`);
    assert(Number.isFinite(clip.duration) && clip.duration > 0, `Clip '${key}' invalid duration: ${clip.duration}`);
    checkedUrls.add(url);
  }
  for (const [gkey, grp] of Object.entries(mixedManifest.groups)) {
    assert(Array.isArray(grp.variants) && grp.variants.length > 0, `Group '${gkey}' has no variants`);
    assert(Number.isFinite(grp.gain) && grp.gain > 0, `Group '${gkey}' invalid gain ${grp.gain}`);
    for (const v of grp.variants) {
      assert(mixedManifest.clips[v.key], `Group '${gkey}' references missing clip '${v.key}'`);
      assert(Number.isFinite(v.weight) && v.weight > 0, `Group '${gkey}' variant '${v.key}' invalid weight`);
      assert(v.gain === undefined || (Number.isFinite(v.gain) && v.gain > 0), `Group '${gkey}' variant '${v.key}' invalid gain`);
    }
  }
  assert(
    mixedManifest.clips.plasma_turret_fire.path.toLowerCase().includes("spectre_turret_fire"),
    `plasma_turret_fire must resolve to spectre_turret_fire, got ${mixedManifest.clips.plasma_turret_fire.path}`
  );
  return {
    summary: `${Object.keys(mixedManifest.clips).length} clips, ${Object.keys(mixedManifest.groups).length} groups, ${checkedUrls.size} verified Ogg files`,
  };
});

await runCheck("all_28_weapons_showcase_events_and_playback", async () => {
  let s = await loadSim("guardian", 0, 4, 117);
  let yaw = frame(s).cam[3];
  const step = ({ fwd = 0, buttons = 0, give = -1, equipment = -1, aim = yaw, pitch = 0 } = {}) => {
    s.sim_set_player_input(fwd, 0, aim, pitch, buttons, 0, give, equipment);
    s.sim_step(1 / 30);
    return hud(s);
  };

  const { engine, harness } = await createEngine({ asyncOnEnded: false });
  await loadAllEngineClips(engine);
  const failures = [];

  try {
    for (const [idx, id] of weaponIds.entries()) {
      const def = sandboxData.weapons[id];
      const trig = def["new triggers"]?.[0] ?? null;
      const b0 = def.barrels?.[0] ?? null;
      const beh = trig ? trig.behavior : null;
      const isMeleeOnly = !trig;
      const isHammer = def["weapon class"] === "hammer";
      const isSword = id === "energy_blade";
      const isAuto = beh === 0;
      const isChargeRelease = beh === 2;
      const isAutoCharge = beh === 6;
      const spf = b0?.firing?.["shots per fire"]?.[1] ?? 1;
      const expectedFireKey = id === "plasma_cannon" ? "plasma_turret_fire" : `${id}_fire`;

      const record = {
        id,
        class: def["weapon class"],
        support: !!def.support,
        behavior: beh ?? "melee",
        tapEvents: [],
        holdEvents: [],
        meleeEvents: [],
        webAudioStarts: 0,
      };

      const feedTick = (h) => {
        const fr = frame(s);
        const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
        engine.match.update(h, eye, fr.cam[3], fr.h, fr.f);
        engine.playEvents(h.audio_events, eye, fr.cam[3]);
      };

      const prepare = () => {
        s.sim_reset_match(0, 4, 117);
        engine.beginMatch();
        harness.ctx.starts.length = 0;
        const g = step({ give: idx });
        for (let i = 0; i < 35; i++) step();
        engine.match.prev = null;
        return g;
      };
      try {
      prepare();
      let startsBefore = harness.ctx.starts.length;
      for (let t = 0; t < 35; t++) {
        const h = step({ buttons: t === 0 ? BTN.FIRE_PRIMARY : 0 });
        if (t===0 && ["sentinel_gun","plasma_pistol"].includes(id)) {
          assert(h.weapon_sounds.some(w=>w.key===(id==="sentinel_gun" ? "sentinel_gun_fire":"plasma_pistol_charge")));
        }
        for (const ev of h.audio_events) {
          assertKeyResolvable(ev.key, `${id} tap@${t}`);
          record.tapEvents.push({ t, key: ev.key, pos: ev.pos, gain: ev.gain });
        }
        feedTick(h);
        harness.ctx.finishAllActive();
      }
      const tapStarts = harness.ctx.starts.slice(startsBefore);
      record.webAudioStarts += tapStarts.length;

      if (isSword) {
        const swings = record.tapEvents.filter((e) => e.key === "sword_swing");
        if (swings.length !== 1 || swings[0].t !== 0) {
          failures.push(`${id}: expected 1 sword_swing@0 on tap, got ${JSON.stringify(record.tapEvents)}`);
        }
        assertKeyResolvable("energy_blade_fire", `${id} hit cue`);
        assertKeyResolvable("sword_equip", `${id} equip cue`);
      } else if (isHammer) {
        const swings = record.tapEvents.filter((e) => e.key === "hammer_swing");
        const blasts = record.tapEvents.filter((e) => e.key === "hammer_blast");
        if (swings.length !== 1 || swings[0].t !== 0 || blasts.length !== 1 || blasts[0].t <= 0) {
          failures.push(`${id}: expected hammer_swing@0 + hammer_blast@impact, got ${JSON.stringify(record.tapEvents)}`);
        }
      } else if (isChargeRelease) {
        const chg = tapStarts.filter(s=>s.url.includes("plasma_pistol_charge_in"));
        const shot = record.tapEvents.filter((e) => e.key === "plasma_pistol_fire");
        if (chg.length !== 1 || shot.length !== 1 || shot[0].t !== 1) {
          failures.push(`${id}: expected plasma_pistol_charge@0 + plasma_pistol_fire@1 on tap, got ${JSON.stringify(record.tapEvents)}`);
        }
      } else if (isAutoCharge) {
        const chg = record.tapEvents.filter((e) => e.key === "spartan_laser_charge");
        const shot = record.tapEvents.filter((e) => e.key === "spartan_laser_fire");
        if (chg.length !== 1 || chg[0].t !== 0 || shot.length !== 0) {
          failures.push(`${id}: expected spartan_laser_charge@0 and no fire on short tap, got ${JSON.stringify(record.tapEvents)}`);
        }
      } else {
        if (id === "sentinel_gun") {
          assert.equal(tapStarts.filter((e) => e.url.endsWith("/sentinel_gun_fire.ogg")).length, 1);
        } else if (id === "flamethrower") {
          assert(tapStarts.some((e) => e.url.includes("flamethrower_fire")), "flamethrower tap must start flamethrower_fire track");
        }
        const shots = record.tapEvents.filter((e) => e.key === expectedFireKey);
        if (id !== "sentinel_gun" && id !== "flamethrower" && (shots.length !== 1 || shots[0].t !== 0)) {
          failures.push(`${id}: expected 1 ${expectedFireKey}@0 on tap, got ${JSON.stringify(record.tapEvents)}`);
        }
      }

      if (id === "battle_rifle") {
        const brFireStarts = tapStarts.filter((st) => st.url.includes("battle_rifle_fire"));
        const ejectStarts = tapStarts.filter((st) => st.url.includes("eject_br"));
        const readyStarts = tapStarts.filter((st) => st.url.includes("br_ready"));
        if (brFireStarts.length !== 1 || ejectStarts.length !== 1 || readyStarts.length < 1) {
          failures.push(
            `battle_rifle: expected 1 battle_rifle_fire + 1 eject_br + br_ready on tap, got starts=${JSON.stringify(tapStarts.map((x) => x.url))}`
          );
        }
      } else if (id === "beam_rifle") {
        const worldStarts = tapStarts.filter((st) => st.url.includes("beam_rifle_fire"));
        const fpStarts = tapStarts.filter((st) => st.url.includes("beam_rifle_fp"));
        if (worldStarts.length !== 1 || fpStarts.length !== 1) {
          failures.push(
            `beam_rifle: local fire must start BOTH beam_rifle_fire and beam_rifle_fp, got ${JSON.stringify(tapStarts.map((x) => x.url))}`
          );
        }
      } else if (id === "smg") {
        const inStarts = tapStarts.filter((st) => st.url.includes("smg_loop_in"));
        const loopStarts = tapStarts.filter((st) => st.url.endsWith("/smg_loop.ogg"));
        const outStarts = tapStarts.filter((st) => st.url.includes("smg_loop_out"));
        const lodStarts = tapStarts.filter((st) => st.url.includes("smg_lod_far"));
        if (inStarts.length !== 1 || loopStarts.length !== 1 || outStarts.length !== 1 || lodStarts.length !== 0) {
          failures.push(
            `smg: local tap must play smg_loop_in + smg_loop + smg_loop_out without lod_far, got ${JSON.stringify(tapStarts.map((x) => x.url))}`
          );
        }
      } else if (id === "smg_silenced") {
        const reconStarts = tapStarts.filter((st) => st.url.includes("smg_silenced_recon"));
        const mechStarts = tapStarts.filter((st) => st.url.includes("smg_silenced_mech"));
        const extStarts = tapStarts.filter((st) => st.url.includes("smg_silenced_tails_ext"));
        const intStarts = tapStarts.filter((st) => st.url.includes("smg_silenced_tails_int"));
        if (reconStarts.length !== 1 || mechStarts.length !== 1 || extStarts.length !== 1 || intStarts.length !== 1) {
          failures.push(
            `smg_silenced: tap must play all 4 firing.effect sound parts, got ${JSON.stringify(tapStarts.map((x) => x.url))}`
          );
        }
      } else if (id === "spartan_laser") {
        const inStarts = tapStarts.filter((st) => st.url.includes("spartan_laser_charge_in"));
        const loopStarts = tapStarts.filter((st) => st.url.includes("spartan_laser_charge_loop"));
        const outStarts = tapStarts.filter((st) => st.url.includes("spartan_laser_charge_out"));
        const fireStarts = tapStarts.filter((st) => st.url.includes("spartan_laser_fire_main") || st.url.includes("spartan_laser_overheat"));
        if (inStarts.length !== 1 || loopStarts.length !== 1 || outStarts.length !== 1 || fireStarts.length !== 0) {
          failures.push(
            `spartan_laser: short tap must play charge_in + charge_loop + charge_out and no fire burst, got ${JSON.stringify(tapStarts.map((x) => x.url))}`
          );
        }
      } else if (tapStarts.length < record.tapEvents.length) {
        failures.push(`${id}: tap emitted ${record.tapEvents.length} events but only ${tapStarts.length} WebAudio starts`);
      }

      prepare();
      const holdTicks = isAutoCharge ? 80 : isChargeRelease ? 25 : 45;
      startsBefore = harness.ctx.starts.length;
      for (let t = 0; t < holdTicks + 15; t++) {
        const h = step({ buttons: t < holdTicks ? BTN.FIRE_PRIMARY : 0 });
        for (const ev of h.audio_events) {
          assertKeyResolvable(ev.key, `${id} hold@${t}`);
          record.holdEvents.push({ t, key: ev.key, pos: ev.pos, gain: ev.gain });
        }
        feedTick(h);
        harness.ctx.finishAllActive();
      }
      const holdStarts = harness.ctx.starts.slice(startsBefore);
      record.webAudioStarts += holdStarts.length;

      if(id==="sentinel_gun"){
        assert(!record.holdEvents.some(e=>e.key===expectedFireKey));
        for(const suffix of ["_in","","_out"])
          assert.equal(holdStarts.filter(e=>e.url.endsWith("/sentinel_gun_fire"+suffix+".ogg")).length,1);
      } else if (isAuto) {
        if (id === "flamethrower") {
          const ftStarts = holdStarts.filter((st) => st.url.includes("flamethrower_fire"));
          if (ftStarts.length < 1) {
            failures.push(`flamethrower: sustained hold must start flamethrower_fire track`);
          }
        } else {
          const fireCount = record.holdEvents.filter((e) => e.key === expectedFireKey).length;
          if (fireCount < 2) {
            failures.push(`${id}: automatic weapon expected >=2 ${expectedFireKey} events in ${holdTicks} ticks, got ${fireCount}`);
          }
        }
        if (id === "smg") {
          const smgStarts = holdStarts.filter((st) => st.url.includes("smg_loop"));
          if (smgStarts.length !== 3) {
            failures.push(`smg: sustained ${holdTicks}-tick hold (${fireCount} shots) must play 1 in + 1 loop + 1 out = 3 starts, got ${smgStarts.length}`);
          }
        }
      } else if (isChargeRelease) {
        const chg = holdStarts.filter(s=>s.url.includes("plasma_pistol_charge_in"));
        const over = record.holdEvents.filter((e) => e.key === "plasma_pistol_overcharge");
        if (chg.length !== 1 || over.length !== 1 || over[0].t !== holdTicks) {
          failures.push(`${id}: charged hold expected plasma_pistol_charge@0 + plasma_pistol_overcharge@${holdTicks}, got ${JSON.stringify(record.holdEvents)}`);
        }
      } else if (isAutoCharge) {
        const chg = record.holdEvents.filter((e) => e.key === "spartan_laser_charge");
        const fire = record.holdEvents.filter((e) => e.key === "spartan_laser_fire");
        if (chg.length !== 1 || fire.length !== 1 || fire[0].t < 70 || fire[0].t > 76) {
          failures.push(`${id}: full charge expected spartan_laser_charge@0 + spartan_laser_fire@~74, got ${JSON.stringify(record.holdEvents)}`);
        }
        if (id === "spartan_laser") {
          const inS = holdStarts.filter((st) => st.url.includes("spartan_laser_charge_in"));
          const outS = holdStarts.filter((st) => st.url.includes("spartan_laser_charge_out"));
          const fireS = holdStarts.filter((st) => st.url.includes("spartan_laser_fire_main"));
          const ovhS = holdStarts.filter((st) => st.url.includes("spartan_laser_overheat"));
          const lodS = holdStarts.filter((st) => st.url.includes("spartan_laser_lod_far"));
          if (inS.length !== 1 || outS.length !== 1 || fireS.length !== 1 || ovhS.length !== 1 || lodS.length !== 0) {
            failures.push(
              `spartan_laser: full hold must play 1 in + 1 out + 1 fire_main + 1 overheat and 0 lod_far locally, got ${JSON.stringify(holdStarts.map((x) => x.url))}`
            );
          }
        }
      } else if (!isMeleeOnly) {
        const fireCount = record.holdEvents.filter((e) => e.key === expectedFireKey).length;
        if (fireCount !== 1) {
          failures.push(`${id}: semi/burst (spf=${spf}) expected 1 ${expectedFireKey} on single hold, got ${fireCount}`);
        }
      }

      prepare();
      startsBefore = harness.ctx.starts.length;
      for (let t = 0; t < 30; t++) {
        const h = step({ buttons: t === 0 ? BTN.MELEE : 0 });
        for (const ev of h.audio_events) {
          assertKeyResolvable(ev.key, `${id} melee@${t}`);
          record.meleeEvents.push({ t, key: ev.key, pos: ev.pos, gain: ev.gain });
        }
        feedTick(h);
        harness.ctx.finishAllActive();
      }
      const meleeStarts = harness.ctx.starts.slice(startsBefore);
      record.webAudioStarts += meleeStarts.length;

      const expectedMeleeKey = isSword ? "sword_swing" : id === "battle_rifle" ? "br_melee1" : `melee/${id}/strike`;
      // motor/actions.cpp::actions_weapon_prevents_melee reads bits 9/13.
      if (def.flags & ((1 << 9) | (1 << 13))) {
        assert(["flamethrower","machinegun_turret","missile_pod","plasma_cannon"].includes(id), id);
        assert(!record.meleeEvents.some((e) => /melee|swing|hammer_blast/.test(e.key)), id);
      } else if (!record.meleeEvents.some((e) => e.key === expectedMeleeKey && e.t === 0)) {
        failures.push(`${id}: BTN.MELEE expected ${expectedMeleeKey}@0, got ${JSON.stringify(record.meleeEvents)}`);
      }
      if (isHammer && record.meleeEvents.some((e) => e.key === "hammer_blast")) {
        failures.push(`${id}: unassisted BTN.MELEE must NOT emit hammer_blast`);
      }

      weaponReport.push(record);
      } catch (err) {
        const hint = isHammer && !def.action_frames
          ? " (sandbox_data.json missing action_frames for hammer; game.rs:1982 panics)"
          : "";
        failures.push(`${id}: WASM/runtime error: ${err?.message || err}${hint}`);
        record.error = `${err?.message || err}${hint}`;
        weaponReport.push(record);
        s = await loadSim("guardian", 0, 4, 117);
        yaw = frame(s).cam[3];
      }
    }

    const pr = weaponReport.find((r) => r.id === "plasma_rifle");
    const prRed = weaponReport.find((r) => r.id === "plasma_rifle_red");
    const prShots = pr.holdEvents.filter((e) => e.key === "plasma_rifle_fire").map((e) => e.t);
    const prRedShots = prRed.holdEvents.filter((e) => e.key === "plasma_rifle_red_fire").map((e) => e.t);
    if (!(prRedShots[1] < prShots[1])) {
      failures.push(`plasma_rifle_red cadence (${prRedShots.slice(0, 5)}) should fire faster than plasma_rifle (${prShots.slice(0, 5)})`);
    }

    s.sim_reset_match(0, 4, 117);
    engine.beginMatch();
    harness.ctx.starts.length = 0;
    let h = hud(s);
    assert.equal(h.weapon.id, "battle_rifle", "Showcase must start with battle_rifle");
    assert.equal(h.secondary.id, "energy_blade", "Showcase secondary must be energy_blade");
    let fr = frame(s);
    engine.match.update(h, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
    assert(harness.ctx.starts.some((st) => st.url.includes("br_ready")), "BR spawn must play br_ready");

    const zoomInStart = harness.ctx.starts.length;
    h = step({ buttons: BTN.ZOOM });
    fr = frame(s);
    engine.match.update(h, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
    engine.playEvents(h.audio_events, [...fr.cam].slice(0,3), fr.cam[3]);
    assert(
      harness.ctx.starts.slice(zoomInStart).some((st) => st.url.includes("battle_rifle_zoom_in")),
      "BR zoom-in must play battle_rifle_zoom_in"
    );
    for (let i = 0; i < 6; i++) {
      h = step();
      fr = frame(s);
      engine.match.update(h, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
    }
    const zoomOutStart = harness.ctx.starts.length;
    h = step({ buttons: BTN.ZOOM });
    fr = frame(s);
    engine.match.update(h, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
    engine.playEvents(h.audio_events, [...fr.cam].slice(0,3), fr.cam[3]);
    assert(
      harness.ctx.starts.slice(zoomOutStart).some((st) => st.url.includes("battle_rifle_zoom_out")),
      "BR zoom-out must play battle_rifle_zoom_out"
    );

    step({ buttons: BTN.FIRE_PRIMARY });
    for (let i = 0; i < 16; i++) step();
    const partialReload = step({ buttons: BTN.RELOAD });
    assert(
      partialReload.audio_events.some((e) => e.key === "br_reload_full"),
      `BR partial manual reload must emit br_reload_full, got ${JSON.stringify(partialReload.audio_events)}`
    );

    s.sim_reset_match(0, 4, 117);
    for (let i = 0; i < 20; i++) step();
    // Reload immediately after the last round, before automatic recovery.
    let empty;
    for(let t=0;t<12*16;t++){
      empty=step({buttons:t%16===0 ? BTN.FIRE_PRIMARY : 0});
      if(!empty.weapon.mag)break;
    }
    assert.equal(empty.weapon.mag,0);
    assert.equal(empty.player.reload_stage,0);
    const emptyManualReload=step({buttons:BTN.RELOAD});
    assert(
      emptyManualReload.audio_events.some((e) => e.key === "br_reload_empty"),
      `BR empty manual reload must emit br_reload_empty, got ${JSON.stringify(emptyManualReload.audio_events)}`
    );

    s.sim_reset_match(0, 4, 117);
    const swapEvents = [];
    for (let i = 0; i < 30; i++) {
      const sh = step({ buttons: i === 0 ? BTN.SWAP_WEAPON : 0 });
      swapEvents.push(...sh.audio_events.map((e) => e.key));
    }
    assert(swapEvents.includes("sword_equip"), `Swapping to energy_blade must emit sword_equip, got ${JSON.stringify(swapEvents)}`);

    for (const hammerId of ["gravity_hammer", "golf_club"]) {
      try {
        s.sim_reset_match(0, 4, 117);
        step({ give: weaponIds.indexOf(hammerId) });
        for (let i = 0; i < 25; i++) step();
        let lastEvs = [];
        let lastHud;
        for (let c = 0; c < 13; c++) {
          lastEvs = [];
          for (let t = 0; t < 45; t++) {
            lastHud = step({ buttons: t === 0 ? BTN.FIRE_PRIMARY : 0 });
            lastEvs.push(...lastHud.audio_events.map((e) => e.key));
          }
        }
        assert.equal(lastHud.weapon.battery, 0, `${hammerId} should be depleted after 12 powered swings`);
        assert(
          lastEvs.includes(`melee/${hammerId}/strike`) && !lastEvs.includes("hammer_blast"),
          `${hammerId} depleted primary swing must emit melee/${hammerId}/strike without hammer_blast, got ${JSON.stringify(lastEvs)}`
        );
      } catch (err) {
        const hint = !sandboxData.weapons[hammerId]?.action_frames
          ? " (sandbox_data.json missing action_frames; game.rs:1982 panics)"
          : "";
        failures.push(`${hammerId} depleted check: ${err?.message || err}${hint}`);
        s = await loadSim("guardian", 0, 4, 117);
        yaw = frame(s).cam[3];
      }
    }

    if (failures.length > 0) {
      throw new Error(`${failures.length} weapon check failure(s):\n      - ${failures.join("\n      - ")}`);
    }

    return { summary: `28/28 weapons verified (onset, auto/burst/charge/melee/support/BR/Beam/Brute PR/Hammer/Sword)` };
  } finally {
    harness.restore();
  }
});

await runCheck("zoom_transitions_and_listener_tracks", async () => {
  const s=await loadSim("guardian",0,4,117);
  const {engine,harness}=await createEngine({asyncOnEnded:false});
  const {ctx}=harness;
  try{
    await loadAllEngineClips(engine);
    const eye=[0,0,0];
    const step=(buttons=0,give=-1)=>{
      s.sim_set_player_input(0,0,0,0,buttons,0,give,-1);
      s.sim_step(1/30);
      ctx.currentTime+=1/30;
      const h=hud(s),fr=frame(s);
      engine.match.update(h,eye,0,fr.h,fr.f);
      engine.playEvents(h.audio_events,eye,0);
      return h;
    };
    const equip=id=>{
      s.sim_reset_match(0,4,117);
      engine.beginMatch();
      step(0,weaponIds.indexOf(id));
      for(let i=0;i<40;++i)step();
      ctx.finishAllActive();
      ctx.starts.length=0;
    };
    const scoped=weaponIds.filter(id=>sandboxData.weapons[id]["magnification levels"]>0);
    assert.equal(scoped.length,9);
    for(const id of scoped){
      equip(id);
      const n=sandboxData.weapons[id]["magnification levels"];
      for(let i=0;i<=n;i++){
        const key="zoom/"+id+"/"+(i<n?"in":"out"),group=matchAudioManifest.events.zoom[key];
        const starts=ctx.starts.length;
        const h=step(BTN.ZOOM);
        assert.equal(h.zoom_level,i<n?i:-1,id+" stage "+i);
        const events=h.audio_events.filter(e=>e.key.startsWith("zoom/"));
        assert.equal(events.length,1,id+" expected one transition event");
        assert.equal(events[0].key,key);
        assert(!events[0].pos);
        for(let f=0;f<8;f++)step();
        const played=ctx.starts.slice(starts).filter(e=>e.url.includes("zoom_"));
        assert.equal(played.length,1,id+" must play one click");
        assert(played[0].url.endsWith("/"+group+".ogg"),played[0].url+" "+key);
        ctx.finishAllActive();
      }
    }
    equip("plasma_pistol");
    const hold=[];
    for(let i=0;i<98;i++)hold.push(step(BTN.FIRE_PRIMARY));
    const scales=hold.map(h=>h.weapon_sounds.find(s=>s.key==="plasma_pistol_charge")?.scale);
    assert(Math.abs(scales[0]-1/24)<1e-5 && scales[23]===1 && scales[97]===1);
    const inSrc=ctx.starts.filter(s=>s.url.includes("/plasma_pistol_charge_in."));
    const loop=ctx.starts.filter(s=>s.url.includes("/plasma_pistol_charge") && s.loop && !s.url.includes("projectile"));
    assert.equal(inSrc.length,1); assert.equal(loop.length,1);
    assert(inSrc[0].duration>2.58&&inSrc[0].duration<2.60);
    assert(Math.abs(loop[0].startTime-inSrc[0].startTime-inSrc[0].duration)<1e-6);
    const shot=step();
    assert(!shot.weapon_sounds.some(s=>s.key==="plasma_pistol_charge"));
    assert(loop[0].source.stopped && Math.abs(loop[0].source.stopTime-ctx.currentTime-.2)<1e-6);
    equip("plasma_pistol");step(BTN.FIRE_PRIMARY);step(0,weaponIds.indexOf("magnum"));
    assert(![...engine.match.loops.keys()].some(k=>k.includes("plasma_pistol_charge")));
    assert(ctx.starts.find(s=>s.url.includes("plasma_pistol_charge_in")).source.stopped);
    equip("sentinel_gun");
    for(let t=0;t<25;t++)step(BTN.FIRE_PRIMARY);
    const beam=ctx.starts.filter(s=>s.url.includes("sentinel_gun_fire"));
    assert.equal(beam.length,2);
    assert.equal(beam[0].startTime,beam[1].startTime);
    assert(beam.find(s=>s.loop).duration>4.3);
    step();assert.equal(ctx.starts.filter(s=>s.url.includes("sentinel_gun_fire_out")).length,0);
    step();step();assert.equal(ctx.starts.filter(s=>s.url.includes("sentinel_gun_fire_out")).length,1);
    const fr=frame(s),h=step(),play=(flags,voices=[])=>engine.match.update({...h,shield_sounds:flags,weapon_sounds:voices},eye,0,fr.h,fr.f);
    for(let i=0;i<300;++i){ctx.currentTime+=1/120;play(4);}
    const low=ctx.starts.filter(s=>s.url.endsWith("/shield_low.ogg"));
    assert.equal(low.length,1);
    assert(low[0].loop && low[0].duration>3.62);
    play(8);assert(low[0].source.stopped);
    play(1);play(0);
    assert(![...engine.match.loops.keys()].some(k=>k.startsWith("hud:")));
    const voices=[1,2].map(id=>({id,key:"autoturret_fire",scale:1,pos:[5,id,0]}));
    for(let t=0;t<120;t++)play(0,voices);
    play(0,voices.slice(0,1)); play(0);
    for(const suffix of ["_in","","_out"])
      assert.equal(ctx.starts.filter(s=>s.url.endsWith("/autoturret_fire"+suffix+".ogg")).length,2);
    engine.beginMatch();ctx.starts.length=0;
    engine.playKey("sword_equip",[21,0,0],eye,0,1,null,0,2);
    assert.equal(ctx.starts.length,0);
    engine.playKey("sword_equip",[1,0,0],eye,0,1,null,0,2);
    engine.playKey("sword_equip",[1,0,0],eye,0,1,null,0,2);
    assert.equal(ctx.starts.filter(s=>!s.source.stopped).length,1);
    assert(Math.abs(ctx.starts[0].gainValue-Math.pow(10,-6/20))<1e-4);
    return {summary:"9 zoomable weapons, two-step scopes, plasma intro and cancel, Sentinel Beam, shield transitions, turret overlap and sword preemption"};
  }finally{harness.restore();}
});

await runCheck("empty_mag_auto_reload_and_dryfire_audio", async () => {
  const s = await loadSim("guardian", 0, 4, 117);
  const yaw = frame(s).cam[3];
  const step = ({ buttons = 0, give = -1 } = {}) => {
    s.sim_set_player_input(0, 0, yaw, 0, buttons, 0, give, -1);
    s.sim_step(1 / 30);
    return hud(s);
  };

  const failures = [];

  s.sim_reset_match(0, 4, 117);
  for (let i = 0; i < 20; i++) step();
  // weapons.cpp:3488-3497 starts auto-reload on recovery even when the
  // trigger has been released. A later trigger must not replay the cue.
  let brAuto;
  for(let t=0;t<12*16;t++){
    brAuto=step({buttons:t%16===0 ? BTN.FIRE_PRIMARY : 0});
    if(brAuto.player.reload_stage===1)break;
  }
  assert.equal(brAuto.weapon.mag,0);
  assert(brAuto.weapon.reserve>0);
  assert.equal(brAuto.player.reload_stage,1);
  assert.equal(brAuto.audio_events.filter(e=>e.key==="br_reload_empty").length,1);
  assert(!step({buttons:BTN.FIRE_PRIMARY}).audio_events.some(e=>e.key==="br_reload_empty"));

  s.sim_reset_match(0, 4, 117);
  step({ give: weaponIds.indexOf("assault_rifle") });
  for (let i = 0; i < 25; i++) step();
  let arReloadTick = null;
  for (let t = 0; t < 130; t++) {
    const h = step({ buttons: BTN.FIRE_PRIMARY });
    if (h.player.reload_stage === 1 && arReloadTick === null) {
      arReloadTick = { t, events: h.audio_events };
      break;
    }
  }
  assert(arReloadTick !== null, "Holding fire on AR past 32 rounds must start auto-reload");
  if (!arReloadTick.events.some((e) => e.key === "reload/assault_rifle/empty" || e.key === "reload")) {
    failures.push(
      `assault_rifle auto-reload on empty-mag fire at tick ${arReloadTick.t} entered reload_stage=1 with NO reload audio event (events=${JSON.stringify(arReloadTick.events)}; ref crates/h3-sim/src/weapons.rs:837)`
    );
  }

  s.sim_reset_match(0, 4, 117);
  step({ give: weaponIds.indexOf("rocket_launcher") });
  for (let i = 0; i < 25; i++) step();
  let sawDryfire = false;
  let sawAutoReloadAudio = false;
  let sawAutoReloadState = false;
  for (let shot = 0; shot < 10; shot++) {
    for (let t = 0; t < 90; t++) {
      const prevStage = hud(s).player.reload_stage;
      const h = step({ buttons: t === 0 ? BTN.FIRE_PRIMARY : 0 });
      if (prevStage === 0 && h.player.reload_stage === 1) {
        sawAutoReloadState = true;
        if (h.audio_events.some((e) => e.key === "reload/rocket_launcher/empty" || e.key === "reload")) sawAutoReloadAudio = true;
      }
      if (h.audio_events.some((e) => e.key === "dryfire/rocket_launcher" || e.key === "dryfire")) sawDryfire = true;
      if (sawDryfire) break;
    }
    if (sawDryfire) break;
  }
  assert(sawDryfire, "Draining rocket_launcher completely must emit dryfire");
  assert(sawAutoReloadState, "Draining rocket_launcher mag must trigger auto-reload");
  if (!sawAutoReloadAudio) {
    failures.push(
      "rocket_launcher auto-reload on empty-mag fire entered reload_stage=1 with NO reload audio event (ref crates/h3-sim/src/weapons.rs:884)"
    );
  }

  if (failures.length > 0) {
    throw new Error(failures.join("\n      "));
  }
  return { summary: "Auto-reload and dryfire audio verified" };
});

await runCheck("respawn_countdown_and_spawn_audio", async () => {
  const s = await loadSim("guardian", 0, 4, 117);
  const yaw = frame(s).cam[3];
  const step = ({ buttons = 0, give = -1, pitch = 0 } = {}) => {
    s.sim_set_player_input(0, 0, yaw, pitch, buttons, 0, give, -1);
    s.sim_step(1 / 30);
    return hud(s);
  };

  const { engine, harness } = await createEngine({ asyncOnEnded: false });
  await loadAllEngineClips(engine);
  try {
    step({ give: weaponIds.indexOf("rocket_launcher") });
    for (let i = 0; i < 30; i++) step();
    harness.ctx.starts.length = 0;

    let diedTick = -1;
    const countdownTicks = [];
    let respawnTick = -1;
    let sawDeath = false;

    for (let t = 0; t < 240; t++) {
      const h = step({ buttons: t === 0 ? BTN.FIRE_PRIMARY : 0, pitch: -1.5 });
      const fr = frame(s);
      const eye = [fr.cam[0], fr.cam[1], fr.cam[2]];
      engine.playEvents(h.audio_events, eye, fr.cam[3]);
      if (diedTick < 0 && !h.player.alive) diedTick = t;
      for (const ev of h.audio_events) {
        if (ev.key === "death") sawDeath = true;
        if (ev.key === "countdown_for_respawn") countdownTicks.push(t);
        if (ev.key === "player_respawn") respawnTick = t;
      }
      if (diedTick >= 0 && h.player.alive) break;
    }

    assert(diedTick >= 0 && sawDeath, "Self-rocket must kill player and emit death audio");
    assert.equal(countdownTicks.length, 3, `Expected 3 countdown_for_respawn beeps, got ${JSON.stringify(countdownTicks)}`);
    assert.equal(countdownTicks[1] - countdownTicks[0], 30, `Beep 1->2 spacing must be 30 ticks, got ${countdownTicks}`);
    assert.equal(countdownTicks[2] - countdownTicks[1], 30, `Beep 2->3 spacing must be 30 ticks, got ${countdownTicks}`);
    assert(respawnTick > countdownTicks[2], `Expected player_respawn after 3rd countdown beep (got ${respawnTick})`);

    const countdownStarts = harness.ctx.starts.filter((st) => st.url === "/assets/match_audio/countdown_for_respawn.ogg");
    const respawnStarts = harness.ctx.starts.filter((st) => st.url === "/assets/match_audio/player_respawn.ogg");
    assert.equal(countdownStarts.length, 3, "WebAudio must start 3 countdown_for_respawn voices");
    assert.equal(respawnStarts.length, 1, "WebAudio must start 1 player_respawn voice");
    assert(Math.abs(countdownStarts[0].gainValue - 0.354813) < 1e-3, `countdown_for_respawn gain mismatch: ${countdownStarts[0].gainValue}`);
    assert(Math.abs(respawnStarts[0].gainValue - 0.501187) < 1e-3, `player_respawn gain mismatch: ${respawnStarts[0].gainValue}`);

    return { summary: `death@${diedTick}, 3x countdown@${countdownTicks.join(",")}, player_respawn@${respawnTick}` };
  } finally {
    harness.restore();
  }
});

await runCheck("camo_activate_loop_and_deactivate", async () => {
  const s = await loadSim("guardian", 0, 4, 117);
  const yaw = frame(s).cam[3];
  const step = ({ equipment = -1 } = {}) => {
    s.sim_set_player_input(0, 0, yaw, 0, 0, 0, -1, equipment);
    s.sim_step(1 / 30);
    return hud(s);
  };

  const { engine, harness } = await createEngine({ asyncOnEnded: false });
  await loadAllEngineClips(engine);
  try {
    const blueIdx = hud(s).equipment_catalog.findIndex((e) => e.id === "powerup_blue");
    assert(blueIdx >= 0, "powerup_blue missing from equipment_catalog");
    harness.ctx.starts.length = 0;

    const h0 = step({ equipment: blueIdx });
    assert(h0.audio_events.some((e) => e.key === "invisibility_activate"), "powerup_blue must emit invisibility_activate");
    assert(!h0.audio_events.some((e) => e.key === "shield_recharge"), "powerup_blue must not emit shield_recharge");
    assert.equal(h0.player.camo_active, true, "powerup_blue must activate camo");

    let fr = frame(s);
    engine.match.update(h0, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
    engine.playEvents(h0.audio_events, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3]);

    const actStart = harness.ctx.starts.find((st) => st.url === "/assets/match_audio/invisibility_activate.ogg");
    const loopStart = harness.ctx.starts.find((st) => st.url === "/assets/match_audio/invisibility_loop.ogg");
    assert(actStart, "invisibility_activate must start WebAudio playback");
    assert(loopStart && loopStart.loop === true, "camo_active must start looping invisibility_loop");
    assert(engine.match.loops.has("camo"), "MatchAudio must track active camo loop");

    let deactivateTick = -1;
    for (let t = 1; t <= 950; t++) {
      const h = step();
      fr = frame(s);
      engine.match.update(h, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3], fr.h, fr.f);
      engine.playEvents(h.audio_events, [fr.cam[0], fr.cam[1], fr.cam[2]], fr.cam[3]);
      if (h.audio_events.some((e) => e.key === "invisibility_deactivate")) {
        deactivateTick = t;
        break;
      }
    }
    assert(deactivateTick > 0, "Camo expiry must emit invisibility_deactivate");
    assert(!engine.match.loops.has("camo"), "Camo expiry must retire invisibility_loop");
    assert(loopStart.source.stopped, "Retired invisibility_loop source must have stop() called");
    assert(
      harness.ctx.starts.some((st) => st.url === "/assets/match_audio/invisibility_deactivate.ogg"),
      "invisibility_deactivate must start WebAudio playback"
    );

    return { summary: `invisibility_activate@0, invisibility_loop active, invisibility_deactivate@${deactivateTick} + loop retired` };
  } finally {
    harness.restore();
  }
});

await runCheck("simultaneous_explosive_layers_and_crate_loops", async () => {
  const { engine, harness } = await createEngine({ asyncOnEnded: false });
  await loadAllEngineClips(engine);
  try {
    const batteries = guardianMeta.crates.filter((c) => c.id === "battery");
    const cores = guardianMeta.crates.filter((c) => c.id === "power_core_for_stable");
    assert(batteries.length >= 2 && cores.length >= 1, "Guardian meta must include battery and power_core_for_stable crates");

    const f32Pos = (p) => p.map((v) => Math.fround(v));
    const bat0 = f32Pos(batteries[0].damage.center);
    const bat1 = f32Pos(batteries[1].damage.center);
    const core0 = f32Pos(cores[0].damage.center);
    const nearEye = [bat0[0] + 3, bat0[1], bat0[2]];

    harness.ctx.starts.length = 0;
    engine.playEvents([{ key: "cov_damage_large", pos: bat0, gain: 0.85 }], nearEye, 0);
    assert.equal(harness.ctx.starts.length, 2, `battery detonation must start 2 layers, got ${harness.ctx.starts.length}`);
    assert.notEqual(
      harness.ctx.starts[0].url,
      harness.ctx.starts[1].url,
      "2-layer battery detonation should pick distinct cov_damage_large permutations"
    );

    harness.ctx.starts.length = 0;
    engine.playEvents([{ key: "cov_damage_large", pos: core0, gain: 0.85 }], [core0[0] + 3, core0[1], core0[2]], 0);
    assert.equal(harness.ctx.starts.length, 1, `power_core_for_stable detonation must start 1 layer, got ${harness.ctx.starts.length}`);

    harness.ctx.starts.length = 0;
    engine.playEvents(
      [
        { key: "cov_damage_large", pos: bat0, gain: 0.85 },
        { key: "cov_damage_large", pos: bat1, gain: 0.85 },
      ],
      nearEye,
      0
    );
    assert.equal(harness.ctx.starts.length, 4, `2 simultaneous battery detonations must start 4 voices, got ${harness.ctx.starts.length}`);

    harness.ctx.starts.length = 0;
    const midEye = [bat0[0] + 50, bat0[1], bat0[2]];
    engine.playEvents([{ key: "cov_damage_large", pos: bat0, gain: 0.85 }], midEye, 0);
    assert.equal(harness.ctx.starts.length, 2, "cov_damage_large at 50 WU (< max_distance 100) must still play");
    const expectedMidGain = ((100 - 50) / (100 - 15)) * 0.85 * matchAudioManifest.groups.cov_damage_large.gain;
    assert(
      Math.abs(harness.ctx.starts[0].gainValue - expectedMidGain) < 1e-3,
      `cov_damage_large 50 WU gain mismatch: got ${harness.ctx.starts[0].gainValue}, expected ${expectedMidGain}`
    );

    harness.ctx.starts.length = 0;
    engine.playEvents([{ key: "cov_damage_large", pos: bat0, gain: 0.85 }], [bat0[0] + 105, bat0[1], bat0[2]], 0);
    assert.equal(harness.ctx.starts.length, 0, "cov_damage_large beyond max_distance (105 > 100 WU) must be culled");

    const fakeHeader = new Uint32Array(20);
    fakeHeader[16] = guardianMeta.crates.length;
    fakeHeader[17] = 0;
    const fakeFloats = new Float32Array(guardianMeta.crates.length * 2);
    for (let i = 0; i < guardianMeta.crates.length; i++) fakeFloats[2 * i] = 1;
    engine.match.update({ player: { weapon_id: "assault_rifle", zoom_level: -1, camo_active: false }, vehicle: null }, nearEye, 0, fakeHeader, fakeFloats);
    assert(engine.match.loops.has("crate0"), "Nearby intact battery crate must start cov_battery_loop");
    fakeFloats[0] = 0;
    engine.match.update({ player: { weapon_id: "assault_rifle", zoom_level: -1, camo_active: false }, vehicle: null }, nearEye, 0, fakeHeader, fakeFloats);
    assert(!engine.match.loops.has("crate0"), "Destroyed battery crate must retire cov_battery_loop");

    return { summary: "battery=2 layers (distinct variants), core=1 layer, dual-battery=4 simultaneous, 50/105 WU falloff + ambient loop lifecycle" };
  } finally {
    harness.restore();
  }
});

await runCheck("gains_panning_mute_and_simultaneous_multiplayer_overlaps", async () => {
  const { engine, harness } = await createEngine({ asyncOnEnded: false });
  await loadAllEngineClips(engine);
  try {
    const eye = [0, 0, 0];
    const yaw = 0;

    engine.setVolume(0.5);
    assert.equal(engine.master.gain.value, 0.5, "setVolume(0.5) must update master gain");
    engine.setMuted(true);
    assert.equal(engine.master.gain.value, 0, "setMuted(true) must silence master gain");
    harness.ctx.starts.length = 0;
    engine.playKey("assault_rifle_fire", null, eye, yaw, 0.85);
    assert.equal(harness.ctx.starts.length, 0, "Muted engine must not start voices");
    engine.setMuted(false);
    assert.equal(engine.master.gain.value, 0.5, "setMuted(false) must restore volume");

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    engine.playKey("assault_rifle_fire", [0, -5, 0], eye, yaw, 0.85, null, 0, 1);
    engine.playKey("assault_rifle_fire", [0, 5, 0], eye, yaw, 0.85, null, 0, 2);
    const arMainStarts = harness.ctx.starts.filter((st) => st.url.includes("assault_rifle_fire"));
    const arLodStarts = harness.ctx.starts.filter((st) => st.url.includes("lod_far"));
    assert.equal(arMainStarts.length, 2, "Simultaneous opposite-side AR shots must both start");
    assert.equal(arLodStarts.length, 2, "Remote AR shots at 5 WU must also trigger lod_far layer");
    assert(arMainStarts[0].panValue > 0.99, `Right-side shot pan should be +1, got ${arMainStarts[0].panValue}`);
    assert(arMainStarts[1].panValue < -0.99, `Left-side shot pan should be -1, got ${arMainStarts[1].panValue}`);
    assert(arMainStarts[0].gainValue > 0.1 && arMainStarts[0].gainValue <= 1.0, `H3 attenuated gain out of range: ${arMainStarts[0].gainValue}`);

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    engine.playKey("assault_rifle_fire", [120, 0, 0], eye, yaw, 0.85);
    assert.equal(harness.ctx.starts.length, 0, "AR fire + lod_far beyond 100 WU max_distance must be culled");

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    engine.playEvents(
      [
        { key: "battle_rifle_fire", pos: null, gain: 0.85 },
        { key: "battle_rifle_fire", pos: [4, 0, 0], gain: 0.85 },
        { key: "battle_rifle_fire", pos: [15, 0, 0], gain: 0.85 },
        { key: "beam_rifle_fire", pos: null, gain: 0.85 },
        { key: "beam_rifle_fire", pos: [5, 0, 0], gain: 0.85 },
        { key: "plasma_turret_fire", pos: null, gain: 0.85 },
        { key: "plasma_turret_fire", pos: [10, 0, 0], gain: 0.85 },
      ],
      eye,
      yaw
    );
    const urls = harness.ctx.starts.map((st) => st.url);
    assert.equal(urls.filter((u) => u.includes("battle_rifle_fire")).length, 3, "All 3 simultaneous BR shots must play");
    assert.equal(urls.filter((u) => u.includes("eject_br")).length, 2, "eject_br must play for local + 4 WU bot, culled at 15 WU (> max_distance 10)");
    assert.equal(urls.filter((u) => u.includes("beam_rifle_fire")).length, 2, "Both local and remote Beam Rifle shots must play");
    assert.equal(urls.filter((u) => u.includes("beam_rifle_fp")).length, 1, "beam_rifle_fp must play ONLY for local shooter");
    assert.equal(urls.filter((u) => u.includes("plasma_turret_fire")).length, 2, "Both local and remote plasma_turret_fire shots must play");

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    for (let i = 0; i < 10; i++) engine.playKey("sentinel_gun_fire", null, eye, yaw, 0.85);
    assert.equal(harness.ctx.starts.length, 10, "Rapid-fire 10 consecutive shots must never be throttled by shared cooldown");

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    engine.playKey("footstep", null, eye, yaw, 0.32);
    engine.playKey("footstep", null, eye, yaw, 0.32);
    engine.playKey("footstep", [2, 0, 0], eye, yaw, 0.32);
    engine.playKey("footstep", [5, 0, 0], eye, yaw, 0.32);
    assert.equal(harness.ctx.starts.length, 3, "Duplicate local footstep within 130ms must throttle while distinct bot footsteps play");

    harness.ctx.finishAllActive();
    harness.ctx.starts.length = 0;
    for (let i = 0; i < 25; i++) engine.playKey("frag_bounce", [2 + (i % 5), 0, 0], eye, yaw, 0.85, null, 0, i);
    assert.equal(harness.ctx.starts.length, 24, "World voices must cap at maxVoices=24");
    const oldestWorld = harness.ctx.starts[0].source;
    engine.playKey("magnum_fire", null, eye, yaw, 0.85);
    assert(harness.ctx.starts.length >= 25, "Local player fire at maxVoices=24 must evict oldest world voice and still play");
    assert.equal(oldestWorld.stopped, true, "Oldest world voice must be stopped upon local eviction");

    return { summary: "Mute/volume, pan, distance falloff, simultaneous multiplayer fire, rapid-fire, footstep throttle, and 24-voice local eviction passed" };
  } finally {
    harness.restore();
  }
});

await runCheck("delayed_first_load_deadline_and_scene_cancellation", async () => {
  const gates = new Map();
  const makeGate = (substr) => {
    let release;
    const p = new Promise((r) => { release = r; });
    gates.set(substr, { p, release });
    return () => release();
  };

  const { engine, harness } = await createEngine({
    asyncOnEnded: false,
    waitPreload: true,
    fetchGate: async (url) => {
      for (const [sub, g] of gates.entries()) {
        if (url.includes(sub)) {
          await g.p;
          return;
        }
      }
    },
  });

  try {
    engine.buffers.clear();
    engine.loading.clear();
    harness.ctx.starts.length = 0;

    const releaseMelee = makeGate("br_melee1");
    engine.playKey("br_melee1", null, [0, 0, 0], 0, 0.8);
    assert.equal(harness.ctx.starts.length, 0, "Uncached clip must not play synchronously before decode");
    releaseMelee();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.ctx.starts.length, 1, "Delayed first-load resolving before deadline must play once");
    const expectedMeleeGain = 0.8 * matchAudioManifest.groups.br_melee1.gain;
    assert(
      Math.abs(harness.ctx.starts[0].gainValue - expectedMeleeGain) < 1e-4,
      `Delayed first-load must preserve single group gain (${expectedMeleeGain}), got ${harness.ctx.starts[0].gainValue}`
    );
    gates.delete("br_melee1");

    harness.ctx.starts.length = 0;
    const releaseCountdown = makeGate("countdown_for_respawn");
    engine.playKey("countdown_for_respawn", null, [0, 0, 0], 0, 1.0);
    assert.equal(harness.ctx.starts.length, 0, "Uncached countdown_for_respawn must wait for fetch/decode");
    harness.advancePerfMs(500);
    releaseCountdown();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.ctx.starts.length, 0, "Delayed first-load finishing past entry.duration deadline must be discarded");
    gates.delete("countdown_for_respawn");

    harness.ctx.starts.length = 0;
    engine.buffers.delete("/assets/match_audio/battle_rifle_zoom_in.ogg");
    const releaseZoom = makeGate("battle_rifle_zoom_in");
    engine.playKey("battle_rifle_zoom_in", null, [0, 0, 0], 0, 1.0);
    assert.equal(harness.ctx.starts.length, 0, "Uncached battle_rifle_zoom_in must wait for fetch/decode");
    engine.beginMatch();
    releaseZoom();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.ctx.starts.length, 0, "Delayed first-load from previous match scene must be discarded after beginMatch()");
    assert(
      engine.buffers.has("/assets/match_audio/battle_rifle_zoom_in.ogg"),
      "Buffer decoded across match restart should stay cached for the new match"
    );
    engine.playKey("battle_rifle_zoom_in", null, [0, 0, 0], 0, 1.0);
    assert.equal(harness.ctx.starts.length, 1, "Cached clip must play immediately in the new match");
    gates.delete("battle_rifle_zoom_in");

    return { summary: "On-time delayed replay (no double gain), expired-deadline discard, and cross-scene beginMatch() discard verified" };
  } finally {
    harness.restore();
  }
});

await runCheck("match_restart_async_onended_voice_recovery", async () => {
  const { engine, harness } = await createEngine({ asyncOnEnded: true });
  await loadAllEngineClips(engine);
  try {
    const eye = [0, 0, 0];
    for (let i = 0; i < 24; i++) {
      engine.playKey("frag_bounce", [2 + (i % 4), 0, 0], eye, 0, 0.85, null, 0, i);
    }
    assert.equal(engine.activeVoices, 24, "Pre-restart match should have 24 active world voices");

    const fakeHeader = new Uint32Array(20);
    fakeHeader[16] = guardianMeta.crates.length;
    fakeHeader[17] = 0;
    const fakeFloats = new Float32Array(guardianMeta.crates.length * 2).fill(1);
    engine.match.update(
      { player: { weapon_id: "assault_rifle", zoom_level: -1, camo_active: true }, vehicle: null },
      guardianMeta.crates[0].damage.center,
      0,
      fakeHeader,
      fakeFloats
    );
    assert(engine.match.loops.size > 0, "Pre-restart match should have active loops");

    const prevScene = engine.scene;
    const prevSources = [...engine.sources];
    engine.beginMatch();

    assert.equal(engine.scene, prevScene + 1, "beginMatch() must increment scene");
    assert.equal(engine.sources.size, 0, "beginMatch() must clear sources");
    assert.equal(engine.worldSources.size, 0, "beginMatch() must clear worldSources");
    assert.equal(engine.match.loops.size, 0, "beginMatch() must stop and clear MatchAudio loops");
    assert(prevSources.every((src) => src.stopped), "beginMatch() must call stop() on every active source");

    const failures = [];
    if (engine.activeVoices !== 0) {
      failures.push(
        `beginMatch() left activeVoices=${engine.activeVoices} (expected 0) when WebAudio stop() delivers onended asynchronously (ref web/src/audio.js:103-111)`
      );
    }

    const beforeNewMatch = harness.ctx.starts.length;
    engine.playKey("frag_bounce", [3, 0, 0], eye, 0, 0.85);
    const newMatchWorldStarts = harness.ctx.starts.length - beforeNewMatch;
    if (newMatchWorldStarts !== 1) {
      failures.push(
        `World sound on tick 0 after beginMatch() was dropped (starts=${newMatchWorldStarts}, activeVoices=${engine.activeVoices}/${engine.maxVoices})`
      );
    }

    harness.ctx.flushEnded();
    const afterFlushVoices = engine.activeVoices;
    if (newMatchWorldStarts === 1 && afterFlushVoices !== 1) {
      failures.push(
        `Delayed onended callbacks from previous match corrupted new match activeVoices (got ${afterFlushVoices}, expected 1)`
      );
    }

    if (failures.length > 0) {
      throw new Error(failures.join("\n      "));
    }

    return { summary: "beginMatch() cleanly resets voices, stops loops/sources, and preserves tick-0 world playback under async onended" };
  } finally {
    harness.restore();
  }
});

const passed = results.filter((r) => r.status === "PASS").length;
const failed = results.filter((r) => r.status === "FAIL").length;
const reportPath = path.join(REPORT_DIR, "report.json");
fs.writeFileSync(
  reportPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      summary: { total: results.length, passed, failed },
      results,
      weapons: weaponReport,
    },
    null,
    2
  )
);

console.log(`\nAudio verification complete: ${passed}/${results.length} passed, ${failed} failed. Report: work/audio-test/report.json`);
if (failed > 0) process.exit(1);
