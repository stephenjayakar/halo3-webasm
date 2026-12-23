// Renderer-independent Halo 3 seated vehicle & weapon IK helper for
// SeatPoseEvaluator + VehicleRigs.
//
// Source references (compiled directly in crates/h3-sim/native/seat_ik.cpp.in):
// - source/units/bipeds.cpp:
//     unit_animation_allows_vehicle_ik, biped_process_ik, process_mode_ik,
//     biped_apply_inverse_kinematics, biped_postprocess_node_matrices
// - source/units/unit_animation.cpp:
//     unit_animation_allows_playback_adjustment, unit_animation_allows_weapon_ik
// - source/animations/animation_manager.cpp:
//     animation_manager_apply_vehicle_ik
// - source/animations/animation_definitions.cpp:
//     c_model_animation_graph::find_next_mode_ik_point,
//     c_model_animation_graph::find_next_weapon_ik_point
// - source/math/real_math.cpp:
//     matrix4x3_inverse_kinematics_adjust_matrices_new,
//     real_vector3d_build_axes_from_vectors,
//     real_vector3d_build_axes_from_forward_and_left
// - source/models/models.cpp:
//     model_adjust_node_matrices_children_recursive
// - source/models/render_models.cpp:
//     render_model_find_marker_group_by_name,
//     render_model_get_markers_by_group_index

import { mat4FromPosQuat } from "./anim.js";
import { buildSeatModelMatrix } from "./seats.js";

export const PLAYBACK_FLAG = Object.freeze({
  DISABLE_VEHICLE_IK: 1 << 2, // _animation_playback_complete_bit
  DISABLE_WEAPON_IK: 1 << 3, // _animation_playback_disable_weapon_ik_bit
  FORCE_WEAPON_IK_ON: 1 << 7, // _animation_playback_force_weapon_ik_on_bit
});

// Exact e_global_string_id values from source/tag_files/string_ids.h.
export const SEAT_IK_STRING_ID = Object.freeze({
  invalid: -1,
  reload_1: 2,
  chamber_1: 4,
  chamber_2: 5,
  fire_1: 6,
  fire_2: 7,
  charged_1: 8,
  charged_2: 9,
  melee: 10,
  idle: 12,
  throw_grenade: 34,
  throw_equipment: 35,
  ready: 38,
  put_away: 39,
  surprise_front: 45,
  surprise_back: 46,
  melee_airborne: 70,
  resurrect_front: 72,
  resurrect_back: 73,
  melee_continuous: 74,
  leap_start: 76,
  leap_airborne: 77,
  leap_melee: 78,
  airborne_dead: 79,
  landing_dead: 80,
  exit: 85,
  flying_front: 92,
  flying_back: 93,
  flying_left: 94,
  flying_right: 95,
  melee_1sthit: 119,
  melee_1sthit2idle: 120,
  melee_2ndhit: 121,
  melee_2ndhit2idle: 122,
  melee_3rdhit: 123,
  h_ping: 148,
  user_animation: 182,
  ai_impulse: 183,
  board: 184,
  ejection: 185,
  melee_lunge: 588,
  melee_lunge_airborne: 589,
  melee_lunge_unaimed: 590,
  melee_lunge_unaimed_airborne: 591,
  melee_back: 599,
  melee_left: 600,
  melee_right: 601,
  infection_spew: 602,
  pelvis: 603,
  melee_dash: 604,
  melee_dash_airborne: 605,
  melee_strike_1: 637,
  melee_strike_2: 638,
  melee_strike_3: 639,
  melee_strike_4: 640,
  melee_off_hand: 664,
  melee_flurry: 713,
  melee_tackle: 736,
  shake_fist: 775,
  cheer: 776,
  taunt: 777,
  brace: 778,
  point: 779,
  hold: 780,
  wave: 781,
  advance: 782,
  fallback: 783,
  exit_and_detach: 1190,
});

// Byte offsets matching static_assert layout in crates/h3-sim/native/seat_ik.cpp.in.
const SCRATCH_OFF = Object.freeze({
  parentIndices: 0,
  firstChild: 64,
  nextSibling: 128,
  pointMarkerIds: 192,
  pointAttachIds: 256,
  bipedMarkerIds: 320,
  bipedMarkerNodes: 384,
  bipedMarkerPos3: 416,
  bipedMarkerQuat4: 608,
  targetMarkerIds: 864,
  targetMarkerMat16: 928,
  nodeMatrices16: 1952,
});

function resolveStringId(v, fallback = SEAT_IK_STRING_ID.invalid) {
  if (typeof v === "number" && Number.isFinite(v)) return v | 0;
  if (typeof v === "string" && v in SEAT_IK_STRING_ID) return SEAT_IK_STRING_ID[v];
  return fallback;
}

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

function trMat4FromPosQuat(out, pos, quat) {
  const qx = quat[0], qy = quat[1], qz = quat[2], qw = quat[3];
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  mat4FromPosQuat(out, 0, pos[0], pos[1], pos[2], qx / len, qy / len, qz / len, qw / len);
  return out;
}

export function resolveSeatPart(rig, seat) {
  if (!rig || !seat) return null;
  if (seat.component) {
    return rig.children?.find((c) => c.component === seat.component) || null;
  }
  return rig;
}

const _markerTmp = new Float32Array(16);

// Resolve a marker on an animated VehicleRigs RigPart into world space:
// part.mat * node.delta * node.bind * TR(marker.translation, marker.rotation)
// Matches source/models/render_models.cpp::render_model_get_markers_by_group_index
// and VehicleRigs.targetPosition in web/src/vehicle_rig.js.
export function resolveVehicleMarkerWorld(out, part, markerName) {
  if (!part || !markerName) return null;
  const group = part.entry?.markers?.[markerName];
  if (!group || !group.length) return null;
  const m = group[0];
  const node = part.nodes?.[m.node];
  if (!node) return null;

  trMat4FromPosQuat(_markerTmp, m.translation, m.rotation);
  mulMat4(out, 0, part.mat, 0, node.delta, 0);
  mulMat4(out, 0, out, 0, node.bind, 0);
  mulMat4(out, 0, out, 0, _markerTmp, 0);
  return out;
}

export function updateAnimatedSeatMat(out, part, seat) {
  if (!part || !seat) return null;
  const node = part.nodes?.[seat.node];
  if (!node) return null;
  mulMat4(_markerTmp, 0, part.mat, 0, node.delta, 0);
  mulMat4(_markerTmp, 0, _markerTmp, 0, node.bind, 0);
  return buildSeatModelMatrix(out, _markerTmp, seat.node_local_pos, seat.node_local_quat);
}

function bindWasmExports(wasm) {
  if (!wasm || !wasm.memory) return null;
  const allowsVeh = wasm.sim_seat_ik_allows_vehicle_ik || wasm.h3_seat_ik_allows_vehicle_ik;
  const allowsWep = wasm.sim_seat_ik_allows_weapon_ik || wasm.h3_seat_ik_allows_weapon_ik;
  const scratchPtr = wasm.sim_seat_ik_scratch_ptr || wasm.h3_seat_ik_scratch_ptr;
  const runPassScratch = wasm.sim_seat_ik_run_pass_scratch || wasm.h3_seat_ik_run_pass_scratch;
  if (
    typeof allowsVeh === "function" &&
    typeof allowsWep === "function" &&
    typeof scratchPtr === "function" &&
    typeof runPassScratch === "function"
  ) {
    return {
      memory: wasm.memory,
      allowsVehicleIk: allowsVeh,
      allowsWeaponIk: allowsWep,
      scratchPtr,
      runPassScratch,
    };
  }
  return null;
}

export class SeatIkSolver {
  constructor(skin, seatIkData, options = {}) {
    if (!skin || !seatIkData) {
      throw new Error("SeatIkSolver requires skin and seatIkData");
    }
    this.skin = skin;
    this.data = seatIkData;
    this.boneCount = skin.boneCount;
    this.wasm = bindWasmExports(options.wasm);
    if (!this.wasm) throw new Error("Missing compiled seat IK routines. Reload the current build.");

    const n = this.boneCount;
    this.parents = new Int16Array(n);
    this.firstChild = new Int16Array(n);
    this.nextSibling = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const node = seatIkData.nodes?.[i];
      this.parents[i] = node ? node.parent : skin.parents[i];
      this.firstChild[i] = node ? node.first_child : -1;
      this.nextSibling[i] = node ? node.next_sibling : -1;
    }

    // Assign deterministic positive integer IDs to marker names for the
    // @source C++ render_model_find_marker_group_by_name / ik_point_iterator tables.
    this._markerNameToId = new Map();
    this._nextMarkerId = 1;
    this._bipedMarkers = new Map();
    for (const [name, m] of Object.entries(seatIkData.markers || {})) {
      const id = this._internMarkerId(name);
      const basis = trMat4FromPosQuat(new Float32Array(16), m.pos, m.quat);
      this._bipedMarkers.set(name, {
        id,
        name,
        node: m.node,
        pos: m.pos,
        quat: m.quat,
        basis,
      });
    }

    this._rHandMarker = this._bipedMarkers.get("right_hand") || null;
    this._lHandMarker = this._bipedMarkers.get("left_hand") || null;

    this._worldNodes = new Float32Array(n * 16);
    this._invSeatMat = new Float32Array(16);
    this._tmpMat = new Float32Array(16);
    this._tmpMat2 = new Float32Array(16);
    this._weaponInv = new Float32Array(16);
    this._weaponWorld = new Float32Array(16);
    this._targetMat = new Float32Array(16);
  }

  get backend() {
    return "wasm";
  }

  _internMarkerId(name) {
    let id = this._markerNameToId.get(name);
    if (id === undefined) {
      id = this._nextMarkerId++;
      this._markerNameToId.set(name, id);
    }
    return id;
  }

  getClipFlags(clipName) {
    if (!clipName) return 0;
    const flags = this.data.clip_flags?.[clipName];
    return typeof flags === "number" ? flags & 0xffff : 0;
  }

  // source/units/bipeds.cpp::unit_animation_allows_vehicle_ik
  allowsVehicleIk({
    hasParentSeat = true,
    entering = false,
    state = "idle",
    stateClip = null,
    actionClip = null,
    stateFlags = null,
    actionFlags = null,
  } = {}) {
    const stateId = resolveStringId(state, SEAT_IK_STRING_ID.idle);
    const sf = stateFlags != null ? stateFlags & 0xffff : this.getClipFlags(stateClip);
    const af = actionFlags != null ? actionFlags & 0xffff : this.getClipFlags(actionClip);
    return !!this.wasm.allowsVehicleIk(hasParentSeat ? 1 : 0, entering ? 1 : 0, stateId, sf, af);
  }

  // source/units/unit_animation.cpp::unit_animation_allows_weapon_ik +
  // source/units/bipeds.cpp::biped_postprocess_node_matrices dual-wield check
  allowsWeaponIk({
    entering = false,
    dualWielding = false,
    state = "idle",
    action = "invalid",
    stateClip = null,
    actionClip = null,
    stateFlags = null,
    actionFlags = null,
  } = {}) {
    const stateId = resolveStringId(state, SEAT_IK_STRING_ID.idle);
    const actionId = resolveStringId(action, SEAT_IK_STRING_ID.invalid);
    const sf = stateFlags != null ? stateFlags & 0xffff : this.getClipFlags(stateClip);
    const af = actionFlags != null ? actionFlags & 0xffff : this.getClipFlags(actionClip);
    return !!this.wasm.allowsWeaponIk(entering ? 1 : 0, dualWielding ? 1 : 0, stateId, actionId, sf, af);
  }

  // source/animations/animation_definitions.cpp::find_next_mode_ik_point
  collectModeIkPoints(mode) {
    const out = [];
    const byMode = this.data.mode_ik || {};
    if (mode && byMode[mode]) {
      for (const p of byMode[mode]) out.push(p);
    }
    if (mode !== "any" && byMode.any) {
      for (const p of byMode.any) out.push(p);
    }
    return out;
  }

  // source/animations/animation_definitions.cpp::find_next_weapon_ik_point
  collectWeaponIkPoints(mode, weaponClass) {
    const out = [];
    const table = this.data.weapon_ik || {};
    const tiers = [
      [mode, weaponClass],
      [mode, "any"],
      ["any", weaponClass],
      ["any", "any"],
    ];
    const seenTier = new Set();
    for (const [m, wc] of tiers) {
      if (!m || !wc) continue;
      const key = `${m}\0${wc}`;
      if (seenTier.has(key)) continue;
      seenTier.add(key);
      const pts = table[m]?.[wc];
      if (pts) {
        for (const p of pts) out.push(p);
      }
    }
    return out;
  }

  _runPass(isWeaponIk, weight, points, targetMatsByName, worldNodes) {
    const applied = [];
    const skipped = [];
    if (!points.length || !(weight > 0)) {
      return { applied, skipped, changed: false };
    }

    // Track which points will resolve vs skip using Halo 3's exact processed_nodes
    // deduplication bitmask (units/bipeds.cpp::biped_process_ik).
    const resolvedPoints = [];
    let processedMask = 0;
    for (const pt of points) {
      const bm = this._bipedMarkers.get(pt.marker);
      const tm = targetMatsByName.get(pt.attach_to_marker);
      if (!bm) {
        skipped.push({ ...pt, reason: "missing_biped_marker" });
        continue;
      }
      const bit = 1 << (bm.node & 31);
      if ((processedMask & bit) !== 0) {
        skipped.push({ ...pt, reason: "node_already_processed" });
        continue;
      }
      if (!tm) {
        skipped.push({ ...pt, reason: "missing_target_marker" });
        continue;
      }
      processedMask |= bit;
      applied.push({ marker: pt.marker, attach_to_marker: pt.attach_to_marker, node: bm.node });
      resolvedPoints.push(pt);
    }

    if (!resolvedPoints.length) {
      return { applied, skipped, changed: false };
    }

    const n = this.boneCount;
    const base = this.wasm.scratchPtr();
    const buf = this.wasm.memory.buffer;
    new Int16Array(buf, base + SCRATCH_OFF.parentIndices, n).set(this.parents);
    new Int16Array(buf, base + SCRATCH_OFF.firstChild, n).set(this.firstChild);
    new Int16Array(buf, base + SCRATCH_OFF.nextSibling, n).set(this.nextSibling);

    const ptCount = Math.min(points.length, 16);
    const ptMk = new Int32Array(buf, base + SCRATCH_OFF.pointMarkerIds, ptCount);
    const ptAtt = new Int32Array(buf, base + SCRATCH_OFF.pointAttachIds, ptCount);
    for (let i = 0; i < ptCount; i++) {
      ptMk[i] = this._internMarkerId(points[i].marker);
      ptAtt[i] = this._internMarkerId(points[i].attach_to_marker);
    }

    const bMarkers = Array.from(this._bipedMarkers.values());
    const bmCount = Math.min(bMarkers.length, 16);
    const bmIds = new Int32Array(buf, base + SCRATCH_OFF.bipedMarkerIds, bmCount);
    const bmNodes = new Int16Array(buf, base + SCRATCH_OFF.bipedMarkerNodes, bmCount);
    const bmPos = new Float32Array(buf, base + SCRATCH_OFF.bipedMarkerPos3, bmCount * 3);
    const bmQuat = new Float32Array(buf, base + SCRATCH_OFF.bipedMarkerQuat4, bmCount * 4);
    for (let i = 0; i < bmCount; i++) {
      const bm = bMarkers[i];
      bmIds[i] = bm.id;
      bmNodes[i] = bm.node;
      bmPos[i * 3] = bm.pos[0];
      bmPos[i * 3 + 1] = bm.pos[1];
      bmPos[i * 3 + 2] = bm.pos[2];
      bmQuat[i * 4] = bm.quat[0];
      bmQuat[i * 4 + 1] = bm.quat[1];
      bmQuat[i * 4 + 2] = bm.quat[2];
      bmQuat[i * 4 + 3] = bm.quat[3];
    }

    const tEntries = Array.from(targetMatsByName.entries());
    const tmCount = Math.min(tEntries.length, 16);
    const tmIds = new Int32Array(buf, base + SCRATCH_OFF.targetMarkerIds, tmCount);
    const tmMats = new Float32Array(buf, base + SCRATCH_OFF.targetMarkerMat16, tmCount * 16);
    for (let i = 0; i < tmCount; i++) {
      tmIds[i] = this._internMarkerId(tEntries[i][0]);
      tmMats.set(tEntries[i][1], i * 16);
    }

    const nodeView = new Float32Array(buf, base + SCRATCH_OFF.nodeMatrices16, n * 16);
    nodeView.set(worldNodes);

    const changedMask = this.wasm.runPassScratch(
      isWeaponIk ? 1 : 0,
      weight,
      n,
      ptCount,
      bmCount,
      tmCount
    );
    if (changedMask !== 0) {
      // Re-read view in case memory grew (static scratch won't grow, but safe).
      worldNodes.set(new Float32Array(this.wasm.memory.buffer, base + SCRATCH_OFF.nodeMatrices16, n * 16));
    }
    return { applied, skipped, changed: changedMask !== 0 };
  }

  // Postprocess a pose from SeatPoseEvaluator.evaluate(...) or VehicleRigs.occupant(...).
  // Matches source/units/bipeds.cpp::biped_postprocess_node_matrices:
  //   Pass 1: animation_manager_apply_vehicle_ik (mode IK -> animated vehicle part)
  //   Pass 2: process_mode_ik (weapon IK -> held weapon markers when allowed)
  applyToPose(pose, rig, options = {}) {
    if (!pose || !pose.nodeMatrices || !pose.boneMatrices) return null;

    const {
      state = "idle",
      action = "invalid",
      entering = false,
      dualWielding = false,
      vehicleIkWeight = 1.0,
      weaponIkWeight = 1.0,
      applyVehicleIk = true,
      applyWeaponIk = true,
      weaponName = null,
      stateClip = pose.layers?.idle || null,
      actionClip = pose.layers?.fire || null,
      stateFlags = null,
      actionFlags = null,
      updateSeatMat = true,
    } = options;

    const seat = pose.seat || null;
    const part = rig && seat ? resolveSeatPart(rig, seat) : rig || null;
    if (updateSeatMat && part && seat) {
      updateAnimatedSeatMat(pose.seatMat, part, seat);
    }

    const mode = pose.mode || pose.label || seat?.label || null;
    const weaponClass = pose.weaponClass || "any";

    const vehicleIkAllowed =
      applyVehicleIk &&
      !!part &&
      vehicleIkWeight > 0 &&
      this.allowsVehicleIk({
        hasParentSeat: !!seat,
        entering,
        state,
        stateClip,
        actionClip,
        stateFlags,
        actionFlags,
      });

    const weaponIkAllowed =
      applyWeaponIk &&
      !!weaponName &&
      weaponIkWeight > 0 &&
      this.allowsWeaponIk({
        entering,
        dualWielding,
        state,
        action,
        stateClip,
        actionClip,
        stateFlags,
        actionFlags,
      });

    const modePoints = vehicleIkAllowed ? this.collectModeIkPoints(mode) : [];
    const weaponPoints = weaponIkAllowed ? this.collectWeaponIkPoints(mode, weaponClass) : [];

    if (!modePoints.length && !weaponPoints.length) {
      return {
        appliedVehicle: [],
        skippedVehicle: [],
        appliedWeapon: [],
        skippedWeapon: [],
        vehicleIkAllowed,
        weaponIkAllowed,
        changed: false,
        backend: this.backend,
      };
    }

    // Preserve weapon inverse offset relative to rHandMat before any hand mutation.
    let hasWeaponOffset = false;
    if (pose.rHandMat && pose.rWeaponMat) {
      invertRigidMat4(this._tmpMat, 0, pose.rHandMat, 0);
      mulMat4(this._weaponInv, 0, this._tmpMat, 0, pose.rWeaponMat, 0);
      hasWeaponOffset = true;
    }

    // Lift seat-local nodeMatrices into world space (object_compute_node_matrices_non_recursive).
    const n = this.boneCount;
    const worldNodes = this._worldNodes;
    for (let b = 0; b < n; b++) {
      mulMat4(worldNodes, b * 16, pose.seatMat, 0, pose.nodeMatrices, b * 16);
    }

    // Pass 1: Vehicle mode IK against the seat's animated RigPart markers.
    let vehResult = { applied: [], skipped: [], changed: false };
    if (modePoints.length && part) {
      const targetMap = new Map();
      for (const pt of modePoints) {
        if (targetMap.has(pt.attach_to_marker)) continue;
        const mat = new Float32Array(16);
        if (resolveVehicleMarkerWorld(mat, part, pt.attach_to_marker)) {
          targetMap.set(pt.attach_to_marker, mat);
        }
      }
      vehResult = this._runPass(false, vehicleIkWeight, modePoints, targetMap, worldNodes);
    }

    // Pass 2: Weapon IK against the held weapon's world-space markers.
    let wepResult = { applied: [], skipped: [], changed: false };
    if (weaponPoints.length && weaponName) {
      const wMarkers = this.data.weapon_markers?.[weaponName];
      if (wMarkers && this._rHandMarker) {
        mulMat4(
          this._tmpMat2,
          0,
          worldNodes,
          this._rHandMarker.node * 16,
          this._rHandMarker.basis,
          0
        );
        if (hasWeaponOffset) {
          mulMat4(this._weaponWorld, 0, this._tmpMat2, 0, this._weaponInv, 0);
        } else {
          this._weaponWorld.set(this._tmpMat2);
        }
        const targetMap = new Map();
        for (const pt of weaponPoints) {
          if (targetMap.has(pt.attach_to_marker)) continue;
          const wm = wMarkers[pt.attach_to_marker];
          if (!wm) continue;
          trMat4FromPosQuat(this._targetMat, wm.pos, wm.quat);
          const worldTarget = new Float32Array(16);
          mulMat4(worldTarget, 0, this._weaponWorld, 0, this._targetMat, 0);
          targetMap.set(pt.attach_to_marker, worldTarget);
        }
        wepResult = this._runPass(true, weaponIkWeight, weaponPoints, targetMap, worldNodes);
      }
    }

    const changed = vehResult.changed || wepResult.changed;
    if (changed) {
      invertRigidMat4(this._invSeatMat, 0, pose.seatMat, 0);
      const { invBindMat4 } = this.skin;
      for (let b = 0; b < n; b++) {
        const off = b * 16;
        mulMat4(pose.nodeMatrices, off, this._invSeatMat, 0, worldNodes, off);
        mulMat4(pose.boneMatrices, off, pose.nodeMatrices, off, invBindMat4, off);
      }
      if (pose.pelvisOffset) {
        pose.pelvisOffset[0] = pose.nodeMatrices[12];
        pose.pelvisOffset[1] = pose.nodeMatrices[13];
        pose.pelvisOffset[2] = pose.nodeMatrices[14];
      }
      if (this._rHandMarker && pose.rHandMat) {
        mulMat4(
          pose.rHandMat,
          0,
          pose.nodeMatrices,
          this._rHandMarker.node * 16,
          this._rHandMarker.basis,
          0
        );
        if (pose.rWeaponMat) {
          if (hasWeaponOffset) mulMat4(pose.rWeaponMat, 0, pose.rHandMat, 0, this._weaponInv, 0);
          else pose.rWeaponMat.set(pose.rHandMat);
        }
      }
      if (this._lHandMarker && pose.lHandMat) {
        mulMat4(
          pose.lHandMat,
          0,
          pose.nodeMatrices,
          this._lHandMarker.node * 16,
          this._lHandMarker.basis,
          0
        );
        if (pose.lWeaponMat) pose.lWeaponMat.set(pose.lHandMat);
      }
    }

    return {
      appliedVehicle: vehResult.applied,
      skippedVehicle: vehResult.skipped,
      appliedWeapon: wepResult.applied,
      skippedWeapon: wepResult.skipped,
      vehicleIkAllowed,
      weaponIkAllowed,
      changed,
      backend: this.backend,
    };
  }

  // Drop-in helper combining VehicleRigs.occupant + SeatIkSolver.applyToPose.
  evaluateOccupant(evaluator, rigs, old, handle, seatIndex, timeSec, f, o, weaponName, options = {}) {
    const pose = rigs.occupant(evaluator, old, handle, seatIndex, timeSec, f, o, weaponName);
    if (!pose) return null;
    const rig = rigs.active.get(handle);
    pose.ik = this.applyToPose(pose, rig, {
      weaponName: pose.passenger ? weaponName : null,
      updateSeatMat: false, // VehicleRigs.occupant already updated pose.seatMat from animated seat node
      ...options,
    });
    return pose;
  }
}
