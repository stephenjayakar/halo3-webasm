export async function inflateZlib(buffer) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("Browser lacks DecompressionStream('deflate') required for H3R1/H3M1 packs.");
  }
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Response(stream).arrayBuffer();
}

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

export async function parseH3R1(compressedBuffer) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  const magic = ascii4(dv, 0);
  if (magic !== "H3R1") throw new Error(`Invalid H3R1 magic: ${magic}`);
  const nm = dv.getUint16(4, true);
  const ni = dv.getUint16(6, true);
  let off = 8;

  const meshes = new Array(nm);
  for (let m = 0; m < nm; m++) {
    const vCount = dv.getUint16(off, true);
    const tCount = dv.getUint16(off + 2, true);
    const rCount = dv.getUint16(off + 4, true);
    off += 6;

    let positions, normals, uvs;
    if (vCount > 0) {
      const centers = new Float32Array(5);
      const steps = new Float32Array(5);
      for (let k = 0; k < 5; k++) centers[k] = dv.getFloat32(off + k * 4, true);
      for (let k = 0; k < 5; k++) steps[k] = dv.getFloat32(off + 20 + k * 4, true);
      off += 40;

      positions = new Float32Array(vCount * 3);
      uvs = new Float32Array(vCount * 2);
      // 5 planes of raw signed i16 (XYZUV)
      for (let k = 0; k < 3; k++) {
        const c = centers[k], s = steps[k];
        for (let i = 0; i < vCount; i++) {
          positions[i * 3 + k] = c + dv.getInt16(off + (k * vCount + i) * 2, true) * s;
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
      positions = new Float32Array(0);
      normals = new Float32Array(0);
      uvs = new Float32Array(0);
    }

    const idxRes = decodeDeltaIndices(dv, off, tCount);
    off = idxRes.nextOff;
    const runRes = decodeRuns(dv, off, rCount);
    off = runRes.nextOff;

    meshes[m] = {
      vCount,
      tCount,
      positions,
      normals,
      uvs,
      indices: idxRes.indices,
      runs: runRes.runs,
    };
  }

  const transforms = new Array(ni);
  for (let i = 0; i < ni; i++) {
    const meshIdx = dv.getUint16(off, true);
    off += 2;
    const scale = dv.getFloat32(off, true);
    const fwd = [dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true), dv.getFloat32(off + 12, true)];
    const left = [dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true), dv.getFloat32(off + 24, true)];
    const up = [dv.getFloat32(off + 28, true), dv.getFloat32(off + 32, true), dv.getFloat32(off + 36, true)];
    const pos = [dv.getFloat32(off + 40, true), dv.getFloat32(off + 44, true), dv.getFloat32(off + 48, true)];
    off += 52;
    transforms[i] = { meshIdx, scale, fwd, left, up, pos };
  }

  return { meshes, transforms };
}

export async function parseModelsPack(compressedBuffer) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  const magic = ascii4(dv, 0);
  if (magic !== "H3M2" && magic !== "H3M1") {
    throw new Error(`Invalid models pack magic: ${magic}`);
  }
  const nm = dv.getUint16(4, true);
  let off = 8;

  const meshes = new Array(nm);
  for (let m = 0; m < nm; m++) {
    const vCount = dv.getUint16(off, true);
    const tCount = dv.getUint16(off + 2, true);
    const rCount = dv.getUint16(off + 4, true);
    off += 6;

    let positions, normals, uvs, min, max;
    if (vCount > 0) {
      if (magic === "H3M2") {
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
      } else {
        min = [dv.getFloat32(off, true), dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true)];
        max = [dv.getFloat32(off + 12, true), dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true)];
        off += 24;

        positions = new Float32Array(vCount * 3);
        uvs = new Float32Array(vCount * 2);
        const center = [
          (min[0] + max[0]) * 0.5,
          (min[1] + max[1]) * 0.5,
          (min[2] + max[2]) * 0.5,
        ];
        const step = [
          (max[0] - min[0]) / 65534,
          (max[1] - min[1]) / 65534,
          (max[2] - min[2]) / 65534,
        ];

        let acc = 0;
        for (let k = 0; k < 3; k++) {
          const c = center[k], s = step[k];
          for (let i = 0; i < vCount; i++) {
            acc = (acc + dv.getUint16(off, true)) & 0xffff;
            off += 2;
            const q = acc >= 0x8000 ? acc - 0x10000 : acc;
            positions[i * 3 + k] = c + q * s;
          }
        }
      }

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
    };
  }

  return { meshes };
}

export const parseH3M1 = parseModelsPack;

export const FRAME_VERSION = 8;
export const FRAME_HEADER = 24;
export const TRANSIT_STRIDE = 10;
export const CAMERA_STRIDE = 34;
export const PROJECTILE_STRIDE = 17;
export const UNIT_STRIDE = 30;
export const PICKUP_STRIDE = 15;
export const VEHICLE_STRIDE = 48;
// 24..25 front/rear wheel or left/right track phases, 26..41 suspension,
// 42..43 contact and sliding masks, 44 gear, 45 brakes, 46..47 type overlays.;

export function parseRenderFrame(memBuffer, renderPtr) {
  if (renderPtr == null) return null;
  const hdr = new Uint32Array(memBuffer, renderPtr, FRAME_HEADER);
  if (hdr[0] !== 0x46523348 || hdr[1] !== FRAME_VERSION) return null;
  const f = new Float32Array(memBuffer, renderPtr, hdr[13]);
  return {
    version: hdr[1],
    camOff: hdr[2],
    unitCount: hdr[3],
    unitsOff: hdr[4],
    unitStride: UNIT_STRIDE,
    pickupCount: hdr[5],
    pickupStride: PICKUP_STRIDE,
    pickupsOff: hdr[6],
    projCount: hdr[7],
    projsOff: hdr[8], projectileStride: PROJECTILE_STRIDE,
    equipCount: hdr[9],
    equipsOff: hdr[10],
    vfxCount: hdr[11],
    vfxOff: hdr[12],
    sceneryCount: hdr[16], sceneryOff: hdr[17],
    vehicleCount: hdr[18], vehicleOff: hdr[19], vehicleStride: VEHICLE_STRIDE,
    length: hdr[13],
    tick: hdr[14],
    matchOver: hdr[15] !== 0,
    f,
  };
}

export function parseSpartanSkin(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  const magic = ascii4(dv, 0);
  if (magic !== "H3S1") throw new Error(`Invalid H3S1 magic: ${magic}`);
  const vertexCount = dv.getUint16(4, true);
  const boneCount = dv.getUint16(6, true);
  const P = (8 + boneCount + 3) & ~3;
  const expectedSize = P + 92 * boneCount + 8 * vertexCount;
  if (arrayBuffer.byteLength < expectedSize) {
    throw new Error(`H3S1 truncated: ${arrayBuffer.byteLength} < ${expectedSize}`);
  }

  const parents = new Int8Array(boneCount);
  for (let b = 0; b < boneCount; b++) {
    parents[b] = dv.getInt8(8 + b);
  }

  const bindPos = new Float32Array(boneCount * 3);
  const bindPosOff = P;
  for (let i = 0; i < boneCount * 3; i++) {
    bindPos[i] = dv.getFloat32(bindPosOff + i * 4, true);
  }

  const bindQuat = new Float32Array(boneCount * 4);
  const bindQuatOff = P + 12 * boneCount;
  for (let i = 0; i < boneCount * 4; i++) {
    bindQuat[i] = dv.getFloat32(bindQuatOff + i * 4, true);
  }

  const invBindMat4 = new Float32Array(boneCount * 16);
  const invBindOff = P + 28 * boneCount;
  for (let i = 0; i < boneCount * 16; i++) {
    invBindMat4[i] = dv.getFloat32(invBindOff + i * 4, true);
  }

  const joints = new Uint8Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);
  let off = P + 92 * boneCount;
  for (let v = 0; v < vertexCount; v++) {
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

  return { vertexCount, boneCount, parents, bindPos, bindQuat, invBindMat4, joints, weights };
}

export async function parseSpartanAnims(compressedBuffer, animMeta) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  const magic = ascii4(dv, 0);
  if (magic !== "H3A2" && magic !== "H3A1") {
    throw new Error(`Invalid H3A2/H3A1 magic: ${magic}`);
  }
  const boneCount = dv.getUint16(4, true);
  const clipCount = dv.getUint16(6, true);
  if (boneCount !== 21) throw new Error(`Expected 21 animation bones, got ${boneCount}`);

  const frameBytes = animMeta.frame_bytes || 180;
  const clips = {};
  for (const [name, c] of Object.entries(animMeta.clips)) {
    const frames = c.frames;
    const pelvis = new Float32Array(frames * 3);
    const rotations = new Float32Array(frames * boneCount * 4);
    for (let f = 0; f < frames; f++) {
      const recOff = c.offset + f * frameBytes;
      const po = f * 3;
      pelvis[po] = dv.getFloat32(recOff, true);
      pelvis[po + 1] = dv.getFloat32(recOff + 4, true);
      pelvis[po + 2] = dv.getFloat32(recOff + 8, true);

      for (let b = 0; b < boneCount; b++) {
        const qOff = recOff + 12 + b * 8;
        const x = dv.getInt16(qOff, true) / 32767.0;
        const y = dv.getInt16(qOff + 2, true) / 32767.0;
        const z = dv.getInt16(qOff + 4, true) / 32767.0;
        const w = dv.getInt16(qOff + 6, true) / 32767.0;
        const invLen = 1.0 / (Math.hypot(x, y, z, w) || 1.0);
        const qo = (f * boneCount + b) * 4;
        rotations[qo] = x * invLen;
        rotations[qo + 1] = y * invLen;
        rotations[qo + 2] = z * invLen;
        rotations[qo + 3] = w * invLen;
      }
    }
    const loopFrame = c.loop_frame || 0;
    const handTranslations = c.hand_translations || null;
    clips[name] = {
      name,
      frames,
      fps: c.fps || animMeta.fps || 30,
      loop: !!c.loop,
      loop_frame: loopFrame,
      loopFrame,
      animation_type: c.animation_type ?? 0,
      screen: c.screen || null,
      rot_mask: (c.rot_mask ?? 0x1fffff) >>> 0,
      trans_mask: (c.trans_mask ?? 0x180001) >>> 0,
      static_rot_mask: (c.static_rot_mask ?? 0) >>> 0,
      animated_rot_mask: (c.animated_rot_mask ?? 0) >>> 0,
      static_trans_mask: (c.static_trans_mask ?? 0) >>> 0,
      animated_trans_mask: (c.animated_trans_mask ?? 0) >>> 0,
      hand_translations: handTranslations,
      handTranslations,
      turn_deltas: c.turn_deltas || null,
      pelvis,
      rotations,
      quats: rotations,
    };
  }

  return {
    magic,
    boneCount,
    clipCount,
    bones: animMeta.bones,
    parents: animMeta.parents,
    lHand: animMeta.l_hand ?? 19,
    rHand: animMeta.r_hand ?? 20,
    handMarkers: animMeta.hand_markers || null,
    weaponMarkers: animMeta.weapon_markers || null,
    tracks: animMeta.tracks || {},
    clips,
  };
}

export async function parseFpAnims(compressedBuffer, meta) {
  const raw = await inflateZlib(compressedBuffer);
  const dv = new DataView(raw);
  const magic = ascii4(dv, 0);
  if (magic !== "H3FP") throw new Error(`Invalid H3FP magic: ${magic}`);
  const version = dv.getUint16(4, true);
  if (version !== 1) throw new Error(`Unsupported H3FP version: ${version}`);
  const graphCount = dv.getUint16(6, true);
  const distinctClipCount = dv.getUint32(8, true);

  const decodedByOffset = new Map();

  const decodeBlock = (cursor, blockMask, keyCount, nodeCount) => {
    const rot = new Array(nodeCount).fill(null);
    const trans = new Array(nodeCount).fill(null);
    const scale = new Array(nodeCount).fill(null);
    const rotNodes = [];
    const transNodes = [];
    const scaleNodes = [];

    const rotMask = blockMask?.rot_mask || [0, 0];
    const transMask = blockMask?.trans_mask || [0, 0];
    const scaleMask = blockMask?.scale_mask || [0, 0];

    for (let i = 0; i < nodeCount; i++) {
      if (((rotMask[i >>> 5] >>> (i & 31)) & 1) !== 0) {
        const arr = new Float32Array(keyCount * 4);
        for (let k = 0; k < keyCount; k++) {
          const x = dv.getInt16(cursor, true) / 32767.0;
          const y = dv.getInt16(cursor + 2, true) / 32767.0;
          const z = dv.getInt16(cursor + 4, true) / 32767.0;
          const w = dv.getInt16(cursor + 6, true) / 32767.0;
          cursor += 8;
          const invLen = 1.0 / (Math.hypot(x, y, z, w) || 1.0);
          const o = k * 4;
          arr[o] = x * invLen;
          arr[o + 1] = y * invLen;
          arr[o + 2] = z * invLen;
          arr[o + 3] = w * invLen;
        }
        rot[i] = arr;
        rotNodes.push(i);
      }
    }

    for (let i = 0; i < nodeCount; i++) {
      if (((transMask[i >>> 5] >>> (i & 31)) & 1) !== 0) {
        const arr = new Float32Array(keyCount * 3);
        for (let k = 0; k < keyCount; k++) {
          const o = k * 3;
          arr[o] = dv.getFloat32(cursor, true);
          arr[o + 1] = dv.getFloat32(cursor + 4, true);
          arr[o + 2] = dv.getFloat32(cursor + 8, true);
          cursor += 12;
        }
        trans[i] = arr;
        transNodes.push(i);
      }
    }

    for (let i = 0; i < nodeCount; i++) {
      if (((scaleMask[i >>> 5] >>> (i & 31)) & 1) !== 0) {
        const arr = new Float32Array(keyCount);
        for (let k = 0; k < keyCount; k++) {
          arr[k] = dv.getFloat32(cursor, true);
          cursor += 4;
        }
        scale[i] = arr;
        scaleNodes.push(i);
      }
    }

    return {
      nextCursor: cursor,
      block: { rot, trans, scale, rotNodes, transNodes, scaleNodes },
    };
  };

  for (const [graphName, g] of Object.entries(meta.graphs)) {
    const nodeCount = g.node_count;
    for (const [clipName, c] of Object.entries(g.clips)) {
      if (decodedByOffset.has(c.offset)) continue;
      let cursor = c.offset;
      const stRes = decodeBlock(cursor, c.static, 1, nodeCount);
      cursor = stRes.nextCursor;
      const anRes = decodeBlock(cursor, c.animated, c.frames, nodeCount);
      cursor = anRes.nextCursor;
      const expectedEnd = c.offset + c.bytes;
      if (cursor !== expectedEnd) {
        throw new Error(
          `H3FP decode cursor mismatch on ${graphName}.${clipName} at offset ${c.offset}: got ${cursor}, expected ${expectedEnd}`
        );
      }
      decodedByOffset.set(c.offset, {
        offset: c.offset,
        bytes: c.bytes,
        frames: c.frames,
        nodeCount,
        staticTracks: stRes.block,
        animTracks: anRes.block,
      });
    }
  }

  return {
    version,
    graphCount,
    distinctClipCount,
    weapons: meta.weapons,
    graphs: meta.graphs,
    decodedByOffset,
  };
}
