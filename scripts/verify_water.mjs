import { indexWaterDepth, WATER_SCENE_UNIFORMS } from "../web/src/water_scene.js";
import { inflateZlib, parseH3R1 } from "../web/src/packs.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  WATER_CUBE_UNIT,
  WATER_FS,
  WATER_TEX_UNIT,
  WATER_UNIFORMS,
  createWater,
  decodeWater,
} from "../web/src/water.js";
import { ENV_GLSL } from "../web/src/environment.js";
import { TERRAIN_FS } from "../web/src/terrain.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");

function assertAllFinite(value, label = "root") {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `Non-finite number at ${label}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertAllFinite(value[i], `${label}[${i}]`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertAllFinite(v, `${label}.${k}`);
  }
}

function makeMockGl() {
  let nextTexId = 1;
  const created = new Set();
  const deleted = new Set();
  const calls = [];
  const uniformsSet = new Map();
  let activeUnit = 0;

  return {
    TEXTURE0: 0x84c0,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_CUBE_MAP: 0x8513,
    TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    NEAREST: 0x2600,
    REPEAT: 0x2901,
    CLAMP_TO_EDGE: 0x812f,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    createTexture() {
      const id = nextTexId++;
      created.add(id);
      return id;
    },
    deleteTexture(id) {
      deleted.add(id);
    },
    pixelStorei(p, v) {
      calls.push(["pixelStorei", p, v]);
    },
    activeTexture(u) {
      activeUnit = u - 0x84c0;
      calls.push(["activeTexture", activeUnit]);
    },
    bindTexture(target, id) {
      calls.push(["bindTexture", activeUnit, target, id]);
    },
    texImage3D(target, level, internalFmt, w, h, d, border, fmt, type, pixels) {
      assert.equal(pixels.byteLength, w * h * d * 4);
      calls.push(["texImage3D", target, w, h, d]);
    },
    texImage2D(target, level, internalFmt, w, h, border, fmt, type, pixels) {
      assert.equal(pixels.byteLength, w * h * 4);
      calls.push(["texImage2D", target, w, h]);
    },
    texParameteri() {},
    generateMipmap(target) {
      calls.push(["generateMipmap", target]);
    },
    uniform1i(loc, v) { uniformsSet.set(loc, v); },
    uniform1f(loc, v) { assert.ok(Number.isFinite(v), `Non-finite uniform ${loc}`); uniformsSet.set(loc, v); },
    uniform3fv(loc, v) {
      assert.equal(v.length, 3);
      for (const x of v) assert.ok(Number.isFinite(x), `Non-finite vec3 ${loc}`);
      uniformsSet.set(loc, Array.from(v));
    },
    uniform4fv(loc, v) {
      assert.equal(v.length, 4);
      for (const x of v) assert.ok(Number.isFinite(x), `Non-finite vec4 ${loc}`);
      uniformsSet.set(loc, Array.from(v));
    },
    uniform4iv(loc, v) {
      assert.equal(v.length, 4);
      uniformsSet.set(loc, Array.from(v));
    },
    _state() {
      return { created, deleted, calls, uniformsSet, activeUnit };
    },
  };
}

// 1. Verify browser-free import and GLSL exports
assert.equal(typeof window, "undefined", "Verification must run browser-free in Node");
assert.equal(typeof WATER_FS, "string");
assert.ok(!WATER_FS.includes("#version"), "WATER_FS must not include #version");
assert.ok(WATER_FS.includes("bool isWater(int material)"), "Missing isWater signature");
assert.ok(
  WATER_FS.includes("vec4 shadeWater(vec3 pos, vec3 normal, vec3 V, vec2 uv)"),
  "Missing shadeWater signature"
);
assert.ok(WATER_TEX_UNIT >= 5 && WATER_CUBE_UNIT >= 5, "Water texture units must be >= 5");

const declaredUniforms = new Set(
  [...WATER_FS.matchAll(/uniform\s+(?:highp\s+)?\w+\s+(\w+)\s*;/g)].map((m) => m[1])
);
assert.deepEqual(
  [...declaredUniforms].sort(),
  [...WATER_UNIFORMS,...WATER_SCENE_UNIFORMS].sort(),
  "WATER_UNIFORMS must exactly match uniforms declared in WATER_FS"
);

// Check balanced braces when composed into BSP_FS
const composedFs = `${ENV_GLSL.bsp}\n${TERRAIN_FS}\n${WATER_FS}`;
let braceDepth = 0;
for (const ch of composedFs) {
  if (ch === "{") braceDepth++;
  else if (ch === "}") braceDepth--;
  assert.ok(braceDepth >= 0, "Unbalanced closing brace in composed BSP_FS");
}
assert.equal(braceDepth, 0, "Unbalanced braces in composed BSP_FS");

// 2. Load and validate water.json, water.bin, and map metadata
const waterMeta = JSON.parse(fs.readFileSync(path.join(ASSETS, "water.json"), "utf8"));
const waterBinBuf = fs.readFileSync(path.join(ASSETS, "water.bin"));
const valhallaMeta = JSON.parse(fs.readFileSync(path.join(ASSETS, "valhalla_meta.json"), "utf8"));
const guardianMeta = JSON.parse(fs.readFileSync(path.join(ASSETS, "guardian_meta.json"), "utf8"));

assertAllFinite(waterMeta, "water.json");
assert.equal(waterMeta.schema_version, 1);
assert.equal(waterMeta.format, "H3W1");
assert.equal(waterMeta.maps.guardian.present, false);
assert.deepEqual(waterMeta.maps.guardian.material_indices, []);

const val = waterMeta.maps.valhalla;
assert.equal(val.present, true);
assert.ok(val.material_indices.length > 0, "Valhalla must map at least one water material");
for (const idx of val.material_indices) {
  const mat = valhallaMeta.materials[idx];
  assert.ok(mat, `Material ${idx} missing in valhalla_meta.json`);
  assert.ok(mat.shader.endsWith(".shader_water"), `Material ${idx} is not .shader_water: ${mat.shader}`);
  assert.equal(mat.water, true, `Material ${idx} must have water=true`);
}
for (const mat of guardianMeta.materials) {
  assert.ok(!mat.shader.endsWith(".shader_water"), "Unexpected .shader_water on Guardian");
}

// 3. Verify browser inflate matches Node zlib byte-for-byte, and verify decoded pack bounds
const nodeInflated = zlib.inflateSync(waterBinBuf);
const pack = decodeWater(await inflateZlib(waterBinBuf));
const packFromRaw = decodeWater(nodeInflated);
assert.equal(pack.texSize, 256);
assert.equal(pack.texLayers, 5);
assert.equal(pack.cubeSize, 32);
assert.equal(pack.texPixels.byteLength, 5 * 256 * 256 * 4);
assert.equal(pack.cubePixels.byteLength, 6 * 32 * 32 * 4);
assert.equal(
  Buffer.compare(Buffer.from(pack.texPixels), Buffer.from(packFromRaw.texPixels)),
  0,
  "Browser inflate texPixels must match Node zlib byte-for-byte"
);
assert.equal(
  Buffer.compare(Buffer.from(pack.cubePixels), Buffer.from(packFromRaw.cubePixels)),
  0,
  "Browser inflate cubePixels must match Node zlib byte-for-byte"
);
assert.ok(waterBinBuf.byteLength < nodeInflated.byteLength * 0.4, "Expected >2.5x compression on water.bin");

// 4. Verify compressed geometry bounds match metadata
const g = pack.geometry;
assert.equal(g.vertCount, val.vertex_count);
assert.equal(g.triCount, val.triangle_count);
assert.equal(g.indices.length, g.triCount * 3);
for (let i = 0; i < g.indices.length; i++) {
  assert.ok(g.indices[i] < g.vertCount, `Index out of range at ${i}: ${g.indices[i]}`);
}
const pMin = [Infinity, Infinity, Infinity];
const pMax = [-Infinity, -Infinity, -Infinity];
const uvMin = [Infinity, Infinity];
const uvMax = [-Infinity, -Infinity];
let dMin = Infinity, dMax = -Infinity, sMin = Infinity, sMax = -Infinity;
for (let i = 0; i < g.vertCount; i++) {
  for (let k = 0; k < 3; k++) {
    const v = g.positions[i * 3 + k];
    assert.ok(Number.isFinite(v));
    if (v < pMin[k]) pMin[k] = v;
    if (v > pMax[k]) pMax[k] = v;
  }
  for (let k = 0; k < 2; k++) {
    const v = g.uvs[i * 2 + k];
    assert.ok(Number.isFinite(v));
    if (v < uvMin[k]) uvMin[k] = v;
    if (v > uvMax[k]) uvMax[k] = v;
  }
  const d = g.depths[i];
  const spd = Math.hypot(g.velocities[i * 2], g.velocities[i * 2 + 1]);
  assert.ok(Number.isFinite(d) && Number.isFinite(spd));
  if (d < dMin) dMin = d;
  if (d > dMax) dMax = d;
  if (spd < sMin) sMin = spd;
  if (spd > sMax) sMax = spd;
}
for (let k = 0; k < 3; k++) {
  assert.ok(Math.abs(pMin[k] - val.world_bounds.min[k]) < 0.01, `world_bounds.min[${k}] mismatch`);
  assert.ok(Math.abs(pMax[k] - val.world_bounds.max[k]) < 0.01, `world_bounds.max[${k}] mismatch`);
}
for (let k = 0; k < 2; k++) {
  assert.ok(Math.abs(uvMin[k] - val.uv_bounds.min[k]) < 0.01, `uv_bounds.min[${k}] mismatch`);
  assert.ok(Math.abs(uvMax[k] - val.uv_bounds.max[k]) < 0.01, `uv_bounds.max[${k}] mismatch`);
}
assert.ok(Math.abs(dMin - val.depth_range[0]) < 0.01 && Math.abs(dMax - val.depth_range[1]) < 0.01);
assert.ok(Math.abs(sMin - val.flow_speed_range[0]) < 0.02 && Math.abs(sMax - val.flow_speed_range[1]) < 0.02);

// 5. Verify compressed texture layer statistics
const layerStride = pack.texSize * pack.texSize * 4;
const layerStats = (layerIdx) => {
  const off = layerIdx * layerStride;
  const min = [255, 255, 255, 255];
  const max = [0, 0, 0, 0];
  const sum = [0, 0, 0, 0];
  const n = pack.texSize * pack.texSize;
  for (let i = 0; i < n; i++) {
    const p = off + i * 4;
    for (let c = 0; c < 4; c++) {
      const v = pack.texPixels[p + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
      sum[c] += v;
    }
  }
  return { min, max, mean: sum.map((s) => s / n) };
};

const stWc = layerStats(0);
const stGs = layerStats(1);
const stFm = layerStats(2);
const stSl = layerStats(3);
const stFd = layerStats(4);
assert.ok(stWc.max[1] > 30 && stWc.max[2] > 30, "Watercolor layer unexpectedly blank");
assert.ok(stGs.max[0] > 100 && stGs.max[1] === 255 && stGs.max[2] > 200, "Global shape channels out of range");
assert.ok(stFm.max[0] > 150 && stFm.max[3] > 200, "Foam layer unexpectedly blank");
assert.ok(Math.abs(stSl.mean[0] - 127.5) < 4 && Math.abs(stSl.mean[1] - 127.5) < 4, "Slope map not zero-centered");
assert.ok(stSl.max[0] - stSl.min[0] > 40 && stSl.max[1] - stSl.min[1] > 40, "Slope map lacks relief");
assert.ok(stFd.max[0] > 200 && stFd.max[2] > 180, "BSP depth/flow field unexpectedly flat");

// Independent channel filtering must preserve color at zero alpha and
// brightness data on cube faces. A premultiplied resize failed both tests.
assert(stWc.mean[1] > 29 && stWc.mean[1] < 33);
assert(stWc.mean[3] > 2 && stWc.mean[3] < 7);
const gains = pack.cubePixels.filter((_, i) => i%4===3);
assert(gains.some(a=>a>16) && gains.filter(a=>a<10).length>gains.length*.9);
const render = fs.readFileSync(path.join(ASSETS,"valhalla_render.bin"));
const h3r=await parseH3R1(render.buffer.slice(render.byteOffset,render.byteOffset+render.byteLength));
const input={present:true,materialIndices:val.material_indices,pack};
const layers=indexWaterDepth(input,h3r,valhallaMeta);
assert.deepEqual([...layers.keys()],val.cluster_meshes);
assert.equal(indexWaterDepth({present:false},h3r,guardianMeta),null);
const first=g.indices[0]*3, keep=g.positions[first];
g.positions[first]+=1;
assert.throws(()=>indexWaterDepth(input,h3r,valhallaMeta),/mismatch/);
g.positions[first]=keep;

let cubeNonZeroFaces = 0;
const faceStride = pack.cubeSize * pack.cubeSize * 4;
for (let f = 0; f < 6; f++) {
  let maxRgb = 0;
  for (let i = 0; i < pack.cubeSize * pack.cubeSize; i++) {
    const p = f * faceStride + i * 4;
    maxRgb = Math.max(maxRgb, pack.cubePixels[p], pack.cubePixels[p + 1], pack.cubePixels[p + 2]);
  }
  if (maxRgb > 20) cubeNonZeroFaces++;
}
assert.equal(cubeNonZeroFaces, 6, "All 6 cubemap faces must contain non-zero reflection data");

// 6. Verify createWater lifecycle (valhalla, riverworld alias, guardian) with mock GL
const locMap = Object.fromEntries(WATER_UNIFORMS.map((name) => [name, name]));
for (const mapName of ["valhalla", "riverworld"]) {
  const gl = makeMockGl();
  const water = createWater(gl, waterMeta, pack, mapName);
  assert.equal(water.map, "valhalla");
  assert.equal(water.present, true);
  assert.deepEqual(water.materialIndices, [19]);
  water.bind(gl, locMap, 2.5);
  const st = gl._state();
  assert.equal(st.activeUnit, 0, "bind() must restore TEXTURE0");
  assert.equal(st.uniformsSet.size, WATER_UNIFORMS.length, "All WATER_UNIFORMS must be bound");
  assert.equal(st.uniformsSet.get("u_waterTex"), WATER_TEX_UNIT);
  assert.equal(st.uniformsSet.get("u_waterCube"), WATER_CUBE_UNIT);
  assert.deepEqual(st.uniformsSet.get("u_waterMats"), [19, -1, -1, -1]);
  assert.equal(st.uniformsSet.get("u_waterTime"), 2.5);
  assert.equal(st.uniformsSet.get("u_waterOptics")[1],val.params.reflection_coefficient);
  assert.equal(st.uniformsSet.get("u_waterRefraction")[1],val.params.refraction_extinct_distance);
  water.dispose();
  water.dispose();
  assert.equal(st.deleted.size, 2, "dispose() must delete both GPU textures");
}

{
  const gl = makeMockGl();
  const water = createWater(gl, waterMeta, null, "guardian");
  assert.equal(water.map, "guardian");
  assert.equal(water.present, false);
  assert.deepEqual(water.materialIndices, []);
  water.bind(gl, locMap, 1.0);
  const st = gl._state();
  assert.equal(st.activeUnit, 0);
  assert.deepEqual(st.uniformsSet.get("u_waterMats"), [-1, -1, -1, -1]);
  assert.equal(st.uniformsSet.get("u_waterTex"), WATER_TEX_UNIT);
  assert.equal(st.uniformsSet.get("u_waterCube"), WATER_CUBE_UNIT);
  water.dispose();
  assert.equal(st.deleted.size, 2);
}

console.log(
  `verify_water: PASS (valhalla mat=${val.material_indices.join(",")} surfaces=${val.surface_count} ` +
  `tris=${g.triCount} verts=${g.vertCount} bin=${waterBinBuf.byteLength}B raw=${nodeInflated.byteLength}B ` +
  `units=${WATER_TEX_UNIT}/${WATER_CUBE_UNIT} uniforms=${WATER_UNIFORMS.length})`
);
