// Browser Havok (@babylonjs/havok 1.3.14) adapter for Halo 3 postmortem corpse
// interaction and inactive-body activation.
//
// Source references:
// - source/physics/havok_component.cpp:
//     havok_component_activate_rigid_bodies, rigid_body_apply_acceleration,
//     rigid_body_apply_acceleration_at_point
// - source/physics/havok.cpp:
//     havok_component_has_active_entity, havok_acceleration_angular,
//     havok_object_apply_acceleration
// - source/motor/biped_dead_motor_program.cpp:
//     biped_dead_reset_airborne_state, biped_dead_force_airborne_submit
// - source/motor/motor_system_biped.cpp:
//     biped_physics_update_crouch (postmortem crouch contact on "body" marker)
//
// Unit boundary (matches web/src/havok.js and web/src/limb_motors.js):
// - Game world units -> Havok meters: METERS = 1 / 0.328
// - Linear velocity / impulse scale: METERS
// - Angular impulse / torque scale: TORQUE_SCALE = METERS * METERS
//   (because HP_Body_SetMassProperties receives inertia * METERS^2).
// - Collision filter layers are never altered here (layer 11 living bipeds
//   never collide with layer 13/14 dead bipeds per havok_collision_filter.cpp).

export const METERS = 1 / 0.328;
export const TORQUE_SCALE = METERS * METERS;

export const CORPSE_CMD_STRIDE = 12;
export const CORPSE_CMD_WHOLE_BODY = 0;
export const CORPSE_CMD_CROUCH_POINT = 1;

export const CORPSE_FLAG_WAKE_BODIES = 1 << 0;
export const CORPSE_FLAG_RESET_AIRBORNE = 1 << 1;
export const CORPSE_FLAG_APPLY_LINEAR = 1 << 2;
export const CORPSE_FLAG_APPLY_ANGULAR = 1 << 3;
export const CORPSE_FLAG_WOKE_RELAXATION = 1 << 4;

// round(30 * 0.18f) from source/motor/biped_dead_motor_program.cpp::biped_dead_reset_airborne_state
export const AIRBORNE_RESET_TICKS = 5;

function ok(result) {
  const code = Array.isArray(result) ? result[0] : result;
  if (code.value !== 0) throw new Error("Havok call failed, result " + code.value);
  return result[1];
}

function metric(v) {
  return [v[0] * METERS, v[1] * METERS, v[2] * METERS];
}

function worldUnits(v) {
  return [v[0] / METERS, v[1] / METERS, v[2] / METERS];
}

function centerOfMass([[x, y, z], [a, b, c, w]], [i, j, k]) {
  const u = 2 * (b * k - c * j);
  const v = 2 * (c * i - a * k);
  const t = 2 * (a * j - b * i);
  return [
    x + i + w * u + b * t - c * v,
    y + j + w * v + c * u - a * t,
    z + k + w * t + a * v - b * u,
  ];
}

function quatToBasis([x, y, z, w]) {
  const n = x * x + y * y + z * z + w * w;
  const s = n > 1e-4 ? 2 / n : 0;
  const ii = x * x * s, ij = x * y * s, ik = x * z * s;
  const jj = y * y * s, jk = y * z * s, kk = z * z * s;
  const wi = w * x * s, wj = w * y * s, wk = w * z * s;
  return [
    [1 - (jj + kk), ij + wk, ik - wj],
    [ij - wk, 1 - (ii + kk), jk + wi],
    [ik + wj, jk - wi, 1 - (ii + jj)],
  ];
}

// Mirrors havok_component_has_active_entity (source/physics/havok.cpp:273).
export function corpseHasActiveBody(hp, chain) {
  const activeVal = hp.ActivationState.ACTIVE.value;
  for (const part of chain.parts) {
    if (part.removed) continue;
    if (ok(hp.HP_Body_GetActivationState(part.body)).value === activeVal) return true;
  }
  return false;
}

// Mirrors havok_component_activate_rigid_bodies(component, 0)
// (source/physics/havok_component.cpp:1865). Wakes every non-removed rigid body
// in the ragdoll skeleton together so constrained limbs never hold the hit bone asleep.
export function activateCorpseChain(hp, chain) {
  let activated = 0;
  for (const part of chain.parts) {
    if (part.removed || part.fixed) continue;
    ok(hp.HP_Body_SetActivationState(part.body, hp.ActivationState.ACTIVE));
    activated++;
  }
  return activated;
}

// Mirrors biped_dead_reset_airborne_state + biped_dead_force_airborne_submit
// (source/motor/biped_dead_motor_program.cpp:908-996).
export function resetCorpseAirborneState(chain, tick = 0) {
  if (chain.contactState) {
    chain.contactState[3] = 0; // m_ground_ticks = 0
    chain.contactState[4] = 0; // m_contact_ticks = 0
    chain.contactState[5] = 0; // m_resting_ticks = 0
    chain.contactState[6] = 1; // airborne output flag bit 0
  }
  if (chain.limbMotors) {
    chain.limbMotors.groundTicks = 0;
    chain.limbMotors.airborneTicks = AIRBORNE_RESET_TICKS;
    chain.limbMotors.relaxationState = 1;
    chain.limbMotors.lastMotionTime = tick | 0;
  }
}

// Mirrors havok_object_apply_acceleration(biped, -1, NULL, linear, angular) +
// havok_acceleration_angular (source/physics/havok.cpp:1891-1980).
export function applyCorpseWholeBodyAcceleration(
  hp,
  chain,
  { linearAccel = null, angularAccel = null, wake = true, resetAirborne = true, tick = 0 },
) {
  const anyActive = corpseHasActiveBody(hp, chain);
  let activated = 0;
  if (wake || !anyActive) {
    activated = activateCorpseChain(hp, chain);
  }
  if (resetAirborne) {
    resetCorpseAirborneState(chain, tick);
  }
  let accelerated = 0;
  for (const part of chain.parts) {
    if (part.removed || part.fixed) continue;
    if (linearAccel) {
      const cur = ok(hp.HP_Body_GetLinearVelocity(part.body));
      ok(hp.HP_Body_SetLinearVelocity(part.body, [
        cur[0] + linearAccel[0] * METERS,
        cur[1] + linearAccel[1] * METERS,
        cur[2] + linearAccel[2] * METERS,
      ]));
    }
    if (angularAccel) {
      // havok_acceleration_angular: torque = angular_accel * mass; apply_torque(1.0f, torque).
      // Scale by TORQUE_SCALE = METERS^2 to match metricMass inertia units.
      const scale = part.inertia[1] * TORQUE_SCALE;
      ok(hp.HP_Body_ApplyAngularImpulse(part.body, [
        angularAccel[0] * scale,
        angularAccel[1] * scale,
        angularAccel[2] * scale,
      ]));
    }
    accelerated++;
  }
  return { activated, accelerated };
}

// Mirrors biped_physics_update_crouch's corpse contact block
// (source/motor/motor_system_biped.cpp:962-993 -> rigid_body_apply_acceleration_at_point).
export function applyCorpseCrouchPointImpulse(
  hp,
  chain,
  { point, acceleration, wake = true, wokeRelaxation = false },
) {
  const pelvis = chain.bones?.[0] ?? chain.parts?.[0];
  if (!pelvis || pelvis.removed || pelvis.fixed) return { activated: 0, applied: false };
  let activated = 0;
  if (wake || wokeRelaxation || !corpseHasActiveBody(hp, chain)) {
    activated = activateCorpseChain(hp, chain);
  }
  if (wokeRelaxation && chain.limbMotors) {
    chain.limbMotors.relaxationState = 1;
  }
  const m = pelvis.inertia[1] * METERS;
  ok(hp.HP_Body_ApplyImpulse(pelvis.body, metric(point), [
    acceleration[0] * m,
    acceleration[1] * m,
    acceleration[2] * m,
  ]));
  return { activated, applied: true };
}

// Batch dispatcher for packed CorpseCommand rows exported by h3_sim.wasm.
export function applyCorpseCommands(hp, corpseMap, commands, tick = 0) {
  let count = 0;
  for (let i = 0; i + CORPSE_CMD_STRIDE <= commands.length; i += CORPSE_CMD_STRIDE) {
    const id = commands[i] | 0;
    const chain = corpseMap.get(id);
    if (!chain) continue;
    const kind = commands[i + 1] | 0;
    const flags = commands[i + 11] | 0;
    if (kind === CORPSE_CMD_WHOLE_BODY) {
      const linearAccel = (flags & CORPSE_FLAG_APPLY_LINEAR)
        ? [commands[i + 2], commands[i + 3], commands[i + 4]]
        : null;
      const angularAccel = (flags & CORPSE_FLAG_APPLY_ANGULAR)
        ? [commands[i + 5], commands[i + 6], commands[i + 7]]
        : null;
      applyCorpseWholeBodyAcceleration(hp, chain, {
        linearAccel,
        angularAccel,
        wake: (flags & CORPSE_FLAG_WAKE_BODIES) !== 0,
        resetAirborne: (flags & CORPSE_FLAG_RESET_AIRBORNE) !== 0,
        tick,
      });
      count++;
    } else if (kind === CORPSE_CMD_CROUCH_POINT) {
      applyCorpseCrouchPointImpulse(hp, chain, {
        point: [commands[i + 8], commands[i + 9], commands[i + 10]],
        acceleration: [commands[i + 2], commands[i + 3], commands[i + 4]],
        wake: (flags & CORPSE_FLAG_WAKE_BODIES) !== 0,
        wokeRelaxation: (flags & CORPSE_FLAG_WOKE_RELAXATION) !== 0,
      });
      count++;
    }
  }
  return count;
}

// Sample a BodyChain's current authoritative state for publishing to WASM
// (pelvis COM & velocity, "body" marker, skeleton AABB, activation & contacts).
export function sampleCorpseSnapshot(hp, chain, corpseId) {
  const pelvis = chain.bones?.[0] ?? chain.parts[0];
  const pelvisCom = centerOfMass(pelvis.current, pelvis.inertia[0]);
  const pelvisVel = worldUnits(ok(hp.HP_Body_GetLinearVelocity(pelvis.body)));
  // Exported "body" marker axes in pelvis space are (left, up, forward) -> up is pFwd.
  const [pFwd] = quatToBasis(pelvis.current[1]);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const part of chain.parts) {
    if (part.removed) continue;
    const r = part.radius ?? 0.08;
    const pts = part.capsule
      ? [centerOfMass(part.current, part.capsule[0]), centerOfMass(part.current, part.capsule[1])]
      : [centerOfMass(part.current, part.inertia[0])];
    for (const pt of pts) {
      for (let k = 0; k < 3; k++) {
        if (pt[k] - r < min[k]) min[k] = pt[k] - r;
        if (pt[k] + r > max[k]) max[k] = pt[k] + r;
      }
    }
  }
  const anyActive = corpseHasActiveBody(hp, chain);
  const relaxationState = chain.limbMotors
    ? (anyActive ? chain.limbMotors.relaxationState : 2)
    : (anyActive ? 1 : 2);
  return {
    corpseId,
    team: chain.team ?? -1,
    pelvisCom,
    pelvisVel,
    bodyMarkerPos: pelvisCom,
    bodyMarkerUp: pFwd,
    boundsMin: min,
    boundsMax: max,
    atRest: !anyActive,
    hasContacts: (chain.contacts?.length ?? 0) > 0,
    anyActive,
    relaxationState,
    rigidBodyCount: chain.parts.length,
  };
}
