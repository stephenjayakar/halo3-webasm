// Platform adapter for compiled Halo 3 vehicle seat root-blending routines
// (crates/h3-sim/native/seat_root.cpp.in -> crates/h3-sim/src/seat_root.rs).
//
// All interpolation timing, ease-in-ease-out curves, original_node_orientations
// capture/reset, orientation interpolation, origin matrices, and node-matrix
// propagation execute inside the compiled C++/@source WebAssembly module.
//
// Compiled Halo 3 sources:
// - source/motor/motor_animation.cpp:
//     motor_task_enter_seat_internal, motor_animation_fix_pill,
//     motor_animation_set_mode_weapons_and_state,
//     motor_animation_recommend_state_change_settings
// - source/objects/objects.cpp:
//     object_start_interpolation, object_compute_origin_matrix,
//     object_detach_from_node, internal_object_compute_animated_node_orientations,
//     object_compute_node_matrices_non_recursive
// - source/objects/object_types.cpp:
//     object_type_preprocess_node_orientations
// - source/animations/animation_interpolation.{h,cpp}:
//     c_interpolator_control::{update, get_ratio, set_status}
// - source/animations/animation_manager.cpp:
//     c_animation_manager::start_interpolation, animation_manager_update_interpolator
// - source/units/unit_animation.cpp:
//     unit_animation_compute_interpolation_time
// - port/app/features/high_hz_interpolation.cpp:
//     tick_blend_fraction

import { mat4FromPosQuat } from "./anim.js";
import { computePillPoseFromRootMat } from "./boarding.js";
import { fromPosYawPitchRoll } from "./mat4.js";

export const SEAT_ROOT_MAX_NODES = 32;
export const SEAT_ROOT_MAX_SLOTS = 16;

export const SEAT_ROOT_IDS = Object.freeze({
  MODE_CURRENT: 226,
  MODE_COMBAT: 138,
  STATE_IDLE: 12,
  STATE_AIRBORNE: 31,
  STATE_ENTER: 84,
  STATE_EXIT: 85,
  STATE_BOARD: 184,
  STATE_EJECTION: 185,
  STATE_ENTER_A: 660,
  STATE_EXIT_AND_DETACH: 1190,
});

// Byte offsets matching static_assert layout in crates/h3-sim/native/seat_root.cpp.in.
export const SEAT_ROOT_SCRATCH_OFF = Object.freeze({
  parentIndices: 0,
  bindRootPos: 64,
  bindRootQuat: 80,
  bindRootInvMat16: 96,
  seatMat16: 160,
  preEntryRootMat16: 224,
  preEntryPos3: 288,
  preEntryQuat4: 672,
  clipPos3: 1184,
  clipQuat4: 1568,
  outLocalPos3: 2080,
  outLocalQuat4: 2464,
  outLocalScale: 2976,
  outWorldMat16: 3104,
  outStatus: 5152,
  outOrigRootQuat: 5216,
  outDisplayRatio: 5232,
  outPrevTickRatio: 5236,
  outCurrTickRatio: 5240,
  outDisplayBlending: 5244,
});

function mulMat4(out, outOff, a, aOff, b, bOff) {
  const a00 = a[aOff],     a01 = a[aOff + 1], a02 = a[aOff + 2];
  const a10 = a[aOff + 4], a11 = a[aOff + 5], a12 = a[aOff + 6];
  const a20 = a[aOff + 8], a21 = a[aOff + 9], a22 = a[aOff + 10];
  const a30 = a[aOff + 12], a31 = a[aOff + 13], a32 = a[aOff + 14];
  const b00 = b[bOff],     b01 = b[bOff + 1], b02 = b[bOff + 2];
  const b10 = b[bOff + 4], b11 = b[bOff + 5], b12 = b[bOff + 6];
  const b20 = b[bOff + 8], b21 = b[bOff + 9], b22 = b[bOff + 10];
  const b30 = b[bOff + 12], b31 = b[bOff + 13], b32 = b[bOff + 14];

  out[outOff]      = a00 * b00 + a10 * b01 + a20 * b02;
  out[outOff + 1]  = a01 * b00 + a11 * b01 + a21 * b02;
  out[outOff + 2]  = a02 * b00 + a12 * b01 + a22 * b02;
  out[outOff + 3]  = 0;

  out[outOff + 4]  = a00 * b10 + a10 * b11 + a20 * b12;
  out[outOff + 5]  = a01 * b10 + a11 * b11 + a21 * b12;
  out[outOff + 6]  = a02 * b10 + a12 * b11 + a22 * b12;
  out[outOff + 7]  = 0;

  out[outOff + 8]  = a00 * b20 + a10 * b21 + a20 * b22;
  out[outOff + 9]  = a01 * b20 + a11 * b21 + a21 * b22;
  out[outOff + 10] = a02 * b20 + a12 * b21 + a22 * b22;
  out[outOff + 11] = 0;

  out[outOff + 12] = a00 * b30 + a10 * b31 + a20 * b32 + a30;
  out[outOff + 13] = a01 * b30 + a11 * b31 + a21 * b32 + a31;
  out[outOff + 14] = a02 * b30 + a12 * b31 + a22 * b32 + a32;
  out[outOff + 15] = 1;
}

function invertRigidMat4(out, outOff, m, mOff) {
  const m00 = m[mOff],     m01 = m[mOff + 1], m02 = m[mOff + 2];
  const m10 = m[mOff + 4], m11 = m[mOff + 5], m12 = m[mOff + 6];
  const m20 = m[mOff + 8], m21 = m[mOff + 9], m22 = m[mOff + 10];
  const tx = m[mOff + 12], ty = m[mOff + 13], tz = m[mOff + 14];
  out[outOff]      = m00; out[outOff + 1]  = m10; out[outOff + 2]  = m20; out[outOff + 3]  = 0;
  out[outOff + 4]  = m01; out[outOff + 5]  = m11; out[outOff + 6]  = m21; out[outOff + 7]  = 0;
  out[outOff + 8]  = m02; out[outOff + 9]  = m12; out[outOff + 10] = m22; out[outOff + 11] = 0;
  out[outOff + 12] = -(m00 * tx + m01 * ty + m02 * tz);
  out[outOff + 13] = -(m10 * tx + m11 * ty + m12 * tz);
  out[outOff + 14] = -(m20 * tx + m21 * ty + m22 * tz);
  out[outOff + 15] = 1;
}

function mat4RotationToQuat(m, mOff, outQ, qOff) {
  const m00 = m[mOff],     m01 = m[mOff + 1], m02 = m[mOff + 2];
  const m10 = m[mOff + 4], m11 = m[mOff + 5], m12 = m[mOff + 6];
  const m20 = m[mOff + 8], m21 = m[mOff + 9], m22 = m[mOff + 10];
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 0.5;
    const t = 0.25 / s;
    w = s;
    x = (m12 - m21) * t;
    y = (m20 - m02) * t;
    z = (m01 - m10) * t;
  } else {
    const cols = [[m00, m01, m02], [m10, m11, m12], [m20, m21, m22]];
    let i = 0;
    if (cols[1][1] > cols[0][0]) i = 1;
    if (cols[2][2] > cols[i][i]) i = 2;
    const j = (i + 1) % 3;
    const k = (i + 2) % 3;
    const s = Math.sqrt(cols[i][i] - cols[j][j] - cols[k][k] + 1.0) * 0.5;
    const t = 0.25 / s;
    const q = [0, 0, 0];
    q[i] = s;
    w = (cols[j][k] - cols[k][j]) * t;
    q[j] = (cols[i][j] + cols[j][i]) * t;
    q[k] = (cols[i][k] + cols[k][i]) * t;
    x = q[0]; y = q[1]; z = q[2];
  }
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  const inv = 1.0 / (Math.hypot(x, y, z, w) || 1.0);
  outQ[qOff] = x * inv;
  outQ[qOff + 1] = y * inv;
  outQ[qOff + 2] = z * inv;
  outQ[qOff + 3] = w * inv;
}

export function extractLocalOrientationsFromNodeMatrices(nodeMatrices, parents, nodeCount, outPos3, outQuat4) {
  const invParent = new Float32Array(16);
  const localMat = new Float32Array(16);
  for (let b = 0; b < nodeCount; b++) {
    const p = parents[b];
    const wOff = b * 16;
    if (p >= 0) {
      invertRigidMat4(invParent, 0, nodeMatrices, p * 16);
      mulMat4(localMat, 0, invParent, 0, nodeMatrices, wOff);
    } else {
      localMat.set(nodeMatrices.subarray(wOff, wOff + 16), 0);
    }
    const po = b * 3;
    outPos3[po] = localMat[12];
    outPos3[po + 1] = localMat[13];
    outPos3[po + 2] = localMat[14];
    mat4RotationToQuat(localMat, 0, outQuat4, b * 4);
  }
}

export function buildPreEntryRootWorldMat(fromPos3, fromYaw, bindRoot, prevUnitPose = null, outMat = new Float32Array(16)) {
  const originMat = new Float32Array(16);
  fromPosYawPitchRoll(originMat, fromPos3[0], fromPos3[1], fromPos3[2], fromYaw, 0, 0, 1.0);
  const rootLocal = new Float32Array(16);
  if (prevUnitPose?.nodeMatrices && !prevUnitPose.seatMat) {
    rootLocal.set(prevUnitPose.nodeMatrices.subarray(0, 16), 0);
  } else {
    const p = bindRoot?.pos || [0, 0, 0];
    const q = bindRoot?.quat || [0, 0, 0, 1];
    const inv = 1.0 / (Math.hypot(q[0], q[1], q[2], q[3]) || 1.0);
    mat4FromPosQuat(rootLocal, 0, p[0], p[1], p[2], q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv);
  }
  mulMat4(outMat, 0, originMat, 0, rootLocal, 0);
  return outMat;
}

function hashLabelId(label) {
  if (typeof label === "number" && Number.isFinite(label)) return label | 0;
  if (typeof label !== "string" || !label.length) return 1000;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const id = (h & 0x3fffffff) + 1000;
  return id === 226 ? 227 : id;
}

function readStatusFromScratch(buf, base, hasDisplayFields = false) {
  const s = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outStatus, 16);
  const q = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outOrigRootQuat, 4);
  const enabled = s[0] > 0.5;
  const finished = s[1] > 0.5;
  let displayRatio = enabled && !finished ? s[4] : 1.0;
  let prevTickRatio = displayRatio;
  let currTickRatio = displayRatio;
  let displayBlending = enabled;
  if (hasDisplayFields) {
    const d = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outDisplayRatio, 4);
    displayRatio = d[0];
    prevTickRatio = d[1];
    currTickRatio = d[2];
    displayBlending = d[3] > 0.5;
  }
  return {
    enabled,
    finished,
    time: s[2],
    duration: s[3],
    ratio: s[4],
    displayRatio,
    prevTickRatio,
    currTickRatio,
    displayBlending,
    attached: s[5] > 0.5,
    pillPos: [s[6], s[7], s[8]],
    pillForward: [s[9], s[10], s[11]],
    pillYaw: Math.atan2(s[10], s[9]),
    origRootPos: [s[12], s[13], s[14]],
    origRootScale: s[15],
    origRootQuat: [q[0], q[1], q[2], q[3]],
  };
}

export class SeatRootAdapter {
  constructor(skin, bindRoot = null, wasmExports = null) {
    this.skin = skin;
    this.bindRoot = bindRoot;
    this.boneCount = skin.boneCount;
    this.parents = new Int16Array(this.boneCount);
    for (let i = 0; i < this.boneCount; i++) this.parents[i] = skin.parents[i];

    this.wasm = null;
    this._slots = new Map();
    this._nextFreeSlot = 0;

    const n = this.boneCount;
    const lIdx = Array.isArray(skin.names) ? skin.names.indexOf("l_hand") : -1;
    const rIdx = Array.isArray(skin.names) ? skin.names.indexOf("r_hand") : -1;
    this._lHandNode = lIdx >= 0 ? lIdx : 19;
    this._rHandNode = rIdx >= 0 ? rIdx : 20;
    this._prePos = new Float32Array(n * 3);
    this._preQuat = new Float32Array(n * 4);
    this._clipPos = new Float32Array(n * 3);
    this._clipQuat = new Float32Array(n * 4);
    this._localMat = new Float32Array(16);
    this._tmpMat = new Float32Array(16);
    this._invHandMat = new Float32Array(16);
    this._relRHand = new Float32Array(16);
    this._relRWep = new Float32Array(16);
    this._relLHand = new Float32Array(16);
    this._relLWep = new Float32Array(16);
    this._preRootMat = new Float32Array(16);
    this._bindInvMat = new Float32Array(16);
    if (bindRoot?.inv_pos && bindRoot?.inv_quat) {
      const q = bindRoot.inv_quat;
      const inv = 1.0 / (Math.hypot(q[0], q[1], q[2], q[3]) || 1.0);
      mat4FromPosQuat(
        this._bindInvMat, 0,
        bindRoot.inv_pos[0], bindRoot.inv_pos[1], bindRoot.inv_pos[2],
        q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv
      );
      this._hasBindInv = true;
    } else {
      this._hasBindInv = false;
    }

    if (wasmExports) this.bindWasm(wasmExports);
  }

  bindWasm(exportsObj) {
    if (!exportsObj || !exportsObj.memory) {
      this.wasm = null;
      return false;
    }
    const scratchPtr = exportsObj.sim_seat_root_scratch_ptr || exportsObj.h3_seat_root_scratch_ptr;
    const slotInit = exportsObj.sim_seat_root_slot_init_scratch || exportsObj.h3_seat_root_slot_init_scratch;
    const slotEnter = exportsObj.sim_seat_root_slot_enter_scratch || exportsObj.h3_seat_root_slot_enter_scratch;
    const slotState = exportsObj.sim_seat_root_slot_state_scratch || exportsObj.h3_seat_root_slot_state_scratch;
    const slotExit = exportsObj.sim_seat_root_slot_exit_scratch || exportsObj.h3_seat_root_slot_exit_scratch;
    const slotTick = exportsObj.sim_seat_root_slot_tick_scratch || exportsObj.h3_seat_root_slot_tick_scratch;
    const slotPresent = exportsObj.sim_seat_root_slot_present_scratch || exportsObj.h3_seat_root_slot_present_scratch || null;
    const slotSeedPose = exportsObj.sim_seat_root_slot_seed_pose_scratch || exportsObj.h3_seat_root_slot_seed_pose_scratch || null;
    const slotResetInterp = exportsObj.sim_seat_root_slot_reset_interp_scratch || exportsObj.h3_seat_root_slot_reset_interp_scratch || null;
    const slotStatus = exportsObj.sim_seat_root_slot_status_scratch || exportsObj.h3_seat_root_slot_status_scratch;
    const stdTime = exportsObj.sim_seat_root_standard_interpolation_time || exportsObj.h3_seat_root_standard_interpolation_time;
    const computeTime = exportsObj.sim_seat_root_compute_interpolation_time || exportsObj.h3_seat_root_compute_interpolation_time;
    const displayFraction = typeof exportsObj.sim_display_fraction === "function" ? exportsObj.sim_display_fraction : null;

    if (!scratchPtr || !slotInit || !slotEnter || !slotState || !slotExit || !slotTick || !slotStatus) {
      this.wasm = null;
      return false;
    }
    this.wasm = {
      memory: exportsObj.memory,
      scratchPtr,
      slotInit,
      slotEnter,
      slotState,
      slotExit,
      slotTick,
      slotPresent,
      slotSeedPose,
      slotResetInterp,
      slotStatus,
      stdTime,
      computeTime,
      displayFraction,
    };
    return true;
  }

  _requireWasm() {
    if (!this.wasm) {
      throw new Error("SeatRootAdapter requires compiled WASM exports (sim_seat_root_* / h3_seat_root_*)");
    }
    return this.wasm;
  }

  standardInterpolationTime() {
    const w = this._requireWasm();
    return w.stdTime ? w.stdTime() : 0.26666668;
  }

  computeInterpolationTime(unitIsPlayer, forceStandard, currentState, desiredState, minTime = 0.0) {
    const w = this._requireWasm();
    return w.computeTime(
      unitIsPlayer ? 1 : 0,
      forceStandard ? 1 : 0,
      currentState | 0,
      desiredState | 0,
      Number(minTime) || 0
    );
  }

  _ensureSlot(unitKey) {
    let rec = this._slots.get(unitKey);
    if (rec) return rec;
    const slot = this._nextFreeSlot % SEAT_ROOT_MAX_SLOTS;
    this._nextFreeSlot++;
    for (const [k, v] of this._slots) {
      if (v.slot === slot) this._slots.delete(k);
    }
    const w = this._requireWasm();
    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    const n = this.boneCount;
    new Int16Array(buf, base + SEAT_ROOT_SCRATCH_OFF.parentIndices, n).set(this.parents);
    const bp = this.bindRoot?.pos || [0, 0, 0];
    const bq = this.bindRoot?.quat || [0, 0, 0, 1];
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.bindRootPos, 3).set(bp);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.bindRootQuat, 4).set(bq);
    if (this._hasBindInv) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.bindRootInvMat16, 16).set(this._bindInvMat);
    }
    w.slotInit(slot, n, this._hasBindInv ? 1 : 0);
    rec = {
      slot,
      attached: false,
      blending: false,
      inTransit: false,
      seatedIdle: false,
      wasBoarding: false,
      startTick: -1,
      action: -1,
      lastTick: -1,
      seatLabelId: -1,
    };
    this._slots.set(unitKey, rec);
    return rec;
  }

  reset() {
    this._slots.clear();
    this._nextFreeSlot = 0;
  }

  _resolveDisplayAlpha(explicitAlpha) {
    if (explicitAlpha != null && Number.isFinite(explicitAlpha)) {
      return explicitAlpha < 0 ? 0 : explicitAlpha > 1 ? 1 : explicitAlpha;
    }
    if (this.wasm?.displayFraction) {
      const a = this.wasm.displayFraction();
      if (Number.isFinite(a)) return a < 0 ? 0 : a > 1 ? 1 : a;
    }
    return 1.0;
  }

  _readDisplayBlending(w) {
    const base = w.scratchPtr();
    if (w.slotPresent) {
      return new Float32Array(w.memory.buffer, base + SEAT_ROOT_SCRATCH_OFF.outDisplayBlending, 1)[0] > 0.5;
    }
    return new Float32Array(w.memory.buffer, base + SEAT_ROOT_SCRATCH_OFF.outStatus, 1)[0] > 0.5;
  }

  _presentSlot(w, slot, displayAlpha) {
    if (w.slotPresent && displayAlpha != null && displayAlpha < 1.0 - 1e-6) {
      w.slotPresent(slot, displayAlpha);
    }
  }

  _seedPoseFromUnitPose(w, rec, unitPose, seatMat4 = null) {
    if (!w.slotSeedPose || !unitPose?.nodeMatrices) return false;
    const n = this.boneCount;
    extractLocalOrientationsFromNodeMatrices(unitPose.nodeMatrices, this.parents, n, this._prePos, this._preQuat);
    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    if (seatMat4) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(seatMat4);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryPos3, n * 3).set(this._prePos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryQuat4, n * 4).set(this._preQuat);
    return !!w.slotSeedPose(rec.slot, seatMat4 ? 1 : 0);
  }

  _stepScratchToTick(w, rec, targetTick, { updateMat = false, ensureTick = true, displayAlpha = null } = {}) {
    let matFlag = updateMat ? 1 : 0;
    let steppedAny = false;
    while (rec.lastTick < targetTick && rec.blending) {
      w.slotTick(rec.slot, 1, matFlag);
      matFlag = 0;
      rec.lastTick++;
      steppedAny = true;
      rec.blending = this._readDisplayBlending(w);
    }
    if (!steppedAny && (ensureTick || matFlag)) {
      w.slotTick(rec.slot, 0, matFlag);
      rec.blending = this._readDisplayBlending(w);
    }
    rec.lastTick = targetTick;
    this._presentSlot(w, rec.slot, displayAlpha);
  }

  // Transfer from the last motor clip to the normal rider or biped animator.
  // Render frames sharing a game tick must not advance the game interpolator;
  // sub-tick frames present the display-time blend via high_hz_interpolation.
  presentPose(unitKey, pose, previous, tick, mounted, displayAlpha = null) {
    const rec = this._slots.get(unitKey);
    if (!rec || !pose) return;
    const w = this._requireWasm();
    const alpha = this._resolveDisplayAlpha(displayAlpha);

    if (tick < rec.lastTick) {
      if (!mounted) return this.resetUnit(unitKey);
      if (w.slotResetInterp) w.slotResetInterp(rec.slot);
      rec.blending = false;
      rec.inTransit = false;
      rec.wasBoarding = false;
      rec.seatedIdle = true;
      rec.lastTick = tick;
      return;
    }

    if (!mounted && rec.attached) {
      if (!previous?.seatMat) return this.resetUnit(unitKey);
      this.exitSeat(unitKey, {
        finalSeatMat4: previous.seatMat,
        exitPose: rec.blending ? null : previous,
        groundPose: pose,
        simTick: tick,
        displayAlpha: alpha,
      });
      return;
    }

    if (mounted && rec.inTransit) {
      rec.inTransit = false;
      if (rec.wasBoarding) {
        if (w.slotResetInterp) w.slotResetInterp(rec.slot);
        rec.wasBoarding = false;
        rec.blending = false;
        rec.seatedIdle = true;
        rec.lastTick = tick;
        return;
      }
      this.startState(unitKey, {
        seatMat4: pose.seatMat || null,
        pose,
        mode: SEAT_ROOT_IDS.MODE_CURRENT,
        desiredState: SEAT_ROOT_IDS.STATE_IDLE,
        minInterpolationTime: 0.0,
        forceStandard: false,
        startTick: tick,
        displayAlpha: alpha,
      });
      return;
    }

    if (!rec.blending) {
      if (!mounted) this.resetUnit(unitKey);
      else {
        rec.seatedIdle = true;
        rec.lastTick = tick;
      }
      return;
    }

    const n = this.boneCount;
    const target = mounted ? pose.seatMat : null;
    extractLocalOrientationsFromNodeMatrices(pose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    if (target) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(target);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    this._stepScratchToTick(w, rec, tick, {
      updateMat: !!target,
      ensureTick: true,
      displayAlpha: alpha,
    });
    const result = this._writePoseOutputsToBoardingPose(pose, w.memory.buffer, base, true);
    rec.blending = result.status.displayBlending;
    if (!rec.blending) {
      if (!mounted) this.resetUnit(unitKey);
      else rec.seatedIdle = true;
    }
  }

  resetUnit(unitKey) {
    this._slots.delete(unitKey);
  }

  _writePoseOutputsToBoardingPose(pose, buf, base, applyLocalMatrices = true) {
    const n = this.boneCount;
    const outPos = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outLocalPos3, n * 3);
    const outQuat = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outLocalQuat4, n * 4);
    const outWorld = new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.outWorldMat16, n * 16);
    const status = readStatusFromScratch(buf, base, !!this.wasm?.slotPresent);

    if (pose) {
      if (applyLocalMatrices && pose.nodeMatrices && pose.boneMatrices) {
        const { parents, invBindMat4 } = this.skin;
        const nodeMatrices = pose.nodeMatrices;
        const boneMatrices = pose.boneMatrices;

        const hasR = this._rHandNode < n && (pose.rHandMat || pose.rWeaponMat);
        const hasL = this._lHandNode < n && (pose.lHandMat || pose.lWeaponMat);
        if (hasR) {
          invertRigidMat4(this._invHandMat, 0, nodeMatrices, this._rHandNode * 16);
          if (pose.rHandMat) mulMat4(this._relRHand, 0, this._invHandMat, 0, pose.rHandMat, 0);
          if (pose.rWeaponMat) mulMat4(this._relRWep, 0, this._invHandMat, 0, pose.rWeaponMat, 0);
        }
        if (hasL) {
          invertRigidMat4(this._invHandMat, 0, nodeMatrices, this._lHandNode * 16);
          if (pose.lHandMat) mulMat4(this._relLHand, 0, this._invHandMat, 0, pose.lHandMat, 0);
          if (pose.lWeaponMat) mulMat4(this._relLWep, 0, this._invHandMat, 0, pose.lWeaponMat, 0);
        }

        for (let b = 0; b < n; b++) {
          const po = b * 3;
          const qo = b * 4;
          mat4FromPosQuat(
            this._localMat, 0,
            outPos[po], outPos[po + 1], outPos[po + 2],
            outQuat[qo], outQuat[qo + 1], outQuat[qo + 2], outQuat[qo + 3]
          );
          const wOff = b * 16;
          const p = parents[b];
          if (p >= 0) {
            mulMat4(this._tmpMat, 0, nodeMatrices, p * 16, this._localMat, 0);
            nodeMatrices.set(this._tmpMat, wOff);
          } else {
            nodeMatrices.set(this._localMat, wOff);
          }
          mulMat4(this._tmpMat, 0, nodeMatrices, wOff, invBindMat4, wOff);
          boneMatrices.set(this._tmpMat, wOff);
        }
        if (hasR) {
          if (pose.rHandMat) mulMat4(pose.rHandMat, 0, nodeMatrices, this._rHandNode * 16, this._relRHand, 0);
          if (pose.rWeaponMat) mulMat4(pose.rWeaponMat, 0, nodeMatrices, this._rHandNode * 16, this._relRWep, 0);
        }
        if (hasL) {
          if (pose.lHandMat) mulMat4(pose.lHandMat, 0, nodeMatrices, this._lHandNode * 16, this._relLHand, 0);
          if (pose.lWeaponMat) mulMat4(pose.lWeaponMat, 0, nodeMatrices, this._lHandNode * 16, this._relLWep, 0);
        }
        if (pose.pelvisOffset) {
          pose.pelvisOffset[0] = nodeMatrices[12];
          pose.pelvisOffset[1] = nodeMatrices[13];
          pose.pelvisOffset[2] = nodeMatrices[14];
        }
      }
      if (pose.rootLocalMat) {
        mat4FromPosQuat(
          pose.rootLocalMat, 0,
          outPos[0], outPos[1], outPos[2],
          outQuat[0], outQuat[1], outQuat[2], outQuat[3]
        );
      }
      if (pose.rootWorldMat) {
        pose.rootWorldMat.set(outWorld.subarray(0, 16), 0);
      }
      if (this.bindRoot && pose.rootWorldMat) {
        pose.pillPose = computePillPoseFromRootMat(pose.rootWorldMat, this.bindRoot);
      }
      pose.rootBlend = status;
    }

    return {
      localPos3: new Float32Array(outPos),
      localQuat4: new Float32Array(outQuat),
      worldMat16: new Float32Array(outWorld),
      status,
    };
  }

  enterSeat(unitKey, {
    seatMat4,
    preEntryRootWorldMat4 = null,
    fromPos3 = null,
    fromYaw = 0,
    prevUnitPose = null,
    preEntryPos3 = null,
    preEntryQuat4 = null,
    clipPos3 = null,
    clipQuat4 = null,
    pose = null,
    seatLabel = 1000,
    entranceState = SEAT_ROOT_IDS.STATE_ENTER,
    skipEntranceAnimation = false,
    startTick = 0,
    simTick = null,
    displayAlpha = null,
  }) {
    const w = this._requireWasm();
    const rec = this._ensureSlot(unitKey);
    const n = this.boneCount;
    const safePrev = prevUnitPose && prevUnitPose !== pose ? prevUnitPose : null;

    if (preEntryRootWorldMat4) {
      this._preRootMat.set(preEntryRootWorldMat4, 0);
    } else if (fromPos3) {
      buildPreEntryRootWorldMat(fromPos3, fromYaw, this.bindRoot, safePrev, this._preRootMat);
    } else {
      throw new Error("enterSeat requires preEntryRootWorldMat4 or fromPos3");
    }

    let hasPrePose = false;
    if (preEntryPos3 && preEntryQuat4) {
      this._prePos.set(preEntryPos3.subarray(0, n * 3));
      this._preQuat.set(preEntryQuat4.subarray(0, n * 4));
      hasPrePose = true;
    } else if (safePrev?.nodeMatrices && !safePrev.seatMat) {
      extractLocalOrientationsFromNodeMatrices(safePrev.nodeMatrices, this.parents, n, this._prePos, this._preQuat);
      hasPrePose = true;
    }

    if (clipPos3 && clipQuat4) {
      this._clipPos.set(clipPos3.subarray(0, n * 3));
      this._clipQuat.set(clipQuat4.subarray(0, n * 4));
    } else if (pose?.nodeMatrices) {
      extractLocalOrientationsFromNodeMatrices(pose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    } else {
      throw new Error("enterSeat requires clipPos3/clipQuat4 or pose.nodeMatrices");
    }

    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(seatMat4);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryRootMat16, 16).set(this._preRootMat);
    if (hasPrePose) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryPos3, n * 3).set(this._prePos);
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryQuat4, n * 4).set(this._preQuat);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    const labelId = hashLabelId(seatLabel);
    w.slotEnter(
      rec.slot,
      labelId,
      entranceState | 0,
      skipEntranceAnimation ? 1 : 0,
      hasPrePose ? 1 : 0
    );

    rec.attached = true;
    rec.seatedIdle = false;
    rec.startTick = startTick;
    rec.action = entranceState | 0;
    rec.lastTick = startTick;
    rec.seatLabelId = labelId;
    rec.blending = this._readDisplayBlending(w);

    const targetTick = simTick != null && simTick > startTick ? simTick : startTick;
    if (targetTick > startTick) {
      this._stepScratchToTick(w, rec, targetTick, {
        updateMat: false,
        ensureTick: false,
        displayAlpha,
      });
    } else {
      this._presentSlot(w, rec.slot, displayAlpha);
    }

    const result = this._writePoseOutputsToBoardingPose(pose, w.memory.buffer, base, true);
    rec.blending = result.status.displayBlending;
    return result;
  }

  startState(unitKey, {
    seatMat4 = null,
    clipPos3 = null,
    clipQuat4 = null,
    pose = null,
    mode = SEAT_ROOT_IDS.MODE_CURRENT,
    desiredState = SEAT_ROOT_IDS.STATE_IDLE,
    minInterpolationTime = 0.0,
    forceStandard = false,
    startTick = null,
    simTick = null,
    displayAlpha = null,
  }) {
    const w = this._requireWasm();
    const rec = this._ensureSlot(unitKey);
    const n = this.boneCount;

    if (clipPos3 && clipQuat4) {
      this._clipPos.set(clipPos3.subarray(0, n * 3));
      this._clipQuat.set(clipQuat4.subarray(0, n * 4));
    } else if (pose?.nodeMatrices) {
      extractLocalOrientationsFromNodeMatrices(pose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    } else {
      throw new Error("startState requires clipPos3/clipQuat4 or pose.nodeMatrices");
    }

    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    if (seatMat4) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(seatMat4);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    const modeId = typeof mode === "string" ? hashLabelId(mode) : (mode | 0);
    w.slotState(
      rec.slot,
      modeId,
      desiredState | 0,
      Number(minInterpolationTime) || 0,
      forceStandard ? 1 : 0,
      seatMat4 ? 1 : 0
    );

    rec.action = desiredState | 0;
    rec.seatedIdle = false;
    if (startTick != null) {
      rec.startTick = startTick;
      rec.lastTick = startTick;
    }
    rec.blending = this._readDisplayBlending(w);

    const targetTick = simTick != null && startTick != null && simTick > startTick ? simTick : rec.lastTick;
    if (startTick != null && targetTick > startTick) {
      this._stepScratchToTick(w, rec, targetTick, {
        updateMat: false,
        ensureTick: false,
        displayAlpha,
      });
    } else {
      this._presentSlot(w, rec.slot, displayAlpha);
    }

    const result = this._writePoseOutputsToBoardingPose(pose, w.memory.buffer, base, true);
    rec.blending = result.status.displayBlending;
    return result;
  }

  tick(unitKey, {
    stepInterpolator = true,
    seatMat4 = null,
    clipPos3 = null,
    clipQuat4 = null,
    pose = null,
    simTick = null,
    displayAlpha = null,
  }) {
    const w = this._requireWasm();
    const rec = this._ensureSlot(unitKey);
    const n = this.boneCount;

    if (clipPos3 && clipQuat4) {
      this._clipPos.set(clipPos3.subarray(0, n * 3));
      this._clipQuat.set(clipQuat4.subarray(0, n * 4));
    } else if (pose?.nodeMatrices) {
      extractLocalOrientationsFromNodeMatrices(pose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    } else {
      throw new Error("tick requires clipPos3/clipQuat4 or pose.nodeMatrices");
    }

    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    if (seatMat4) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(seatMat4);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    w.slotTick(rec.slot, stepInterpolator ? 1 : 0, seatMat4 ? 1 : 0);
    if (simTick != null) rec.lastTick = simTick;
    this._presentSlot(w, rec.slot, displayAlpha);

    const result = this._writePoseOutputsToBoardingPose(pose, w.memory.buffer, base, true);
    rec.blending = result.status.displayBlending;
    return result;
  }

  exitSeat(unitKey, {
    finalSeatMat4 = null,
    exitClipPos3 = null,
    exitClipQuat4 = null,
    exitPose = null,
    groundClipPos3 = null,
    groundClipQuat4 = null,
    groundPose = null,
    desiredGroundMode = SEAT_ROOT_IDS.MODE_COMBAT,
    desiredGroundState = SEAT_ROOT_IDS.STATE_IDLE,
    simTick = null,
    displayAlpha = null,
  }) {
    const w = this._requireWasm();
    const rec = this._ensureSlot(unitKey);
    const n = this.boneCount;

    let hasExitPose = false;
    if (exitClipPos3 && exitClipQuat4) {
      this._prePos.set(exitClipPos3.subarray(0, n * 3));
      this._preQuat.set(exitClipQuat4.subarray(0, n * 4));
      hasExitPose = true;
    } else if (exitPose?.nodeMatrices) {
      extractLocalOrientationsFromNodeMatrices(exitPose.nodeMatrices, this.parents, n, this._prePos, this._preQuat);
      hasExitPose = true;
    }

    if (groundClipPos3 && groundClipQuat4) {
      this._clipPos.set(groundClipPos3.subarray(0, n * 3));
      this._clipQuat.set(groundClipQuat4.subarray(0, n * 4));
    } else if (groundPose?.nodeMatrices) {
      extractLocalOrientationsFromNodeMatrices(groundPose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    } else {
      throw new Error("exitSeat requires groundClipPos3/groundClipQuat4 or groundPose.nodeMatrices");
    }

    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    if (finalSeatMat4) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(finalSeatMat4);
    }
    if (hasExitPose) {
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryPos3, n * 3).set(this._prePos);
      new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.preEntryQuat4, n * 4).set(this._preQuat);
    }
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    w.slotExit(
      rec.slot,
      desiredGroundMode | 0,
      desiredGroundState | 0,
      hasExitPose ? 1 : 0,
      finalSeatMat4 ? 1 : 0
    );

    rec.attached = false;
    rec.inTransit = false;
    rec.seatedIdle = false;
    rec.wasBoarding = false;
    rec.action = desiredGroundState | 0;
    if (simTick != null) rec.lastTick = simTick;
    this._presentSlot(w, rec.slot, displayAlpha);

    const result = this._writePoseOutputsToBoardingPose(groundPose, w.memory.buffer, base, true);
    rec.blending = result.status.displayBlending;
    return result;
  }

  // Adapter for H3RF v8 row 10 transits:
  // [unit, boarding, action, frame, fromX, fromY, fromZ, fromYaw, isEntering, startTick]
  applyTransitRow(row, pose, { prevUnitPose = null, simTick = null, displayAlpha = null } = {}) {
    if (!row || !pose || !pose.seatMat) return null;
    const w = this._requireWasm();
    const unitKey = row[0] | 0;
    const isBoarding = row[1] >= 0;
    const action = row[2] | 0;
    const frame = Number(row[3]) || 0;
    const fromPos3 = [row[4], row[5], row[6]];
    const fromYaw = row[7];
    const isEntering = row[8] > 0.5;
    const startTick = Math.round(row[9]);
    const currentTick = simTick != null ? simTick : startTick + Math.max(0, Math.floor(frame));
    const alpha = this._resolveDisplayAlpha(displayAlpha);
    const safePrev = prevUnitPose && prevUnitPose !== pose ? prevUnitPose : null;

    let existing = this._slots.get(unitKey);
    if (existing && currentTick < existing.lastTick) {
      this.resetUnit(unitKey);
      existing = undefined;
    }

    const isNewEntry =
      !existing ||
      !existing.attached ||
      (isEntering && existing.startTick !== startTick);

    if (isNewEntry && isEntering) {
      const res = this.enterSeat(unitKey, {
        seatMat4: pose.seatMat,
        fromPos3,
        fromYaw,
        prevUnitPose: safePrev,
        pose,
        seatLabel: pose.label || pose.mode || 1000,
        entranceState: action,
        skipEntranceAnimation: false,
        startTick,
        simTick: currentTick,
        displayAlpha: alpha,
      });
      const rec = this._slots.get(unitKey);
      if (rec) {
        rec.inTransit = true;
        rec.wasBoarding = isBoarding;
      }
      return res;
    }

    if (!existing || !existing.attached) {
      // Mid-stream attach (e.g. boarding transfer / immediate mount without enter clip).
      const res = this.enterSeat(unitKey, {
        seatMat4: pose.seatMat,
        fromPos3,
        fromYaw,
        prevUnitPose: safePrev,
        pose,
        seatLabel: pose.label || pose.mode || 1000,
        entranceState: action,
        skipEntranceAnimation: !isEntering,
        startTick,
        simTick: currentTick,
        displayAlpha: alpha,
      });
      const rec = this._slots.get(unitKey);
      if (rec) {
        rec.inTransit = true;
        rec.wasBoarding = isBoarding;
      }
      return res;
    }

    if (existing.action !== action || existing.startTick !== startTick) {
      if (existing.seatedIdle && safePrev?.nodeMatrices) {
        this._seedPoseFromUnitPose(w, existing, safePrev, safePrev.seatMat || pose.seatMat);
      }
      const res = this.startState(unitKey, {
        seatMat4: pose.seatMat,
        pose,
        mode: SEAT_ROOT_IDS.MODE_CURRENT,
        desiredState: action,
        minInterpolationTime: 0.0,
        forceStandard: false,
        startTick,
        simTick: currentTick,
        displayAlpha: alpha,
      });
      existing.inTransit = true;
      existing.wasBoarding = isBoarding;
      return res;
    }

    // Continuation on same transit action: extract raw clip ONCE so multi-tick
    // catch-up never feeds a blended pose back into the interpolator.
    const n = this.boneCount;
    extractLocalOrientationsFromNodeMatrices(pose.nodeMatrices, this.parents, n, this._clipPos, this._clipQuat);
    const base = w.scratchPtr();
    const buf = w.memory.buffer;
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.seatMat16, 16).set(pose.seatMat);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipPos3, n * 3).set(this._clipPos);
    new Float32Array(buf, base + SEAT_ROOT_SCRATCH_OFF.clipQuat4, n * 4).set(this._clipQuat);

    this._stepScratchToTick(w, existing, currentTick, {
      updateMat: true,
      ensureTick: true,
      displayAlpha: alpha,
    });
    existing.inTransit = true;
    existing.wasBoarding = isBoarding;

    const result = this._writePoseOutputsToBoardingPose(pose, w.memory.buffer, base, true);
    existing.blending = result.status.displayBlending;
    return result;
  }

  getStatus(unitKey) {
    const rec = this._slots.get(unitKey);
    if (!rec) return null;
    const w = this._requireWasm();
    w.slotStatus(rec.slot);
    return readStatusFromScratch(w.memory.buffer, w.scratchPtr(), !!w.slotPresent);
  }
}
