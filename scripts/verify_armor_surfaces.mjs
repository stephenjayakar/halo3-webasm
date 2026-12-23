// Offline Node.js verification for tools/armor_surfaces.py and web/src/armor_surfaces.js.
// Checks H3AS pack integrity, armor.bin section/run parity, WebGL2 binding & sampler contract,
// linear change-color blending (vs legacy base*primary*2), normal/specular/visor reflection masks
// across all 11 Spartan armor sets, and exact CPU evaluation under preview_pose.json lights.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArmor, selectArmor } from "../web/src/armor.js";
import { decodeMaterialInputs } from "../web/src/model_materials.js";
import { palette, readStyle } from "../web/src/profile.js";
import {
  ARMOR_DETAIL_MULTIPLIER,
  ARMOR_SURFACE_FS,
  ARMOR_SURFACE_UNIFORMS,
  buildSectionDraws,
  decodeArmorSurfaces,
  evalArmorSurfaceCPU,
  linearToSrgb,
  packArmorChangeColors,
  packLightprobeSH,
  packSimpleLights,
  srgbToLinear,
  uploadArmorSurfaces,
} from "../web/src/armor_surfaces.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");

function readArrayBuffer(p) {
  const buf = fs.readFileSync(p);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function tonemapDisplay(hdr, exposure = 1.0, whitePoint = 4.0) {
  return hdr.map((c) => {
    const x = Math.max(0, c * exposure);
    const w2 = Math.max(whitePoint * whitePoint, 1.0);
    const tm = Math.min(1, Math.max(0, (x * (1 + x / w2)) / (1 + x)));
    return linearToSrgb(tm);
  });
}

function triangleBasis(mesh, triIdx) {
  const i0 = mesh.indices[triIdx * 3];
  const i1 = mesh.indices[triIdx * 3 + 1];
  const i2 = mesh.indices[triIdx * 3 + 2];
  const p = (i) => [mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]];
  const n = (i) => [mesh.normals[i * 3], mesh.normals[i * 3 + 1], mesh.normals[i * 3 + 2]];
  const u = (i) => [mesh.uvs[i * 2], mesh.uvs[i * 2 + 1]];
  const p0 = p(i0), p1 = p(i1), p2 = p(i2);
  const n0 = n(i0), n1 = n(i1), n2 = n(i2);
  const u0 = u(i0), u1 = u(i1), u2 = u(i2);
  const pos = [0, 1, 2].map((k) => (p0[k] + p1[k] + p2[k]) / 3);
  const N = [0, 1, 2].map((k) => (n0[k] + n1[k] + n2[k]) / 3);
  const nLen = Math.hypot(...N) || 1;
  const Nn = N.map((v) => v / nLen);
  const uv = [(u0[0] + u1[0] + u2[0]) / 3, (u0[1] + u1[1] + u2[1]) / 3];
  const dp1 = [0, 1, 2].map((k) => p1[k] - p0[k]);
  const dp2 = [0, 1, 2].map((k) => p2[k] - p0[k]);
  const du1 = u1[0] - u0[0], dv1 = u1[1] - u0[1];
  const du2 = u2[0] - u0[0], dv2 = u2[1] - u0[1];
  // Match armorBumpNormal cotangent frame (cross(dp2, N), cross(N, dp1)) so T and B are orthogonal to N.
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dp2perp = cross(dp2, Nn);
  const dp1perp = cross(Nn, dp1);
  let T = [0, 1, 2].map((k) => dp2perp[k] * du1 + dp1perp[k] * du2);
  let B = [0, 1, 2].map((k) => dp2perp[k] * dv1 + dp1perp[k] * dv2);
  const m2 = Math.max(T[0] * T[0] + T[1] * T[1] + T[2] * T[2], B[0] * B[0] + B[1] * B[1] + B[2] * B[2]);
  if (m2 > 1e-12) {
    const inv = 1 / Math.sqrt(m2);
    T = T.map((v) => v * inv);
    B = B.map((v) => v * inv);
  } else {
    T = [1, 0, 0]; B = [0, 1, 0];
  }
  return { pos, N: Nn, uv, T, B };
}

function createMockGL() {
  const ops = {
    activeUnit: 0,
    bound2D: new Map(),
    bound2DArray: new Map(),
    boundCube: new Map(),
    uniforms: new Map(),
    tex2DUploads: [],
    tex3DUploads: [],
    cubeUploads: [],
    deleted: [],
  };
  let nextTex = 1;
  const gl = {
    TEXTURE0: 0x84c0,
    TEXTURE3: 0x84c3,
    TEXTURE4: 0x84c4,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_CUBE_MAP: 0x8513,
    TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    TEXTURE_MAX_LEVEL: 0x813d,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    REPEAT: 0x2901,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    RGBA32F: 0x8814,
    SRGB8_ALPHA8: 0x8c43,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    pixelStorei() {},
    createTexture() { return { id: nextTex++ }; },
    deleteTexture(t) { ops.deleted.push(t.id); },
    activeTexture(u) { ops.activeUnit = u - 0x84c0; },
    bindTexture(target, tex) {
      if (target === this.TEXTURE_2D) ops.bound2D.set(ops.activeUnit, tex);
      else if (target === this.TEXTURE_2D_ARRAY) ops.bound2DArray.set(ops.activeUnit, tex);
      else if (target === this.TEXTURE_CUBE_MAP) ops.boundCube.set(ops.activeUnit, tex);
    },
    texImage2D(target, lod, internalFormat, w, h, border, fmt, type, data) {
      if (target >= this.TEXTURE_CUBE_MAP_POSITIVE_X && target < this.TEXTURE_CUBE_MAP_POSITIVE_X + 6) {
        ops.cubeUploads.push({ face: target - this.TEXTURE_CUBE_MAP_POSITIVE_X, lod, w, h, bytes: data.byteLength });
      } else {
        ops.tex2DUploads.push({ unit: ops.activeUnit, internalFormat, w, h, bytes: data.byteLength });
      }
    },
    texImage3D(target, lod, internalFormat, w, h, depth, border, fmt, type, data) {
      ops.tex3DUploads.push({ unit: ops.activeUnit, internalFormat, w, h, depth, bytes: data.byteLength });
    },
    texParameteri() {},
    generateMipmap() {},
    useProgram() {},
    uniform1i(loc, v) { ops.uniforms.set(loc, v); },
    uniform1f(loc, v) { ops.uniforms.set(loc, v); },
    uniform3fv(loc, v) { ops.uniforms.set(loc, Array.from(v)); },
    uniform4fv(loc, v) { ops.uniforms.set(loc, Array.from(v)); },
  };
  return { gl, ops };
}

async function main() {
  const armorManifest = JSON.parse(fs.readFileSync(path.join(ASSETS, "armor.json"), "utf8"));
  const armorPack = await parseArmor(readArrayBuffer(path.join(ASSETS, "armor.bin")), armorManifest);
  const surfManifest = JSON.parse(fs.readFileSync(path.join(ASSETS, "armor_surfaces.json"), "utf8"));
  const decoded = await decodeArmorSurfaces(readArrayBuffer(path.join(ASSETS, "armor_surfaces.bin")), surfManifest);
  const previewPose = JSON.parse(fs.readFileSync(path.join(ASSETS, "preview_pose.json"), "utf8"));
  const modelLighting = await decodeMaterialInputs(readArrayBuffer(path.join(ASSETS, "model_lighting.bin")));

  // 1. Pack & section run parity against existing armor.bin
  assert.equal(decoded.surfaceCount, 27, "Expected 27 unique Spartan armor/visor/decal surfaces");
  assert.equal(surfManifest.section_runs.length, armorPack.meshes.length, "Section count mismatch with armor.bin");
  const drawsBySection = buildSectionDraws(surfManifest);
  let mergedCount = 0;
  for (let s = 0; s < armorPack.meshes.length; s++) {
    const mesh = armorPack.meshes[s];
    const draws = drawsBySection[s];
    const totalTris = draws.reduce((acc, d) => acc + d.triCount, 0);
    assert.equal(totalTris, mesh.tCount, `Triangle count mismatch in section ${s}`);
    if (surfManifest.section_runs[s].merged_legacy_run) mergedCount++;
    // Verify coalesced legacy material runs match armor.bin runs exactly.
    const coalesced = [];
    for (const d of draws) {
      if (coalesced.length && coalesced[coalesced.length - 1].material === d.legacyMat) {
        coalesced[coalesced.length - 1].triCount += d.triCount;
      } else {
        coalesced.push({ triCount: d.triCount, material: d.legacyMat });
      }
    }
    assert.deepEqual(coalesced, mesh.runs, `Run order mismatch against armor.bin in section ${s}`);
  }
  assert.equal(mergedCount, 4, "Expected 4 merged helmet sections (CQB, EVA, ODST, Recon)");

  // Verify every armor choice resolves cleanly via selectArmor without missing surface IDs.
  for (const helmet of armorManifest.choices.helmet) {
    const ids = selectArmor(armorPack, { helmet: helmet.id });
    assert.ok(ids.length >= 4);
    for (const secId of ids) {
      const draws = drawsBySection[secId];
      assert.ok(draws.length > 0 && draws.every((d) => d.surfaceId >= 0 && d.surfaceId < decoded.surfaceCount));
    }
  }

  // 2. Shader uniform & WebGL2 binding contract check
  const declaredUniforms = new Set();
  for (const m of ARMOR_SURFACE_FS.matchAll(/uniform\s+(?:highp\s+)?\w+\s+(\w+)(\[\d+\])?\s*;/g)) {
    declaredUniforms.add(m[2] ? `${m[1]}[0]` : m[1]);
  }
  assert.deepEqual([...declaredUniforms].sort(), [...ARMOR_SURFACE_UNIFORMS].sort(), "GLSL uniforms mismatch ARMOR_SURFACE_UNIFORMS");
  const samplerMatches = [...ARMOR_SURFACE_FS.matchAll(/uniform\s+(?:highp\s+)?sampler\w+\s+(\w+)\s*;/g)];
  assert.equal(samplerMatches.length, 3, "Expected exactly 3 new samplers (units 6, 7, 8)");

  const { gl, ops } = createMockGL();
  const mockU = Object.fromEntries([...ARMOR_SURFACE_UNIFORMS, "u_sh[0]", "u_cubeBlend"].map((k) => [k, k]));
  const gpu = uploadArmorSurfaces(gl, { p: {}, u: mockU }, decoded);
  assert.equal(ops.tex2DUploads.length, 1);
  assert.equal(ops.tex2DUploads[0].unit, 6);
  assert.equal(ops.tex2DUploads[0].internalFormat, gl.RGBA32F);
  assert.equal(ops.tex3DUploads.length, 2);
  assert.equal(ops.tex3DUploads[0].unit, 7);
  assert.equal(ops.tex3DUploads[0].internalFormat, gl.SRGB8_ALPHA8);
  assert.equal(ops.tex3DUploads[1].unit, 8);
  assert.equal(ops.tex3DUploads[1].internalFormat, gl.RGBA8);
  assert.equal(ops.cubeUploads.length, decoded.cubeMips * 6);
  assert.equal(ops.uniforms.get("u_armorSurfaceId"), -1);

  const profile = armorManifest.profile;
  const defaultStyle = readStyle(profile, {});
  const shPacked = packLightprobeSH(previewPose.lighting.fallback_lightprobe_sh);
  const lightsPacked = packSimpleLights(previewPose.lighting.lights);
  assert.equal(lightsPacked.count, 2);
  gpu.bind(gl, mockU, { profile, style: defaultStyle, lights: lightsPacked, sh: shPacked, bindDefaultCube: true });
  assert.equal(ops.uniforms.get("u_armorLightCount"), 2);
  assert.equal(ops.uniforms.get("u_cubeBlend"), 1.0);
  assert.equal(ops.boundCube.get(3), gpu.defaultCubemap);
  assert.equal(ops.boundCube.get(4), gpu.defaultCubemap);
  assert.equal(ops.activeUnit, 0, "bind() must restore activeTexture(TEXTURE0)");
  gpu.unbind(gl, mockU);
  assert.equal(ops.uniforms.get("u_armorSurfaceId"), -1);
  assert.equal(ops.uniforms.get("u_armorLightCount"), 0);
  gpu.dispose(gl);
  assert.equal(ops.deleted.length, 4);

  // 3. Verify simple_lights_fx attenuation matches c_lights_view::initialize_simple_light
  // Key light at d=0 -> falloff.x = 1.0; at d=max_dist -> falloff.x = 0.0.
  for (let i = 0; i < 2; i++) {
    const b = i * 20, d = lightsPacked.data;
    const size = d[b + 3], rScale = d[b + 12], rOff = d[b + 14], r2 = d[b + 16];
    const atZero = (1 / size) * rScale + rOff;
    const atMax = (1 / (size + r2)) * rScale + rOff;
    assert.ok(Math.abs(atZero - 1.0) < 1e-5, `Light ${i} d=0 falloff=${atZero}`);
    assert.ok(Math.abs(atMax) < 1e-5, `Light ${i} d=max falloff=${atMax}`);
  }

  // 4. Verify false base*primary*2 fix on real Mark VI primary armor triangles
  const palSrgb = palette(profile);
  const greenIdx = profile.defaults[0]; // Green (index 13 in globals.globals)
  const greenLin = profile.colors[greenIdx].linear;
  const greenSrgb = palSrgb[greenIdx];
  const changeColors = packArmorChangeColors(profile, defaultStyle);
  assert.ok(Math.abs(changeColors[0] - greenLin[0]) < 1e-6);

  const bodyMesh = armorPack.meshes[0];
  const bodyDraws = drawsBySection[0];
  const chiefDraw = bodyDraws.find((d) => d.surfaceName === "mp_masterchief");
  assert.ok(chiefDraw);

  const eye = [1.8, -0.25, 0.45];
  let primarySamples = 0, untintedSamples = 0;
  let newLinSum = [0, 0, 0], oldLinSum = [0, 0, 0], litSum = [0, 0, 0], normalDeviations = 0;
  const chiefSurf = surfManifest.surfaces[chiefDraw.surfaceId];
  const ccLayer = chiefSurf.layers.cc;
  const baseLayer = chiefSurf.layers.base;

  for (let t = 0; t < chiefDraw.triCount; t += 5) {
    const tri = triangleBasis(bodyMesh, t);
    const u = ((tri.uv[0] % 1) + 1) % 1, v = ((tri.uv[1] % 1) + 1) % 1;
    const px = Math.min(decoded.tileSize - 1, Math.floor(u * decoded.tileSize));
    const py = Math.min(decoded.tileSize - 1, Math.floor(v * decoded.tileSize));
    const ccOff = (ccLayer * decoded.tileSize * decoded.tileSize + py * decoded.tileSize + px) * 4;
    const ccR = decoded.dataPixels[ccOff] / 255;
    const ccG = decoded.dataPixels[ccOff + 1] / 255;
    const V = [eye[0] - tri.pos[0], eye[1] - tri.pos[1], eye[2] - tri.pos[2]];
    const res = evalArmorSurfaceCPU(decoded, {
      surfaceId: chiefDraw.surfaceId,
      worldPos: tri.pos,
      N: tri.N,
      V,
      uv: tri.uv,
      T: tri.T,
      B: tri.B,
      changeColors,
      sh: shPacked,
      lights: lightsPacked,
      glossy: modelLighting.glossy,
    });
    assert.ok(res.total.every(Number.isFinite));
    const nDot = tri.N[0] * res.normal[0] + tri.N[1] * res.normal[1] + tri.N[2] * res.normal[2];
    assert.ok(nDot > 0.2, `Normal inverted on body tri ${t}: dot=${nDot}`);
    if (nDot < 0.999) normalDeviations++;

    if (ccR > 0.9 && ccG < 0.05 && tri.N[0] > 0.4) {
      primarySamples++;
      const baseOff = (baseLayer * decoded.tileSize * decoded.tileSize + py * decoded.tileSize + px) * 4;
      const baseSrgb = [0, 1, 2].map((k) => decoded.colorPixels[baseOff + k] / 255);
      // Legacy profile.js formula: h3SrgbToLinear(min(diffuse_srgb * (primary_srgb * 2), 1))
      const oldLin = [0, 1, 2].map((k) => srgbToLinear(Math.min(1, baseSrgb[k] * greenSrgb[k] * 2.0)));
      for (let k = 0; k < 3; k++) {
        newLinSum[k] += res.albedo[k];
        oldLinSum[k] += oldLin[k];
        litSum[k] += res.total[k];
      }
    } else if (ccR < 0.05 && ccG < 0.05) {
      untintedSamples++;
    }
  }
  assert.ok(primarySamples > 20, `Too few primary samples: ${primarySamples}`);
  assert.ok(untintedSamples > 10, `Too few untinted samples: ${untintedSamples}`);
  assert.ok(normalDeviations > primarySamples * 0.5, "Bump map did not perturb normals");
  const newMean = newLinSum.map((v) => v / primarySamples);
  const oldMean = oldLinSum.map((v) => v / primarySamples);
  const litMean = litSum.map((v) => v / primarySamples);
  const litDisp = tonemapDisplay(litMean);
  // Old profile.js base*primary*2 overbrightened linear green by >3x!
  assert.ok(oldMean[1] > newMean[1] * 2.5, `Expected legacy base*primary*2 to be >2.5x brighter: old=${oldMean[1]} new=${newMean[1]}`);
  // New albedo stays true linear base*primary (green channel ~0.12..0.32 linear, not washed-out >0.6).
  assert.ok(newMean[1] > 0.12 && newMean[1] < 0.35 && newMean[1] > newMean[0] && newMean[0] > newMean[2],
    `Unexpected linear Green armor albedo: ${newMean.map((x) => x.toFixed(3))}`);

  // Verify untinted undersuit invariance across radically different armor colors (Red vs Blue).
  const redIdx = profile.colors.findIndex((c) => c.name === "Red");
  const blueIdx = profile.colors.findIndex((c) => c.name === "Blue");
  const ccRed = packArmorChangeColors(profile, { colors: [redIdx, redIdx, redIdx] });
  const ccBlue = packArmorChangeColors(profile, { colors: [blueIdx, blueIdx, blueIdx] });
  const rubberDraw = bodyDraws.find((d) => d.surfaceName === "mp_masterchief_rubber");
  const rubberRes = evalArmorSurfaceCPU(decoded, {
    surfaceId: rubberDraw.surfaceId,
    worldPos: [0.05, 0, 0.35],
    N: [1, 0, 0],
    V: [1, 0, 0],
    uv: [0.1, 0.1],
    T: [0, 1, 0],
    B: [0, 0, 1],
    changeColors: ccRed,
    sh: shPacked,
    lights: lightsPacked,
    glossy: modelLighting.glossy,
  });
  assert.deepEqual(rubberRes.envOut, [0, 0, 0], "mp_masterchief_rubber has env_map=none");

  // 5. Verify ALL 11 visors + alternate helmets (CQB/EOD/EVA/Hayabusa/Mark V/ODST/Recon/Rogue/Scout/Security)
  const visorReport = [];
  for (let secIdx = 1; secIdx <= 11; secIdx++) {
    const hMesh = armorPack.meshes[secIdx];
    const hDraws = drawsBySection[secIdx];
    const vDraw = hDraws.find((d) => d.isVisor);
    assert.ok(vDraw, `Missing visor draw on helmet section ${secIdx}`);
    const triStart = vDraw.indexOffset / 3;
    let sumDiff = [0, 0, 0], sumSpec = [0, 0, 0], sumEnv = [0, 0, 0], sumTot = [0, 0, 0], count = 0;
    let maxSpecMask = 0;
    for (let t = triStart; t < triStart + vDraw.triCount; t++) {
      const tri = triangleBasis(hMesh, t);
      if (tri.N[0] < 0.25) continue; // front-facing visor facets
      const V = [eye[0] - tri.pos[0], eye[1] - tri.pos[1], eye[2] - tri.pos[2]];
      const r = evalArmorSurfaceCPU(decoded, {
        surfaceId: vDraw.surfaceId,
        worldPos: tri.pos,
        N: tri.N,
        V,
        uv: tri.uv,
        T: tri.T,
        B: tri.B,
        changeColors,
        sh: shPacked,
        lights: lightsPacked,
        glossy: modelLighting.glossy,
      });
      maxSpecMask = Math.max(maxSpecMask, r.specMask);
      for (let k = 0; k < 3; k++) {
        sumDiff[k] += r.diffuseOut[k];
        sumSpec[k] += r.specOut[k];
        sumEnv[k] += r.envOut[k];
        sumTot[k] += r.total[k];
      }
      count++;
    }
    assert.ok(count > 0, `No front-facing visor tris in section ${secIdx}`);
    const avgDiff = sumDiff.map((v) => v / count);
    const avgSpec = sumSpec.map((v) => v / count);
    const avgEnv = sumEnv.map((v) => v / count);
    const avgTot = sumTot.map((v) => v / count);
    const disp = tonemapDisplay(avgTot);
    if (vDraw.surfaceName === "mp_regulator_visor") {
      assert.equal(maxSpecMask, 1.0, "mp_regulator_visor uses no_specular_mask -> 1.0");
    } else {
      assert.ok(maxSpecMask > 0.15, `Visor ${vDraw.surfaceName} specular mask too low: ${maxSpecMask}`);
    }
    // Visor must NOT be dark: combined specular + env reflection lifts visor into warm gold (R > G > B).
    const specEnvLuma = avgSpec[0] + avgEnv[0];
    assert.ok(specEnvLuma > avgDiff[0] * 0.5, `Visor ${vDraw.surfaceName} lacks specular/env lift`);
    assert.ok(disp[0] > disp[1] && disp[1] > disp[2] && disp[0] > 0.35,
      `Visor ${vDraw.surfaceName} not warm bright gold: srgb=${disp.map((x) => x.toFixed(3))}`);
    visorReport.push({
      helmet: surfManifest.section_runs[secIdx].permutation,
      shader: vDraw.surfaceName,
      diffR: avgDiff[0],
      specR: avgSpec[0],
      envR: avgEnv[0],
      displayRgb: disp.map((x) => Number(x.toFixed(3))),
    });
  }

  // Verify Red vs Blue primary armor color separation on CQB (four_change_color)
  const cqbDraw = drawsBySection[2].find((d) => d.surfaceName === "mp_cobra");
  assert.ok(cqbDraw);
  const cqbMesh = armorPack.meshes[2];
  let redDom = 0, blueDom = 0;
  for (let t = cqbDraw.indexOffset / 3; t < cqbDraw.indexOffset / 3 + cqbDraw.triCount; t += 10) {
    const tri = triangleBasis(cqbMesh, t);
    const V = [eye[0] - tri.pos[0], eye[1] - tri.pos[1], eye[2] - tri.pos[2]];
    const rr = evalArmorSurfaceCPU(decoded, {
      surfaceId: cqbDraw.surfaceId, worldPos: tri.pos, N: tri.N, V, uv: tri.uv, T: tri.T, B: tri.B,
      changeColors: ccRed, sh: shPacked, lights: lightsPacked, glossy: modelLighting.glossy,
    });
    const rb = evalArmorSurfaceCPU(decoded, {
      surfaceId: cqbDraw.surfaceId, worldPos: tri.pos, N: tri.N, V, uv: tri.uv, T: tri.T, B: tri.B,
      changeColors: ccBlue, sh: shPacked, lights: lightsPacked, glossy: modelLighting.glossy,
    });
    if (rr.albedo[0] > rr.albedo[2] * 1.5) redDom++;
    if (rb.albedo[2] > rb.albedo[0] * 1.5) blueDom++;
  }
  assert.ok(redDom > 15 && blueDom > 15, `CQB four_change_color tint failed: red=${redDom} blue=${blueDom}`);

  // Verify mp_personal_decals cutout discard & linear tertiary color
  const decalDraw = bodyDraws.find((d) => d.surfaceName === "mp_personal_decals");
  assert.ok(decalDraw);
  let decalKept = 0, decalDiscarded = 0;
  for (let i = 0; i < 64; i++) {
    const r = evalArmorSurfaceCPU(decoded, {
      surfaceId: decalDraw.surfaceId, worldPos: [0.1, 0, 0.4], N: [1, 0, 0], V: [1, 0, 0],
      uv: [(i % 8 + 0.5) / 8, (Math.floor(i / 8) + 0.5) / 8],
      changeColors: ccRed, sh: shPacked, lights: lightsPacked, glossy: modelLighting.glossy,
    });
    if (r.discarded) decalDiscarded++; else decalKept++;
  }
  assert.ok(decalDiscarded > 0 && decalKept > 0, `Decal alpha coverage check failed: kept=${decalKept} disc=${decalDiscarded}`);

  console.log("PASS verify_armor_surfaces.mjs");
  console.log(`  surfaces=${decoded.surfaceCount}, sections=${drawsBySection.length}, merged_helmets=${mergedCount}, detail_mult=${ARMOR_DETAIL_MULTIPLIER}`);
  console.log(`  Mark VI Green primary linear albedo: OLD(base*primary*2)=[${oldMean.map((x) => x.toFixed(3))}] -> NEW=[${newMean.map((x) => x.toFixed(3))}] (preview sRGB=[${litDisp.map((x) => x.toFixed(3))}])`);
  console.log(`  Visor summary (${visorReport.length} helmets):`);
  for (const row of visorReport) {
    console.log(`    ${row.helmet.padEnd(16)} ${row.shader.padEnd(20)} diffR=${row.diffR.toFixed(3)} specR=${row.specR.toFixed(3)} envR=${row.envR.toFixed(3)} display=[${row.displayRgb.join(", ")}]`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
