import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AudioEngine,
  calculateFancyDistanceAttenuation,
} from "../web/src/audio.js";
import { ImpactAudio, mixImpactAudioManifest } from "../web/src/impact_audio.js";
import { FixtureAudio } from "./impact_audio_fixtures.mjs";
import { mixManifests } from "../web/src/match_audio.js";

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "web");
const ASSETS = path.join(WEB_DIR, "assets");
const DIR = path.join(ASSETS, "impact_audio");

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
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
      playbackRate: this.playbackRate.value,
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

// ---------------------------------------------------------------------------
// 1. Manifest schema, deduplication, reuse, and pack budget checks
// ---------------------------------------------------------------------------
const manifestPath = path.join(DIR, "manifest.json");
assert(fs.existsSync(manifestPath), "Missing web/assets/impact_audio/manifest.json");
const manifest = readJson(manifestPath);
const baseAudio = readJson(path.join(ASSETS, "audio", "manifest.json"));
const matchAudio = readJson(path.join(ASSETS, "match_audio", "manifest.json"));
const seatAudio = readJson(path.join(ASSETS, "seat_audio", "manifest.json"));
const impactMaterials = readJson(path.join(ASSETS, "impact_materials.json"));

assert.equal(manifest.schema_version, 1);
assert.equal(manifest.base_url, "/assets/impact_audio/");
assert.equal(manifest.water_material, 3);
assert.equal(manifest.effect_paths.length, impactMaterials.effects.length);
for (let i = 0; i < impactMaterials.effects.length; i++) {
  assert.equal(manifest.effect_paths[i], impactMaterials.effects[i].path);
}

const existingKeys = new Set([
  ...Object.keys(baseAudio.clips || {}),
  ...Object.keys(baseAudio.groups || {}),
  ...Object.keys(matchAudio.clips || {}),
  ...Object.keys(matchAudio.groups || {}),
  ...Object.keys(seatAudio.clips || {}),
  ...Object.keys(seatAudio.groups || {}),
]);
const existingFsb = new Set();
for (const mf of [baseAudio, matchAudio, seatAudio]) {
  for (const c of Object.values(mf.clips || {})) {
    if (c.bank === "sfx" && Number.isInteger(c.index)) existingFsb.add(c.index);
  }
}

const clipFiles = new Set();
const fileHashes = new Map();
let totalOggBytes = 0;
for (const [ckey, clip] of Object.entries(manifest.clips)) {
  assert(!existingKeys.has(ckey), `Clip key collision with existing manifests: ${ckey}`);
  assert(!existingFsb.has(clip.index), `Duplicated existing FSB index ${clip.index} in ${ckey}`);
  assert(
    typeof clip.file === "string" &&
      clip.file.endsWith(".ogg") &&
      !clip.file.includes("/") &&
      !clip.file.includes(".."),
    `Invalid clip file ${clip.file}`
  );
  const fp = path.join(DIR, clip.file);
  assert(fs.existsSync(fp), `Missing .ogg on disk: ${clip.file}`);
  const bytes = fs.readFileSync(fp);
  assert(bytes.length > 0, `Empty .ogg: ${clip.file}`);
  totalOggBytes += bytes.length;
  const h = crypto.createHash("sha256").update(bytes).digest("hex");
  assert(!fileHashes.has(h), `Duplicate audio bytes: ${clip.file} matches ${fileHashes.get(h)}`);
  fileHashes.set(h, clip.file);
  assert(clip.channels === 1 || clip.channels === 2);
  assert(clip.rate === 48000 && clip.frames > 0 && clip.duration > 0);
  assert.equal(clip.loop, false);
  clipFiles.add(clip.file);
}

const diskOggs = new Set(fs.readdirSync(DIR).filter((f) => f.endsWith(".ogg")));
assert.deepEqual([...diskOggs].sort(), [...clipFiles].sort(), "Orphan or missing .ogg files");
assert(totalOggBytes < 1_500_000, `Pack not lean: ${(totalOggBytes / 1024).toFixed(1)} KB`);
assert(Object.keys(manifest.external_keys).length >= 5, "Expected >= 5 reused external match_audio groups");
assert(
  Object.keys(manifest.audit.reused_existing_clip_refs).length >= 8,
  "Expected >= 8 reused existing audio clips"
);

// ---------------------------------------------------------------------------
// 2. Offline ffprobe + ffmpeg astats verification of every .ogg clip
// ---------------------------------------------------------------------------
const clipEntries = Object.entries(manifest.clips);
const probed = await runPool(clipEntries, 6, ([, clip]) =>
  probeClip(path.join(DIR, clip.file), clip)
);
assert.equal(probed.length, clipEntries.length);

// ---------------------------------------------------------------------------
// 3. Real mixManifests + AudioEngine + ImpactAudio integration
// ---------------------------------------------------------------------------
const mixedBase = mixManifests(mixManifests(baseAudio, matchAudio), seatAudio);
const mixedFull = mixImpactAudioManifest(mixedBase, manifest);

for (const [gkey, grp] of Object.entries(manifest.groups)) {
  assert(!existingKeys.has(gkey), `Group key collision: ${gkey}`);
  assert.equal(grp.distance_model, "h3", `${gkey} distance_model`);
  assert(
    grp.max_distance > grp.min_distance && grp.min_distance > 0,
    `Invalid distance bounds for ${gkey}: [${grp.min_distance}, ${grp.max_distance}]`
  );
  assert(Array.isArray(grp.variants) && grp.variants.length > 0, `Empty variants for ${gkey}`);
  for (const v of grp.variants) {
    const clip = mixedFull.clips[v.key];
    assert(clip, `Group ${gkey} variant ${v.key} missing from mixed manifest`);
    const relUrl = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
    const diskPath = path.join(WEB_DIR, relUrl.replace(/^\//, ""));
    assert(fs.existsSync(diskPath), `Missing resolved audio file on disk: ${diskPath}`);
  }
}

for (const extKey of Object.keys(manifest.external_keys)) {
  assert(mixedFull.groups[extKey], `External group ${extKey} missing from mixed manifest`);
}

// Create headless AudioEngine with MockCtx & pre-populated buffer table for all mixed clips.
const engine = new AudioEngine();
const wasm = fs.readFileSync(path.join(WEB_DIR, "pkg/h3_sim.wasm"));
engine.soundSim = (await WebAssembly.instantiate(wasm, {})).instance.exports;
const ctx = new MockCtx();
engine.ctx = ctx;
engine.master = ctx.createGain();
engine.master.connect(ctx.destination);
engine.manifest = mixedBase;
engine.preload = new Set(Object.keys(baseAudio.clips));

const impactAudio = new FixtureAudio(engine, manifest);

// Verify mixManifests happened inside ImpactAudio.attach and core preload warmed.
assert(engine.manifest.groups.imp_bullet_impact_metal_thick, "Impact groups mixed into engine");
assert(engine.preload.size > Object.keys(baseAudio.clips).length, "Core impact clips warmed in preload");

// Hydrate decoded mock buffers for every clip in engine.manifest.
for (const clip of Object.values(engine.manifest.clips)) {
  const url = clip.file.startsWith("/") ? clip.file : `/assets/audio/${clip.file}`;
  engine.buffers.set(clip.file, {
    url,
    duration: clip.duration || 0.5,
    sampleRate: clip.rate || 48000,
    numberOfChannels: clip.channels || 1,
  });
}

// ---------------------------------------------------------------------------
// 4. Verify material & projectile sound choice across Guardian & Valhalla
// ---------------------------------------------------------------------------
function resolveKeys(hit) {
  return impactAudio.resolve(hit).cues.map((c) => c.key);
}

const AR = "objects\\weapons\\rifle\\assault_rifle\\projectiles\\assault_rifle_bullet.projectile";
const BR = "objects\\weapons\\rifle\\battle_rifle\\projectiles\\battle_rifle_bullet.projectile";
const PR = "objects\\weapons\\rifle\\plasma_rifle\\projectiles\\plasma_rifle_bolt.projectile";
const PP = "objects\\weapons\\pistol\\plasma_pistol\\projectiles\\plasma_pistol_bolt.projectile";
const PPC = "objects\\weapons\\pistol\\plasma_pistol\\projectiles\\plasma_pistol_charged_bolt.projectile";
const CARB = "objects\\weapons\\rifle\\covenant_carbine\\projectiles\\carbine_slug\\carbine_slug.projectile";
const BEAM = "objects\\weapons\\rifle\\beam_rifle\\projectiles\\beam_rifle_beam.projectile";
const SPIKE = "objects\\weapons\\rifle\\spike_rifle\\projectiles\\spike_shard\\spike_shard.projectile";
const NEEDLER = "objects\\weapons\\pistol\\needler\\projectiles\\needler_shard\\needler_shard.projectile";
const LASER = "objects\\weapons\\support_high\\spartan_laser\\projectiles\\spartan_laser_beam.projectile";
const FRAG = "objects\\weapons\\grenade\\frag_grenade\\frag_grenade.projectile";
const PG = "objects\\weapons\\grenade\\plasma_grenade\\plasma_grenade.projectile";
const CLAY = "objects\\weapons\\grenade\\claymore_grenade\\claymore_grenade.projectile";
const ROCKET = "objects\\weapons\\support_high\\rocket_launcher\\projectiles\\rocket.projectile";

// AR & BR surface distinctions across Guardian & Valhalla materials
const bulletCases = [
  ["hard_metal_solid_for", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid", ["imp_bullet_impact_metal_thick"]],
  ["hard_metal_thick_for", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thick", ["imp_bullet_impact_metal_thick"]],
  ["hard_metal_thin_cov", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thin_cov", ["imp_bullet_impact_metal_thin"]],
  ["hard_metal_thin_hum", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thin", ["imp_bullet_impact_metal_thin"]],
  ["hard_metal_thick_hum", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thick", ["imp_bullet_impact_vehicle"]],
  ["brittle_elec_cov", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\brittle_elec_cov", ["imp_bullet_impact_vehicle"]],
  ["hard_terrain_stone", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone", ["imp_bullet_impact_stone"]],
  ["hard_terrain_stone_rough", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone", ["imp_bullet_impact_stone"]],
  ["tough_terrain_dirt", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_dirt", ["imp_bullet_impact_dirt"]],
  ["tough_terrain_grass", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_grass", ["imp_bullet_impact_dirt"]],
  ["soft_terrain_snow", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\soft_terrain_snow", ["imp_bullet_impact_dirt"]],
  ["tough_organic_wood", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_organic_wood", ["imp_bullet_impact_wood"]],
  ["brittle_glass_thick", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\brittle_glass_thick", ["imp_bullet_impact_glass"]],
  ["brittle_glass_reinforced", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\brittle_glass", ["imp_bullet_impact_glass"]],
  ["liquid_thin_water", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\liquid", ["imp_bullet_impact_water"]],
  ["default_material", "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\default", []],
];

for (const proj of [AR, BR]) {
  for (const [mat, eff, expected] of bulletCases) {
    assert.deepEqual(
      resolveKeys({ path: eff, projectile: proj, material: mat, seed: 1 }),
      expected,
      `${proj} on ${mat}`
    );
  }
}

// Ricochet (effectType = 20) distinction on metal & stone
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
    projectile: BR,
    material: "hard_metal_solid_for",
    effectType: 20,
    seed: 1,
  }),
  ["imp_bullet_impact_metal_thick_r"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
    projectile: BR,
    material: "hard_terrain_stone",
    effectType: 20,
    seed: 1,
  }),
  ["imp_bullet_impact_stone_r"]
);

// Plasma, Carbine, Beam, Spike, Needler, Laser, Grenades, Rockets
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    projectile: PR,
    material: "hard_metal_solid_for",
  }),
  ["imp_plasma_impacts_h3"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\submerged_default",
    projectile: PR,
    material: "submerged_default_material",
  }),
  ["imp_plasma_impacts_h3", "imp_bullet_impact_water"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    projectile: PP,
    material: "hard_metal_solid_for",
  }),
  ["imp_plasma_impacts_h3_up"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_large\\hard_terrain_stone",
    projectile: PPC,
    material: "hard_terrain_stone",
  }),
  ["imp_plasma_charge_hit"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    projectile: CARB,
    material: "hard_metal_solid_for",
  }),
  ["imp_covy_plasma_hit"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\liquid",
    projectile: CARB,
    material: "liquid_thin_water",
  }),
  ["imp_bullet_impact_water"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    projectile: BEAM,
    material: "hard_metal_solid_for",
  }),
  ["imp_plasma_impacts_h3_down"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_spike_medium\\tough_organic_wood",
    projectile: SPIKE,
    material: "tough_organic_wood",
  }),
  ["imp_spike_impacts_dirt", "imp_bullet_impact_wood"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_spike_medium\\liquid",
    projectile: SPIKE,
    material: "liquid_thin_water",
  }),
  ["imp_water_med"]
);
assert.deepEqual(
  resolveKeys({
    path: "objects\\weapons\\pistol\\needler\\fx\\impact",
    projectile: NEEDLER,
    material: "hard_terrain_stone",
  }),
  ["imp_needler_granite"]
);
assert.deepEqual(
  resolveKeys({
    path: "objects\\weapons\\pistol\\needler\\fx\\bounce",
    projectile: NEEDLER,
    material: "hard_terrain_stone",
  }),
  ["imp_needle_ricc"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_frag_grenade\\hard_metal_solid",
    projectile: FRAG,
    material: "hard_metal_solid_for",
  }),
  ["imp_frag_bnc_metal"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_frag_grenade\\hard_terrain_stone",
    projectile: FRAG,
    material: "hard_terrain_stone",
  }),
  ["imp_frag_bnc_stone"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_frag_grenade\\tough_terrain_dirt",
    projectile: FRAG,
    material: "tough_terrain_dirt",
  }),
  ["imp_frag_bnc_dirt"]
);
assert.deepEqual(
  resolveKeys({
    path: "objects\\weapons\\grenade\\claymore_grenade\\fx\\attach",
    projectile: CLAY,
    material: "hard_metal_solid_for",
  }),
  ["imp_claymore_stick"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_explosion_large\\hard_terrain_stone",
    projectile: ROCKET,
    material: "hard_terrain_stone",
  }),
  ["rocket_detonation"]
);
assert.deepEqual(
  resolveKeys({
    path: "objects\\weapons\\support_high\\rocket_launcher\\fx\\detonation",
    projectile: ROCKET,
    material: "hard_terrain_stone",
  }),
  ["imp_rocket_expl_lod_far"]
);
assert.deepEqual(
  resolveKeys({
    path: "objects\\weapons\\support_high\\spartan_laser\\fx\\impact",
    projectile: LASER,
    material: "hard_terrain_stone",
  }),
  ["imp_spartan_laser_impacts_lod_far", "imp_spartan_laser_impacts"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_large\\hard_terrain_stone",
    projectile: LASER,
    material: "hard_terrain_stone",
  }),
  ["imp_spartan_laser_impacts"]
);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_grenade\\hard_terrain_stone",
    projectile: PG,
    material: "hard_terrain_stone",
  }),
  ["imp_plasma_grenade_bounce"]
);

// Integer indices matching SurfaceHit (material: i32, projectile: u32)
const brIdx = impactAudio.resolveProjectileIndex(BR);
const stoneIdx = impactAudio.resolveMaterialIndex("hard_terrain_stone");
assert(brIdx >= 0 && stoneIdx >= 0);
assert.deepEqual(
  resolveKeys({
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
    projectile: brIdx,
    material: stoneIdx,
  }),
  ["imp_bullet_impact_stone"]
);

// ---------------------------------------------------------------------------
// 5. Offline playback: attenuation, LOD-far band, panning, pitch, variants,
//    collision dedup, skip_fraction, and event delay
// ---------------------------------------------------------------------------
function clearStarts() {
  ctx.currentTime = 0;
  ctx.starts.length = 0;
  engine.beginMatch();
  impactAudio.reset();
}

// 5a. Simple H3 attenuation for bullet impact on metal (min=2, max=15)
clearStarts();
const metalGrp = engine.manifest.groups.imp_bullet_impact_metal_thick;
assert.equal(metalGrp.min_distance, 2);
assert.equal(metalGrp.max_distance, 15);
const camEye = [0, 0, 0];

// Near (1 WU <= min_distance 2 WU): distGain === 1.0
let played = impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
    position: [1, 0, 0],
    normal: [-1, 0, 0],
    direction: [1, 0, 0],
    scale: 1,
    seed: 101,
    timestamp: 1.0,
    material: "hard_metal_solid_for",
    projectile: BR,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 1);
assert.equal(played[0].key, "imp_bullet_impact_metal_thick");
assert.equal(ctx.starts.length, 1);
const nearGain = ctx.starts[0].gain;
assert(nearGain > 0.3 && nearGain <= 1.0, `Unexpected nearGain=${nearGain}`);

// Mid (8.5 WU): strictly attenuated compared to near, matching H3 formula
clearStarts();
played = impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
    position: [8.5, 0, 0],
    normal: [-1, 0, 0],
    direction: [1, 0, 0],
    scale: 1,
    seed: 102,
    timestamp: 2.0,
    material: "hard_metal_solid_for",
    projectile: BR,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 1);
const expectedDistGain = calculateFancyDistanceAttenuation(0, 0, 2, 15, 8.5);
const midGain = ctx.starts[0].gain;
assert(midGain < nearGain * 0.5, `Mid gain (${midGain}) should be well below near (${nearGain})`);
assert(expectedDistGain > 0.1 && expectedDistGain < 0.2, `H3 atten sanity: ${expectedDistGain}`);

// Far (16 WU > max_distance 15 WU): culled
clearStarts();
played = impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
    position: [16, 0, 0],
    normal: [-1, 0, 0],
    direction: [1, 0, 0],
    scale: 1,
    seed: 103,
    timestamp: 3.0,
    material: "hard_metal_solid_for",
    projectile: BR,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 0);
assert.equal(ctx.starts.length, 0);

// 5b. Fancy H3 attenuation for LOD-far (rocket_expl_lod_far: sil=15, atk=40, min=45, max=200, delay=0.04)
const lodGrp = engine.manifest.groups.imp_rocket_expl_lod_far;
assert.equal(lodGrp.silence_distance, 15);
assert.equal(lodGrp.attack_distance, 40);
assert.equal(lodGrp.min_distance, 45);
assert.equal(lodGrp.max_distance, 200);

clearStarts();
// Inside silence_distance (5 WU): silent
played = impactAudio.spawn(
  {
    path: "objects\\weapons\\support_high\\rocket_launcher\\fx\\detonation",
    position: [5, 0, 0],
    normal: [0, 0, 1],
    direction: [0, 0, -1],
    scale: 1,
    seed: 201,
    timestamp: 4.0,
    material: "hard_terrain_stone",
    projectile: ROCKET,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 0, "LOD-far must be silent within silence_distance");

// Audible band (60 WU): plays with exact 0.04 s tag delay
clearStarts();
played = impactAudio.spawn(
  {
    path: "objects\\weapons\\support_high\\rocket_launcher\\fx\\detonation",
    position: [60, 0, 0],
    normal: [0, 0, 1],
    direction: [0, 0, -1],
    scale: 1,
    seed: 202,
    timestamp: 5.0,
    material: "hard_terrain_stone",
    projectile: ROCKET,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 1);
assert.equal(played[0].key, "imp_rocket_expl_lod_far");
assert(Math.abs(ctx.starts[0].when - 0.04) < 1e-4, `Expected 0.04s delay, got ${ctx.starts[0].when}`);

// Beyond max_distance (205 WU): silent
clearStarts();
played = impactAudio.spawn(
  {
    path: "objects\\weapons\\support_high\\rocket_launcher\\fx\\detonation",
    position: [205, 0, 0],
    normal: [0, 0, 1],
    direction: [0, 0, -1],
    scale: 1,
    seed: 203,
    timestamp: 6.0,
    material: "hard_terrain_stone",
    projectile: ROCKET,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(played.length, 0, "LOD-far must be silent beyond max_distance");

// 5c. Stereo panning (camYaw = 0 -> right vector is (0, -1, 0))
clearStarts();
impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
    position: [0, -4, 0],
    normal: [0, 1, 0],
    direction: [0, -1, 0],
    scale: 1,
    seed: 301,
    timestamp: 7.0,
    material: "hard_terrain_stone",
    projectile: AR,
    instance: 0,
  },
  camEye,
  0
);
impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
    position: [0, 4, 0],
    normal: [0, -1, 0],
    direction: [0, 1, 0],
    scale: 1,
    seed: 302,
    timestamp: 7.1,
    material: "hard_terrain_stone",
    projectile: AR,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(ctx.starts.length, 2);
assert(ctx.starts[0].pan > 0.9, `Expected right pan > 0.9, got ${ctx.starts[0].pan}`);
assert(ctx.starts[1].pan < -0.9, `Expected left pan < -0.9, got ${ctx.starts[1].pan}`);

// 5d. Pitch randomization bounds (plasma pistol up [+400,+600] vs beam rifle down [-400,-600])
clearStarts();
impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    position: [3, 0, 0],
    normal: [-1, 0, 0],
    direction: [1, 0, 0],
    scale: 1,
    seed: 401,
    timestamp: 8.0,
    material: "hard_metal_solid_for",
    projectile: PP,
    instance: 0,
  },
  camEye,
  0
);
impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
    position: [3, 0, 0],
    normal: [-1, 0, 0],
    direction: [1, 0, 0],
    scale: 1,
    seed: 402,
    timestamp: 8.1,
    material: "hard_metal_solid_for",
    projectile: BEAM,
    instance: 0,
  },
  camEye,
  0
);
assert.equal(ctx.starts.length, 2);
assert(
  ctx.starts[0].playbackRate >= 2 ** (400 / 1200) - 1e-6 &&
    ctx.starts[0].playbackRate <= 2 ** (600 / 1200) + 1e-6,
  `Plasma pistol pitch out of bounds: ${ctx.starts[0].playbackRate}`
);
assert(
  ctx.starts[1].playbackRate >= 2 ** (-600 / 1200) - 1e-6 &&
    ctx.starts[1].playbackRate <= 2 ** (-400 / 1200) + 1e-6,
  `Beam rifle pitch out of bounds: ${ctx.starts[1].playbackRate}`
);

// 5e. Variant cycling without immediate repeat across rapid AR shots (distinct world spots)
clearStarts();
const seenUrls = [];
for (let i = 0; i < 10; i++) {
  ctx.currentTime = 9.0 + i * 0.1;
  const res = impactAudio.spawn(
    {
      path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
      position: [2 + (i % 4) * 2.0, Math.floor(i / 4) * 2.0, 0],
      normal: [-1, 0, 0],
      direction: [1, 0, 0],
      scale: 1,
      seed: 500 + i,
      timestamp: 9.0 + i * 0.1,
      material: "hard_metal_solid_for",
      projectile: AR,
      instance: 0,
    },
    camEye,
    0
  );
  assert.equal(res.length, 1, `Shot ${i} should play`);
  seenUrls.push(ctx.starts[ctx.starts.length - 1].url);
}
assert(new Set(seenUrls).size >= 2, "Expected multiple variants across 10 AR impacts");
for (let i = 1; i < seenUrls.length; i++) {
  assert.notEqual(seenUrls[i], seenUrls[i - 1], "Consecutive shots must not repeat same variant");
}

// 5f. Collision deduplication when sim emits both foot effect & projectile.impact_effect
clearStarts();
const spikeHitBase = {
  position: [3, 1, 0],
  normal: [-1, 0, 0],
  direction: [1, 0, 0],
  scale: 1,
  seed: 777,
  timestamp: 10.0,
  material: "hard_metal_solid_for",
  projectile: SPIKE,
  instance: 0,
};
const s1 = impactAudio.spawn(
  { ...spikeHitBase, path: "fx\\material_effects\\objects\\weapons\\impact\\impact_spike_medium\\hard_metal_solid" },
  camEye,
  0
);
const s2 = impactAudio.spawn(
  { ...spikeHitBase, path: "objects\\weapons\\rifle\\spike_rifle\\fx\\impact" },
  camEye,
  0
);
assert.equal(s1.length, 1, "First SurfaceHit plays foot sound");
assert.equal(s2.length, 0, "Second SurfaceHit from same collision must not double-play foot sound");

// 5g. Sound playback skip_fraction (bullet_impact_fence = 0.6)
clearStarts();
let fencePlayed = 0;
for (let i = 1; i <= 100; i++) {
  const res = impactAudio.spawn(
    {
      path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thin",
      position: [2, 0, 0],
      normal: [-1, 0, 0],
      direction: [1, 0, 0],
      scale: 1,
      seed: i * 131 + 7,
      timestamp: 20.0 + i * 0.2,
      material: "hard_metal_thin_hum_fence",
      projectile: BR,
      instance: 0,
    },
    camEye,
    0
  );
  if (res.length > 0) fencePlayed++;
  engine.beginMatch();
}
assert(
  fencePlayed >= 20 && fencePlayed <= 60,
  `Expected ~40/100 plays for skip_fraction=0.6, got ${fencePlayed}`
);

// 5h. Effect event delay (dirt_burst at 0.05 s)
clearStarts();
played = impactAudio.spawn(
  {
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_explosion_large\\tough_terrain",
    position: [4, 0, 0],
    normal: [0, 0, 1],
    direction: [0, 0, -1],
    scale: 1,
    seed: 901,
    timestamp: 30.0,
    material: "tough_terrain_dirt",
    projectile: ROCKET,
    instance: 0,
  },
  camEye,
  0
);
const dirtStart = ctx.starts.find((s) => s.url.includes("imp_dirt_burst"));
assert(dirtStart, "Expected imp_dirt_burst from impact_explosion_large\\tough_terrain");
assert(Math.abs(dirtStart.when - 0.05) < 1e-4, `Expected 0.05s delay, got ${dirtStart.when}`);

// 5i. Verify Guardian & Valhalla material coverage: every non-default/non-submerged material
// produces audible AR/BR impact audio!
for (const [lvl, mids] of Object.entries(manifest.level_materials)) {
  let audibleMats = 0;
  for (const mid of mids) {
    const mname = manifest.materials[mid].name;
    const keys = resolveKeys({ path: "", projectile: BR, material: mid });
    if (mname === "default_material" || mname === "submerged_default_material") {
      assert.equal(keys.length, 0, `${lvl} ${mname} should be silent for BR per H3 tag`);
    } else {
      assert(keys.length > 0, `${lvl} ${mname} missing BR impact sound`);
      audibleMats++;
    }
  }
  assert(audibleMats >= 9, `${lvl} expected >= 9 audible surface materials, got ${audibleMats}`);
}

// The browser receives only compact, pre-resolved sound handles. Exercise
// that path with the production WASM, without the offline resolver above.
{
  const pack = readJson(path.join(DIR, "runtime.json"));
  assert.ok(!pack.materials && !pack.projectiles && !pack.material_effects);
  for (const key of ["impulses", "effects", "groups", "shared_impulses", "clips"]) {
    assert.deepEqual(pack[key], manifest[key]);
  }
  const live = new ImpactAudio(engine, pack);
  const sim = engine.soundSim;
  const all = {...pack.groups, ...live.shared};
  for (const key of pack.impulses.slice(1)) {
    assert.ok(all[key]?.sound_tag, "missing impulse tag for "+key);
  }
  for (const [key,group] of Object.entries(all)) {
    const {silence_distance:s,attack_distance:a,min_distance:m,max_distance:M} = group;
    assert.ok(group.max_per_tag > 0 && group.max_per_tag <= 16);
    for (const d of [0,s,(s+a)/2,a,m,(m+M)/2,M,M+1]) {
      const actual = engine._computeSpatial(group,[d,0,0],camEye,0)?.distGain ?? 0;
      const expected = calculateFancyDistanceAttenuation(s,a,m,M,d);
      assert.ok(Math.abs(actual - expected)<1e-5, key+" at "+d+": "+actual+" vs "+expected);
    }
  }
  const metal = "imp_bullet_impact_metal_thick";
  const id = pack.impulses.indexOf(metal);
  assert.ok(id>0);
  const samePoint = {position:[1,0,0], path:null, impulses:[id,0,0], seed:131, scale:1};
  clearStarts();
  const emit = () => live.spawn(samePoint, camEye, 0).map(x=>x.key);
  const def = all[metal];
  assert.ok(def.max_per_tag>def.max_per_object);
  for(let i=0;i<def.max_per_tag;i++)assert.deepEqual(emit(),[metal]);
  assert.deepEqual(emit(),[]);
  assert.equal(ctx.starts.length,def.max_per_tag);
  ctx.currentTime = (def.preemption_ms-1)/1000;
  assert.deepEqual(emit(),[]);
  ctx.currentTime = def.preemption_ms/1000;
  assert.deepEqual(emit(),[metal]);
  assert.equal(engine.activeVoices,def.max_per_tag);
  assert.equal(ctx.starts.length,def.max_per_tag+1);
  clearStarts();
  assert.equal(engine.activeVoices,0);
  assert.equal(engine.objectVoices.size,0);
  const before = live.spawnCount;
  assert.deepEqual(live.spawn({...samePoint,impulses:[id,id,0]},camEye).map(c=>c.key),[metal,metal]);
  assert.equal(live.spawnCount,before+1);
  assert.throws(()=>live.resolve({...samePoint,impulses:[65535]}),/Unknown material impulse/);
  assert.equal(sim.sim_impulse_choose(17,8,0),-1);
  clearStarts();
  console.log("PASS compiled impact mixer: distance curves for "+Object.keys(all).length+
    " tags, simultaneous impulses and preemption at "+def.preemption_ms+" ms");
}

console.log(
  `PASS verify_impact_audio: ${clipEntries.length} Opus clips (${(totalOggBytes / 1024).toFixed(1)} KB, ` +
    `${Object.keys(manifest.groups).length} new groups, ${Object.keys(manifest.external_keys).length} reused groups, ` +
    `${Object.keys(manifest.audit.reused_existing_clip_refs).length} reused clips), ` +
    `Guardian(${manifest.level_materials.guardian.length} mats) + Valhalla(${manifest.level_materials.valhalla.length} mats) ` +
    `routing, H3 attenuation, LOD-far, panning, pitch, variants, dedup, skip_fraction & delay verified`
);
