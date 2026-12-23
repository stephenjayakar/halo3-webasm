import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ENV_GLSL } from "../web/src/environment.js";
import { inflateZlib, parseH3R1 } from "../web/src/packs.js";
import { samplePeriodic } from "../web/src/sky.js";
import {
  SURFACE_FS,
  SURFACE_UNIFORMS,
  decodeSurfaces,
  surfaceOffsets,
  uploadSurfaces,
} from "../web/src/surfaces.js";
import { TERRAIN_FS, decodeTerrain, uploadTerrain } from "../web/src/terrain.js";
import {
  WATER_CUBE_UNIT,
  WATER_FS,
  WATER_TEX_UNIT,
  WATER_UNIFORMS,
  createWater,
  decodeWater,
} from "../web/src/water.js";
import { WATER_SCENE_UNIFORMS, indexWaterDepth } from "../web/src/water_scene.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");

const MAPS = [
  ["construct", "construct"],
  ["epitaph", "salvation"],
  ["guardian", "guardian"],
  ["high_ground", "deadlock"],
  ["isolation", "isolation"],
  ["last_resort", "zanzibar"],
  ["narrows", "chill"],
  ["sandtrap", "shrine"],
  ["snowbound", "snowbound"],
  ["the_pit", "cyberdyne"],
  ["valhalla", "riverworld"],
];

const WET_MAPS = new Set(["high_ground", "last_resort", "valhalla"]);
const MAX_COMBINED_BYTES = 9 * 1024 * 1024;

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

function readBuf(name) {
  const b = fs.readFileSync(path.join(ASSETS, name));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function makeMockGl() {
  let nextTexId = 1;
  const created = new Set();
  const deleted = new Set();
  const uniformsSet = new Map();
  let activeUnit = 0;
  let mipmaps = 0;

  return {
    TEXTURE0: 0x84c0,
    TEXTURE3: 0x84c3,
    TEXTURE4: 0x84c4,
    TEXTURE9: 0x84c9,
    TEXTURE10: 0x84ca,
    TEXTURE_2D: 0x0de1,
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
    SRGB8_ALPHA8: 0x8c43,
    RGBA32F: 0x8814,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    createTexture() {
      const id = nextTexId++;
      created.add(id);
      return id;
    },
    deleteTexture(id) {
      deleted.add(id);
    },
    pixelStorei() {},
    activeTexture(u) {
      activeUnit = u - 0x84c0;
    },
    bindTexture() {},
    texImage3D(target, level, internalFmt, w, h, d, border, fmt, type, pixels) {
      assert.ok(w > 0 && h > 0 && d > 0, `Invalid 3D dims ${w}x${h}x${d}`);
      assert.equal(pixels.byteLength, w * h * d * 4);
    },
    texImage2D(target, level, internalFmt, w, h, border, fmt, type, pixels) {
      assert.ok(w > 0 && h > 0, `Invalid 2D dims ${w}x${h}`);
      const bpe = type === 0x1406 ? 16 : 4;
      assert.equal(pixels.byteLength, w * h * bpe);
    },
    texParameteri() {},
    generateMipmap() {
      mipmaps++;
    },
    uniform1i(loc, v) { uniformsSet.set(loc, v); },
    uniform1f(loc, v) { assert.ok(Number.isFinite(v)); uniformsSet.set(loc, v); },
    uniform2fv(loc, v) {
      for (const x of v) assert.ok(Number.isFinite(x));
      uniformsSet.set(loc, Array.from(v));
    },
    uniform4fv(loc, v) {
      assert.equal(v.length, 4);
      for (const x of v) assert.ok(Number.isFinite(x));
      uniformsSet.set(loc, Array.from(v));
    },
    uniform4iv(loc, v) {
      assert.equal(v.length, 4);
      uniformsSet.set(loc, Array.from(v));
    },
    _state() {
      return { created, deleted, uniformsSet, activeUnit, mipmaps };
    },
  };
}

// Verify composed GLSL shader fragments have balanced braces and matching uniforms
const composedFs = `${ENV_GLSL.bsp}\n${SURFACE_FS}\n${TERRAIN_FS}\n${WATER_FS}`;
let depth = 0;
for (const ch of composedFs) {
  if (ch === "{") depth++;
  else if (ch === "}") depth--;
  assert.ok(depth >= 0, "Unbalanced closing brace in composed BSP_FS");
}
assert.equal(depth, 0, "Unbalanced braces in composed BSP_FS");

const declaredWaterUniforms = new Set(
  [...WATER_FS.matchAll(/uniform\s+(?:highp\s+)?\w+\s+(\w+)\s*;/g)].map((m) => m[1])
);
assert.deepEqual(
  [...declaredWaterUniforms].sort(),
  [...WATER_UNIFORMS, ...WATER_SCENE_UNIFORMS].sort()
);

const waterLocs = Object.fromEntries(WATER_UNIFORMS.map((n) => [n, n]));
const surfLocs = Object.fromEntries(SURFACE_UNIFORMS.map((n) => [n, n]));
const terrLocs = { u_terrain: "u_terrain", u_terrainInfo: "u_terrainInfo" };

for (const [key, scenario] of MAPS) {
  const meta = JSON.parse(fs.readFileSync(path.join(ASSETS, `${key}_meta.json`), "utf8"));
  const h3r = await parseH3R1(readBuf(`${key}_render.bin`));

  // 1. Water
  const waterJsonPath = path.join(ASSETS, `${key}_water.json`);
  const waterMeta = JSON.parse(fs.readFileSync(waterJsonPath, "utf8"));
  assertAllFinite(waterMeta, `${key}_water.json`);
  assert.equal(waterMeta.schema_version, 1);
  assert.equal(waterMeta.format, "H3W1");
  assert.deepEqual(Object.keys(waterMeta.maps), [key]);
  const entry = waterMeta.maps[key];
  let waterBytes = fs.statSync(waterJsonPath).size;

  if (WET_MAPS.has(key)) {
    assert.equal(entry.present, true, `${key} should have water`);
    assert.equal(entry.textures.pack, `${key}_water.bin`);
    const wBinPath = path.join(ASSETS, `${key}_water.bin`);
    waterBytes += fs.statSync(wBinPath).size;
    const pack = decodeWater(await inflateZlib(readBuf(`${key}_water.bin`)));
    assert.equal(pack.texSize, 256);
    assert.equal(pack.texLayers, 5);
    assert.equal(pack.cubeSize, 32);
    assert.equal(pack.geometry.vertCount, entry.vertex_count);
    assert.equal(pack.geometry.triCount, entry.triangle_count);

    // Verify slope layer is zero-centered with relief
    const slopeOff = 3 * 256 * 256 * 4;
    let s0 = 0, s1 = 0, min0 = 255, max0 = 0, min1 = 255, max1 = 0;
    for (let i = 0; i < 256 * 256; i++) {
      const r = pack.texPixels[slopeOff + i * 4];
      const g = pack.texPixels[slopeOff + i * 4 + 1];
      s0 += r; s1 += g;
      if (r < min0) min0 = r; if (r > max0) max0 = r;
      if (g < min1) min1 = g; if (g > max1) max1 = g;
    }
    assert.ok(Math.abs(s0 / (256 * 256) - 127.5) < 4, `${key} slope R not zero-centered`);
    assert.ok(Math.abs(s1 / (256 * 256) - 127.5) < 4, `${key} slope G not zero-centered`);
    assert.ok(max0 - min0 > 40 && max1 - min1 > 40, `${key} slope lacks relief`);

    // Verify all 6 cubemap faces have non-zero data
    const faceStride = 32 * 32 * 4;
    for (let f = 0; f < 6; f++) {
      let peak = 0;
      for (let i = 0; i < 32 * 32; i++) {
        const p = f * faceStride + i * 4;
        peak = Math.max(peak, pack.cubePixels[p], pack.cubePixels[p + 1], pack.cubePixels[p + 2]);
      }
      assert.ok(peak > 20, `${key} cubemap face ${f} blank`);
    }

    // Verify BSP vertex depth matching against actual {level}_render.bin
    for (const alias of [key, scenario]) {
      const gl = makeMockGl();
      const water = createWater(gl, waterMeta, pack, alias);
      assert.equal(water.map, key);
      assert.equal(water.present, true);
      const depths = indexWaterDepth(water, h3r, meta);
      assert.deepEqual([...depths.keys()], entry.cluster_meshes);
      water.bind(gl, waterLocs, 1.5);
      const st = gl._state();
      assert.equal(st.activeUnit, 0);
      assert.equal(st.uniformsSet.size, WATER_UNIFORMS.length);
      assert.equal(st.uniformsSet.get("u_waterTex"), WATER_TEX_UNIT);
      assert.equal(st.uniformsSet.get("u_waterCube"), WATER_CUBE_UNIT);
      water.dispose();
      assert.equal(st.deleted.size, 2);
    }
  } else {
    assert.equal(entry.present, false, `${key} should be dry`);
    assert.deepEqual(entry.material_indices, []);
    for (const m of meta.materials) {
      assert.ok(!m.shader.endsWith(".shader_water"), `Unexpected water shader on dry map ${key}`);
    }
    for (const alias of [key, scenario]) {
      const gl = makeMockGl();
      const water = createWater(gl, waterMeta, null, alias);
      assert.equal(water.map, key);
      assert.equal(water.present, false);
      assert.equal(indexWaterDepth(water, h3r, meta), null);
      water.bind(gl, waterLocs, 1.0);
      const st = gl._state();
      assert.equal(st.activeUnit, 0);
      assert.deepEqual(st.uniformsSet.get("u_waterMats"), [-1, -1, -1, -1]);
      water.dispose();
      assert.equal(st.deleted.size, 2);
    }
  }

  // 2. Terrain
  const terrPath = path.join(ASSETS, `${key}_terrain.bin`);
  const terrBytes = fs.statSync(terrPath).size;
  const terrain = await decodeTerrain(readBuf(`${key}_terrain.bin`), meta.materials.length);
  assert.ok(terrain.params.every(Number.isFinite), `${key} non-finite terrain params`);
  if (key === "construct") {
    assert.equal(terrain.layers, 0);
  } else {
    assert.ok(terrain.layers >= 1, `${key} expected terrain layers`);
  }
  const tGl = makeMockGl();
  const bindTerrain = uploadTerrain(tGl, terrain);
  bindTerrain(terrLocs);
  assert.equal(tGl._state().activeUnit, 0);
  assert.equal(tGl._state().uniformsSet.get("u_terrainInfo"), 3);
  assert.equal(tGl._state().uniformsSet.get("u_terrain"), 4);
  assert.equal(tGl._state().mipmaps, terrain.layers > 0 ? 1 : 0);
  await assert.rejects(decodeTerrain(readBuf(`${key}_terrain.bin`), meta.materials.length + 1), /mismatch/);

  // 3. Surfaces
  const surfPath = path.join(ASSETS, `${key}_surfaces.bin`);
  const surfBytes = fs.statSync(surfPath).size;
  const surfaces = await decodeSurfaces(readBuf(`${key}_surfaces.bin`), meta.materials.length);
  assert.ok(surfaces.params.every(Number.isFinite), `${key} non-finite surface params`);
  let cutouts = 0, emissive = 0;
  for (let i = 0; i < meta.materials.length; i++) {
    const base = (i * surfaces.columns + 5) * 4;
    const test = surfaces.params[base];
    const blend = surfaces.params[base + 1];
    const gain = surfaces.params[base + 2];
    assert.ok([0, 1, 3, 4, 5].includes(blend), `${key} invalid blend ${blend}`);
    for (let slot = 0; slot < 5; slot++) {
      const o = (i * surfaces.columns + slot) * 4;
      const texIdx = surfaces.params[o + 2];
      const offIdx = surfaces.params[o + 3];
      assert.ok(texIdx >= -1 && texIdx < surfaces.textures.length);
      assert.ok(surfaces.offsets[offIdx]);
    }
    if (test) cutouts++;
    if (gain > 0) emissive++;
  }
  for (const [k, table] of Object.entries(surfaces.functions)) {
    assert.equal(table.length, 1024);
    assert.equal(samplePeriodic(table, 0, Number(k)), table[0] / 255);
  }
  const shifts = surfaceOffsets(surfaces.offsets, surfaces.functions, 1.25, new Float32Array(surfaces.offsets.length * 2));
  assert.ok(shifts.every(Number.isFinite));
  const sGl = makeMockGl();
  const sHandle = uploadSurfaces(sGl, surfaces);
  sHandle.bind(surfLocs, 1.25);
  assert.equal(sGl._state().activeUnit, 0);
  sHandle.dispose();
  assert.equal(sGl._state().deleted.size, 2);
  await assert.rejects(decodeSurfaces(readBuf(`${key}_surfaces.bin`), meta.materials.length + 1), /match/);

  // 4. Payload budget
  const combined = waterBytes + terrBytes + surfBytes;
  assert.ok(combined < MAX_COMBINED_BYTES, `${key} combined payload ${combined} exceeds 9MB`);
  console.log(
    `${key.padEnd(11)} water=${(waterBytes / 1024).toFixed(0).padStart(4)}KB ` +
    `terrain=${(terrBytes / 1024).toFixed(0).padStart(4)}KB(${String(terrain.layers).padStart(2)}L) ` +
    `surfaces=${(surfBytes / 1024).toFixed(0).padStart(4)}KB(${String(surfaces.textures.length).padStart(3)}T, ${cutouts}C, ${emissive}E) ` +
    `total=${(combined / (1024 * 1024)).toFixed(2)}MB`
  );
}

console.log("verify_map_materials: PASS (all 11 maps)");
