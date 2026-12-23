import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArmor, randomArmor, selectArmor } from "../web/src/armor.js";
import { parseSpartanSkin } from "../web/src/packs.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function readArrayBuffer(filePath) {
  const buf = readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const armorBin = readArrayBuffer(path.join(assetsDir, "armor.bin"));
const armorManifest = JSON.parse(readFileSync(path.join(assetsDir, "armor.json"), "utf8"));
const modelsManifest = JSON.parse(readFileSync(path.join(assetsDir, "models_manifest.json"), "utf8"));
const spartanSkin = parseSpartanSkin(readArrayBuffer(path.join(assetsDir, "spartan_skin.bin")));

const armor = await parseArmor(armorBin, armorManifest);

assert.equal(armor.meshes.length, armorManifest.mesh_count);
assert.ok(armor.meshes.length > 0, "armor.meshes must be non-empty");

const materialCount = modelsManifest.materials.length;
const boneCount = spartanSkin.boneCount;
assert.equal(boneCount, 21);

for (let m = 0; m < armor.meshes.length; m++) {
  const mesh = armor.meshes[m];
  assert.ok(mesh.vCount > 0, `mesh ${m} vCount > 0`);
  assert.ok(mesh.tCount > 0, `mesh ${m} tCount > 0`);
  assert.equal(mesh.positions.length, mesh.vCount * 3);
  assert.equal(mesh.normals.length, mesh.vCount * 3);
  assert.equal(mesh.uvs.length, mesh.vCount * 2);
  assert.equal(mesh.indices.length, mesh.tCount * 3);
  assert.equal(mesh.min.length, 3);
  assert.equal(mesh.max.length, 3);
  for (let k = 0; k < 3; k++) {
    assert.ok(Number.isFinite(mesh.min[k]) && Number.isFinite(mesh.max[k]) && mesh.min[k] <= mesh.max[k]);
  }
  for (let i = 0; i < mesh.positions.length; i++) {
    assert.ok(Number.isFinite(mesh.positions[i]), `mesh ${m} finite position`);
  }
  for (let i = 0; i < mesh.vCount; i++) {
    const nx = mesh.normals[i * 3];
    const ny = mesh.normals[i * 3 + 1];
    const nz = mesh.normals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 0.02, `mesh ${m} vert ${i} normal length ${len}`);
  }
  for (let i = 0; i < mesh.indices.length; i++) {
    assert.ok(mesh.indices[i] < mesh.vCount, `mesh ${m} index in range`);
  }

  let runTris = 0;
  for (const run of mesh.runs) {
    assert.ok(run.triCount > 0, `mesh ${m} run triCount > 0`);
    assert.ok(
      Number.isInteger(run.material) && run.material >= 0 && run.material < materialCount,
      `mesh ${m} run material ${run.material} in [0, ${materialCount})`
    );
    runTris += run.triCount;
  }
  assert.equal(runTris, mesh.tCount, `mesh ${m} runs sum to tCount`);

  for (let t = 0; t < mesh.tCount; t++) {
    const i0 = mesh.indices[t * 3];
    const i1 = mesh.indices[t * 3 + 1];
    const i2 = mesh.indices[t * 3 + 2];
    const ax = mesh.positions[i0 * 3], ay = mesh.positions[i0 * 3 + 1], az = mesh.positions[i0 * 3 + 2];
    const bx = mesh.positions[i1 * 3], by = mesh.positions[i1 * 3 + 1], bz = mesh.positions[i1 * 3 + 2];
    const cx = mesh.positions[i2 * 3], cy = mesh.positions[i2 * 3 + 1], cz = mesh.positions[i2 * 3 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;
    const snx = mesh.normals[i0 * 3] + mesh.normals[i1 * 3] + mesh.normals[i2 * 3];
    const sny = mesh.normals[i0 * 3 + 1] + mesh.normals[i1 * 3 + 1] + mesh.normals[i2 * 3 + 1];
    const snz = mesh.normals[i0 * 3 + 2] + mesh.normals[i1 * 3 + 2] + mesh.normals[i2 * 3 + 2];
    assert.ok(fx * snx + fy * sny + fz * snz > 0, `mesh ${m} tri ${t} winding matches normals`);
  }

  const { skin } = mesh;
  assert.ok(skin, `mesh ${m} has skin`);
  assert.equal(skin.vertexCount, mesh.vCount);
  assert.equal(skin.boneCount, boneCount);
  assert.ok(skin.joints instanceof Uint8Array);
  assert.ok(skin.weights instanceof Float32Array);
  assert.equal(skin.joints.length, mesh.vCount * 4);
  assert.equal(skin.weights.length, mesh.vCount * 4);
  for (let v = 0; v < mesh.vCount; v++) {
    const o = v * 4;
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const j = skin.joints[o + k];
      const w = skin.weights[o + k];
      assert.ok(j < boneCount, `mesh ${m} v ${v} joint ${j} < ${boneCount}`);
      assert.ok(w >= 0 && w <= 1, `mesh ${m} v ${v} weight ${w} in [0,1]`);
      if (w === 0) assert.equal(j, 0, `mesh ${m} v ${v} zero-weight joint is 0`);
      sum += w;
    }
    assert.ok(Math.abs(sum - 1) < 1e-5, `mesh ${m} v ${v} weights sum ${sum} != 1`);
  }
}

const regions = Object.keys(armor.choices);
assert.deepEqual(regions, ["helmet", "leftshoulder", "rightshoulder", "chest"]);

const referenced = new Set();
for (const region of regions) {
  const rows = armor.choices[region];
  assert.ok(rows.length >= 2, `region ${region} has multiple choices`);
  const ids = new Set();
  const appearances = new Set();
  for (const row of rows) {
    assert.ok(row.id && !ids.has(row.id), `unique id ${row.id} in ${region}`);
    ids.add(row.id);
    assert.ok(typeof row.name === "string" && row.name.length > 0);
    assert.ok(Array.isArray(row.meshes) && row.meshes.length > 0);
    for (const idx of row.meshes) {
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx < armor.meshes.length);
      referenced.add(idx);
    }
    const sel = selectArmor(armor, { ...armor.defaults, [region]: row.id });
    assert.ok(sel.length > 0);
    assert.equal(new Set(sel).size, sel.length, "no duplicate mesh indices");
    appearances.add(sel.join(","));
  }
  assert.equal(appearances.size, rows.length, `region ${region} choices produce distinct appearances`);
  assert.ok(ids.has(armor.defaults[region]), `default for ${region} is valid`);
}
assert.equal(referenced.size, armor.meshes.length, "every packed mesh is referenced");

const defaultSel = selectArmor(armor, armor.defaults);
assert.ok(defaultSel.length > 0);
const defaultTris = defaultSel.reduce((acc, idx) => acc + armor.meshes[idx].tCount, 0);
assert.equal(
  defaultTris,
  modelsManifest.models.mp_masterchief.triangles,
  "default appearance matches mp_masterchief triangle count"
);
const defaultSourceSections = defaultSel.map((idx) => armorManifest.sections[idx].source_mesh);
assert.deepEqual(
  defaultSourceSections,
  modelsManifest.models.mp_masterchief.sections,
  "default appearance matches mp_masterchief source sections"
);

assert.deepEqual(selectArmor(armor), defaultSel);
assert.deepEqual(selectArmor(armor, null), defaultSel);
assert.deepEqual(selectArmor(armor, {}), defaultSel);
assert.deepEqual(
  selectArmor(armor, {
    helmet: "nonexistent",
    leftshoulder: "",
    rightshoulder: 42,
    chest: null,
    bogus: "ignored",
  }),
  defaultSel
);

const mixedExpected = selectArmor(armor, { ...armor.defaults, helmet: "hayabusa" });
const mixedActual = selectArmor(armor, { helmet: "hayabusa", chest: "not_real", extra: "x" });
assert.deepEqual(mixedActual, mixedExpected);
assert.notDeepEqual(mixedActual, defaultSel);

const origRandom = Math.random;
Math.random = () => {
  throw new Error("randomArmor must not call Math.random");
};
try {
  for (const seed of [0, 1, 2, 42, -99, 1337, "bot-1", "bot-2"]) {
    const a = randomArmor(armor, seed);
    const b = randomArmor(armor, seed);
    assert.deepEqual(a, b, `deterministic randomArmor for seed ${seed}`);
    assert.deepEqual(Object.keys(a), regions);
    for (const region of regions) {
      assert.ok(
        armor.choices[region].some((r) => r.id === a[region]),
        `valid random choice ${a[region]} for ${region}`
      );
    }
  }

  const botAppearances = new Set();
  const seenByRegion = Object.fromEntries(regions.map((r) => [r, new Set()]));
  for (let i = 0; i < 64; i++) {
    const cfg = randomArmor(armor, i);
    const sel = selectArmor(armor, cfg);
    assert.ok(sel.length >= 4);
    assert.equal(new Set(sel).size, sel.length);
    for (let j = 1; j < sel.length; j++) {
      assert.ok(sel[j] > sel[j - 1], "ordered mesh indices");
    }
    botAppearances.add(sel.join(","));
    for (const region of regions) seenByRegion[region].add(cfg[region]);
  }
  assert.ok(botAppearances.size >= 40, `expected varied bot appearances, got ${botAppearances.size}`);
  for (const region of regions) {
    assert.ok(
      seenByRegion[region].size >= 4,
      `expected varied choices in ${region}, got ${seenByRegion[region].size}`
    );
  }
} finally {
  Math.random = origRandom;
}

const totalCombos = regions.reduce((prod, r) => prod * armor.choices[r].length, 1);
console.log(
  `verify_armor OK: ${armor.meshes.length} meshes, ${regions.map((r) => `${r}=${armor.choices[r].length}`).join(", ")}, ${totalCombos} distinct appearances, default=${defaultTris} tris`
);
