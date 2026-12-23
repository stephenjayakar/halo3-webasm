// Original Halo 3 environment impact decals:
//   - All projection, selection, overlap, lifetime, RNG, triangle clipping, angle culling,
//     fading, decal function evaluation, and geometry generation execute in the compiled
//     Halo 3 C++ @source routines (crates/h3-sim/native/impact_decals.cpp.in) via the
//     WASM `sim_impact_decal_*` exports in crates/h3-sim/src/impact_decals.rs.
//   - This module is strictly the browser adapter: H3ID pack decoding, H3R1 BSP spatial
//     indexing, WASM ABI marshaling, and WebGL2 shading (decal_fx.hlsl_include /
//     blend_fx.hlsl_include, preserving dual-target HDR SCENE_STORAGE conventions).

import { inflateZlib } from "./packs.js";
import { DARK_COLOR_MULTIPLIER } from "./postprocess.js";

const MAX_RUNTIME_SYSTEMS = 256;
const MAX_RUNTIME_DECALS = 256;
const MAX_VERTS_PER_DRAW = 32768;
const FLOATS_PER_VERT = 16; // pos(3), tileUv(2), spriteUv(2), normal(3), tangent(3), binormal(3)

const REQUIRED_SIM_EXPORTS = [
  "sim_impact_decal_in_f32_ptr",
  "sim_impact_decal_in_i32_ptr",
  "sim_impact_decal_out_f32_ptr",
  "sim_impact_decal_seed_set",
  "sim_impact_decal_seed_get",
  "sim_impact_decal_should_skip",
  "sim_impact_decal_sample_delay",
  "sim_impact_decal_resolve_direction",
  "sim_impact_decal_check_overlap",
  "sim_impact_decal_build_system_projection",
  "sim_impact_decal_set_projection",
  "sim_impact_decal_sample_layer",
  "sim_impact_decal_clip_triangles",
  "sim_impact_decal_build_floating_quad",
  "sim_impact_decal_step_age",
  "sim_impact_decal_eval_fade",
  "sim_impact_decal_eval_scalar_fn",
  "sim_impact_decal_eval_color_fn",
  "sim_impact_decal_segment_hits_tile",
];

let defaultSimBridge = null;

function validateSimBridge(wasmExports) {
  if (!wasmExports || !wasmExports.memory) {
    throw new Error("ImpactDecals: invalid WASM simBridge (missing memory)");
  }
  for (const name of REQUIRED_SIM_EXPORTS) {
    if (typeof wasmExports[name] !== "function") {
      throw new Error(`ImpactDecals: WASM simBridge missing required export ${name}`);
    }
  }
  return wasmExports;
}

function resolveSimBridge(simBridge) {
  const sim = simBridge || defaultSimBridge;
  if (!sim) {
    throw new Error(
      "ImpactDecals: WASM simBridge not attached; call setSimBridge(wasmExports) first"
    );
  }
  return sim;
}

function packFunctionInputs(sim, fn) {
  const parts = fn.parts || [];
  const partCount = parts.length;
  const colors = fn.colors || null;
  const colorCount = colors ? colors.length : 0;
  if (partCount > 0) {
    const pTypes = sim.sim_impact_decal_in_i32_ptr(partCount);
    const i32 = new Int32Array(sim.memory.buffer, pTypes, partCount);
    for (let i = 0; i < partCount; i++) i32[i] = parts[i].type | 0;
  }
  const f32Count = partCount * 5 + colorCount * 3;
  if (f32Count > 0) {
    const pData = sim.sim_impact_decal_in_f32_ptr(f32Count);
    const f32 = new Float32Array(sim.memory.buffer, pData, f32Count);
    for (let i = 0; i < partCount; i++) {
      f32[i] = parts[i].domain_max;
      const cOff = partCount + i * 4;
      if (parts[i].type === 4) {
        f32[cOff] = parts[i].slope;
        f32[cOff + 1] = parts[i].offset;
        f32[cOff + 2] = 0;
        f32[cOff + 3] = 0;
      } else if (parts[i].type === 7 && parts[i].coeff) {
        f32[cOff] = parts[i].coeff[0];
        f32[cOff + 1] = parts[i].coeff[1];
        f32[cOff + 2] = parts[i].coeff[2];
        f32[cOff + 3] = parts[i].coeff[3];
      } else {
        f32[cOff] = 0;
        f32[cOff + 1] = 0;
        f32[cOff + 2] = 0;
        f32[cOff + 3] = 0;
      }
    }
    if (colorCount > 0) {
      const colOff = partCount * 5;
      for (let i = 0; i < colorCount; i++) {
        f32[colOff + i * 3] = colors[i][0];
        f32[colOff + i * 3 + 1] = colors[i][1];
        f32[colOff + i * 3 + 2] = colors[i][2];
      }
    }
  }
  return { partCount, colorCount };
}

// ---- Thin WASM ABI wrappers preserving all external API exports ----

export function resolveImpactDirection(locationId, partFlags, normal, direction = null, simBridge = null) {
  const sim = resolveSimBridge(simBridge);
  const hasDir = direction ? 1 : 0;
  sim.sim_impact_decal_resolve_direction(
    locationId | 0,
    partFlags >>> 0,
    normal[0], normal[1], normal[2],
    hasDir,
    hasDir ? direction[0] : 0,
    hasDir ? direction[1] : 0,
    hasDir ? direction[2] : 0
  );
  const pOut = sim.sim_impact_decal_out_f32_ptr();
  const out = new Float32Array(sim.memory.buffer, pOut, 3);
  return [out[0], out[1], out[2]];
}

export function buildSystemProjection(defFlags, point, forward, upOpt, seedState, simBridge = null) {
  const sim = resolveSimBridge(simBridge);
  if (seedState && typeof seedState.seed === "number") {
    sim.sim_impact_decal_seed_set(seedState.seed >>> 0);
  }
  const hasUp = upOpt ? 1 : 0;
  const sysFlags = sim.sim_impact_decal_build_system_projection(
    defFlags >>> 0,
    point[0], point[1], point[2],
    forward[0], forward[1], forward[2],
    hasUp,
    hasUp ? upOpt[0] : 0,
    hasUp ? upOpt[1] : 0,
    hasUp ? upOpt[2] : 0
  ) >>> 0;
  if (seedState) {
    seedState.seed = sim.sim_impact_decal_seed_get() >>> 0;
  }
  const pOut = sim.sim_impact_decal_out_f32_ptr();
  const out = new Float32Array(sim.memory.buffer, pOut, 14);
  return {
    matrix: {
      scale: out[0],
      fwd: [out[1], out[2], out[3]],
      left: [out[4], out[5], out[6]],
      up: [out[7], out[8], out[9]],
      pos: [out[10], out[11], out[12]],
    },
    flags: sysFlags,
    rotation: out[13],
  };
}

export function evaluateDecalFunction(fn, input, simBridge = null) {
  if (!fn) return 0;
  const sim = resolveSimBridge(simBridge);
  const { partCount, colorCount } = packFunctionInputs(sim, fn);
  if (fn.colors) {
    sim.sim_impact_decal_eval_color_fn(
      fn.type | 0,
      input,
      partCount,
      fn.clamp ? 1 : 0,
      colorCount
    );
    const pOut = sim.sim_impact_decal_out_f32_ptr();
    const out = new Float32Array(sim.memory.buffer, pOut, 3);
    return [out[0], out[1], out[2]];
  }
  const range = fn.range || [0, 1];
  return sim.sim_impact_decal_eval_scalar_fn(
    fn.type | 0,
    input,
    partCount,
    fn.clamp ? 1 : 0,
    fn.constant ? 1 : 0,
    range[0],
    range[1]
  );
}

export function evaluateDecalFade(age, lifespan, fadeTime, nearDist, farDist, center, camPos = null, simBridge = null) {
  const sim = resolveSimBridge(simBridge);
  const hasCam = camPos ? 1 : 0;
  return sim.sim_impact_decal_eval_fade(
    age,
    lifespan,
    fadeTime,
    nearDist,
    farDist,
    center[0], center[1], center[2],
    hasCam,
    hasCam ? camPos[0] : 0,
    hasCam ? camPos[1] : 0,
    hasCam ? camPos[2] : 0
  );
}

// ---- H3ID binary pack decoder ----

export async function decodeImpactDecals(compressedBuffer) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  const magic = String.fromCharCode(
    dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)
  );
  if (magic !== "H3ID") throw new Error(`Invalid H3ID magic: ${magic}`);
  const headerLen = dv.getUint32(4, true);
  const manifest = JSON.parse(
    new TextDecoder().decode(new Uint8Array(raw, 8, headerLen))
  );
  const tileSize = manifest.tile_size;
  const paletteWidth = manifest.palette_width;
  const colorBytes = manifest.color_textures.length * tileSize * tileSize * 4;
  const paletteBytes = manifest.palette_textures.length * paletteWidth * 4;
  const bumpBytes = manifest.bump_textures.length * tileSize * tileSize * 2;
  const offColor = 8 + headerLen;
  const offPalette = offColor + colorBytes;
  const offBump = offPalette + paletteBytes;
  if (offBump + bumpBytes !== raw.byteLength) {
    throw new Error(`H3ID byte length mismatch: expected ${offBump + bumpBytes}, got ${raw.byteLength}`);
  }
  return {
    manifest,
    tileSize,
    paletteWidth,
    colorPixels: new Uint8Array(raw, offColor, colorBytes),
    palettePixels: new Uint8Array(raw, offPalette, paletteBytes),
    bumpPixels: new Uint8Array(raw, offBump, bumpBytes),
  };
}

// ---- H3R1 BSP triangle spatial index (broadphase candidate lookup for WASM clipper) ----

export function buildBspTriangleIndex(h3r, meta, surfaces = null, cellSize = 1.5) {
  const mats = meta?.materials || [];
  const isSolidRun = (matIdx) => {
    const m = mats[matIdx];
    if (!m || m.name === "z_invis_lightquad" || m.water) return false;
    if (surfaces && surfaces.params && surfaces.columns) {
      const blend = surfaces.params[(matIdx * surfaces.columns + 5) * 4 + 1];
      if (blend !== 0) return false;
    }
    return true;
  };

  let totalTris = 0;
  const countMesh = (mesh) => {
    if (!mesh) return;
    for (const run of mesh.runs) {
      if (isSolidRun(run.material)) totalTris += run.triCount;
    }
  };
  for (const cIdx of meta.clusters || []) countMesh(h3r.meshes[cIdx]);
  for (const xf of h3r.transforms || []) countMesh(h3r.meshes[xf.meshIdx]);

  const positions = new Float32Array(totalTris * 9);
  const materials = new Uint16Array(totalTris);
  const invCell = 1 / cellSize;
  const cells = new Map();
  let triCursor = 0;

  const appendMesh = (mesh, xf) => {
    if (!mesh) return;
    const pos = mesh.positions;
    const idx = mesh.indices;
    let triOff = 0;
    for (const run of mesh.runs) {
      if (isSolidRun(run.material)) {
        for (let t = 0; t < run.triCount; t++) {
          const b = (triOff + t) * 3;
          const v0 = idx[b] * 3, v1 = idx[b + 1] * 3, v2 = idx[b + 2] * 3;
          const dst = triCursor * 9;
          let x0 = pos[v0], y0 = pos[v0 + 1], z0 = pos[v0 + 2];
          let x1 = pos[v1], y1 = pos[v1 + 1], z1 = pos[v1 + 2];
          let x2 = pos[v2], y2 = pos[v2 + 1], z2 = pos[v2 + 2];
          if (xf) {
            const s = xf.scale, f = xf.fwd, l = xf.left, u = xf.up, p = xf.pos;
            const tx0 = p[0] + s * (x0 * f[0] + y0 * l[0] + z0 * u[0]);
            const ty0 = p[1] + s * (x0 * f[1] + y0 * l[1] + z0 * u[1]);
            const tz0 = p[2] + s * (x0 * f[2] + y0 * l[2] + z0 * u[2]);
            const tx1 = p[0] + s * (x1 * f[0] + y1 * l[0] + z1 * u[0]);
            const ty1 = p[1] + s * (x1 * f[1] + y1 * l[1] + z1 * u[1]);
            const tz1 = p[2] + s * (x1 * f[2] + y1 * l[2] + z1 * u[2]);
            const tx2 = p[0] + s * (x2 * f[0] + y2 * l[0] + z2 * u[0]);
            const ty2 = p[1] + s * (x2 * f[1] + y2 * l[1] + z2 * u[1]);
            const tz2 = p[2] + s * (x2 * f[2] + y2 * l[2] + z2 * u[2]);
            x0 = tx0; y0 = ty0; z0 = tz0;
            x1 = tx1; y1 = ty1; z1 = tz1;
            x2 = tx2; y2 = ty2; z2 = tz2;
          }
          positions[dst] = x0; positions[dst + 1] = y0; positions[dst + 2] = z0;
          positions[dst + 3] = x1; positions[dst + 4] = y1; positions[dst + 5] = z1;
          positions[dst + 6] = x2; positions[dst + 7] = y2; positions[dst + 8] = z2;
          materials[triCursor] = run.material;

          const minX = Math.floor(Math.min(x0, x1, x2) * invCell);
          const maxX = Math.floor(Math.max(x0, x1, x2) * invCell);
          const minY = Math.floor(Math.min(y0, y1, y2) * invCell);
          const maxY = Math.floor(Math.max(y0, y1, y2) * invCell);
          const minZ = Math.floor(Math.min(z0, z1, z2) * invCell);
          const maxZ = Math.floor(Math.max(z0, z1, z2) * invCell);
          for (let cz = minZ; cz <= maxZ; cz++) {
            for (let cy = minY; cy <= maxY; cy++) {
              for (let cx = minX; cx <= maxX; cx++) {
                const key = ((cx + 2048) & 0xfff) | (((cy + 2048) & 0xfff) << 12) | (((cz + 1024) & 0x7ff) << 24);
                let bucket = cells.get(key);
                if (!bucket) {
                  bucket = [];
                  cells.set(key, bucket);
                }
                bucket.push(triCursor);
              }
            }
          }
          triCursor++;
        }
      }
      triOff += run.triCount;
    }
  };

  for (const cIdx of meta.clusters || []) appendMesh(h3r.meshes[cIdx], null);
  for (const xf of h3r.transforms || []) appendMesh(h3r.meshes[xf.meshIdx], xf);

  const visited = new Uint32Array(triCursor);
  let stamp = 0;

  return {
    triCount: triCursor,
    positions,
    materials,
    cellSize,
    querySphere(center, radius) {
      stamp = (stamp + 1) >>> 0;
      if (stamp === 0) {
        visited.fill(0);
        stamp = 1;
      }
      const r = Math.max(radius, 0.05);
      const minX = Math.floor((center[0] - r) * invCell);
      const maxX = Math.floor((center[0] + r) * invCell);
      const minY = Math.floor((center[1] - r) * invCell);
      const maxY = Math.floor((center[1] + r) * invCell);
      const minZ = Math.floor((center[2] - r) * invCell);
      const maxZ = Math.floor((center[2] + r) * invCell);
      const out = [];
      for (let cz = minZ; cz <= maxZ; cz++) {
        for (let cy = minY; cy <= maxY; cy++) {
          for (let cx = minX; cx <= maxX; cx++) {
            const key = ((cx + 2048) & 0xfff) | (((cy + 2048) & 0xfff) << 12) | (((cz + 1024) & 0x7ff) << 24);
            const bucket = cells.get(key);
            if (!bucket) continue;
            for (let i = 0; i < bucket.length; i++) {
              const ti = bucket[i];
              if (visited[ti] === stamp) continue;
              visited[ti] = stamp;
              out.push(ti);
            }
          }
        }
      }
      return out;
    },
  };
}

// ---- WebGL2 shaders implementing tags/shaders/decal_fx.hlsl_include ----

const DECAL_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec2 a_tileUv;
layout(location=2) in vec2 a_spriteUv;
layout(location=3) in vec3 a_normal;
layout(location=4) in vec3 a_tangent;
layout(location=5) in vec3 a_binormal;
uniform mat4 u_viewProj;
out vec2 v_tileUv;
out vec2 v_spriteUv;
out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_tangent;
out vec3 v_binormal;
void main() {
  v_tileUv = a_tileUv;
  v_spriteUv = a_spriteUv;
  v_worldPos = a_pos;
  v_normal = a_normal;
  v_tangent = a_tangent;
  v_binormal = a_binormal;
  gl_Position = u_viewProj * vec4(a_pos, 1.0);
}`;

const DECAL_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_tileUv;
in vec2 v_spriteUv;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_tangent;
in vec3 v_binormal;

uniform highp sampler2DArray u_colorTex;
uniform highp sampler2DArray u_paletteTex;
uniform highp sampler2DArray u_bumpTex;

uniform int u_albedoOpt;
uniform int u_blendMode;
uniform int u_renderPass;
uniform int u_bumpOpt;
uniform int u_tintingOpt;
uniform int u_baseLayer;
uniform int u_alphaLayer;
uniform int u_paletteLayer;
uniform int u_bumpLayer;
uniform float u_fade;
uniform vec3 u_tintColor;
uniform float u_intensity;
uniform float u_modFactor;

uniform float u_sceneRange;
uniform vec3 u_camPos;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_ambSky;
uniform vec3 u_ambGround;
uniform float u_exposure;
uniform float u_whitePoint;

layout(location=0) out vec4 outColor;
layout(location=1) out vec4 outDark;

vec3 linearToSrgb(vec3 c) {
  vec3 v = clamp(c, 0.0, 1.0);
  return mix(v * 12.92, 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), v));
}

vec3 tonemap(vec3 hdr) {
  vec3 x = max(hdr * u_exposure, vec3(0.0));
  float w2 = max(u_whitePoint * u_whitePoint, 1.0);
  return linearToSrgb(clamp((x * (1.0 + x / w2)) / (1.0 + x), 0.0, 1.0));
}

void writeDecalScene(vec4 color, bool multiplicative) {
  if (multiplicative) {
    // blend_fx.hlsl_include: convert_to_render_target_multiplicative.
    // Both bright and dark targets must receive the SAME linear multiplier!
    outColor = color;
    outDark = color;
  } else {
    if (u_sceneRange > 0.0) {
      outColor = color;
      outDark = vec4(color.rgb / ${DARK_COLOR_MULTIPLIER}.0, color.a);
    } else {
      outColor = vec4(tonemap(color.rgb), color.a);
      outDark = outColor;
    }
  }
}

void main() {
  // decal_fx.hlsl_include::default_ps clip(float4(uv, 1.0 - uv))
  if (v_tileUv.x < 0.0 || v_tileUv.x > 1.0 || v_tileUv.y < 0.0 || v_tileUv.y > 1.0) discard;

  // sample_diffuse
  vec4 diffuse = vec4(1.0);
  if (u_albedoOpt == 0) {
    diffuse = texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer)));
  } else if (u_albedoOpt == 1) {
    float idx = texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer))).r;
    diffuse = texture(u_paletteTex, vec3(idx, 0.5, float(u_paletteLayer)));
  } else if (u_albedoOpt == 2) {
    float idx = texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer))).r;
    float a = u_alphaLayer >= 0
      ? texture(u_colorTex, vec3(v_spriteUv, float(u_alphaLayer))).a
      : texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer))).a;
    vec3 pal = texture(u_paletteTex, vec3(idx, 0.5, float(u_paletteLayer))).rgb;
    diffuse = vec4(pal, a);
  } else {
    vec3 col = texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer))).rgb;
    float a = u_alphaLayer >= 0
      ? texture(u_colorTex, vec3(v_spriteUv, float(u_alphaLayer))).a
      : texture(u_colorTex, vec3(v_spriteUv, float(u_baseLayer))).a;
    diffuse = vec4(col, a);
  }

  // tint_and_modulate (decal_fx.hlsl_include)
  vec3 tintInternal = vec3(1.0);
  float intensityInternal = 1.0;
  float modInternal = 0.0;
  if (u_tintingOpt != 0) {
    tintInternal = u_tintColor;
    intensityInternal = u_intensity;
    if (u_tintingOpt == 3) modInternal = 1.0;
    else if (u_tintingOpt == 2) modInternal = u_modFactor;
  }
  const float recipSqrt3 = 0.57735027;
  float Y = recipSqrt3 * length(diffuse.rgb);
  diffuse.rgb *= mix(tintInternal, vec3(1.0), modInternal * Y) * intensityInternal;

  bool isMult = (u_blendMode == 2 || u_blendMode == 4);

  // Pre-lighting non-multiplicative decals receive surface + bump-mapped lighting.
  if (u_renderPass == 0 && !isMult && u_blendMode != 1 && u_blendMode != 8) {
    vec3 N = normalize(v_normal);
    if (u_bumpOpt != 0 && u_bumpLayer >= 0) {
      vec2 rg = texture(u_bumpTex, vec3(v_spriteUv, float(u_bumpLayer))).rg * 2.0 - 1.0;
      float bz = sqrt(max(0.0, 1.0 - dot(rg, rg)));
      vec3 T = normalize(v_tangent);
      vec3 B = normalize(v_binormal);
      N = normalize(T * rg.x + B * rg.y + N * bz);
    }
    float ndl = max(dot(N, normalize(u_sunDir)), 0.0);
    vec3 amb = mix(u_ambGround, u_ambSky, N.z * 0.5 + 0.5);
    diffuse.rgb *= (amb + u_sunColor * ndl);
  } else if (u_renderPass == 0 && isMult && u_bumpOpt != 0 && u_bumpLayer >= 0) {
    // Subtle normal-slope relief modulation for bump-mapped multiplicative bullet craters.
    vec2 rg = texture(u_bumpTex, vec3(v_spriteUv, float(u_bumpLayer))).rg * 2.0 - 1.0;
    float bz = sqrt(max(0.0, 1.0 - dot(rg, rg)));
    vec3 N = normalize(v_normal);
    vec3 Nb = normalize(normalize(v_tangent) * rg.x + normalize(v_binormal) * rg.y + N * bz);
    vec3 L = normalize(u_sunDir);
    float baseL = max(dot(N, L), 0.15);
    float bumpL = max(dot(Nb, L), 0.05);
    float relief = clamp(bumpL / baseL, 0.55, 1.45);
    diffuse.rgb *= mix(1.0, relief, clamp(diffuse.a, 0.0, 1.0));
  }

  // fade_out (decal_fx.hlsl_include)
  float f = clamp(u_fade, 0.0, 1.0);
  if (u_blendMode == 1) {
    diffuse.rgb *= f;
  } else if (u_blendMode == 2) {
    diffuse.rgb = mix(vec3(1.0), diffuse.rgb, f);
  } else if (u_blendMode == 4) {
    diffuse.rgb = mix(vec3(0.5), diffuse.rgb, f);
  }

  bool usesSrcAlpha = !(u_blendMode == 0 || u_blendMode == 1 || u_blendMode == 2 || u_blendMode == 4);
  if (usesSrcAlpha || u_bumpOpt != 0) {
    diffuse.a *= f;
  }

  if (u_blendMode == 10) {
    diffuse.rgb *= diffuse.a * f;
  }

  if (!isMult && u_blendMode != 1 && diffuse.a <= 0.002) discard;
  writeDecalScene(diffuse, isMult);
}`;

function compileProgram(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(`ImpactDecals shader compile error: ${gl.getShaderInfoLog(s)}`);
    }
    return s;
  };
  const p = gl.createProgram();
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`ImpactDecals program link error: ${gl.getProgramInfoLog(p)}`);
  }
  const names = [
    "u_viewProj", "u_colorTex", "u_paletteTex", "u_bumpTex",
    "u_albedoOpt", "u_blendMode", "u_renderPass", "u_bumpOpt", "u_tintingOpt",
    "u_baseLayer", "u_alphaLayer", "u_paletteLayer", "u_bumpLayer",
    "u_fade", "u_tintColor", "u_intensity", "u_modFactor",
    "u_sceneRange", "u_camPos", "u_sunDir", "u_sunColor", "u_ambSky", "u_ambGround",
    "u_exposure", "u_whitePoint",
  ];
  const u = {};
  for (const n of names) u[n] = gl.getUniformLocation(p, n);
  return { p, u };
}

function normalizeEffectPath(path) {
  if (!path) return "";
  let p = String(path).replace(/\//g, "\\").replace(/^\\+|\\+$/g, "");
  if (p.toLowerCase().endsWith(".effect")) p = p.slice(0, -7);
  return p;
}

export class ImpactDecals {
  constructor(gl = null, packOrTagData = null, options = {}) {
    this.gl = gl;
    this.manifest = null;
    this.bspIndex = null;
    this.simBridge = null;
    this.systems = [];
    this.nextId = 1;
    this.lastTime = 0;

    this.prog = null;
    this.vao = null;
    this.vbo = null;
    this.colorTex = null;
    this.paletteTex = null;
    this.bumpTex = null;

    if (options.simBridge) this.setSimBridge(options.simBridge);
    if (gl) this._initGl();
    if (packOrTagData) this.setTagData(packOrTagData);
  }

  _initGl() {
    const gl = this.gl;
    this.prog = compileProgram(gl, DECAL_VS, DECAL_FS);
    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_VERTS_PER_DRAW * FLOATS_PER_VERT * 4, gl.DYNAMIC_DRAW);
    const stride = FLOATS_PER_VERT * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 20);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 3, gl.FLOAT, false, stride, 28);
    gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 3, gl.FLOAT, false, stride, 40);
    gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 3, gl.FLOAT, false, stride, 52);
    gl.bindVertexArray(null);
  }

  setTagData(packOrManifest) {
    if (!packOrManifest) return;
    if (packOrManifest.manifest && packOrManifest.colorPixels) {
      this.manifest = packOrManifest.manifest;
      if (this.gl) this._uploadTextures(packOrManifest);
    } else {
      this.manifest = packOrManifest;
    }
  }

  _uploadTextures(pack) {
    const gl = this.gl;
    if (this.colorTex) gl.deleteTexture(this.colorTex);
    if (this.paletteTex) gl.deleteTexture(this.paletteTex);
    if (this.bumpTex) gl.deleteTexture(this.bumpTex);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const s = pack.tileSize;
    const nColor = Math.max(1, pack.manifest.color_textures.length);
    this.colorTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.colorTex);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.SRGB8_ALPHA8, s, s, nColor, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, pack.colorPixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

    const nPal = Math.max(1, pack.manifest.palette_textures.length);
    this.paletteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.paletteTex);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.SRGB8_ALPHA8, pack.paletteWidth, 1, nPal, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, pack.palettePixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const nBump = Math.max(1, pack.manifest.bump_textures.length);
    this.bumpTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.bumpTex);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.RG8, s, s, nBump, 0,
      gl.RG, gl.UNSIGNED_BYTE, pack.bumpPixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }

  setBspGeometry(h3r, meta, surfaces = null) {
    this.bspIndex = h3r && meta ? buildBspTriangleIndex(h3r, meta, surfaces) : null;
    return this.bspIndex;
  }

  setBspIndex(index) {
    this.bspIndex = index || null;
  }

  setSimBridge(wasmExports) {
    if (!wasmExports) {
      this.simBridge = null;
      return;
    }
    this.simBridge = validateSimBridge(wasmExports);
    defaultSimBridge = this.simBridge;
  }

  _requireSimBridge() {
    if (!this.simBridge) {
      throw new Error(
        "ImpactDecals: WASM simBridge not attached; call setSimBridge(wasmExports) first"
      );
    }
    return this.simBridge;
  }

  clear() {
    this.systems.length = 0;
  }

  _activeDecalCount() {
    let n = 0;
    for (const s of this.systems) n += s.layers.length;
    return n;
  }

  _checkOverlap(sim, systemIndex, sysDef, point) {
    let count = 0;
    for (let i = 0; i < this.systems.length; i++) {
      if (this.systems[i].systemIndex === systemIndex) count++;
    }
    if (count > 0) {
      const pCenters = sim.sim_impact_decal_in_f32_ptr(count * 3);
      const dst = new Float32Array(sim.memory.buffer, pCenters, count * 3);
      let k = 0;
      for (let i = 0; i < this.systems.length; i++) {
        const existing = this.systems[i];
        if (existing.systemIndex !== systemIndex) continue;
        dst[k++] = existing.center[0];
        dst[k++] = existing.center[1];
        dst[k++] = existing.center[2];
      }
    }
    return sim.sim_impact_decal_check_overlap(
      point[0], point[1], point[2],
      sysDef.radius_max,
      sysDef.overlap_amount,
      sysDef.overlap_max_count >>> 0,
      count
    ) !== 0;
  }

  _sampleLayer(sim, layerDef) {
    const hasSprite = (layerDef.flags & 4) !== 0 && layerDef.sequences && layerDef.sequences.length > 0;
    let seqCount = 0;
    if (hasSprite) {
      seqCount = layerDef.sequences.length;
      let totalSprites = 0;
      for (let s = 0; s < seqCount; s++) totalSprites += layerDef.sequences[s].length;
      const pCounts = sim.sim_impact_decal_in_i32_ptr(seqCount);
      const counts = new Int32Array(sim.memory.buffer, pCounts, seqCount);
      for (let s = 0; s < seqCount; s++) counts[s] = layerDef.sequences[s].length;
      if (totalSprites > 0) {
        const pBounds = sim.sim_impact_decal_in_f32_ptr(totalSprites * 4);
        const bounds = new Float32Array(sim.memory.buffer, pBounds, totalSprites * 4);
        let k = 0;
        for (let s = 0; s < seqCount; s++) {
          const sprites = layerDef.sequences[s];
          for (let j = 0; j < sprites.length; j++) {
            bounds[k++] = sprites[j][0];
            bounds[k++] = sprites[j][1];
            bounds[k++] = sprites[j][2];
            bounds[k++] = sprites[j][3];
          }
        }
      }
    }
    sim.sim_impact_decal_sample_layer(
      layerDef.radius_min,
      layerDef.radius_max,
      layerDef.decay_min,
      layerDef.decay_max,
      layerDef.lifespan_min,
      layerDef.lifespan_max,
      layerDef.bitmap_aspect,
      hasSprite ? 1 : 0,
      seqCount
    );
    const pOut = sim.sim_impact_decal_out_f32_ptr();
    const out = new Float32Array(sim.memory.buffer, pOut, 8);
    return {
      halfWidth: out[0],
      halfRadius: out[1],
      fadeTime: out[2],
      lifespan: out[3],
      spriteUv: [out[4], out[5], out[6], out[7]],
    };
  }

  _clipBspTriangles(sim, sysFlags, position, layerDef, halfWidth, halfRadius, spriteUv, maxDepth) {
    const queryRadius = Math.hypot(halfWidth, halfRadius, maxDepth) + 0.05;
    const triIndices = this.bspIndex.querySphere(position, queryRadius);
    const triCount = triIndices.length;
    if (triCount === 0) return new Float32Array(0);

    const pTris = sim.sim_impact_decal_in_f32_ptr(triCount * 9);
    const dst = new Float32Array(sim.memory.buffer, pTris, triCount * 9);
    const src = this.bspIndex.positions;
    for (let i = 0; i < triCount; i++) {
      const b = triIndices[i] * 9;
      const d = i * 9;
      dst[d]     = src[b];     dst[d + 1] = src[b + 1]; dst[d + 2] = src[b + 2];
      dst[d + 3] = src[b + 3]; dst[d + 4] = src[b + 4]; dst[d + 5] = src[b + 5];
      dst[d + 6] = src[b + 6]; dst[d + 7] = src[b + 7]; dst[d + 8] = src[b + 8];
    }

    const vertCount = sim.sim_impact_decal_clip_triangles(
      sysFlags >>> 0,
      halfWidth,
      halfRadius,
      maxDepth,
      layerDef.clamp_angle,
      layerDef.cull_angle,
      spriteUv[0], spriteUv[1], spriteUv[2], spriteUv[3],
      layerDef.u_tiles || 1,
      layerDef.v_tiles || 1,
      triCount,
      MAX_VERTS_PER_DRAW
    );
    if (vertCount <= 0) return new Float32Array(0);
    const pOut = sim.sim_impact_decal_out_f32_ptr();
    return new Float32Array(sim.memory.buffer, pOut, vertCount * FLOATS_PER_VERT).slice();
  }

  _buildFloatingQuad(sim, sysFlags, position, normal, layerDef, halfWidth, halfRadius, spriteUv) {
    const vertCount = sim.sim_impact_decal_build_floating_quad(
      sysFlags >>> 0,
      position[0], position[1], position[2],
      normal[0], normal[1], normal[2],
      halfWidth,
      halfRadius,
      layerDef.clamp_angle,
      layerDef.cull_angle,
      spriteUv[0], spriteUv[1], spriteUv[2], spriteUv[3],
      layerDef.u_tiles || 1,
      layerDef.v_tiles || 1
    );
    if (vertCount <= 0) return new Float32Array(0);
    const pOut = sim.sim_impact_decal_out_f32_ptr();
    return new Float32Array(sim.memory.buffer, pOut, vertCount * FLOATS_PER_VERT).slice();
  }

  // Main supplied API:
  //   spawn({ path, position, normal, direction, time, seed, tagData, up })
  spawn({ path, position, normal, direction = null, time = 0, seed = 1, tagData = null, up = null }) {
    const data = tagData || this.manifest;
    if (!data || !data.effects || !data.systems) return [];
    const normPath = normalizeEffectPath(path);
    const parts = data.effects[normPath];
    if (!parts || !parts.length) return [];

    const sim = this._requireSimBridge();
    this.prune(time);
    sim.sim_impact_decal_seed_set((seed >>> 0) || 1);
    const created = [];

    for (const part of parts) {
      if (sim.sim_impact_decal_should_skip(part.skip_fraction) !== 0) continue;

      const sysDef = data.systems[part.system_index];
      if (!sysDef || !sysDef.decals || !sysDef.decals.length) continue;

      if (!this._checkOverlap(sim, part.system_index, sysDef, position)) continue;

      const delay = sim.sim_impact_decal_sample_delay(part.delay_min, part.delay_max);
      const spawnTime = time + delay;

      const projForward = resolveImpactDirection(
        part.location_id, part.flags, normal, direction, sim
      );
      const sysProj = buildSystemProjection(
        sysDef.flags, position, projForward, up, null, sim
      );

      const builtLayers = [];
      for (const layerDef of sysDef.decals) {
        const sample = this._sampleLayer(sim, layerDef);
        const forceQuad = (sysDef.flags & 8) !== 0;
        const maxDepth = Math.max(sysDef.radius_max, sample.halfRadius, 0.08);
        let vertices;
        let clippedToBsp = false;
        if (this.bspIndex && !forceQuad) {
          vertices = this._clipBspTriangles(
            sim, sysProj.flags, position, layerDef,
            sample.halfWidth, sample.halfRadius, sample.spriteUv, maxDepth
          );
          clippedToBsp = true;
        } else {
          vertices = this._buildFloatingQuad(
            sim, sysProj.flags, position, normal, layerDef,
            sample.halfWidth, sample.halfRadius, sample.spriteUv
          );
        }
        if (vertices.length === 0) continue;

        builtLayers.push({
          def: layerDef,
          halfWidth: sample.halfWidth,
          halfRadius: sample.halfRadius,
          fadeTime: sample.fadeTime,
          lifespan: sample.lifespan,
          spriteUv: sample.spriteUv,
          vertices,
          vertCount: vertices.length / FLOATS_PER_VERT,
          clippedToBsp,
        });
      }

      if (!builtLayers.length) continue;

      // Respect Halo 3's 256 runtime system & decal budgets by evicting oldest first.
      while (
        this.systems.length >= MAX_RUNTIME_SYSTEMS ||
        this._activeDecalCount() + builtLayers.length > MAX_RUNTIME_DECALS
      ) {
        if (!this.systems.length) break;
        this.systems.shift();
      }

      const record = {
        id: this.nextId++,
        effectPath: normPath,
        systemIndex: part.system_index,
        systemPath: sysDef.path,
        sysDef,
        center: [position[0], position[1], position[2]],
        normal: [normal[0], normal[1], normal[2]],
        projection: sysProj.matrix,
        sysFlags: sysProj.flags,
        rotation: sysProj.rotation,
        spawnTime,
        layers: builtLayers,
      };
      this.systems.push(record);
      created.push(record);
    }

    return created;
  }

  addImpact(args) {
    return this.spawn(args);
  }

  prune(timeSec) {
    this.lastTime = timeSec;
    if (!this.systems.length) return;
    const sim = this._requireSimBridge();
    let w = 0;
    for (let i = 0; i < this.systems.length; i++) {
      const sys = this.systems[i];
      const age = timeSec - sys.spawnTime;
      if (age < 0) {
        this.systems[w++] = sys;
        continue;
      }
      let lw = 0;
      for (let j = 0; j < sys.layers.length; j++) {
        const l = sys.layers[j];
        if (sim.sim_impact_decal_step_age(0, age, l.lifespan) !== 0) {
          sys.layers[lw++] = l;
        }
      }
      sys.layers.length = lw;
      if (lw > 0) this.systems[w++] = sys;
    }
    this.systems.length = w;
  }

  update(timeSec) {
    this.prune(timeSec);
  }

  getActiveDecals(timeSec, camPos = null) {
    if (!this.systems.length) return [];
    const sim = this._requireSimBridge();
    const out = [];
    for (const sys of this.systems) {
      const age = timeSec - sys.spawnTime;
      if (age < 0) continue;
      for (const layer of sys.layers) {
        if (sim.sim_impact_decal_step_age(0, age, layer.lifespan) === 0) continue;
        const pStep = sim.sim_impact_decal_out_f32_ptr();
        const ageNorm = new Float32Array(sim.memory.buffer, pStep, 2)[1];
        const fade = evaluateDecalFade(
          age, layer.lifespan, layer.fadeTime,
          sys.sysDef.near_distance, sys.sysDef.far_distance,
          sys.center, camPos, sim
        );
        if (fade <= 0) continue;
        const tintColor = layer.def.tint_anim
          ? evaluateDecalFunction(layer.def.tint_anim, ageNorm, sim)
          : layer.def.tint_color;
        const modFactor = layer.def.modulation_anim
          ? evaluateDecalFunction(layer.def.modulation_anim, ageNorm, sim)
          : layer.def.modulation_factor;
        out.push({
          systemId: sys.id,
          effectPath: sys.effectPath,
          systemPath: sys.systemPath,
          layerName: layer.def.name,
          center: sys.center,
          age,
          lifespan: layer.lifespan,
          fadeTime: layer.fadeTime,
          fade,
          ageNorm,
          tintColor,
          modFactor,
          intensity: layer.def.intensity,
          options: layer.def.options,
          pass: layer.def.pass,
          vertCount: layer.vertCount,
          vertices: layer.vertices,
          clippedToBsp: layer.clippedToBsp,
          def: layer.def,
        });
      }
    }
    return out;
  }

  _applyBlendMode(gl, mode) {
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    switch (mode) {
      case 1: // additive
        gl.blendFunc(gl.ONE, gl.ONE);
        break;
      case 2: // multiply
        gl.blendFunc(gl.DST_COLOR, gl.ZERO);
        break;
      case 3: // alpha_blend
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case 4: // double_multiply
        gl.blendFunc(gl.DST_COLOR, gl.SRC_COLOR);
        break;
      case 8: // add_src_times_srcalpha
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        break;
      case 10: // pre_multiplied_alpha
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      default:
        gl.disable(gl.BLEND);
        break;
    }
  }

  draw({ viewProj, camPos, timeSec, sceneRange = 0, envUniforms = null, pass = -1 }) {
    if (!this.gl || !this.prog || !this.colorTex) return { drawCalls: 0, tris: 0 };
    if (timeSec >= this.lastTime) this.prune(timeSec);
    const active = this.getActiveDecals(timeSec, camPos);
    if (!active.length) return { drawCalls: 0, tris: 0 };

    const gl = this.gl;
    const { p, u } = this.prog;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.colorTex);
    gl.uniform1i(u.u_colorTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.paletteTex);
    gl.uniform1i(u.u_paletteTex, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.bumpTex);
    gl.uniform1i(u.u_bumpTex, 2);

    gl.uniformMatrix4fv(u.u_viewProj, false, viewProj);
    gl.uniform3fv(u.u_camPos, camPos);
    gl.uniform1f(u.u_sceneRange, sceneRange);

    const sunDir = envUniforms?.sunDir || [0.4, 0.3, 0.86];
    const sunColor = envUniforms?.sunColor || [1.2, 1.15, 1.05];
    const ambSky = envUniforms?.ambSky || [0.35, 0.4, 0.48];
    const ambGround = envUniforms?.ambGround || [0.18, 0.17, 0.15];
    gl.uniform3fv(u.u_sunDir, sunDir);
    gl.uniform3fv(u.u_sunColor, sunColor);
    gl.uniform3fv(u.u_ambSky, ambSky);
    gl.uniform3fv(u.u_ambGround, ambGround);
    gl.uniform1f(u.u_exposure, envUniforms?.exposure ?? 1.0);
    gl.uniform1f(u.u_whitePoint, envUniforms?.whitePoint ?? 4.0);

    // decals.cpp::decals_set_z_buffer_mode_decal: z-test LEQUAL, no z-write, slope bias -0.5.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(-0.5, -1.0);

    let drawCalls = 0;
    let tris = 0;
    for (const d of active) {
      if (pass >= 0 && d.pass !== pass) continue;
      if (d.vertCount === 0 || d.vertCount > MAX_VERTS_PER_DRAW) continue;
      const [albedoOpt, blendMode, renderPass, _specOpt, bumpOpt, tintOpt] = d.options;
      this._applyBlendMode(gl, blendMode);
      gl.uniform1i(u.u_albedoOpt, albedoOpt);
      gl.uniform1i(u.u_blendMode, blendMode);
      gl.uniform1i(u.u_renderPass, renderPass);
      gl.uniform1i(u.u_bumpOpt, bumpOpt);
      gl.uniform1i(u.u_tintingOpt, tintOpt);
      gl.uniform1i(u.u_baseLayer, d.def.base_tex);
      gl.uniform1i(u.u_alphaLayer, d.def.alpha_tex);
      gl.uniform1i(u.u_paletteLayer, d.def.palette_row);
      gl.uniform1i(u.u_bumpLayer, d.def.bump_tex);
      gl.uniform1f(u.u_fade, d.fade);
      gl.uniform3fv(u.u_tintColor, d.tintColor);
      gl.uniform1f(u.u_intensity, d.intensity);
      gl.uniform1f(u.u_modFactor, d.modFactor);

      gl.bufferSubData(gl.ARRAY_BUFFER, 0, d.vertices);
      gl.drawArrays(gl.TRIANGLES, 0, d.vertCount);
      drawCalls++;
      tris += d.vertCount / 3;
    }

    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
    return { drawCalls, tris };
  }

  dispose() {
    if (!this.gl) return;
    const gl = this.gl;
    if (this.prog) gl.deleteProgram(this.prog.p);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.colorTex) gl.deleteTexture(this.colorTex);
    if (this.paletteTex) gl.deleteTexture(this.paletteTex);
    if (this.bumpTex) gl.deleteTexture(this.bumpTex);
    this.prog = this.vao = this.vbo = this.colorTex = this.paletteTex = this.bumpTex = null;
  }
}
