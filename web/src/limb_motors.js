// Multiplayer corpse joint motor activation and relaxation adapter for
// @babylonjs/havok 1.3.14 6-DOF constraints.
//
// Source references:
// - source/motor/biped_dead_motor_program.cpp:
//     biped_start_relaxation, biped_relaxation_pose_set,
//     biped_relaxation_pose_update, biped_relaxation_pose_update_scale,
//     biped_relaxation_calculate_best_relaxation_pose,
//     biped_keyframe_ragdoll_motors_to_nodes, biped_update_constraint_limits,
//     biped_dead_ragdoll_transition_fraction, biped_dead_in_airborne_state
// - source/physics/havok_component.cpp:
//     c_havok_component::create_constraint, build_motor_from_motor_reference,
//     c_havok_component::scale_constraint_motor_power, scale_constraint_motor
// - third_party/havok/hkdynamics/hkLimitedHingeConstraintData.cpp (set_motor_active)
// - third_party/havok/hkinternal/hkRagdollConstraintData.cpp (set_motors_active)
// - third_party/havok/hkconstraintsolver/hkMotorBuildJacobian.cpp (phys_compute_motor_data)
// - MCC guardian.map processed masterchief.physics_model position_motors (0x863a850):
//     proportional_recovery_vel = 1.0, const_recovery_vel = 0.0, initial_position = 0.0
//
// Documented @babylonjs/havok 1.3.14 API gaps blocking literal Havok 4.5 parity:
// 1. HP_Constraint_SetAxisMotorDamping returns E_INVALIDARG (-2147024809) on
//    ConstraintMotorType.POSITION; separate m_tau_scale (0.5/0.7), m_motor_damping
//    (0.1/0.4/0.5), and m_const_recovery_vel are not exposed.
//    SPRING_FORCE / SPRING_ACCELERATION accept stiffness + damping, but
//    HP_Constraint_SetAxisMotorPositionTarget / SetAxisMotorTarget return E_INVALIDARG.
// 2. Only 6-DOF decoupled intrinsic-XYZ angular axes are exposed, not legacy
//    hkpRagdollConstraintData's coupled 3x3 target frame (m_target_frame_a_in_b)
//    with symmetric cone projection; decomposed targets are clamped to [lo, hi]
//    so decoupled axes do not fight hard limit stops.
// 3. No m_ang_limits_tau_factor ERP ramp on angular limits (only used in delayed
//    lift=true ragdolls; ordinary deaths have m_ragdoll_start_time == -1 => 1.0).

const METERS = 1 / 0.328;
const TORQUE_SCALE = METERS * METERS;
const PROCESSED_PROPORTIONAL_RECOVERY_VEL = 1.0;
export const LIMB_MOTOR_CAPABILITIES = Object.freeze({
  motorType: "POSITION",
  proportionalRecoveryVel: PROCESSED_PROPORTIONAL_RECOVERY_VEL,
  torqueUnitScale: TORQUE_SCALE,
  missing: Object.freeze([
    "POSITION motor damping / tau_scale / const_recovery_vel (HP_Constraint_SetAxisMotorDamping returns E_INVALIDARG on POSITION; SetAxisMotorPositionTarget returns E_INVALIDARG on SPRING_*)",
    "Coupled 3-DOF ragdoll target frame (m_target_frame_a_in_b) with symmetric cone limit",
    "Limit ERP tau_factor ramp (m_ang_limits_tau_factor; only used when lift=true)",
  ]),
});

function ok(result) {
  const code = Array.isArray(result) ? result[0] : result;
  if (code.value !== 0) throw new Error("Havok call failed, result " + code.value);
  return result[1];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function quatToBasis(q) {
  const [x, y, z, w] = q;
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

// The exported body marker's axes are (left, up, forward) in pelvis space.
function bodyMarkerBasisFromPelvisQuat(q) {
  const [pFwd, pLeft, pUp] = quatToBasis(q);
  return [pLeft, pUp, pFwd];
}

export function precomputeRelaxationTargets(jointDefs, relaxationData, wasm) {
  if (!relaxationData?.frames?.length || !relaxationData?.default_rotations?.length) return null;
  if (!wasm?.sim_limb_motor_keyframe_hinge || !wasm?.sim_limb_motor_keyframe_ragdoll) {
    throw new Error("Missing sim_limb_motor_keyframe exports. Rebuild h3_sim.wasm.");
  }
  const result = [];
  for (let f = 0; f < relaxationData.frames.length; f++) {
    const perJoint = [];
    for (const j of jointDefs) {
      const nb = j.nodes[1];
      const defRot = relaxationData.default_rotations[nb];
      const nodeRot = relaxationData.frames[f][nb];
      if (j.kind === "hinge") {
        const ang = wasm.sim_limb_motor_keyframe_hinge(...defRot,...nodeRot);
        perJoint.push([0, 0, ang]);
      } else {
        const ptr = wasm.sim_limb_motor_keyframe_ragdoll(
          ...defRot,...nodeRot,...j.frames[1][1],...j.frames[1][2],
        );
        const euler = Array.from(new Float32Array(wasm.memory.buffer, ptr, 3));
        perJoint.push(euler);
      }
    }
    result.push(perJoint);
  }
  return result;
}

export function attachLimbMotors(hp, constraint, joint, options = {}) {
  const motors = joint?.motors;
  if (!motors) return [];
  const stiffness = options.stiffness ?? PROCESSED_PROPORTIONAL_RECOVERY_VEL;
  const slots = joint.kind === "hinge" ? [null, null, "hinge"] : ["twist", "cone", "plane"];
  const axis = hp.ConstraintAxis;
  const axes = [axis.ANGULAR_X, axis.ANGULAR_Y, axis.ANGULAR_Z];
  const entries = [];
  for (let i = 0; i < 3; i++) {
    const slot = slots[i];
    const m = slot ? motors[slot] : null;
    const [lo, hi] = joint.limits[i];
    if (!m || lo === hi) continue;
    const target = clamp(0, lo, hi);
    const maxForceSI = m.max_force * TORQUE_SCALE;
    ok(hp.HP_Constraint_SetAxisMotorType(constraint, axes[i], hp.ConstraintMotorType.POSITION));
    ok(hp.HP_Constraint_SetAxisMotorStiffness(constraint, axes[i], stiffness));
    ok(hp.HP_Constraint_SetAxisMotorTarget(constraint, axes[i], target));
    ok(hp.HP_Constraint_SetAxisMotorMaxForce(constraint, axes[i], maxForceSI));
    entries.push({
      constraint,
      axis: axes[i],
      axisIndex: i,
      motor: m,
      lo,
      hi,
      lastForce: m.max_force,
      lastTarget: target,
    });
  }
  return entries;
}

export class LimbMotorController {
  constructor({ hp, wasm, joints, definitions, pelvisBody, relaxationPoses = null, stiffness }) {
    this.hp = hp;
    if (!wasm?.sim_limb_motor_step || !wasm?.sim_limb_motor_force) {
      throw new Error("Missing sim_limb_motor_step or sim_limb_motor_force. Rebuild h3_sim.wasm.");
    }
    this.wasm = wasm;
    this.pelvisBody = pelvisBody;
    this.poseTargets = Array.isArray(relaxationPoses)
      ? relaxationPoses
      : precomputeRelaxationTargets(definitions, relaxationPoses, wasm);
    this.entries = [];
    for (let ji = 0; ji < joints.length; ji++) {
      const list = attachLimbMotors(hp, joints[ji], definitions[ji], { stiffness });
      for (const item of list) {
        item.jointIndex = ji;
        this.entries.push(item);
      }
    }
    this.pose = -1;
    this.ticks = 0;
    this.airborneTicks = 0;
    this.groundTicks = 127;
    this.lastMotionTime = -1;
    this.relaxationState = 1;
    this.scale = 1.0;
    this.tickCounter = 0;
  }

  step(tick = this.tickCounter++, { airborneContact = false } = {}) {
    if (!this.entries.length) {
      return { scale: 0, pose: -1, poseChanged: false, active: false };
    }
    const { hp, pelvisBody } = this;
    const active =
      ok(hp.HP_Body_GetActivationState(pelvisBody)).value === hp.ActivationState.ACTIVE.value;
    const lv = ok(hp.HP_Body_GetLinearVelocity(pelvisBody));
    const vx = lv[0] / METERS, vy = lv[1] / METERS, vz = lv[2] / METERS;
    const av = ok(hp.HP_Body_GetAngularVelocity(pelvisBody));
    const [, pq] = ok(hp.HP_Body_GetQTransform(pelvisBody));
    const [fwd, lft, up] = bodyMarkerBasisFromPelvisQuat(pq);

    let scale, pose, poseChanged;
    {
      const ptr = this.wasm.sim_limb_motor_step(
        this.pose,
        this.ticks,
        this.airborneTicks,
        this.groundTicks,
        this.lastMotionTime,
        this.relaxationState,
        tick,
        vx, vy, vz,
        av[0], av[1], av[2],
        fwd[0], fwd[1], fwd[2],
        lft[0], lft[1], lft[2],
        up[0], up[1], up[2],
        airborneContact ? 1 : 0,
        active ? 1 : 0,
      );
      const out = new Float32Array(this.wasm.memory.buffer, ptr, 8);
      scale = out[0];
      pose = out[1] | 0;
      poseChanged = out[2] !== 0;
      this.pose = pose;
      this.ticks = out[3] | 0;
      this.airborneTicks = out[4] | 0;
      this.groundTicks = out[5] | 0;
      this.lastMotionTime = out[6] | 0;
    }
    if (active) {
      this.scale = scale;
      if (poseChanged && this.poseTargets) {
        const frameIndex = clamp(pose, 0, this.poseTargets.length - 1);
        const frameTargets = this.poseTargets[frameIndex];
        for (const e of this.entries) {
          const target = clamp(frameTargets[e.jointIndex][e.axisIndex], e.lo, e.hi);
          if (Math.abs(target - e.lastTarget) > 1e-6) {
            ok(hp.HP_Constraint_SetAxisMotorTarget(e.constraint, e.axis, target));
            e.lastTarget = target;
          }
        }
      }
      for (const e of this.entries) {
        const force = this.wasm.sim_limb_motor_force(e.motor.max_force, e.motor.min_force, scale);
        if (Math.abs(force - e.lastForce) > 1e-6) {
          ok(hp.HP_Constraint_SetAxisMotorMaxForce(e.constraint, e.axis, force * TORQUE_SCALE));
          e.lastForce = force;
        }
      }
    }

    return { scale: this.scale, pose, poseChanged, active };
  }
}
