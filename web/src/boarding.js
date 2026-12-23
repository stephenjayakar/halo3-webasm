import { blendScreenFrames } from "./blend_screen.js";
import { mat4FromPosQuat } from "./anim.js";
import { parseSpartanAnims } from "./packs.js";
import { buildSeatModelMatrix } from "./seats.js";

const REAL_EPSILON = 1e-4;

export const ENTER_STATES = Object.freeze([
  "enter",
  "enter_a",
  "enter_b",
  "enter_c",
  "enter_d",
]);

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

function trMat4FromPQ(out, pos, quat) {
  const p = pos || [0, 0, 0];
  const q = quat || [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  mat4FromPosQuat(out, 0, p[0], p[1], p[2], q[0] / len, q[1] / len, q[2] / len, q[3] / len);
  return out;
}

function trMat4FromMarker(marker) {
  return trMat4FromPQ(new Float32Array(16), marker?.pos, marker?.quat);
}

function transformPoint(mat, p) {
  if (!mat) return [p[0], p[1], p[2]];
  return [
    mat[0] * p[0] + mat[4] * p[1] + mat[8] * p[2] + mat[12],
    mat[1] * p[0] + mat[5] * p[1] + mat[9] * p[2] + mat[13],
    mat[2] * p[0] + mat[6] * p[1] + mat[10] * p[2] + mat[14],
  ];
}

function transformDir(mat, v) {
  if (!mat) return [v[0], v[1], v[2]];
  const x = mat[0] * v[0] + mat[4] * v[1] + mat[8] * v[2];
  const y = mat[1] * v[0] + mat[5] * v[1] + mat[9] * v[2];
  const z = mat[2] * v[0] + mat[6] * v[1] + mat[10] * v[2];
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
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
  return f;
}

function sampleBlendScreen(clip, bounds, yaw, pitch, boneCount, bindPos, lHandIdx, rHandIdx, posA, quatA, posB, quatB, outPos, outQuat) {
  const { frame0, frame1, frac } = blendScreenFrames(bounds, yaw, pitch);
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

// source/motor/motor_animation.cpp::motor_animation_fix_pill
export function computePillPoseFromRootMat(rootWorldMat4, bindRoot) {
  const invMat = new Float32Array(16);
  trMat4FromPQ(invMat, bindRoot?.inv_pos || [0, 0, 0], bindRoot?.inv_quat || [0, 0, 0, 1]);
  const transformed = new Float32Array(16);
  mulMat4(transformed, 0, rootWorldMat4, 0, invMat, 0);
  let fx = transformed[0];
  let fy = transformed[1];
  const len = Math.hypot(fx, fy);
  if (len > 1e-6) {
    fx /= len;
    fy /= len;
  } else {
    fx = 1;
    fy = 0;
  }
  const bindZ = bindRoot?.pos ? bindRoot.pos[2] : 0;
  return {
    pos: [rootWorldMat4[12], rootWorldMat4[13], rootWorldMat4[14] - bindZ],
    forward: [fx, fy, 0],
    yaw: Math.atan2(fy, fx),
  };
}

export async function parseBoarding(compressedBuffer, boardingMeta) {
  const pack = await parseSpartanAnims(compressedBuffer, boardingMeta);
  const screens = boardingMeta.blend_screens || {};
  for (const [name, c] of Object.entries(boardingMeta.clips || {})) {
    const clip = pack.clips[name];
    if (!clip) continue;
    clip.durationSec = c.duration_s ?? Math.max(0, clip.frames - 1) / (clip.fps || 30);
    clip.frameCountDurationSec = c.frame_count_duration_s ?? clip.frames / (clip.fps || 30);
    clip.playbackFlags = c.playback_flags ?? 0;
    clip.allowsInterpIn = c.allows_interp_in ?? true;
    clip.allowsInterpOut = c.allows_interp_out ?? true;
    clip.keyframes = c.keyframes || [];
    clip.primaryKeyframe = c.primary_keyframe || null;
    clip.secondaryKeyframe = c.secondary_keyframe || null;
    clip.effectEvents = c.effect_events || [];
    clip.soundEvents = c.sound_events || [];
    clip.rootStart = c.root_start || null;
    clip.rootEnd = c.root_end || null;
    clip.rootKeyframe = c.root_keyframe || null;
    clip.rootPillStart = c.root_pill_start || null;
    clip.rootPillEnd = c.root_pill_end || null;
    clip.rootDeltaPos = c.root_delta_pos || [0, 0, 0];
    clip.rootPathLength = c.root_path_length ?? 0;
    clip.maxBoneAngleRad = c.max_bone_angle_rad ?? 0;
    clip.movement = c.movement || null;
    // Frame-info type 1 stores displacement outside the bone keys. Fold it
    // into the pelvis before interpolation, as in the WASM seat motor pack.
    if (clip.movement?.frame_info_type === 1) {
      let x=0, y=0;
      for (let i=0;i<clip.frames;i++) {
        const delta=clip.movement.deltas[i];
        clip.pelvis[3*i] += (x += delta[0]);
        clip.pelvis[3*i+1] += (y += delta[1]);
      }
    }
    if (c.blend_screen && screens[c.blend_screen]) {
      clip.blendScreen = screens[c.blend_screen];
      clip.blendScreenName = c.blend_screen;
    }
  }

  const rideSeatsByLabel = {};
  const boardingSeatsByLabel = {};
  const vehicles = boardingMeta.vehicles || {};
  for (const v of Object.values(vehicles)) {
    for (const s of v.ride_seats || []) {
      if (!rideSeatsByLabel[s.label]) rideSeatsByLabel[s.label] = s;
    }
    for (const b of v.boarding_seats || []) {
      if (!b.marker_missing && !boardingSeatsByLabel[b.label]) boardingSeatsByLabel[b.label] = b;
    }
  }

  const transitionsByMode = boardingMeta.transitions || {};
  const transitionsById = {};
  for (const list of Object.values(transitionsByMode)) {
    for (const t of list) {
      transitionsById[t.id] = t;
    }
  }

  return {
    ...pack,
    bindRoot: boardingMeta.bind_root || null,
    engine: boardingMeta.engine || null,
    blendScreens: screens,
    modes: boardingMeta.modes || {},
    transitions: transitionsByMode,
    transitionsById,
    vehicles,
    rideSeatsByLabel,
    boardingSeatsByLabel,
    coverage: boardingMeta.coverage || null,
  };
}

export class BoardingPoseEvaluator {
  constructor(skin, boardingPack, weaponMarkers = null) {
    this.skin = skin;
    this.boarding = boardingPack;
    this.actionNames = new Map(Object.entries(boardingPack.engine.string_ids).map(([name,id])=>[id,name]));
    this.boneCount = skin.boneCount;

    const hm = boardingPack.handMarkers || {};
    this.rHandNode = hm.right_hand?.node ?? boardingPack.rHand ?? 20;
    this.lHandNode = hm.left_hand?.node ?? boardingPack.lHand ?? 19;
    this.rHandMarkerMat = trMat4FromMarker(hm.right_hand);
    this.lHandMarkerMat = trMat4FromMarker(hm.left_hand);

    this.weaponInvMats = new Map();
    const wmSrc = weaponMarkers || boardingPack.weaponMarkers;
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
    this._seatTmp = new Float32Array(16);
    this._rootTmp = new Float32Array(16);
    this._worldTmp = new Float32Array(16);
  }

  getRideSeat(vehicleId, seatIndex) {
    const v = this.boarding.vehicles[vehicleId];
    return v && v.ride_seats ? (v.ride_seats[seatIndex] || null) : null;
  }

  getBoardingSeat(vehicleId, boardingSeatIndex) {
    const v = this.boarding.vehicles[vehicleId];
    return v && v.boarding_seats ? (v.boarding_seats[boardingSeatIndex] || null) : null;
  }

  getLinkedBoardingSeats(vehicleId, rideSeatIndex) {
    const v = this.boarding.vehicles[vehicleId];
    if (!v) return [];
    const seat = v.ride_seats?.[rideSeatIndex];
    if (!seat || !seat.linked_boarding_seats) return [];
    const out = [];
    for (const bi of seat.linked_boarding_seats) {
      const b = v.boarding_seats[bi];
      if (b && b.mode) out.push(b);
    }
    return out;
  }

  getSeatDefinition(key) {
    if (typeof key === "string") {
      return this.boarding.rideSeatsByLabel[key] || this.boarding.boardingSeatsByLabel[key] || null;
    }
    if (!key) return null;
    const { vehicleId, seatIndex, boardingSeatIndex, label, boarding } = key;
    if (vehicleId != null) {
      const v = this.boarding.vehicles[vehicleId];
      if (v) {
        if (boardingSeatIndex != null && v.boarding_seats?.[boardingSeatIndex]) {
          return v.boarding_seats[boardingSeatIndex];
        }
        if (seatIndex != null && !boarding && v.ride_seats?.[seatIndex]) {
          return v.ride_seats[seatIndex];
        }
        if (label) {
          const hit = (boarding ? v.boarding_seats : v.ride_seats)?.find((s) => s.label === label && !s.marker_missing)
            || v.boarding_seats?.find((s) => s.label === label && !s.marker_missing)
            || v.ride_seats?.find((s) => s.label === label && !s.marker_missing);
          if (hit) return hit;
        }
      }
    }
    if (label) {
      return (boarding ? this.boarding.boardingSeatsByLabel[label] : this.boarding.rideSeatsByLabel[label])
        || this.boarding.rideSeatsByLabel[label]
        || this.boarding.boardingSeatsByLabel[label]
        || null;
    }
    return null;
  }

  _resolveModeEntry(mode, wc, wt, field, actionName) {
    const wcTable = mode.weapon_classes || {};
    const candidates = [];
    const wcs = wc && wc !== "any" ? [wc, "any"] : ["any"];
    const wts = wt && wt !== "any" ? [wt, "any"] : ["any"];
    for (const c of wcs) {
      const wtTable = wcTable[c];
      if (!wtTable) continue;
      for (const t of wts) {
        const entry = wtTable[t];
        if (!entry) continue;
        const bucket = entry[field];
        if (bucket && bucket[actionName] !== undefined) {
          return { value: bucket[actionName], weaponClass: c, weaponType: t };
        }
      }
      candidates.push(c);
    }
    if (wc === "unarmed" && wcTable.any?.any?.[field]?.[actionName] !== undefined) {
      return { value: wcTable.any.any[field][actionName], weaponClass: "any", weaponType: "any" };
    }
    return null;
  }

  _findTransition(label, actionName) {
    const list = this.boarding.transitions[label];
    if (!list) return null;
    return list.find((t) => t.clip_action === actionName) || null;
  }

  hasAction(key, action = "enter", weaponClass = null, weaponType = null) {
    return !!this.resolveAction(key, { action, weaponClass, weaponType });
  }

  // source/units/units.cpp::unit_test_seat_entrance_markers & unit_can_use_seat_entry_marker
  testEntryMarkers(key, cameraPosWorld, aimDirWorld, relVelWorld = [0, 0, 0], vehicleMat4 = null) {
    const def = this.getSeatDefinition(key);
    if (!def || !def.mode || def.marker_missing) return { matched: false, markerIndex: -1, markers: [] };
    const markers = def.entry_markers || [];
    const speed = Math.hypot(relVelWorld[0] || 0, relVelWorld[1] || 0, relVelWorld[2] || 0);
    const maxSpeed = def.max_relative_velocity || 0;
    const aimLen = Math.hypot(aimDirWorld[0], aimDirWorld[1], aimDirWorld[2]) || 1;
    const ax = aimDirWorld[0] / aimLen, ay = aimDirWorld[1] / aimLen, az = aimDirWorld[2] / aimLen;

    let matchedIndex = -1;
    const evaluated = [];
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const pos = transformPoint(vehicleMat4, m.pos);
      const fwd = transformDir(vehicleMat4, m.forward);
      const dx = pos[0] - cameraPosWorld[0];
      const dy = pos[1] - cameraPosWorld[1];
      const dz = pos[2] - cameraPosWorld[2];
      const dist = Math.hypot(dx, dy, dz);
      const invD = dist > 1e-6 ? 1 / dist : 0;
      const ux = dx * invD, uy = dy * invD, uz = dz * invD;
      const unitAngle = Math.acos(clamp(ax * ux + ay * uy + az * uz, -1, 1));
      const markerAngle = Math.PI - Math.acos(clamp(fwd[0] * ux + fwd[1] * uy + fwd[2] * uz, -1, 1));
      const ok =
        dist < def.entry_radius &&
        unitAngle <= def.entry_marker_facing_angle &&
        markerAngle <= def.entry_marker_cone_angle &&
        (maxSpeed <= 0 || speed <= maxSpeed);
      evaluated.push({ index: i, pos, forward: fwd, distance: dist, unitAngle, markerAngle, ok });
      if (ok && matchedIndex < 0) matchedIndex = i;
    }
    return { matched: matchedIndex >= 0, markerIndex: matchedIndex, speed, markers: evaluated };
  }

  // source/units/units.cpp::unit_get_best_seat_entrance_animation
  selectBestEntrance(key, actorPosWorld, vehicleMat4 = null, opts = {}) {
    const def = this.getSeatDefinition(key);
    const label = def ? def.label : (typeof key === "string" ? key : key?.label);
    const mode = label ? this.boarding.modes[label] : null;
    if (!mode || (def && def.marker_missing)) return null;

    const wc = normalizeWeaponClass(opts.weaponClass, def?.driver);
    const wt = opts.weaponType || def?.weapon_type || "any";
    const seatPos = def?.pos || [0, 0, 0];
    const seatQuat = def?.quat || [0, 0, 0, 1];
    if (opts.seatMat4) {
      this._seatTmp.set(opts.seatMat4);
    } else {
      buildSeatModelMatrix(this._seatTmp, vehicleMat4, seatPos, seatQuat);
    }

    let best = null;
    for (const stateName of ENTER_STATES) {
      const hit = this._resolveModeEntry(mode, wc, wt, "actions", stateName);
      if (!hit) continue;
      const clip = this.boarding.clips[hit.value];
      if (!clip || !clip.rootStart) continue;
      trMat4FromPQ(this._rootTmp, clip.rootStart.pos, clip.rootStart.quat);
      mulMat4(this._worldTmp, 0, this._seatTmp, 0, this._rootTmp, 0);
      const wx = this._worldTmp[12];
      const wy = this._worldTmp[13];
      const wz = this._worldTmp[14];
      const distSq = actorPosWorld
        ? (actorPosWorld[0] - wx) ** 2 + (actorPosWorld[1] - wy) ** 2 + (actorPosWorld[2] - wz) ** 2
        : 0;
      if (!best || distSq < best.distanceSq) {
        best = {
          action: stateName,
          clipName: hit.value,
          clip,
          weaponClass: hit.weaponClass,
          weaponType: hit.weaponType,
          distanceSq: distSq,
          distance: Math.sqrt(distSq),
          startWorldPos: [wx, wy, wz],
          transition: this._findTransition(label, stateName),
        };
      }
      if (!actorPosWorld) break;
    }
    return best;
  }

  resolveAction(key, request = {}) {
    const def = this.getSeatDefinition(key);
    const label = def ? def.label : (typeof key === "string" ? key : key?.label);
    const mode = label ? this.boarding.modes[label] : null;
    if (!mode || (def && def.marker_missing)) return null;

    const reqAction = request.action || "enter";
    if (reqAction === "enter_best") {
      const best = this.selectBestEntrance(key, request.actorPosWorld || null, request.vehicleMat4 || null, request);
      if (!best) return null;
      return {
        mode: label,
        seat: def,
        action: best.action,
        clipName: best.clipName,
        clip: best.clip,
        weaponClass: best.weaponClass,
        weaponType: best.weaponType,
        durationSec: best.clip.durationSec,
        keyframes: best.clip.keyframes,
        primaryKeyframe: best.clip.primaryKeyframe,
        secondaryKeyframe: best.clip.secondaryKeyframe,
        transition: best.transition,
        modeIk: mode.mode_ik || [],
        selectionDistance: best.distance,
        startWorldPos: best.startWorldPos,
      };
    }

    const wc = normalizeWeaponClass(request.weaponClass, def?.driver);
    const wt = request.weaponType || def?.weapon_type || "any";
    const hit = this._resolveModeEntry(mode, wc, wt, "actions", reqAction);
    if (!hit) return null;
    const clip = this.boarding.clips[hit.value];
    if (!clip) return null;

    return {
      mode: label,
      seat: def,
      action: reqAction,
      clipName: hit.value,
      clip,
      weaponClass: hit.weaponClass,
      weaponType: hit.weaponType,
      durationSec: clip.durationSec,
      keyframes: clip.keyframes,
      primaryKeyframe: clip.primaryKeyframe,
      secondaryKeyframe: clip.secondaryKeyframe,
      transition: this._findTransition(label, reqAction),
      modeIk: mode.mode_ik || [],
    };
  }

  evaluate(key, state = {}, out = null) {
    const resolved = this.resolveAction(key, state);
    if (!resolved) return null;

    const { clip, seat: def, mode: label, action, weaponClass, weaponType } = resolved;
    const {
      timeSec = null,
      progress = null,
      weaponName = null,
      vehicleMat4 = null,
      seatMat4 = null,
      bakeSeatRotation = false,
      lookYaw = 0,
      lookPitch = 0,
      lookWeight = 1,
      accel = null,
      accelWeight = 1,
    } = state;

    const fps = clip.fps || 30;
    const dur = clip.durationSec;
    const evalTime = timeSec != null
      ? Math.max(0, Number(timeSec) || 0)
      : progress != null
        ? clamp(Number(progress) || 0, 0, 1) * dur
        : 0;

    const n = this.boneCount;
    const { bindPos, parents, invBindMat4 } = this.skin;
    const lHandIdx = this.boarding.lHand ?? 19;
    const rHandIdx = this.boarding.rHand ?? 20;

    const frameFloat = sampleClipFrame(
      clip,
      evalTime * fps,
      n,
      bindPos,
      lHandIdx,
      rHandIdx,
      this._pos,
      this._quat
    );

    const appliedOverlays = { look: null, acc: [null, null, null] };
    if (action === "idle") {
      const modeObj = this.boarding.modes[label];
      const lookHit = this._resolveModeEntry(modeObj, weaponClass, weaponType, "overlays", "look");
      const lookClip = lookHit ? this.boarding.clips[lookHit.value] : null;
      if (lookClip && lookClip.blendScreen && lookWeight > REAL_EPSILON) {
        sampleBlendScreen(
          lookClip,
          lookClip.blendScreen,
          lookYaw,
          lookPitch,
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
        appliedOverlays.look = lookHit.value;
      }

      const accHit = this._resolveModeEntry(modeObj, weaponClass, weaponType, "overlays", "acc");
      const accNames = accHit ? accHit.value : null;
      if (accNames && accel && accelWeight > REAL_EPSILON) {
        for (let axis = 0; axis < 3; axis++) {
          const aName = accNames[axis];
          const aClip = aName ? this.boarding.clips[aName] : null;
          if (!aClip) continue;
          const raw = Number(accel[axis]) || 0;
          const ratio = clamp(raw * 0.5 + 0.5, 0, 1);
          const frame = ratio * Math.max(0, aClip.frames - 1);
          sampleClipFrame(aClip, frame, n, bindPos, lHandIdx, rHandIdx, this._layerPos, this._layerQuat);
          applyOverlay(aClip, this._layerPos, this._layerQuat, accelWeight, n, this._pos, this._quat);
          appliedOverlays.acc[axis] = aName;
        }
      }
    }

    const res = out || {
      nodeMatrices: new Float32Array(n * 16),
      boneMatrices: new Float32Array(n * 16),
      seatMat: new Float32Array(16),
      rootLocalMat: new Float32Array(16),
      rootWorldMat: new Float32Array(16),
      rHandMat: new Float32Array(16),
      lHandMat: new Float32Array(16),
      rWeaponMat: new Float32Array(16),
      lWeaponMat: new Float32Array(16),
      pelvisOffset: new Float32Array(3),
    };

    const seatPos = def?.pos || [0, 0, 0];
    const seatQuat = def?.quat || [0, 0, 0, 1];
    if (seatMat4) {
      res.seatMat.set(seatMat4);
    } else {
      buildSeatModelMatrix(res.seatMat, vehicleMat4, seatPos, seatQuat);
    }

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

    // Seat-relative root pose (pelvis) and world-aligned root/pill pose
    mat4FromPosQuat(
      res.rootLocalMat, 0,
      this._pos[0], this._pos[1], this._pos[2],
      this._quat[0], this._quat[1], this._quat[2], this._quat[3]
    );
    mulMat4(res.rootWorldMat, 0, res.seatMat, 0, res.rootLocalMat, 0);
    res.pillPose = computePillPoseFromRootMat(res.rootWorldMat, this.boarding.bindRoot);

    mulMat4(this._tmpMat2, 0, nodeMatrices, this.rHandNode * 16, this.rHandMarkerMat, 0);
    const rInv = weaponName ? this.weaponInvMats.get(weaponName) : null;
    if (rInv) mulMat4(res.rWeaponMat, 0, this._tmpMat2, 0, rInv, 0);
    else res.rWeaponMat.set(this._tmpMat2);
    res.rHandMat.set(this._tmpMat2);

    mulMat4(this._tmpMat2, 0, nodeMatrices, this.lHandNode * 16, this.lHandMarkerMat, 0);
    res.lWeaponMat.set(this._tmpMat2);
    res.lHandMat.set(this._tmpMat2);

    // source/units/unit_animation.cpp::unit_animation_get_key_frame_status
    const pk = clip.primaryKeyframe;
    const sk = clip.secondaryKeyframe;
    const primaryReached = pk ? frameFloat >= pk.frame - REAL_EPSILON : false;
    const secondaryReached = sk ? frameFloat >= sk.frame - REAL_EPSILON : false;
    const engineKeyframeStatus = !pk
      ? "none"
      : primaryReached
        ? "before"
        : "after";

    const normProgress = dur > REAL_EPSILON
      ? (clip.loop ? (evalTime % dur) / dur : clamp(evalTime / dur, 0, 1))
      : 1;

    res.label = label;
    res.mode = label;
    res.action = action;
    res.clipName = clip.name;
    res.weaponClass = weaponClass;
    res.weaponType = weaponType;
    res.seat = def;
    res.timeSec = evalTime;
    res.durationSec = dur;
    res.frames = clip.frames;
    res.frameFloat = frameFloat;
    res.progress = normProgress;
    res.loop = clip.loop;
    res.finished = !clip.loop && evalTime >= dur - REAL_EPSILON;
    res.primaryKeyframe = pk;
    res.secondaryKeyframe = sk;
    res.primaryKeyframeReached = primaryReached;
    res.secondaryKeyframeReached = secondaryReached;
    res.engineKeyframeStatus = engineKeyframeStatus;
    res.activeEffects = clip.effectEvents.filter((e) => frameFloat >= e.frame - REAL_EPSILON);
    res.activeSounds = clip.soundEvents.filter((e) => frameFloat >= e.frame - REAL_EPSILON);
    res.transition = resolved.transition;
    res.modeIk = resolved.modeIk;
    res.boardingGrenadeMarker = def?.boarding_grenade_marker || null;
    res.overlays = appliedOverlays;
    return res;
  }
}

export function evaluateBoardingPose(evaluator, key, state = {}, out = null) {
  return evaluator.evaluate(key, state, out);
}
