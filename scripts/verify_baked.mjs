import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseH3R1 } from "../web/src/packs.js";
import { decodeSurfaces } from "../web/src/surfaces.js";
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");
const OUT_DIR = path.join(ROOT, "work", "baked-test");
const SIZE_LIMIT_BYTES = 2_000_000;
const LUMA_R = 0.212656;
const LUMA_G = 0.715158;
const LUMA_B = 0.0721856;

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

function readArrayBuffer(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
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
  assert(BAKED_BASE_UNIT >= 7 && BAKED_DIR_UNIT >= 7 && BAKED_BASE_UNIT !== BAKED_DIR_UNIT,
    `Spare texture units must start at >=7 and be distinct (got ${BAKED_BASE_UNIT}, ${BAKED_DIR_UNIT})`);
  assert(BAKED_VS_DECL.includes("layout(location=4)") && BAKED_VS_DECL.includes("layout(location=5)"),
    "BAKED_VS_DECL missing vertex attribute locations 4 and 5");
  assert(BAKED_VS_BODY.includes("v_baked0") && BAKED_VS_BODY.includes("v_baked1"),
    "BAKED_VS_BODY missing varying assignments");
  assert(BAKED_FS.includes("h3EvalBakedBsp") && BAKED_FS.includes("h3ShadeBspBaked"),
    "BAKED_FS missing h3EvalBakedBsp / h3ShadeBspBaked");
  assert(BAKED_FS.includes("h3EvalBspLighting"),
    "BAKED_FS must passthrough to existing h3EvalBspLighting when disabled or unbaked");
  for (const name of BAKED_UNIFORMS) {
    assert(BAKED_FS.includes(name), `BAKED_FS missing uniform ${name}`);
  }

  // Verify null/passthrough accessor and GPU binding
  const nullAcc = createBakedSurfaceAccessor(null);
  assert(!nullAcc.enabled && nullAcc.cornerKey(0, 0) === 0, "Null accessor must disable baked mode");
  const tmp = new Float32Array(8).fill(99);
  nullAcc.writeCornerAttribs(tmp, 0, 0, 0, 0, 0, 1);
  assert(tmp.every((v) => v === 0), "Null accessor must write zero passthrough attributes");

  const { gl, log } = makeMockGl();
  const gpuNull = uploadBaked(gl, null);
  assert(!gpuNull.enabled, "uploadBaked(gl, null) must report enabled=false");
  const uLocs = Object.fromEntries(BAKED_UNIFORMS.map((n) => [n, n]));
  gpuNull.bind(gl, uLocs);
  assert(log.uniforms.u_bakedBase === BAKED_BASE_UNIT && log.uniforms.u_bakedDir === BAKED_DIR_UNIT,
    "Null bind must still bind valid texture units >= 7");
  assert(log.uniforms.u_bakedParams[0] === 0, "Null bind must set u_bakedParams.x = 0 for passthrough");
  gpuNull.attachVertexBuffer(gl, { vao: 1 }, null);
  assert(log.attribs.some((a) => a[0] === "const" && a[1] === 4 && a[5] === 0),
    "Null VBO attach must set static attribute 4 to passthrough zero");
  gpuNull.dispose(gl);
}

async function verifyMap(level) {
  const binPath = path.join(ASSETS, `${level}_baked.bin`);
  const jsonPath = path.join(ASSETS, `${level}_baked.json`);
  const h3rPath = path.join(ASSETS, `${level}_render.bin`);
  const metaPath = path.join(ASSETS, `${level}_meta.json`);

  assert(fs.existsSync(binPath), `Missing ${binPath}`);
  assert(fs.existsSync(jsonPath), `Missing ${jsonPath}`);
  const binSize = fs.statSync(binPath).size;
  assert(binSize > 0 && binSize < SIZE_LIMIT_BYTES,
    `${level}_baked.bin size ${binSize} exceeds budget ${SIZE_LIMIT_BYTES}`);

  const manifest = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const [h3r, baked] = await Promise.all([
    parseH3R1(readArrayBuffer(h3rPath)),
    decodeBaked(readArrayBuffer(binPath)),
  ]);

  const coverage = validateBakedAlignment(baked, h3r, meta);
  assert(coverage.bakedFraction === 1.0,
    `${level}: expected 100% non-empty baked triangle coverage, got ${coverage.bakedFraction}`);
  assert(manifest.sizes.compressed_bytes === binSize,
    `${level}: manifest compressed_bytes mismatch (${manifest.sizes.compressed_bytes} vs ${binSize})`);
  assert(manifest.alignment.total_triangles === coverage.totalTriangles,
    `${level}: manifest triangle count mismatch`);
  assert(manifest.alignment.bsp_vs_lmbsp_max_pos_diff === 0,
    `${level}: expected exact 0.0 BSP vs LMBSP position diff`);

  const acc = createBakedSurfaceAccessor(baked);
  const mats = meta.materials;
  const surfaces = await decodeSurfaces(readArrayBuffer(path.join(ASSETS,level+"_surfaces.bin")),mats.length);
  const opqBaked = [];
  const trnBaked = [];
  let seamSplitsExercised = 0;
  let totalAssembledTris = 0;
  const allLumas = [];
  let lmPosSum = 0;
  let lmNegSum = 0;
  let lmSampleCount = 0;
  const sharedMeshLumas = new Map();
  const attrBuf = new Float32Array(8);

  const processEntry = (entryIdx, mesh, xf, isInstance) => {
    const entry = acc.getEntry(entryIdx);
    assert(entry !== null, `${level}: missing entry ${entryIdx}`);
    if (!mesh || mesh.tCount === 0) {
      assert(entry.triCount === 0, `${level}: empty mesh expected triCount=0`);
      return;
    }
    const opqMap = new Map();
    const trnMap = new Map();
    const viToBakedKeys = new Map();
    let instLumaSum = 0;
    let instVerts = 0;

    let triOff = 0;
    for (const run of mesh.runs) {
      const m = mats[run.material];
      const skip = !m || m.name === "z_invis_lightquad";
      const isTrans = !skip && (m.water || surfaces.params[4*(run.material*surfaces.columns+5)+1] !== 0);
      if (!skip) {
        const vMap = isTrans ? trnMap : opqMap;
        const dstBaked = isTrans ? trnBaked : opqBaked;
        for (let t = 0; t < run.triCount; t++) {
          const base = (triOff + t) * 3;
          totalAssembledTris++;
          for (let k = 0; k < 3; k++) {
            const corner = base + k;
            const vi = mesh.indices[corner];
            const bk = acc.cornerKey(entryIdx, corner);
            const prevBk = viToBakedKeys.get(vi);
            if (prevBk === undefined) viToBakedKeys.set(vi, bk);
            else if (prevBk !== bk && prevBk !== -1) {
              seamSplitsExercised++;
              viToBakedKeys.set(vi, -1);
            }
            const key = (vi * 65536 + bk) * mats.length + run.material;
            if (!vMap.has(key)) {
              const dstIdx = dstBaked.length / 8;
              vMap.set(key, dstIdx);
              const nx0 = mesh.normals[vi * 3];
              const ny0 = mesh.normals[vi * 3 + 1];
              const nz0 = mesh.normals[vi * 3 + 2];
              let wnx = nx0;
              let wny = ny0;
              let wnz = nz0;
              if (xf) {
                const f = xf.fwd;
                const l = xf.left;
                const u = xf.up;
                wnx = nx0 * f[0] + ny0 * l[0] + nz0 * u[0];
                wny = nx0 * f[1] + ny0 * l[1] + nz0 * u[1];
                wnz = nx0 * f[2] + ny0 * l[2] + nz0 * u[2];
              }
              acc.writeCornerAttribs(attrBuf, 0, entryIdx, corner, wnx, wny, wnz);
              for (let c = 0; c < 8; c++) {
                assert(Number.isFinite(attrBuf[c]), `${level}: non-finite attr at entry ${entryIdx} corner ${corner}`);
                dstBaked.push(attrBuf[c]);
              }
              let lum = 0;
              if (entry.mode === BAKED_MODE.LIGHTMAP) {
                assert(attrBuf[3] === 1, `${level}: mode 1 must set coverage flag 1.0`);
                assert(attrBuf[0] >= 0 && attrBuf[0] <= 1 && attrBuf[1] >= 0 && attrBuf[1] <= 1,
                  `${level}: lightmap UV out of [0,1]`);
                const sPos = sampleBakedLightmap(baked, attrBuf[0], attrBuf[1], wnx, wny, wnz);
                const sNeg = sampleBakedLightmap(baked, attrBuf[0], attrBuf[1], -wnx, -wny, -wnz);
                for (let ch = 0; ch < 3; ch++) {
                  assert(Number.isFinite(sPos.irrad[ch]) && sPos.irrad[ch] >= 0,
                    `${level}: invalid sampled lightmap irradiance`);
                }
                lum = sPos.irrad[0] * LUMA_R + sPos.irrad[1] * LUMA_G + sPos.irrad[2] * LUMA_B;
                const lumNeg = sNeg.irrad[0] * LUMA_R + sNeg.irrad[1] * LUMA_G + sNeg.irrad[2] * LUMA_B;
                lmPosSum += lum;
                lmNegSum += lumNeg;
                lmSampleCount++;
              } else {
                assert(attrBuf[3] === 2, `${level}: mode ${entry.mode} must set coverage flag 2.0`);
                assert(attrBuf[0] >= 0 && attrBuf[1] >= 0 && attrBuf[2] >= 0,
                  `${level}: negative per-vertex/probe irradiance`);
                const dLen = Math.hypot(attrBuf[4], attrBuf[5], attrBuf[6]);
                assert(dLen > 0.95 && dLen < 1.05, `${level}: non-unit dominant dir len=${dLen}`);
                assert(attrBuf[7] >= 0, `${level}: negative dominant light luma`);
                lum = attrBuf[0] * LUMA_R + attrBuf[1] * LUMA_G + attrBuf[2] * LUMA_B;
              }
              allLumas.push(lum);
              instLumaSum += lum;
              instVerts++;
            }
          }
        }
      }
      triOff += run.triCount;
    }
    assert(triOff === mesh.tCount, `${level}: run triCount sum mismatch`);
    if (isInstance && instVerts > 0) {
      const list = sharedMeshLumas.get(entry.meshIndex) || [];
      list.push(instLumaSum / instVerts);
      sharedMeshLumas.set(entry.meshIndex, list);
    }
  };

  for (let c = 0; c < meta.clusters.length; c++) {
    processEntry(c, h3r.meshes[meta.clusters[c]], null, false);
  }
  for (let i = 0; i < h3r.transforms.length; i++) {
    const xf = h3r.transforms[i];
    processEntry(meta.clusters.length + i, h3r.meshes[xf.meshIdx], xf, true);
  }

  assert(totalAssembledTris === coverage.totalTriangles,
    `${level}: assembled tris ${totalAssembledTris} != H3B1 total ${coverage.totalTriangles}`);
  assert(seamSplitsExercised > 500,
    `${level}: expected seam splits preserved across H3R1 vertices, got ${seamSplitsExercised}`);

  allLumas.sort((a, b) => a - b);
  const p5 = percentile(allLumas, 5);
  const p50 = percentile(allLumas, 50);
  const p95 = percentile(allLumas, 95);
  const maxLuma = allLumas[allLumas.length - 1];
  const contrastRatio = p95 / Math.max(p5, 1e-4);
  assert(contrastRatio > 20, `${level}: spatial contrast p95/p5 too low (${contrastRatio.toFixed(2)})`);
  assert(p95 > 0.5 && p5 < 0.05, `${level}: unexpected irradiance range p5=${p5}, p95=${p95}`);

  const lmPosMean = lmPosSum / Math.max(lmSampleCount, 1);
  const lmNegMean = lmNegSum / Math.max(lmSampleCount, 1);
  const dirRatio = lmPosMean / Math.max(lmNegMean, 1e-5);
  assert(dirRatio > 3.0, `${level}: directional SH contrast too low (+N=${lmPosMean}, -N=${lmNegMean})`);

  let sharedMeshCount = 0;
  let sharedDistinctCount = 0;
  let maxSharedSpan = 0;
  for (const vals of sharedMeshLumas.values()) {
    if (vals.length > 1) {
      sharedMeshCount++;
      const span = Math.max(...vals) - Math.min(...vals);
      if (span > 1e-3) sharedDistinctCount++;
      if (span > maxSharedSpan) maxSharedSpan = span;
    }
  }
  assert(sharedMeshCount > 20 && sharedDistinctCount / sharedMeshCount > 0.85,
    `${level}: shared meshes must retain distinct per-instance baked lighting (${sharedDistinctCount}/${sharedMeshCount})`);
  assert(maxSharedSpan > 0.1, `${level}: shared-mesh instance luma span too small (${maxSharedSpan})`);

  // Verify mock WebGL2 upload & binding path
  const { gl, log } = makeMockGl();
  const gpu = uploadBaked(gl, baked);
  assert(gpu.enabled && gpu.baseScale === baked.baseScale, `${level}: uploadBaked enabled check failed`);
  const uLocs = Object.fromEntries(BAKED_UNIFORMS.map((n) => [n, n]));
  gpu.bind(gl, uLocs);
  assert(log.uniforms.u_bakedBase === BAKED_BASE_UNIT && log.uniforms.u_bakedDir === BAKED_DIR_UNIT,
    `${level}: GPU texture unit binding mismatch`);
  assert(log.uniforms.u_bakedParams[0] === 1 && Math.abs(log.uniforms.u_bakedParams[1] - baked.baseScale) < 1e-6,
    `${level}: u_bakedParams mismatch`);
  gpu.attachVertexBuffer(gl, { vao: 1 }, new Float32Array(opqBaked));
  assert(log.attribs.some((a) => a[0] === "ptr" && a[1] === 4 && a[2] === 4 && a[3] === 32 && a[4] === 0),
    `${level}: attribute 4 pointer mismatch`);
  assert(log.attribs.some((a) => a[0] === "ptr" && a[1] === 5 && a[2] === 4 && a[3] === 32 && a[4] === 16),
    `${level}: attribute 5 pointer mismatch`);
  gpu.dispose(gl);

  const summary = {
    map: level,
    bin_bytes: binSize,
    bin_mb: Number((binSize / 1e6).toFixed(4)),
    total_triangles: totalAssembledTris,
    coverage,
    opaque_verts: opqBaked.length / 8,
    translucent_verts: trnBaked.length / 8,
    seam_splits_exercised: seamSplitsExercised,
    irradiance_luma: {
      p5: Number(p5.toFixed(6)),
      median: Number(p50.toFixed(6)),
      p95: Number(p95.toFixed(6)),
      max: Number(maxLuma.toFixed(6)),
      contrast_p95_over_p5: Number(contrastRatio.toFixed(2)),
    },
    lightmap_directional: {
      samples: lmSampleCount,
      mean_pos_normal: Number(lmPosMean.toFixed(6)),
      mean_neg_normal: Number(lmNegMean.toFixed(6)),
      pos_over_neg_ratio: Number(dirRatio.toFixed(2)),
    },
    shared_meshes: {
      count: sharedMeshCount,
      distinct_lit: sharedDistinctCount,
      max_luma_span: Number(maxSharedSpan.toFixed(6)),
    },
  };
  console.log(
    `PASS ${level}: ${(binSize / 1e6).toFixed(3)} MB, tris=${totalAssembledTris} (100% baked), ` +
    `seams=${seamSplitsExercised}, p95/p5=${contrastRatio.toFixed(1)}x, +N/-N=${dirRatio.toFixed(1)}x, ` +
    `shared_meshes=${sharedDistinctCount}/${sharedMeshCount} distinct (maxSpan=${maxSharedSpan.toFixed(3)})`
  );
  return summary;
}

async function main() {
  verifyStaticContracts();
  const results = [];
  for (const level of ["guardian", "valhalla"]) {
    results.push(await verifyMap(level));
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, "verify_report.json"),
    JSON.stringify({ ok: true, maps: results }, null, 2) + "\n",
    "utf8"
  );
  console.log("ALL BAKED LIGHTING CHECKS PASSED.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
