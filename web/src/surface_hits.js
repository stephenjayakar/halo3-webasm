// The simulator resolves material responses. Only transport effect handles,
// vectors, event time and the deterministic effect seed across the WebGL edge.
import { ImpactDecals, decodeImpactDecals } from "./impact_decals.js";
import { ImpactParticles } from "./impact_particles.js";

export {ImpactAudio} from "./impact_audio.js";

const WORDS = 20; // crates/h3-sim/src/surface_hits.rs::SurfaceHit

export async function loadSurfaceAssets(fetchAsset) {
  const [decals, manifest, particles, atlas, audio] = await Promise.all([
    fetchAsset("impact_decals.bin", "bin").then(decodeImpactDecals),
    fetchAsset("impact_particles.json", "json"),
    fetchAsset("impact_particles.bin", "bin"),
    fetchAsset("impact_particles.png", "bitmap"),
    fetchAsset("impact_audio/runtime.json", "json"),
  ]);
  return {decals, manifest, particles, atlas, audio};
}

export class SurfaceHits {
  constructor(gl, sim, paths, assets, h3r, meta, surfaces, audio = null) {
    this.audio = audio;
    this.sim = sim;
    this.paths = paths;
    this.decals = new ImpactDecals(gl, assets.decals, {simBridge:sim});
    this.decals.setBspGeometry(h3r, meta, surfaces);
    this.particles = new ImpactParticles(gl, assets.manifest, assets.particles, assets.atlas, sim);
    this.reset();
  }

  reset() {
    this.decals.clear();
    this.particles.reset();
    this.audio?.reset();
    this.consumedTick = -1;
    this.count = 0;
  }

  consume(tick, timeSec, framePtr = 0, aspect = 1, audible = true) {
    if (this.consumedTick === tick) return;
    this.consumedTick = tick;
    const sim = this.sim;
    // Particle LOD uses the local observer and never affects simulation RNG.
    // Set the camera before spawning, including the initial pulse.
    let listener;
    if (framePtr) {
      const camOffset = new Uint32Array(sim.memory.buffer,framePtr,3)[2];
      const cam = new Float32Array(sim.memory.buffer,framePtr+camOffset*4,31);
      if (audible && this.audio && sim.sim_surface_hits_count()) listener = cam.slice(0,4);
      const scale = 2*Math.atan(Math.tan(cam[30]/2)*aspect)/1.22173047;
      sim.sim_impact_particles_set_view(cam[0],cam[1],cam[2],scale);
    }
    const count = sim.sim_surface_hits_count();
    if (!count) return;
    // Spawning can grow WASM memory and invalidate borrowed event views.
    const u = new Uint32Array(sim.memory.buffer, sim.sim_surface_hits_ptr(), count * WORDS).slice();
    const f = new Float32Array(u.buffer);
    const sounds = new Uint16Array(u.buffer);
    for (let o=0; o<u.length; o+=WORDS) {
      const effect = u[o+12];
      const path = effect === 0xffffffff ? null : this.paths[effect];
      if (path === undefined) throw new Error("Unknown surface effect " + u[o+12]);
      const time = timeSec - (tick - u[o+10]) / 30;
      const hit = {
        path, position:f.subarray(o,o+3), normal:f.subarray(o+3,o+6), direction:f.subarray(o+6,o+9),
        time, timestamp:time, scale:f[o+9], scaleB:f[o+17], effectType:u[o+16]|0, seed:u[o+11], material:u[o+13]|0,
        projectile:u[o+14], instance:u[o+15],
        impulses:sounds.subarray(2*(o+18),2*(o+18)+3),
      };
      const flags = sounds[2*(o+18)+3]; // SurfaceHit.flags
      if (listener && !(flags & 1)) this.audio.spawn(hit,listener,listener[3]);
      if (!path) continue;
      if (!(flags & 2)) this.decals.spawn(hit);
      // Bit 2 follows a live biped. The pose bridge owns that emitter.
      if (!(flags & 4) && this.particles.hasEffect(path)) this.particles.spawn(hit);
      this.count++;
    }
  }

  follow(timeSec) {
    const active = this.sim.sim_impact_particles_follow(timeSec);
    if (active) this.count ||= 1;
    return active;
  }

  dispose() {
    this.decals.dispose();
    this.particles.dispose();
  }
}
