import { inflateZlib } from "./packs.js";

function ascii4(dv, off) {
  return String.fromCharCode(
    dv.getUint8(off),
    dv.getUint8(off + 1),
    dv.getUint8(off + 2),
    dv.getUint8(off + 3)
  );
}

function decodeDeltaIndices(dv, off, triCount) {
  const count = triCount * 3;
  const indices = new Uint32Array(count);
  let acc = 0;
  for (let i = 0; i < count; i++) {
    acc = (acc + dv.getUint16(off + i * 2, true)) & 0xffff;
    indices[i] = acc;
  }
  return { indices, nextOff: off + count * 2 };
}

function decodeRuns(dv, off, runCount) {
  const runs = new Array(runCount);
  for (let i = 0; i < runCount; i++) {
    runs[i] = {
      triCount: dv.getUint16(off, true),
      material: dv.getUint16(off + 2, true),
    };
    off += 4;
  }
  return { runs, nextOff: off };
}

function seedToUint32(seed) {
  if (typeof seed === "string") {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return (Math.trunc(seed) ^ Math.trunc((seed - Math.trunc(seed)) * 0x100000000)) >>> 0;
  }
  return 0;
}

function nextUint32(state) {
  let z = (state + 0x9e3779b9) >>> 0;
  const nextState = z;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return [(z ^ (z >>> 16)) >>> 0, nextState];
}

export async function parseArmor(buffer, manifest) {
  if (!manifest || typeof manifest !== "object" || !manifest.choices || !manifest.defaults) {
    throw new Error("Invalid armor manifest: missing choices or defaults.");
  }
  const raw = await inflateZlib(buffer);
  const dv = new DataView(raw);
  if (raw.byteLength < 8) {
    throw new Error(`H3AR truncated header: ${raw.byteLength}`);
  }
  const magic = ascii4(dv, 0);
  if (magic !== "H3AR") {
    throw new Error(`Invalid H3AR magic: ${magic}`);
  }
  const nm = dv.getUint16(4, true);
  const boneCount = dv.getUint16(6, true);
  if (manifest.mesh_count != null && manifest.mesh_count !== nm) {
    throw new Error(`H3AR mesh count mismatch: pack=${nm}, manifest=${manifest.mesh_count}`);
  }
  if (manifest.bones != null && manifest.bones !== boneCount) {
    throw new Error(`H3AR bone count mismatch: pack=${boneCount}, manifest=${manifest.bones}`);
  }

  let off = 8;
  const meshes = new Array(nm);

  for (let m = 0; m < nm; m++) {
    const vCount = dv.getUint16(off, true);
    const tCount = dv.getUint16(off + 2, true);
    const rCount = dv.getUint16(off + 4, true);
    off += 6;

    let positions, normals, uvs, min, max;
    if (vCount > 0) {
      const centers = new Float32Array(5);
      const steps = new Float32Array(5);
      for (let k = 0; k < 5; k++) centers[k] = dv.getFloat32(off + k * 4, true);
      for (let k = 0; k < 5; k++) steps[k] = dv.getFloat32(off + 20 + k * 4, true);
      off += 40;

      positions = new Float32Array(vCount * 3);
      uvs = new Float32Array(vCount * 2);
      min = [Infinity, Infinity, Infinity];
      max = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) {
        const c = centers[k], s = steps[k];
        for (let i = 0; i < vCount; i++) {
          const val = c + dv.getInt16(off + (k * vCount + i) * 2, true) * s;
          positions[i * 3 + k] = val;
          if (val < min[k]) min[k] = val;
          if (val > max[k]) max[k] = val;
        }
      }
      for (let k = 0; k < 2; k++) {
        const c = centers[3 + k], s = steps[3 + k];
        for (let i = 0; i < vCount; i++) {
          uvs[i * 2 + k] = c + dv.getInt16(off + ((3 + k) * vCount + i) * 2, true) * s;
        }
      }
      off += 10 * vCount;

      normals = new Float32Array(vCount * 3);
      for (let k = 0; k < 3; k++) {
        for (let i = 0; i < vCount; i++) {
          normals[i * 3 + k] = dv.getInt8(off + k * vCount + i) / 127;
        }
      }
      off += 3 * vCount;
    } else {
      min = [0, 0, 0];
      max = [0, 0, 0];
      positions = new Float32Array(0);
      normals = new Float32Array(0);
      uvs = new Float32Array(0);
    }

    const idxRes = decodeDeltaIndices(dv, off, tCount);
    off = idxRes.nextOff;
    const runRes = decodeRuns(dv, off, rCount);
    off = runRes.nextOff;

    const skinBytes = 8 * vCount;
    if (off + skinBytes > raw.byteLength) {
      throw new Error(`H3AR truncated skin data at mesh ${m}`);
    }
    const joints = new Uint8Array(vCount * 4);
    const weights = new Float32Array(vCount * 4);
    for (let v = 0; v < vCount; v++) {
      const o = v * 4;
      joints[o] = dv.getUint8(off);
      joints[o + 1] = dv.getUint8(off + 1);
      joints[o + 2] = dv.getUint8(off + 2);
      joints[o + 3] = dv.getUint8(off + 3);
      weights[o] = dv.getUint8(off + 4) / 255.0;
      weights[o + 1] = dv.getUint8(off + 5) / 255.0;
      weights[o + 2] = dv.getUint8(off + 6) / 255.0;
      weights[o + 3] = dv.getUint8(off + 7) / 255.0;
      off += 8;
    }

    meshes[m] = {
      vCount,
      tCount,
      min,
      max,
      positions,
      normals,
      uvs,
      indices: idxRes.indices,
      runs: runRes.runs,
      skin: {
        vertexCount: vCount,
        boneCount,
        joints,
        weights,
      },
    };
  }

  if (off !== raw.byteLength) {
    throw new Error(`H3AR trailing bytes: read ${off} of ${raw.byteLength}`);
  }

  const choices = {};
  const defaults = {};
  for (const [region, rows] of Object.entries(manifest.choices)) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error(`Armor region '${region}' has no choices.`);
    }
    const normalized = rows.map((row) => {
      if (!row || typeof row.id !== "string" || !Array.isArray(row.meshes) || row.meshes.length === 0) {
        throw new Error(`Invalid armor choice in region '${region}'.`);
      }
      const meshIds = row.meshes.map((idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= nm) {
          throw new Error(`Invalid armor mesh index ${idx} in ${region}.${row.id}`);
        }
        return idx;
      });
      return {
        id: row.id,
        name: typeof row.name === "string" && row.name ? row.name : row.id,
        meshes: meshIds,
      };
    });
    choices[region] = normalized;
    const defId = manifest.defaults[region];
    if (!normalized.some((row) => row.id === defId)) {
      throw new Error(`Default '${defId}' missing from armor region '${region}'.`);
    }
    defaults[region] = defId;
  }

  return { meshes, choices, defaults };
}

export function selectArmor(armor, config) {
  if (!armor || !armor.choices || !armor.defaults) {
    throw new Error("Invalid armor pack passed to selectArmor.");
  }
  const cfg = config && typeof config === "object" ? config : {};
  const selected = new Set();

  for (const [region, rows] of Object.entries(armor.choices)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const requested = typeof cfg[region] === "string" ? cfg[region] : null;
    let choice = requested ? rows.find((row) => row.id === requested) : null;
    if (!choice) {
      const defId = armor.defaults[region];
      choice = rows.find((row) => row.id === defId) || rows[0];
    }
    for (const idx of choice.meshes) {
      if (Number.isInteger(idx) && idx >= 0 && idx < (armor.meshes?.length ?? armor.mesh_count)) {
        selected.add(idx);
      }
    }
  }

  return Array.from(selected).sort((a, b) => a - b);
}

export function randomArmor(armor, seed = 0) {
  if (!armor || !armor.choices) {
    throw new Error("Invalid armor pack passed to randomArmor.");
  }
  let state = seedToUint32(seed);
  const config = {};
  for (const [region, rows] of Object.entries(armor.choices)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;
    let r;
    [r, state] = nextUint32(state);
    config[region] = rows[r % rows.length].id;
  }
  return config;
}
