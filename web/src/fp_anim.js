import { blendScreenFrames } from "./blend_screen.js";

function mat4Identity(out, off = 0) {
  out.fill(0, off, off + 16);
  out[off] = 1;
  out[off + 5] = 1;
  out[off + 10] = 1;
  out[off + 15] = 1;
}

function mat4FromTRSCustom(out, off, tx, ty, tz, qx, qy, qz, qw, s = 1) {
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  out[off]      = (1 - 2 * (yy + zz)) * s;
  out[off + 1]  = (2 * (xy + wz)) * s;
  out[off + 2]  = (2 * (xz - wy)) * s;
  out[off + 3]  = 0;
  out[off + 4]  = (2 * (xy - wz)) * s;
  out[off + 5]  = (1 - 2 * (xx + zz)) * s;
  out[off + 6]  = (2 * (yz + wx)) * s;
  out[off + 7]  = 0;
  out[off + 8]  = (2 * (xz + wy)) * s;
  out[off + 9]  = (2 * (yz - wx)) * s;
  out[off + 10] = (1 - 2 * (xx + yy)) * s;
  out[off + 11] = 0;
  out[off + 12] = tx;
  out[off + 13] = ty;
  out[off + 14] = tz;
  out[off + 15] = 1;
}

function mat4Mul(out, outOff, a, aOff, b, bOff) {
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

function invertMat4(out, m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) {
    mat4Identity(out, 0);
    return out;
  }
  det = 1.0 / det;
  out[0]  = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1]  = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2]  = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3]  = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4]  = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5]  = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6]  = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7]  = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8]  = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9]  = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

function mirrorYRowInPlace(mat, off) {
  mat[off + 1] = -mat[off + 1];
  mat[off + 5] = -mat[off + 5];
  mat[off + 9] = -mat[off + 9];
  mat[off + 13] = -mat[off + 13];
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

function computeFrameSample(clip, timeSec) {
  const frames = clip.frames || 1;
  if (frames <= 1) return { f0: 0, f1: 0, frac: 0 };
  const fps = clip.fps || 30;
  const loop = !!clip.loop;
  const loopFrame = clip.loop_frame || 0;
  let frameFloat;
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
  const f0 = Math.floor(frameFloat) % frames;
  const frac = frameFloat - Math.floor(frameFloat);
  let f1 = f0 + 1;
  if (f1 >= frames) f1 = loop ? loopFrame : frames - 1;
  return { f0, f1, frac };
}

function pickFirstClip(graph, names) {
  if (!graph || !graph.clips) return null;
  for (const name of names) {
    if (name && graph.clips[name]) return name;
  }
  return null;
}

export class FpAnimator {
  constructor(fpAnims, fpArmsSkin, modelsManifest) {
    this.fpAnims = fpAnims;
    this.skin = fpArmsSkin;
    this.modelsManifest = modelsManifest || null;
    this.invWeaponRootByGraph = new Map();

    for (const [gName, g] of Object.entries(fpAnims.graphs)) {
      const wr = g.weapon_root_bind || { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1 };
      const p = wr.pos || [0, 0, 0];
      const q = wr.quat || [0, 0, 0, 1];
      const s = wr.scale ?? 1;
      const qLen = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
      const m = new Float32Array(16);
      mat4FromTRSCustom(m, 0, p[0], p[1], p[2], q[0] / qLen, q[1] / qLen, q[2] / qLen, q[3] / qLen, s);
      const inv = new Float32Array(16);
      invertMat4(inv, m);
      this.invWeaponRootByGraph.set(gName, inv);
    }

    const maxNodes = 64;
    this._poseA = {
      pos: new Float32Array(maxNodes * 3),
      quat: new Float32Array(maxNodes * 4),
      scale: new Float32Array(maxNodes),
    };
    this._poseB = {
      pos: new Float32Array(maxNodes * 3),
      quat: new Float32Array(maxNodes * 4),
      scale: new Float32Array(maxNodes),
    };
    this._poseC = {
      pos: new Float32Array(maxNodes * 3),
      quat: new Float32Array(maxNodes * 4),
      scale: new Float32Array(maxNodes),
    };
    this._poseBlend = {
      pos: new Float32Array(maxNodes * 3),
      quat: new Float32Array(maxNodes * 4),
      scale: new Float32Array(maxNodes),
    };
    this._localMat = new Float32Array(16);
    this._rootOffsetMat = new Float32Array(16);
    this._worldMats = new Float32Array(maxNodes * 16);
    this._tmpMat = new Float32Array(16);

    this.armBones = new Float32Array(37 * 16);
    this.weaponMat = new Float32Array(16);
    this.dualArmBones = new Float32Array(37 * 16);
    this.dualWeaponMat = new Float32Array(16);

    this.reset();
  }

  reset() {
    this._primaryState = this._makeTrackState();
    this._dualState = this._makeTrackState();
  }

  _makeTrackState() {
    return {
      weaponName: null,
      clipName: null,
      clipTime: 0,
      prevClipName: null,
      prevClipTime: 0,
      fadeElapsed: 1,
      fadeDur: 0.09,
      locoTime: 0,
      overlayWeight: 0,
      prevFireSeq: null,
      fireClipName: null,
      fireTime: 0,
      fireVariant: 0,
      prevActionSeq: null,
      firePendingFadeOut: false,
    };
  }

  _sampleBaseClip(graph, clipName, timeSec, outPose, fallbackBaseName = "idle") {
    const clip = graph.clips[clipName] || graph.clips[fallbackBaseName] || graph.clips.idle;
    if (clip && (clip.animation_type || 0) === 1) {
      const baseName = graph.clips[fallbackBaseName] ? fallbackBaseName : "idle";
      this._sampleBaseClip(graph, baseName, timeSec, outPose, baseName);
      this._applyOverlay(graph, clipName, timeSec, 1.0, outPose);
      return;
    }

    const nodeCount = graph.node_count;
    const bind = graph.bind;
    for (let i = 0; i < nodeCount; i++) {
      const b = bind[i];
      if (b) {
        const p = b.pos || [0, 0, 0];
        const q = b.quat || [0, 0, 0, 1];
        const invL = 1.0 / (Math.hypot(q[0], q[1], q[2], q[3]) || 1.0);
        outPose.pos[i * 3] = p[0];
        outPose.pos[i * 3 + 1] = p[1];
        outPose.pos[i * 3 + 2] = p[2];
        outPose.quat[i * 4] = q[0] * invL;
        outPose.quat[i * 4 + 1] = q[1] * invL;
        outPose.quat[i * 4 + 2] = q[2] * invL;
        outPose.quat[i * 4 + 3] = q[3] * invL;
        outPose.scale[i] = b.scale ?? 1.0;
      } else {
        outPose.pos[i * 3] = 0;
        outPose.pos[i * 3 + 1] = 0;
        outPose.pos[i * 3 + 2] = 0;
        outPose.quat[i * 4] = 0;
        outPose.quat[i * 4 + 1] = 0;
        outPose.quat[i * 4 + 2] = 0;
        outPose.quat[i * 4 + 3] = 1;
        outPose.scale[i] = 1.0;
      }
    }

    if (!clip) return;
    const decoded = this.fpAnims.decodedByOffset.get(clip.offset);
    if (!decoded) return;

    const st = decoded.staticTracks;
    const an = decoded.animTracks;

    for (let idx = 0; idx < st.rotNodes.length; idx++) {
      const i = st.rotNodes[idx];
      const arr = st.rot[i];
      outPose.quat[i * 4] = arr[0];
      outPose.quat[i * 4 + 1] = arr[1];
      outPose.quat[i * 4 + 2] = arr[2];
      outPose.quat[i * 4 + 3] = arr[3];
    }
    for (let idx = 0; idx < st.transNodes.length; idx++) {
      const i = st.transNodes[idx];
      const arr = st.trans[i];
      outPose.pos[i * 3] = arr[0];
      outPose.pos[i * 3 + 1] = arr[1];
      outPose.pos[i * 3 + 2] = arr[2];
    }
    for (let idx = 0; idx < st.scaleNodes.length; idx++) {
      const i = st.scaleNodes[idx];
      outPose.scale[i] = st.scale[i][0];
    }

    const { f0, f1, frac } = computeFrameSample(clip, timeSec);

    for (let idx = 0; idx < an.rotNodes.length; idx++) {
      const i = an.rotNodes[idx];
      const arr = an.rot[i];
      const o0 = f0 * 4, o1 = f1 * 4;
      const x0 = arr[o0], y0 = arr[o0 + 1], z0 = arr[o0 + 2], w0 = arr[o0 + 3];
      let x1 = arr[o1], y1 = arr[o1 + 1], z1 = arr[o1 + 2], w1 = arr[o1 + 3];
      if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
        x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
      }
      let qx = x0 + (x1 - x0) * frac;
      let qy = y0 + (y1 - y0) * frac;
      let qz = z0 + (z1 - z0) * frac;
      let qw = w0 + (w1 - w0) * frac;
      const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      outPose.quat[i * 4] = qx * invLen;
      outPose.quat[i * 4 + 1] = qy * invLen;
      outPose.quat[i * 4 + 2] = qz * invLen;
      outPose.quat[i * 4 + 3] = qw * invLen;
    }

    for (let idx = 0; idx < an.transNodes.length; idx++) {
      const i = an.transNodes[idx];
      const arr = an.trans[i];
      const o0 = f0 * 3, o1 = f1 * 3;
      outPose.pos[i * 3] = arr[o0] + (arr[o1] - arr[o0]) * frac;
      outPose.pos[i * 3 + 1] = arr[o0 + 1] + (arr[o1 + 1] - arr[o0 + 1]) * frac;
      outPose.pos[i * 3 + 2] = arr[o0 + 2] + (arr[o1 + 2] - arr[o0 + 2]) * frac;
    }

    for (let idx = 0; idx < an.scaleNodes.length; idx++) {
      const i = an.scaleNodes[idx];
      const arr = an.scale[i];
      outPose.scale[i] = arr[f0] + (arr[f1] - arr[f0]) * frac;
    }
  }

  _applyOverlay(graph, clipName, timeSec, weight, outPose) {
    const w = clamp(weight, 0, 1);
    if (w <= 1e-4) return;
    const clip = graph.clips[clipName];
    if (!clip) return;
    const decoded = this.fpAnims.decodedByOffset.get(clip.offset);
    if (!decoded) return;

    const an = decoded.animTracks;
    const { f0, f1, frac } = computeFrameSample(clip, timeSec);

    for (let idx = 0; idx < an.rotNodes.length; idx++) {
      const i = an.rotNodes[idx];
      const arr = an.rot[i];
      const o0 = f0 * 4, o1 = f1 * 4;
      const x0 = arr[o0], y0 = arr[o0 + 1], z0 = arr[o0 + 2], w0 = arr[o0 + 3];
      let x1 = arr[o1], y1 = arr[o1 + 1], z1 = arr[o1 + 2], w1 = arr[o1 + 3];
      if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
        x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
      }
      let qx = x0 + (x1 - x0) * frac;
      let qy = y0 + (y1 - y0) * frac;
      let qz = z0 + (z1 - z0) * frac;
      let qw = w0 + (w1 - w0) * frac;
      const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      qx *= invLen; qy *= invLen; qz *= invLen; qw *= invLen;

      if (qw < 0) {
        qx = -qx; qy = -qy; qz = -qz; qw = -qw;
      }
      if (w < 1 - 1e-4) {
        if (qw > 0.9995) {
          qx *= w;
          qy *= w;
          qz *= w;
          qw = (1 - w) + qw * w;
        } else {
          const halfTheta = Math.acos(clamp(qw, -1, 1));
          const sinHalf = Math.sin(halfTheta);
          const s0 = Math.sin((1 - w) * halfTheta) / sinHalf;
          const s1 = Math.sin(w * halfTheta) / sinHalf;
          qx *= s1;
          qy *= s1;
          qz *= s1;
          qw = s0 + qw * s1;
        }
        const wLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
        qx *= wLen; qy *= wLen; qz *= wLen; qw *= wLen;
      }

      const qo = i * 4;
      const bx = outPose.quat[qo], by = outPose.quat[qo + 1], bz = outPose.quat[qo + 2], bw = outPose.quat[qo + 3];
      let rx = bw * qx + bx * qw + by * qz - bz * qy;
      let ry = bw * qy - bx * qz + by * qw + bz * qx;
      let rz = bw * qz + bx * qy - by * qx + bz * qw;
      let rw = bw * qw - bx * qx - by * qy - bz * qz;
      const rInvLen = 1.0 / (Math.hypot(rx, ry, rz, rw) || 1.0);
      outPose.quat[qo]     = rx * rInvLen;
      outPose.quat[qo + 1] = ry * rInvLen;
      outPose.quat[qo + 2] = rz * rInvLen;
      outPose.quat[qo + 3] = rw * rInvLen;
    }

    for (let idx = 0; idx < an.transNodes.length; idx++) {
      const i = an.transNodes[idx];
      const arr = an.trans[i];
      const o0 = f0 * 3, o1 = f1 * 3;
      const tx = arr[o0] + (arr[o1] - arr[o0]) * frac;
      const ty = arr[o0 + 1] + (arr[o1 + 1] - arr[o0 + 1]) * frac;
      const tz = arr[o0 + 2] + (arr[o1 + 2] - arr[o0 + 2]) * frac;
      outPose.pos[i * 3] += tx * w;
      outPose.pos[i * 3 + 1] += ty * w;
      outPose.pos[i * 3 + 2] += tz * w;
    }

    for (let idx = 0; idx < an.scaleNodes.length; idx++) {
      const i = an.scaleNodes[idx];
      const arr = an.scale[i];
      const s = arr[f0] + (arr[f1] - arr[f0]) * frac;
      outPose.scale[i] *= 1 + (s - 1) * w;
    }
  }

  _sampleClipPose(graph, clipName, timeSec, outPose, fallbackBaseName = "idle") {
    this._sampleBaseClip(graph, clipName, timeSec, outPose, fallbackBaseName);
  }

  _blendPoses(nodeCount, poseA, poseB, alpha, outPose) {
    const t = clamp(alpha, 0, 1);
    const invT = 1 - t;
    for (let i = 0; i < nodeCount; i++) {
      const pOff = i * 3;
      outPose.pos[pOff] = poseA.pos[pOff] * invT + poseB.pos[pOff] * t;
      outPose.pos[pOff + 1] = poseA.pos[pOff + 1] * invT + poseB.pos[pOff + 1] * t;
      outPose.pos[pOff + 2] = poseA.pos[pOff + 2] * invT + poseB.pos[pOff + 2] * t;

      const qOff = i * 4;
      const x0 = poseA.quat[qOff], y0 = poseA.quat[qOff + 1], z0 = poseA.quat[qOff + 2], w0 = poseA.quat[qOff + 3];
      let x1 = poseB.quat[qOff], y1 = poseB.quat[qOff + 1], z1 = poseB.quat[qOff + 2], w1 = poseB.quat[qOff + 3];
      if (x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1 < 0) {
        x1 = -x1; y1 = -y1; z1 = -z1; w1 = -w1;
      }
      let qx = x0 * invT + x1 * t;
      let qy = y0 * invT + y1 * t;
      let qz = z0 * invT + z1 * t;
      let qw = w0 * invT + w1 * t;
      const invLen = 1.0 / (Math.hypot(qx, qy, qz, qw) || 1.0);
      outPose.quat[qOff] = qx * invLen;
      outPose.quat[qOff + 1] = qy * invLen;
      outPose.quat[qOff + 2] = qz * invLen;
      outPose.quat[qOff + 3] = qw * invLen;

      outPose.scale[i] = poseA.scale[i] * invT + poseB.scale[i] * t;
    }
  }

  // first_person_weapons.cpp, extra_channels[0], ids[0] and ids[1].
  // The time, throttle and turn values come from first_person_weapon_update
  // in the WASM tick. Same movement at 60 or 240 Hz yields the same weights.
  _applyMotion(graph,suffix,motion,ratio,pose) {
    if(ratio<=1e-4)return;
    const [forward,left,yaw,pitch,turnPitch,time,weight,fire,dualFire]=motion;
    const moving=pickFirstClip(graph,["moving"+suffix,"moving"]);
    if(moving)this._applyOverlay(graph,moving,time,weight*ratio,pose);

    const aim=pickFirstClip(graph,["pitch_and_turn"+suffix,"pitch_and_turn"]);
    const clip=graph.clips[aim],bounds=clip?.blend_screen;
    if(bounds) {
      const {frame0,frame1,frac}=blendScreenFrames(bounds,yaw,pitch);
      if(frame0===frame1 || frac<1e-4) {
        this._applyOverlay(graph,aim,frame0/clip.fps,ratio,pose);
      } else {
        const temp=this._poseC;
        temp.pos.set(pose.pos);
        temp.quat.set(pose.quat);
        temp.scale.set(pose.scale);
        this._applyOverlay(graph,aim,frame0/clip.fps,ratio,pose);
        this._applyOverlay(graph,aim,frame1/clip.fps,ratio,temp);
        this._blendPoses(graph.node_count,pose,temp,frac,pose);
      }
    }
    const name=pickFirstClip(graph,["overlays"+suffix,"overlays"]);
    const channel=graph.clips[name];
    if(!channel || channel.frames<9)return;
    const sample=(frame,value)=>this._applyOverlay(graph,name,frame/channel.fps,Math.abs(value)*ratio,pose);
    sample(forward>0?0:1,forward);
    sample(left>0?3:2,left);
    if(!bounds){
      sample(yaw>0?4:5,yaw);
      sample(turnPitch>0?7:6,turnPitch);
    }
    sample(8,suffix==="_left"?dualFire:fire);
  }

  _evalHandTrack(graphName, graph, st, opts, outArmBones, outWeaponMat) {
    const {
      weaponName,
      isDual,
      isLeftDual,
      motion,
      fireSeq,
      reloadStage,
      reloadProgress,
      reloadEmpty,
      actionKind,
      actionProgress,
      dt,
    } = opts;

    const suffix = isDual ? (isLeftDual ? "_left" : "_right") : "";
    const safeDt = Math.max(0, Math.min(0.05, dt || 0));
    if (st.weaponName !== weaponName) {
      st.weaponName = weaponName;
      st.overlayWeight=0;
      st.locoTime=0;
      st.prevFireSeq = fireSeq;
      st.fireClipName = null;
      st.fireTime = 0;
      const readyClip = actionKind === 1 && pickFirstClip(graph, ["ready" + suffix, "ready"]);
      st.clipName = readyClip || pickFirstClip(graph, [`idle${suffix}`, "idle"]);
      st.clipTime = 0;
      st.prevClipName = null;
      st.fadeElapsed = 1;
    }

    if (st.prevFireSeq !== null && fireSeq !== st.prevFireSeq) {
      const candidates = isDual
        ? (isLeftDual
            ? ["fire_1_left", "fire_1_left_var1", "fire_1_left_var2", "fire_1_left_var3"]
            : ["fire_1_right", "fire_1_right_var1", "fire_1_right_var2", "fire_1_right_var3"])
        : ["fire_1", "fire_1_var1", "fire_1_var2", "fire_1_var3"];
      const avail = candidates.filter((c) => !!graph.clips[c]);
      if (avail.length > 0) {
        st.fireClipName = avail[st.fireVariant % avail.length];
        st.fireVariant++;
        st.fireTime = 0;
      }
    }
    st.prevFireSeq = fireSeq;

    st.locoTime += safeDt;

    if (st.fireClipName) {
      st.fireTime += safeDt;
      const fDur = clipDuration(graph.clips[st.fireClipName]);
      if (st.fireTime >= Math.max(0.06, fDur)) {
        st.fireClipName = null;
        st.fireTime = 0;
      }
    }

    let desiredClip = null;
    let desiredTime = st.locoTime;
    let useLocoBlend = false;
    let fadeDur = 0.09;

    if (!isLeftDual && actionKind === 3) {
      desiredClip = pickFirstClip(graph, ["melee_strike_1", "melee_strike_2"]);
      if (desiredClip) {
        desiredTime = actionProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.045;
      }
    } else if (!isLeftDual && [4,9,10,11].includes(actionKind)) {
      const variant = ({9:"melee_lunge_unaimed",10:"melee_lunge_airborne",11:"melee_lunge_unaimed_airborne"})[actionKind];
      desiredClip = pickFirstClip(graph, [variant, "melee_lunge", "melee_dash", "melee_strike_1"]);
      if (desiredClip) {
        desiredTime = actionProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.045;
      }
    } else if (!isLeftDual && actionKind === 5) {
      desiredClip = pickFirstClip(graph, ["throw_grenade"]);
      if (desiredClip) {
        desiredTime = actionProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.05;
      }
    } else if (!isLeftDual && actionKind === 6) {
      desiredClip = pickFirstClip(graph, ["throw_equipment"]);
      if (desiredClip) {
        desiredTime = actionProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.05;
      }
    } else if (actionKind === 1 || actionKind === 2) {
      const channel = actionKind === 1 ? "ready" : "put_away";
      desiredClip = pickFirstClip(graph, [channel + suffix, channel]);
      if (desiredClip) {
        desiredTime = actionProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.06;
      }
    } else if (reloadStage > 0 || reloadProgress > 0) {
      if (reloadStage === 2 && graph.clips.reload_enter) {
        desiredClip = "reload_enter";
      } else if (reloadStage === 3 && graph.clips.reload_continue_empty) {
        desiredClip = "reload_continue_empty";
      } else if (reloadStage === 4 && graph.clips.reload_exit) {
        desiredClip = "reload_exit";
      } else {
        const kind = reloadEmpty ? "reload_empty" : "reload_full";
        desiredClip = pickFirstClip(graph, [kind + suffix, kind, "reload_empty" + suffix, "reload_empty"]);
      }
      if (desiredClip) {
        // Repeated insertions share a clip name but each starts at frame zero.
        desiredTime = reloadProgress * clipDuration(graph.clips[desiredClip]);
        fadeDur = 0.07;
      }
    } else if (st.fireClipName) {
      desiredClip = st.fireClipName;
      desiredTime = st.fireTime;
      fadeDur = 0.03;
    }

    if (!desiredClip) {
      desiredClip = pickFirstClip(graph, [`idle${suffix}`, "idle"]);
      useLocoBlend = true;
    }

    if (st.clipName !== desiredClip) {
      st.prevClipName = st.clipName;
      st.prevClipTime = st.clipTime;
      st.clipName = desiredClip;
      st.clipTime = desiredTime;
      st.fadeElapsed = 0;
      st.fadeDur = fadeDur;
    } else {
      st.clipTime = useLocoBlend ? st.locoTime : desiredTime;
      st.fadeElapsed = Math.min(st.fadeDur, st.fadeElapsed + safeDt);
    }

    const nodeCount = graph.node_count;
    // The current and interrupted action share the same extra channels.
    // Evaluate the authored state first, then layer movement once per hand.
    const idleName=pickFirstClip(graph,["idle"+suffix,"idle"]);
    let activePose=this._poseBlend;
    if (st.prevClipName && st.fadeElapsed < st.fadeDur && st.fadeDur > 1e-4) {
      this._sampleBaseClip(graph,st.prevClipName,st.prevClipTime,this._poseA,idleName);
      this._sampleBaseClip(graph,st.clipName,st.clipTime,this._poseB,idleName);
      this._blendPoses(nodeCount,this._poseA,this._poseB,smoothstep01(st.fadeElapsed/st.fadeDur),activePose);
    } else {
      this._sampleBaseClip(graph,st.clipName,st.clipTime,activePose,idleName);
    }

    if(motion) {
      // first_person_weapons.cpp, animation_flags bit 4 and elapsed.set_status.
      // The default interpolation type is linear. Sample in display time.
      const enabled=!graph.clips[st.clipName]?.disable_overlays;
      st.overlayWeight=clamp(st.overlayWeight+safeDt/(enabled ? 0.4 : -0.2),0,1);
      this._applyMotion(graph,suffix,motion,st.overlayWeight,activePose);
    }

    // first_person_weapons.cpp, channel ids[2]. Type 2 is a replacement
    // channel. Only the keyed crystal transforms replace the active pose.
    const ammo = graph.clips.ammunition;
    let ammoFrame = null;
    if (ammo && opts.ammoFrame != null) {
      const track = this.fpAnims.decodedByOffset.get(ammo.offset).animTracks;
      ammoFrame = clamp(Math.trunc(opts.ammoFrame), 0, ammo.frames - 1);
      for (const i of track.transNodes) {
        const xyz = track.trans[i];
        activePose.pos.set(xyz.subarray(ammoFrame * 3, ammoFrame * 3 + 3), i * 3);
      }
      for (const i of track.scaleNodes) activePose.scale[i] = track.scale[i][ammoFrame];
    }

    // first_person_weapons_build_models translates the whole graph before
    // applying the view rotation. Centered aim uses the alternate translation
    // from the PC weapon tag, including non-Z components on the two beams.
    // Keep the arms, both weapon meshes and their FX markers in one space.
    mat4Identity(this._rootOffsetMat, 0);
    this._rootOffsetMat.set(opts.centered
      ? graph.first_person_weapon_offset_override
      : graph.first_person_weapon_offset, 12);

    const parents = graph.parents;
    const camCtrlNode = graph.camera_control_node ?? -1;
    for (let i = 0; i < nodeCount; i++) {
      if (i === camCtrlNode) {
        mat4Identity(this._worldMats, i * 16);
        continue;
      }
      const pOff = i * 3;
      const qOff = i * 4;
      mat4FromTRSCustom(
        this._localMat, 0,
        activePose.pos[pOff], activePose.pos[pOff + 1], activePose.pos[pOff + 2],
        activePose.quat[qOff], activePose.quat[qOff + 1], activePose.quat[qOff + 2], activePose.quat[qOff + 3],
        activePose.scale[i]
      );
      const p = parents[i];
      if (p >= 0) {
        mat4Mul(this._worldMats, i * 16, this._worldMats, p * 16, this._localMat, 0);
      } else {
        mat4Mul(this._worldMats, i * 16, this._rootOffsetMat, 0, this._localMat, 0);
      }
    }

    const activeClipObj = graph.clips[st.clipName];
    const mirrorY = !!(isLeftDual && activeClipObj?.mirror_y);
    const armBoneCount = Math.min(37, this.skin.boneCount);
    const invBind = this.skin.invBindMat4;

    for (let b = 0; b < armBoneCount; b++) {
      mat4Mul(outArmBones, b * 16, this._worldMats, b * 16, invBind, b * 16);
      if (mirrorY) mirrorYRowInPlace(outArmBones, b * 16);
    }

    const wRoot = graph.weapon_root_node ?? 37;
    const invWRoot = this.invWeaponRootByGraph.get(graphName);
    if (invWRoot) {
      mat4Mul(outWeaponMat, 0, this._worldMats, wRoot * 16, invWRoot, 0);
    } else {
      outWeaponMat.set(this._worldMats.subarray(wRoot * 16, wRoot * 16 + 16));
    }
    if (mirrorY) mirrorYRowInPlace(outWeaponMat, 0);

    // The graph contains the complete weapon hierarchy immediately after the
    // arm nodes. The packed vertices are in bind space, just like the arms.
    const model = this.modelsManifest?.models[weaponName];
    let weaponBones = null, muzzle = null;
    if (model?.inverse_bind && model.joints) {
      const bind = model.inverse_bind;
      if (st.weaponBones?.length !== bind.length) st.weaponBones = new Float32Array(bind.length);
      weaponBones = st.weaponBones;
      for (let b = 0; b < bind.length; b += 16) {
        mat4Mul(weaponBones, b, this._worldMats, wRoot * 16 + b, bind, b);
        if (mirrorY) mirrorYRowInPlace(weaponBones, b);
      }
      const triggers = model.primary_trigger || model.muzzle_flash;
      if (triggers?.length) {
        const [node, x, y, z] = triggers[Math.max(0, fireSeq - 1) % triggers.length];
        const m = this._worldMats, i = (wRoot + node) * 16;
        muzzle = [0, 1, 2].map(k => m[i+k]*x + m[i+k+4]*y + m[i+k+8]*z + m[i+k+12]);
        if (mirrorY) muzzle[1] = -muzzle[1];
      }
    }
    return { mirrorY, clipName: st.clipName, weaponBones, muzzle, ammoFrame };
  }

  evaluate(state) {
    const {
      weaponName,
      dualName = null,
      motion = null,
      fireSeq = 0,
      dualFireSeq = 0,
      reloadStage = 0,
      reloadProgress = 0,
      reloadEmpty = false,
      dualReloadStage = 0,
      dualReloadProgress = 0,
      dualReloadEmpty = false,
      actionKind = 0,
      actionProgress = 0,
      dt = 1 / 60,
    } = state;

    const graphName = this.fpAnims.weapons[weaponName];
    if (!graphName) return null;
    const graph = this.fpAnims.graphs[graphName];
    if (!graph) return null;

    const dualGraphName = dualName ? this.fpAnims.weapons[dualName] : null;
    const dualGraph = dualGraphName ? this.fpAnims.graphs[dualGraphName] : null;
    const isDual = !!(dualGraph && graph.clips.idle_right && dualGraph.clips.idle_left);

    const primaryRes = this._evalHandTrack(
      graphName,
      graph,
      this._primaryState,
      {
        weaponName,
        isDual,
        isLeftDual: false,
        centered: state.centered,
        ammoFrame: state.ammoFrame,
        motion,
        fireSeq,
        reloadStage,
        reloadProgress,
        reloadEmpty,
        actionKind,
        actionProgress,
        dt,
      },
      this.armBones,
      this.weaponMat
    );

    let dualRes = null;
    if (isDual) {
      dualRes = this._evalHandTrack(
        dualGraphName,
        dualGraph,
        this._dualState,
        {
          weaponName: dualName,
          isDual: true,
          isLeftDual: true,
          centered: state.centered,
          ammoFrame: state.dualRounds,
          motion,
          fireSeq: dualFireSeq,
          reloadStage: dualReloadStage,
          reloadProgress: dualReloadProgress,
          reloadEmpty: dualReloadEmpty,
          actionKind: actionKind === 12 ? 1 : actionKind === 13 ? 2 : 0,
          actionProgress,
          dt,
        },
        this.dualArmBones,
        this.dualWeaponMat
      );
    }

    return {
      armBones: this.armBones,
      weaponMat: this.weaponMat,
      weaponBones: primaryRes.weaponBones,
      muzzle: primaryRes.muzzle,
      ammoFrame: primaryRes.ammoFrame,
      clipName: primaryRes.clipName,
      hasDual: isDual,
      dualArmBones: isDual ? this.dualArmBones : null,
      dualWeaponMat: isDual ? this.dualWeaponMat : null,
      dualWeaponBones: dualRes?.weaponBones,
      dualMuzzle: dualRes?.muzzle,
      dualMirrored: dualRes ? dualRes.mirrorY : false,
      dualClipName: dualRes ? dualRes.clipName : null,
    };
  }
}
