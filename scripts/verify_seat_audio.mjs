import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AudioEngine } from "../web/src/audio.js";
import { mixManifests } from "../web/src/match_audio.js";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "web");
const ASSETS = path.join(WEB_DIR, "assets");
const DIR = path.join(ASSETS, "seat_audio");

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function normTag(p) {
  return p.replace(/\\/g, "/").toLowerCase();
}

async function probeClip(filePath, clip) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=codec_name,sample_rate,channels,duration",
    "-of",
    "json",
    filePath,
  ]);
  const stream = JSON.parse(stdout).streams?.[0];
  assert(stream, `No audio stream in ${clip.file}`);
  assert.equal(stream.codec_name, "opus", `${clip.file} codec`);
  assert.equal(Number(stream.sample_rate), 48000, `${clip.file} sample_rate`);
  assert.equal(Number(stream.channels), clip.channels, `${clip.file} channels`);
  const probedDur = Number(stream.duration);
  assert(Number.isFinite(probedDur) && probedDur > 0, `${clip.file} duration`);
  assert(
    Math.abs(probedDur - clip.duration) <= 0.08,
    `${clip.file} duration mismatch: probed=${probedDur} manifest=${clip.duration}`
  );

  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-nostdin",
    "-i",
    filePath,
    "-af",
    "astats=metadata=0:reset=0",
    "-f",
    "null",
    "-",
  ]);
  const chMatches = [
    ...stderr.matchAll(
      /Channel:\s*(\d+)[\s\S]*?Peak level dB:\s*([-+0-9.inf]+)\s*[\r\n]+[\s\S]*?RMS level dB:\s*([-+0-9.inf]+)/g
    ),
  ];
  assert.equal(
    chMatches.length,
    clip.channels,
    `${clip.file}: expected ${clip.channels} channel stats, got ${chMatches.length}`
  );
  for (const m of chMatches) {
    const ch = Number(m[1]);
    const peak = Number(m[2]);
    const rms = Number(m[3]);
    assert(Number.isFinite(peak) && peak > -45, `${clip.file} ch${ch} silent peak=${peak}`);
    assert(Number.isFinite(rms) && rms > -80, `${clip.file} ch${ch} silent rms=${rms}`);
  }
  return { file: clip.file, duration: probedDur };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

class MockParam {
  constructor(initial = 0) {
    this.value = initial;
  }
  setValueAtTime(v) {
    this.value = v;
  }
  setTargetAtTime(v) {
    this.value = v;
  }
  cancelScheduledValues() {}
}

class MockNode {
  constructor() {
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

class MockGain extends MockNode {
  constructor() {
    super();
    this.gain = new MockParam(1);
  }
}

class MockPanner extends MockNode {
  constructor() {
    super();
    this.pan = new MockParam(0);
  }
}

class MockSource extends MockNode {
  constructor(ctx) {
    super();
    this.ctx = ctx;
    this.buffer = null;
    this.playbackRate = new MockParam(1);
    this.onended = null;
  }
  start(when = 0) {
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
      url: this.buffer?.url ?? null,
      gain: gainNode ? gainNode.gain.value : null,
      pan: pannerNode ? pannerNode.pan.value : null,
      when,
    });
  }
  stop() {
    if (typeof this.onended === "function") this.onended();
  }
}

class MockCtx {
  constructor() {
    this.currentTime = 0;
    this.state = "running";
    this.destination = {};
    this.masterNode = null;
    this.starts = [];
  }
  async resume() {
    this.state = "running";
  }
  createGain() {
    const g = new MockGain();
    if (!this.masterNode) this.masterNode = g;
    return g;
  }
  createStereoPanner() {
    return new MockPanner();
  }
  createBufferSource() {
    return new MockSource(this);
  }
  async decodeAudioData(ab) {
    const meta = ab.__h3Meta ?? {};
    return {
      url: meta.url ?? null,
      duration: meta.duration ?? 0.5,
      sampleRate: meta.rate ?? 48000,
      numberOfChannels: meta.channels ?? 1,
    };
  }
}

const manifestPath = path.join(DIR, "manifest.json");
assert(fs.existsSync(manifestPath), "Missing web/assets/seat_audio/manifest.json");
const manifest = readJson(manifestPath);
const boarding = readJson(path.join(ASSETS, "boarding.json"));
const matchAudio = readJson(path.join(ASSETS, "match_audio", "manifest.json"));
const baseAudio = readJson(path.join(ASSETS, "audio", "manifest.json"));
const vehiclesData = readJson(path.join(ASSETS, "vehicles.json"));

assert.equal(manifest.schema_version, 1);
assert.equal(manifest.base_url, "/assets/seat_audio/");
for (const sec of ["clips", "groups", "clip_cues", "external_keys", "match_audio_overlap", "effects", "audit"]) {
  assert(manifest[sec] && typeof manifest[sec] === "object", `Missing section ${sec}`);
}

const { clips, groups, clip_cues: clipCues, external_keys: externalKeys } = manifest;
const matchFsbIndices = new Set(
  Object.values(matchAudio.clips)
    .filter((c) => c.bank === "sfx")
    .map((c) => c.index)
);
const existingKeys = new Set([
  ...Object.keys(baseAudio.clips || {}),
  ...Object.keys(baseAudio.groups || {}),
  ...Object.keys(matchAudio.clips || {}),
  ...Object.keys(matchAudio.groups || {}),
]);

const clipFiles = new Set();
for (const [key, clip] of Object.entries(clips)) {
  assert(!existingKeys.has(key), `Clip key collision with existing audio: ${key}`);
  assert(
    typeof clip.file === "string" && clip.file.endsWith(".ogg") && !clip.file.includes("/") && !clip.file.includes(".."),
    `Invalid file for ${key}`
  );
  const fp = path.join(DIR, clip.file);
  assert(fs.existsSync(fp) && fs.statSync(fp).size > 0, `Missing/empty file ${clip.file}`);
  assert(clip.channels === 1 || clip.channels === 2, `Invalid channels for ${key}`);
  assert(clip.rate === 48000 && clip.frames > 0 && clip.duration > 0, `Invalid timing for ${key}`);
  assert.equal(clip.loop, false, `Seat cue clip ${key} must not loop`);
  assert(Number.isFinite(clip.gain) && clip.gain > 0, `Invalid gain for ${key}`);
  assert(!matchFsbIndices.has(clip.index), `Duplicated match_audio FSB index ${clip.index} for ${key}`);
  clipFiles.add(clip.file);
}

const diskOggs = new Set(fs.readdirSync(DIR).filter((f) => f.endsWith(".ogg")));
assert.deepEqual([...diskOggs].sort(), [...clipFiles].sort(), "Orphan or missing .ogg files in web/assets/seat_audio/");

for (const [gkey, grp] of Object.entries(groups)) {
  assert(!existingKeys.has(gkey), `Group key collision with existing audio: ${gkey}`);
  assert(Array.isArray(grp.variants) && grp.variants.length > 0, `Empty variants for ${gkey}`);
  assert.equal(grp.distance_model, "h3", `Group ${gkey} must use h3 distance model`);
  assert(grp.max_distance > grp.min_distance && grp.min_distance > 0, `Invalid distance bounds for ${gkey}`);
  assert(Number.isFinite(grp.gain) && grp.gain > 0, `Invalid gain for ${gkey}`);
  for (const v of grp.variants) {
    assert(clips[v.key], `Group ${gkey} references missing clip ${v.key}`);
    assert(Number.isFinite(v.weight) && v.weight > 0, `Invalid weight in ${gkey}`);
    assert(Number.isFinite(v.gain) && v.gain > 0, `Invalid variant gain in ${gkey}`);
  }
}

const matchTagToKey = new Map();
for (const [gkey, grp] of Object.entries(matchAudio.groups)) {
  if (grp.sound_tag) matchTagToKey.set(normTag(grp.sound_tag).replace(/\.sound$/, ""), gkey);
}

for (const [ekey, stag] of Object.entries(externalKeys)) {
  assert(matchAudio.groups[ekey], `External key ${ekey} missing from match_audio groups`);
  assert(matchAudio.clips[ekey], `External key ${ekey} missing from match_audio clips`);
  assert.equal(normTag(matchAudio.groups[ekey].sound_tag), normTag(stag), `Sound tag mismatch for external key ${ekey}`);
}

const expectedClips = new Map();
for (const [cname, c] of Object.entries(boarding.clips)) {
  const cues = [];
  const seen = new Set();
  for (const ev of c.sound_events || []) {
    if (!ev.sound) continue;
    const norm = normTag(ev.sound);
    const key = matchTagToKey.get(norm) ?? path.posix.basename(norm);
    const tag = `${ev.frame}:${key}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      cues.push([ev.frame, key]);
    }
  }
  for (const ev of c.effect_events || []) {
    if (!ev.effect) continue;
    const erel = `${normTag(ev.effect)}.effect`;
    const emeta = manifest.effects[erel];
    assert(emeta, `Missing effect audit entry for ${erel}`);
    for (const key of emeta.keys) {
      const tag = `${ev.frame}:${key}`;
      if (!seen.has(tag)) {
        seen.add(tag);
        cues.push([ev.frame, key]);
      }
    }
  }
  if (cues.length > 0) {
    cues.sort((a, b) => a[0] - b[0]);
    expectedClips.set(cname, cues);
  }
}

assert.equal(Object.keys(clipCues).length, expectedClips.size, "clip_cues count mismatch vs boarding.json");
for (const [cname, expected] of expectedClips.entries()) {
  const actual = clipCues[cname];
  assert(Array.isArray(actual), `Missing clip_cues for ${cname}`);
  assert.deepEqual(actual, expected, `clip_cues mismatch for ${cname}`);
  const frameCount = boarding.clips[cname].frames;
  for (const [frame, key] of actual) {
    assert(Number.isInteger(frame) && frame >= 0 && frame < frameCount, `Out-of-range frame ${frame} on ${cname}`);
    assert(Boolean(groups[key]) !== Boolean(externalKeys[key]), `Cue key ${key} must be strictly local or external`);
  }
}

assert.equal(Object.keys(groups).length, 41);
assert.equal(Object.keys(clips).length, 124);
assert.equal(Object.keys(externalKeys).length, 40);
assert.equal(groups.mc_board_hit.variants.length, 15);
assert.equal(groups.mc_board_hit.gain_db, -3);
assert.equal(groups.mc_board_hit.sound_class, 11);
assert.equal(clips.mc_combat_turret_ready.channels, 2);
assert.equal(groups.mc_combat_turret_ready.gain_db, -6);
assert.equal(groups.mc_wraith_b_b_enter.gain_db, -5);
assert.equal(groups.mc_wraith_b_l_exit.gain_db, -5);
assert.equal(groups.mc_warthog_turret_board.gain_db, 0);
assert.deepEqual(manifest.effects["objects/characters/masterchief/damage_effects/scorpion_board_melee.effect"].keys, []);
assert.deepEqual(manifest.effects["objects/characters/masterchief/damage_effects/wraith_board_melee.effect"].keys, ["cov_damage_small"]);
assert.equal(manifest.match_audio_overlap.local_ride_seat_enter_clips.length, 35);
assert.equal(manifest.match_audio_overlap.local_ride_seat_exit_clips.length, 28);
assert.equal(manifest.match_audio_overlap.non_overlapping_external_clips.length, 7);
assert.equal(manifest.match_audio_overlap.effect_external_clips.length, 6);
assert.deepEqual(manifest.audit.null_sound_events, [{ clip: "hornet_p_r:pistol:enter", frame: 0 }]);

const probed = await runPool(
  Object.values(clips),
  6,
  (clip) => probeClip(path.join(DIR, clip.file), clip)
);

const mixed = mixManifests(mixManifests(baseAudio, matchAudio), manifest);
const clipMetaByUrl = new Map();
for (const [key, clip] of Object.entries(mixed.clips)) {
  const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
  if (!clipMetaByUrl.has(url)) clipMetaByUrl.set(url, { key, clip });
}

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
  const meta = clipMetaByUrl.get(url);
  ab.__h3Meta = {
    url,
    duration: meta?.clip?.duration ?? 0.5,
    channels: meta?.clip?.channels ?? 1,
    rate: meta?.clip?.rate ?? 48000,
  };
  return { ok: true, status: 200, async arrayBuffer() { return ab; } };
};

try {
  const engine = new AudioEngine();
  await engine.init(baseAudio, matchAudio, vehiclesData.classes, { crates: [], lifts: [] });
  engine.manifest = mixManifests(engine.manifest, manifest);
  engine.unlock();
  await engine.preloading;

  for (const clip of Object.values(clips)) {
    await engine._loadFile(manifest.base_url + clip.file);
  }
  for (const ekey of Object.keys(externalKeys)) {
    for (const v of matchAudio.groups[ekey].variants) {
      await engine._loadFile(matchAudio.base_url + matchAudio.clips[v.key].file);
    }
  }

  for (const key of Object.keys(groups)) {
    engine.beginMatch();
    perfMs += 1000;
    const before = ctx.starts.length;
    engine.playKey(key, null, [0, 0, 0], 0, 1.0);
    assert.equal(ctx.starts.length, before + 1, `Local playKey failed for seat_audio group ${key}`);
    const last = ctx.starts[ctx.starts.length - 1];
    assert(last.url.startsWith("/assets/seat_audio/"), `Unexpected URL for ${key}: ${last.url}`);
    assert(Math.abs(last.gain - groups[key].gain) < 1e-4, `Gain mismatch for ${key}: ${last.gain} vs ${groups[key].gain}`);
  }

  for (const key of Object.keys(externalKeys)) {
    engine.beginMatch();
    perfMs += 1000;
    const before = ctx.starts.length;
    engine.playKey(key, null, [0, 0, 0], 0, 1.0);
    assert.equal(ctx.starts.length, before + 1, `Local playKey failed for external key ${key}`);
    const last = ctx.starts[ctx.starts.length - 1];
    assert(last.url.startsWith("/assets/match_audio/"), `Unexpected URL for external ${key}: ${last.url}`);
  }

  engine.beginMatch();
  perfMs += 1000;
  const nearBefore = ctx.starts.length;
  engine.playKey("mc_board_hit", [5, 0, 0], [0, 0, 0], 0, 1.0);
  assert.equal(ctx.starts.length, nearBefore + 1, "Spatial mc_board_hit within max_distance must play");
  assert(ctx.starts[ctx.starts.length - 1].gain > 0 && ctx.starts[ctx.starts.length - 1].gain < groups.mc_board_hit.gain);

  perfMs += 1000;
  const farBefore = ctx.starts.length;
  engine.playKey("mc_board_hit", [25, 0, 0], [0, 0, 0], 0, 1.0);
  assert.equal(ctx.starts.length, farBefore, "Spatial mc_board_hit beyond max_distance (20 WU) must cull");

  const dispatchClip = (clipName, pos = null) => {
    engine.beginMatch();
    const cues = clipCues[clipName] || [];
    const frames = boarding.clips[clipName].frames;
    let prevFrame = -1;
    const fired = [];
    for (let f = 0; f < frames; f++) {
      for (const [at, key] of cues) {
        if (at > prevFrame && at <= f) {
          perfMs += 34;
          const before = ctx.starts.length;
          engine.playKey(key, pos, [0, 0, 0], 0, 1.0);
          assert.equal(ctx.starts.length, before + 1, `Frame dispatch failed for ${clipName}@${at}:${key}`);
          fired.push([at, key]);
        }
      }
      prevFrame = f;
    }
    return fired;
  };

  assert.deepEqual(dispatchClip("banshee_b_d:board:var0"), [
    [0, "mc_banshee_b_d_board"],
    [32, "mc_board_hit"],
  ]);
  assert.deepEqual(dispatchClip("wraith_b_b:melee:var0"), [
    [0, "mc_wraith_b_b_new"],
    [4, "cov_damage_small"],
    [6, "mc_board_hit"],
  ]);
  assert.deepEqual(dispatchClip("turret_g:any:exit_and_detach"), [
    [13, "turret_detach"],
    [13, "mc_combat_turret_ready"],
  ]);
} finally {
  globalThis.performance.now = realPerf;
}

const totalBytes = [...diskOggs].reduce((s, f) => s + fs.statSync(path.join(DIR, f)).size, 0);
console.log(
  `PASS verify_seat_audio: ${probed.length} clips probed (${(totalBytes / 1024).toFixed(1)} KB), ` +
    `${Object.keys(groups).length} new groups, ${Object.keys(externalKeys).length} external match_audio keys, ` +
    `${Object.keys(clipCues).length} clip cue maps verified through AudioEngine.`
);
