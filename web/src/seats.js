import { blendScreenFrames } from "./blend_screen.js";
import { mat4FromPosQuat } from "./anim.js";
import { parseSpartanAnims } from "./packs.js";

const REAL_EPSILON = 1e-4;

const WEAPON_CLASS_BY_INDEX = [
  "rifle",
  "pistol",
  "dual",
  "sword",
  "hammer",
  "missile",
  "support",
  "turret",
];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function mulMat4(out, outOff, a, aOff, b, bOff) {
  const a00 = a[aOff],     a01 = a[aOff + 1], a02 = a[aOff + 2], a03 = a[aOff + 3];
  const a10 = a[aOff + 4], a11 = a[aOff + 5], a12 = a[aOff + 6], a13 = a[aOff + 7];
  const a20 = a[aOff + 8], a21 = a[aOff + 9], a22 = a[aOff + 10], a23 = a[aOff + 11];
  const a30 = a[aOff + 12], a31 = a[aOff + 13], a32 = a[aOff + 14], a33 = a[aOff + 15];
  for (let c = 0; c < 4; c++) {
    const bo = bOff + c * 4;
    const b0 = b[bo], b1 = b[bo + 1], b2 = b[bo + 2], b3 = b[bo + 3];
    const oo = outOff + c * 4;
    out[oo]     = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oo + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oo + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oo + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

function trMat4FromMarker(marker) {
  const out = new Float32Array(16);
  const p = marker?.pos || [0, 0, 0];
  const q = marker?.quat || [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(out, 0, p[0], p[1], p[2], q[0] / len, q[1] / len, q[2] / len, q[3] / len);
  return out;
}

function normalizeWeaponClass(weaponClass, driver) {
  if (typeof weaponClass === "number") {
    return WEAPON_CLASS_BY_INDEX[clamp(weaponClass | 0, 0, WEAPON_CLASS_BY_INDEX.length - 1)] || "any";
  }
  if (typeof weaponClass === "string" && weaponClass.length > 0) {
    return weaponClass;
  }
  return driver ? "unarmed" : "any";
}

function sampleClipFrame(clip, frameFloat, boneCount, bindPos, lHandIdx, rHandIdx, outPos, outQuat) {
  const { pelvis, rotations, frames, loop, loopFrame, handTranslations } = clip;
  const maxFrame = Math.max(0, frames - 1);
  let f = frameFloat;
  if (frames <= 1) {
    f = 0;
  } else if (loop) {
    const raw = Math.max(0, f);
    if (raw < frames) {
      f = raw;
    } else {
      const span = Math.max(1, frames - loopFrame);
      f = loopFrame + ((raw - loopFrame) % span);
    }
  } else {
    f = clamp(f, 0, maxFrame);
  }

  const f0 = Math.floor(f) % Math.max(1, frames);
  const frac = f - Math.floor(f);
  let f1 = f0 + 1;
  if (f1 >= frames) f1 = loop ? loopFrame : maxFrame;

  const p0 = f0 * 3, p1 = f1 * 3;
  const rootTx = pelvis[p0] + (pelvis[p1] - pelvis[p0]) * frac;
  const rootTy = pelvis[p0 + 1] + (pelvis[p1 + 1] - pelvis[p0 + 1]) * frac;
  const rootTz = pelvis[p0 + 2] + (pelvis[p1 + 2] - pelvis[p0 + 2]) * frac;

  for (let b = 0; b < boneCount; b++) {
    const q0Off = (f0 * boneCount + b) * 4;
    const q1Off = (f1 * boneCount + b) * 4;
    const x0 = rotations[q0Off], y0 = rotations[q0Off + 1], z0 = rotations[q0Off + 2], w0 = rotations[q0Off + 3];
    let x1 = rotations[q1Off], y1 = rotations[q1Off + 1], z1 = rotations[q1Off + 2], w1 = rotations[q1Off + 3];
    if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
      x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
    }
    const qx = x0 + (x1 - x0) * frac;
    const qy = y0 + (y1 - y0) * frac;
    const qz = z0 + (z1 - z0) * frac;
    const qw = w0 + (w1 - w0) * frac;
    const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
    const qo = b * 4;
    outQuat[qo]     = qx * invLen;
    outQuat[qo + 1] = qy * invLen;
    outQuat[qo + 2] = qz * invLen;
    outQuat[qo + 3] = qw * invLen;

    const po = b * 3;
    if (b === 0) {
      outPos[0] = rootTx; outPos[1] = rootTy; outPos[2] = rootTz;
    } else if (b === lHandIdx && handTranslations) {
      outPos[po] = handTranslations[0][0];
      outPos[po + 1] = handTranslations[0][1];
      outPos[po + 2] = handTranslations[0][2];
    } else if (b === rHandIdx && handTranslations) {
      outPos[po] = handTranslations[1][0];
      outPos[po + 1] = handTranslations[1][1];
      outPos[po + 2] = handTranslations[1][2];
    } else {
      outPos[po] = bindPos[po];
      outPos[po + 1] = bindPos[po + 1];
      outPos[po + 2] = bindPos[po + 2];
    }
  }
}

// animations/animation_compute_orientations.cpp compute_node_orientations_from_blend_screen
function sampleBlendScreen(clip, bounds, yaw, pitch, boneCount, bindPos, lHandIdx, rHandIdx, posA, quatA, posB, quatB, outPos, outQuat) {
  const {frame0,frame1,frac}=blendScreenFrames(bounds,yaw,pitch);
  if (frac < REAL_EPSILON || frame0 === frame1) {
    sampleClipFrame(clip, frame0, boneCount, bindPos, lHandIdx, rHandIdx, outPos, outQuat);
    return;
  }
  if (1 - frac < REAL_EPSILON) {
    sampleClipFrame(clip, frame1, boneCount, bindPos, lHandIdx, rHandIdx, outPos, outQuat);
    return;
  }

  sampleClipFrame(clip, frame0, boneCount, bindPos, lHandIdx, rHandIdx, posA, quatA);
  sampleClipFrame(clip, frame1, boneCount, bindPos, lHandIdx, rHandIdx, posB, quatB);
  const invT = 1 - frac;
  for (let b = 0; b < boneCount; b++) {
    const po = b * 3;
    outPos[po]     = posA[po] * invT + posB[po] * frac;
    outPos[po + 1] = posA[po + 1] * invT + posB[po + 1] * frac;
    outPos[po + 2] = posA[po + 2] * invT + posB[po + 2] * frac;

    const qo = b * 4;
    const x0 = quatA[qo], y0 = quatA[qo + 1], z0 = quatA[qo + 2], w0 = quatA[qo + 3];
    let x1 = quatB[qo], y1 = quatB[qo + 1], z1 = quatB[qo + 2], w1 = quatB[qo + 3];
    if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
      x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
    }
    const qx = x0 * invT + x1 * frac;
    const qy = y0 * invT + y1 * frac;
    const qz = z0 * invT + z1 * frac;
    const qw = w0 * invT + w1 * frac;
    const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
    outQuat[qo]     = qx * invLen;
    outQuat[qo + 1] = qy * invLen;
    outQuat[qo + 2] = qz * invLen;
    outQuat[qo + 3] = qw * invLen;
  }
}

// animations/animation_compute_orientations.cpp animation_blend_node_orientations
function applyOverlay(clip, layerPos, layerQuat, weight, boneCount, outPos, outQuat) {
  const w = clamp(weight, 0, 1);
  if (w <= REAL_EPSILON) return;
  const rMask = clip.rot_mask >>> 0;
  const tMask = clip.trans_mask >>> 0;
  const invW = 1 - w;
  for (let b = 0; b < boneCount; b++) {
    if ((rMask >>> b) & 1) {
      const qo = b * 4;
      let dx = layerQuat[qo], dy = layerQuat[qo + 1], dz = layerQuat[qo + 2], dw = layerQuat[qo + 3];
      if (dw < 0) {
        dx = -dx; dy = -dy; dz = -dz; dw = -dw;
      }
      let qx = dx * w;
      let qy = dy * w;
      let qz = dz * w;
      let qw = invW + dw * w;
      const invL = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      qx *= invL; qy *= invL; qz *= invL; qw *= invL;

      const bx = outQuat[qo], by = outQuat[qo + 1], bz = outQuat[qo + 2], bw = outQuat[qo + 3];
      outQuat[qo]     = bw * qx + bx * qw + by * qz - bz * qy;
      outQuat[qo + 1] = bw * qy - bx * qz + by * qw + bz * qx;
      outQuat[qo + 2] = bw * qz + bx * qy - by * qx + bz * qw;
      outQuat[qo + 3] = bw * qw - bx * qx - by * qy - bz * qz;
    }
    if ((tMask >>> b) & 1) {
      const po = b * 3;
      outPos[po]     += layerPos[po] * w;
      outPos[po + 1] += layerPos[po + 1] * w;
      outPos[po + 2] += layerPos[po + 2] * w;
    }
  }
}

function applyReplacement(clip, layerPos, layerQuat, boneCount, outPos, outQuat) {
  const rMask = clip.rot_mask >>> 0;
  const tMask = clip.trans_mask >>> 0;
  for (let b = 0; b < boneCount; b++) {
    if ((rMask >>> b) & 1) {
      const qo = b * 4;
      outQuat[qo] = layerQuat[qo];
      outQuat[qo + 1] = layerQuat[qo + 1];
      outQuat[qo + 2] = layerQuat[qo + 2];
      outQuat[qo + 3] = layerQuat[qo + 3];
    }
    if ((tMask >>> b) & 1) {
      const po = b * 3;
      outPos[po] = layerPos[po];
      outPos[po + 1] = layerPos[po + 1];
      outPos[po + 2] = layerPos[po + 2];
    }
  }
}

export async function parseSeats(compressedBuffer, seatMeta) {
  const pack = await parseSpartanAnims(compressedBuffer, seatMeta);
  const screens = seatMeta.blend_screens || {};
  for (const [name, c] of Object.entries(seatMeta.clips || {})) {
    if (c.blend_screen && screens[c.blend_screen] && pack.clips[name]) {
      pack.clips[name].blendScreen = screens[c.blend_screen];
      pack.clips[name].blendScreenName = c.blend_screen;
    }
  }
  const seatsByLabel = {};
  const vehicles = seatMeta.vehicles || {};
  for (const v of Object.values(vehicles)) {
    for (const s of v.seats || []) {
      if (!seatsByLabel[s.label]) seatsByLabel[s.label] = s;
    }
  }
  return {
    ...pack,
    blendScreens: screens,
    modes: seatMeta.modes || {},
    vehicles,
    seatsByLabel,
    coverage: seatMeta.coverage || null,
  };
}

// objects/objects.cpp object_attach_to_marker & object_compute_node_matrices_non_recursive
export function buildSeatModelMatrix(out, vehicleMat4, seatPos, seatQuat) {
  const local = new Float32Array(16);
  const p = seatPos || [0, 0, 0];
  const q = seatQuat || [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(local, 0, p[0], p[1], p[2], q[0] / len, q[1] / len, q[2] / len, q[3] / len);
  if (vehicleMat4) {
    mulMat4(out, 0, vehicleMat4, 0, local, 0);
  } else {
    out.set(local);
  }
  return out;
}

export class SeatPoseEvaluator {
  constructor(skin, seatsPack, weaponMarkers = null) {
    this.skin = skin;
    this.seats = seatsPack;
    this.boneCount = skin.boneCount;

    const hm = seatsPack.handMarkers || {};
    this.rHandNode = hm.right_hand?.node ?? seatsPack.rHand ?? 20;
    this.lHandNode = hm.left_hand?.node ?? seatsPack.lHand ?? 19;
    this.rHandMarkerMat = trMat4FromMarker(hm.right_hand);
    this.lHandMarkerMat = trMat4FromMarker(hm.left_hand);

    this.weaponInvMats = new Map();
    const wmSrc = weaponMarkers || seatsPack.weaponMarkers;
    if (wmSrc) {
      for (const [wid, wm] of Object.entries(wmSrc)) {
        this.weaponInvMats.set(wid, trMat4FromMarker(wm?.inverse));
      }
    }

    const n = this.boneCount;
    this._pos = new Float32Array(n * 3);
    this._quat = new Float32Array(n * 4);
    this._layerPos = new Float32Array(n * 3);
    this._layerQuat = new Float32Array(n * 4);
    this._tmpPosA = new Float32Array(n * 3);
    this._tmpQuatA = new Float32Array(n * 4);
    this._tmpPosB = new Float32Array(n * 3);
    this._tmpQuatB = new Float32Array(n * 4);
    this._localMat = new Float32Array(16);
    this._rotMat = new Float32Array(16);
    this._tmpMat = new Float32Array(16);
    this._tmpMat2 = new Float32Array(16);
  }

  getSeatDefinition(key) {
    if (typeof key === "string") {
      return this.seats.seatsByLabel[key] || null;
    }
    if (!key) return null;
    const { vehicleId, seatIndex, label } = key;
    if (vehicleId != null && seatIndex != null) {
      const v = this.seats.vehicles[vehicleId];
      if (v && v.seats[seatIndex]) return v.seats[seatIndex];
    }
    if (label) {
      return this.seats.seatsByLabel[label] || null;
    }
    return null;
  }

  hasSeatPose(key) {
    const def = this.getSeatDefinition(key);
    const label = def ? def.label : (typeof key === "string" ? key : key?.label);
    return !!(label && this.seats.modes[label]);
  }

  // animations/animation_definitions.cpp c_model_animation_graph search fallback: (mode, wc) -> (mode, any)
  _resolveLayer(mode, wc, field) {
    const table = mode.weapon_classes;
    if (table[wc] && table[wc][field]) return table[wc][field];
    if (wc === "unarmed" && table.any && table.any[field]) return table.any[field];
    if (table.any && table.any[field]) return table.any[field];
    if (field === "aim" && table.unarmed && table.unarmed.aim) return table.unarmed.aim;
    return null;
  }

  evaluate(key, state = {}, out = null) {
    const def = this.getSeatDefinition(key);
    const label = def ? def.label : (typeof key === "string" ? key : key?.label);
    const mode = label ? this.seats.modes[label] : null;
    if (!mode) return null;

    const {
      timeSec = 0,
      weaponClass = null,
      weaponName = null,
      aimYaw = 0,
      aimPitch = 0,
      aimWeight = 1,
      lookYaw = 0,
      lookPitch = 0,
      lookWeight = 1,
      accel = null,
      accelWeight = 1,
      fireTimeSec = -1,
      fireWeight = 1,
      bakeSeatRotation = false,
      vehicleMat4 = null,
    } = state;

    const wc = normalizeWeaponClass(weaponClass, def?.driver);
    const idleName = this._resolveLayer(mode, wc, "idle");
    const idleClip = idleName ? this.seats.clips[idleName] : null;
    if (!idleClip) return null;

    const n = this.boneCount;
    const { bindPos, parents, invBindMat4 } = this.skin;
    const lHandIdx = this.seats.lHand ?? 19;
    const rHandIdx = this.seats.rHand ?? 20;

    sampleClipFrame(
      idleClip,
      Math.max(0, timeSec) * (idleClip.fps || 30),
      n,
      bindPos,
      lHandIdx,
      rHandIdx,
      this._pos,
      this._quat
    );

    const applied = { idle: idleName, aim: null, look: null, acc: [null, null, null], fire: null };

    // 1. 2D aim blend screen overlay (aim_still_up)
    const aimName = this._resolveLayer(mode, wc, "aim");
    const aimClip = aimName ? this.seats.clips[aimName] : null;
    if (aimClip && aimClip.blendScreen && aimWeight > REAL_EPSILON) {
      sampleBlendScreen(
        aimClip,
        aimClip.blendScreen,
        aimYaw,
        aimPitch,
        n,
        bindPos,
        lHandIdx,
        rHandIdx,
        this._tmpPosA,
        this._tmpQuatA,
        this._tmpPosB,
        this._tmpQuatB,
        this._layerPos,
        this._layerQuat
      );
      applyOverlay(aimClip, this._layerPos, this._layerQuat, aimWeight, n, this._pos, this._quat);
      applied.aim = aimName;
    }

    // 2. 2D look blend screen overlay (look), subtracting applied aim per units/unit_animation.cpp:1239
    const lookName = this._resolveLayer(mode, wc, "look");
    const lookClip = lookName ? this.seats.clips[lookName] : null;
    if (lookClip && lookClip.blendScreen && lookWeight > REAL_EPSILON) {
      const ly = applied.aim ? lookYaw - aimYaw * clamp(aimWeight, 0, 1) : lookYaw;
      const lp = applied.aim ? lookPitch - aimPitch * clamp(aimWeight, 0, 1) : lookPitch;
      sampleBlendScreen(
        lookClip,
        lookClip.blendScreen,
        ly,
        lp,
        n,
        bindPos,
        lHandIdx,
        rHandIdx,
        this._tmpPosA,
        this._tmpQuatA,
        this._tmpPosB,
        this._tmpQuatB,
        this._layerPos,
        this._layerQuat
      );
      applyOverlay(lookClip, this._layerPos, this._layerQuat, lookWeight, n, this._pos, this._quat);
      applied.look = lookName;
    }

    // 3. 1D seat acceleration overlays (units/unit_animation.cpp:1095-1101)
    const accNames = this._resolveLayer(mode, wc, "acc");
    if (accNames && accel && accelWeight > REAL_EPSILON) {
      for (let axis = 0; axis < 3; axis++) {
        const aName = accNames[axis];
        const aClip = aName ? this.seats.clips[aName] : null;
        if (!aClip) continue;
        const raw = Number(accel[axis]) || 0;
        const ratio = clamp(raw * 0.5 + 0.5, 0, 1);
        const frame = ratio * Math.max(0, aClip.frames - 1);
        sampleClipFrame(aClip, frame, n, bindPos, lHandIdx, rHandIdx, this._layerPos, this._layerQuat);
        applyOverlay(aClip, this._layerPos, this._layerQuat, accelWeight, n, this._pos, this._quat);
        applied.acc[axis] = aName;
      }
    }

    // 4. Optional firing layer
    const fireName = this._resolveLayer(mode, wc, "fire");
    const fireClip = fireName ? this.seats.clips[fireName] : null;
    if (fireClip && fireTimeSec >= 0 && fireWeight > REAL_EPSILON) {
      const fFrame = fireTimeSec * (fireClip.fps || 30);
      if (fFrame <= Math.max(0, fireClip.frames - 1) + REAL_EPSILON) {
        sampleClipFrame(fireClip, fFrame, n, bindPos, lHandIdx, rHandIdx, this._layerPos, this._layerQuat);
        if (fireClip.animation_type === 2) {
          applyReplacement(fireClip, this._layerPos, this._layerQuat, n, this._pos, this._quat);
        } else {
          applyOverlay(fireClip, this._layerPos, this._layerQuat, fireWeight, n, this._pos, this._quat);
        }
        applied.fire = fireName;
      }
    }

    const res = out || {
      nodeMatrices: new Float32Array(n * 16),
      boneMatrices: new Float32Array(n * 16),
      seatMat: new Float32Array(16),
      rHandMat: new Float32Array(16),
      lHandMat: new Float32Array(16),
      rWeaponMat: new Float32Array(16),
      lWeaponMat: new Float32Array(16),
      pelvisOffset: new Float32Array(3),
    };

    const seatPos = def ? def.pos : [0, 0, 0];
    const seatQuat = def ? def.quat : [0, 0, 0, 1];
    buildSeatModelMatrix(res.seatMat, vehicleMat4, seatPos, seatQuat);

    if (bakeSeatRotation) {
      const len = Math.hypot(seatQuat[0], seatQuat[1], seatQuat[2], seatQuat[3]) || 1;
      mat4FromPosQuat(
        this._rotMat, 0, 0, 0, 0,
        seatQuat[0] / len, seatQuat[1] / len, seatQuat[2] / len, seatQuat[3] / len
      );
    }

    const nodeMatrices = res.nodeMatrices;
    const boneMatrices = res.boneMatrices;
    for (let b = 0; b < n; b++) {
      const pOff = b * 3;
      const qOff = b * 4;
      mat4FromPosQuat(
        this._localMat, 0,
        this._pos[pOff], this._pos[pOff + 1], this._pos[pOff + 2],
        this._quat[qOff], this._quat[qOff + 1], this._quat[qOff + 2], this._quat[qOff + 3]
      );
      const wOff = b * 16;
      const p = parents[b];
      if (p >= 0) {
        mulMat4(this._tmpMat, 0, nodeMatrices, p * 16, this._localMat, 0);
        nodeMatrices.set(this._tmpMat, wOff);
      } else if (bakeSeatRotation) {
        mulMat4(this._tmpMat, 0, this._rotMat, 0, this._localMat, 0);
        nodeMatrices.set(this._tmpMat, wOff);
      } else {
        nodeMatrices.set(this._localMat, wOff);
      }
      mulMat4(this._tmpMat, 0, nodeMatrices, wOff, invBindMat4, wOff);
      boneMatrices.set(this._tmpMat, wOff);
    }

    res.pelvisOffset[0] = nodeMatrices[12];
    res.pelvisOffset[1] = nodeMatrices[13];
    res.pelvisOffset[2] = nodeMatrices[14];

    mulMat4(this._tmpMat2, 0, nodeMatrices, this.rHandNode * 16, this.rHandMarkerMat, 0);
    const rInv = weaponName ? this.weaponInvMats.get(weaponName) : null;
    if (rInv) mulMat4(res.rWeaponMat, 0, this._tmpMat2, 0, rInv, 0);
    else res.rWeaponMat.set(this._tmpMat2);
    res.rHandMat.set(this._tmpMat2);

    mulMat4(this._tmpMat2, 0, nodeMatrices, this.lHandNode * 16, this.lHandMarkerMat, 0);
    res.lWeaponMat.set(this._tmpMat2);
    res.lHandMat.set(this._tmpMat2);

    res.label = label;
    res.mode = label;
    res.weaponClass = wc;
    res.seat = def;
    res.layers = applied;
    return res;
  }
}
