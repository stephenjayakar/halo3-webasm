import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AudioEngine } from "../web/src/audio.js";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");
const DIR = path.join(ASSETS, "match_audio");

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
  const chMatches = [...stderr.matchAll(/Channel:\s*(\d+)[\s\S]*?Peak level dB:\s*([-+0-9.inf]+)\s*[\r\n]+[\s\S]*?RMS level dB:\s*([-+0-9.inf]+)/g)];
  assert.equal(
    chMatches.length,
    clip.channels,
    `${clip.file}: expected ${clip.channels} channel stats, got ${chMatches.length}`
  );
  const channelStats = [];
  for (const m of chMatches) {
    const ch = Number(m[1]);
    const peak = Number(m[2]);
    const rms = Number(m[3]);
    assert(Number.isFinite(peak) && peak > -45, `${clip.file} ch${ch} silent peak=${peak}`);
    assert(Number.isFinite(rms) && rms > -80, `${clip.file} ch${ch} silent rms=${rms}`);
    channelStats.push({ ch, peak, rms });
  }
  return { file: clip.file, duration: probedDur, channelStats };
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

const manifestPath = path.join(DIR, "manifest.json");
assert(fs.existsSync(manifestPath), "Missing web/assets/match_audio/manifest.json");
const manifest = readJson(manifestPath);
const vm = readJson(path.join(ASSETS, "vehicle_models.json"));

assert.equal(manifest.schema_version, 1);
for (const key of ["clips", "groups", "vehicles", "weapons", "events", "audit", "loop_notes"]) {
  assert(manifest[key] && typeof manifest[key] === "object", `Missing section ${key}`);
}

const clips = manifest.clips;
const groups = manifest.groups;

const clipFiles = new Set();
for (const [key, clip] of Object.entries(clips)) {
  assert(typeof clip.file === "string" && clip.file.endsWith(".ogg") && !clip.file.includes("/") && !clip.file.includes(".."), `Invalid file for ${key}`);
  const fp = path.join(DIR, clip.file);
  assert(fs.existsSync(fp), `Missing audio file ${clip.file} for ${key}`);
  assert(fs.statSync(fp).size > 0, `Empty audio file ${clip.file}`);
  assert(clip.channels === 1 || clip.channels === 2, `Unsupported channel count for ${key}`);
  assert(clip.rate === 48000 && clip.frames > 0 && clip.duration > 0, `Invalid rate/frames/duration for ${key}`);
  assert(Number.isFinite(clip.gain) && clip.gain > 0, `Invalid gain for ${key}`);
  if (clip.loop) {
    assert.equal(clip.loop_start_sample, 0, `${key} loop_start_sample`);
    assert.equal(clip.loop_end_sample, clip.frames, `${key} loop_end_sample`);
    assert.equal(clip.loop_start_sec, 0, `${key} loop_start_sec`);
    assert(Math.abs(clip.loop_end_sec - clip.duration) < 1e-4, `${key} loop_end_sec`);
  }
  clipFiles.add(clip.file);
}

const diskOggs = new Set(fs.readdirSync(DIR).filter((f) => f.endsWith(".ogg")));
assert.deepEqual(
  [...diskOggs].sort(),
  [...clipFiles].sort(),
  "Orphan or missing .ogg files in web/assets/match_audio/"
);

function assertCueRef(key, ctx) {
  assert(typeof key === "string" && key.length > 0, `Empty cue key at ${ctx}`);
  assert(groups[key], `Missing group '${key}' referenced by ${ctx}`);
  assert(clips[key], `Missing primary clip '${key}' referenced by ${ctx}`);
}

for (const [gkey, grp] of Object.entries(groups)) {
  assert(Array.isArray(grp.variants) && grp.variants.length > 0, `Empty variants for group ${gkey}`);
  assert(Number.isFinite(grp.gain) && grp.gain > 0, `Invalid group gain for ${gkey}`);
  for (const v of grp.variants) {
    assert(clips[v.key], `Group ${gkey} references missing clip ${v.key}`);
    assert(Number.isFinite(v.weight) && v.weight > 0, `Invalid weight in group ${gkey}`);
    assert(Number.isFinite(v.gain) && v.gain > 0, `Invalid variant gain in group ${gkey}`);
  }
}

const expectedVehicles = [...vm.palette_vehicles, ...vm.child_vehicles];
assert.equal(Object.keys(manifest.vehicles).length, expectedVehicles.length, "Vehicle registry count mismatch");
for (const vid of expectedVehicles) {
  const vrec = manifest.vehicles[vid];
  assert(vrec, `Missing vehicle entry ${vid}`);
  assert.equal(vrec.tag, `${vid}.vehicle`);
  for (const [sl, srec] of Object.entries(vrec.seats)) {
    for (const [action, cue] of Object.entries(srec)) {
      assertCueRef(cue, `vehicle ${vid} seat ${sl}.${action}`);
    }
  }
  for (const [ek, cue] of Object.entries(vrec.engine)) {
    assertCueRef(cue, `vehicle ${vid} engine.${ek}`);
  }
  if (vrec.horn) {
    assert(manifest.weapons[vrec.horn.weapon], `Missing horn weapon ${vrec.horn.weapon} for ${vid}`);
    for (const hk of ["in", "loop", "out"]) {
      if (vrec.horn[hk]) assertCueRef(vrec.horn[hk], `vehicle ${vid} horn.${hk}`);
    }
  }
  for (const wid of vrec.weapons) {
    assert(manifest.weapons[wid], `Missing mounted weapon ${wid} for vehicle ${vid}`);
  }
  for (const [dk, dv] of Object.entries(vrec.detonation)) {
    if (typeof dv === "string") assertCueRef(dv, `vehicle ${vid} detonation.${dk}`);
  }
}

for (const [wid, wrec] of Object.entries(manifest.weapons)) {
  assert.equal(wrec.tag, `${wid}.weapon`);
  for (const [bidx, brec] of Object.entries(wrec.barrels || {})) {
    for (const [bk, bv] of Object.entries(brec)) {
      if (typeof bv === "string") assertCueRef(bv, `weapon ${wid} barrel ${bidx}.${bk}`);
    }
  }
  for (const section of ["spin", "horn", "fp"]) {
    for (const [k, cue] of Object.entries(wrec[section] || {})) {
      assertCueRef(cue, `weapon ${wid} ${section}.${k}`);
    }
  }
  for (const [mode, lrec] of Object.entries(wrec.loop_fire || {})) {
    for (const [lk, cue] of Object.entries(lrec)) {
      assertCueRef(cue, `weapon ${wid} loop_fire.${mode}.${lk}`);
    }
  }
  for (const [lk, cue] of Object.entries(wrec.charge_loop || {})) {
    assertCueRef(cue, `weapon ${wid} charge_loop.${lk}`);
  }
  for (const [i, cue] of (wrec.fire_layers || []).entries()) {
    assertCueRef(cue, `weapon ${wid} fire_layers[${i}]`);
  }
}

const ev = manifest.events;
for (const [ek, rec] of Object.entries(ev.guardian_explosives)) {
  assertCueRef(rec.ambient_loop, `guardian_explosives.${ek}.ambient_loop`);
  assertCueRef(rec.detonation, `guardian_explosives.${ek}.detonation`);
}
for (const [lk, cue] of Object.entries(ev.guardian_lifts)) {
  assertCueRef(cue, `guardian_lifts.${lk}`);
}
assert(ev.deployed_equipment && typeof ev.deployed_equipment === "object", "Missing events.deployed_equipment");
assert.equal(Object.keys(ev.deployed_equipment).length, 9, "Expected all 9 canonical deployed equipment entries");
const seenEquipKinds = new Set();
for (const [ek, rec] of Object.entries(ev.deployed_equipment)) {
  assert(Number.isInteger(rec.kind) && rec.kind >= 0 && rec.kind <= 8, `Invalid kind for deployed_equipment.${ek}`);
  assert(!seenEquipKinds.has(rec.kind), `Duplicate equipment kind ${rec.kind}`);
  seenEquipKinds.add(rec.kind);
  assert(typeof rec.equipment_tag === "string" && rec.equipment_tag.length > 0, `Missing tag for deployed_equipment.${ek}`);
  assertCueRef(rec.deploy, `deployed_equipment.${ek}.deploy`);
  if (rec.deactivate) assertCueRef(rec.deactivate, `deployed_equipment.${ek}.deactivate`);
  if (rec.active_cue) assertCueRef(rec.active_cue, `deployed_equipment.${ek}.active_cue`);
  for (const dc of rec.delayed_cues || []) {
    assert(Number.isFinite(dc.delay_sec) && dc.delay_sec > 0, `Invalid delayed cue delay for ${ek}`);
    assertCueRef(dc.cue, `deployed_equipment.${ek}.delayed_cues.${dc.cue}`);
  }
  assert(Array.isArray(rec.tracks), `Missing tracks array for deployed_equipment.${ek}`);
  for (const tr of rec.tracks) {
    assert(typeof tr.id === "string" && tr.id.length > 0, `Invalid track id for ${ek}`);
    if (tr.in) assertCueRef(tr.in, `deployed_equipment.${ek}.tracks.${tr.id}.in`);
    assertCueRef(tr.loop, `deployed_equipment.${ek}.tracks.${tr.id}.loop`);
    assert.equal(groups[tr.loop].loop, true, `Track loop group ${tr.loop} must be looping`);
    if (tr.out) assertCueRef(tr.out, `deployed_equipment.${ek}.tracks.${tr.id}.out`);
  }
}
for (const [pk, rec] of Object.entries(ev.powerups)) {
  for (const [k, v] of Object.entries(rec)) {
    if (k !== "equipment_tag") assertCueRef(v, `powerups.${pk}.${k}`);
  }
}
for (const [rk, cue] of Object.entries(ev.respawn)) {
  assertCueRef(cue, `respawn.${rk}`);
}
for (const [ak, cue] of Object.entries(ev.multiplayer_announcer)) {
  assertCueRef(cue, `multiplayer_announcer.${ak}`);
}

assert.equal(clips.invisibility_activate.channels, 2);
assert(clips.invisibility_activate.duration > 4.5, "invisibility_activate must not be truncated");
assert.equal(groups.invisibility_activate.gain_db, -1);
assert.equal(clips.invisibility_deactivate.channels, 2);
assert(clips.invisibility_deactivate.duration > 3.2, "invisibility_deactivate must not be truncated");
assert.equal(groups.invisibility_deactivate.gain_db, -3);
assert.equal(ev.powerups.powerup_blue.pickup, "invisibility_activate");
assert.equal(ev.powerups.powerup_red.pickup, "pickup_invis");
assert.equal(groups.pickup_invis.gain_db, -3);

assert.equal(groups.br_reload_empty.variants.length, 3);
assert.equal(groups.br_reload_full.variants.length, 3);
assert.equal(clips.br_reload_empty.channels, 2);
assert.equal(clips.br_reload_full.channels, 2);
assert.equal(groups.br_reload_empty.gain_db, -6);
assert.deepEqual(
  groups.eject_br.variants.map((v) => v.gain_db),
  [0, 0, -9, -9]
);

assert(clips.cov_damage_large.duration > 4.0, "cov_damage_large must not be truncated");
assert(groups.cov_damage_large.variants.length >= 3);
assert.notEqual(
  ev.guardian_explosives.battery.ambient_loop,
  ev.guardian_explosives.power_core_for_stable.ambient_loop
);
assert.equal(ev.guardian_explosives.battery.detonation_layers, 2);
assert.equal(ev.guardian_explosives.power_core_for_stable.detonation_layers, 1);

assert.equal(groups.countdown_for_respawn.gain_db, -9);
assert.equal(groups.player_respawn.gain_db, -6);
const announcerKeys=Object.keys(ev.multiplayer_announcer);
assert.equal(announcerKeys.filter(k=>!k.startsWith("mode_")).length,27);
const events = readJson(path.join(ASSETS, "sandbox_common.json")).match_events;
const objectiveCues = new Set();
for (const table of Object.values(events.tables)){
  assert.equal(table.filters.length,table.responses.length);
  for(const row of table.responses) if(row.sound) {
    assert.equal(ev.multiplayer_announcer[row.sound],row.sound);
    objectiveCues.add(row.sound);
  }
}
assert.equal(objectiveCues.size,41);
assert.deepEqual(new Set(announcerKeys.filter(k=>k.startsWith("mode_"))),objectiveCues);
assert.equal(ev.unavailable_in_source.length, 8);

assert(
  clips.plasma_turret_fire.path.toLowerCase().includes("spectre_turret_fire"),
  "plasma_cannon must map to spectre_turret_fire, not lod_far"
);

// SMG looping fire & Silenced SMG layered fire verification
assert.equal(clips.smg_loop_in.channels, 2);
assert.equal(clips.smg_loop.channels, 2);
assert.equal(clips.smg_loop.loop, true);
assert.equal(clips.smg_loop_out.channels, 2);
assert.equal(groups.smg_loop_in.gain_db, -2);
assert.equal(groups.smg_loop.gain_db, -2);
assert.equal(groups.smg_loop_out.gain_db, -8);
assert.equal(groups.smg_loop.fade_out_sec, 0.1);
assert.equal(groups.smg_loop.track_flags, 2);
assert.equal(groups.smg_loop.min_distance, 3);
assert.equal(groups.smg_loop.max_distance, 55);
assert.equal(groups.smg_loop_left.gain_db, 0);
assert.equal(groups.smg_loop_left_out.gain_db, 0);
assert.equal(groups.smg_loop_right.gain_db, 0);
assert.equal(groups.smg_loop_right_out.gain_db, 0);
assert.equal(clips.smg_lod_far_loop.channels, 1);
assert.equal(clips.smg_lod_far_loop.loop, true);
assert.equal(groups.smg_lod_far_loop.variants.length, 1);
assert(clips.smg_lod_far_loop.path.toLowerCase().includes("smg_lod_bigloop"));
assert.equal(groups.smg_lod_far_loop.gain_db, -12);
assert.equal(groups.smg_lod_far_loop.silence_distance, 3);
assert.equal(groups.smg_lod_far_loop.attack_distance, 20);
assert.equal(groups.smg_lod_far_loop.min_distance, 35);
assert.equal(groups.smg_lod_far_loop.max_distance, 70);
assert.equal(groups.smg_lod_far_out.variants.length, 3);
assert.deepEqual(groups.smg_lod_far_out.variants.map((v) => v.gain_db), [-6, -6, -6]);
assert.equal(groups.smg_silenced_recon.variants.length, 3);
assert.equal(clips.smg_silenced_recon.channels, 2);
assert.equal(groups.smg_silenced_recon.gain_db, -5);
assert.deepEqual(groups.smg_silenced_recon.random_pitch_bounds, [-200, 0]);
assert.equal(groups.smg_silenced_mech.variants.length, 3);
assert.equal(clips.smg_silenced_mech.channels, 2);
assert.equal(groups.smg_silenced_mech.gain_db, -8);
assert.equal(groups.smg_silenced_mech.gain_variance_db, 3);
assert.deepEqual(groups.smg_silenced_mech.random_pitch_bounds, [0, 200]);
assert.equal(groups.smg_silenced_tails_ext.variants.length, 3);
assert.equal(clips.smg_silenced_tails_ext.channels, 1);
assert.equal(groups.smg_silenced_tails_ext.gain_db, -1);
assert.equal(groups.smg_silenced_tails_ext.max_distance, 15);
assert.equal(groups.smg_silenced_tails_int.variants.length, 3);
assert.equal(clips.smg_silenced_tails_int.channels, 1);
assert.equal(groups.smg_silenced_tails_int.gain_db, -1);
assert.equal(groups.smg_silenced_tails_int.max_distance, 15);

// Spartan Laser charging loop & firing.effect layer verification
assert.equal(clips.spartan_laser_charge_in.index, 9226);
assert.equal(clips.spartan_laser_charge_in.channels, 2);
assert.equal(clips.spartan_laser_charge_in.loop, false);
assert(clips.spartan_laser_charge_in.duration > 4.7, "spartan_laser_charge_in must be untruncated (~4.775s)");
assert.equal(groups.spartan_laser_charge_in.gain_db, -5);
assert.equal(groups.spartan_laser_charge_in.min_distance, 2);
assert.equal(groups.spartan_laser_charge_in.max_distance, 30);
assert.equal(groups.spartan_laser_charge_in.track_flags, 2);
assert.equal(groups.spartan_laser_charge_in.fade_out_sec, 0);

assert.equal(clips.spartan_laser_charge_loop.index, 9227);
assert.equal(clips.spartan_laser_charge_loop.channels, 2);
assert.equal(clips.spartan_laser_charge_loop.loop, true);
assert(clips.spartan_laser_charge_loop.duration > 1.0, "spartan_laser_charge_loop (~1.028s)");
assert.equal(groups.spartan_laser_charge_loop.gain_db, -5);
assert.equal(groups.spartan_laser_charge_loop.min_distance, 2);
assert.equal(groups.spartan_laser_charge_loop.max_distance, 30);

assert.equal(clips.spartan_laser_charge_out.index, 9228);
assert.equal(clips.spartan_laser_charge_out.channels, 2);
assert.equal(clips.spartan_laser_charge_out.loop, false);
assert.equal(groups.spartan_laser_charge_out.gain_db, -5);
assert.equal(groups.spartan_laser_charge_out.min_distance, 2);
assert.equal(groups.spartan_laser_charge_out.max_distance, 30);

assert.equal(groups.spartan_laser_fire_main.variants.length, 3);
assert.equal(clips.spartan_laser_fire_main.index, 9229);
assert.equal(clips.spartan_laser_fire_main.channels, 2);
assert(clips.spartan_laser_fire_main.duration > 3.9, "spartan_laser_fire_main must not be truncated");
assert.equal(groups.spartan_laser_fire_main.gain_db, 0);
assert.equal(groups.spartan_laser_fire_main.min_distance, 8);
assert.equal(groups.spartan_laser_fire_main.max_distance, 65);

assert.equal(groups.spartan_laser_overheat.variants.length, 3);
assert.equal(clips.spartan_laser_overheat.index, 9258);
assert.equal(clips.spartan_laser_overheat.channels, 2);
assert(clips.spartan_laser_overheat.duration > 4.5, "spartan_laser_overheat must not be truncated");
assert.equal(groups.spartan_laser_overheat.gain_db, -8);
assert.equal(groups.spartan_laser_overheat.min_distance, 3);
assert.equal(groups.spartan_laser_overheat.max_distance, 25);
assert.equal(groups.spartan_laser_overheat.max_per_object, 1);
assert.equal(groups.spartan_laser_overheat.preemption_ms, 500);

assert.equal(groups.spartan_laser_lod_far.variants.length, 3);
assert.equal(clips.spartan_laser_lod_far.index, 9255);
assert.equal(clips.spartan_laser_lod_far.channels, 1);
assert(clips.spartan_laser_lod_far.duration > 4.4, "spartan_laser_lod_far must not be truncated");
assert.equal(groups.spartan_laser_lod_far.gain_db, -9);
assert.equal(groups.spartan_laser_lod_far.silence_distance, 6);
assert.equal(groups.spartan_laser_lod_far.attack_distance, 45);
assert.equal(groups.spartan_laser_lod_far.min_distance, 50);
assert.equal(groups.spartan_laser_lod_far.max_distance, 100);

assert.equal(groups.spartan_laser_ready.variants.length, 3);
assert.equal(groups.spartan_laser_ready.gain_db, -6);
assert.equal(groups.spartan_laser_zoom_in.gain_db, -9);
assert.equal(groups.spartan_laser_zoom_out.gain_db, -9);

// Deployed equipment verification (Radar Jammer + all 8 sibling deployed equipment)
assert.equal(clips.jammer.index, 4343);
assert.equal(clips.jammer.channels, 2);
assert(clips.jammer.duration > 1.25, "jammer_arm must be untruncated (~1.300s stereo)");
assert.equal(groups.jammer.gain_db, -3);
assert.equal(groups.jammer.min_distance, 1.5);
assert.equal(groups.jammer.max_distance, 20);
assert.equal(clips.jammer_windup.index, 4345);
assert.equal(clips.jammer_windup.channels, 2);
assert(clips.jammer_windup.duration > 2.5, "jammer_windup must be untruncated (~2.52s stereo)");
assert.equal(groups.jammer_windup.gain_db, -3);
assert.equal(groups.jammer_windup.min_distance, 4);
assert.equal(groups.jammer_windup.max_distance, 18);
assert.equal(clips.jammer_loop.index, 4344);
assert.equal(clips.jammer_loop.channels, 1);
assert.equal(clips.jammer_loop.loop, true);
assert(clips.jammer_loop.duration > 5.5, "jammer_v4 loop must be untruncated (~5.547s)");
assert.equal(groups.jammer_loop.gain_db, -64);
assert.equal(groups.jammer_loop.min_distance, 3);
assert.equal(groups.jammer_loop.max_distance, 12);

assert.equal(clips.bubbleshield.index, 4318);
assert.equal(groups.bubbleshield.gain_db, -6);
assert.equal(groups.bubbleshield_loop_outer.gain_db, -10);
assert.equal(groups.bubbleshield_loop_outer.silence_distance, 1);
assert.equal(groups.bubbleshield_loop_outer.attack_distance, 3);
assert.equal(groups.bubbleshield_loop_outer.min_distance, 3);
assert.equal(groups.bubbleshield_loop_outer.max_distance, 15);
assert.equal(groups.bubbleshield_loop_inner.gain_db, -7);
assert.equal(groups.bubbleshield_loop_inner.min_distance, 1.5);
assert.equal(groups.bubbleshield_loop_inner.max_distance, 1.75);

assert.equal(clips.regenerator.index, 4382);
assert.equal(clips.regenerator.channels, 2);
assert.equal(groups.regenerator_loop.variants.length, 3);
assert.equal(groups.regenerator_loop.gain_db, -3);
assert.equal(clips.powerdrain.index, 4346);
assert.equal(groups.powerdrain_loop_track1.gain_db, -9);
assert.equal(groups.powerdrain_loop_track2.gain_db, -9);
assert.equal(clips.gravlift.index, 9146);
assert(clips.gravlift.duration > 2.65, "gravlift_deploy must not be truncated at 2.49s");
assert.equal(groups.gravlift_loop.variants.length, 4);
assert.equal(clips.gravlift_up_in.index, 9151);
assert.equal(clips.tripmine.index, 9162);
assert.equal(clips.tripmine_beep_loop.index, 9164);
assert.equal(clips.tripmine_beep_loop.channels, 2);
assert.equal(groups.tripmine_beep_loop.start_delay_sec, 1.0);
assert.equal(groups.tripmine_loop.variants.length, 3);
assert.equal(clips.instantcover.index, 4327);
assert(clips.instantcover.duration > 2.6, "instant_cover_deploy_delay must not be truncated at 2.49s");
assert.equal(groups.instantcover_loop.variants.length, 4);
assert.equal(clips.superflare.index, 4393);
assert.equal(clips.superflare_loop.index, 4395);
assert.equal(clips.autoturret.index, 11540);
assert.equal(clips.autoturret.channels, 2);
assert.equal(ev.deployed_equipment.autoturret.tracks.length, 0, "autoturret has no attached looping sound");

const engine = new AudioEngine();
await engine.init(manifest);
assert.equal(engine.manifest, manifest);
assert.equal(engine.getStats().loadedClips, 0);

const uniqueFiles = new Map();
for (const clip of Object.values(clips)) {
  if (!uniqueFiles.has(clip.file)) uniqueFiles.set(clip.file, clip);
}
const probed = await runPool([...uniqueFiles.entries()], 6, ([file, clip]) =>
  probeClip(path.join(DIR, file), clip)
);

const quietestRms = Math.min(...probed.flatMap((r) => r.channelStats.map((c) => c.rms)));
const quietestPeak = Math.min(...probed.flatMap((r) => r.channelStats.map((c) => c.peak)));
const totalBytes = fs
  .readdirSync(DIR)
  .reduce((sum, name) => sum + fs.statSync(path.join(DIR, name)).size, 0);
assert(totalBytes < 6 * 1024 * 1024, `Pack too large: ${totalBytes} bytes`);

console.log(
  `verify_match_audio PASSED: ${probed.length} unique Opus clips (${Object.keys(groups).length} groups, ` +
    `${Object.keys(manifest.vehicles).length} vehicles, ${Object.keys(manifest.weapons).length} weapons), ` +
    `quietest channel RMS=${quietestRms.toFixed(1)} dBFS / peak=${quietestPeak.toFixed(1)} dBFS, ` +
    `total=${(totalBytes / 1024).toFixed(1)} KiB`
);
