import { createMat4, lookAtZUp, perspective, mul } from "../web/src/mat4.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ImpactParticles, PARTICLE_VERTEX_STRIDE as VERT, PARTICLE_RENDER_STRIDE, normalizeEffectPath } from "../web/src/impact_particles.js";

const camera = pos => mul(createMat4(),perspective(createMat4(),.75920335,16/9,.01,200),
  lookAtZUp(createMat4(),...pos,0,0,0));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

const manifest = JSON.parse(fs.readFileSync(path.join(assetsDir, "impact_particles.json"), "utf8"));
const packBytes = fs.readFileSync(path.join(assetsDir, "impact_particles.bin"));
const pngBytes = fs.readFileSync(path.join(assetsDir, "impact_particles.png"));

// 1. Validate asset pack integrity and PNG header dimensions
assert.equal(manifest.format, "H3IP2");
assert.equal(packBytes.subarray(0, 4).toString("ascii"), "H3IP");
assert.equal(packBytes.readUInt32LE(4), 2);
assert.ok(manifest.effects.length >= 180, `expected >=180 impact effects, got ${manifest.effects.length}`);
assert.ok(manifest.particles.length >= 140, `expected >=140 particle defs, got ${manifest.particles.length}`);
assert.equal(pngBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "valid PNG signature");
const pngW = pngBytes.readUInt32BE(16);
const pngH = pngBytes.readUInt32BE(20);
assert.equal(pngW, manifest.atlas.width);
assert.equal(pngH, manifest.atlas.height);
assert.ok(pngW > 0 && pngH > 0);

// Validate all particle atlas UVs are strictly within [0, 1]
for (const p of manifest.particles) {
  assert.notEqual(p.blend, 255, `unsupported particle hidden in ${p.path}`);
  for (const key of ["base_uv", "alpha_uv", "palette_uv"]) {
    const uv = p[key];
    if (!uv) continue;
    assert.equal(uv.length, 4, `${p.path} ${key}`);
    const [u, v, w, h] = uv;
    assert.ok(u >= 0 && v >= 0 && w > 0 && h > 0 && u + w <= 1.0001 && v + h <= 1.0001, `${p.path} ${key} OOB: ${uv}`);
  }
}

// 2. Load compiled WASM (prefer integrated web/pkg/h3_sim.wasm if exports exist, else scratch build)
async function loadImpactWasm() {
  const candidates = process.env.H3_TEST_WASM ? [process.env.H3_TEST_WASM] : [
    path.join(root, "web", "pkg", "h3_sim.wasm"),
    path.join(root, "work", "impact_particles", "impact_particles_test.wasm"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(candidate));
    if (typeof instance.exports.sim_impact_particles_init === "function") {
      return { sim: instance.exports, wasmPath: path.relative(root, candidate) };
    }
  }
  throw new Error("No compiled WASM exporting sim_impact_particles_* found");
}

const { sim, wasmPath } = await loadImpactWasm();
assert.equal(sim.sim_impact_particles_render_stride(), PARTICLE_RENDER_STRIDE);

const ip = new ImpactParticles(null, manifest, packBytes, null, sim);
assert.equal(sim.sim_impact_particles_effect_count(), manifest.effects.length);
assert.deepEqual(manifest.effects,[...new Set(manifest.effects)].sort(), "WASM binary search requires sorted effect paths");
for(const [index,path] of manifest.effects.entries()) {
  const encoded = new TextEncoder().encode(path);
  const ptr = sim.sim_alloc(encoded.length);
  try {
    new Uint8Array(sim.memory.buffer,ptr,encoded.length).set(encoded);
    assert.equal(sim.sim_impact_particles_lookup(ptr,encoded.length),index,path);
  } finally {
    sim.sim_free(ptr,encoded.length);
  }
}

// 3. Verify priority AR/BR/magnum and plasma impact effects on Guardian & Valhalla materials exist
const priorityPaths = [
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thick",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thin",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_dirt",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_grass",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\brittle_glass_thick",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_organic_wood",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_small\\hard_metal_thick",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_large\\hard_metal_thick",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_large\\hard_terrain_stone",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_large\\tough_terrain_dirt",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_thick",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_terrain_stone",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\tough_terrain_dirt",
  "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_large\\hard_metal_thick",
];
for (const p of priorityPaths) {
  assert.ok(ip.hasEffect(p), `Missing priority impact effect: ${p}`);
  assert.ok(ip.lookupEffect(p.replace(/\\/g, "/") + ".effect") >= 0, `Path normalization failed for ${p}`);
}

// Verify coverage of sibling impact_materials.json if present
const imPath = path.join(assetsDir, "impact_materials.json");
if (fs.existsSync(imPath)) {
  const im = JSON.parse(fs.readFileSync(imPath, "utf8"));
  let covered = 0;
  for (const row of im.effects || []) {
    if (ip.hasEffect(row.path)) covered++;
  }
  assert.ok(covered >= 400, `Expected broad coverage of impact_materials.json effects, got ${covered}/${im.effects.length}`);
}

function readParticles() {
  const count = sim.sim_impact_particles_render_count();
  if (count === 0) return [];
  const ptr = sim.sim_impact_particles_render_ptr();
  const buf = new Float32Array(sim.memory.buffer, ptr, count * PARTICLE_RENDER_STRIDE);
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = i * PARTICLE_RENDER_STRIDE;
    out.push({
      pos: [buf[o], buf[o + 1], buf[o + 2]],
      vel: [buf[o + 3], buf[o + 4], buf[o + 5]],
      radius: buf[o + 6],
      aspect: buf[o + 7],
      rot: buf[o + 8],
      rgb: [buf[o + 9], buf[o + 10], buf[o + 11]],
      alpha: buf[o + 12],
      intensity: buf[o + 13],
      bp: buf[o + 14],
      frame: buf[o + 15],
      palV: buf[o + 16],
      pIdx: Math.round(buf[o + 17]),
      mirror: Math.round(buf[o + 18]),
      age: buf[o + 19],
    });
  }
  return out;
}

// 4. Guardian metal impact (AR/BR hard_metal_thick): counts, sparks, embers, smoke, HDR, reflection, lifespan
{
  ip.reset();
  const pMetal = "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thick";
  const hitPos = [1.5, -2.0, 14.0];
  const hitNorm = [0.0, 0.0, 1.0];
  const hitDir = [0.7071, 0.0, -0.7071]; // reflection should be [+0.7071, 0, +0.7071]
  const emitters = ip.spawn({
    path: pMetal,
    position: hitPos,
    normal: hitNorm,
    direction: hitDir,
    timestamp: 10.0,
    seed: 117,
  });
  assert.equal(emitters, 3, "hard_metal_thick has 3 emitters (smoke, sparks, embers)");

  // Halo 3 starting counts: smoke [2..4] + sparks [4..7] + embers [2..4] = [8..15]
  const liveAtSpawn = sim.sim_impact_particles_live_count();
  assert.ok(liveAtSpawn >= 8 && liveAtSpawn <= 15, `expected 8..15 metal particles, got ${liveAtSpawn}`);

  ip.update(10.0 + 1 / 30);
  const pts = readParticles();
  assert.ok(pts.length >= 8, `expected visible particles after 1 tick, got ${pts.length}`);

  const sparks = pts.filter((p) => manifest.particles[p.pIdx].path.includes("impact_spark_orange"));
  const embers = pts.filter((p) => manifest.particles[p.pIdx].path.includes("spark_ember"));
  const smokes = pts.filter((p) => manifest.particles[p.pIdx].path.includes("soft_smoke_small_impact_metal"));
  assert.ok(sparks.length >= 3, `expected orange sparks, got ${sparks.length}`);
  assert.ok(embers.length >= 2, `expected embers, got ${embers.length}`);
  assert.ok(smokes.length >= 2, `expected metal smoke, got ${smokes.length}`);

  // Sparks should travel along reflection (+X, +Z), have HDR orange intensity and stretched aspect
  for (const sp of sparks) {
    assert.ok(sp.vel[0] > 0 && sp.vel[2] > 0, `spark should follow reflection (+X,+Z), got ${sp.vel}`);
    assert.ok(sp.intensity >= 2.5, `spark HDR intensity expected >=2.5, got ${sp.intensity}`);
    assert.ok(sp.rgb[0] > sp.rgb[1] && sp.rgb[1] > sp.rgb[2], `spark should be warm orange, got ${sp.rgb}`);
    assert.ok(sp.aspect > 5.0, `spark streak aspect should exceed 5, got ${sp.aspect}`);
  }
  // Metal smoke rises along normal (+Z)
  for (const sm of smokes) {
    assert.ok(sm.vel[2] > 0, `smoke should rise along +Z normal, got ${sm.vel}`);
    assert.ok(sm.radius > 0.03, `smoke radius should be macroscopic, got ${sm.radius}`);
  }

  // Step through entire ember lifetime (up to 1.0s) and verify collider keeps particles >= plane Z and all expire
  let minZ = Infinity;
  for (let step = 2; step <= 45; step++) {
    ip.update(10.0 + step / 30);
    for (const p of readParticles()) {
      if (p.pos[2] < minZ) minZ = p.pos[2];
    }
  }
  assert.ok(minZ >= hitPos[2] - 0.15, `particles should stay above hit plane (minZ=${minZ}, plane=${hitPos[2]})`);
  assert.equal(sim.sim_impact_particles_live_count(), 0, "all metal impact particles should expire within 1.5s");
}

// 5. Valhalla stone & dirt + plasma impacts: verify authentic bursts, colors, and lifetimes
for (const tc of [
  {
    name: "valhalla_stone_bullet",
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
    pos: [80.0, -120.0, 2.5],
    normal: [0.0, 0.0, 1.0],
    dir: [0.5, 0.5, -0.7071],
    minLive: 8,
  },
  {
    name: "valhalla_dirt_bullet",
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_dirt",
    pos: [45.0, -60.0, 1.2],
    normal: [0.0, 0.0, 1.0],
    dir: [0.0, 0.7071, -0.7071],
    minLive: 8,
  },
  {
    name: "guardian_metal_plasma",
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_thick",
    pos: [-4.0, 3.0, 15.0],
    normal: [1.0, 0.0, 0.0],
    dir: [-0.8, 0.2, -0.5],
    minLive: 10,
  },
  {
    name: "valhalla_dirt_plasma",
    path: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\tough_terrain_dirt",
    pos: [30.0, -40.0, 0.8],
    normal: [0.0, 0.0, 1.0],
    dir: [0.3, -0.4, -0.85],
    minLive: 6,
  },
]) {
  ip.reset();
  const em = ip.spawn({
    path: tc.path,
    position: tc.pos,
    normal: tc.normal,
    direction: tc.dir,
    timestamp: 2.0,
    seed: 343,
  });
  assert.ok(em >= 2, `${tc.name}: expected >=2 emitters, got ${em}`);
  const live = sim.sim_impact_particles_live_count();
  assert.ok(live >= tc.minLive, `${tc.name}: expected >=${tc.minLive} particles, got ${live}`);

  // Step 3 frames and verify geometry generation from both 1P and 3P cameras
  const cameras = [
    [tc.pos[0] + 3.5, tc.pos[1] + 2.5, tc.pos[2] + 1.4],
    [tc.pos[0] - 8.0, tc.pos[1] - 6.0, tc.pos[2] + 4.5],
  ];
  for (const camPos of cameras) {
    const stats = ip.buildGeometry({ camPos, viewProj:camera(camPos), timeSec: 2.0 + 3 / 30 });
    assert.ok(stats.totalQuads >= 4, `${tc.name}: expected >=4 quads, got ${stats.totalQuads}`);
    for (const bucket of ip.buckets) {
      const FLOATS_PER_VERT = VERT;
      const FLOATS_PER_QUAD = FLOATS_PER_VERT * 4;
      for (let q = 0; q < bucket.count; q++) {
        const base = q * FLOATS_PER_QUAD;
        for (let k = 0; k < FLOATS_PER_QUAD; k++) {
          assert.ok(Number.isFinite(bucket.verts[base + k]), `${tc.name} non-finite vert`);
        }
        const dx = bucket.verts[base + 2 * FLOATS_PER_VERT] - bucket.verts[base];
        const dy = bucket.verts[base + 2 * FLOATS_PER_VERT + 1] - bucket.verts[base + 1];
        const dz = bucket.verts[base + 2 * FLOATS_PER_VERT + 2] - bucket.verts[base + 2];
        const diag = Math.hypot(dx, dy, dz);
        assert.ok(diag > 1e-4 && diag < 50, `${tc.name} bad quad diag=${diag}`);
      }
    }
  }

  // Expire all particles cleanly
  ip.update(2.0 + 8.0);
  assert.equal(sim.sim_impact_particles_live_count(), 0, `${tc.name} should expire cleanly`);
}

// 6. Verify determinism (same seed -> identical bytes; different seed -> varied burst)
{
  const runBurst = (seed) => {
    ip.reset();
    ip.spawn(
      "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_thick",
      [0, 0, 5],
      [0, 0, 1],
      [0.6, 0.2, -0.77],
      0.0,
      seed
    );
    ip.update(0.1);
    const count = sim.sim_impact_particles_render_count();
    const ptr = sim.sim_impact_particles_render_ptr();
    return Array.from(new Float32Array(sim.memory.buffer, ptr, count * PARTICLE_RENDER_STRIDE));
  };
  const a1 = runBurst(117);
  const a2 = runBurst(117);
  const b = runBurst(2552);
  assert.ok(a1.length > 0);
  assert.deepEqual(a1, a2, "identical seed must be bit-exact deterministic");
  assert.notDeepEqual(a1, b, "distinct seeds must vary burst");
}

// 7. The albedo on this model is just a white texel. Its silhouette must
// come from .particle_model, never from the dimensions of a sprite.
{
  const p = manifest.particles.findIndex(x=>x.path.endsWith("\\needler_shards"));
  assert.ok(p>=0);
  const def=manifest.particles[p], mesh=manifest.models[def.model];
  assert.ok(def.appearance_flags & 0x8000);
  assert.equal(def.billboard,8);
  assert.deepEqual(mesh.indices.map(x=>x.length/3),[6,14,6]);
  const variants = new Set();
  for(let seed=1;seed<=16;seed++){
    ip.reset();
    ip.spawn("objects\\weapons\\pistol\\needler\\fx\\detonation",[0,0,2],[0,0,1],[0,0,-1],0,seed);
    ip.update(0.04);
    const rows=readParticles().filter(q=>q.pIdx===p);
    const stats=ip.buildGeometry({camPos:[0,0,4],viewProj:camera([0,0,4])});
    const tris=ip.buckets.find(b=>b.vertexCount);
    assert.ok(rows.length);
    const copy=tris.triangles.slice(0,tris.vertexCount*VERT);
    let vertex=0;
    for(const row of rows) {
      const k=Math.floor(3*(row.frame-Math.floor(row.frame)));
      variants.add(k);
      for(const index of mesh.indices[k]){
        const [x,y,z]=mesh.vertices.slice(8*index,8*index+3);
        const distance=Math.hypot(...row.pos.map((v,i)=>copy[vertex*VERT+i]-v));
        assert.ok(Math.abs(distance-row.radius*Math.hypot(row.aspect*x,y,z))<1e-5);
        vertex++;
      }
    }
    assert.equal(stats.activeParticles,stats.totalQuads+rows.length);
    assert.equal(vertex/3,stats.modelTris);
    ip.buildGeometry({camPos:[5,-2,2],viewProj:camera([5,-2,2])});
    assert.deepEqual(tris.triangles.slice(0,tris.vertexCount*VERT),copy);
  }
  assert.equal(variants.size,3);
}

// 8. Attached hex glow uses the tag's 1 s delay and 3..25 WU fade.
// The frame holds the only parent reference. Removed equipment leaves no light.
{
  ip.reset();
  const shield=(age,d,count=1)=>{
    const frame=Float32Array.of(0,0,0,0,0,2,20-age,32,1,100);
    const viewProj=camera([d,0,0]);
    return ip.buildGeometry({camPos:[d,0,0],viewProj,equipment:{frame,offset:0,count,fovScale:1}});
  };
  assert.equal(shield(.9,9).modelTris,0);
  // Only the soft glow fades out close to the viewer. The grid and
  // refracting layer must remain visible, even when standing inside it.
  const inside=shield(4,2);
  assert.equal(inside.modelTris,640);
  assert.equal(inside.distortionTris,320);
  const shell=shield(4,5);
  assert.equal(shell.modelTris,960);
  assert.equal(shell.distortionTris,320);
  const bucket=ip.buckets.find(b=>b.vertexCount===1920);
  // A particular vertex can move into the grazing-angle fade. Test the
  // distance envelope across the entire second sphere.
  const glow=()=>Math.max(...Array.from({length:960},(_,i)=>bucket.triangles[(960+i)*VERT+14]));
  const nearAlpha=glow();
  assert.ok(nearAlpha>0 && nearAlpha<.05);
  const middle=shield(4,13);
  assert.equal(middle.modelTris,640);
  assert.equal(middle.distortionTris,0);
  assert.ok(Math.abs(glow()-nearAlpha*5)<1e-5);
  assert.equal(shield(4,26).modelTris,320);
  assert.equal(shield(4,55).modelTris,0);
  assert.equal(shield(4,13,0).modelTris,0);
}

// c_particle_system::frame_advance_all and particle_system_lod. Match
// the single observer's authored ranges and the same angular distance
// seen while scoped. The active effects use independent, local RNG.
{
  function snapshot(path,x,zoom=1,scale=1) {
    ip.reset();
    sim.sim_impact_particles_set_view(-x,0,0,zoom);
    ip.spawn({path,position:[0,0,0],normal:[0,0,1],direction:[0,0,-1],timestamp:0,seed:123,scale,scaleB:0});
    ip.update(.05);
    return readParticles();
  }
  const metal=priorityPaths[0];
  assert.equal(snapshot(metal,1).length,8);
  assert.equal(snapshot(metal,20).length,4);
  assert.equal(snapshot(metal,70).length,0);
  assert.deepEqual(snapshot(metal,40,.125),snapshot(metal,5));
  const giant=manifest.effects.find(p=>p.endsWith("\\human_explosion_huge"));
  assert.ok(snapshot(giant,120).length>0,"long range explosion layers survive");
  assert.ok(snapshot(giant,120).length<snapshot(giant,5).length);
  const small=manifest.effects.find(p=>p.endsWith("\\collision_default_tiny"));
  assert.ok(snapshot(small,3,1,1).length>0,"full scale collision");
  assert.equal(snapshot(small,3,1,0).length,0,"zero input reaches system effect scale A");
  ip.reset();
}

// All tags, including delayed effects and all our emitter directions, must
// produce finite simulation values and GPU attributes. A zero-length normal
// on a broadside hit must not inject NaNs into the next event on that map.
{
  assert.equal(manifest.render_emitters.length, manifest.counts.emitters);
  const used = new Set(), sprites = new Set();
  const camPos = [-4, 0, 1.1];
  let rendered = 0, animations = 0;
  for (const path of manifest.effects) {
    ip.reset();
    const n = ip.spawn({path, position:[0,0,0], normal:[0,0,1], direction:[1,0,0],
      timestamp:0, seed:553, scale:0.8125, scaleB:0});
    assert.ok(n >= 0, path);
    for (const tick of [0,1,4,11,20,31]) {
      const g = ip.buildGeometry({camPos,viewProj:camera(camPos),timeSec:tick/30});
      const count = sim.sim_impact_particles_render_count();
      const data = new Float32Array(sim.memory.buffer,sim.sim_impact_particles_render_ptr(),count*PARTICLE_RENDER_STRIDE);
      assert.ok(data.every(Number.isFinite), path+" simulation tick "+tick);
      for (let i=0;i<count;++i) {
        const o=i*PARTICLE_RENDER_STRIDE;
        used.add(data[o+23]);
        sprites.add(data[o+17]);
      }
      rendered += g.totalQuads;
      for (const b of ip.buckets) {
        for (const [mem,n] of [[b.verts,b.count*4],[b.triangles,b.vertexCount]]) {
          if (!n) continue;
          const active=mem.subarray(0,n*VERT);
          assert.ok(active.every(Number.isFinite),path+" vertices tick "+tick);
          for (let k=9;k<active.length;k+=VERT) {
            assert.ok(active[k]>=0 && active[k]<=1,path+" frame interpolation");
            if (active[k]>0 && manifest.particles[active[k+1]].frames.length>1) animations++;
          }
        }
      }
    }
  }
  assert.ok(animations>0,"animated sprite sequences");
  assert.ok(rendered>0);
  console.log("All effects", {rendered, liveEmitters:used.size, sprites:sprites.size, animations});
}

// 9. Verify unknown path fails gracefully without crashing
assert.equal(ip.spawn("fx\\does\\not\\exist", [0, 0, 0], [0, 0, 1], [0, 0, -1], 0, 1), -1);

console.log(
  `verify_impact_particles OK (${wasmPath}): ${manifest.effects.length} effects, ` +
    `${manifest.particles.length} particles, atlas ${pngW}x${pngH}, ` +
    `Guardian metal + Valhalla stone/dirt + plasma + determinism verified`
);
