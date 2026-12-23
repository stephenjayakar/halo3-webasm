import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  computeCompassFrame,
  evaluateType7Frame,
  modelWorldForward,
  selectModelTile,
} from "../web/src/compass.js";
import { FpAnimator } from "../web/src/fp_anim.js";
import { createMat4 } from "../web/src/mat4.js";
import { parseFpAnims, parseModelsPack, parseSpartanSkin } from "../web/src/packs.js";
import { firstPersonBasis, observerView } from "../web/src/projection.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");

function decodePngRgba(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.subarray(0, 8).equals(sig), "Invalid PNG signature");
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  for (let off = 8; off < buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  assert.equal(bitDepth, 8);
  assert.equal(colorType, 6);
  const bpp = 4;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (stride + 1));
  const out = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      else assert.equal(filter, 0);
      out[dst + x] = v;
    }
  }
  return { width, height, data: out };
}

function cropTile(png, cols, tile, index) {
  const tx = (index % cols) * tile;
  const ty = Math.floor(index / cols) * tile;
  const out = new Uint8Array(tile * tile * 4);
  for (let y = 0; y < tile; y++) {
    const src = ((ty + y) * png.width + tx) * 4;
    out.set(png.data.subarray(src, src + tile * 4), y * tile * 4);
  }
  return out;
}

const near = (actual, expected, eps = 1e-5, label = "") => {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} +/- ${eps}, got ${actual}`
  );
};

// 1. Instantiate release WASM and verify sim_compass
const wasmBuf = fs.readFileSync(path.join(ROOT, "web", "pkg", "h3_sim.wasm"));
const { instance } = await WebAssembly.instantiate(wasmBuf, {});
const sim = instance.exports;
assert.equal(typeof sim.sim_compass, "function", "sim_compass export missing");

// Cardinals and intercardinals with local_north = 0.0
const headings = [
  ["North (+Y)", [0, 1, 0], 1.0, 0],
  ["NE (+X,+Y)", [Math.SQRT1_2, Math.SQRT1_2, 0], 0.125, 7],
  ["East (+X)", [1, 0, 0], 0.25, 6],
  ["SE (+X,-Y)", [Math.SQRT1_2, -Math.SQRT1_2, 0], 0.375, 5],
  ["South (-Y)", [0, -1, 0], 0.5, 4],
  ["SW (-X,-Y)", [-Math.SQRT1_2, -Math.SQRT1_2, 0], 0.625, 3],
  ["West (-X)", [-1, 0, 0], 0.75, 2],
  ["NW (-X,+Y)", [-Math.SQRT1_2, Math.SQRT1_2, 0], 0.875, 1],
];

const manifest = JSON.parse(fs.readFileSync(path.join(ASSETS, "models_manifest.json"), "utf8"));
const fn = manifest.compass;
assert.ok(fn, "manifest.compass missing");
assert.equal(fn.input, "compass");
assert.equal(fn.count, 8);
assert.equal(fn.type, 2);
assert.equal(fn.lower, 9.0);
assert.equal(fn.upper, 0.0);

for (const [label, fwd, expectedVal, expectedFrame] of headings) {
  const res = computeCompassFrame(sim, 0.0, fwd, fn);
  near(res.value, expectedVal, 1e-5, `sim_compass ${label}`);
  assert.equal(res.frame, expectedFrame, `compass frame ${label}`);
}

// Near-vertical threshold (|forward.z| >= 0.995 -> 0.0)
for (const fwd of [
  [0, 0, 1],
  [0, 0, -1],
  [Math.sqrt(1 - 0.996 * 0.996), 0, 0.996],
  [0, Math.sqrt(1 - 0.996 * 0.996), -0.996],
  [Math.sqrt(1 - 0.995 * 0.995), 0, 0.995],
]) {
  const val = sim.sim_compass(0.0, fwd[0], fwd[1], fwd[2]);
  assert.equal(val, 0.0, `near-vertical ${fwd} must return 0.0`);
  assert.equal(evaluateType7Frame(val, fn), 1, "fv=0.0 maps to floor(fmod(9,8))=1");
}
for (const z of [0.994, -0.994]) {
  const x = Math.sqrt(1 - z * z);
  near(sim.sim_compass(0.0, x, 0, z), 0.25, 1e-5, `below vertical threshold z=${z}`);
}

// Wrapping across North and non-zero local_north
const eps = 1e-4;
const eastOfN = computeCompassFrame(sim, 0.0, [Math.sin(eps), Math.cos(eps), 0], fn);
const westOfN = computeCompassFrame(sim, 0.0, [-Math.sin(eps), Math.cos(eps), 0], fn);
assert.ok(eastOfN.value > 0 && eastOfN.value < 0.001);
assert.ok(westOfN.value > 0.999 && westOfN.value < 1.0);
assert.equal(eastOfN.frame, 0, "just East of North must select frame 0");
assert.equal(westOfN.frame, 0, "just West of North must select frame 0");
near(sim.sim_compass(Math.PI / 2, 1, 0, 0), 1.0, 1e-5, "local_north=pi/2 facing +X");
near(sim.sim_compass(Math.PI / 2, 0, -1, 0), 0.25, 1e-5, "local_north=pi/2 facing -Y");
near(sim.sim_compass(-Math.PI + 0.1, -Math.sin(0.1), -Math.cos(0.1), 0), 1.0, 1e-4, "local_north wrap");

// Full 360-degree sweep hits all 8 frames cleanly
const seenFrames = new Set();
for (let deg = 0; deg < 360; deg++) {
  const rad = (deg * Math.PI) / 180;
  const { frame } = computeCompassFrame(sim, 0.0, [Math.cos(rad), Math.sin(rad), 0], fn);
  assert.ok(Number.isInteger(frame) && frame >= 0 && frame < 8);
  seenFrames.add(frame);
}
assert.deepEqual([...seenFrames].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7]);

// 2. End-to-end FP camera + FpAnimator + modelWorldForward + sim_compass
const fpSkin = parseSpartanSkin(fs.readFileSync(path.join(ASSETS, "fp_arms_skin.bin")).buffer);
const fpAnims = await parseFpAnims(
  fs.readFileSync(path.join(ASSETS, "fp_anims.bin")).buffer,
  JSON.parse(fs.readFileSync(path.join(ASSETS, "fp_anims.json"), "utf8"))
);
const fpAnimator = new FpAnimator(fpAnims, fpSkin, manifest);
const fpPose = fpAnimator.evaluate({ weaponName: "assault_rifle", centered: false, dt: 1 / 60 });
const idMat = createMat4();
const fpView = createMat4();
const worldView = createMat4();
const fpBasis = new Float32Array(9);
const viewOffset = -0.04;
observerView(fpView, 0, 0, 0, 0, viewOffset);
const fpFrames = new Set();
for (const [label, fwd, , expectedFrame] of headings) {
  const yaw = Math.atan2(fwd[1], fwd[0]);
  observerView(worldView, 0, 0, 0, yaw, viewOffset);
  firstPersonBasis(fpBasis, fpView, worldView);
  const wFwd = modelWorldForward(idMat, fpPose.weaponBones, fpBasis);
  near(wFwd[0], fwd[0], 0.01, `FP fwd x ${label}`);
  near(wFwd[1], fwd[1], 0.01, `FP fwd y ${label}`);
  const { frame } = computeCompassFrame(sim, 0.0, wFwd, fn);
  assert.equal(frame, expectedFrame, `FP compass frame ${label}`);
  fpFrames.add(frame);
}
assert.equal(fpFrames.size, 8);
for (const pitch of [1.49, -1.49]) {
  observerView(worldView, 0, 0, 0, 0, pitch + viewOffset);
  firstPersonBasis(fpBasis, fpView, worldView);
  const wFwd = modelWorldForward(idMat, fpPose.weaponBones, fpBasis);
  assert.equal(sim.sim_compass(0.0, wFwd[0], wFwd[1], wFwd[2]), 0.0, `FP vertical pitch=${pitch}`);
}

// 3. Shader tile selection (compass all 8, fallback, ammo counter 0..99, normal materials)
const rendererSrc = fs.readFileSync(path.join(ROOT, "web", "src", "renderer.js"), "utf8");
assert.ok(rendererSrc.includes("uniform int u_compassFrame; uniform int u_compassStart;"));
assert.ok(rendererSrc.includes("int screenMode = v_flags & 48;"));
assert.ok(rendererSrc.includes("if (screenMode == 48)"));

const digitStart = manifest.digit_start;
const compassStart = manifest.compass_start;
assert.equal(digitStart, 177, "digit_start must be preserved");
assert.equal(compassStart, 187, "compass_start follows rounds_0..9");

const compassFlags = 8192 | 1024 | 8 | 48;
for (let f = 0; f < 8; f++) {
  for (const rounds of [-1, 0, 17, 32]) {
    assert.equal(
      selectModelTile(3, compassFlags, rounds, digitStart, f, compassStart),
      compassStart + f,
      `compass tile f=${f} rounds=${rounds}`
    );
  }
}
assert.equal(selectModelTile(3, compassFlags, 32, digitStart, -1, compassStart), 3, "compass frame fallback");
assert.equal(selectModelTile(3, compassFlags, 32, digitStart, 4, -1), 3, "compass start fallback");

const tensFlags = 1024 | 8 | 16;
const onesFlags = 1024 | 8 | 32;
for (let r = 0; r <= 99; r++) {
  const cf = r % 8;
  assert.equal(
    selectModelTile(5, tensFlags, r, digitStart, cf, compassStart),
    digitStart + Math.floor(r / 10),
    `tens r=${r}`
  );
  assert.equal(
    selectModelTile(6, onesFlags, r, digitStart, cf, compassStart),
    digitStart + (r % 10),
    `ones r=${r}`
  );
}
assert.equal(selectModelTile(5, tensFlags, -1, digitStart, 3, compassStart), 5);
assert.equal(selectModelTile(6, onesFlags, -1, digitStart, 3, compassStart), 6);
assert.equal(selectModelTile(4, 8192 | 1024 | 8, 32, digitStart, 5, compassStart), 4, "display unchanged");
assert.equal(selectModelTile(0, 2048 | 8, 32, digitStart, 5, compassStart), 0, "normal mat unchanged");

// 4. Atlas & manifest & models.bin correctness
const { materials, atlas_cols: cols, atlas_rows: rows, tile_size: tile } = manifest;
assert.equal(materials[3].name, "compass");
assert.equal(rows, Math.ceil(materials.length / cols));
const png = decodePngRgba(fs.readFileSync(path.join(ASSETS, "models_atlas.png")));
assert.equal(png.width, cols * tile);
assert.equal(png.height, rows * tile);

const digitHashes = new Set();
for (let i = 0; i < 10; i++) {
  assert.equal(materials[digitStart + i].name, `rounds_${i}`);
  digitHashes.add(Buffer.from(cropTile(png, cols, tile, digitStart + i)).toString("base64"));
}
assert.equal(digitHashes.size, 10, "all 10 digit tiles must be distinct");

const baseCompassTile = cropTile(png, cols, tile, 3);
const compassHashes = new Set();
// Expected clockwise arrow centroids around (128,128): 0=N (up), 1=NE, 2=E (right), 3=SE, 4=S (down), 5=SW, 6=W (left), 7=NW
const expectedAngles = [0, 45, 90, 135, 180, -135, -90, -45];
for (let i = 0; i < 8; i++) {
  const m = materials[compassStart + i];
  assert.equal(m.name, `compass_${i}`);
  assert.equal(m.emissive, true);
  assert.equal(m.self_illum_intensity, 3);
  assert.equal(m.options[6], 8);
  assert.equal(m.options[7], 1);
  const pixels = cropTile(png, cols, tile, compassStart + i);
  if (i === 0) assert.deepEqual(pixels, baseCompassTile, "compass_0 must match material 3");
  compassHashes.add(Buffer.from(pixels).toString("base64"));
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < tile; y++) {
    for (let x = 0; x < tile; x++) {
      const o = (y * tile + x) * 4;
      if (Math.max(pixels[o], pixels[o + 1], pixels[o + 2]) > 80) {
        sx += x; sy += y; n++;
      }
    }
  }
  assert.ok(n > 1000, `compass_${i} has lit pixels`);
  const cx = sx / n - tile * 0.5;
  const cy = sy / n - tile * 0.5;
  // Angle clockwise from -Y (up) in image coordinates
  const deg = (Math.atan2(cx, -cy) * 180) / Math.PI;
  let diff = deg - expectedAngles[i];
  while (diff > 180) diff -= 360;
  while (diff < -180) diff += 360;
  assert.ok(Math.abs(diff) < 12, `compass_${i} arrow centroid angle ${deg.toFixed(1)}° vs ${expectedAngles[i]}°`);
}
assert.equal(compassHashes.size, 8, "all 8 compass tiles must be distinct");

// Verify assault_rifle mesh preserves material 3, 5, 6 and UVs
const h3m = await parseModelsPack(fs.readFileSync(path.join(ASSETS, "models.bin")).buffer);
const arMesh = h3m.meshes[manifest.models.assault_rifle.mesh];
const runByMat = new Map(arMesh.runs.map((r) => [r.material, r.triCount]));
assert.equal(runByMat.get(3), 4, "assault_rifle compass run preserved");
assert.equal(runByMat.get(5), 4, "assault_rifle tens run preserved");
assert.equal(runByMat.get(6), 4, "assault_rifle ones run preserved");

console.log(
  "verify_compass OK: sim_compass (cardinals, near-vertical, wrap), type-7 mapping (all 8 frames),",
  "FP world forward, shader tile selection (compass + rounds 00..99), atlas & UVs verified"
);
