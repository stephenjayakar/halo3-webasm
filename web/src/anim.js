import { blendScreenFrames } from "./blend_screen.js";
export { FpAnimator } from "./fp_anim.js";

export function mat4FromPosQuat(out, off, tx, ty, tz, qx, qy, qz, qw) {
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  out[off]      = 1 - 2 * (yy + zz);
  out[off + 1]  = 2 * (xy + wz);
  out[off + 2]  = 2 * (xz - wy);
  out[off + 3]  = 0;
  out[off + 4]  = 2 * (xy - wz);
  out[off + 5]  = 1 - 2 * (xx + zz);
  out[off + 6]  = 2 * (yz + wx);
  out[off + 7]  = 0;
  out[off + 8]  = 2 * (xz + wy);
  out[off + 9]  = 2 * (yz - wx);
  out[off + 10] = 1 - 2 * (xx + yy);
  out[off + 11] = 0;
  out[off + 12] = tx;
  out[off + 13] = ty;
  out[off + 14] = tz;
  out[off + 15] = 1;
}

function trMat4FromMarker(marker) {
  const out = new Float32Array(16);
  const p = marker?.pos || [0, 0, 0];
  const q = marker?.quat || [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(out, 0, p[0], p[1], p[2], q[0] / len, q[1] / len, q[2] / len, q[3] / len);
  return out;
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

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(t) {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function clipDuration(clip) {
  if (!clip || clip.frames <= 1) return 0;
  return (clip.frames - 1) / (clip.fps || 30);
}

function clipPhase(clip, timeSec) {
  const dur = clipDuration(clip);
  if (dur <= 1e-5) return 0;
  return ((timeSec % dur) + dur) % dur / dur;
}

function isMoveClip(name) {
  return !!name && (name.includes("move_") || name.includes("crouch_move_"));
}

const UNIT_ACTION = {
  1: "ready", 2: "put_away", 12: "ready_left", 13: "put_away_left",
  3: "melee_strike_1", 4: "melee_lunge", 5: "throw_grenade",
  6: "throw_equipment", 9: "melee_lunge_unaimed", 10: "melee_lunge_airborne",
  11: "melee_lunge_unaimed_airborne",
};

export class SpartanAnimator {
  constructor(skin, anims) {
    this.skin = skin;
    this.anims = anims;
    this.boneCount = skin.boneCount;
    this.states = new Map();

    const hm = anims.handMarkers || {};
    this.rHandNode = hm.right_hand?.node ?? anims.rHand ?? 20;
    this.lHandNode = hm.left_hand?.node ?? anims.lHand ?? 19;
    this.rHandMarkerMat = trMat4FromMarker(hm.right_hand);
    this.lHandMarkerMat = trMat4FromMarker(hm.left_hand);

    // units.cpp::unit_drop_item attaches to a biped marker directly.
    // Weapon grip inverses apply only while held.
    this.dropMarkers = Object.create(null);
    for (const id of ["drop", "drop_left", "drop_right", "right_hand"]) {
      const marker = hm[id];
      if (marker) this.dropMarkers[id] = { node: marker.node, local: trMat4FromMarker(marker) };
    }

    this.weaponInvMats = new Map();
    if (anims.weaponMarkers) {
      for (const [wid, wm] of Object.entries(anims.weaponMarkers)) {
        this.weaponInvMats.set(wid, trMat4FromMarker(wm?.inverse));
      }
    }

    const n = this.boneCount;
    this._posA = new Float32Array(n * 3);
    this._quatA = new Float32Array(n * 4);
    this._posB = new Float32Array(n * 3);
    this._quatB = new Float32Array(n * 4);
    this._posFinal = new Float32Array(n * 3);
    this._quatFinal = new Float32Array(n * 4);
    this._posLayer = new Float32Array(n * 3);
    this._quatLayer = new Float32Array(n * 4);

    this._localMat = new Float32Array(16);
    this._worldMats = new Float32Array(n * 16);
    this._tmpMat = new Float32Array(16);
    this._tmpMat2 = new Float32Array(16);
  }

  evaluateUnit(unitId, unitState, dt) {
    const {
      pos,
      yaw = 0,
      pitch = 0,
      crouchFrac = 0,
      alive = true,
      weaponName = "assault_rifle",
      dualName = null,
      grounded = true,
      velX = 0,
      velY = 0,
      velZ = 0,
      fireSeq = 0,
      dualFireSeq = 0,
      reloadProgress = 0,
      leftReloadProgress = 0,
      actionKind = 0,
      actionProgress = 0,
    } = unitState;

    let st = this.states.get(unitId);
    if (!st) {
      st = {
        prevAlive: alive,
        baseClip: "idle",
        baseTime: 0,
        prevBaseClip: null,
        prevBaseTime: 0,
        fadeElapsed: 1,
        fadeDur: 0.12,
        prevFireSeq: fireSeq,
        prevDualFireSeq: dualFireSeq,
        overlayClip: null,
        overlayTime: 0,
        leftOverlayClip: null,
        leftOverlayTime: 0,
        smoothPitch: pitch,
        boneMatrices: new Float32Array(this.boneCount * 16),
        nodeMatrices: new Float32Array(this.boneCount * 16),
        rWeaponMat: new Float32Array(16),
        lWeaponMat: new Float32Array(16),
        rHandMat: new Float32Array(16),
        lHandMat: new Float32Array(16),
      };
      this.states.set(unitId, st);
    }

    const safeDt = Math.max(0, Math.min(0.05, dt || 0));
    const clips = this.anims.clips;
    const isRespawn = !st.prevAlive && alive;
    const mode = (dualName ? "dual_" : "") + (crouchFrac > .5 ? "crouch" : "combat");
    const graph = this.anims.tracks?.[weaponName];
    const tracks = graph?.[mode] || graph?.combat || {};
    const left = this.anims.tracks?.[dualName]?.[mode];
    let actionClip = null, aimName = null;

    if (!alive) {
      if (st.prevAlive) {
        st.prevBaseClip = st.baseClip;
        st.prevBaseTime = st.baseTime;
        st.baseClip = "death";
        st.baseTime = 0;
        st.fadeElapsed = 0;
        st.fadeDur = 0.08;
        st.overlayClip = null;
        st.leftOverlayClip = null;
      } else {
        st.baseTime += safeDt;
        st.fadeElapsed = Math.min(st.fadeDur, st.fadeElapsed + safeDt);
      }
      st.prevAlive = false;
      st.prevFireSeq = fireSeq;
      st.prevDualFireSeq = dualFireSeq;
    } else {
      if (isRespawn) {
        st.prevBaseClip = null;
        st.fadeElapsed = 1;
        st.baseTime = 0;
        st.overlayClip = null;
        st.leftOverlayClip = null;
        st.prevFireSeq = fireSeq;
        st.prevDualFireSeq = dualFireSeq;
        st.smoothPitch = pitch;
      }
      st.prevAlive = true;

      st.smoothPitch += (pitch - st.smoothPitch) * Math.min(1, safeDt * 18);

      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      const vFwd = velX * cy + velY * sy;
      const vLeft = -velX * sy + velY * cy;
      const horizSpeed = Math.hypot(velX, velY);
      let motion = "idle";
      if (!grounded) motion = "airborne";
      else if (actionKind === 8 && horizSpeed < 1.5) motion = "land_hard";
      else if (actionKind === 7 && horizSpeed < 1.5) motion = "land_soft";
      else if (horizSpeed > (crouchFrac > .5 ? .18 : .22)) {
        motion = Math.abs(vFwd) >= Math.abs(vLeft)
          ? vFwd >= 0 ? "move_front" : "move_back"
          : vLeft >= 0 ? "move_left" : "move_right";
      }
      const desiredBase = tracks[motion] || (clips[motion] ? motion : tracks.idle || "idle");
      aimName = tracks[isMoveClip(motion) || !grounded ? "aim_move_up" : "aim_still_up"];

      if (st.baseClip !== desiredBase) {
        st.prevBaseClip = st.baseClip;
        st.prevBaseTime = st.baseTime;
        st.fadeElapsed = 0;
        st.fadeDur = 0.12;
        if (isMoveClip(st.prevBaseClip) && isMoveClip(desiredBase)) {
          const prevC = clips[st.prevBaseClip];
          const nextC = clips[desiredBase];
          st.baseTime = clipPhase(prevC, st.prevBaseTime) * clipDuration(nextC);
        } else {
          st.baseTime = 0;
        }
        st.baseClip = desiredBase;
      } else {
        st.baseTime += safeDt;
        st.fadeElapsed = Math.min(st.fadeDur, st.fadeElapsed + safeDt);
      }

      // Each hand has an independent mixer channel. Simultaneous events
      // must not cause the second hand's animation to disappear.
      if (fireSeq !== st.prevFireSeq) {
        st.overlayClip = tracks.fire_1;
        st.overlayTime = 0;
      } else if (st.overlayClip) {
        st.overlayTime += safeDt;
        if (st.overlayTime >= clipDuration(clips[st.overlayClip])) st.overlayClip = null;
      }
      if (dualFireSeq !== st.prevDualFireSeq) {
        st.leftOverlayClip = left?.fire_1_left;
        st.leftOverlayTime = 0;
      } else if (st.leftOverlayClip) {
        st.leftOverlayTime += safeDt;
        if (!left || st.leftOverlayTime >= clipDuration(clips[st.leftOverlayClip])) st.leftOverlayClip = null;
      }
      st.prevFireSeq = fireSeq;
      st.prevDualFireSeq = dualFireSeq;
    }

    // 1. Sample base locomotion (with 120 ms crossfade)
    const baseClipObj = clips[st.baseClip] || clips.idle;
    this._sampleClip(baseClipObj, st.baseTime, this._posFinal, this._quatFinal);
    if (st.prevBaseClip && st.fadeElapsed < st.fadeDur && clips[st.prevBaseClip]) {
      this._sampleClip(clips[st.prevBaseClip], st.prevBaseTime, this._posA, this._quatA);
      const alpha = smoothstep01(st.fadeElapsed / st.fadeDur);
      this._blendPoses(this._posA, this._quatA, this._posFinal, this._quatFinal, alpha, this._posFinal, this._quatFinal);
    }

    // unit_animation.cpp binds the upper body by class, weapon type,
    // action and stance. Preserve each animation's overlay/replacement type.
    if (alive) {
      const action = UNIT_ACTION[actionKind];
      if (action) {
        actionClip = (actionKind === 12 || actionKind === 13 ? left?.[action] : tracks[action]) || (action.startsWith("melee_") ? tracks.melee_strike_1 : null);
        this._applyUnitLayer(actionClip, actionProgress);
      } else if (reloadProgress > 0) {
        actionClip = tracks.reload_1;
        this._applyUnitLayer(actionClip, reloadProgress);
      }
      if (leftReloadProgress > 0) this._applyUnitLayer(left?.reload_1_left, leftReloadProgress);
      if (st.overlayClip) this._applyUnitLayer(st.overlayClip, 0, st.overlayTime);
      if (st.leftOverlayClip) this._applyUnitLayer(st.leftOverlayClip, 0, st.leftOverlayTime);

      // The body root already follows the aiming yaw. Use the supplied pitch
      // grid to orient the head, spine, arms and weapon as a single pose.
      const aim = clips[aimName];
      if (aim?.screen) {
        const {frame0, frame1, frac} = blendScreenFrames(aim.screen, 0, st.smoothPitch);
        this._sampleClip(aim, frame0 / aim.fps, this._posA, this._quatA);
        this._sampleClip(aim, frame1 / aim.fps, this._posB, this._quatB);
        this._blendPoses(this._posA, this._quatA, this._posB, this._quatB, frac, this._posLayer, this._quatLayer);
        this._applyMaskedOverlay(aim, this._posLayer, this._quatLayer, 1, this._posFinal, this._quatFinal);
      }
    }

    // 3. Forward kinematics
    const nBones = this.boneCount;
    const { parents, invBindMat4 } = this.skin;
    const worldMats = this._worldMats;
    const localMat = this._localMat;
    const tmpMat = this._tmpMat;

    for (let b = 0; b < nBones; b++) {
      const pOff = b * 3;
      const qOff = b * 4;
      mat4FromPosQuat(
        localMat, 0,
        this._posFinal[pOff], this._posFinal[pOff + 1], this._posFinal[pOff + 2],
        this._quatFinal[qOff], this._quatFinal[qOff + 1], this._quatFinal[qOff + 2], this._quatFinal[qOff + 3]
      );
      const wOff = b * 16;
      const p = parents[b];
      if (p >= 0) {
        mulMat4(tmpMat, 0, worldMats, p * 16, localMat, 0);
        worldMats.set(tmpMat, wOff);
      } else {
        worldMats.set(localMat, wOff);
      }

      mulMat4(tmpMat, 0, worldMats, wOff, invBindMat4, wOff);
      st.boneMatrices.set(tmpMat, wOff);
    }

    // 4. Authored 3P hand + weapon marker matrices: world[hand.node] * TR(hand) * TR(weapon_markers[id].inverse)
    mulMat4(this._tmpMat2, 0, worldMats, this.rHandNode * 16, this.rHandMarkerMat, 0);
    const rInv = this.weaponInvMats.get(weaponName);
    if (rInv) {
      mulMat4(st.rWeaponMat, 0, this._tmpMat2, 0, rInv, 0);
    } else {
      st.rWeaponMat.set(this._tmpMat2);
    }
    st.rHandMat.set(st.rWeaponMat);

    mulMat4(this._tmpMat2, 0, worldMats, this.lHandNode * 16, this.lHandMarkerMat, 0);
    const lInv = dualName ? this.weaponInvMats.get(dualName) : null;
    if (lInv) {
      mulMat4(st.lWeaponMat, 0, this._tmpMat2, 0, lInv, 0);
    } else {
      st.lWeaponMat.set(this._tmpMat2);
    }
    st.lHandMat.set(st.lWeaponMat);

    st.nodeMatrices.set(worldMats);
    return {
      nodeMatrices: st.nodeMatrices,
      dropMarkers: this.dropMarkers,
      boneMatrices: st.boneMatrices,
      rWeaponMat: st.rWeaponMat,
      lWeaponMat: st.lWeaponMat,
      rHandMat: st.rHandMat,
      lHandMat: st.lHandMat,
      clip: baseClipObj.name,
      aimName, actionClip, fireClip: st.overlayClip, leftFireClip: st.leftOverlayClip,
    };
  }

  _applyUnitLayer(name, progress, timeSec) {
    const clip = this.anims.clips[name];
    if (!clip) return;
    this._sampleClip(clip, timeSec ?? progress * clipDuration(clip), this._posLayer, this._quatLayer);
    if (clip.animation_type === 1) {
      this._applyMaskedOverlay(clip, this._posLayer, this._quatLayer, 1, this._posFinal, this._quatFinal);
    } else {
      this._applyMaskedReplacement(clip, this._posLayer, this._quatLayer, this._posFinal, this._quatFinal);
    }
  }

  _sampleClip(clip, timeSec, outPos, outQuat) {
    const nBones = this.boneCount;
    const { bindPos } = this.skin;
    const { pelvis, rotations, frames, fps, loop, loopFrame, handTranslations } = clip;

    let frameFloat = 0;
    if (frames > 1) {
      if (loop) {
        const rawF = Math.max(0, timeSec) * fps;
        if (rawF < frames) {
          frameFloat = rawF;
        } else {
          const span = Math.max(1, frames - loopFrame);
          frameFloat = loopFrame + ((rawF - loopFrame) % span);
        }
      } else {
        frameFloat = Math.min(frames - 1, Math.max(0, timeSec * fps));
      }
    }

    const f0 = Math.floor(frameFloat) % frames;
    const frac = frameFloat - Math.floor(frameFloat);
    let f1 = f0 + 1;
    if (f1 >= frames) f1 = loop ? loopFrame : frames - 1;

    const p0 = f0 * 3, p1 = f1 * 3;
    const rootTx = pelvis[p0] + (pelvis[p1] - pelvis[p0]) * frac;
    const rootTy = pelvis[p0 + 1] + (pelvis[p1 + 1] - pelvis[p0 + 1]) * frac;
    const rootTz = pelvis[p0 + 2] + (pelvis[p1 + 2] - pelvis[p0 + 2]) * frac;

    const lHandIdx = this.anims.lHand ?? 19;
    const rHandIdx = this.anims.rHand ?? 20;

    for (let b = 0; b < nBones; b++) {
      const q0Off = (f0 * nBones + b) * 4;
      const q1Off = (f1 * nBones + b) * 4;
      const x0 = rotations[q0Off], y0 = rotations[q0Off + 1], z0 = rotations[q0Off + 2], w0 = rotations[q0Off + 3];
      let x1 = rotations[q1Off], y1 = rotations[q1Off + 1], z1 = rotations[q1Off + 2], w1 = rotations[q1Off + 3];
      if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
        x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
      }
      let qx = x0 + (x1 - x0) * frac;
      let qy = y0 + (y1 - y0) * frac;
      let qz = z0 + (z1 - z0) * frac;
      let qw = w0 + (w1 - w0) * frac;
      const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      outQuat[b * 4] = qx * invLen;
      outQuat[b * 4 + 1] = qy * invLen;
      outQuat[b * 4 + 2] = qz * invLen;
      outQuat[b * 4 + 3] = qw * invLen;

      if (b === 0) {
        outPos[0] = rootTx; outPos[1] = rootTy; outPos[2] = rootTz;
      } else if (b === lHandIdx && handTranslations) {
        outPos[b * 3] = handTranslations[0][0];
        outPos[b * 3 + 1] = handTranslations[0][1];
        outPos[b * 3 + 2] = handTranslations[0][2];
      } else if (b === rHandIdx && handTranslations) {
        outPos[b * 3] = handTranslations[1][0];
        outPos[b * 3 + 1] = handTranslations[1][1];
        outPos[b * 3 + 2] = handTranslations[1][2];
      } else {
        outPos[b * 3] = bindPos[b * 3];
        outPos[b * 3 + 1] = bindPos[b * 3 + 1];
        outPos[b * 3 + 2] = bindPos[b * 3 + 2];
      }
    }
  }

  _blendPoses(posA, quatA, posB, quatB, alpha, outPos, outQuat) {
    const t = clamp(alpha, 0, 1);
    const invT = 1 - t;
    const nBones = this.boneCount;
    for (let b = 0; b < nBones; b++) {
      const pOff = b * 3;
      outPos[pOff] = posA[pOff] * invT + posB[pOff] * t;
      outPos[pOff + 1] = posA[pOff + 1] * invT + posB[pOff + 1] * t;
      outPos[pOff + 2] = posA[pOff + 2] * invT + posB[pOff + 2] * t;

      const qOff = b * 4;
      const x0 = quatA[qOff], y0 = quatA[qOff + 1], z0 = quatA[qOff + 2], w0 = quatA[qOff + 3];
      let x1 = quatB[qOff], y1 = quatB[qOff + 1], z1 = quatB[qOff + 2], w1 = quatB[qOff + 3];
      if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
        x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
      }
      let qx = x0 * invT + x1 * t;
      let qy = y0 * invT + y1 * t;
      let qz = z0 * invT + z1 * t;
      let qw = w0 * invT + w1 * t;
      const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      outQuat[qOff] = qx * invLen;
      outQuat[qOff + 1] = qy * invLen;
      outQuat[qOff + 2] = qz * invLen;
      outQuat[qOff + 3] = qw * invLen;
    }
  }

  _applyMaskedReplacement(clip, layerPos, layerQuat, outPos, outQuat) {
    const nBones = this.boneCount;
    const rMask = clip.rot_mask >>> 0;
    const tMask = clip.trans_mask >>> 0;
    for (let b = 0; b < nBones; b++) {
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

  _applyMaskedOverlay(clip, layerPos, layerQuat, weight, outPos, outQuat) {
    if (weight <= 1e-4) return;
    const nBones = this.boneCount;
    const rMask = clip.rot_mask >>> 0;
    const tMask = clip.trans_mask >>> 0;
    const invW = 1 - weight;
    for (let b = 0; b < nBones; b++) {
      if ((rMask >>> b) & 1) {
        const qo = b * 4;
        let dx = layerQuat[qo], dy = layerQuat[qo + 1], dz = layerQuat[qo + 2], dw = layerQuat[qo + 3];
        if (dw < 0) {
          dx = -dx; dy = -dy; dz = -dz; dw = -dw;
        }
        let qx = dx * weight;
        let qy = dy * weight;
        let qz = dz * weight;
        let qw = invW + dw * weight;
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
        outPos[po] += layerPos[po] * weight;
        outPos[po + 1] += layerPos[po + 1] * weight;
        outPos[po + 2] += layerPos[po + 2] * weight;
      }
    }
  }
}


// Decode the same animation inputs for the display and the deterministic
// simulation pose used by Havok when a unit drops an item or dies.
export function unitAnimationState(f, o, meshNames, leftReloadProgress=0) {
  const wMesh=Math.round(f[o+9]), dMesh=Math.round(f[o+10]);
  return {
    pos: [f[o], f[o + 1], f[o + 2]],
    yaw: f[o + 3],
    pitch: f[o + 4],
    crouchFrac: f[o + 5],
    alive: f[o + 8] > 0.5,
    weaponMeshIdx: wMesh,
    dualMeshIdx: dMesh,
    weaponName: meshNames.get(wMesh) || "assault_rifle",
    dualName: dMesh >= 0 ? (meshNames.get(dMesh) || null) : null,
    meleeLunge: f[o + 15],
    grounded: f[o + 20] > 0.5,
    velX: f[o + 21],
    velY: f[o + 22],
    velZ: f[o + 23],
    weaponClass: Math.round(f[o + 24]),
    fireSeq: Math.round(f[o + 25]),
    dualFireSeq: Math.round(f[o + 26]),
    reloadProgress: f[o + 27],
    leftReloadProgress: leftReloadProgress,
    actionKind: Math.round(f[o + 28]),
    actionProgress: f[o + 29],
  };
}
