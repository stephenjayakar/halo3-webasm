import { parseSpartanAnims } from "./packs.js";
import { mat4FromPosQuat } from "./anim.js";

const FN_CAPACITY = 96;

function decodeBase64Bytes(b64) {
  if (!b64) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") return Uint8Array.from(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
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

function trMat4FromMarker(marker) {
  const out = new Float32Array(16);
  const p = marker?.pos || [0, 0, 0];
  const q = marker?.quat || [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(out, 0, p[0], p[1], p[2], q[0] / len, q[1] / len, q[2] / len, q[3] / len);
  return out;
}

// source/interface/c_gui_bitmap_widget.cpp:562-579 texture camera aspect crop.
export function croppedVerticalFov(baseFovRad, textureAspect, viewportAspect) {
  if (!(textureAspect > 1e-4) || !(viewportAspect > 1e-4)) return baseFovRad;
  if (viewportAspect <= textureAspect) return baseFovRad;
  return 2 * Math.atan((textureAspect / viewportAspect) * Math.tan(baseFovRad * 0.5));
}

export class PreviewPoseAdapter {
  constructor(skin, anims, meta, wasm) {
    if (!wasm || typeof wasm.preview_pose_assemble !== "function") {
      throw new Error("PreviewPoseAdapter requires compiled h3-sim preview_pose WASM exports.");
    }
    this.skin = skin;
    this.anims = anims;
    this.meta = meta;
    this.wasm = wasm;
    this.clipName = meta.model.animation_name;
    this.clip = anims.clips[this.clipName];
    if (!this.clip) throw new Error(`Missing preview pose clip '${this.clipName}'.`);

    this.timeSec = 0;
    this.boneCount = skin.boneCount;
    this.rHandNode = anims.handMarkers?.right_hand?.node ?? anims.rHand ?? 20;
    this.rHandMarkerMat = trMat4FromMarker(anims.handMarkers?.right_hand);
    this.weaponInvMat = trMat4FromMarker(anims.weaponMarkers?.[meta.model.weapon_model_key]?.inverse);
    this.boundingOffset = meta.model.bounding_offset || [0, 0, 0];

    const n = this.boneCount;
    this._pos = new Float32Array(n * 3);
    this._quat = new Float32Array(n * 4);
    this._localMat = new Float32Array(16);
    this._tmpMat = new Float32Array(16);
    this._tmpMat2 = new Float32Array(16);
    this.worldMats = new Float32Array(n * 16);
    this.boneMatrices = new Float32Array(n * 16);
    this.rWeaponMat = new Float32Array(16);
    this.objectMat = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
    this.boundingCenter = new Float32Array(3);

    this._uploadElements();
    const d = meta.widget.defaults;
    this.reset(d.model_choice, d.yaw_deg, d.zoom);
  }

  _uploadElements() {
    const { wasm, meta } = this;
    const mem = new Uint8Array(wasm.memory.buffer);
    const bufPtr = wasm.preview_pose_fn_buf_ptr();
    meta.widget.elements.forEach((el, slot) => {
      if (slot >= 2) return;
      const distBytes = decodeBase64Bytes(el.distance_function?.raw_base64);
      const heightBytes = decodeBase64Bytes(el.height_function?.raw_base64);
      const dlen = Math.min(distBytes.length, FN_CAPACITY);
      const hlen = Math.min(heightBytes.length, FN_CAPACITY);
      mem.set(distBytes.subarray(0, dlen), bufPtr);
      mem.set(heightBytes.subarray(0, hlen), bufPtr + FN_CAPACITY);
      wasm.preview_pose_init_element(
        slot,
        el.identifier,
        el.fov_deg,
        el.distance_lower,
        el.distance_upper,
        el.zoom_scale,
        el.height_lower,
        el.height_upper,
        el.height_scale,
        el.rotation_scale,
        dlen,
        hlen
      );
    });
  }

  reset(modelChoice = 0, yawDeg = 0, zoom = 0) {
    this.timeSec = 0;
    this.objectMat.set([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
    this.wasm.preview_pose_reset(modelChoice | 0, yawDeg, zoom);
  }

  stepInput(angleDeltaDeg, positionFactor, dtSec) {
    const consoleHz = this.meta.widget.input_rules.console_hz || 60;
    const consoleFrames = dtSec == null ? 1.0 : Math.min(1.0, Math.max(0.0, dtSec * consoleHz));
    this.wasm.preview_pose_handle_input(angleDeltaDeg, positionFactor, consoleFrames);
  }

  _samplePose(dtSec) {
    if (dtSec > 0 && Number.isFinite(dtSec)) this.timeSec += dtSec;
    const { clip, skin, boneCount } = this;
    const { pelvis, rotations, frames, fps, loop, loopFrame, handTranslations } = clip;

    let frameFloat = 0;
    if (frames > 1) {
      if (loop) {
        const rawF = Math.max(0, this.timeSec) * fps;
        if (rawF < frames) {
          frameFloat = rawF;
        } else {
          const span = Math.max(1, frames - loopFrame);
          frameFloat = loopFrame + ((rawF - loopFrame) % span);
        }
      } else {
        frameFloat = Math.min(frames - 1, Math.max(0, this.timeSec * fps));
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
      this._quat[b * 4] = qx * invLen;
      this._quat[b * 4 + 1] = qy * invLen;
      this._quat[b * 4 + 2] = qz * invLen;
      this._quat[b * 4 + 3] = qw * invLen;

      if (b === 0) {
        this._pos[0] = rootTx; this._pos[1] = rootTy; this._pos[2] = rootTz;
      } else if (b === lHandIdx && handTranslations) {
        this._pos[b * 3] = handTranslations[0][0];
        this._pos[b * 3 + 1] = handTranslations[0][1];
        this._pos[b * 3 + 2] = handTranslations[0][2];
      } else if (b === rHandIdx && handTranslations) {
        this._pos[b * 3] = handTranslations[1][0];
        this._pos[b * 3 + 1] = handTranslations[1][1];
        this._pos[b * 3 + 2] = handTranslations[1][2];
      } else {
        this._pos[b * 3] = skin.bindPos[b * 3];
        this._pos[b * 3 + 1] = skin.bindPos[b * 3 + 1];
        this._pos[b * 3 + 2] = skin.bindPos[b * 3 + 2];
      }
    }

    const { parents, invBindMat4 } = skin;
    for (let b = 0; b < boneCount; b++) {
      const pOff = b * 3, qOff = b * 4, wOff = b * 16;
      mat4FromPosQuat(
        this._localMat, 0,
        this._pos[pOff], this._pos[pOff + 1], this._pos[pOff + 2],
        this._quat[qOff], this._quat[qOff + 1], this._quat[qOff + 2], this._quat[qOff + 3]
      );
      const p = parents[b];
      if (p >= 0) {
        mulMat4(this._tmpMat, 0, this.worldMats, p * 16, this._localMat, 0);
        this.worldMats.set(this._tmpMat, wOff);
      } else {
        this.worldMats.set(this._localMat, wOff);
      }
      mulMat4(this._tmpMat, 0, this.worldMats, wOff, invBindMat4, wOff);
      this.boneMatrices.set(this._tmpMat, wOff);
    }

    mulMat4(this._tmpMat2, 0, this.worldMats, this.rHandNode * 16, this.rHandMarkerMat, 0);
    mulMat4(this.rWeaponMat, 0, this._tmpMat2, 0, this.weaponInvMat, 0);

    // source/objects/objects.cpp:5800 bounding_center = node_matrices[0] * bounding_offset
    const [ox, oy, oz] = this.boundingOffset;
    const m = this.worldMats;
    this.boundingCenter[0] = m[0] * ox + m[4] * oy + m[8] * oz + m[12];
    this.boundingCenter[1] = m[1] * ox + m[5] * oy + m[9] * oz + m[13];
    this.boundingCenter[2] = m[2] * ox + m[6] * oy + m[10] * oz + m[14];
  }

  evaluate(dtSec, viewportAspect) {
    this._samplePose(dtSec);
    // Transform local bounding center by the object's current world rotation before assemble.
    const om = this.objectMat;
    // Update object orientation before rotating the animated bounding center.
    // assemble_render_data reads the object and camera basis from the same yaw.
    const basisPtr=this.wasm.preview_pose_assemble(0,0,0);
    const basis=new Float32Array(this.wasm.memory.buffer,basisPtr,16);
    om[0]=om[5]=basis[9];
    om[1]=basis[10];
    om[4]=-basis[10];
    const bx = this.boundingCenter[0], by = this.boundingCenter[1], bz = this.boundingCenter[2];
    const wx = om[0] * bx + om[4] * by + om[8] * bz;
    const wy = om[1] * bx + om[5] * by + om[9] * bz;
    const wz = om[2] * bx + om[6] * by + om[10] * bz;
    const ptr = this.wasm.preview_pose_assemble(wx, wy, wz);
    const f = new Float32Array(this.wasm.memory.buffer, ptr, 16);
    const camPos = [f[0], f[1], f[2]];
    const camFwd = [f[3], f[4], f[5]];
    const camUp = [f[6], f[7], f[8]];
    const objFwd = [f[9], f[10], f[11]];
    const fovRad = f[12];
    const fovDeg = f[13];
    const yawDeg = f[14];
    const zoom = f[15];

    // Object matrix from object_forward=(fx,fy,0), left=(-fy,fx,0), up=(0,0,1).
    const fx = objFwd[0], fy = objFwd[1];
    om[0] = fx;  om[1] = fy;  om[2] = 0;  om[3] = 0;
    om[4] = -fy; om[5] = fx;  om[6] = 0;  om[7] = 0;
    om[8] = 0;   om[9] = 0;   om[10] = 1; om[11] = 0;
    om[12] = 0;  om[13] = 0;  om[14] = 0; om[15] = 1;

    const texAspect = this.meta.widget.texture_camera.aspect_ratio;
    const effectiveFovY = croppedVerticalFov(fovRad, texAspect, viewportAspect || texAspect);
    return {
      cameraPosition: camPos,
      cameraForward: camFwd,
      cameraUp: camUp,
      cameraTarget: [camPos[0] + camFwd[0], camPos[1] + camFwd[1], camPos[2] + camFwd[2]],
      objectForward: objFwd,
      objectMat: this.objectMat,
      fovRad,
      fovDeg,
      effectiveFovY,
      nearClip: this.meta.widget.texture_camera.near_clip,
      yawDeg,
      zoom,
      boneMatrices: this.boneMatrices,
      rWeaponMat: this.rWeaponMat,
      weaponModelKey: this.meta.model.weapon_model_key,
      lighting: this.meta.lighting,
      backdrop: this.meta.backdrop,
    };
  }
}

export async function createPreviewPose(skin, binBuffer, meta, wasm) {
  const anims = await parseSpartanAnims(binBuffer, meta);
  return new PreviewPoseAdapter(skin, anims, meta, wasm);
}
