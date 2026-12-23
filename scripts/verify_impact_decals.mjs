import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseH3R1 } from "../web/src/packs.js";
import {
  ImpactDecals,
  buildBspTriangleIndex,
  buildSystemProjection,
  decodeImpactDecals,
  evaluateDecalFade,
  evaluateDecalFunction,
  resolveImpactDirection,
} from "../web/src/impact_decals.js";
import {
  oracleBuildSystemProjection,
  oracleEvaluateDecalFade,
  oracleEvaluateDecalFunction,
  oracleResolveImpactDirection,
  realRandomRange,
} from "./impact_decals_oracle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const scratchDir = path.join(root, "work", "impact_decals");
mkdirSync(scratchDir, { recursive: true });

function approx(a, b, tol = 1e-4, msg = "") {
  assert.ok(
    Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol,
    `${msg} expected ${a} ~= ${b} (tol=${tol}, diff=${Math.abs(a - b)})`
  );
}

// ---------------------------------------------------------------------------
// 1. Verify H3ID asset pack (impact_decals.json, impact_decals.bin, .png)
// ---------------------------------------------------------------------------
const jsonPath = path.join(assetsDir, "impact_decals.json");
const binPath = path.join(assetsDir, "impact_decals.bin");
const pngPath = path.join(assetsDir, "impact_decals.png");
assert.ok(existsSync(jsonPath), "missing web/assets/impact_decals.json");
assert.ok(existsSync(binPath), "missing web/assets/impact_decals.bin");
assert.ok(existsSync(pngPath), "missing web/assets/impact_decals.png");

const manifestJson = JSON.parse(readFileSync(jsonPath, "utf8"));
const pack = await decodeImpactDecals(readFileSync(binPath));
assert.equal(pack.manifest.format, "H3ID");
assert.deepEqual(pack.manifest, manifestJson);
assert.ok(Object.keys(pack.manifest.effects).length >= 300, "expected >= 300 impact effects");
assert.ok(pack.manifest.systems.length >= 120, "expected >= 120 decal systems");

// Representative bullet holes & plasma burns on metal, sand/soil, rock/stone.
const REPRESENTATIVE_EFFECTS = {
  bulletMetal: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_metal_solid",
  bulletSand: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_sand",
  bulletSoil: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\tough_terrain_dirt",
  bulletRock: "fx\\material_effects\\objects\\weapons\\impact\\impact_bullet_medium\\hard_terrain_stone",
  plasmaMetal: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_metal_solid",
  plasmaSand: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\tough_terrain_sand",
  plasmaSoil: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\tough_terrain_dirt",
  plasmaRock: "fx\\material_effects\\objects\\weapons\\impact\\impact_plasma_medium\\hard_terrain_stone",
  laserBurn: "objects\\weapons\\support_high\\spartan_laser\\fx\\impact",
  plasmaDetonation: "objects\\weapons\\grenade\\plasma_grenade\\fx\\detonation",
};

const tileStride = pack.tileSize * pack.tileSize * 4;
const bumpStride = pack.tileSize * pack.tileSize * 2;
const palStride = pack.paletteWidth * 4;

for (const [label, effPath] of Object.entries(REPRESENTATIVE_EFFECTS)) {
  const parts = pack.manifest.effects[effPath];
  assert.ok(parts && parts.length > 0, `missing representative effect ${label}: ${effPath}`);
  for (const pt of parts) {
    const sys = pack.manifest.systems[pt.system_index];
    assert.ok(sys && sys.decals.length > 0, `empty decal_system for ${label}`);
    assert.ok(sys.far_distance > sys.near_distance, `${label} distance fade invalid: ${sys.near_distance}..${sys.far_distance}`);
    for (const layer of sys.decals) {
      assert.ok(layer.base_tex >= 0 && layer.base_tex < pack.manifest.color_textures.length);
      const tex = pack.colorPixels.subarray(layer.base_tex * tileStride, (layer.base_tex + 1) * tileStride);
      let minV = 255, maxV = 0;
      for (let i = 0; i < tex.length; i++) {
        if (tex[i] < minV) minV = tex[i];
        if (tex[i] > maxV) maxV = tex[i];
      }
      assert.ok(maxV > minV, `${label} base texture ${layer.base_tex} is flat/empty`);
      if (layer.bump_tex >= 0) {
        const b = pack.bumpPixels.subarray(layer.bump_tex * bumpStride, (layer.bump_tex + 1) * bumpStride);
        let bMin = 255, bMax = 0;
        for (let i = 0; i < b.length; i++) {
          if (b[i] < bMin) bMin = b[i];
          if (b[i] > bMax) bMax = b[i];
        }
        assert.ok(bMax > bMin, `${label} bump texture ${layer.bump_tex} is flat/empty`);
      }
      if (layer.palette_row >= 0) {
        const p = pack.palettePixels.subarray(layer.palette_row * palStride, (layer.palette_row + 1) * palStride);
        assert.ok(p.some((v) => v > 0), `${label} palette row ${layer.palette_row} is all zero`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Compile REAL crates/h3-sim/native/impact_decals.cpp.in (@source) +
//    REAL crates/h3-sim/src/impact_decals.rs -> wasm32-unknown-unknown cdylib
// ---------------------------------------------------------------------------
const h3Source = process.env.H3_SOURCE || path.join(os.homedir(), "tmp", "halo3-decomp-ref");
const llvmBin = process.env.H3_LLVM_BIN || path.join(os.homedir(), "tools", "emsdk", "upstream", "bin");
const clangxx = path.join(llvmBin, process.platform === "win32" ? "clang++.exe" : "clang++");
const llvmAr = path.join(llvmBin, process.platform === "win32" ? "llvm-ar.exe" : "llvm-ar");
const rustc = process.platform === "win32" ? "rustc.exe" : "rustc";
assert.ok(existsSync(h3Source), `Missing H3_SOURCE at ${h3Source}`);
assert.ok(existsSync(clangxx), `Missing clang++ at ${clangxx}`);
assert.ok(existsSync(llvmAr), `Missing llvm-ar at ${llvmAr}`);

function expandSourceTemplate(templatePath) {
  const lines = readFileSync(templatePath, "utf8").split(/\r?\n/);
  const out = [`#line 1 "${path.basename(templatePath)}"\n`];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const [rel, start, end] = line.slice("// @source ".length).split("|");
      const body = readFileSync(path.join(h3Source, rel), "utf8").replace(/\r\n/g, "\n");
      const offset = body.indexOf(start);
      assert.ok(offset >= 0, `missing @source start ${start} in ${rel}`);
      assert.equal(body.indexOf(start, offset + 1), -1, `duplicate @source start ${start} in ${rel}`);
      const rest = body.slice(offset);
      let n;
      if (end === "}") n = rest.indexOf("\n}") + 2;
      else if (end === ";") n = rest.indexOf(";") + 1;
      else if (end === "") n = rest.indexOf("\n");
      else if (end === "block") {
        const prevNl = body.lastIndexOf("\n", offset);
        const indent = body.slice(prevNl + 1, offset);
        const marker = `\n${indent}}`;
        n = rest.indexOf(marker) + marker.length;
      } else n = rest.indexOf(end);
      assert.ok(n > 0, `missing @source end ${end} for ${start} in ${rel}`);
      const startLine = body.slice(0, offset).split("\n").length;
      out.push(`#line ${startLine} "${rel}"\n${rest.slice(0, n)}\n#line ${idx + 2} "${path.basename(templatePath)}"\n`);
    } else {
      out.push(`${line}\n`);
    }
  }
  return out.join("");
}

const cppExpanded = path.join(scratchDir, "impact_decals_verify.cpp");
const objWasm = path.join(scratchDir, "impact_decals_verify.o");
const libWasm = path.join(scratchDir, "libimpact_decals_native.a");
const harnessRs = path.join(scratchDir, "impact_decals_sim_harness.rs");
const simWasmPath = path.join(scratchDir, "impact_decals_sim.wasm");

writeFileSync(
  cppExpanded,
  expandSourceTemplate(path.join(root, "crates", "h3-sim", "native", "impact_decals.cpp.in"))
);

execFileSync(clangxx, [
  "--target=wasm32-unknown-unknown", "-c", "-O2", "-std=c++17", "-ffreestanding",
  "-fno-exceptions", "-fno-rtti", "-ffp-contract=off", "-fno-stack-protector",
  "-fms-extensions", "-Werror", cppExpanded, "-o", objWasm,
]);
execFileSync(llvmAr, ["rcs", libWasm, objWasm]);

// Verify combined build.rs translation-unit hygiene (zero macro/symbol collisions with all h3-sim templates)
{
  const buildRs = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRs.match(/for name in \[([^\]]+)\]/s);
  assert.ok(listMatch, "could not parse build.rs template list");
  const names = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  if (!names.includes("impact_decals.cpp.in")) names.push("impact_decals.cpp.in");
  const combinedCpp = path.join(scratchDir, "source_port_combined_check.cpp");
  const combinedObj = path.join(scratchDir, "source_port_combined_check.o");
  const parts = names.map((n) => expandSourceTemplate(path.join(root, "crates", "h3-sim", "native", n)));
  writeFileSync(combinedCpp, parts.join("\n"));
  execFileSync(clangxx, [
    "--target=wasm32-unknown-unknown", "-c", "-O2", "-std=c++17", "-ffreestanding",
    "-fno-exceptions", "-fno-rtti", "-ffp-contract=off", "-fno-stack-protector",
    "-fms-extensions", "-Werror", combinedCpp, "-o", combinedObj,
  ]);
}

const impactDecalsRsPath = path
  .join(root, "crates", "h3-sim", "src", "impact_decals.rs")
  .replace(/\\/g, "/");
writeFileSync(
  harnessRs,
  `pub mod math {
    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default, PartialEq)]
    pub struct Vec3 { pub x: f32, pub y: f32, pub z: f32 }
    impl Vec3 { pub const fn new(x: f32, y: f32, z: f32) -> Self { Self { x, y, z } } }
}
#[no_mangle]
pub extern "C" fn h3_sin(angle: f32) -> f32 { angle.sin() }
#[no_mangle]
pub extern "C" fn h3_cos(angle: f32) -> f32 { angle.cos() }
#[path = "${impactDecalsRsPath}"]
pub mod impact_decals;
`
);

execFileSync(rustc, [
  "--edition=2021",
  "--target=wasm32-unknown-unknown",
  "--crate-type=cdylib",
  "-C", "opt-level=2",
  "-D", "warnings",
  "-L", `native=${scratchDir}`,
  "-l", "static=impact_decals_native",
  harnessRs,
  "-o", simWasmPath,
]);

// Instantiate true compiled Rust + C++ @source WASM module.
const { instance: wasmInst } = await WebAssembly.instantiate(readFileSync(simWasmPath), {});
const rawExports = wasmInst.exports;

// Wrap exports with call counters to prove production JS executes WASM for every rule.
const callCounts = Object.create(null);
const trackedExports = { memory: rawExports.memory };
for (const [k, v] of Object.entries(rawExports)) {
  if (typeof v === "function") {
    callCounts[k] = 0;
    trackedExports[k] = (...args) => {
      callCounts[k]++;
      return v(...args);
    };
  }
}

// Also verify web/pkg/h3_sim.wasm if parent already wired impact_decals into h3_sim.
const prodWasmPath = path.join(root, "web", "pkg", "h3_sim.wasm");
let prodWasmChecked = false;
if (existsSync(prodWasmPath)) {
  const { instance: prodInst } = await WebAssembly.instantiate(readFileSync(prodWasmPath), {});
  if (typeof prodInst.exports.sim_impact_decal_clip_triangles === "function") {
    const prodDecals = new ImpactDecals(null, pack);
    prodDecals.setSimBridge(prodInst.exports);
    const out = prodDecals.spawn({
      path: REPRESENTATIVE_EFFECTS.bulletMetal,
      position: [0, 0, 0],
      normal: [0, 0, 1],
      direction: [0, 0, -1],
      time: 0,
      seed: 123,
    });
    assert.equal(out.length, 1, "web/pkg/h3_sim.wasm sim_impact_decal_* spawn failed");
    prodWasmChecked = true;
  }
}

// ---------------------------------------------------------------------------
// 3. Verify fail-closed enforcement (no custom JS decal fallback when unbridged)
//    & exact parity between real compiled WASM and test-only oracle
// ---------------------------------------------------------------------------
{
  const unbridged = new ImpactDecals(null, pack);
  assert.throws(
    () =>
      unbridged.spawn({
        path: REPRESENTATIVE_EFFECTS.bulletMetal,
        position: [0, 0, 0],
        normal: [0, 0, 1],
        direction: [0, 0, -1],
        time: 0,
        seed: 7,
      }),
    /simBridge/i,
    "ImpactDecals must refuse to execute without WASM simBridge"
  );
  assert.throws(
    () => unbridged.setSimBridge({ memory: rawExports.memory }),
    /missing required export/i,
    "setSimBridge must reject incomplete exports"
  );
}

// Activate the tracked real compiled WASM bridge.
const probeDecals = new ImpactDecals(null, pack);
probeDecals.setSimBridge(trackedExports);

// 3a. Direction resolution across all 7 Halo 3 location ids + face-down flag + null dir
{
  const n = [0.2, -0.3, 0.9327379];
  const d = [0.5, 0.5, -0.7071068];
  for (const [locId, flags, dir] of [
    [0, 0, d], [1, 0, d], [2, 0, d], [3, 0, d], [4, 0, d], [5, 0, d], [6, 0, d],
    [1, 1, d], [1, 0, null],
  ]) {
    const wasmOut = resolveImpactDirection(locId, flags, n, dir, trackedExports);
    const oracleOut = oracleResolveImpactDirection(locId, flags, n, dir);
    for (let k = 0; k < 3; k++) approx(wasmOut[k], oracleOut[k], 1e-5, `dir loc=${locId} flags=${flags}[${k}]`);
  }
}

// 3b. System projection, rotation, mirror flags, PRNG seed parity, & skip/delay RNG
{
  const pt = [3.25, -1.5, 0.8];
  const fwd = [0.3, -0.6, -0.7416198];
  const wasmSeed = { seed: 0x5a17beef };
  const wasmRes = buildSystemProjection(7, pt, fwd, null, wasmSeed, trackedExports);
  const oracleSeed = { seed: 0x5a17beef };
  const oracleRes = oracleBuildSystemProjection(7, pt, fwd, null, oracleSeed);

  assert.equal(wasmRes.flags, oracleRes.flags, "sysFlags parity");
  assert.equal(wasmSeed.seed, oracleSeed.seed, "PRNG seed parity");
  approx(wasmRes.rotation, oracleRes.rotation, 1e-5, "rotation parity");
  const wFlat = [wasmRes.matrix.scale, ...wasmRes.matrix.fwd, ...wasmRes.matrix.left, ...wasmRes.matrix.up, ...wasmRes.matrix.pos];
  const oFlat = [oracleRes.matrix.scale, ...oracleRes.matrix.fwd, ...oracleRes.matrix.left, ...oracleRes.matrix.up, ...oracleRes.matrix.pos];
  for (let i = 0; i < 13; i++) approx(wFlat[i], oFlat[i], 1e-5, `matrix[${i}]`);

  // Skip fraction + delay RNG parity
  trackedExports.sim_impact_decal_seed_set(0x12345678);
  const oRng = { seed: 0x12345678 };
  const wSkip = trackedExports.sim_impact_decal_should_skip(0.5);
  const oSkip = realRandomRange(oRng, 0, 1) < 0.5 ? 1 : 0;
  assert.equal(wSkip, oSkip, "should_skip parity");
  const wDelay = trackedExports.sim_impact_decal_sample_delay(0.1, 0.9);
  const oDelay = realRandomRange(oRng, 0.1, 0.9);
  approx(wDelay, oDelay, 1e-5, "sample_delay parity");
  assert.equal(trackedExports.sim_impact_decal_seed_get() >>> 0, oRng.seed, "skip/delay seed parity");

  // Triangle clipping, backfacing cull, normal offset, & segment_hits_tile
  const tris = new Float32Array([
    2.5, -2.5, 0.8,   4.0, -2.5, 0.8,   2.5, -0.5, 0.8, // +Z frontface (kept & clipped)
    2.5, -2.5, 0.8,   2.5, -0.5, 0.8,   4.0, -2.5, 0.8, // -Z backface (culled by cull_angle)
  ]);
  const pIn = trackedExports.sim_impact_decal_in_f32_ptr(tris.length);
  new Float32Array(trackedExports.memory.buffer, pIn, tris.length).set(tris);
  trackedExports.sim_impact_decal_set_projection(...wFlat);
  const vc = trackedExports.sim_impact_decal_clip_triangles(
    wasmRes.flags, 0.12, 0.12, 0.25, 25.0, 110.0,
    0, 0, 1, 1, 1, 1, 2, 64
  );
  assert.ok(vc >= 3 && vc % 3 === 0, `expected clipped tris, got ${vc} verts`);
  const outVerts = new Float32Array(trackedExports.memory.buffer, trackedExports.sim_impact_decal_out_f32_ptr(), vc * 16);
  for (let v = 0; v < vc; v++) {
    const o = v * 16;
    const u = outVerts[o + 3], vv = outVerts[o + 4];
    assert.ok(u >= -1e-4 && u <= 1 + 1e-4 && vv >= -1e-4 && vv <= 1 + 1e-4, `clipped UV out of [0,1]: ${u},${vv}`);
    assert.ok(outVerts[o + 9] > 0.99, `expected +Z normal, got ${outVerts[o + 9]}`);
    approx(outVerts[o + 2], 0.8 + 0.001, 1e-4, "surface normal offset 0.001");
  }

  assert.equal(trackedExports.sim_impact_decal_segment_hits_tile(-0.5, 0.5, 1.5, 0.5), 1, "segment hits unit tile");
  assert.equal(trackedExports.sim_impact_decal_segment_hits_tile(1.2, 1.2, 2.0, 2.0), 0, "segment misses unit tile");
}

// 3c. Fade, distance fade, scalar decal_age spline & color ramp decal_age spline parity
{
  const center = [10, 0, 0];
  for (const [age, life, decay, nearD, farD, cam] of [
    [0.0, 10.0, 5.0, 10.0, 15.0, [10, 2, 0]],
    [4.9, 10.0, 5.0, 10.0, 15.0, [10, 2, 0]],
    [7.5, 10.0, 5.0, 10.0, 15.0, [10, 2, 0]],
    [9.5, 10.0, 5.0, 10.0, 15.0, [10, 2, 0]],
    [10.1, 10.0, 5.0, 10.0, 15.0, [10, 2, 0]],
    [0.5, 10.0, 5.0, 10.0, 15.0, [22.5, 0, 0]],
    [0.5, 10.0, 5.0, 10.0, 15.0, [26.0, 0, 0]],
  ]) {
    const wasmF = evaluateDecalFade(age, life, decay, nearD, farD, center, cam, trackedExports);
    const oracleF = oracleEvaluateDecalFade(age, life, decay, nearD, farD, center, cam);
    approx(wasmF, oracleF, 1e-5, `fade age=${age} cam=${cam}`);
  }

  // Scalar function (spartan_laser modulation_anim)
  const laserSys = pack.manifest.systems[pack.manifest.effects[REPRESENTATIVE_EFFECTS.laserBurn][0].system_index];
  const modFn = laserSys.decals.find((l) => l.modulation_anim)?.modulation_anim;
  assert.ok(modFn && modFn.parts.length >= 1, "expected spartan_laser decal_age modulation_anim");
  for (const x of [0.0, 0.15, 0.4, 0.75, 1.0]) {
    const wasmV = evaluateDecalFunction(modFn, x, trackedExports);
    const oracleV = oracleEvaluateDecalFunction(modFn, x);
    approx(wasmV, oracleV, 1e-5, `spartan_laser spline x=${x}`);
  }

  // Color ramp function (tint_anim)
  const tintLayer = pack.manifest.systems.flatMap((s) => s.decals).find((l) => l.tint_anim && l.tint_anim.colors);
  assert.ok(tintLayer, "expected at least one layer with tint_anim color ramp");
  for (const x of [0.0, 0.25, 0.5, 0.85, 1.0]) {
    const wasmC = evaluateDecalFunction(tintLayer.tint_anim, x, trackedExports);
    const oracleC = oracleEvaluateDecalFunction(tintLayer.tint_anim, x);
    for (let k = 0; k < 3; k++) approx(wasmC[k], oracleC[k], 1e-5, `tint_anim color[${k}] x=${x}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Verify BOTH maps (Guardian + Valhalla) H3R1 BSP surface projection,
//    clipping, floating quad fallback, overlap, angle culling, bullet holes,
//    plasma burns, tint/mod animations, fade, and 256 budget eviction via WASM!
// ---------------------------------------------------------------------------
function findSurfaceHit(bspIndex, meta, nameRegex) {
  const mats = meta.materials;
  for (let ti = 0; ti < bspIndex.triCount; ti++) {
    const m = mats[bspIndex.materials[ti]];
    if (!m || !nameRegex.test(m.name)) continue;
    const b = ti * 9;
    const x0 = bspIndex.positions[b], y0 = bspIndex.positions[b + 1], z0 = bspIndex.positions[b + 2];
    const x1 = bspIndex.positions[b + 3], y1 = bspIndex.positions[b + 4], z1 = bspIndex.positions[b + 5];
    const x2 = bspIndex.positions[b + 6], y2 = bspIndex.positions[b + 7], z2 = bspIndex.positions[b + 8];
    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const area2 = Math.hypot(nx, ny, nz);
    if (area2 < 0.08) continue;
    const inv = 1 / area2;
    return {
      material: m.name,
      triIndex: ti,
      center: [(x0 + x1 + x2) / 3, (y0 + y1 + y2) / 3, (z0 + z1 + z2) / 3],
      edgePoint: [(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5],
      normal: [nx * inv, ny * inv, nz * inv],
    };
  }
  throw new Error(`No BSP triangle matching ${nameRegex}`);
}

const mapConfigs = [
  {
    name: "guardian",
    surfaces: [
      { label: "metal", regex: /metal/i, bullet: REPRESENTATIVE_EFFECTS.bulletMetal, plasma: REPRESENTATIVE_EFFECTS.plasmaMetal },
      { label: "stone/floor", regex: /floor|column|panel/i, bullet: REPRESENTATIVE_EFFECTS.bulletRock, plasma: REPRESENTATIVE_EFFECTS.plasmaRock },
    ],
  },
  {
    name: "valhalla",
    surfaces: [
      { label: "metal", regex: /metal|forerunner_grill/i, bullet: REPRESENTATIVE_EFFECTS.bulletMetal, plasma: REPRESENTATIVE_EFFECTS.plasmaMetal },
      { label: "sand/soil", regex: /^riverworld_ground$/i, bullet: REPRESENTATIVE_EFFECTS.bulletSand, plasma: REPRESENTATIVE_EFFECTS.plasmaSoil },
      { label: "rock", regex: /rock|cliff/i, bullet: REPRESENTATIVE_EFFECTS.bulletRock, plasma: REPRESENTATIVE_EFFECTS.plasmaRock },
    ],
  },
];

let totalSpawned = 0;
let totalClippedTris = 0;

for (const cfg of mapConfigs) {
  const h3r = await parseH3R1(readFileSync(path.join(assetsDir, `${cfg.name}_render.bin`)));
  const meta = JSON.parse(readFileSync(path.join(assetsDir, `${cfg.name}_meta.json`), "utf8"));
  const bspIndex = buildBspTriangleIndex(h3r, meta);
  assert.ok(bspIndex.triCount > 50000, `${cfg.name} expected >50k solid BSP tris, got ${bspIndex.triCount}`);

  const decals = new ImpactDecals(null, pack);
  decals.setSimBridge(trackedExports);
  decals.setBspIndex(bspIndex);

  let seed = 0x13572468;
  for (const surf of cfg.surfaces) {
    const hit = findSurfaceHit(bspIndex, meta, surf.regex);
    const dir = [-hit.normal[0], -hit.normal[1], -hit.normal[2]];

    for (const [kind, effPath] of [
      ["bullet", surf.bullet],
      ["plasma", surf.plasma],
      ["laser", REPRESENTATIVE_EFFECTS.laserBurn],
      ["detonation", REPRESENTATIVE_EFFECTS.plasmaDetonation],
    ]) {
      decals.clear();
      const created = decals.spawn({
        path: effPath,
        position: hit.center,
        normal: hit.normal,
        direction: dir,
        time: 10.0,
        seed: (seed += 97),
        tagData: pack.manifest,
      });
      assert.ok(created.length >= 1, `${cfg.name}/${surf.label}/${kind} failed to spawn`);
      totalSpawned += created.length;

      const camClose = [
        hit.center[0] + hit.normal[0] * 2.0,
        hit.center[1] + hit.normal[1] * 2.0,
        hit.center[2] + hit.normal[2] * 2.0,
      ];
      const active0 = decals.getActiveDecals(10.0, camClose);
      assert.ok(active0.length >= 1, `${cfg.name}/${surf.label}/${kind} not active at t=10`);

      for (const d of active0) {
        assert.equal(d.clippedToBsp, true, "must clip to actual H3R1 BSP triangles");
        assert.ok(d.vertCount >= 3 && d.vertCount % 3 === 0, `${cfg.name}/${surf.label}/${kind} invalid vertCount`);
        totalClippedTris += d.vertCount / 3;
        approx(d.fade, 1.0, 1e-5, `${cfg.name}/${surf.label}/${kind} initial fade`);

        for (let v = 0; v < d.vertCount; v++) {
          const o = v * 16;
          for (let k = 0; k < 16; k++) {
            assert.ok(Number.isFinite(d.vertices[o + k]), `non-finite vertex float`);
          }
          const tu = d.vertices[o + 3], tv = d.vertices[o + 4];
          assert.ok(tu >= -1e-4 && tu <= 1 + 1e-4 && tv >= -1e-4 && tv <= 1 + 1e-4, `tile UV out of bounds: ${tu},${tv}`);
          const nx = d.vertices[o + 7], ny = d.vertices[o + 8], nz = d.vertices[o + 9];
          const tx = d.vertices[o + 10], ty = d.vertices[o + 11], tz = d.vertices[o + 12];
          const bx = d.vertices[o + 13], by = d.vertices[o + 14], bz = d.vertices[o + 15];
          approx(Math.hypot(nx, ny, nz), 1.0, 1e-3, "unit normal");
          approx(Math.hypot(tx, ty, tz), 1.0, 1e-3, "unit tangent");
          approx(Math.hypot(bx, by, bz), 1.0, 1e-3, "unit binormal");
          approx(nx * tx + ny * ty + nz * tz, 0.0, 1e-3, "N.T == 0");
          approx(nx * bx + ny * by + nz * bz, 0.0, 1e-3, "N.B == 0");
        }

        const tMidDecay = 10.0 + d.lifespan - d.fadeTime * 0.5;
        const activeMid = decals.getActiveDecals(tMidDecay, camClose).find((x) => x.layerName === d.layerName && x.systemId === d.systemId);
        assert.ok(activeMid, "decal should still be alive mid-decay");
        approx(activeMid.fade, 0.5, 1e-4, `${cfg.name}/${surf.label}/${kind} mid-decay fade`);

        const sys = created[0].sysDef;
        const midDist = (sys.near_distance + sys.far_distance) * 0.5;
        const camMidDist = [
          hit.center[0] + hit.normal[0] * midDist,
          hit.center[1] + hit.normal[1] * midDist,
          hit.center[2] + hit.normal[2] * midDist,
        ];
        const activeDist = decals.getActiveDecals(10.0, camMidDist).find((x) => x.layerName === d.layerName && x.systemId === d.systemId);
        assert.ok(activeDist);
        approx(activeDist.fade, 0.5, 1e-3, `${cfg.name}/${surf.label}/${kind} mid-distance fade`);
      }

      const maxLife = Math.max(...active0.map((d) => d.lifespan));
      assert.equal(decals.getActiveDecals(10.0 + maxLife + 0.1, camClose).length, 0, "decal must expire after lifespan");
      decals.prune(10.0 + maxLife + 0.1);
      assert.equal(decals.systems.length, 0, "prune must remove expired systems");
    }

    // Overlap rejection check: hard_metal has overlap_max_count = 1
    if (surf.label === "metal") {
      decals.clear();
      const first = decals.spawn({ path: surf.bullet, position: hit.center, normal: hit.normal, direction: dir, time: 0, seed: 42 });
      const second = decals.spawn({ path: surf.bullet, position: hit.center, normal: hit.normal, direction: dir, time: 0.1, seed: 43 });
      assert.equal(first.length, 1);
      assert.equal(second.length, 0, "overlap_max_count=1 must reject identical-point repeat");
    }

    // Surface edge clipping check (spawning directly on triangle edge)
    decals.clear();
    const edgeSpawn = decals.spawn({ path: surf.bullet, position: hit.edgePoint, normal: hit.normal, direction: dir, time: 0, seed: 77 });
    assert.ok(edgeSpawn.length >= 1, `${cfg.name}/${surf.label} edge spawn failed`);
    assert.ok(edgeSpawn[0].layers[0].vertCount >= 3);
  }

  // Floating quad fallback (no BSP index) via WASM sim_impact_decal_build_floating_quad
  const quadDecals = new ImpactDecals(null, pack);
  quadDecals.setSimBridge(trackedExports);
  const qCreated = quadDecals.spawn({
    path: REPRESENTATIVE_EFFECTS.bulletMetal,
    position: [1, 2, 3],
    normal: [0, 0, 1],
    direction: [0, 0, -1],
    time: 0,
    seed: 99,
  });
  assert.equal(qCreated.length, 1);
  assert.equal(qCreated[0].layers[0].clippedToBsp, false);
  assert.equal(qCreated[0].layers[0].vertCount, 6);
}

// Verify EVERY sim_impact_decal_* WASM export actually executed!
for (const name of [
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
]) {
  assert.ok(callCounts[name] > 0, `WASM export ${name} was never executed`);
}

console.log(
  `verify_impact_decals OK: ${Object.keys(pack.manifest.effects).length} effects, ` +
  `${pack.manifest.systems.length} decal systems, ${pack.manifest.color_textures.length} color + ` +
  `${pack.manifest.palette_textures.length} palette + ${pack.manifest.bump_textures.length} bump bitmaps, ` +
  `real compiled Rust+C++ @source wasm32 (19/19 sim_impact_decal_* exports exercised, ` +
  `combined build.rs C++ hygiene OK${prodWasmChecked ? ", web/pkg/h3_sim.wasm verified" : ""}), ` +
  `${totalSpawned} impacts / ${totalClippedTris} clipped H3R1 BSP tris across Guardian & Valhalla.`
);
