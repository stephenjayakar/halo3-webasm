import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ENV_GLSL,
  ENV_UNIFORM_NAMES,
  bindEnvironmentUniforms,
  createEnvironment,
  evaluateAtmosphereScattering,
  evaluateBspSrgb,
  evaluateModelSrgb,
  evaluateSkySrgb,
} from "../web/src/environment.js";
import { SkyLayers, decodeSky } from "../web/src/sky.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(__dirname, "../web/assets");

const BASE_MAPS = [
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

const MAX_SKY_BYTES = 5 * 1024 * 1024;

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function assertAllFinite(val, path = "root") {
  if (val === null || typeof val === "string" || typeof val === "boolean") return;
  if (typeof val === "number") {
    assert.ok(Number.isFinite(val), `Non-finite number at ${path}: ${val}`);
    return;
  }
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    for (let i = 0; i < val.length; i++) assertAllFinite(val[i], `${path}[${i}]`);
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) assertAllFinite(v, `${path}.${k}`);
    return;
  }
  assert.fail(`Unexpected value type at ${path}: ${typeof val}`);
}

function createMockGl() {
  let nextId = 1;
  const textures = new Set();
  const buffers = new Set();
  const vaos = new Set();
  const programs = new Set();
  let blendEnabled = false;
  let depthMask = true;
  let activeTex = 0;
  let clearedMask = 0;
  let drawCalls = 0;
  let drawnTris = 0;
  const boundUniforms = new Map();

  const gl = {
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    UNSIGNED_INT: 0x1405,
    FLOAT: 0x1406,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    LINEAR: 0x2601,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    TRIANGLES: 0x0004,
    BLEND: 0x0be2,
    ZERO: 0,
    ONE: 1,
    SRC_COLOR: 0x0300,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    DST_COLOR: 0x0306,
    DEPTH_BUFFER_BIT: 0x0100,

    createTexture() {
      const t = { id: nextId++, kind: "tex" };
      textures.add(t);
      return t;
    },
    deleteTexture(t) {
      assert.ok(textures.delete(t), "Deleting unknown texture");
    },
    activeTexture(unit) {
      activeTex = unit - gl.TEXTURE0;
      assert.ok(activeTex >= 0 && activeTex < 16, `Invalid texture unit ${activeTex}`);
    },
    bindTexture(target, tex) {
      assert.equal(target, gl.TEXTURE_2D);
      assert.ok(textures.has(tex), "Binding unknown texture");
    },
    texImage2D(target, level, internal, w, h, border, fmt, type, pixels) {
      assert.equal(target, gl.TEXTURE_2D);
      assert.equal(level, 0);
      assert.equal(border, 0);
      assert.ok(w > 0 && h > 0);
      assert.equal(pixels.byteLength, w * h * 4);
    },
    texParameteri() {},
    generateMipmap(target) {
      assert.equal(target, gl.TEXTURE_2D);
    },
    createVertexArray() {
      const v = { id: nextId++, kind: "vao" };
      vaos.add(v);
      return v;
    },
    deleteVertexArray(v) {
      assert.ok(vaos.delete(v), "Deleting unknown VAO");
    },
    bindVertexArray(v) {
      if (v !== null) assert.ok(vaos.has(v), "Binding unknown VAO");
    },
    createBuffer() {
      const b = { id: nextId++, kind: "buf" };
      buffers.add(b);
      return b;
    },
    deleteBuffer(b) {
      assert.ok(buffers.delete(b), "Deleting unknown buffer");
    },
    bindBuffer() {},
    bufferData(target, data) {
      assert.ok(ArrayBuffer.isView(data) && data.byteLength > 0);
      assertAllFinite(data, `bufferData(${target})`);
    },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    useProgram(p) {
      if (p !== null) assert.ok(programs.has(p), "Using unknown program");
    },
    deleteProgram(p) {
      assert.ok(programs.delete(p), "Deleting unknown program");
    },
    uniform1f(loc, v) {
      if (!loc) return;
      assert.ok(Number.isFinite(v), `Non-finite 1f ${loc.name}`);
      boundUniforms.set(loc.name, ["1f", v]);
    },
    uniform2fv(loc, v) {
      if (!loc) return;
      assert.equal(v.length, 2);
      assertAllFinite(v, loc.name);
      boundUniforms.set(loc.name, ["2fv", v.length]);
    },
    uniform3fv(loc, v) {
      if (!loc) return;
      assert.equal(v.length, 3);
      assertAllFinite(v, loc.name);
      boundUniforms.set(loc.name, ["3fv", v.length]);
    },
    uniform4fv(loc, v) {
      if (!loc) return;
      assert.ok(v.length === 4 || v.length === 28, `Unexpected 4fv length ${v.length} for ${loc.name}`);
      assertAllFinite(v, loc.name);
      boundUniforms.set(loc.name, ["4fv", v.length]);
    },
    uniform1iv(loc, v) {
      if (!loc) return;
      assert.equal(v.length, 7, `Expected 7-slot 1iv for ${loc.name}, got ${v.length}`);
      assertAllFinite(v, loc.name);
      boundUniforms.set(loc.name, ["1iv", v.length]);
    },
    uniform3i(loc, a, b, c) {
      if (!loc) return;
      assertAllFinite([a, b, c], loc.name);
      boundUniforms.set(loc.name, ["3i", [a, b, c]]);
    },
    uniformMatrix4fv(loc, transpose, v) {
      if (!loc) return;
      assert.equal(transpose, false);
      assert.equal(v.length, 16);
      assertAllFinite(v, loc.name);
      boundUniforms.set(loc.name, ["mat4", 16]);
    },
    enable(cap) {
      if (cap === gl.BLEND) blendEnabled = true;
    },
    disable(cap) {
      if (cap === gl.BLEND) blendEnabled = false;
    },
    depthMask(flag) {
      depthMask = Boolean(flag);
    },
    blendFunc(src, dst) {
      assert.ok(typeof src === "number" && typeof dst === "number");
    },
    drawElements(mode, count, type, offset) {
      assert.equal(mode, gl.TRIANGLES);
      assert.equal(type, gl.UNSIGNED_INT);
      assert.ok(count > 0 && count % 3 === 0);
      assert.ok(offset >= 0 && offset % 4 === 0);
      drawCalls++;
      drawnTris += count / 3;
    },
    clear(mask) {
      clearedMask = mask;
    },
  };

  function mockLink(_gl, vs, fs, uniformNames) {
    assert.ok(vs.startsWith("#version 300 es") && fs.startsWith("#version 300 es"));
    for (const name of uniformNames) {
      const base = name.replace(/\[0\]$/, "");
      assert.ok(
        vs.includes(base) || fs.includes(base),
        `Uniform ${name} not found in sky shader source`
      );
    }
    const p = { id: nextId++, kind: "prog" };
    programs.add(p);
    const u = Object.fromEntries(uniformNames.map((n) => [n, { name: n }]));
    return { p, u };
  }

  return {
    gl,
    mockLink,
    state: () => ({
      textures: textures.size,
      buffers: buffers.size,
      vaos: vaos.size,
      programs: programs.size,
      blendEnabled,
      depthMask,
      activeTex,
      clearedMask,
      drawCalls,
      drawnTris,
      boundUniforms,
    }),
  };
}

// 1. Verify global environment.json still contains ONLY guardian & valhalla (for tests only).
const globalEnv = JSON.parse(readFileSync(resolve(assetsDir, "environment.json"), "utf8"));
assert.deepEqual(Object.keys(globalEnv.maps).sort(), ["guardian", "valhalla"]);
const outerKeys = Object.keys(globalEnv).sort();

const viewMat = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

const summary = [];

for (const [key, alias] of BASE_MAPS) {
  // 2. Verify individual {level}_environment.json shape & content.
  const perEnvPath = resolve(assetsDir, `${key}_environment.json`);
  const perEnv = JSON.parse(readFileSync(perEnvPath, "utf8"));
  assert.deepEqual(Object.keys(perEnv).sort(), outerKeys, `${key} outer keys mismatch`);
  assert.deepEqual(Object.keys(perEnv.maps), [key], `${key}_environment.json must contain only ${key}`);
  assertAllFinite(perEnv, `${key}_environment`);

  const env = createEnvironment(perEnv, key);
  const envAlias = createEnvironment(perEnv, alias);
  assert.equal(env.map, key);
  assert.equal(envAlias.map, key);

  // Exercise CPU reference shaders across representative view directions.
  const dirs = [
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [...env.uniforms.sunDir],
  ];
  for (const d of dirs) {
    const skyRgb = evaluateSkySrgb(env, d);
    const atm = evaluateAtmosphereScattering(env, [d[0] * 80, d[1] * 80, 10 + d[2] * 80], [0, 0, 10]);
    const bspRgb = evaluateBspSrgb(env, [0.45, 0.45, 0.45], [0, 0, 1], [-d[0], -d[1], -d[2]], [50, 0, 10], [0, 0, 10]);
    const modRgb = evaluateModelSrgb(env, [0.45, 0.45, 0.45], [0, 0, 1], [-d[0], -d[1], -d[2]], [50, 0, 10], [0, 0, 10]);
    assertAllFinite([skyRgb, atm, bspRgb, modRgb], `${key}.eval`);
    for (const rgb of [skyRgb, bspRgb, modRgb]) {
      for (let c = 0; c < 3; c++) assert.ok(rgb[c] >= 0 && rgb[c] <= 1);
    }
  }

  // Verify mock WebGL uniform binding for all 3 environment passes.
  for (const pass of ["sky", "bsp", "model"]) {
    const { gl } = createMockGl();
    const locMap = Object.fromEntries(ENV_UNIFORM_NAMES[pass].map((n) => [n, { name: n }]));
    bindEnvironmentUniforms(gl, pass, locMap, env);
    assert.ok(ENV_GLSL[pass].length > 100);
  }

  // 3. Verify sky binary decoding, compressed budget, and mock WebGL2 SkyLayers draw & dispose.
  const skyBinPath = resolve(assetsDir, `${key}_sky.bin`);
  const skyMeshPath = resolve(assetsDir, `${key}_sky_render.bin`);
  const skySize = statSync(skyBinPath).size;
  const meshSize = statSync(skyMeshPath).size;
  const totalSkyBytes = skySize + meshSize;
  assert.ok(
    totalSkyBytes < MAX_SKY_BYTES,
    `${key} sky compressed size ${totalSkyBytes} exceeds 5MB budget`
  );

  const sky = await decodeSky(
    toArrayBuffer(readFileSync(skyBinPath)),
    toArrayBuffer(readFileSync(skyMeshPath))
  );
  assert.ok(sky.triangles > 0 && sky.meshes.length > 0 && sky.layers.length > 0);
  assert.ok(sky.extent > 10);

  const mock = createMockGl();
  const layers = new SkyLayers(mock.gl, sky, env, mock.mockLink);
  for (const t of [0, 1.375, 123.456]) {
    const batches = layers.draw(viewMat, 0.7592, 16 / 9, [0, 0, 10], t);
    assert.ok(batches > 0);
    const st = mock.state();
    assert.equal(st.blendEnabled, false, `${key} blend state leaked`);
    assert.equal(st.depthMask, true, `${key} depthMask leaked`);
    assert.equal(st.activeTex, 0, `${key} activeTexture leaked`);
    assert.equal(st.clearedMask, mock.gl.DEPTH_BUFFER_BIT, `${key} depth buffer not cleared`);
  }
  assert.equal(mock.state().drawnTris, sky.triangles * 3, `${key} drawn triangle count mismatch`);
  layers.dispose();
  const after = mock.state();
  assert.equal(after.textures, 0);
  assert.equal(after.buffers, 0);
  assert.equal(after.vaos, 0);
  assert.equal(after.programs, 0);

  summary.push({
    map: key,
    tris: sky.triangles,
    layers: sky.layers.length,
    skyKB: +(totalSkyBytes / 1024).toFixed(1),
    ev: perEnv.maps[key].exposure.ev_stops_h3,
    water: env.waterPresent,
    missingSky: sky.missing.length,
  });
}

console.log("verify_sky_environment_all_maps OK (11/11 maps):");
console.table(summary);
