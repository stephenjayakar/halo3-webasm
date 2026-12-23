import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { parseH3R1 } from "../web/src/packs.js";
import {
  BAKED_BASE_UNIT,
  BAKED_DIR_UNIT,
  BAKED_FS,
  BAKED_MODE,
  BAKED_UNIFORMS,
  BAKED_VS_BODY,
  BAKED_VS_DECL,
  createBakedSurfaceAccessor,
  decodeBaked,
  sampleBakedLightmap,
  uploadBaked,
  validateBakedAlignment,
} from "../web/src/baked.js";
import {
  ProbeSample,
  clusterAt,
  decodeBc3,
  decodeReflections,
  selectProbe,
} from "../web/src/reflections.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");
const OUT_DIR = path.join(ROOT, "work", "baked-test");
const BAKED_BUDGET_BYTES = 6_000_000;
const REFL_BUDGET_BYTES = 10_000_000;
const LUMA_R = 0.212656;
const LUMA_G = 0.715158;
const LUMA_B = 0.0721856;

function readArrayBuffer(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function loadBaseMaps() {
  const src = fs.readFileSync(path.join(ROOT, "tools", "base_maps.py"), "utf8");
  const maps = {};
  const re = /"([a-z0-9_]+)":\s*Map\("([^"]+)",\s*"([^"]+)",\s*(\d+)\)/g;
  for (const m of src.matchAll(re)) {
    maps[m[1]] = { name: m[2], scenario: m[3], id: Number(m[4]) };
  }
  assert.ok(Object.keys(maps).length === 11, `Expected 11 base maps, parsed ${Object.keys(maps).length}`);
  return maps;
}

function makeMockGl() {
  const log = { activeUnits: [], uniforms: {}, textures: 0, buffers: 0, attribs: [] };
  const gl = {
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    createTexture: () => ({ id: ++log.textures }),
    deleteTexture: () => {},
    createBuffer: () => ({ id: ++log.buffers }),
    deleteBuffer: () => {},
    pixelStorei: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    texImage3D: () => {},
    texParameteri: () => {},
    activeTexture: (u) => log.activeUnits.push(u - 0x84c0),
    uniform1i: (loc, v) => { log.uniforms[loc] = v; },
    uniform2f: (loc, a, b) => { log.uniforms[loc] = [a, b]; },
    bindVertexArray: () => {},
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: (loc) => log.attribs.push(["enable", loc]),
    disableVertexAttribArray: (loc) => log.attribs.push(["disable", loc]),
    vertexAttribPointer: (loc, size, _t, _n, stride, off) => log.attribs.push(["ptr", loc, size, stride, off]),
    vertexAttrib4f: (loc, x, y, z, w) => log.attribs.push(["const", loc, x, y, z, w]),
  };
  return { gl, log };
}

function verifyStaticContracts() {
  assert.ok(BAKED_BASE_UNIT >= 7 && BAKED_DIR_UNIT >= 7 && BAKED_BASE_UNIT !== BAKED_DIR_UNIT);
  assert.ok(BAKED_VS_DECL.includes("layout(location=4)") && BAKED_VS_DECL.includes("layout(location=5)"));
  assert.ok(BAKED_VS_BODY.includes("v_baked0") && BAKED_VS_BODY.includes("v_baked1"));
  assert.ok(BAKED_FS.includes("h3EvalBakedBsp") && BAKED_FS.includes("h3ShadeBspBaked"));
  assert.ok(BAKED_FS.includes("h3EvalBspLighting"));
  for (const name of BAKED_UNIFORMS) {
    assert.ok(BAKED_FS.includes(name), `BAKED_FS missing ${name}`);
  }
}

async function verifyBakedMap(key, info, meta, h3r) {
  const binPath = path.join(ASSETS, `${key}_baked.bin`);
  const jsonPath = path.join(ASSETS, `${key}_baked.json`);
  assert.ok(fs.existsSync(binPath), `Missing ${binPath}`);
  assert.ok(fs.existsSync(jsonPath), `Missing ${jsonPath}`);

  const binSize = fs.statSync(binPath).size;
  assert.ok(binSize > 0 && binSize <= BAKED_BUDGET_BYTES,
    `${key}_baked.bin (${binSize} B) exceeds ${BAKED_BUDGET_BYTES} B budget`);

  const manifest = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const baked = await decodeBaked(readArrayBuffer(binPath));
  const coverage = validateBakedAlignment(baked, h3r, meta);

  assert.equal(coverage.bakedFraction, 1.0, `${key}: expected 100% baked triangle coverage`);
  assert.equal(manifest.map, key);
  assert.equal(manifest.scenario_name, info.scenario);
  assert.equal(manifest.sizes.compressed_bytes, binSize);
  assert.equal(manifest.alignment.total_triangles, coverage.totalTriangles);
  assert.equal(manifest.alignment.bsp_vs_lmbsp_max_pos_diff, 0);
  assert.ok(manifest.accuracy.lightmap_vs_1024_corr >= 0.85,
    `${key}: low lightmap corr ${manifest.accuracy.lightmap_vs_1024_corr}`);
  assert.ok(manifest.spatial_stats.dynamic_range_p95_over_p5 > 1.5,
    `${key}: flat dynamic range ${manifest.spatial_stats.dynamic_range_p95_over_p5}`);

  const acc = createBakedSurfaceAccessor(baked);
  const mats = meta.materials;
  const attrBuf = new Float32Array(8);
  let assembledTris = 0;
  let lmSamples = 0;
  let lmPosSum = 0;
  let lmNegSum = 0;
  let pvSamples = 0;
  let probeSamples = 0;
  const modeSeen = new Set();

  const walkEntry = (entryIdx, mesh, xf) => {
    const entry = acc.getEntry(entryIdx);
    assert.ok(entry !== null, `${key}: missing baked entry ${entryIdx}`);
    if (!mesh || mesh.tCount === 0) {
      assert.equal(entry.triCount, 0);
      return;
    }
    let triOff = 0;
    for (const run of mesh.runs) {
      const m = mats[run.material];
      const skip = !m || m.name === "z_invis_lightquad";
      if (!skip) {
        const stride = Math.max(1, Math.floor(run.triCount / 24));
        for (let t = 0; t < run.triCount; t++) {
          assembledTris++;
          if (t % stride !== 0) continue;
          const base = (triOff + t) * 3;
          for (let k = 0; k < 3; k++) {
            const corner = base + k;
            const vi = mesh.indices[corner];
            const bk = acc.cornerKey(entryIdx, corner);
            assert.ok(Number.isInteger(bk) && bk >= 0);

            let nx = mesh.normals[vi * 3];
            let ny = mesh.normals[vi * 3 + 1];
            let nz = mesh.normals[vi * 3 + 2];
            if (xf) {
              const f = xf.fwd;
              const l = xf.left;
              const u = xf.up;
              const wx = nx * f[0] + ny * l[0] + nz * u[0];
              const wy = nx * f[1] + ny * l[1] + nz * u[1];
              const wz = nx * f[2] + ny * l[2] + nz * u[2];
              nx = wx; ny = wy; nz = wz;
            }
            const nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl; ny /= nl; nz /= nl;

            acc.writeCornerAttribs(attrBuf, 0, entryIdx, corner, nx, ny, nz);
            for (let c = 0; c < 8; c++) {
              assert.ok(Number.isFinite(attrBuf[c]), `${key}: non-finite baked attrib at entry ${entryIdx}`);
            }
            const expectedTag = entry.mode === BAKED_MODE.LIGHTMAP ? 1 : 2;
            assert.equal(Math.round(attrBuf[3]), expectedTag, `${key}: mode tag mismatch`);
            modeSeen.add(entry.mode);

            if (entry.mode === BAKED_MODE.LIGHTMAP) {
              const sPos = sampleBakedLightmap(baked, attrBuf[0], attrBuf[1], nx, ny, nz);
              const sNeg = sampleBakedLightmap(baked, attrBuf[0], attrBuf[1], -nx, -ny, -nz);
              lmPosSum += sPos.irrad[0] * LUMA_R + sPos.irrad[1] * LUMA_G + sPos.irrad[2] * LUMA_B;
              lmNegSum += sNeg.irrad[0] * LUMA_R + sNeg.irrad[1] * LUMA_G + sNeg.irrad[2] * LUMA_B;
              lmSamples++;
            } else if (entry.mode === BAKED_MODE.PER_VERTEX) {
              pvSamples++;
            } else if (entry.mode === BAKED_MODE.PROBE) {
              probeSamples++;
            }
          }
        }
      }
      triOff += run.triCount;
    }
  };

  for (let ci = 0; ci < meta.clusters.length; ci++) {
    walkEntry(ci, h3r.meshes[meta.clusters[ci]], null);
  }
  for (let ii = 0; ii < h3r.transforms.length; ii++) {
    const xf = h3r.transforms[ii];
    walkEntry(meta.clusters.length + ii, h3r.meshes[xf.meshIdx], xf);
  }
  assert.equal(assembledTris, coverage.totalTriangles, `${key}: assembled triangle count mismatch`);
  assert.ok(lmSamples > 0 && lmPosSum > lmNegSum,
    `${key}: expected directional lightmap response (+N ${lmPosSum.toFixed(2)} > -N ${lmNegSum.toFixed(2)})`);

  const { gl, log } = makeMockGl();
  const gpu = uploadBaked(gl, baked);
  assert.ok(gpu.enabled);
  const uLocs = Object.fromEntries(BAKED_UNIFORMS.map((n) => [n, n]));
  gpu.bind(gl, uLocs);
  assert.equal(log.uniforms.u_bakedBase, BAKED_BASE_UNIT);
  assert.equal(log.uniforms.u_bakedDir, BAKED_DIR_UNIT);
  assert.equal(log.uniforms.u_bakedParams[0], 1);
  gpu.attachVertexBuffer(gl, { vao: 1 }, new Float32Array(24));
  gpu.dispose(gl);

  return {
    bytes: binSize,
    mb: Number((binSize / 1e6).toFixed(3)),
    triangles: coverage.totalTriangles,
    modes: [...modeSeen].sort(),
    probes: baked.probeCount,
    lmCorr: manifest.accuracy.lightmap_vs_1024_corr,
    dynamicRange: manifest.spatial_stats.dynamic_range_p95_over_p5,
    samplesChecked: { lm: lmSamples, pv: pvSamples, probe: probeSamples },
  };
}

async function verifyReflectionsMap(key, meta, biped) {
  const binPath = path.join(ASSETS, `${key}_reflections.bin`);
  assert.ok(fs.existsSync(binPath), `Missing ${binPath}`);
  const binSize = fs.statSync(binPath).size;
  assert.ok(binSize > 0 && binSize <= REFL_BUDGET_BYTES,
    `${key}_reflections.bin (${binSize} B) exceeds ${REFL_BUDGET_BYTES} B budget`);

  const pack = await decodeReflections(readArrayBuffer(binPath));
  assert.equal(pack.groups.length, meta.clusters.length,
    `${key}: reflection cluster count ${pack.groups.length} != meta ${meta.clusters.length}`);
  assert.equal(clusterAt(pack, [1e6, 1e6, 1e6]), -1);
  assert.ok(pack.planes.every(Number.isFinite));

  for (const probe of pack.groups.flat()) {
    assert.ok(probe.index >= 0 && probe.index < pack.cubes.length);
    assert.equal(selectProbe(pack, probe.point)?.index, probe.index);
    assert.equal(selectProbe(pack, [1e6, 1e6, 1e6], probe), probe);
  }

  const eyeHeight = biped["standing camera height"];
  const radius = biped["bounding radius"];
  const eyes = meta.spawns.map(({ position: [x, y, z] }) => [x, y, z + eyeHeight]);
  assert.ok(eyes.length > 0, `${key}: no spawns in meta`);
  const selected = eyes.map((p) => selectProbe(pack, p)?.index);
  assert.ok(selected.every(Number.isInteger), `${key}: spawn failed probe selection`);

  if (key === "guardian") {
    assert.equal(pack.cubes.length, 26);
    assert.equal(pack.groups.length, 26);
    assert.deepEqual(selected.slice(0, 6), [20, 3, 3, 20, 3, 20]);
  } else if (key === "valhalla") {
    assert.equal(pack.cubes.length, 55);
    assert.equal(pack.groups.length, 26);
    assert.deepEqual(selected.slice(0, 6), [43, 1, 1, 43, 1, 43]);
  }

  let decodedFaces = 0;
  for (let ci = 0; ci < pack.cubes.length; ci++) {
    const cube = pack.cubes[ci];
    assert.equal(cube.at(-1).side, 32, `${key}: cube ${ci} lowest mip side != 32`);
    const top = cube[0];
    const pixels = decodeBc3(top.faces[0], top.side);
    assert.equal(pixels.length, top.side * top.side * 4);
    assert.ok(pixels.some((a, idx) => idx % 4 === 3 && a > 0), `${key}: cube ${ci} face 0 empty alpha`);
    decodedFaces++;
  }

  const sample = new ProbeSample();
  sample.update(pack, eyes[0], 0, radius);
  assert.equal(sample.current.index, selected[0]);
  const otherIdx = selected.findIndex((idx) => idx !== selected[0]);
  if (otherIdx >= 0) {
    sample.update(pack, eyes[otherIdx], 1 / 30, radius);
    assert.equal(sample.current.index, selected[otherIdx]);
    assert.equal(sample.last.index, selected[0]);
    for (let f = 1; f <= 120; f++) sample.update(pack, eyes[otherIdx], 1 / 30 + f / 120, radius);
    assert.equal(sample.blend, 1);
  }

  const corrupt = inflateSync(fs.readFileSync(binPath));
  corrupt.writeInt32LE(0, 24);
  await assert.rejects(decodeReflections(deflateSync(corrupt)), /partition/);

  return {
    bytes: binSize,
    mb: Number((binSize / 1e6).toFixed(3)),
    cubes: pack.cubes.length,
    clusters: pack.groups.length,
    nodes: pack.nodes.length / 3,
    spawnsVerified: eyes.length,
    facesSpotChecked: decodedFaces,
  };
}

async function main() {
  verifyStaticContracts();
  const baseMaps = loadBaseMaps();
  const requested = process.argv.slice(2);
  const keys = requested.length ? requested : Object.keys(baseMaps);
  for (const k of keys) {
    assert.ok(k in baseMaps, `Unknown map key '${k}'. Valid: ${Object.keys(baseMaps).join(", ")}`);
  }

  const sandboxPath = path.join(ASSETS, "sandbox_data.json");
  const biped = fs.existsSync(sandboxPath)
    ? JSON.parse(fs.readFileSync(sandboxPath, "utf8")).biped
    : { "standing camera height": 0.62, "bounding radius": 0.25 };

  const report = {};
  let totalBaked = 0;
  let totalRefl = 0;

  for (const key of keys) {
    const metaPath = path.join(ASSETS, `${key}_meta.json`);
    const renderPath = path.join(ASSETS, `${key}_render.bin`);
    assert.ok(fs.existsSync(metaPath), `Missing ${metaPath}`);
    assert.ok(fs.existsSync(renderPath), `Missing ${renderPath}`);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const h3r = await parseH3R1(readArrayBuffer(renderPath));

    const baked = await verifyBakedMap(key, baseMaps[key], meta, h3r);
    const reflections = await verifyReflectionsMap(key, meta, biped);
    totalBaked += baked.bytes;
    totalRefl += reflections.bytes;
    report[key] = { scenario: baseMaps[key].scenario, baked, reflections };
    console.log(
      `PASS ${key.padEnd(12)} | baked=${baked.mb.toFixed(3)} MB (${baked.triangles} tris, corr=${baked.lmCorr.toFixed(3)}, probes=${baked.probes}) ` +
      `| refl=${reflections.mb.toFixed(3)} MB (${reflections.cubes} cubes, ${reflections.clusters} cl, ${reflections.spawnsVerified} spawns)`
    );
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, "verify_map_baking.json"),
    JSON.stringify({ maps: report, totalBakedBytes: totalBaked, totalReflBytes: totalRefl }, null, 2) + "\n"
  );
  console.log(
    `verify_map_baking OK: ${keys.length} maps verified | ` +
    `total baked=${(totalBaked / 1e6).toFixed(3)} MB, total reflections=${(totalRefl / 1e6).toFixed(3)} MB`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
