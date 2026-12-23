// Halo 3 baked surface lighting decoder, CPU evaluator, and WebGL2 BSP adapter (H3B1).
//
// Source references (halo3-decomp-ref):
// - source/geometry/geometry_sampling.cpp:geometry_sampling_decode_lightprobe
// - source/geometry/geometry_sampling.cpp:find_dominant_light_direction
// - source/geometry/geometry_sampling.cpp:reconstruct_quadratic_lightprobe_from_linear_and_intensity
// - source/math/spherical_harmonics.cpp:sh_reconstruct_order_3
// - source/render/render_structure.cpp:structure_renderer_render_lighting
//
// Planner Integration API (for web/src/renderer.js and web/src/main.js):
// 1. Asset load (main.js):
//      const baked = bakedBuf ? await decodeBaked(bakedBuf) : null;
//      if (baked) validateBakedAlignment(baked, h3r, meta);
//      renderer.uploadGuardian(h3r, meta, atlasBmp, baked);
//      renderer.baked = uploadBaked(renderer.gl, baked);
// 2. Shaders (renderer.js):
//      - BSP_VS: inject ${BAKED_VS_DECL} at top level and ${BAKED_VS_BODY} in main().
//      - BSP_FS: inject ${BAKED_FS} after ${ENV_GLSL.bsp} and replace h3ShadeBsp(...) with h3ShadeBspBaked(...).
//      - linkProgram uniforms for bspProg: spread ...BAKED_UNIFORMS.
// 3. BSP vertex upload (renderer.js uploadGuardian):
//      const acc = createBakedSurfaceAccessor(baked);
//      // Maintain parallel opqBaked = [], trnBaked = [] (8 floats per vertex).
//      // Track entryIdx: 0..meta.clusters.length-1 for clusters,
//      //   meta.clusters.length + instIdx for h3r.transforms[instIdx] (NEVER key by meshIdx).
//      // Inside triangle loop (base = (triOff + t) * 3, k = 0..2):
//      //   const bk = acc.cornerKey(entryIdx, base + k);
//      //   const key = (vi * 65536 + bk) * 256 + matIdx;
//      //   On new vertex, push 8 floats via acc.writeCornerAttribs(dstBaked, idx * 8, entryIdx, base + k, wnx, wny, wnz).
//      // Attach to bspOpaque.vao / bspTrans.vao via bakedGpu.attachVertexBuffer(gl, batch.vao, new Float32Array(bakedVerts)).
// 4. BSP draw pass (renderer.js _drawBspPass):
//      this.baked.bind(gl, u); // binds texture units 7 (u_bakedBase) and 8 (u_bakedDir) and u_bakedParams.
//      If baked is null, uploadBaked(gl, null) provides a zero-cost passthrough to h3EvalBspLighting.

import { inflateZlib } from "./packs.js";

export const BAKED_BASE_UNIT = 7;
export const BAKED_DIR_UNIT = 8;

export const BAKED_MODE = Object.freeze({
  NONE: 0,
  LIGHTMAP: 1,
  PER_VERTEX: 2,
  PROBE: 3,
});

export const BAKED_FLAG = Object.freeze({
  HAS_BAKED: 1,
  IS_INSTANCE: 2,
  HAS_DOMINANT: 4,
});

export const BAKED_UNIFORMS = Object.freeze([
  "u_bakedBase",
  "u_bakedDir",
  "u_bakedParams",
]);

export const BAKED_VS_DECL = `
layout(location=4) in vec4 a_baked0;
layout(location=5) in vec4 a_baked1;
out vec4 v_baked0;
out vec4 v_baked1;
`;

export const BAKED_VS_BODY = `v_baked0 = a_baked0; v_baked1 = a_baked1;`;

export const BAKED_FS = `
in vec4 v_baked0;
in vec4 v_baked1;
uniform highp sampler2D u_bakedBase;
uniform highp sampler2DArray u_bakedDir;
uniform vec2 u_bakedParams;

vec3 h3EvalBakedBsp(vec3 albedoLin, vec3 N, vec3 V, bool isTranslucentSurface, vec3 fallbackLit, bool noSpec) {
  if (u_bakedParams.x < 0.5 || v_baked0.w < 0.5) return fallbackLit;
  vec3 irrad;
  vec3 specCol;
  float specPow = isTranslucentSurface ? 56.0 : 36.0;
  float specGain = noSpec ? 0.0 : (isTranslucentSurface ? 0.55 : 0.08);
  if (v_baked0.w < 1.5) {
    vec2 lmUv = clamp(v_baked0.xy, vec2(0.0), vec2(1.0));
    vec4 t0 = texture(u_bakedBase, lmUv);
    float env = u_bakedParams.y * t0.a * t0.a;
    vec3 c0 = t0.rgb * env;
    vec4 t1 = texture(u_bakedDir, vec3(lmUv, 0.0));
    vec4 t2 = texture(u_bakedDir, vec3(lmUv, 1.0));
    vec4 t3 = texture(u_bakedDir, vec3(lmUv, 2.0));
    vec3 c1 = (t1.rgb * 2.0 - 1.0) * (2.0 * env);
    vec3 c2 = (t2.rgb * 2.0 - 1.0) * (2.0 * env);
    vec3 c3 = (t3.rgb * 2.0 - 1.0) * (2.0 * env);
    vec3 dom = vec3(t1.a, t2.a, t3.a) * (4.0 * env);
    const vec3 lw = vec3(0.212656, 0.715158, 0.0721856);
    vec3 ldRaw = vec3(-dot(c3, lw), -dot(c1, lw), dot(c2, lw));
    float ldLen = length(ldRaw);
    vec3 L = ldLen > 1e-4 ? ldRaw / ldLen : u_envSunDir;
    float ndl = dot(N, L);
    irrad = max(vec3(0.0),
      0.282095 * c0 +
      0.325735271 * (-N.x * c3 - N.y * c1 + N.z * c2) +
      0.04973592 * (3.0 * ndl * ndl - 1.0) * dom
    );
    vec3 H = L + V;
    float hLen = length(H);
    float spec = (ndl > 0.0 && hLen > 1e-4) ? pow(max(dot(N, H / hLen), 0.0), specPow) : 0.0;
    specCol = dom * (0.31830989 * spec * specGain);
  } else {
    irrad = max(v_baked0.rgb, vec3(0.0));
    float ldLen = length(v_baked1.xyz);
    vec3 L = ldLen > 1e-4 ? v_baked1.xyz / ldLen : u_envSunDir;
    float ndl = dot(N, L);
    vec3 H = L + V;
    float hLen = length(H);
    float spec = (ndl > 0.0 && hLen > 1e-4) ? pow(max(dot(N, H / hLen), 0.0), specPow) : 0.0;
    specCol = u_envSpecColor * (max(v_baked1.w, 0.0) * 0.31830989 * spec * specGain);
  }
  vec3 lit = albedoLin * irrad + specCol;
  if (isTranslucentSurface && u_envWaterFresnel.y > 0.001) {
    float ndv = max(dot(N, V), 0.0);
    float fresnel = clamp(u_envWaterFresnel.x + (1.0 - u_envWaterFresnel.x) * pow(1.0 - ndv, 4.0), 0.0, 1.0);
    lit = mix(lit, u_envWaterReflect, fresnel * u_envWaterFresnel.y);
  }
  return lit;
}

vec3 h3ShadeBspBaked(vec3 albedoLin, vec3 N, vec3 V, vec3 worldPos, vec3 camPos, float matAlpha, vec3 emission, float flare, bool isAdditive) {
  bool isTrans = matAlpha < 0.95;
  vec3 lit;
  if (isAdditive) {
    lit = (u_bakedParams.x > 0.5 && v_baked0.w > 0.5)
      ? h3EvalBakedBsp(albedoLin, N, V, false, vec3(0.0), true)
      : albedoLin * (u_envAmbSky * 0.5 + u_envAmbGround * 0.5);
    lit += emission;
    lit = h3ApplyFog(lit, worldPos, camPos, u_envSunDir, 0.0);
  } else {
    lit = (u_bakedParams.x > 0.5 && v_baked0.w > 0.5)
      ? h3EvalBakedBsp(albedoLin, N, V, isTrans, vec3(0.0), false)
      : h3EvalBspLighting(albedoLin, N, V, isTrans);
    lit += emission;
    lit = h3ApplyFog(lit, worldPos, camPos, u_envSunDir);
  }
  return h3FinalizeColor(lit, flare, u_envExposure, u_envWhitePoint);
}
vec3 h3ShadeBspBaked(vec3 albedoLin, vec3 N, vec3 V, vec3 worldPos, vec3 camPos, float matAlpha, vec3 emission, float flare) {
  return h3ShadeBspBaked(albedoLin, N, V, worldPos, camPos, matAlpha, emission, flare, false);
}
`;

const LUMA_R = 0.212656;
const LUMA_G = 0.715158;
const LUMA_B = 0.0721856;

function ascii4(dv, off) {
  return String.fromCharCode(
    dv.getUint8(off),
    dv.getUint8(off + 1),
    dv.getUint8(off + 2),
    dv.getUint8(off + 3)
  );
}

function readU16Array(dv, off, count) {
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getUint16(off + i * 2, true);
  return out;
}

function decodeDeltaSlice(dv, off, count, dst, dstOff) {
  let acc = 0;
  for (let i = 0; i < count; i++) {
    acc = (acc + dv.getUint16(off + i * 2, true)) & 0xffff;
    dst[dstOff + i] = acc;
  }
}

export function decodeOctI8(qx, qy, out, outOff) {
  let ox = qx / 127;
  let oy = qy / 127;
  const oz = 1 - Math.abs(ox) - Math.abs(oy);
  if (oz < 0) {
    const nx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const ny = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = nx;
    oy = ny;
  }
  const len = Math.hypot(ox, oy, oz) || 1;
  out[outOff] = ox / len;
  out[outOff + 1] = oy / len;
  out[outOff + 2] = oz / len;
}

export function evaluateProbeSH3(probe, nx, ny, nz, out, outOff) {
  const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
  const x = nx * invLen;
  const y = ny * invLen;
  const z = nz * invLen;
  const xy = x * y;
  const yz = y * z;
  const xz = x * z;
  const zonal = 3 * z * z - 1;
  const diff = x * x - y * y;
  for (let ch = 0; ch < 3; ch++) {
    const o = ch * 9;
    const val =
      0.282095 * probe[o] +
      0.325735271 * (-x * probe[o + 3] - y * probe[o + 1] + z * probe[o + 2]) +
      0.273136914 * (xy * probe[o + 4] - yz * probe[o + 5] - xz * probe[o + 7]) +
      0.0788479745 * zonal * probe[o + 6] +
      0.136568457 * diff * probe[o + 8];
    out[outOff + ch] = val > 0 ? val : 0;
  }
  out[outOff + 3] = 2;
  out[outOff + 4] = probe[27];
  out[outOff + 5] = probe[28];
  out[outOff + 6] = probe[29];
  const domLuma = probe[30] * LUMA_R + probe[31] * LUMA_G + probe[32] * LUMA_B;
  out[outOff + 7] = domLuma > 0 ? domLuma : 0;
}

export async function decodeBaked(compressedBuffer) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  if (raw.byteLength < 48) throw new Error("H3B1 buffer too small");
  const magic = ascii4(dv, 0);
  if (magic !== "H3B1") throw new Error(`Invalid H3B1 magic: ${magic}`);
  const version = dv.getUint16(4, true);
  if (version !== 1) throw new Error(`Unsupported H3B1 version: ${version}`);

  const flags = dv.getUint16(6, true);
  const baseSize = dv.getUint16(8, true);
  const dirSize = dv.getUint16(10, true);
  const clusterCount = dv.getUint16(12, true);
  const instanceCount = dv.getUint16(14, true);
  const probeCount = dv.getUint16(16, true);
  const baseScale = dv.getFloat32(20, true);
  const pvIrradScale = dv.getFloat32(24, true);
  const pvDomScale = dv.getFloat32(28, true);
  const uvVertCount = dv.getUint32(32, true);
  const uvCornerCount = dv.getUint32(36, true);
  const pvVertCount = dv.getUint32(40, true);
  const pvCornerCount = dv.getUint32(44, true);

  if (!Number.isFinite(baseScale) || baseScale <= 0 ||
      !Number.isFinite(pvIrradScale) || pvIrradScale <= 0 ||
      !Number.isFinite(pvDomScale) || pvDomScale <= 0) {
    throw new Error("Non-finite or non-positive H3B1 scale");
  }

  const entryCount = clusterCount + instanceCount;
  const baseBytes = baseSize * baseSize * 4;
  const dirBytes = 3 * dirSize * dirSize * 4;
  const expectedLen =
    48 +
    entryCount * 14 +
    baseBytes +
    dirBytes +
    uvVertCount * 4 +
    uvCornerCount * 2 +
    pvVertCount * 7 +
    pvCornerCount * 2 +
    probeCount * 33 * 4;
  if (raw.byteLength !== expectedLen) {
    throw new Error(`H3B1 byte length mismatch: got ${raw.byteLength}, expected ${expectedLen}`);
  }

  let off = 48;
  const entries = new Array(entryCount);
  let uvVertOff = 0;
  let uvCornerOff = 0;
  let pvVertOff = 0;
  let pvCornerOff = 0;
  let bakedTris = 0;
  let totalTris = 0;
  const modeCounts = [0, 0, 0, 0];
  const modeTris = [0, 0, 0, 0];

  for (let i = 0; i < entryCount; i++) {
    const mode = dv.getUint8(off);
    const entryFlags = dv.getUint8(off + 1);
    const meshIndex = dv.getUint16(off + 2, true);
    const probeIndex = dv.getInt16(off + 4, true);
    const vertCount = dv.getUint32(off + 6, true);
    const triCount = dv.getUint32(off + 10, true);
    off += 14;
    if (mode > 3) throw new Error(`Invalid H3B1 entry mode ${mode} at ${i}`);
    const entry = {
      mode,
      flags: entryFlags,
      meshIndex,
      probeIndex,
      vertCount,
      triCount,
      vertOffset: 0,
      cornerOffset: 0,
    };
    if (mode === BAKED_MODE.LIGHTMAP) {
      entry.vertOffset = uvVertOff;
      entry.cornerOffset = uvCornerOff;
      uvVertOff += vertCount;
      uvCornerOff += triCount * 3;
    } else if (mode === BAKED_MODE.PER_VERTEX) {
      entry.vertOffset = pvVertOff;
      entry.cornerOffset = pvCornerOff;
      pvVertOff += vertCount;
      pvCornerOff += triCount * 3;
    } else if (mode === BAKED_MODE.PROBE) {
      if (probeIndex < 0 || probeIndex >= probeCount) {
        throw new Error(`H3B1 probe index out of range: ${probeIndex}`);
      }
    }
    modeCounts[mode]++;
    modeTris[mode] += triCount;
    totalTris += triCount;
    if (mode !== BAKED_MODE.NONE) bakedTris += triCount;
    entries[i] = entry;
  }
  if (uvVertOff !== uvVertCount || uvCornerOff !== uvCornerCount ||
      pvVertOff !== pvVertCount || pvCornerOff !== pvCornerCount) {
    throw new Error("H3B1 pool offset sum mismatch");
  }

  const basePixels = new Uint8Array(raw, off, baseBytes);
  off += baseBytes;
  const dirPixels = new Uint8Array(raw, off, dirBytes);
  off += dirBytes;

  const uvU = readU16Array(dv, off, uvVertCount);
  off += uvVertCount * 2;
  const uvV = readU16Array(dv, off, uvVertCount);
  off += uvVertCount * 2;

  const uvIndices = new Uint16Array(uvCornerCount);
  for (let i = 0; i < entryCount; i++) {
    const e = entries[i];
    if (e.mode === BAKED_MODE.LIGHTMAP && e.triCount > 0) {
      decodeDeltaSlice(dv, off + e.cornerOffset * 2, e.triCount * 3, uvIndices, e.cornerOffset);
    }
  }
  off += uvCornerCount * 2;

  const pvR = new Uint8Array(raw, off, pvVertCount);
  const pvG = new Uint8Array(raw, off + pvVertCount, pvVertCount);
  const pvB = new Uint8Array(raw, off + pvVertCount * 2, pvVertCount);
  const pvA = new Uint8Array(raw, off + pvVertCount * 3, pvVertCount);
  off += pvVertCount * 4;
  const pvDomLuma = new Uint8Array(raw, off, pvVertCount);
  off += pvVertCount;
  const pvOctX = new Int8Array(raw, off, pvVertCount);
  const pvOctY = new Int8Array(raw, off + pvVertCount, pvVertCount);
  off += pvVertCount * 2;

  const pvIndices = new Uint16Array(pvCornerCount);
  for (let i = 0; i < entryCount; i++) {
    const e = entries[i];
    if (e.mode === BAKED_MODE.PER_VERTEX && e.triCount > 0) {
      decodeDeltaSlice(dv, off + e.cornerOffset * 2, e.triCount * 3, pvIndices, e.cornerOffset);
    }
  }
  off += pvCornerCount * 2;

  const probes = new Array(probeCount);
  for (let p = 0; p < probeCount; p++) {
    const arr = new Float32Array(33);
    for (let k = 0; k < 33; k++) {
      const val = dv.getFloat32(off + k * 4, true);
      if (!Number.isFinite(val)) throw new Error(`Non-finite H3B1 probe value at ${p}[${k}]`);
      arr[k] = val;
    }
    probes[p] = arr;
    off += 132;
  }

  return {
    version,
    flags,
    baseSize,
    dirSize,
    baseScale,
    pvIrradScale,
    pvDomScale,
    clusterCount,
    instanceCount,
    probeCount,
    entries,
    basePixels,
    dirPixels,
    uvU,
    uvV,
    uvIndices,
    pvR,
    pvG,
    pvB,
    pvA,
    pvDomLuma,
    pvOctX,
    pvOctY,
    pvIndices,
    probes,
    coverage: {
      totalTriangles: totalTris,
      bakedTriangles: bakedTris,
      bakedFraction: totalTris > 0 ? bakedTris / totalTris : 0,
      entryCounts: {
        none: modeCounts[0],
        lightmap: modeCounts[1],
        perVertex: modeCounts[2],
        probe: modeCounts[3],
      },
      triangleCounts: {
        none: modeTris[0],
        lightmap: modeTris[1],
        perVertex: modeTris[2],
        probe: modeTris[3],
      },
    },
  };
}

export function validateBakedAlignment(baked, h3r, meta) {
  if (!baked) throw new Error("Missing baked lighting payload");
  const clusters = meta.clusters || [];
  const transforms = h3r.transforms || [];
  if (baked.clusterCount !== clusters.length) {
    throw new Error(`Cluster count mismatch: baked=${baked.clusterCount}, meta=${clusters.length}`);
  }
  if (baked.instanceCount !== transforms.length) {
    throw new Error(`Instance count mismatch: baked=${baked.instanceCount}, h3r=${transforms.length}`);
  }
  for (let c = 0; c < clusters.length; c++) {
    const e = baked.entries[c];
    const mi = clusters[c];
    const mesh = h3r.meshes[mi];
    if (!mesh) throw new Error(`Missing H3R1 cluster mesh ${mi}`);
    if (e.meshIndex !== mi || e.triCount !== mesh.tCount) {
      throw new Error(
        `Cluster ${c} mismatch: baked=(mesh ${e.meshIndex}, tris ${e.triCount}) vs H3R1=(mesh ${mi}, tris ${mesh.tCount})`
      );
    }
  }
  for (let i = 0; i < transforms.length; i++) {
    const e = baked.entries[clusters.length + i];
    const mi = transforms[i].meshIdx;
    const mesh = h3r.meshes[mi];
    if (!mesh) throw new Error(`Missing H3R1 instance mesh ${mi}`);
    if (e.meshIndex !== mi || e.triCount !== mesh.tCount) {
      throw new Error(
        `Instance ${i} mismatch: baked=(mesh ${e.meshIndex}, tris ${e.triCount}) vs H3R1=(mesh ${mi}, tris ${mesh.tCount})`
      );
    }
  }
  return baked.coverage;
}

export function createBakedSurfaceAccessor(baked) {
  if (!baked) {
    return {
      enabled: false,
      entryCount: 0,
      getEntry: () => null,
      cornerKey: () => 0,
      writeCornerAttribs(out, outOff) {
        for (let i = 0; i < 8; i++) out[outOff + i] = 0;
      },
    };
  }
  const {
    entries, uvU, uvV, uvIndices,
    pvR, pvG, pvB, pvA, pvDomLuma, pvOctX, pvOctY, pvIndices,
    pvIrradScale, pvDomScale, probes,
  } = baked;
  const inv65535 = 1 / 65535;
  const inv255 = 1 / 255;

  return {
    enabled: true,
    entryCount: entries.length,
    getEntry(entryIdx) {
      return entryIdx >= 0 && entryIdx < entries.length ? entries[entryIdx] : null;
    },
    cornerKey(entryIdx, cornerIdx) {
      const e = entries[entryIdx];
      if (!e || e.triCount === 0) return 0;
      if (e.mode === BAKED_MODE.LIGHTMAP) return uvIndices[e.cornerOffset + cornerIdx];
      if (e.mode === BAKED_MODE.PER_VERTEX) return pvIndices[e.cornerOffset + cornerIdx];
      return 0;
    },
    writeCornerAttribs(out, outOff, entryIdx, cornerIdx, nx, ny, nz) {
      const e = entries[entryIdx];
      if (!e || e.mode === BAKED_MODE.NONE || e.triCount === 0) {
        for (let i = 0; i < 8; i++) out[outOff + i] = 0;
        return;
      }
      if (e.mode === BAKED_MODE.LIGHTMAP) {
        const vi = e.vertOffset + uvIndices[e.cornerOffset + cornerIdx];
        out[outOff] = uvU[vi] * inv65535;
        out[outOff + 1] = uvV[vi] * inv65535;
        out[outOff + 2] = 0;
        out[outOff + 3] = 1;
        out[outOff + 4] = 0;
        out[outOff + 5] = 0;
        out[outOff + 6] = 0;
        out[outOff + 7] = 0;
        return;
      }
      if (e.mode === BAKED_MODE.PER_VERTEX) {
        const vi = e.vertOffset + pvIndices[e.cornerOffset + cornerIdx];
        const a = pvA[vi] * inv255;
        const env = pvIrradScale * a * a;
        out[outOff] = pvR[vi] * inv255 * env;
        out[outOff + 1] = pvG[vi] * inv255 * env;
        out[outOff + 2] = pvB[vi] * inv255 * env;
        out[outOff + 3] = 2;
        decodeOctI8(pvOctX[vi], pvOctY[vi], out, outOff + 4);
        const dl = pvDomLuma[vi] * inv255;
        out[outOff + 7] = pvDomScale * dl * dl;
        return;
      }
      evaluateProbeSH3(probes[e.probeIndex], nx, ny, nz, out, outOff);
    },
  };
}

function sampleRgbaLayer(pixels, size, layerOffset, u, v, out) {
  const x = Math.max(0, Math.min(size - 1.0001, u * size - 0.5));
  const y = Math.max(0, Math.min(size - 1.0001, v * size - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, size - 1);
  const y1 = Math.min(y0 + 1, size - 1);
  const fx = x - x0;
  const fy = y - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = layerOffset + (y0 * size + x0) * 4;
  const i10 = layerOffset + (y0 * size + x1) * 4;
  const i01 = layerOffset + (y1 * size + x0) * 4;
  const i11 = layerOffset + (y1 * size + x1) * 4;
  for (let c = 0; c < 4; c++) {
    out[c] =
      (pixels[i00 + c] * w00 + pixels[i10 + c] * w10 + pixels[i01 + c] * w01 + pixels[i11 + c] * w11) / 255;
  }
}

export function sampleBakedLightmap(baked, u, v, nx, ny, nz) {
  const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
  const N = [nx * invLen, ny * invLen, nz * invLen];
  const t0 = [0, 0, 0, 0];
  const t1 = [0, 0, 0, 0];
  const t2 = [0, 0, 0, 0];
  const t3 = [0, 0, 0, 0];
  const dirStride = baked.dirSize * baked.dirSize * 4;
  sampleRgbaLayer(baked.basePixels, baked.baseSize, 0, u, v, t0);
  sampleRgbaLayer(baked.dirPixels, baked.dirSize, 0, u, v, t1);
  sampleRgbaLayer(baked.dirPixels, baked.dirSize, dirStride, u, v, t2);
  sampleRgbaLayer(baked.dirPixels, baked.dirSize, dirStride * 2, u, v, t3);

  const env = baked.baseScale * t0[3] * t0[3];
  const c0 = [t0[0] * env, t0[1] * env, t0[2] * env];
  const c1 = [(t1[0] * 2 - 1) * 2 * env, (t1[1] * 2 - 1) * 2 * env, (t1[2] * 2 - 1) * 2 * env];
  const c2 = [(t2[0] * 2 - 1) * 2 * env, (t2[1] * 2 - 1) * 2 * env, (t2[2] * 2 - 1) * 2 * env];
  const c3 = [(t3[0] * 2 - 1) * 2 * env, (t3[1] * 2 - 1) * 2 * env, (t3[2] * 2 - 1) * 2 * env];
  const dom = [t1[3] * 4 * env, t2[3] * 4 * env, t3[3] * 4 * env];

  const lx = -(c3[0] * LUMA_R + c3[1] * LUMA_G + c3[2] * LUMA_B);
  const ly = -(c1[0] * LUMA_R + c1[1] * LUMA_G + c1[2] * LUMA_B);
  const lz = c2[0] * LUMA_R + c2[1] * LUMA_G + c2[2] * LUMA_B;
  const ldLen = Math.hypot(lx, ly, lz);
  const L = ldLen > 1e-4 ? [lx / ldLen, ly / ldLen, lz / ldLen] : [0, 0, 1];
  const ndl = N[0] * L[0] + N[1] * L[1] + N[2] * L[2];
  const qScale = 0.04973592 * (3 * ndl * ndl - 1);
  const irrad = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const val =
      0.282095 * c0[ch] +
      0.325735271 * (-N[0] * c3[ch] - N[1] * c1[ch] + N[2] * c2[ch]) +
      qScale * dom[ch];
    irrad[ch] = val > 0 ? val : 0;
  }
  return { irrad, dom, domDir: L, env };
}

export function uploadBaked(gl, baked) {
  const baseTex = gl.createTexture();
  const dirTex = gl.createTexture();
  const enabled = !!(baked && baked.coverage.bakedTriangles > 0);

  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.bindTexture(gl.TEXTURE_2D, baseTex);
  if (enabled) {
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8, baked.baseSize, baked.baseSize, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, baked.basePixels
    );
  } else {
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0])
    );
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.bindTexture(gl.TEXTURE_2D_ARRAY, dirTex);
  if (enabled) {
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, baked.dirSize, baked.dirSize, 3, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, baked.dirPixels
    );
  } else {
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 3, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(12)
    );
  }
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const vbos = [];
  const baseScale = enabled ? baked.baseScale : 1;

  return {
    enabled,
    baseScale,
    coverage: baked ? baked.coverage : null,
    bind(glCtx, u) {
      glCtx.activeTexture(glCtx.TEXTURE0 + BAKED_BASE_UNIT);
      glCtx.bindTexture(glCtx.TEXTURE_2D, baseTex);
      if (u.u_bakedBase != null) glCtx.uniform1i(u.u_bakedBase, BAKED_BASE_UNIT);
      glCtx.activeTexture(glCtx.TEXTURE0 + BAKED_DIR_UNIT);
      glCtx.bindTexture(glCtx.TEXTURE_2D_ARRAY, dirTex);
      if (u.u_bakedDir != null) glCtx.uniform1i(u.u_bakedDir, BAKED_DIR_UNIT);
      if (u.u_bakedParams != null) glCtx.uniform2f(u.u_bakedParams, enabled ? 1 : 0, baseScale);
      glCtx.activeTexture(glCtx.TEXTURE0);
    },
    attachVertexBuffer(glCtx, vao, bakedFloats) {
      glCtx.bindVertexArray(vao);
      if (bakedFloats && bakedFloats.length > 0) {
        const vbo = glCtx.createBuffer();
        vbos.push(vbo);
        glCtx.bindBuffer(glCtx.ARRAY_BUFFER, vbo);
        glCtx.bufferData(glCtx.ARRAY_BUFFER, bakedFloats, glCtx.STATIC_DRAW);
        glCtx.enableVertexAttribArray(4);
        glCtx.vertexAttribPointer(4, 4, glCtx.FLOAT, false, 32, 0);
        glCtx.enableVertexAttribArray(5);
        glCtx.vertexAttribPointer(5, 4, glCtx.FLOAT, false, 32, 16);
      } else {
        glCtx.disableVertexAttribArray(4);
        glCtx.disableVertexAttribArray(5);
        glCtx.vertexAttrib4f(4, 0, 0, 0, 0);
        glCtx.vertexAttrib4f(5, 0, 0, 0, 0);
      }
      glCtx.bindVertexArray(null);
    },
    dispose(glCtx) {
      glCtx.deleteTexture(baseTex);
      glCtx.deleteTexture(dirTex);
      for (const vbo of vbos) glCtx.deleteBuffer(vbo);
      vbos.length = 0;
    },
  };
}
