import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseModelsPack } from "../web/src/packs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const assetsDir = resolve(root, "web/assets");
const binPath = resolve(assetsDir, "vehicle_models.bin");
const jsonPath = resolve(assetsDir, "vehicle_models.json");
const atlasPath = resolve(assetsDir, "vehicle_atlas.png");
const palettesPath = resolve(root, "work/palettes.json");

assert.equal(typeof globalThis.window, "undefined");
assert.equal(typeof globalThis.document, "undefined");

function readPngDimensions(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.subarray(0, 8).equals(sig), "vehicle_atlas.png invalid PNG signature");
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", "vehicle_atlas.png missing IHDR");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function mulMat4ColMajor(a, aOff, b, bOff) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) {
        s += a[aOff + k * 4 + r] * b[bOff + c * 4 + k];
      }
      out[c * 4 + r] = s;
    }
  }
  return out;
}

function assertFiniteArray(arr, label) {
  for (let i = 0; i < arr.length; i++) {
    assert.ok(Number.isFinite(arr[i]), `${label}[${i}] is not finite: ${arr[i]}`);
  }
}

function activeMarkersForVariant(entry, vname) {
  const v = entry.variants[vname];
  return v && v.markers ? v.markers : entry.markers;
}

const manifest = JSON.parse(readFileSync(jsonPath, "utf8"));
const binBuf = readFileSync(binPath);
const h3m = await parseModelsPack(binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength));
const pngDims = readPngDimensions(readFileSync(atlasPath));

assert.equal(manifest.schema_version, 1);
assert.equal(manifest.format, "H3M2");
assert.ok(manifest.scenarios_scanned >= 32, `Expected >= 32 scenarios scanned, got ${manifest.scenarios_scanned}`);
assert.equal(manifest.palette_vehicles.length, 23, "21 vehicles and 2 mounted turrets");
assert.ok(manifest.child_vehicles.length > 0, "Expected child turret vehicles");
assert.equal(h3m.meshes.length, manifest.meshes.length, "H3M2 mesh count mismatch vs manifest.meshes");

assert.equal(pngDims.width, manifest.atlas_cols * manifest.tile_size, "Atlas width mismatch");
assert.equal(pngDims.height, manifest.atlas_rows * manifest.tile_size, "Atlas height mismatch");

// Cross-check against work/palettes.json when available.
if (existsSync(palettesPath)) {
  const palettes = JSON.parse(readFileSync(palettesPath, "utf8"));
  const expectedUnion = new Set();
  for (const mapData of Object.values(palettes)) {
    for (const entry of [...mapData.vehicle,...mapData.weapon]) {
      if (entry?.name?.group==="vehi") expectedUnion.add(entry.name.path);
    }
  }
  assert.deepEqual([...manifest.palette_vehicles].sort(), [...expectedUnion].sort(), "Palette union mismatch vs work/palettes.json");
}

// Verify materials.
assert.ok(manifest.materials.length > 0, "No materials extracted");
for (let i = 0; i < manifest.materials.length; i++) {
  const m = manifest.materials[i];
  assert.ok(typeof m.shader === "string" && m.shader.length > 0, `Material ${i} missing shader`);
  assert.ok(typeof m.name === "string" && m.name.length > 0, `Material ${i} missing name`);
  assert.ok(Array.isArray(m.rgb) && m.rgb.length === 3, `Material ${i} invalid rgb`);
  assertFiniteArray(m.rgb, `material[${i}].rgb`);
  for (const c of m.rgb) assert.ok(c >= 0 && c <= 1.0001, `Material ${i} rgb out of [0,1]: ${c}`);
}

// Verify every packed H3M2 mesh against manifest.meshes.
const usedMaterials = new Set();
let maxTris = 0;
let minTris = Infinity;
for (let i = 0; i < h3m.meshes.length; i++) {
  const mesh = h3m.meshes[i];
  const meta = manifest.meshes[i];
  assert.equal(meta.mesh, i);
  assert.equal(mesh.vCount, meta.vertices, `Mesh ${i} vertex count mismatch`);
  assert.equal(mesh.tCount, meta.triangles, `Mesh ${i} triangle count mismatch`);
  assert.ok(mesh.vCount > 0 && mesh.tCount > 0, `Mesh ${i} empty geometry`);
  assert.equal(mesh.indices.length, mesh.tCount * 3, `Mesh ${i} index buffer length mismatch`);
  assert.equal(meta.joints.length, mesh.vCount, `Mesh ${i} joints length mismatch`);

  if (mesh.tCount > maxTris) maxTris = mesh.tCount;
  if (mesh.tCount < minTris) minTris = mesh.tCount;

  assertFiniteArray(mesh.positions, `mesh[${i}].positions`);
  assertFiniteArray(mesh.normals, `mesh[${i}].normals`);
  assertFiniteArray(mesh.uvs, `mesh[${i}].uvs`);

  for (let k = 0; k < mesh.indices.length; k++) {
    assert.ok(mesh.indices[k] < mesh.vCount, `Mesh ${i} index out of range`);
  }

  let runTris = 0;
  const runMats = new Set();
  for (const run of mesh.runs) {
    assert.ok(run.triCount > 0, `Mesh ${i} zero-tri run`);
    assert.ok(run.material >= 0 && run.material < manifest.materials.length, `Mesh ${i} material index out of range: ${run.material}`);
    runTris += run.triCount;
    runMats.add(run.material);
    usedMaterials.add(run.material);
  }
  assert.equal(runTris, mesh.tCount, `Mesh ${i} run tri sum mismatch`);
  assert.deepEqual([...runMats].sort((a, b) => a - b), meta.materials, `Mesh ${i} material list mismatch`);

  for (let a = 0; a < 3; a++) {
    assert.ok(Number.isFinite(mesh.min[a]) && Number.isFinite(mesh.max[a]), `Mesh ${i} non-finite bounds`);
    assert.ok(mesh.max[a] > mesh.min[a], `Mesh ${i} degenerate bound axis ${a}`);
    assert.ok(Math.abs(mesh.min[a] - meta.bounds.min[a]) < 0.01, `Mesh ${i} min[${a}] mismatch`);
    assert.ok(Math.abs(mesh.max[a] - meta.bounds.max[a]) < 0.01, `Mesh ${i} max[${a}] mismatch`);
  }
}
assert.equal(usedMaterials.size, manifest.materials.length, "Unused materials present in atlas");

// Verify palette vehicles, emplacements and attached variants, including all marker frames.
const allKeys = Object.keys(manifest.models);
assert.equal(allKeys.length, manifest.palette_vehicles.length + manifest.child_vehicles.length);
let totalVariants = 0;
let totalAttachments = 0;
let totalMarkersChecked = 0;

for (const key of allKeys) {
  assert.ok(key.includes("\\"), `Key must use backslashes: ${key}`);
  assert.ok(!key.endsWith(".vehicle"), `Key must have no .vehicle suffix: ${key}`);
  const entry = manifest.models[key];
  const nodeCount = entry.nodes.length;
  assert.ok(nodeCount > 0, `${key} has no nodes`);
  assert.equal(entry.node_names.length, nodeCount, `${key} node_names length mismatch`);
  assert.equal(entry.inverse_bind.length, nodeCount * 16, `${key} inverse_bind length mismatch`);
  assert.equal(entry.bind_transforms.length, nodeCount * 16, `${key} bind_transforms length mismatch`);
  assertFiniteArray(entry.inverse_bind, `${key}.inverse_bind`);
  assertFiniteArray(entry.bind_transforms, `${key}.bind_transforms`);

  for (let n = 0; n < nodeCount; n++) {
    const node = entry.nodes[n];
    assert.equal(node.index, n);
    assert.equal(node.name, entry.node_names[n]);
    if (n === 0) assert.equal(node.parent, -1, `${key} root node parent must be -1`);
    else assert.ok(node.parent >= 0 && node.parent < n, `${key} node ${n} invalid parent ${node.parent}`);
    assertFiniteArray(node.translation, `${key}.node[${n}].translation`);
    assertFiniteArray(node.rotation, `${key}.node[${n}].rotation`);
    const prod = mulMat4ColMajor(entry.bind_transforms, n * 16, entry.inverse_bind, n * 16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const expected = r === c ? 1 : 0;
        assert.ok(Math.abs(prod[c * 4 + r] - expected) < 1e-3, `${key} node ${n} bind*invBind != I`);
      }
    }
  }

  // Verify markers on default and variant overrides.
  const verifyMarkerGroups = (groups, ctx) => {
    for (const [gname, list] of Object.entries(groups)) {
      assert.ok(Array.isArray(list) && list.length > 0, `${ctx} marker group ${gname} empty`);
      for (const m of list) {
        assert.ok(Number.isInteger(m.node) && m.node >= 0 && m.node < nodeCount, `${ctx}.${gname} invalid node ${m.node}`);
        assert.equal(m.translation.length, 3);
        assert.equal(m.rotation.length, 4);
        assertFiniteArray(m.translation, `${ctx}.${gname}.translation`);
        assertFiniteArray(m.rotation, `${ctx}.${gname}.rotation`);
        const qlen = Math.hypot(...m.rotation);
        assert.ok(Math.abs(qlen - 1) < 1e-2, `${ctx}.${gname} non-unit rotation quat len=${qlen}`);
        assert.ok(Number.isFinite(m.scale) && m.scale > 0, `${ctx}.${gname} invalid scale`);
        totalMarkersChecked++;
      }
    }
  };
  verifyMarkerGroups(entry.markers, key);

  assert.ok(entry.default_variant in entry.variants, `${key} missing default_variant ${entry.default_variant}`);
  assert.equal(entry.mesh, entry.variants[entry.default_variant].mesh, `${key} default mesh mismatch`);

  for (const [vname, v] of Object.entries(entry.variants)) {
    totalVariants++;
    assert.ok(v.mesh >= 0 && v.mesh < manifest.meshes.length, `${key}::${vname} invalid mesh ${v.mesh}`);
    const meta = manifest.meshes[v.mesh];
    for (const j of meta.joints) {
      assert.ok(Number.isInteger(j) && j >= 0 && j < nodeCount, `${key}::${vname} joint ${j} out of node range ${nodeCount}`);
    }
    if (v.markers) verifyMarkerGroups(v.markers, `${key}::${vname}`);
    const pMarkers = activeMarkersForVariant(entry, vname);
    for (const att of v.attachments) {
      totalAttachments++;
      assert.ok(att.child_vehicle in manifest.models, `${key}::${vname} missing child vehicle ${att.child_vehicle}`);
      const childEntry = manifest.models[att.child_vehicle];
      assert.ok(att.child_variant in childEntry.variants, `${key}::${vname} missing child variant ${att.child_variant} on ${att.child_vehicle}`);
      if (att.parent_marker) {
        assert.ok(att.parent_marker in pMarkers, `${key}::${vname} missing parent marker ${att.parent_marker}`);
      }
      if (att.child_marker) {
        const cMarkers = activeMarkersForVariant(childEntry, att.child_variant);
        assert.ok(att.child_marker in cMarkers, `${key}::${vname} missing child marker ${att.child_marker} on ${att.child_vehicle}`);
      }
    }
  }

  // Verify seats resolve markers (H3EK authoring quirks: anti_air turret's wraith_b_b lives on parent
  // wraith hull; warthog_wrecked_turret has f_hull=destroyed which intentionally omits driver/passenger entry).
  const isWreckedHog = key.endsWith("\\warthog\\warthog_wrecked_turret");
  const isAaTurret = key.endsWith("\\wraith\\turrets\\anti_air\\anti_air");
  for (const seat of entry.seats) {
    if (seat.marker && !(isAaTurret && seat.marker === "wraith_b_b")) {
      assert.ok(seat.marker in entry.markers, `${key} seat ${seat.label} missing marker ${seat.marker}`);
    }
    const skipEntry =
      (isAaTurret && seat.entry_marker === "wraith_b_b_enter") ||
      (isWreckedHog && (seat.entry_marker === "driver_enter" || seat.entry_marker === "passenger_enter"));
    if (seat.entry_marker && !skipEntry) {
      assert.ok(seat.entry_marker in entry.markers, `${key} seat ${seat.label} missing entry marker ${seat.entry_marker}`);
    }
  }
  // Verify firing weapons have trigger markers (excluding horn-only vehicles).
  const hasRealWeapon = entry.weapons.some((w) => !w.tag.endsWith("_horn"));
  if (hasRealWeapon) {
    assert.ok(entry.triggers?.primary_trigger?.length > 0, `${key} has weapon but no primary_trigger markers`);
  }

  // Verify change color values are finite [0, 1].
  for (const slot of entry.change_colors) {
    for (const p of slot.permutations) {
      assertFiniteArray(p.lower, `${key}.cc.lower`);
      assertFiniteArray(p.upper, `${key}.cc.upper`);
    }
  }
}

// Verify key variant, snow, and turret distinctions.
const M = manifest.models;
assert.notEqual(
  M["objects\\levels\\multi\\shrine\\behemoth\\behemoth"].variants.default.mesh,
  M["objects\\levels\\multi\\shrine\\behemoth\\behemoth"].variants.leviathan.mesh,
  "Behemoth default vs leviathan must use distinct decal meshes"
);
assert.notEqual(
  M["objects\\vehicles\\warthog\\warthog"].attachments[0].child_vehicle,
  M["objects\\vehicles\\warthog\\warthog_gauss"].attachments[0].child_vehicle,
  "Warthog vs warthog_gauss must attach distinct turrets"
);
assert.notEqual(
  M["objects\\vehicles\\warthog\\warthog"].attachments[0].child_vehicle,
  M["objects\\vehicles\\warthog\\warthog_troop"].attachments[0].child_vehicle,
  "Warthog vs warthog_troop must attach distinct turrets"
);
assert.notEqual(
  M["objects\\vehicles\\warthog\\warthog"].mesh,
  M["objects\\vehicles\\warthog\\warthog_wrecked_turret"].mesh,
  "Warthog vs warthog_wrecked_turret must use distinct hull meshes"
);
assert.notEqual(
  M["objects\\vehicles\\warthog\\warthog"].mesh,
  M["objects\\vehicles\\warthog\\warthog_snow"].mesh,
  "Warthog vs warthog_snow must use distinct snow hull meshes"
);
assert.notEqual(
  M["objects\\vehicles\\mongoose\\mongoose"].mesh,
  M["objects\\vehicles\\mongoose\\mongoose_snow"].mesh,
  "Mongoose vs mongoose_snow must use distinct meshes"
);
assert.notEqual(
  M["objects\\vehicles\\scorpion\\scorpion"].mesh,
  M["objects\\vehicles\\scorpion\\scorpion_snow"].mesh,
  "Scorpion vs scorpion_snow must use distinct meshes"
);
assert.notEqual(
  M["objects\\vehicles\\hornet\\hornet"].mesh,
  M["objects\\levels\\dlc\\sidewinder\\hornet_lite\\hornet_lite"].mesh,
  "Hornet vs hornet_lite must use distinct meshes"
);
assert.notEqual(
  M["objects\\vehicles\\wraith\\wraith"].attachments[0].child_vehicle,
  M["objects\\vehicles\\wraith\\wraith_anti_air"].attachments[0].child_vehicle,
  "Wraith vs wraith_anti_air must attach distinct turrets"
);

console.log("verify_vehicle_models OK", {
  scenariosScanned: manifest.scenarios_scanned,
  paletteVehicles: manifest.palette_vehicles.length,
  childVehicles: manifest.child_vehicles.length,
  totalModels: allKeys.length,
  totalVariants,
  totalAttachments,
  uniqueMeshes: h3m.meshes.length,
  triRange: [minTris, maxTris],
  materials: manifest.materials.length,
  texturedMaterials: manifest.materials.filter((m) => m.has_texture).length,
  atlas: `${pngDims.width}x${pngDims.height}`,
  markersChecked: totalMarkersChecked,
  binBytes: binBuf.length,
});
