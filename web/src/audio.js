import {MatchAudio,mixManifests} from "./match_audio.js";
import {LaserAudio,SPARTAN_LASER_PRELOAD_GROUPS} from "./laser_audio.js";

const dbToGain = db => 10 ** (db / 20);

// source/sound/sound_manager.cpp::normalize_and_clamp_linear
export function normalizeAndClampLinear(lower, upper, value, reverse = false) {
  let normalized;
  if (Math.abs(lower - upper) >= 0.0001) {
    normalized = (value - lower) / (upper - lower);
  } else {
    normalized = (value < lower) === reverse ? 0.0 : 1.0;
  }
  return Math.max(0.0, Math.min(1.0, normalized));
}

// source/sound/sound_math.cpp::calculate_simple_distance_attenuation
export function calculateSimpleDistanceAttenuation(minDist, maxDist, distance) {
  const scale = normalizeAndClampLinear(maxDist, minDist, distance, false);
  const minimum = Math.max(minDist, 0.0001);
  return (minimum / Math.max(minDist, Math.max(distance, 0.0001))) * scale;
}

// source/sound/sound_manager.cpp::sound_manager_calculate_fancy_distance_attenuation
export function calculateFancyDistanceAttenuation(silenceDist, attackDist, minDist, maxDist, distance) {
  if (distance >= attackDist) {
    return calculateSimpleDistanceAttenuation(minDist, maxDist, distance);
  }
  return calculateSimpleDistanceAttenuation(
    maxDist - attackDist,
    maxDist - silenceDist,
    maxDist - distance
  );
}

const SMG_WEAPON_KEY = "objects\\weapons\\rifle\\smg\\smg";
const SMG_SILENCED_WEAPON_KEY = "objects\\weapons\\rifle\\smg_silenced\\smg_silenced";
const SMG_PRELOAD_GROUPS = [
  "smg_loop_in",
  "smg_loop",
  "smg_loop_out",
  "smg_loop_left_in",
  "smg_loop_left",
  "smg_loop_left_out",
  "smg_loop_right_in",
  "smg_loop_right",
  "smg_loop_right_out",
  "smg_lod_far_loop",
  "smg_lod_far_out",
  "smg_silenced_recon",
  "smg_silenced_mech",
  "smg_silenced_tails_ext",
  "smg_silenced_tails_int",
];

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.manifest = null;
    this.buffers = new Map();
    this.loading = new Map();
    this.lastPlayedLocal = new Map();
    this.lastPlayedWorld = new Map();
    this.lastVariant = new Map();
    this.worldSources = new Set();
    this.sources = new Set();
    this.objectVoices = new Map();
    this.smgLoops = new Map();
    this._smgLoopConfig = null;
    this._smgSilencedLayers = null;
    this._smgTick = 0;
    this._nextSmgWorldId = 1;
    this._prevFireSeq = null;
    this._prevDualFireSeq = null;
    this.laser = new LaserAudio(this);
    this.scene = 0;
    this.maxVoices = 24;
    this.volume = 0.7;
    this.muted = false;
    this.unlocked = false;
    this.totalPlayedCount = 0;
    this.lastPlayedKeys = [];
  }

  async init(manifestJson,match,definitions,meta,seatAudio=null,mapAudio=null) {
    this.match?.stop();
    this.core=manifestJson;
    this.tracks=manifestJson.tracks;
    this.manifest = mixManifests(mixManifests(mixManifests(manifestJson,match),seatAudio),mapAudio);
    this.preloading = null;
    this.match=match?new MatchAudio(this,match,definitions,meta,mapAudio):null;
    this._smgLoopConfig = match?.weapons?.[SMG_WEAPON_KEY]?.loop_fire || null;
    this._smgSilencedLayers = match?.weapons?.[SMG_SILENCED_WEAPON_KEY]?.fire_layers || null;
    this.laser.configure(match);
    if (this.match) {
      const origStop = this.match.stop.bind(this.match);
      this.match.stop = () => {
        this._stopAllSmgLoops();
        this.laser.stopAll();
        origStop();
      };
    }
    // Prioritize shared gameplay cues + active map's ambience. Stream secondary variants on first use.
    this.preload=new Set(Object.keys(manifestJson.clips));
    if(mapAudio?.clips){
      for(const k of Object.keys(mapAudio.clips))this.preload.add(k);
    }
    if(match)for(const key of ["binocs_in_click","binocs_out_click","plasma_turret_fire","br_ready","invisibility_activate","cov_damage_large","player_timer_beep","ten_secs_remaining","one_min_remaining","killtrocity","killimanjaro","killtastrophe","killpocalypse","killionaire","killing_frenzy","killjoy","suicide","betrayal","betrayed",...Object.values(match.events?.zoom??{}),...SMG_PRELOAD_GROUPS,...SPARTAN_LASER_PRELOAD_GROUPS])
      for(const v of match.groups[key]?.variants||[])this.preload.add(v.key);
    // Only warm local seats for vehicles placed on the selected map. Other
    // clips use the normal on-demand path, including Forge-only vehicles.
    const warm=key=>{
      const first=this.manifest.groups?.[key]?.variants?.[0];
      if(first) this.preload.add(first.key);
    };
    for(const placed of meta?.vehicles||[]){
      const d=definitions?.find(v=>v.id===placed.id);
      for(const seat of d?.seats||[]) {
        for(const cue of seatAudio?.clip_cues?.[seat.label+":enter"]||[])warm(cue[1]);
      }
    }
    for(const data of Object.values(match?.events?.deployed_equipment||{})){
      for(const track of data.tracks||[])warm(track.in||track.loop);
    }
    for(const placed of meta?.lifts||[]){
      warm(match?.events?.guardian_lifts?.[placed.id]);
      warm(match?.events?.lift_activate?.[placed.id]);
    }
    for(const crate of meta?.crates||[]){
      const data=match?.events?.guardian_explosives?.[crate.id];
      if(data){
        warm(data.ambient_loop);
        warm(data.detonation);
      }
    }
  }

  // Construct the mixer before the first match. Browsers can leave the
  // context suspended until a user gesture. Nothing starts playback here.
  prepare() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.manifest && !this.preloading) this.preloading = this._preloadAll();
  }

  unlock() {
    this.prepare();
    if (!this.ctx) return;
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    if (!this._iosPrimed) {
      this._iosPrimed = true;
      try {
        const silent = this.ctx.createBuffer(1, 1, 22050);
        const src = this.ctx.createBufferSource();
        src.buffer = silent;
        src.connect(this.ctx.destination);
        src.start(0);
      } catch {}
    }
    this.unlocked = true;
  }

  async _preloadAll() {
    if (!this.manifest || !this.manifest.clips) return;
    const uniqueFiles = new Set();
    for(const key of this.preload)uniqueFiles.add(this.manifest.clips[key].file);
    const files = Array.from(uniqueFiles);
    const workers = 6;
    let idx = 0;
    const next = async () => {
      while (idx < files.length) {
        const f = files[idx++];
        await this._loadFile(f).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: workers }, next));
  }

  async _loadFile(file) {
    if (this.buffers.has(file)) return this.buffers.get(file);
    if (this.loading.has(file)) return this.loading.get(file);
    const p = (async () => {
      try {
        const resp = await fetch(file.startsWith("/")?file:"/assets/audio/"+file);
        if (!resp.ok) return null;
        const arr = await resp.arrayBuffer();
        if (!this.ctx) return null;
        const buf = await this.ctx.decodeAudioData(arr);
        this.buffers.set(file, buf);
        return buf;
      } catch (_) {
        return null;
      } finally {
        this.loading.delete(file);
      }
    })();
    this.loading.set(file, p);
    return p;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setMuted(m) {
    this.muted = !!m;
    if(m) {
      this._stopAllSmgLoops();
      this.laser.stopAll();
      this.match?.stop();
    }
    if (this.master && this.ctx) {
      this.master.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  // Web Audio delivers "ended" asynchronously, even for a stopped voice.
  // Account for it immediately, and make an already queued old callback inert.
  get activeVoices() { return this.sources.size; }

  _retire(src) {
    src.onended = null;
    this.sources.delete(src);
    this.worldSources.delete(src);
    if (src._h3ObjKey) {
      const list = this.objectVoices.get(src._h3ObjKey);
      if (list) {
        const idx = list.findIndex(v => v.src === src);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.objectVoices.delete(src._h3ObjKey);
      }
      src._h3ObjKey = null;
    }
    try {
      src.stop();
    } catch (_) {}
  }

  _stopAllSmgLoops() {
    for (const slot of this.smgLoops.values()) {
      for (const tr of slot.tracks) {
        if (tr.inSrc) this._retire(tr.inSrc);
        if (tr.loopSrc) this._retire(tr.loopSrc);
      }
    }
    this.smgLoops.clear();
  }

  beginMatch() {
    this.scene++;
    this._stopAllSmgLoops();
    this.laser.stopAll();
    this.match?.stop();
    for (const src of Array.from(this.sources)) this._retire(src);
    this.objectVoices.clear();
    this.lastPlayedLocal.clear();
    this.lastPlayedWorld.clear();
    this._prevFireSeq = null;
    this._prevDualFireSeq = null;
  }

  _computeSpatial(group, pos, camEye, camYaw) {
    let distGain = 1.0;
    let pan = 0.0;
    if (pos && camEye) {
      const dx = pos[0] - camEye[0];
      const dy = pos[1] - camEye[1];
      const dz = pos[2] - camEye[2];
      const dist = Math.hypot(dx, dy, dz);
      if (group?.distance_model === "h3") {
        const maxD = group.max_distance ?? 0;
        const minD = group.min_distance ?? 0;
        const silD = group.silence_distance ?? 0;
        const atkD = group.attack_distance ?? 0;
        if (dist >= maxD || (silD > 0 && dist <= silD)) return null;
        distGain = this.soundSim
          ? this.soundSim.sim_impulse_distance(silD, atkD, minD, maxD, dist)
          : calculateFancyDistanceAttenuation(silD, atkD, minD, maxD, dist);
        if (distGain <= 0) return null;
      } else if (group?.max_distance > group?.min_distance) {
        if (dist > group.max_distance) return null;
        distGain = Math.min(1, (group.max_distance - dist) / (group.max_distance - group.min_distance));
      } else {
        if (dist > 28) return null;
        distGain = 1.0 / (1.0 + dist * 0.24);
      }
      if (dist > 0.05) {
        // Right vector in XY is (sin(yaw), -cos(yaw))
        const rx = Math.sin(camYaw);
        const ry = -Math.cos(camYaw);
        pan = Math.max(-1, Math.min(1, (dx * rx + dy * ry) / dist));
      }
    } else if (!pos && group?.distance_model === "h3" && (group.silence_distance ?? 0) > 0) {
      // e.g. weapon_fire_lod (silence_distance = 3 WU) is silent at the local shooter.
      return null;
    }
    return { distGain, pan };
  }

  _registerSource(src, isWorld, objKey = null, startMs = 0) {
    if (!isWorld && this.activeVoices >= this.maxVoices && this.worldSources.size) {
      const oldest = this.worldSources.values().next().value;
      this._retire(oldest);
    }
    if (isWorld) this.worldSources.add(src);
    this.sources.add(src);
    if (objKey) {
      src._h3ObjKey = objKey;
      let list = this.objectVoices.get(objKey);
      if (!list) {
        list = [];
        this.objectVoices.set(objKey, list);
      }
      list.push({ src, startMs });
    }
    src.onended = () => {
      this.sources.delete(src);
      this.worldSources.delete(src);
      if (src._h3ObjKey) {
        const list = this.objectVoices.get(src._h3ObjKey);
        if (list) {
          const idx = list.findIndex(v => v.src === src);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.objectVoices.delete(src._h3ObjKey);
        }
        src._h3ObjKey = null;
      }
    };
  }

  _startSmgTrack(kind, inKey, loopKey, outKey, pos, camEye, camYaw, gainScale) {
    const loopGroup = this.manifest.groups?.[loopKey];
    if (!loopGroup) return null;
    const spatial = this._computeSpatial(loopGroup, pos, camEye, camYaw);
    if (!spatial) return null;
    const loopClipKey = loopGroup.variants[0]?.key ?? loopKey;
    const loopEntry = this.manifest.clips[loopClipKey];
    if (!loopEntry) return null;
    const loopBuf = this.buffers.get(loopEntry.file);
    if (!loopBuf) {
      this._loadFile(loopEntry.file);
      return null;
    }

    let inBuf = null;
    if (inKey) {
      const inGroup = this.manifest.groups?.[inKey];
      const inClipKey = inGroup?.variants?.[0]?.key ?? inKey;
      const inEntry = this.manifest.clips[inClipKey];
      if (inEntry) {
        inBuf = this.buffers.get(inEntry.file) || null;
        if (!inBuf) {
          this._loadFile(inEntry.file);
          return null;
        }
      }
    }

    const isWorld = !!pos;
    if (isWorld && this.activeVoices >= this.maxVoices) return null;

    const now = this.ctx.currentTime;
    const baseGain = (loopGroup.gain ?? 1) * (loopGroup.variants[0]?.gain ?? 1);
    const gainNode = this.ctx.createGain();
    gainNode.gain.value = Math.max(0.001, Math.min(1.0, spatial.distGain * gainScale * baseGain));

    let panner = null;
    if (typeof this.ctx.createStereoPanner === "function") {
      panner = this.ctx.createStereoPanner();
      panner.pan.value = spatial.pan;
      gainNode.connect(panner);
      panner.connect(this.master);
    } else {
      gainNode.connect(this.master);
    }

    // source/sound/looping_sound_manager.cpp: track.flags=2 (fade_out_at_stop, no fade_in_at_start)
    // plays in.sound first and queues loop.sound sample-accurately right after in.sound finishes.
    let inSrc = null;
    let loopStartTime = now;
    if (inBuf) {
      inSrc = this.ctx.createBufferSource();
      inSrc.buffer = inBuf;
      inSrc.connect(gainNode);
      this._registerSource(inSrc, isWorld);
      inSrc.start(now);
      loopStartTime = now + inBuf.duration;
    }

    const loopSrc = this.ctx.createBufferSource();
    loopSrc.buffer = loopBuf;
    loopSrc.loop = true;
    loopSrc.loopStart = loopEntry.loop_start_sec ?? 0;
    loopSrc.loopEnd = loopEntry.loop_end_sec ?? loopBuf.duration;
    loopSrc.connect(gainNode);
    this._registerSource(loopSrc, isWorld);
    loopSrc.start(loopStartTime);

    return {
      kind,
      inKey,
      loopKey,
      outKey,
      baseGain,
      fadeOutSec: loopGroup.fade_out_sec ?? 0.1,
      gainNode,
      panner,
      inSrc,
      loopSrc,
      loopStartTime,
    };
  }

  _updateSmgTrackSpatial(tr, pos, camEye, camYaw, gainScale) {
    const loopGroup = this.manifest.groups?.[tr.loopKey];
    if (!loopGroup) return true;
    const spatial = this._computeSpatial(loopGroup, pos, camEye, camYaw);
    if (!spatial) return false;
    const now = this.ctx.currentTime;
    const targetGain = Math.max(0.001, Math.min(1.0, spatial.distGain * gainScale * tr.baseGain));
    tr.gainNode.gain.setTargetAtTime(targetGain, now, 1 / 90);
    if (tr.panner) tr.panner.pan.setTargetAtTime(spatial.pan, now, 1 / 90);
    return true;
  }

  _fadeOutSmgTrack(tr) {
    const now = this.ctx.currentTime;
    const fade = tr.fadeOutSec || 0.1;
    tr.gainNode.gain.cancelScheduledValues(now);
    tr.gainNode.gain.setTargetAtTime(0, now, Math.max(0.001, fade / 4));
    const stopAt = now + fade;
    if (tr.inSrc && this.sources.has(tr.inSrc)) {
      try {
        tr.inSrc.stop(stopAt);
      } catch (_) {}
    }
    if (tr.loopSrc && this.sources.has(tr.loopSrc)) {
      if (stopAt <= tr.loopStartTime) {
        if (typeof tr.loopSrc.disconnect === "function") tr.loopSrc.disconnect();
        this._retire(tr.loopSrc);
      } else {
        try {
          tr.loopSrc.stop(stopAt);
        } catch (_) {}
      }
    }
  }

  _triggerSmgLoop(mode, pos, camEye, camYaw, gainScale, sourceId = null) {
    const spec = this._smgLoopConfig?.[mode] || this._smgLoopConfig?.single;
    if (!spec) return false;
    const isWorld = !!pos;
    let slotId;
    let slot = null;

    if (!isWorld) {
      slotId = `local:${mode}`;
      slot = this.smgLoops.get(slotId) || null;
    } else if (sourceId != null) {
      slotId = `world:src:${sourceId}`;
      slot = this.smgLoops.get(slotId) || null;
    } else {
      let bestDist = 1.5;
      for (const candidate of this.smgLoops.values()) {
        if (!candidate.isWorld || candidate.sourceId != null || candidate.refreshedTick === this._smgTick) continue;
        const d = Math.hypot(
          candidate.pos[0] - pos[0],
          candidate.pos[1] - pos[1],
          candidate.pos[2] - pos[2]
        );
        if (d <= bestDist) {
          bestDist = d;
          slot = candidate;
          slotId = candidate.id;
        }
      }
      if (!slot) slotId = `world:${this._nextSmgWorldId++}`;
    }

    if (slot) {
      slot.pos = pos ? [pos[0], pos[1], pos[2]] : null;
      slot.gainScale = gainScale;
      slot.lastFireTick = this._smgTick;
      slot.refreshedTick = this._smgTick;
      for (let i = slot.tracks.length - 1; i >= 0; i--) {
        if (!this._updateSmgTrackSpatial(slot.tracks[i], slot.pos, camEye, camYaw, gainScale)) {
          this._fadeOutSmgTrack(slot.tracks[i]);
          slot.tracks.splice(i, 1);
        }
      }
      if (!slot.tracks.some(t => t.kind === "near")) {
        const near = this._startSmgTrack("near", spec.in, spec.loop, spec.out, slot.pos, camEye, camYaw, gainScale);
        if (near) slot.tracks.push(near);
      }
      if (isWorld && spec.lod_loop && !slot.tracks.some(t => t.kind === "lod")) {
        const lod = this._startSmgTrack("lod", null, spec.lod_loop, spec.lod_out, slot.pos, camEye, camYaw, gainScale);
        if (lod) slot.tracks.push(lod);
      }
    } else {
      const tracks = [];
      const near = this._startSmgTrack("near", spec.in, spec.loop, spec.out, pos, camEye, camYaw, gainScale);
      if (near) tracks.push(near);
      if (isWorld && spec.lod_loop) {
        const lod = this._startSmgTrack("lod", null, spec.lod_loop, spec.lod_out, pos, camEye, camYaw, gainScale);
        if (lod) tracks.push(lod);
      }
      if (tracks.length === 0) return true;
      slot = {
        id: slotId,
        mode,
        spec,
        isWorld,
        sourceId,
        pos: pos ? [pos[0], pos[1], pos[2]] : null,
        gainScale,
        lastFireTick: this._smgTick,
        refreshedTick: this._smgTick,
        tracks,
      };
      this.smgLoops.set(slotId, slot);
    }

    this.totalPlayedCount++;
    this.lastPlayedKeys.push("smg_fire");
    if (this.lastPlayedKeys.length > 16) this.lastPlayedKeys.shift();
    return true;
  }

  _stopSmgSlot(slot, camEye, camYaw, playOut = true) {
    this.smgLoops.delete(slot.id);
    for (const tr of slot.tracks) {
      if (playOut) {
        this._fadeOutSmgTrack(tr);
      } else {
        if (tr.inSrc) this._retire(tr.inSrc);
        if (tr.loopSrc) this._retire(tr.loopSrc);
      }
    }
    if (!playOut || !this.ctx || this.muted) return;
    // source/sound/looping_sound_manager.cpp: track.flags=2 fires out.sound immediately as an impulse.
    if (slot.spec.out) {
      this._playOneShot(slot.spec.out, slot.pos, camEye, camYaw, slot.gainScale, null, 0, false, slot.sourceId);
    }
    if (slot.isWorld && slot.spec.lod_out) {
      this._playOneShot(slot.spec.lod_out, slot.pos, camEye, camYaw, slot.gainScale, null, 0, false, slot.sourceId);
    }
  }

  _stepSmgLoops(hud, camEye, camYaw) {
    if (this.smgLoops.size === 0) return;
    const player = hud?.player || null;
    const hasDual = !!(hud?.dual_weapon);
    for (const slot of Array.from(this.smgLoops.values())) {
      let shouldStop = (this._smgTick - slot.lastFireTick) >= 2;
      if (!shouldStop && !slot.isWorld && player) {
        if (!player.alive) shouldStop = true;
        else if (slot.mode === "single") {
          if (hasDual || player.weapon_id !== "smg" || player.reload_stage > 0) shouldStop = true;
        } else if (slot.mode === "dual_right") {
          if (!hasDual || player.weapon_id !== "smg" || player.reload_stage > 0) shouldStop = true;
        } else if (slot.mode === "dual_left") {
          if (!hasDual || hud.dual_weapon?.id !== "smg" || player.dual_reload_stage > 0) shouldStop = true;
        }
      }
      if (shouldStop) {
        this._stopSmgSlot(slot, camEye, camYaw, true);
      } else if (slot.isWorld) {
        for (let i = slot.tracks.length - 1; i >= 0; i--) {
          if (!this._updateSmgTrackSpatial(slot.tracks[i], slot.pos, camEye, camYaw, slot.gainScale)) {
            this._fadeOutSmgTrack(slot.tracks[i]);
            slot.tracks.splice(i, 1);
          }
        }
      }
    }
  }

  _activeSmgLoopKeys() {
    const out = [];
    for (const slot of this.smgLoops.values()) {
      for (const tr of slot.tracks) out.push(tr.loopKey);
    }
    return out;
  }

  _resolveSemantic(key) {
    if (!key.includes("/")) return null;
    const parts = key.split("/");
    const kind = parts[0];
    if (kind === "footstep" || kind === "jump" || kind === "land" || kind === "land_hard") {
      const mat = parts[1];
      const act = kind === "footstep" ? "run" : kind;
      const fs = this.core?.footsteps;
      const resolved = fs?.[mat]?.[act]
        || (act === "land_hard" ? fs?.[mat]?.land : null)
        || fs?.default_material?.[act]
        || (act === "land_hard" ? fs?.default_material?.land : null)
        || (kind === "land_hard" ? "land" : kind);
      return { keys: [resolved], throttleKind: kind === "footstep" ? "footstep" : null };
    }
    if (kind === "reload") {
      const [, wid, stage] = parts;
      const entry = this.core?.fp_reload?.[wid];
      const resolved = entry?.[stage]
        || (stage === "continue" ? (entry?.continue || entry?.empty || entry?.full) : null)
        || entry?.empty || entry?.full || "reload";
      return { keys: [resolved] };
    }
    if (kind === "dryfire") {
      const wid = parts[1];
      return { keys: [this.core?.dryfire_map?.[wid] || "dryfire"] };
    }
    if (kind === "melee") {
      const [, wid, sub] = parts;
      const entry = this.core?.fp_melee?.[wid];
      if (!entry) return { keys: ["melee_swing"] };
      const primary = (sub === "lunge" ? entry.lunge : entry.strike) || entry.strike || entry.lunge || "melee_swing";
      const keys = [primary];
      if (entry.cloth) keys.push(entry.cloth);
      return { keys };
    }
    if (kind === "overheat") {
      const [, wid, phase] = parts;
      const resolved = this.core?.fp_overheat?.[wid]?.[phase];
      return resolved ? { keys: [resolved] } : { keys: [] };
    }
    if (kind === "grenade_throw" || kind === "grenade_pickup" || kind === "grenade_switch") {
      const idx = parts[1];
      const act = kind.slice("grenade_".length);
      const entry = this.core?.grenades?.[idx];
      const resolved = entry?.[act] || (act === "throw" ? "grenade_throw" : act === "pickup" ? "weapon_pickup" : null);
      return resolved ? { keys: [resolved] } : { keys: [] };
    }
    if (kind === "lift_activate") {
      const id = parts[1];
      const resolved = this.match?.mapAudio?.lifts?.[id]?.activate
        || this.match?.pack?.events?.lift_activate?.[id]
        || "mancannon";
      return { keys: [resolved] };
    }
    return null;
  }

  playKey(key, pos = null, camEye = null, camYaw = 0, gainScale = 1.0, pendingVariant = null, delay = 0, sourceId = null) {
    if (!this.ctx || !this.manifest || this.muted) return;
    if(this.match?.play(key,pos,camEye,camYaw,gainScale))return;
    if (!pendingVariant) {
      const sem = this._resolveSemantic(key);
      if (sem) {
        let played = false;
        for (let i = 0; i < sem.keys.length; i++) {
          const target = sem.keys[i];
          if (this._playOneShot(target, pos, camEye, camYaw, gainScale, null, delay, false, sourceId, null, sem.throttleKind)) {
            played = true;
          }
        }
        if (played) {
          this.totalPlayedCount++;
          this.lastPlayedKeys.push(key);
          if (this.lastPlayedKeys.length > 16) this.lastPlayedKeys.shift();
        }
        return;
      }
    }
    if (key === "sword_swing" && !pendingVariant && this.core?.fp_melee?.energy_blade?.cloth) {
      this._playOneShot(this.core.fp_melee.energy_blade.cloth, pos, camEye, camYaw, gainScale, null, delay, false, sourceId);
    }
    if (key === "smg_fire" && !pendingVariant && this._smgLoopConfig) {
      this._triggerSmgLoop("single", pos, camEye, camYaw, gainScale, sourceId);
      return;
    }
    if (key === "smg_silenced_fire" && !pendingVariant && this._smgSilencedLayers?.length) {
      let played = false;
      for (const layerKey of this._smgSilencedLayers) {
        if (this._playOneShot(layerKey, pos, camEye, camYaw, gainScale, null, delay, false, sourceId)) {
          played = true;
        }
      }
      if (played) {
        this.totalPlayedCount++;
        this.lastPlayedKeys.push(key);
        if (this.lastPlayedKeys.length > 16) this.lastPlayedKeys.shift();
      }
      return;
    }
    if (key === "spartan_laser_charge" && !pendingVariant && this.laser.chargeConfig) {
      this.laser.startCharge(pos, camEye, camYaw, gainScale, sourceId);
      return;
    }
    if ((key === "spartan_laser_charge_out" || key === "spartan_laser_charge_stop") && !pendingVariant && this.laser.chargeConfig) {
      this.laser.stopCharge(pos, camEye, camYaw, gainScale, sourceId, key === "spartan_laser_charge_out");
      return;
    }
    if (key === "spartan_laser_fire" && !pendingVariant && this.laser.fireLayers?.length) {
      this.laser.triggerFire(pos, camEye, camYaw, gainScale, sourceId);
      return;
    }
    this._playOneShot(key, pos, camEye, camYaw, gainScale, pendingVariant, delay, true, sourceId);
  }

  chooseVariant(key,group) {
    const list = group.variants.filter(v=>group.variants.length===1 || v.key!==this.lastVariant.get(key));
    let pick = Math.random()*list.reduce((s,v)=>s+v.weight,0);
    return list.find(v=>(pick-=v.weight)<=0)||list[0];
  }

  _playOneShot(key, pos = null, camEye = null, camYaw = 0, gainScale = 1.0, pendingVariant = null, delay = 0, recordKey = true, sourceId = null, impulse = null, throttleKind = null) {
    const group = impulse?.group || this.manifest.groups?.[key];
    let variant = pendingVariant ?? key;
    if (group && !pendingVariant) {
      const choice=this.chooseVariant(key,group);
      variant=choice.key;
      gainScale *= (impulse ? 1 : group.gain ?? 1) * (choice.gain ?? 1);
      if (!impulse && group.gain_variance_db) {
        // source/sound/sound_manager.cpp::sound_definition_random_gain_db & sound_manager_real_decibel_interpolate_linear
        gainScale *= dbToGain(Math.random() * group.gain_variance_db);
      }
    }
    const entry = this.manifest.clips[variant];
    if (!entry) return false;

    if (pos && this.activeVoices >= this.maxVoices) return false;

    const spatial = this._computeSpatial(group, pos, camEye, camYaw);
    if (!spatial) return false;
    const { distGain, pan } = spatial;

    const buf = this.buffers.get(entry.file);
    if (!buf) {
      // A first input can arrive before WebAudio finishes decoding. Preserve
      // the selected permutation and discard late events from a previous match.
      if (pendingVariant) return false;
      const scene = this.scene;
      const deadline = performance.now()+entry.duration*1000;
      this._loadFile(entry.file).then(loaded=>{
        if (loaded && scene===this.scene && performance.now()<deadline)
          this._playOneShot(key,pos,camEye,camYaw,gainScale,variant,delay,recordKey,sourceId,impulse,throttleKind);
      });
      return false;
    }

    const nowMs = performance.now();
    // A cooldown shared by a sound key drops the second barrel of a
    // chain reaction, rapid-fire cycles and simultaneous events from bots.
    if (key==="footstep" || throttleKind==="footstep") {
      const map=pos?this.lastPlayedWorld:this.lastPlayedLocal;
      const source=pos?pos.map(Math.round).join(","):"footstep";
      if (nowMs-(map.get(source)??-Infinity)<130) return false;
      map.set(source,nowMs);
    }

    // source/sound/sound_manager.cpp::sound_channel_summary_build & sound_find_like_channel
    let objKey = null;
    if (impulse && this.soundSim && group.max_per_tag > 0) {
      // game_sound.cpp sets object_index = NONE for these impulses. Nearby
      // shots are separate. Only the common sound-definition limit applies.
      objKey = "impulse|" + group.sound_tag;
      const list = this.objectVoices.get(objKey);
      if (list?.length) {
        const sim = this.soundSim;
        const ages = new Int32Array(sim.memory.buffer,sim.sim_impulse_ages_ptr(),16);
        const clock = Math.floor(this.ctx.currentTime*1000);
        for (let i=0;i<list.length;++i) ages[i] = clock - list[i].startMs;
        const slot = sim.sim_impulse_choose(list.length, group.max_per_tag, group.preemption_ms);
        if (slot < 0) return false;
        if (slot < list.length) this._retire(list[slot].src);
      }
    } else if (group?.max_per_object > 0) {
      const emitter = sourceId != null
        ? `src:${sourceId}`
        : pos ? pos.map(v => Math.round(v / 1.5)).join(",") : "local";
      objKey = `${emitter}|${key}`;
      const list = this.objectVoices.get(objKey);
      if (list && list.length >= group.max_per_object) {
        const minAge = group.preemption_ms ?? 0;
        let victim = null;
        let bestAge = -1;
        for (const item of list) {
          const age = nowMs - item.startMs;
          if (age >= minAge && age > bestAge) {
            bestAge = age;
            victim = item;
          }
        }
        if (!victim) return false;
        this._retire(victim.src);
      }
    }

    if (group) this.lastVariant.set(key,variant);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    if (impulse) {
      src.playbackRate.value = 2 ** (impulse.cents / 1200);
    } else if (group?.random_pitch_bounds && (group.random_pitch_bounds[0] !== 0 || group.random_pitch_bounds[1] !== 0)) {
      // source/sound/sound_manager.cpp::sound_definition_random_pitch
      const [lo, hi] = group.random_pitch_bounds;
      const cents = lo + Math.random() * (hi - lo);
      src.playbackRate.value = 2 ** (cents / 1200);
    }

    const gain = this.ctx.createGain();
    const minGain = group?.distance_model === "h3" ? 0.0001 : 0.01;
    gain.gain.value = Math.max(minGain, Math.min(1.0, distGain * gainScale));

    if (typeof this.ctx.createStereoPanner === "function") {
      const panner = this.ctx.createStereoPanner();
      panner.pan.value = pan;
      src.connect(gain);
      gain.connect(panner);
      panner.connect(this.master);
    } else {
      src.connect(gain);
      gain.connect(this.master);
    }

    const start = impulse && this.soundSim ? Math.floor((this.ctx.currentTime+delay)*1000) : nowMs;
    this._registerSource(src, !!pos, objKey, start);
    src.start(this.ctx.currentTime+delay);
    if (!pendingVariant && !impulse) {
      const fl = this.core?.fire_layers?.[key];
      if (fl) {
        if (fl.lod_far && pos) this._playOneShot(fl.lod_far, pos, camEye, camYaw, 1.0, null, delay, false, sourceId);
        if (fl.eject) this._playOneShot(fl.eject, pos, camEye, camYaw, 1.0, null, delay, false, sourceId);
        for (const extraKey of fl.extra || []) {
          this._playOneShot(extraKey, pos, camEye, camYaw, 1.0, null, delay, false, sourceId);
        }
        if (fl.fp && !pos) this._playOneShot(fl.fp, null, camEye, camYaw, 1.0, null, delay, false, sourceId);
      } else {
        if (key==="battle_rifle_fire") this.playKey("eject_br",pos,camEye,camYaw);
        if (key==="beam_rifle_fire" && !pos) this.playKey("beam_rifle_fp",null,camEye,camYaw);
      }
    }

    if (recordKey) {
      this.totalPlayedCount++;
      this.lastPlayedKeys.push(key);
      if (this.lastPlayedKeys.length > 16) this.lastPlayedKeys.shift();
    }
    return true;
  }

  playEvents(events, camEye, camYaw) {
    if (!Array.isArray(events)) return;
    this._smgTick++;
    this.laser.beginTick();
    const hud = this.match?.prev || null;
    const player = hud?.player || null;
    const hasDual = !!(hud?.dual_weapon);
    let rightSmgPending = hasDual && player?.weapon_id === "smg" && player.fire_seq !== this._prevFireSeq;
    let leftSmgPending = hasDual && hud.dual_weapon?.id === "smg" && player?.dual_fire_seq !== this._prevDualFireSeq;

    for (const ev of events) {
      if (typeof ev === "string") {
        this.playKey(ev, null, camEye, camYaw, 1.0);
      } else if (ev && ev.key) {
        const sourceId = Number.isInteger(ev.source_id) ? ev.source_id : null;
        if (ev.key === "smg_fire" && !ev.pos && this._smgLoopConfig && this.ctx && !this.muted) {
          let mode = "single";
          if (hasDual) {
            if (sourceId != null) {
              mode = (sourceId & 1) === 1 ? "dual_left" : "dual_right";
            } else if (rightSmgPending) {
              mode = "dual_right";
              rightSmgPending = false;
            } else if (leftSmgPending) {
              mode = "dual_left";
              leftSmgPending = false;
            } else if (hud.dual_weapon?.id === "smg" && player?.weapon_id !== "smg") {
              mode = "dual_left";
            } else {
              mode = "dual_right";
            }
          }
          this._triggerSmgLoop(mode, null, camEye, camYaw, ev.gain ?? 1.0, sourceId);
          continue;
        }
        let layers=1;
        if(ev.key==="cov_damage_large" && ev.pos && this.match){
          const c=this.match.meta.crates.find(c=>c.damage?.center?.every((v,i)=>Math.abs(v-ev.pos[i])<1e-4));
          layers=this.match.pack.events.guardian_explosives[c?.id]?.detonation_layers??1;
        }
        for(let i=0;i<layers;i++)
          this.playKey(ev.key, ev.pos || null, camEye, camYaw, ev.gain ?? 1.0, null, 0, sourceId);
      }
    }

    if (player) {
      this._prevFireSeq = player.fire_seq;
      this._prevDualFireSeq = player.dual_fire_seq;
    }
    this._stepSmgLoops(hud, camEye, camYaw);
    this.laser.step(hud, this.match?.frame || null, camEye, camYaw);
  }

  getStats() {
    return {
      unlocked: this.unlocked,
      loops: [...Array.from(this.match?.loops?.values()||[],l=>l.key), ...this._activeSmgLoopKeys(), ...this.laser.activeLoopKeys()],
      loadedClips: this.buffers.size,
      totalPlayedCount: this.totalPlayedCount,
      lastPlayedKeys: this.lastPlayedKeys.slice(),
    };
  }
}
