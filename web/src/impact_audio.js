// Mixer boundary for projectiles.cpp::unattached_impulse_sound_new and
// effects.cpp::event_generate_part. SurfaceHit carries one-based sound
// handles selected by the original material and projectile controllers.
import { mixManifests } from "./match_audio.js";

const CORE_PRELOAD_GROUPS = [
  "imp_bullet_impact_metal_thick",
  "imp_bullet_impact_metal_thin",
  "imp_bullet_impact_vehicle",
  "imp_bullet_impact_stone",
  "imp_bullet_impact_dirt",
  "imp_bullet_impact_wood",
  "imp_bullet_impact_glass",
  "imp_bullet_impact_water",
  "imp_plasma_impacts_h3",
  "imp_plasma_impacts_h3_up",
  "imp_plasma_impacts_h3_down",
  "imp_covy_plasma_hit",
  "imp_spike_impacts",
  "imp_needler_granite",
];

export function normalizeEffectPath(raw) {
  if (typeof raw !== "string") return "";
  let p = raw.trim().replace(/\//g, "\\").toLowerCase();
  if (p.endsWith(".effect")) p = p.slice(0, -7);
  return p;
}

export function mixImpactAudioManifest(baseManifest, impactPack) {
  if (!impactPack) return baseManifest;
  if (!baseManifest) return mixManifests({ clips: {}, groups: {} }, impactPack);
  return mixManifests(baseManifest, impactPack);
}

export class ImpactAudio {
  constructor(engine, pack, opts = null) {
    if (!pack || pack.schema_version !== 1) {
      throw new Error("ImpactAudio requires schema_version 1 manifest");
    }
    this.pack = pack;
    this.opts = opts || {};
    this.engine = null;
    this.effects = pack.effects;
    this.impulses = pack.impulses;
    this.spawnCount = 0;
    this.playedCount = 0;
    this.lastPlayed = [];

    if (engine) this.attach(engine);
  }

  attach(engine) {
    if (!engine) return this;
    this.engine = engine;
    if (engine.manifest) {
      const probeKey = Object.keys(this.pack.groups || {})[0];
      if (!probeKey || !engine.manifest.groups?.[probeKey]) {
        engine.manifest = mixImpactAudioManifest(engine.manifest, this.pack);
      }
    } else {
      engine.manifest = mixImpactAudioManifest(null, this.pack);
    }
    // Reused explosion clips keep their existing buffers. The impact path
    // resolves the independent silence/attack/near/far fields of each class.
    this.shared = Object.create(null);
    for (const [key, settings] of Object.entries(this.pack.shared_impulses || {})) {
      const base = engine.manifest.groups[key];
      if (!base) throw new Error("Missing shared impact sound " + key);
      this.shared[key] = {...base, ...settings};
    }
    if (engine.preload instanceof Set && this.opts.preloadCore !== false) {
      for (const gkey of CORE_PRELOAD_GROUPS) {
        const first = engine.manifest.groups?.[gkey]?.variants?.[0];
        if (first?.key && engine.manifest.clips?.[first.key]) {
          engine.preload.add(first.key);
        }
      }
    }
    return this;
  }

  reset() {
    this.spawnCount = this.playedCount = this.lastPlayed.length = 0;
  }

  resolve(hit) {
    const cues = [];
    for (const id of hit.impulses ?? []) {
      if (!id) break;
      const key = this.impulses[id];
      if (!key) throw new RangeError("Unknown material impulse " + id);
      cues.push({key, delay:0, source:"material", effectType:hit.effectType, resolvedMaterial:hit.material});
    }
    // The exporter verifies fixed event times and zero skip probability for
    // all embedded snd! parts. They are independent of the contact sounds.
    const events = hit.path && this.effects[normalizeEffectPath(hit.path)]?.events;
    if (events) for (const event of events) for (const key of event.sounds) {
      cues.push({key, delay:event.delay_min, source:"effect", effectType:null, resolvedMaterial:hit.material});
    }
    return {cues};
  }

  spawn(hit, camEye = null, camYaw = 0) {
    this.spawnCount++;
    if (!hit || !this.engine || !this.engine.ctx || !this.engine.manifest || this.engine.muted) {
      return [];
    }
    const rawPos = hit.position;
    const pos = rawPos ? [Number(rawPos[0]) || 0, Number(rawPos[1]) || 0, Number(rawPos[2]) || 0] : null;
    const resolved = this.resolve(hit);
    if (!resolved.cues.length) return [];

    const scale = Number.isFinite(hit.scale) ? hit.scale : 1.0;
    let rng = ((hit.seed >>> 0) || 1);
    const played = [];

    for (const cue of resolved.cues) {
      const group = this.shared[cue.key] || this.engine.manifest.groups?.[cue.key];
      if (!group) continue;

      // sound_manager.cpp consumes one random draw at the impulse gate,
      // then samples the processed gain variance and pitch for accepted sounds.
      const sim = this.engine.soundSim;
      rng = sim.sim_impulse_sample(rng, scale, group.skip_fraction ?? 0,
        group.gain_db, group.gain_variance_db ?? 0,
        group.scale_gain?.[0] ?? 0, group.scale_gain?.[1] ?? 0,
        group.random_pitch_bounds?.[0] ?? 0, group.random_pitch_bounds?.[1] ?? 0,
        group.scale_pitch?.[0] ?? 0, group.scale_pitch?.[1] ?? 0);
      const voice = new Float32Array(sim.memory.buffer, sim.sim_impulse_sample_ptr(), 2);
      const gainScale = voice[0];
      if (gainScale === 0) continue;
      const ok = this.engine._playOneShot(
        cue.key,
        pos,
        camEye,
        camYaw,
        gainScale,
        null,
        cue.delay,
        true,
        null,
        {group, cents: voice[1]}
      );
      if (ok) {
        this.playedCount++;
        const rec = {
          key: cue.key,
          source: cue.source,
          delay: cue.delay,
          gainScale,
          effectType: cue.effectType,
          resolvedMaterial: cue.resolvedMaterial,
        };
        played.push(rec);
        this.lastPlayed.push(cue.key);
        if (this.lastPlayed.length > 16) this.lastPlayed.shift();
      }
    }
    return played;
  }

  getStats() {
    return {
      spawnCount: this.spawnCount,
      playedCount: this.playedCount,
      lastPlayed: this.lastPlayed.slice(),
    };
  }
}
